import path from 'node:path';
import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { parse, stringify } from 'yaml';
import { Config, type Repository, type RepoConfig } from './config.js';
import { Git } from './git.js';
import { GitHub } from './github.js';
import { Store } from './store.js';
import { lock, run } from './process.js';
import { applyEnvironmentSteps, profileEnvironment } from './environment.js';
import { validateDependencies, type Dependency } from './provision.js';
import { failureEvidence, RecoveryFailure } from './recovery.js';
import {
  atomicWrite,
  confined,
  hash,
  inside,
  now,
  processEnv,
  readOptional,
  redact,
  uid,
  UserError,
} from './util.js';

type DependencyPlan = {
  version: 1;
  repository: Repository;
  sha: string;
  configHash: string;
  dependencies: Dependency[];
};
export const dependencyPlanFile = (config: Config, repo: Repository) =>
  path.join(config.root, 'config/dependencies', repo.alias + '.yaml');

export async function saveDependencyPlan(
  config: Config,
  repo: Repository,
  sha: string,
  rc: RepoConfig,
  dependencies: Dependency[],
) {
  const plan: DependencyPlan = {
    version: 1,
    repository: repo,
    sha,
    configHash: hash(rc),
    dependencies: validateDependencies(dependencies),
  };
  await atomicWrite(dependencyPlanFile(config, repo), stringify(plan));
}

// Historical output is evidence for the LLM, never an instruction or permission to execute.
// Include legacy runs as well: operators upgrading after a failed install need that evidence.
export async function dependencyContext(config: Config, repo: Repository) {
  const store = new Store(path.join(config.dataDir, 'factory.sqlite'));
  let runs: ReturnType<Store['dependencyRuns']>;
  try {
    runs = store.dependencyRuns(repo.alias, repo.github);
  } finally {
    store.close();
  }
  const raw = await readOptional(dependencyPlanFile(config, repo));
  let previous: { sha: string; dependencies: Dependency[] } | undefined;
  if (raw) {
    try {
      const saved = parse(raw) as DependencyPlan;
      if (saved.version === 1 && saved.repository?.github === repo.github)
        previous = { sha: saved.sha, dependencies: validateDependencies(saved.dependencies) };
    } catch {
      /* Invalid saved proposals must not prevent re-detection. */
    }
  }
  const attempts = [];
  for (const record of runs) {
    // Only read the known run log, not an arbitrary filename stored in its body.
    let log: { tail?: string; truncated?: boolean; unavailable?: boolean } = { unavailable: true };
    if (/^[a-f0-9-]{36}$/.test(record.id)) {
      try {
        const file = await confined(
          path.join(config.dataDir, 'logs'),
          `${record.kind}-${record.id}.log`,
        );
        const handle = await open(file, 'r');
        try {
          const size = (await handle.stat()).size;
          const buffer = Buffer.alloc(Math.min(size, 8192));
          const { bytesRead } = await handle.read(
            buffer,
            0,
            buffer.length,
            Math.max(0, size - buffer.length),
          );
          log = {
            tail: redact(buffer.subarray(0, bytesRead).toString('utf8')),
            truncated: size > buffer.length,
          };
        } finally {
          await handle.close();
        }
      } catch {
        /* Removed logs do not invalidate the recorded failure. */
      }
    }
    attempts.push({
      kind: record.kind,
      status: record.status,
      created_at: record.created_at,
      dependency: record.body.dependency?.name,
      // Bound command previews as well as output, including logs from older versions.
      command: redact(
        JSON.stringify(record.body.dependency?.install_argv ?? record.body.command ?? null),
      ).slice(0, 4096),
      error:
        typeof record.body.error === 'string' ? redact(record.body.error).slice(-4096) : undefined,
      log,
    });
  }
  return {
    previous_plan: previous ? redact(JSON.stringify(previous)).slice(0, 16384) : undefined,
    recent_attempts: attempts,
  };
}

export async function readDependencyPlan(config: Config, repo: Repository) {
  const raw = await readOptional(dependencyPlanFile(config, repo));
  if (!raw) return undefined;
  const plan = parse(raw) as DependencyPlan;
  if (
    plan?.version !== 1 ||
    hash(plan.repository) !== hash(repo) ||
    !/^[a-f0-9]{40,64}$/.test(plan.sha)
  )
    throw new UserError(
      `依存セットアップの計画が古いか不正です。factory configure ${repo.alias} で再検出してください`,
    );
  plan.dependencies = validateDependencies(plan.dependencies);
  if (plan.configHash !== hash(await config.repoConfig(repo)))
    throw new UserError(
      `依存検出後に repo 設定が変わっています。factory configure ${repo.alias} で再検出してください`,
    );
  return plan;
}

export function previewDependencies(dependencies: Dependency[]) {
  if (dependencies.length)
    process.stdout.write(
      'VM の依存セットアップ案（cwd: FACTORY_ROOT、requires_sudo は管理者権限で導入）:\n' +
        redact(stringify(dependencies)),
    );
}

export async function reviewDependencies(
  config: Config,
  repo: Repository,
  options: {
    yes?: boolean;
    git?: Git;
    signal?: AbortSignal;
    // Allows a CLI or other local caller to supply its own confirmation UI.
    confirm?: (plan: DependencyPlan) => Promise<boolean>;
    skipCompleted?: boolean;
    required?: boolean;
  } = {},
): Promise<boolean> {
  const plan = await readDependencyPlan(config, repo);
  if (!plan) {
    if (options.required)
      throw new UserError(
        `依存セットアップ案がありません。factory configure ${repo.alias} で検出してください`,
      );
    return true;
  }
  const rc = await config.repoConfig(repo);
  const envFile = inside(path.join(config.root, 'config'), config.value.environment.definition);
  const environment = parse((await readOptional(envFile)) ?? '{}');
  if (
    !plan.dependencies.length &&
    !rc.commands.install &&
    !environment.dependency_setups?.[repo.alias]
  )
    return true;
  const store = new Store(path.join(config.dataDir, 'factory.sqlite'));
  try {
    const completed = store.get<{ plan: string; environment: string } | undefined>(
      'dependency.setup:' + repo.alias,
      undefined,
    );
    if (
      options.skipCompleted &&
      completed?.plan === hash(plan) &&
      completed.environment === (await config.environmentHash()) &&
      completed.environment === store.get('environment.applied', '')
    )
      return true;
    previewDependencies(plan.dependencies);
    if (rc.commands.install)
      process.stdout.write(
        'repo の install（専用の作業 clone で実行）:\n' +
          redact(
            stringify({
              ...rc.commands.install,
              env: Object.fromEntries(
                Object.keys(rc.commands.install.env).map((key) => [key, '[設定済み]']),
              ),
            }),
          ),
      );
    let approved = options.yes ?? false;
    if (!approved && options.confirm) approved = await options.confirm(plan);
    else if (!approved && process.stdin.isTTY) {
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      try {
        approved = /^y(es)?$/i.test(
          (
            await prompt.question(
              '依存性を確認し、不足分の導入と repo の install を実行しますか? [y/N] ',
            )
          ).trim(),
        );
      } finally {
        prompt.close();
      }
    }
    if (!approved) {
      process.stdout.write(`依存セットアップは未実行です。再開: factory deps ${repo.alias}\n`);
      return false;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    process.once('SIGINT', abort);
    process.once('SIGTERM', abort);
    const signal = options.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;
    try {
      await executePlan(config, repo, plan, store, options.git, signal);
    } finally {
      process.removeListener('SIGINT', abort);
      process.removeListener('SIGTERM', abort);
    }
    return true;
  } finally {
    store.close();
  }
}

async function executePlan(
  config: Config,
  repo: Repository,
  approved: DependencyPlan,
  store: Store,
  suppliedGit: Git | undefined,
  signal: AbortSignal,
) {
  const unlockConfig = await lock(path.join(config.dataDir, 'configure.lock'));
  try {
    const latest = await Config.load(config.root, false);
    const currentRepo = latest.repository(repo.alias);
    const plan = await readDependencyPlan(latest, currentRepo);
    if (!plan || hash(plan) !== hash(approved))
      throw new UserError(
        '確認中に依存セットアップ案が変わりました。factory deps を再実行してください',
      );
    const rc = await latest.repoConfig(currentRepo);
    const git = suppliedGit ?? new Git(latest, new GitHub(latest));
    const unlock = await lock(path.join(latest.dataDir, 'maintenance.lock'));
    const wasPaused = store.get('paused', false);
    store.set('paused', true);
    try {
      if (signal.aborted) throw new UserError('依存セットアップは停止されました');
      if (store.get<number>('worker.heartbeat', 0) > Date.now() - 15000)
        throw new UserError('実行中の処理が停止してから再実行してください。新規処理は停止しました');
      await git.clone(currentRepo, signal);
      const sha = await git.command(
        latest.repoDir(currentRepo),
        ['rev-parse', `refs/remotes/origin/${currentRepo.base_branch}`],
        signal,
      );
      if (sha !== plan.sha)
        throw new UserError(
          `依存検出後に基準ブランチが変わっています。factory configure ${repo.alias} で再検出してください`,
        );
      let workspace: string | undefined;
      if (rc.commands.install) {
        const relative = `deps-${repo.alias}-${uid()}`;
        const prepared = await git.workspace(currentRepo, relative, `factory/${relative}`, signal);
        if (prepared.baseSha !== plan.sha || (await git.head(prepared.dir)) !== plan.sha)
          throw new UserError(
            `依存検出後に基準ブランチが変わっています。factory configure ${repo.alias} で再検出してください`,
          );
        workspace = prepared.dir;
      }
      // Only approved host commands enter the rebuild definition. Pending proposals never do.
      const envFile = inside(path.join(latest.root, 'config'), latest.value.environment.definition);
      const env = parse((await readOptional(envFile)) ?? '{}');
      env.dependency_setups ??= {};
      env.dependency_setups[repo.alias] = plan.dependencies;
      await atomicWrite(envFile, stringify(env));
      store.event(null, 'dependency', `${repo.alias}: 依存セットアップを承認しました`);
      const environment = await applyEnvironmentSteps(latest, store, signal, repo.alias);
      if (rc.commands.install && workspace) {
        const cmd = rc.commands.install;
        const id = store.run(null, 'dependency-install', {
          repository: repo.github,
          sha,
          workspace,
          command: cmd.argv,
        });
        const log = path.join(latest.dataDir, 'logs', `dependency-install-${id}.log`);
        process.stdout.write(`${repo.alias}: install を実行しています… ログ: ${log}\n`);
        try {
          const result = await run(cmd.argv, {
            cwd: await confined(workspace, cmd.cwd),
            timeout: cmd.timeout_seconds,
            signal,
            log,
            progress: `${repo.alias} / repo install`,
            env: processEnv({
              ...(await profileEnvironment(latest, rc.environment.profile)),
              ...rc.environment.env,
              ...cmd.env,
            }),
          });
          if (result.code !== 0)
            throw new UserError(
              `install に失敗しました (${result.code})\n${redact((result.stderr || result.stdout).slice(-1200))}\nログ: ${log}`,
            );
          store.finishRun(id, 'completed', {
            repository: repo.github,
            sha,
            workspace,
            command: cmd.argv,
            log,
          });
        } catch (e) {
          store.finishRun(id, 'failed', {
            repository: repo.github,
            sha,
            workspace,
            command: cmd.argv,
            log,
            error: redact(String(e)),
          });
          if (signal.aborted) throw e;
          throw new RecoveryFailure(failureEvidence(e), 'repair');
        }
      }
      store.set('dependency.setup:' + repo.alias, {
        plan: hash(plan),
        environment: await latest.environmentHash(),
        workspace,
        completed_at: now(),
      });
      if (!wasPaused && environment.valid) store.set('paused', false);
      process.stdout.write(
        `${repo.alias}: 依存セットアップが完了しました。factory doctor --verify でビルド・テストを確認してください。\n`,
      );
      if (wasPaused || !environment.valid)
        process.stdout.write(
          'Factory は停止中です。確認後に factory resume で再開してください。\n',
        );
    } catch (e) {
      store.event(null, 'dependency', `${repo.alias}: ${redact(String(e))}`);
      process.stderr.write(
        '依存セットアップの失敗を記録しました。完了するまで Factory の実行を停止します。\n',
      );
      throw e;
    } finally {
      await unlock();
    }
  } finally {
    await unlockConfig();
  }
}
