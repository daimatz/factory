import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setup } from '../src/setup.js';
import { Store } from '../src/store.js';
import { GitHub } from '../src/github.js';
import { Git } from '../src/git.js';
import { Service } from '../src/service.js';
import { Engine } from '../src/engine.js';
import { checked } from '../src/process.js';
import { hash } from '../src/util.js';
import type { AgentInput, AgentPort } from '../src/agent.js';
import type { Comment, DesignFeedback, Issue, Pull, AgentResult, Task } from '../src/types.js';

export const result: AgentResult = {
  summary: '要件・設計と実装を確認しました',
  questions: [],
  findings: [],
  risk: 'low',
  design_changed: false,
  acceptance: [
    {
      criterion: 'README に利用手順を追加する',
      evidence: 'README.md の差分と検証コマンドを確認',
      passed: true,
    },
  ],
};
const clone = <T>(v: T): T => structuredClone(v);
export class LocalGit extends Git {
  constructor(
    config: any,
    github: any,
    public remote: string,
  ) {
    super(config, github);
  }
  override command(cwd: string, args: string[], signal?: AbortSignal, _network = false) {
    return super.command(
      cwd,
      args.map((arg) =>
        /^https:\/\/github.com\/acme\/(web|api)\.git$/.test(arg) ? this.remote : arg,
      ),
      signal,
      false,
    );
  }
}
export class FakeGitHub extends GitHub {
  issueValue: Issue = {
    id: 100,
    number: 1,
    title: 'README に手順を追加',
    body: '利用手順を日本語で記載してください。',
    html_url: 'https://github.com/acme/web/issues/1',
    state: 'open',
    labels: [],
    updated_at: new Date().toISOString(),
    user: { login: 'human', type: 'User' },
  };
  commentValues: any[] = [];
  pullComments = new Map<number, (Comment & { key?: string })[]>();
  pullValues: Pull[] = [];
  statusValues: any[] = [];
  createdBodies: string[] = [];
  mergeCalls: any[] = [];
  reports: any[] = [];
  gateAllowed = true;
  approvals = new Map<number, { actor: string; sha: string; at: string }>();
  lostCreate = false;
  createdIssues = 0;
  constructor(
    config: any,
    public remote: string,
  ) {
    super(config);
  }
  override async repo() {
    return { default_branch: 'main', has_issues: true };
  }
  override async issue() {
    return clone(this.issueValue);
  }
  override async issues() {
    return [clone(this.issueValue)];
  }
  override async comments(_repo: string, n: number) {
    return clone(n === 1 ? this.commentValues : (this.pullComments.get(n) ?? []));
  }
  override async createIssue(_repo: string, title: string, body: string) {
    this.createdIssues++;
    this.issueValue = { ...this.issueValue, title, body };
    if (this.lostCreate) {
      this.lostCreate = false;
      throw new Error('connection lost after create');
    }
    return clone(this.issueValue);
  }
  override async commentOnce(_repo: string, n: number, text: string, key: string) {
    const comments = n === 1 ? this.commentValues : (this.pullComments.get(n) ?? []);
    let c = comments.find((c) => c.key === key);
    if (!c) {
      c = {
        id: n === 1 ? comments.length + 1 : n * 1000 + comments.length + 1,
        key,
        body: text,
        updated_at: new Date().toISOString(),
        user: { login: 'factory', type: 'Bot' },
      };
      comments.push(c);
      if (n !== 1) this.pullComments.set(n, comments);
    }
    return clone(c);
  }
  override async progress(_repo: string, _n: number, text: string, id: string) {
    const comment = await this.commentOnce(
      '',
      1,
      text + `\n<!-- factory:progress:${id} -->`,
      'progress:' + id,
    );
    return comment.id;
  }
  override async ensureLabel() {}
  override async closeIssue() {
    this.issueValue.state = 'closed';
    return {};
  }
  override async gitEnv() {
    return {};
  }
  override async branchSha(_repo: string, branch: string) {
    return checked(['git', 'rev-parse', 'refs/heads/' + branch], { cwd: this.remote });
  }
  override async findPull(_repo: string, branch: string) {
    return this.pullValues.find((p) => p.head.ref === branch);
  }
  override async pull(_repo: string, n: number) {
    const p = this.pullValues.find((p) => p.number === n)!;
    if (!p) throw new Error('PR missing');
    p.head.sha = await this.branchSha('', p.head.ref);
    p.base.sha = await this.branchSha('', p.base.ref);
    return clone(p);
  }
  override async ensurePull(
    repo: string,
    branch: string,
    base: string,
    _title: string,
    body: string,
    draft = false,
  ) {
    const old = await this.findPull(repo, branch);
    if (old) return this.pull(repo, old.number);
    const n = 10 + this.pullValues.length;
    this.createdBodies.push(body);
    this.pullValues.push({
      number: n,
      node_id: String(n),
      html_url: `https://github.com/acme/web/pull/${n}`,
      state: 'open',
      merged: false,
      draft,
      mergeable: true,
      mergeable_state: 'clean',
      head: { ref: branch, sha: await this.branchSha(repo, branch) },
      base: { ref: base, sha: await this.branchSha(repo, base) },
      merge_commit_sha: null,
    });
    return this.pull(repo, n);
  }
  override async ready(_repo: string, pr: Pull) {
    this.pullValues.find((p) => p.number === pr.number)!.draft = false;
  }
  override async draft(_repo: string, pr: Pull) {
    this.pullValues.find((p) => p.number === pr.number)!.draft = true;
  }
  override async closePull(_repo: string, n: number) {
    this.pullValues.find((p) => p.number === n)!.state = 'closed';
    return {};
  }
  override async files(_repo: string, n: number) {
    const pr = await this.pull('', n);
    const raw = await checked(['git', 'diff', '--numstat', `${pr.base.ref}...${pr.head.ref}`], {
      cwd: this.remote,
    });
    return raw
      ? await Promise.all(
          raw.split('\n').map(async (line) => {
            const [a, d, filename] = line.split('\t');
            return {
              filename: filename!,
              status: 'modified',
              additions: Number(a),
              deletions: Number(d),
              patch: await checked(
                ['git', 'diff', `${pr.base.ref}...${pr.head.ref}`, '--', filename!],
                { cwd: this.remote },
              ),
            };
          }),
        )
      : [];
  }
  override async approval(_repo: string, n: number, sha: string, after?: string) {
    const approval = this.approvals.get(n);
    return approval && approval.sha === sha && (!after || approval.at >= after)
      ? approval.actor
      : undefined;
  }
  override async designFeedback(
    repo: string,
    n: number,
    relayedIds: number[],
  ): Promise<DesignFeedback[]> {
    return (await this.comments(repo, n))
      .filter((c) => c.user.type !== 'Bot' || relayedIds.includes(c.id))
      .map((c) => ({ id: 'comment:' + c.id, author: c.user.login, body: c.body }));
  }
  override async reviewReport(_repo: string, n: number, body: string, key: string) {
    this.reports.push({ n, body, key });
  }
  override async status(_repo: string, sha: string, context: string, state: string) {
    this.statusValues.push({ sha, context, state });
    return {};
  }
  override async gate() {
    return {
      allowed: this.gateAllowed,
      reasons: this.gateAllowed ? [] : ['CI pending'],
      strict: true,
    };
  }
  override async checkFailures() {
    return [];
  }
  override async requestedChanges() {
    return [];
  }
  override async merge(_repo: string, n: number, sha: string, method: string) {
    const p = this.pullValues.find((p) => p.number === n)!;
    if ((await this.branchSha('', p.head.ref)) !== sha) throw new Error('SHA mismatch');
    this.mergeCalls.push({ n, sha, method });
    const admin = await mkdtemp(path.join(path.dirname(this.remote), 'merge-'));
    try {
      const git = new LocalGit(this.config, this, this.remote);
      await git.command(admin, ['clone', this.remote, '.']);
      await git.command(admin, ['checkout', p.base.ref]);
      await git.command(admin, ['merge', '--no-ff', '-m', 'merge fixture', 'origin/' + p.head.ref]);
      await git.command(admin, ['push', 'origin', p.base.ref]);
      p.merged = true;
      p.state = 'closed';
      p.merge_commit_sha = await git.head(admin);
      return { merged: true, sha: p.merge_commit_sha, message: 'merged' };
    } finally {
      await rm(admin, { recursive: true, force: true });
    }
  }
}
export class FakeAgent implements AgentPort {
  calls: AgentInput[] = [];
  hook?: (input: AgentInput) => Promise<AgentResult | undefined>;
  async execute(_profile: any, input: AgentInput, artifactDir: string, _signal: AbortSignal) {
    this.calls.push(clone(input));
    const override = await this.hook?.(input);
    if (!input.review) {
      const file = path.join(
        input.workspace,
        input.phase === 'design' ? input.designPath : 'README.md',
      );
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(
        file,
        input.phase === 'design'
          ? `# 設計 ${input.task.design.number} / ${this.calls.length}\n\n` +
              '利用手順を日本語で追記する。既存の動作には影響しない。受け入れ条件は README と検証結果を確認する。\n'.repeat(
                5,
              )
          : '# Example\n\n利用手順を追加しました。\n' + this.calls.length + '\n',
      );
    }
    await mkdir(artifactDir, { recursive: true });
    const log = path.join(artifactDir, 'agent.log');
    await writeFile(log, 'fixture agent');
    return { result: clone(override ?? result), milliseconds: 1, log };
  }
}
export async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'factory-test-')),
    root = path.join(dir, 'factory');
  const config = await setup(root, {
    project: 'example',
    repos: ['acme/web'],
    connect: false,
  });
  const rc = await config.repoConfig(config.value.repositories[0]!);
  rc.commands.test = {
    argv: [process.execPath, '-e', 'process.exit(0)'],
    cwd: '.',
    timeout_seconds: 10,
    env: {},
  };
  rc.verification.required_commands = ['test'];
  await config.saveRepo(config.value.repositories[0]!, rc);
  const remote = path.join(dir, 'remote.git');
  await checked(['git', 'init', '--bare', '--initial-branch=main', remote]);
  const github = new FakeGitHub(config, remote),
    git = new LocalGit(config, github, remote);
  const initial = path.join(dir, 'initial');
  await mkdir(initial);
  await git.command(initial, ['init', '--initial-branch=main']);
  await writeFile(path.join(initial, 'README.md'), '# Example\n');
  await git.command(initial, ['add', '.']);
  await git.command(initial, ['commit', '-m', 'initial']);
  await git.command(initial, ['remote', 'add', 'origin', remote]);
  await git.command(initial, ['push', 'origin', 'main']);
  await git.clone(config.value.repositories[0]!);
  const store = new Store(path.join(config.dataDir, 'factory.sqlite')),
    service = new Service(config, store, github),
    agent = new FakeAgent(),
    engine = new Engine(service, git, agent);
  return {
    dir,
    root,
    config,
    store,
    github,
    git,
    service,
    agent,
    engine,
    async close() {
      await engine.stop();
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
export async function advance(f: Awaited<ReturnType<typeof fixture>>, id: string, target: string) {
  for (let n = 0; n < 20; n++) {
    const task = f.store.task(id);
    if (task.state === target) return task;
    await f.engine.step(task, new AbortController().signal);
  }
  throw new Error('state did not reach ' + target + ': ' + f.store.task(id).state);
}
export async function approve(f: Awaited<ReturnType<typeof fixture>>, task: Task) {
  if (task.state === 'awaiting_design_approval') {
    f.github.approvals.set(task.design.pr!, {
      actor: 'human',
      sha: task.design.sha!,
      at: new Date().toISOString(),
    });
    await f.engine.step(task, new AbortController().signal);
    return f.store.task(task.id);
  }
  const rev = task.implementation;
  return f.service.action(task.id, 'approve', {
    actor: 'human',
    source: 'web',
    sha: rev.sha,
    inputHash: task.inputHash,
  });
}
