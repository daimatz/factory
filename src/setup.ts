import { access, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { stringify } from 'yaml';
import { Config, projectSchema, repoSchema, Repository, githubRepository } from './config.js';
import { GitHub } from './github.js';
import { Git } from './git.js';
import { Store } from './store.js';
import { checked, lock } from './process.js';
import {
  applyEnvironment,
  environmentStatus,
  profileEnvironment,
  osIdentity,
} from './environment.js';
import {
  atomicWrite,
  confined,
  processEnv,
  errorMessage,
  inside,
  readOptional,
  UserError,
} from './util.js';
import { states } from './types.js';
import { configureGitHubApp } from './github-setup.js';
import { configureDiscord } from './discord-setup.js';
import { checkAI, selectAI } from './ai-cli.js';
import { proposeConfiguration, reviewConfiguration } from './configure.js';
import { reviewDependencies } from './dependencies.js';

export function repoName(input: string): string {
  const name = input
    .replace(/^https:\/\/github\.com\//, '')
    .replace(/^git@github\.com:/, '')
    .replace(/\.git$/, '')
    .replace(/\/$/, '');
  if (!githubRepository.safeParse(name).success)
    throw new UserError(`GitHub の owner/repo を指定してください: ${input}`);
  return name;
}
export async function setup(
  root: string,
  options: {
    project?: string;
    repos?: string[];
    connect?: boolean;
    discord?: boolean;
    application?: string;
    guild?: string;
    channel?: string;
    restore?: boolean;
    githubApp?: boolean;
    githubPort?: number;
    discordBot?: boolean;
    discordPort?: number;
    ai?: string;
    aiModel?: string;
    redetect?: boolean;
    hint?: string;
    yes?: boolean;
    installDeps?: boolean;
  },
): Promise<Config> {
  if (options.githubApp && options.connect === false)
    throw new UserError('--github-app と --no-connect は同時に指定できません');
  if (
    options.connect === false &&
    (options.ai || options.aiModel || options.redetect || options.hint || options.installDeps)
  )
    throw new UserError('AI の選択・設定検出は --no-connect と同時に指定できません');
  if (options.discordBot && (options.connect === false || options.discord === false))
    throw new UserError('--discord-bot は --no-connect / --no-discord と同時に指定できません');
  if (options.discordBot && (options.application || options.guild || options.channel))
    throw new UserError('--discord-bot では ID の指定は不要です。画面で接続先を選択してください');
  await mkdir(root, { recursive: true });
  await Config.loadSecrets(root);
  let config: Config;
  const fresh = !(await readOptional(path.join(root, 'config/factory.yaml')));
  if (!fresh) config = await Config.load(root);
  else {
    if (options.restore) throw new UserError('復元する config/factory.yaml がありません');
    if (!options.project) throw new UserError('--project を指定してください');
    config = new Config(
      root,
      projectSchema.parse({ version: 1, project: { name: options.project } }),
    );
  }
  if (options.project && config.value.project.name !== options.project)
    throw new UserError('この VM には別プロジェクトが登録済みです');
  if (options.discord === false) config.value.discord.enabled = false;
  if (options.application) config.value.discord.application_id = options.application;
  if (options.guild) config.value.discord.guild_id = options.guild;
  if (options.channel) config.value.discord.channel_id = options.channel;
  const added = new Set<string>();
  for (const input of options.repos ?? []) {
    const name = repoName(input);
    if (config.value.repositories.some((r) => r.github.toLowerCase() === name.toLowerCase()))
      continue;
    let alias = name.split('/')[1]!.replace(/[^\w-]/g, '-');
    if (config.value.repositories.some((r) => r.alias === alias))
      alias = name.replace(/[^\w-]/g, '-');
    const repo: Repository = {
      alias,
      github: name,
      config: `repositories/${alias}.yaml`,
      base_branch: 'main',
      enabled: true,
    };
    config.value.repositories.push(repo);
    added.add(name);
  }
  if (options.connect !== false) await selectAI(config, options, fresh);
  await config.initializeDirs();
  await config.save();
  await atomicWrite(
    path.join(root, 'config/secrets.env.example'),
    '# 実値は ../secrets.env に保存してください\nGITHUB_TOKEN=\nDISCORD_BOT_TOKEN=\n# 任意: Web から設定を保存する場合は32バイト以上のランダム値\nFACTORY_CONFIG_WRITE_TOKEN=\n# 任意: GitHub Webhook 利用時\nGITHUB_WEBHOOK_SECRET=\n',
  );
  if (!(await readOptional(path.join(root, '.gitignore'))))
    await atomicWrite(
      path.join(root, '.gitignore'),
      'secrets.env\nsecrets/\ndata/\nrepositories/\nworkspaces/\n',
    );
  if (options.githubApp) await configureGitHubApp(config, options.githubPort);
  const github = new GitHub(config),
    git = new Git(config, github);
  const detectionTargets: { repo: Repository; fresh: boolean }[] = [];
  for (const repo of config.value.repositories) {
    if (options.connect !== false) {
      const meta = await github.repo(repo.github);
      if (
        added.has(repo.github) ||
        !(await readOptional(inside(path.join(root, 'config'), repo.config)))
      )
        repo.base_branch = meta.default_branch;
      if (!meta.has_issues)
        throw new UserError(`${repo.github}: GitHub Issues を有効にしてください`);
      await git.clone(repo);
      await github.ensureLabel(repo.github, config.value.tickets.start_label);
      for (const state of states)
        await github.ensureLabel(repo.github, config.value.tickets.status_label_prefix + state);
    }
    if (!(await readOptional(inside(path.join(root, 'config'), repo.config)))) {
      await config.saveRepo(repo, repoSchema.parse({ version: 1 }));
      if (options.connect !== false) detectionTargets.push({ repo, fresh: true });
    } else if (
      options.connect !== false &&
      (options.redetect || !(await config.repoConfig(repo)).verification.required_commands.length)
    ) {
      detectionTargets.push({ repo, fresh: false });
    }
  }
  await config.save();
  if (!(await readOptional(path.join(root, 'config/environment.yaml')))) {
    const tools = [];
    for (const [name, argv] of [
      ['node', ['node', '--version']],
      ['git', ['git', '--version']],
    ] as const)
      tools.push({ name, argv: [...argv], version: await checked([...argv]) });
    const os = await readOptional('/etc/os-release');
    await atomicWrite(
      path.join(root, 'config/environment.yaml'),
      stringify({
        version: 1,
        base: {
          platform: `${process.platform}/${process.arch}`,
          ...(os ? { os: osIdentity(os) } : {}),
        },
        factory: { version: '0.1.0' },
        bootstrap: ['bootstrap/10-tools.sh'],
        inventory: { tools },
        profiles: {},
      }),
    );
    await atomicWrite(
      path.join(root, 'config/bootstrap/10-tools.sh'),
      '#!/bin/sh\nset -eu\n# OS パッケージ・ランタイムの導入手順を固定版で追加してください。\n# 再実行可能な構築手順をここに保存します。\ncommand -v git >/dev/null\ncommand -v node >/dev/null\n',
      0o700,
    );
  }
  const store = new Store(path.join(config.dataDir, 'factory.sqlite'));
  try {
    if (options.restore) {
      store.set('paused', true);
      for (const task of store.tasks()) {
        delete task.verification;
        delete task.implementation.approval;
        task.generation++;
        if (!['completed', 'cancelled', 'rejected'].includes(task.state)) {
          task.previousState = task.design.mergedSha
            ? task.implementation.pr
              ? 'verifying'
              : 'implementing'
            : task.design.pr
              ? 'design_reviewing'
              : 'designing';
          task.state = 'paused';
          task.reason = 'VM 復元後の確認・再検証を待っています';
        }
        store.save(task, task.generation - 1);
      }
    }
  } finally {
    store.close();
  }
  let pending = false;
  for (const { repo, fresh: newRepo } of detectionTargets) {
    const proposal = await proposeConfiguration(config, repo, {
      profile: config.value.ai.profiles.author!,
      hint: options.hint,
      git,
    });
    if (!(await reviewConfiguration(config, repo, proposal, options.yes || newRepo, git)))
      pending = true;
  }
  if (pending)
    throw new UserError(
      '未反映の設定案があります。表示された factory configure <repo> --apply で反映してください',
    );
  let dependenciesReady = true;
  if (options.connect !== false && !options.restore)
    for (const repo of config.value.repositories)
      if (
        !(await reviewDependencies(config, repo, {
          yes: options.installDeps,
          git,
          skipCompleted: true,
        }))
      )
        dependenciesReady = false;
  // Re-detection must be able to replace a failed approved plan before it is replayed.
  // If the replacement was declined, do not fall back to executing the old plan.
  if (!options.restore && dependenciesReady) {
    const environmentStore = new Store(path.join(config.dataDir, 'factory.sqlite'));
    try {
      await applyEnvironment(config, environmentStore);
    } finally {
      environmentStore.close();
    }
  }
  if (options.discordBot) await configureDiscord(config, options.discordPort);
  return config;
}
export async function doctor(
  config: Config,
  store: Store,
  verify = false,
): Promise<{ name: string; ok: boolean; message: string }[]> {
  if (!verify) return doctorChecks(config, store, false);
  const unlock = await lock(path.join(config.dataDir, 'maintenance.lock')),
    wasPaused = store.get('paused', false);
  store.set('paused', true);
  try {
    if (store.get<number>('worker.heartbeat', 0) > Date.now() - 15000)
      throw new UserError('実行中の処理が停止してから doctor --verify を再実行してください');
    const checks = await doctorChecks(config, store, true);
    if (!wasPaused && checks.every((c) => c.ok)) store.set('paused', false);
    return checks;
  } finally {
    await unlock();
  }
}
async function doctorChecks(
  config: Config,
  store: Store,
  verify = false,
): Promise<{ name: string; ok: boolean; message: string }[]> {
  const checks: { name: string; ok: boolean; message: string }[] = [];
  const check = async (name: string, fn: () => Promise<string>) => {
    try {
      checks.push({ name, ok: true, message: await fn() });
    } catch (e) {
      checks.push({ name, ok: false, message: errorMessage(e) });
    }
  };
  const github = new GitHub(config);
  await check('VM 環境', async () => {
    const e = await environmentStatus(config, store);
    if (!e.valid) throw new UserError(JSON.stringify(e.checks));
    return '環境定義と一致';
  });
  await check('AI', async () => {
    for (const p of Object.values(config.value.ai.profiles)) await checkAI(p);
    return '実行コマンド設定を確認（認証・AI 呼び出しは未検証）';
  });
  if (config.value.discord.enabled)
    await check('Discord', async () => {
      const d = config.value.discord;
      if (!d.application_id || !d.guild_id || !d.channel_id || !process.env[d.bot_token_env])
        throw new UserError('Application ID、guild ID、channel ID、Bot トークンを設定してください');
      const res = await fetch(`https://discord.com/api/v10/channels/${d.channel_id}`, {
        headers: { Authorization: `Bot ${process.env[d.bot_token_env]}` },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new UserError(`チャンネル取得: ${res.status}`);
      return 'チャンネルに接続可能（投稿・スレッド作成は起動時に確認）';
    });
  for (const repo of config.value.repositories.filter((r) => r.enabled)) {
    await check(repo.github, async () => {
      const rc = await config.repoConfig(repo);
      await access(path.join(config.repoDir(repo), '.git'));
      const meta = await github.repo(repo.github);
      if (!meta.has_issues) throw new UserError('Issues が無効');
      await github.issues(repo.github, config.value.tickets.start_label);
      if (!rc.verification.required_commands.length) throw new UserError('検証コマンドが未設定');
      return 'clone・Issue 取得・設定を確認（PR 作成・マージ操作は未検証）';
    });
    if (verify)
      await check(repo.github + ' 検証', async () => {
        const git = new Git(config, github),
          relative = `doctor-${repo.alias}-${Date.now()}`;
        const workspace = await git.workspace(repo, relative, `factory/doctor-${Date.now()}`);
        const rc = await config.repoConfig(repo);
        for (const name of [
          ...(rc.commands.install ? ['install'] : []),
          ...rc.verification.required_commands,
        ]) {
          const cmd = rc.commands[name]!;
          await checked(cmd.argv, {
            cwd: await confined(workspace.dir, cmd.cwd),
            timeout: cmd.timeout_seconds,
            env: processEnv({
              ...(await profileEnvironment(config, rc.environment.profile)),
              ...rc.environment.env,
              ...cmd.env,
            }),
          });
        }
        if (!rc.verification.required_commands.length) throw new UserError('検証コマンドが未設定');
        return '登録コマンドが成功';
      });
  }
  return checks;
}
