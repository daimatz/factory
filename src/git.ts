import { mkdir, access } from 'node:fs/promises';
import path from 'node:path';
import { Config, Repository, RepoConfig } from './config.js';
import { GitHub } from './github.js';
import { checked, run } from './process.js';
import { inside, processEnv, UserError } from './util.js';

export class Git {
  constructor(
    public config: Config,
    public github: GitHub,
  ) {}
  async command(
    cwd: string,
    args: string[],
    signal?: AbortSignal,
    network = false,
  ): Promise<string> {
    return checked(['git', '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd,
      signal,
      env: {
        ...processEnv(),
        ...(network ? await this.github.gitEnv() : {}),
        GIT_AUTHOR_NAME: 'Factory',
        GIT_AUTHOR_EMAIL: 'factory@localhost',
        GIT_COMMITTER_NAME: 'Factory',
        GIT_COMMITTER_EMAIL: 'factory@localhost',
      },
      timeout: 300,
    });
  }
  async clone(repo: Repository, signal?: AbortSignal): Promise<void> {
    const dest = this.config.repoDir(repo);
    await mkdir(path.dirname(dest), { recursive: true });
    try {
      await access(path.join(dest, '.git'));
      await this.command(dest, ['fetch', '--prune', 'origin'], signal, true);
    } catch (e) {
      try {
        await access(dest);
        throw e;
      } catch (ex) {
        if ((ex as NodeJS.ErrnoException).code !== 'ENOENT') throw ex;
      }
      await this.command(
        this.config.root,
        ['clone', '--no-hardlinks', `https://github.com/${repo.github}.git`, dest],
        signal,
        true,
      );
    }
  }
  async workspace(
    repo: Repository,
    relative: string,
    branch: string,
    signal?: AbortSignal,
  ): Promise<{ dir: string; baseSha: string }> {
    const dir = inside(this.config.workspacesDir, relative);
    await this.command(this.config.repoDir(repo), ['fetch', '--prune', 'origin'], signal, true);
    const baseSha = await this.command(
      this.config.repoDir(repo),
      ['rev-parse', `origin/${repo.base_branch}`],
      signal,
    );
    try {
      await access(path.join(dir, '.git'));
    } catch {
      await mkdir(path.dirname(dir), { recursive: true });
      await this.command(
        this.config.root,
        ['clone', '--no-hardlinks', this.config.repoDir(repo), dir],
        signal,
      );
      await this.command(
        dir,
        ['remote', 'set-url', 'origin', `https://github.com/${repo.github}.git`],
        signal,
      );
      await this.command(dir, ['fetch', 'origin'], signal, true);
      const remote = await run(['git', 'show-ref', '--verify', `refs/remotes/origin/${branch}`], {
        cwd: dir,
        signal,
      });
      await this.command(
        dir,
        ['checkout', '-b', branch, remote.code === 0 ? `origin/${branch}` : baseSha],
        signal,
      );
    }
    await this.command(dir, ['fetch', 'origin'], signal, true);
    const currentBranch = await this.command(dir, ['branch', '--show-current'], signal);
    if (currentBranch !== branch)
      throw new UserError('作業ブランチが変更されています。作業内容を確認してください');
    const remote = await run(['git', 'show-ref', '--verify', `refs/remotes/origin/${branch}`], {
      cwd: dir,
      signal,
    });
    if (remote.code === 0) {
      const ahead = await this.command(
        dir,
        ['rev-list', '--count', `HEAD..origin/${branch}`],
        signal,
      );
      if (Number(ahead) > 0) {
        if (await this.dirty(dir))
          throw new UserError('未 commit の作業と GitHub の更新が競合しています');
        await this.command(dir, ['merge', '--ff-only', `origin/${branch}`], signal);
      }
    }
    return { dir, baseSha };
  }
  dirty(dir: string) {
    return this.command(dir, ['status', '--porcelain']);
  }
  head(dir: string) {
    return this.command(dir, ['rev-parse', 'HEAD']);
  }
  async syncBase(dir: string, base: string, signal?: AbortSignal): Promise<string> {
    await this.command(dir, ['fetch', 'origin'], signal, true);
    const baseSha = await this.command(dir, ['rev-parse', `origin/${base}`], signal);
    const behind = await this.command(dir, ['rev-list', '--count', `HEAD..${baseSha}`], signal);
    if (Number(behind) > 0) {
      if (await this.dirty(dir))
        throw new UserError('基準ブランチの更新前に未 commit の作業を確認してください');
      await this.command(dir, ['merge', '--no-edit', baseSha], signal);
    }
    return baseSha;
  }
  async changes(dir: string, base: string): Promise<string[]> {
    const committed = await this.command(dir, ['diff', '--name-only', '-z', base]);
    const untracked = await this.command(dir, ['ls-files', '--others', '--exclude-standard', '-z']);
    return [...new Set((committed + '\0' + untracked).split('\0').filter(Boolean))];
  }
  async commit(dir: string, message: string, signal?: AbortSignal): Promise<string> {
    await this.command(dir, ['add', '--all'], signal);
    const diff = await run(['git', 'diff', '--cached', '--quiet'], { cwd: dir, signal });
    if (diff.code === 1) await this.command(dir, ['commit', '-m', message], signal);
    else if (diff.code !== 0) throw new UserError('git diff に失敗しました');
    return this.head(dir);
  }
  async push(dir: string, branch: string, signal?: AbortSignal) {
    await this.command(dir, ['push', 'origin', `HEAD:refs/heads/${branch}`], signal, true);
  }
  async reviewDiff(dir: string, base: string, limits: RepoConfig['review'], signal?: AbortSignal) {
    const command = async (args: string[], bytes: number) => {
      const result = await run(
        [
          'git',
          '-c',
          'core.hooksPath=/dev/null',
          '--literal-pathspecs',
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          ...args,
        ],
        { cwd: dir, signal, maxOutputBytes: bytes, timeout: 60 },
      );
      if (result.code !== 0)
        throw new UserError(
          `AI レビュー差分の取得に失敗、またはサイズ上限を超えました。PR を分割してください: ${result.stderr.slice(-500)}`,
        );
      return result.stdout;
    };
    const range = `${base}...HEAD`;
    const files = (
      await command(['--name-only', '--no-renames', '-z', range], limits.max_diff_bytes)
    )
      .split('\0')
      .filter(Boolean);
    if (files.length > limits.max_diff_files)
      throw new UserError('AI レビュー差分のファイル数上限を超えました。PR を分割してください');
    let result = await command(['--stat', range], limits.max_diff_bytes);
    for (const file of files) {
      const remaining = limits.max_diff_bytes - Buffer.byteLength(result);
      if (remaining <= 0)
        throw new UserError('AI レビュー差分のバイト上限を超えました。PR を分割してください');
      result += await command(['--no-renames', range, '--', file], remaining);
      if (Buffer.byteLength(result) > limits.max_diff_bytes)
        throw new UserError('AI レビュー差分のバイト上限を超えました。PR を分割してください');
      if (result.split('\n').length > limits.max_diff_lines)
        throw new UserError('AI レビュー差分の行数上限を超えました。PR を分割してください');
    }
    return result;
  }
  async modes(dir: string, sha: string): Promise<Map<string, string>> {
    const tree = await this.command(dir, ['ls-tree', '-r', '-z', sha]);
    return new Map(
      tree
        .split('\0')
        .filter(Boolean)
        .map((line) => {
          const tab = line.indexOf('\t');
          return [line.slice(tab + 1), line.slice(0, 6)];
        }),
    );
  }
  async referenceRepos(
    target: Repository,
    root: string,
    signal?: AbortSignal,
  ): Promise<{ repo: string; sha: string; path: string }[]> {
    const refs = [];
    for (const repo of this.config.value.repositories.filter(
      (r) => r.enabled && r.alias !== target.alias,
    )) {
      const dir = inside(root, repo.alias);
      await this.command(this.config.repoDir(repo), ['fetch', 'origin'], signal, true);
      const sha = await this.command(
        this.config.repoDir(repo),
        ['rev-parse', `origin/${repo.base_branch}`],
        signal,
      );
      try {
        await access(path.join(dir, '.git'));
      } catch {
        await mkdir(path.dirname(dir), { recursive: true });
        await this.command(
          this.config.root,
          ['clone', '--no-hardlinks', this.config.repoDir(repo), dir],
          signal,
        );
      }
      if (await this.dirty(dir))
        throw new UserError(`参照 repo ${repo.alias} に未保存の変更があります`);
      await this.command(dir, ['fetch', 'origin'], signal);
      await this.command(dir, ['checkout', '--detach', sha], signal);
      refs.push({ repo: repo.github, sha, path: dir });
    }
    return refs;
  }
}
