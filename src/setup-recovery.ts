import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { stringify } from 'yaml';
import { type AIProfile, Config, type Repository } from './config.js';
import {
  applyConfiguration,
  assertProposalFresh,
  proposeConfiguration,
  savedProposal,
  type DetectionRunner,
  type Proposal,
} from './configure.js';
import { readDependencyPlan, reviewDependencies } from './dependencies.js';
import { Git } from './git.js';
import { GitHub } from './github.js';
import { Store } from './store.js';
import { lock, run } from './process.js';
import {
  failureEvidence,
  recoveryAction,
  recoveryDecision,
  RecoveryFailure,
  type RecoveryState,
  withRecoverySignal,
} from './recovery.js';
import { hash, redact, UserError } from './util.js';

type Confirmation = {
  kind: 'configuration' | 'investigation' | 'installation' | 'restart';
  repair: boolean;
  text: string;
};
export type SetupRecoveryOptions = {
  detect?: boolean | 'if-needed';
  profile?: AIProfile;
  aiHash?: string;
  hint?: string;
  configYes?: boolean;
  installYes?: boolean;
  git?: Git;
  runner?: DetectionRunner;
  signal?: AbortSignal;
  confirm?: (request: Confirmation) => Promise<boolean>;
  skipCompleted?: boolean;
  required?: boolean;
};
type Observation = { argv: string[]; cwd: string; code: number; stdout: string; stderr: string };
type Session = {
  state: RecoveryState;
  mode: 'detect' | 'proposal' | 'install' | 'retry';
  repairs: number;
  calls: number;
  error?: string;
  observations: Observation[];
  failedPlans: string[];
  pending?: string;
  authorizedPlan?: string;
  retry?: { due: number; plan: string; reason: string };
  selection?: { ai: Config['value']['ai']; aiHash: string; hint?: string };
};
const repairLimit = 3,
  callLimit = 8;

export async function recoverSetup(
  config: Config,
  repo: Repository,
  options: SetupRecoveryOptions = {},
) {
  const unlock = await lock(path.join(config.dataDir, `setup-recovery-${repo.alias}.lock`));
  const store = new Store(path.join(config.dataDir, 'factory.sqlite'));
  try {
    return await withRecoverySignal(async (signal) => {
      const key = 'setup.recovery:' + repo.alias;
      const old = store.get<Session | undefined>(key, undefined);
      const ask = async (kind: Confirmation['kind'], text: string, repair: boolean) => {
        if (signal.aborted) throw new RecoveryFailure('処理は停止されました', 'cancelled');
        if (options.confirm) return options.confirm({ kind, repair, text });
        if (!process.stdin.isTTY) return false;
        const prompt = createInterface({ input: process.stdin, output: process.stdout });
        try {
          return /^y(es)?$/i.test((await prompt.question(text + ' [y/N] ', { signal })).trim());
        } finally {
          prompt.close();
        }
      };
      const restartMessage = `復旧上限に達しました。原因を確認したら factory deps ${repo.alias} を対話端末で再実行してください。`;
      const restart = old?.state === 'exhausted';
      if (restart) {
        process.stdout.write(
          `${repo.alias}: 復旧 ${old.repairs}/${repairLimit}、AI ${old.calls}/${callLimit}\n`,
        );
        if (old.error) process.stdout.write(old.error + '\n');
        if (!(await ask('restart', '復旧回数をリセットして続行しますか?', true)))
          throw new UserError(restartMessage);
      }
      const detect =
        options.detect === true ||
        (options.detect === 'if-needed' && (!old || old.state === 'completed'));
      const session: Session =
        !old || old.state === 'completed' || restart
          ? {
              state: 'running',
              mode: detect || (restart && old.mode !== 'install') ? 'detect' : 'install',
              repairs: 0,
              calls: 0,
              observations: restart ? old.observations : [],
              failedPlans: restart ? old.failedPlans.slice(-repairLimit) : [],
              ...(restart ? { error: old.error, selection: old.selection } : {}),
            }
          : old;
      if (detect) {
        session.mode = 'detect';
        delete session.pending;
        delete session.retry;
      }
      if (!session.selection || detect)
        session.selection = {
          ai: structuredClone(config.value.ai),
          aiHash: options.aiHash ?? config.aiHash(),
          hint: options.hint,
        };
      else config.value.ai = structuredClone(session.selection.ai);
      let previousFailure = false;
      if (!old && options.detect !== true) {
        const proposal = await savedProposal(config, repo);
        if (proposal) {
          session.mode = 'proposal';
          session.pending = hash(proposal);
        }
      }
      if (!old && session.mode === 'install') {
        const plan = await readDependencyPlan(config, repo);
        const last = store.dependencyRuns(repo.alias, repo.github)[0];
        const rc = await config.repoConfig(repo);
        if (
          plan &&
          last?.status === 'failed' &&
          ((last.kind === 'dependency' &&
            last.body.dependency &&
            plan.dependencies.some((d) => hash(d) === hash(last.body.dependency))) ||
            (last.kind === 'dependency-install' &&
              last.body.sha === plan.sha &&
              last.body.command &&
              rc.commands.install &&
              hash(last.body.command) === hash(rc.commands.install.argv)))
        ) {
          session.mode = 'detect';
          session.repairs = 1;
          session.error = failureEvidence(last.body.error ?? '保存済みの依存導入が失敗しています');
          session.failedPlans.push(
            hash({ commands: rc.commands, dependencies: plan.dependencies, observations: [] }),
          );
          previousFailure = true;
        }
      }
      const save = (state: RecoveryState) => {
        session.state = state;
        store.set(key, session);
        store.event(
          null,
          'recovery',
          `${repo.alias}: ${state} (復旧 ${session.repairs}/${repairLimit}, AI ${session.calls}/${callLimit})${session.error ? '\n' + session.error : ''}`,
        );
      };
      const git = options.git ?? new Git(config, new GitHub(config));
      let initial = !previousFailure && !restart;
      const initialInstallYes = options.installYes && (detect || session.mode === 'install');
      const confirm = async (kind: Confirmation['kind'], text: string, yes = false) => {
        if (signal.aborted) throw new RecoveryFailure('処理は停止されました', 'cancelled');
        save('awaiting_approval');
        if (yes && initial) return true;
        return ask(kind, text, session.repairs > 0);
      };
      const pending = () => {
        process.stdout.write(`確認待ちの状態を保存しました。続行: factory deps ${repo.alias}\n`);
        return false;
      };
      try {
        for (;;) {
          try {
            if (signal.aborted) throw new RecoveryFailure('処理は停止されました', 'cancelled');
            if (session.mode === 'detect') {
              if ((await Config.load(config.root, false)).aiHash() !== session.selection.aiHash)
                throw new UserError(
                  '復旧中に AI 設定が変わりました。factory configure で再検出してください',
                );
              if (session.calls >= callLimit) {
                save('exhausted');
                throw new UserError('設定検出・調査の AI 呼び出し上限に達しました');
              }
              await git.clone(repo, signal);
              session.calls++;
              save(session.repairs ? 'repairing' : 'investigating');
              const proposal = await proposeConfiguration(config, repo, {
                profile: options.profile ?? config.value.ai.profiles.author!,
                git,
                runner: options.runner,
                aiHash: session.selection.aiHash,
                hint: session.selection.hint,
                signal,
                recovery: {
                  error: session.error,
                  observations: session.observations,
                  attempts_remaining: repairLimit - session.repairs,
                  retry_allowed: session.failedPlans.length > 0,
                },
              });
              session.mode = 'proposal';
              session.pending = hash(proposal);
              save('awaiting_approval');
            }
            if (session.mode === 'proposal') {
              const proposal = await savedProposal(config, repo);
              if (!proposal) {
                throw new UserError(
                  '保存した復旧案がありません。factory configure で再検出してください',
                );
              } else {
                if (hash(proposal) !== session.pending)
                  throw new UserError(
                    '保存した復旧案が変更されています。factory configure で再検出してください',
                  );
                if (proposal.detection.retry) {
                  if (!session.failedPlans.length)
                    throw new RecoveryFailure(
                      '再試行する導入失敗がありません。設定・調査・質問を提案してください',
                      'repair',
                    );
                  await assertProposalFresh(config, repo, proposal, git, signal);
                  const plan = await readDependencyPlan(config, repo);
                  if (!plan) throw new UserError('再試行する依存セットアップ案がありません');
                  session.retry = {
                    due: Date.now() + proposal.detection.retry.after_seconds * 1000,
                    plan: hash(plan),
                    reason: proposal.detection.retry.reason,
                  };
                  session.mode = 'retry';
                  delete session.pending;
                  save('waiting_retry');
                  continue;
                }
                if (proposal.detection.questions.length) {
                  session.error = proposal.detection.questions.join('\n');
                  save('waiting_input');
                  process.stdout.write(
                    `回答が必要です: ${session.error}\nfactory configure ${repo.alias} --hint "回答" で続行してください。\n`,
                  );
                  return false;
                }
                if (proposal.detection.investigation?.length) {
                  process.stdout.write(
                    '原因調査のコマンド（Factory ユーザーで実行）:\n' +
                      redact(stringify(proposal.detection.investigation)),
                  );
                  if (
                    !(await confirm(
                      'investigation',
                      'この調査を実行し、結果から修正案を作成しますか?',
                    ))
                  )
                    return pending();
                  session.observations = [
                    ...session.observations,
                    ...(await investigate(config, repo, proposal, git, store, signal)),
                  ].slice(-12);
                  while (Buffer.byteLength(JSON.stringify(session.observations)) > 65536)
                    session.observations.shift();
                  session.mode = 'detect';
                  delete session.pending;
                  initial = false;
                  save('investigating');
                  continue;
                }
                if (!proposal.detection.required_commands.length)
                  throw new RecoveryFailure(
                    '必須の検証がありません。検証方法を提案するか、未確定の要件を質問してください',
                    'repair',
                  );
                const fingerprint = hash({
                  commands: proposal.config.commands,
                  dependencies: proposal.detection.dependencies,
                  observations: session.observations,
                });
                if (session.failedPlans.includes(fingerprint))
                  throw new RecoveryFailure(
                    '失敗した案が新しい調査結果なしに繰り返されています。実機の仕様を調査し、原因を解消する案に修正してください',
                    'repair',
                  );
                process.stdout.write(`設定案を確認してください: ${proposal.detection.summary}\n`);
                process.stdout.write(
                  redact(
                    stringify({
                      commands: Object.fromEntries(
                        Object.entries(proposal.config.commands).map(([name, command]) => [
                          name,
                          {
                            ...command,
                            env: Object.fromEntries(
                              Object.keys(command.env).map((key) => [key, '[設定済み]']),
                            ),
                          },
                        ]),
                      ),
                      dependencies: proposal.detection.dependencies,
                      verification: proposal.config.verification,
                    }),
                  ),
                );
                if (
                  !(await confirm('configuration', 'この設定案を反映しますか?', options.configYes))
                )
                  return pending();
                await applyConfiguration(config, repo, git, hash(proposal), signal);
                session.selection.ai = structuredClone(config.value.ai);
                session.selection.aiHash = config.aiHash();
                delete session.pending;
                session.mode = 'install';
                save('running');
              }
            }
            if (session.mode === 'retry') {
              const retry = session.retry;
              if (!retry) throw new UserError('再試行の記録がありません');
              const plan = await readDependencyPlan(config, repo);
              if (!plan || hash(plan) !== retry.plan)
                throw new UserError(
                  '待機中に依存セットアップ案が変わりました。factory configure で再検出してください',
                );
              save('waiting_retry');
              while (retry.due > Date.now()) {
                const remaining = Math.ceil((retry.due - Date.now()) / 1000);
                process.stdout.write(
                  `${repo.alias}: ${remaining}秒後に同じ手順を再試行します: ${redact(retry.reason)}\n`,
                );
                await delay(Math.min(10000, retry.due - Date.now()), undefined, { signal });
              }
              session.mode = 'install';
              save('running');
            }
            save('running');
            const ready = await reviewDependencies(config, repo, {
              git,
              signal,
              skipCompleted: options.skipCompleted && initial,
              required: options.required,
              confirm: async (plan) => {
                if (session.retry && hash(plan) !== session.retry.plan)
                  throw new UserError(
                    '待機中に依存セットアップ案が変わりました。factory configure で再検出してください',
                  );
                if (session.retry?.plan === hash(plan) && session.authorizedPlan === hash(plan))
                  return true;
                const approved = await confirm(
                  'installation',
                  '依存性を確認し、不足分の導入と repo の install を実行しますか?',
                  initialInstallYes,
                );
                if (approved) {
                  session.authorizedPlan = hash(plan);
                  save('running');
                }
                return approved;
              },
            });
            if (!ready) {
              save('awaiting_approval');
              return pending();
            }
            delete session.error;
            delete session.retry;
            save('completed');
            return true;
          } catch (error) {
            session.error = failureEvidence(error);
            const action = recoveryAction(error, signal);
            const decision = recoveryDecision(action, session.repairs, repairLimit);
            if (decision === 'cancelled') {
              save('cancelled');
              throw error;
            }
            if (decision === 'human' || decision === 'exhausted' || session.state === 'exhausted') {
              if (session.state !== 'exhausted')
                save(decision === 'exhausted' ? 'exhausted' : 'waiting_input');
              throw new UserError(
                `${session.error}\n${session.state === 'exhausted' ? restartMessage : `条件を解消したら factory deps ${repo.alias} で続行できます。`}`,
              );
            }
            session.repairs++;
            initial = false;
            if (decision === 'retry') {
              const due =
                (error as { retryAt?: number }).retryAt ?? Date.now() + 1000 * session.repairs;
              if (due > Date.now() + 30000) {
                save('waiting_input');
                throw new UserError(
                  `${session.error}\n再試行可能時刻: ${new Date(due).toISOString()}`,
                );
              }
              save('running');
              await delay(Math.max(0, due - Date.now()), undefined, { signal });
              continue;
            }
            if (session.mode === 'install') {
              const rc = await config.repoConfig(repo);
              const plan = await readDependencyPlan(config, repo);
              session.failedPlans.push(
                hash({
                  commands: rc.commands,
                  dependencies: plan?.dependencies ?? [],
                  observations: session.observations,
                }),
              );
            }
            session.mode = 'detect';
            delete session.pending;
            delete session.retry;
            save('repairing');
            process.stdout.write(
              `失敗の証拠から、待機・再試行か手順の修正かを判断します (${session.repairs}/${repairLimit})。変更したコマンドは再承認後に実行します。\n`,
            );
          }
        }
      } finally {
        if (signal.aborted) save('cancelled');
      }
    }, options.signal);
  } finally {
    store.close();
    await unlock();
  }
}

async function investigate(
  config: Config,
  repo: Repository,
  proposal: Proposal,
  git: Git,
  store: Store,
  signal: AbortSignal,
): Promise<Observation[]> {
  const unlockConfig = await lock(path.join(config.dataDir, 'configure.lock'));
  try {
    const unlock = await lock(path.join(config.dataDir, 'maintenance.lock'));
    const wasPaused = store.get('paused', false);
    store.set('paused', true);
    try {
      await assertProposalFresh(config, repo, proposal, git, signal);
      if (store.get<number>('worker.heartbeat', 0) > Date.now() - 15000)
        throw new UserError('実行中の処理が停止してから調査を再開してください');
      const results: Observation[] = [];
      for (const probe of proposal.detection.investigation) {
        const cwd = probe.cwd === 'host' ? config.root : config.repoDir(repo);
        const id = store.run(null, 'investigation', { repository: repo.github, probe });
        const log = path.join(config.dataDir, 'logs', `investigation-${id}.log`);
        try {
          let result;
          try {
            result = await run(probe.argv, {
              cwd,
              signal,
              timeout: probe.timeout_seconds,
              log,
              maxOutputBytes: 128 * 1024,
            });
          } catch (e) {
            if (signal.aborted) throw e;
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
            result = { code: 127, stdout: '', stderr: failureEvidence(e) };
          }
          const observation = {
            argv: probe.argv,
            cwd: probe.cwd,
            code: result.code,
            stdout: redact(result.stdout).slice(0, 32768),
            stderr: redact(result.stderr).slice(-8192),
          };
          results.push(observation);
          store.finishRun(id, result.code === 0 ? 'completed' : 'failed', {
            repository: repo.github,
            observation,
            log,
          });
        } catch (e) {
          store.finishRun(id, 'failed', {
            repository: repo.github,
            error: failureEvidence(e),
            log,
          });
          throw e;
        }
      }
      await assertProposalFresh(config, repo, proposal, git, signal);
      if (!wasPaused) store.set('paused', false);
      return results;
    } finally {
      await unlock();
    }
  } finally {
    await unlockConfig();
  }
}
