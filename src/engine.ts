import { readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { Agent, AgentPort } from './agent.js';
import { Config } from './config.js';
import { environmentStatus, profileEnvironment } from './environment.js';
import { Git } from './git.js';
import { GitHubError } from './github.js';
import { approved, autoMergeReasons, reviewRequirementMet } from './policy.js';
import { run, stopInterruptedProcesses } from './process.js';
import { newRevision, Service } from './service.js';
import { Phase, Pull, State, Task, terminal } from './types.js';
import {
  atomicWrite,
  confined,
  errorMessage,
  hash,
  inside,
  now,
  processEnv,
  UserError,
} from './util.js';
import { failureEvidence, recoveryAction, recoveryDecision, RecoveryFailure } from './recovery.js';

class Superseded extends Error {}
export class Engine {
  private active?: { id: string; controller: AbortController };
  private timer?: NodeJS.Timeout;
  private syncTimer?: NodeJS.Timeout;
  private syncing = false;
  private stopped = false;
  private nextPoll = 0;
  constructor(
    public service: Service,
    public git = new Git(service.config, service.github),
    public agent: AgentPort = new Agent(),
  ) {
    service.onCancel = (id) => {
      if (this.active?.id === id) this.active.controller.abort();
    };
  }
  get config() {
    return this.service.config;
  }
  get store() {
    return this.service.store;
  }
  get github() {
    return this.service.github;
  }
  async start() {
    await stopInterruptedProcesses(path.join(this.config.dataDir, 'logs'));
    for (const run of this.store.interruptedRuns()) {
      this.store.finishRun(String(run.id), 'interrupted', {
        reason: 'Factory の再起動により中断されました',
      });
      if (run.task_id) {
        const task = this.store.task(String(run.task_id));
        if (!terminal.has(task.state) && task.state !== 'paused')
          this.block(task, '実行中に再起動しました。成果物と外部状態を確認して再開してください');
      }
    }
    for (const op of this.store.operations('intake', 'running'))
      this.store.putOperation(op.key, 'intake', 'uncertain', op.body);
    this.store.set('worker.heartbeat', 0);
    this.syncTimer = setInterval(() => void this.sync(), 2000);
    this.timer = setInterval(() => void this.tick(), 2000);
    void this.sync();
    void this.tick();
  }
  async sync(): Promise<void> {
    if (this.syncing || this.stopped) return;
    const webhook = this.config.value.github.sync_mode === 'webhook';
    const deliveries = webhook ? this.store.operations('webhook', 'pending') : [];
    if (Date.now() < this.nextPoll && !deliveries.length) return;
    this.syncing = true;
    try {
      await this.service.poll();
      this.store.set('sync.last_success', now());
      for (const op of deliveries) this.store.putOperation(op.key, 'webhook', 'done', op.body);
      this.store.pruneOperations();
    } catch (e) {
      this.store.event(null, 'sync_error', errorMessage(e));
    } finally {
      this.nextPoll =
        Date.now() +
        1000 *
          (webhook
            ? this.config.value.github.reconcile_interval_seconds
            : this.config.value.github.poll_interval_seconds);
      this.syncing = false;
    }
  }
  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.syncTimer);
    this.active?.controller.abort();
    while (this.active || this.syncing) await new Promise((r) => setTimeout(r, 50));
  }
  async tick(): Promise<void> {
    if (this.store.get('paused', false)) this.active?.controller.abort();
    if (this.active || this.stopped || this.store.get('paused', false)) return;
    const tasks = this.store
      .tasks()
      .filter(
        (t) =>
          !terminal.has(t.state) &&
          !['paused', 'blocked', 'clarifying'].includes(t.state) &&
          (!t.retry || t.retry.due <= Date.now()),
      );
    // Rotate work so a PR awaiting approval does not starve other issues.
    const last = this.store.get('worker.last', '');
    const index = tasks.findIndex((t) => t.id === last),
      task = tasks[(index + 1) % tasks.length];
    if (!task) return;
    const controller = new AbortController();
    this.active = { id: task.id, controller };
    this.store.set('worker.last', task.id);
    const heartbeat = setInterval(() => this.store.set('worker.heartbeat', Date.now()), 3000);
    this.store.set('worker.heartbeat', Date.now());
    try {
      await this.step(task, controller.signal);
      this.store.change(task.id, (t) => {
        delete t.retry;
      });
    } catch (e) {
      const current = this.store.task(task.id);
      if (
        !this.stopped &&
        !this.store.get('paused', false) &&
        current.generation === task.generation &&
        !terminal.has(current.state) &&
        current.state !== 'paused' &&
        !(e instanceof Superseded)
      ) {
        const action = recoveryAction(e, controller.signal);
        const attempts = (current.retry?.attempts ?? 0) + 1;
        if (recoveryDecision(action, attempts - 1, 3) === 'retry') {
          current.retry = {
            attempts,
            due: Math.max(
              Date.now() + 1000 * 5 * 2 ** attempts,
              e instanceof GitHubError ? (e.retryAt ?? 0) : 0,
            ),
          };
          this.save(
            current,
            current.state,
            `接続を再試行します (${attempts}/3): ${errorMessage(e)}`,
          );
        } else if (action === 'repair') {
          const phase: Phase = current.state.startsWith('design') ? 'design' : 'implementation';
          const revision = current[phase];
          const decision = recoveryDecision(
            action,
            revision.iterations,
            current.config.review.max_fix_iterations,
          );
          revision.feedback = failureEvidence(e);
          revision.iterations++;
          this.store.event(current.id, 'recovery', `${decision}: ${revision.feedback}`);
          if (decision === 'repair')
            this.save(
              current,
              current.state,
              '失敗の証拠から AI の作業を修復します: ' + revision.feedback,
            );
          else this.block(current, '修復回数上限に達しました: ' + revision.feedback);
        } else this.block(current, errorMessage(e));
      }
    } finally {
      try {
        await this.service.syncProgress(task.id);
      } catch (e) {
        this.store.event(task.id, 'sync_error', errorMessage(e));
      } finally {
        clearInterval(heartbeat);
        this.store.set('worker.heartbeat', 0);
        this.active = undefined;
      }
    }
  }
  private save(task: Task, state: State, reason = '') {
    const old = this.store.task(task.id);
    if (old.generation !== task.generation) throw new Superseded();
    task.state = state;
    task.reason = reason;
    if (old.state !== state) delete task.waitingChecksSince;
    this.store.save(task);
    if (old.state !== state || old.reason !== reason)
      this.store.event(task.id, state, reason || state);
  }
  private block(task: Task, reason: string) {
    task.previousState = task.state;
    this.save(task, 'blocked', reason);
  }
  private async guard(task: Task, signal: AbortSignal, refresh = true) {
    if (signal.aborted || this.stopped || this.store.get('paused', false)) throw new Superseded();
    const current = refresh ? await this.service.refresh(task.id) : this.store.task(task.id);
    if (
      current.generation !== task.generation ||
      current.inputHash !== task.inputHash ||
      terminal.has(current.state) ||
      current.state === 'paused'
    )
      throw new Superseded();
    const latest = await Config.load(this.config.root, false),
      repo = latest.repository(task.repo);
    if (!repo.enabled) throw new UserError('repo が無効です');
    if (latest.runtimeHash(repo) !== this.config.runtimeHash(this.config.repository(task.repo)))
      throw new UserError(
        'プロジェクト設定が変わりました。サーバーを再起動して Task を再開してください',
      );
    if (task.runtimeHash && task.runtimeHash !== latest.runtimeHash(repo))
      throw new UserError(
        'AI・基準ブランチなどの設定が変わりました。Task を再開して条件を再評価してください',
      );
    if (hash(await latest.repoConfig(repo)) !== task.configHash)
      throw new UserError('repo 設定が変わりました。設定を確認して再開してください');
    if (task.issue.state !== 'open' || current.issue.state !== 'open')
      throw new UserError('Issue が close されています');
    if (this.service.pendingReplies(task.id))
      throw new UserError('GitHub に未反映の補足があります');
  }
  async step(task: Task, signal: AbortSignal): Promise<void> {
    await this.guard(task, signal);
    switch (task.state) {
      case 'queued':
        this.save(task, 'designing', '設計を開始します');
        return;
      case 'designing':
        // Older tasks may be queued for an AI-requested rewrite when upgraded.
        if (
          task.design.reviewRepair?.inputHash === task.inputHash &&
          reviewRequirementMet(task, 'design')
        ) {
          this.save(task, 'design_reviewing', '設計と AI の所見を人間のレビューに渡します');
          return;
        }
        return this.author(task, 'design', signal);
      case 'design_reviewing':
        return this.review(task, 'design', signal);
      case 'awaiting_design_approval':
        return this.waitApproval(task, 'design', signal);
      case 'design_merging':
        return this.merge(task, 'design', signal);
      case 'implementing':
        return this.author(task, 'implementation', signal);
      case 'verifying':
        return this.verify(task, signal);
      case 'implementation_reviewing':
        return this.review(task, 'implementation', signal);
      case 'awaiting_implementation_approval':
        return this.waitApproval(task, 'implementation', signal);
      case 'ready_to_merge':
      case 'merging':
        return this.merge(task, 'implementation', signal);
    }
  }
  private designPath(task: Task) {
    return `${task.config.design.directory}/${task.id}.md`;
  }
  private async prepare(task: Task, phase: Phase, signal: AbortSignal, expectedSha?: string) {
    const repo = this.config.repository(task.repo),
      revision = task[phase];
    const prepared = await this.git.workspace(repo, revision.workspace, revision.branch, signal);
    if (expectedSha && (await this.git.head(prepared.dir)) !== expectedSha)
      throw new UserError('作業環境と PR の SHA が一致しません');
    revision.baseSha = await this.git.syncBase(prepared.dir, repo.base_branch, signal);
    return prepared.dir;
  }
  private async prepareReviewed(task: Task, phase: Phase, signal: AbortSignal) {
    const revision = task[phase],
      previousBase = revision.baseSha;
    const dir = await this.prepare(task, phase, signal, revision.sha);
    if (previousBase === revision.baseSha) return dir;
    // The base can advance between currentPull() and syncBase(). Publish the merge,
    // invalidate evidence and restart verification instead of treating it as a foreign edit.
    await this.guard(task, signal);
    const fresh = await this.github.pull(task.repo, revision.pr!);
    if (fresh.head.sha !== revision.sha)
      throw new UserError('基準ブランチの同期中に PR が更新されました');
    await this.github.draft(task.repo, fresh);
    revision.sha = await this.git.head(dir);
    revision.approvalAfter = now();
    delete revision.review;
    delete revision.approval;
    delete revision.exception;
    if (phase === 'implementation') delete task.verification;
    await this.git.push(dir, revision.branch, signal);
    this.save(
      task,
      phase === 'design' ? 'design_reviewing' : 'verifying',
      '基準ブランチを更新しました。検証・レビューをやり直します',
    );
    return undefined;
  }
  private async executeAgent(
    task: Task,
    phase: Phase,
    review: boolean,
    dir: string,
    signal: AbortSignal,
  ) {
    const profileName = review
      ? task.config.agents.reviewer
      : phase === 'design'
        ? task.config.agents.designer
        : task.config.agents.implementer;
    const profile = this.config.value.ai.profiles[profileName];
    if (!profile) throw new UserError('AI プロファイルがありません');
    const model = { profile: profileName, adapter: profile.adapter, model: profile.model ?? null };
    if (task.activeMilliseconds >= task.config.limits.max_active_minutes_per_task * 60000)
      throw new UserError('Task の実行時間上限に達しました');
    const references = await this.git.referenceRepos(
      this.config.repository(task.repo),
      inside(this.config.workspacesDir, `${task.id}/references`),
      signal,
    );
    const diff = review
      ? await this.git.reviewDiff(dir, task[phase].baseSha, task.config.review, signal)
      : undefined;
    const runId = this.store.run(task.id, review ? 'review' : phase, {
      phase,
      ...model,
      sha: task[phase].sha,
      environment: await this.config.environmentHash(),
      references,
    });
    task.runs++;
    this.store.save(task);
    const started = Date.now(),
      before = await this.git.head(dir),
      beforeDirty = await this.git.dirty(dir);
    const authorQuestions = task[phase].authorQuestions;
    try {
      const output = await this.agent.execute(
        {
          ...profile,
          timeout_seconds: Math.min(
            profile.timeout_seconds,
            Math.max(
              1,
              (task.config.limits.max_active_minutes_per_task * 60000 - task.activeMilliseconds) /
                1000,
            ),
          ),
        },
        {
          task,
          phase,
          review,
          workspace: dir,
          designPath: this.designPath(task),
          feedback: task[phase].feedback,
          internalCommentIds: this.store.get<number[]>('internalcomments:' + task.issueId, []),
          authorQuestions:
            review &&
            authorQuestions?.sha === before &&
            authorQuestions.inputHash === task.inputHash
              ? authorQuestions.items
              : undefined,
          references,
          diff,
          verification: task.verification,
          environment: {
            ...(await profileEnvironment(this.config, task.config.environment.profile)),
            ...task.config.environment.env,
          },
        },
        path.join(this.config.dataDir, 'logs', runId),
        signal,
      );
      if (
        review &&
        ((await this.git.head(dir)) !== before || (await this.git.dirty(dir)) !== beforeDirty)
      )
        throw new UserError('AI レビュアーが作業ファイルを変更しました');
      this.store.finishRun(runId, 'completed', {
        ...output,
        phase,
        ...model,
      });
      return output.result;
    } catch (e) {
      this.store.finishRun(runId, 'failed', {
        phase,
        ...model,
        error: errorMessage(e),
      });
      throw e;
    } finally {
      const elapsed = Date.now() - started;
      task.activeMilliseconds += elapsed;
      const current = this.store.task(task.id);
      if (current.generation === task.generation) this.store.save(task);
      else
        this.store.change(task.id, (t) => {
          t.activeMilliseconds += elapsed;
        });
    }
  }
  private async author(task: Task, phase: Phase, signal: AbortSignal) {
    if (phase === 'implementation' && (!task.design.mergedSha || !approved(task, 'design')))
      throw new UserError('承認済み・マージ済みの設計が必要です');
    const dir = await this.prepare(task, phase, signal),
      revision = task[phase];
    if (revision.pr) {
      const pr = await this.github.pull(task.repo, revision.pr);
      if (pr.state !== 'open') throw new UserError('作業 PR が close されています');
      await this.github.draft(task.repo, pr);
    }
    this.store.save(task);
    if (phase === 'implementation') await access(inside(dir, this.designPath(task)));
    const result = await this.executeAgent(task, phase, false, dir, signal);
    await this.guard(task, signal);
    if (phase === 'implementation' && result.design_changed) {
      return this.reviseDesign(task, [result.summary, ...result.questions].join('\n'));
    }
    if (phase === 'implementation' && result.questions.length)
      return this.askOnIssue(task, 'implementing', result.questions);
    const changes = await this.git.changes(dir, revision.baseSha);
    if (phase === 'design') {
      if (changes.some((f) => !f.startsWith(task.config.design.directory.replace(/\/$/, '') + '/')))
        throw new UserError('設計 PR に許可された設計書以外の変更が含まれています');
      const design = changes.includes(this.designPath(task))
        ? await confined(dir, this.designPath(task))
            .then((filename) => readFile(filename, 'utf8'))
            .catch((e) => {
              if (e.code === 'ENOENT') return '';
              throw e;
            })
        : '';
      if (design.trim().length < 100) {
        if (result.questions.length && !task.designClarificationAsked && !revision.pr) {
          task.designClarificationAsked = true;
          return this.askOnIssue(task, 'designing', result.questions);
        }
        throw new RecoveryFailure(
          '設計書が不足しています。既存仕様と安全な前提で進められる範囲を設計書にまとめ、未確定の判断を明記してください',
          'repair',
        );
      }
    } else if (!changes.length) throw new RecoveryFailure('実装差分がありません', 'repair');
    revision.sha = await this.git.commit(
      dir,
      `factory: ${phase} ${task.repo}#${task.issueNumber}`,
      signal,
    );
    revision.approvalAfter = now();
    if (phase === 'design' && result.questions.length)
      revision.authorQuestions = {
        sha: revision.sha,
        inputHash: task.inputHash,
        items: result.questions,
      };
    else delete revision.authorQuestions;
    delete revision.approval;
    delete revision.review;
    delete revision.exception;
    this.store.save(task);
    await this.guard(task, signal);
    await this.git.push(dir, revision.branch, signal);
    const repo = this.config.repository(task.repo),
      meta = await this.github.repo(task.repo);
    const link =
      phase === 'implementation' && repo.base_branch === meta.default_branch ? 'Closes' : 'Refs';
    const pr = await this.github.ensurePull(
      task.repo,
      revision.branch,
      repo.base_branch,
      `[${phase === 'design' ? '設計' : '実装'}] ${task.issue.title}`,
      `${link} ${task.repo}#${task.issueNumber}\n\n${result.summary}\n\n設計: ${task.design.url ?? this.designPath(task)}\n\n[Factory](${this.config.value.server.public_url}/?task=${task.id})\n\n<!-- factory:task:${task.id}:${phase}:${revision.number} -->`,
      true,
    );
    if (pr.state !== 'open') throw new UserError('作業 PR が close されています');
    revision.pr = pr.number;
    revision.url = pr.html_url;
    revision.sha = pr.head.sha;
    await this.github.status(
      task.repo,
      revision.sha,
      'factory/ai-review',
      'pending',
      'AI レビュー待ち',
    );
    await this.github.status(
      task.repo,
      revision.sha,
      'factory/policy',
      'pending',
      'Factory 条件の確認待ち',
    );
    this.save(
      task,
      phase === 'design' ? 'design_reviewing' : 'verifying',
      phase === 'design'
        ? '設計の Draft PR を AI がレビューします'
        : '実装の Draft PR を検証します',
    );
  }
  private async askOnIssue(task: Task, state: 'designing' | 'implementing', questions: string[]) {
    task.previousState = state;
    this.save(task, 'clarifying', questions.join('\n'));
    await this.internalComment(
      task,
      '確認事項\n\n' + questions.join('\n'),
      `questions:${task.runs}`,
    );
  }
  private async reviseDesign(task: Task, reason: string) {
    const old = task.implementation;
    if (old.pr)
      this.store.putOperation(`supersede:${task.repo}:${old.pr}`, 'close-pr', 'pending', {
        repo: task.repo,
        pr: old.pr,
      });
    task.implementation = newRevision(task.id, 'implementation', old.number + 1);
    task.implementation.feedback = `以前の作業は ${inside(this.config.workspacesDir, old.workspace)} に保存しています。新しい承認済み設計に合わせ、必要な変更を取り込んでください。`;
    task.design = newRevision(task.id, 'design', task.design.number + 1);
    task.design.feedback = reason;
    delete task.implementation.approval;
    delete task.implementation.review;
    delete task.verification;
    this.save(task, 'designing', '設計の見直しが必要です: ' + reason);
    await this.service.flushClosures();
  }
  private async currentPull(
    task: Task,
    phase: Phase,
    signal: AbortSignal,
  ): Promise<Pull | undefined> {
    const revision = task[phase];
    if (!revision.pr) throw new UserError('PR の記録がありません');
    const pr = await this.github.pull(task.repo, revision.pr);
    if (pr.merged) {
      if (phase === 'design') {
        if (!approved(task, 'design') || revision.sha !== pr.head.sha)
          throw new UserError('設計が未承認のまま外部でマージされています');
        revision.mergedSha = pr.merge_commit_sha ?? pr.head.sha;
        this.save(task, 'implementing', '設計のマージを確認しました');
      } else {
        this.save(task, 'completed', '実装 PR のマージを確認しました');
      }
      return;
    }
    if (pr.state !== 'open')
      throw new UserError(
        'PR が手動で close されています。GitHub で reopen してから再開してください',
      );
    if (pr.head.sha !== revision.sha) {
      await this.github.draft(task.repo, pr);
      revision.approvalAfter = now();
      revision.sha = pr.head.sha;
      delete revision.review;
      delete revision.approval;
      if (phase === 'implementation') delete task.verification;
      this.save(
        task,
        phase === 'design' ? 'design_reviewing' : 'verifying',
        'PR の更新により承認・検証を再評価します',
      );
      return;
    }
    const currentBase = await this.github.branchSha(
      task.repo,
      this.config.repository(task.repo).base_branch,
    );
    if (currentBase !== revision.baseSha) {
      revision.approvalAfter = now();
      const dir = await this.prepare(task, phase, signal);
      revision.sha = await this.git.head(dir);
      delete revision.review;
      delete revision.approval;
      if (phase === 'implementation') delete task.verification;
      await this.guard(task, signal);
      await this.github.draft(task.repo, pr);
      await this.git.push(dir, revision.branch, signal);
      this.save(
        task,
        phase === 'design' ? 'design_reviewing' : 'verifying',
        '基準ブランチを更新しました。検証・レビューをやり直します',
      );
      return;
    }
    return pr;
  }
  private async review(task: Task, phase: Phase, signal: AbortSignal) {
    const pr = await this.currentPull(task, phase, signal);
    if (!pr) return;
    const dir = await this.prepareReviewed(task, phase, signal),
      revision = task[phase];
    if (!dir) return;
    if (phase === 'design') await this.checkDesignFiles(task, pr);
    if ((await this.git.head(dir)) !== revision.sha)
      throw new UserError('作業環境と PR の SHA が一致しません');
    if (
      phase === 'implementation' &&
      (!task.verification?.passed || task.verification.sha !== revision.sha)
    ) {
      this.save(task, 'verifying', '検証をやり直します');
      return;
    }
    if (await this.git.dirty(dir))
      throw new UserError('レビュー前に未 commit の作業が残っています');
    const existing =
      phase === 'design' && reviewRequirementMet(task, phase) ? revision.review : undefined;
    if (!existing) await this.github.draft(task.repo, pr);
    const result = existing ?? (await this.executeAgent(task, phase, true, dir, signal));
    await this.guard(task, signal);
    const fresh = await this.github.pull(task.repo, revision.pr!);
    if (fresh.head.sha !== revision.sha) throw new UserError('レビュー中に PR が更新されました');
    revision.review = {
      ...result,
      sha: revision.sha!,
      baseSha: revision.baseSha,
      inputHash: task.inputHash,
    };
    if (phase === 'design' && !existing) this.store.save(task);
    const passed = reviewRequirementMet(task, phase);
    const questions = result.questions.length
      ? `\n\n### ${phase === 'design' ? '設計レビューで確認する事項' : '人の判断が必要な事項'}\n\n` +
        result.questions.map((q) => '- ' + q).join('\n')
      : '';
    await this.github.reviewReport(
      task.repo,
      revision.pr!,
      `## Factory AI レビュー\n\n${phase === 'design' ? '設計への所見です。採否と修正の要否は人間がこの PR で判断します。\n\n' : ''}${result.summary}\n\n${result.findings.map((f) => `- **${f.severity}** ${f.file}:${f.line} — ${f.message}`).join('\n') || 'コード・設計への指摘なし'}${questions}\n\n対象: \`${revision.sha}\``,
      `${task.id}:${phase}:review:${revision.sha}:${task.runs}`,
    );
    await this.github.status(
      task.repo,
      revision.sha!,
      'factory/ai-review',
      passed ? 'success' : 'failure',
      phase === 'design'
        ? 'AI の所見を記録しました。設計は人間が判断します'
        : passed
          ? 'AI レビュー完了'
          : '指摘または未解決事項があります',
    );
    if (phase === 'implementation' && !passed) {
      if (result.design_changed) {
        await this.reviseDesign(task, result.summary);
        return;
      }
      const blockers = result.findings
        .filter((finding) => task.config.review.blocking_severities.includes(finding.severity))
        .map((finding) => `${finding.file}: ${finding.message}`);
      blockers.push(...result.questions);
      if (!result.acceptance.length) blockers.push('受け入れ条件の検証結果がありません');
      for (const criterion of result.acceptance)
        if (!criterion.passed || !criterion.evidence.trim())
          blockers.push(
            `受け入れ条件「${criterion.criterion}」: ${criterion.evidence || '根拠なし'}`,
          );
      const prior = revision.reviewRepair;
      const previous = prior?.inputHash === task.inputHash ? prior : undefined;
      const tree = (await this.git.command(dir, ['rev-parse', 'HEAD^{tree}'], signal)).trim();
      const progress =
        previous &&
        previous.tree !== tree &&
        result.resolved_blockers?.some(({ id, evidence }) => {
          const problem = previous.blockers[id - 1];
          return problem && evidence.trim() && !blockers.includes(problem);
        });
      const stalled = previous && !progress ? previous.stalled + 1 : 0;
      revision.reviewRepair = {
        sha: revision.sha!,
        tree,
        inputHash: task.inputHash,
        blockers,
        stalled,
      };
      revision.feedback = JSON.stringify(result);
      const limit = task.config.review.max_fix_iterations;
      if (stalled >= limit) {
        this.block(
          task,
          limit === 0
            ? 'AI レビューに指摘が残っています。自動修正は設定で無効です'
            : `AI レビューの修正が ${stalled} 回続きましたが、指摘の解消を確認できませんでした`,
        );
        return;
      }
      this.save(
        task,
        'implementing',
        progress
          ? '前回の指摘の解消を確認しました。残りの指摘を修正します'
          : 'AI レビューの指摘を修正します',
      );
      return;
    }
    await this.guard(task, signal);
    delete revision.reviewRepair;
    if (phase === 'design') {
      await this.github.status(
        task.repo,
        revision.sha!,
        'factory/verification',
        'success',
        '設計書の変更範囲を確認しました',
      );
      await this.github.status(
        task.repo,
        revision.sha!,
        'factory/design-approval',
        'pending',
        '人間の設計承認待ち',
      );
    }
    revision.approvalAfter = now();
    await this.github.ready(task.repo, fresh);
    if (phase === 'design') {
      this.save(
        task,
        'awaiting_design_approval',
        'AI レビュー完了。GitHub の設計 PR でレビューしてください',
      );
    } else {
      const env = await environmentStatus(this.config, this.store);
      const reasons = autoMergeReasons(
        task,
        await this.changeFiles(task, 'implementation'),
        env.definition,
      );
      this.save(
        task,
        reasons.length ? 'awaiting_implementation_approval' : 'ready_to_merge',
        reasons.join('\n') || '自動マージ条件を確認します',
      );
    }
  }
  private async verify(task: Task, signal: AbortSignal) {
    const pr = await this.currentPull(task, 'implementation', signal);
    if (!pr) return;
    const dir = await this.prepareReviewed(task, 'implementation', signal),
      revision = task.implementation;
    if (!dir) return;
    if ((await this.git.head(dir)) !== revision.sha)
      throw new UserError('検証対象の SHA が変わりました');
    const environment = await environmentStatus(this.config, this.store);
    if (!environment.valid)
      throw new UserError(
        'VM の環境定義が未適用、またはツールの版が一致していません。env status / env apply を実行してください',
      );
    if (!task.config.verification.required_commands.length)
      throw new UserError('必須の検証コマンドが未設定です。repo 設定で設定して再開してください');
    const results: { name: string; code: number; log: string }[] = [];
    const names = [
      ...(task.config.commands.install ? ['install'] : []),
      ...task.config.verification.required_commands.filter((n) => n !== 'install'),
    ];
    for (const name of names) {
      await this.guard(task, signal);
      const command = task.config.commands[name]!;
      const runId = this.store.run(task.id, 'verification', {
          name,
          sha: revision.sha,
          environment: environment.definition,
        }),
        log = path.join(this.config.dataDir, 'logs', runId + '.log');
      const remaining =
        task.config.limits.max_active_minutes_per_task * 60 - task.activeMilliseconds / 1000;
      if (remaining <= 0) throw new UserError('Task の実行時間上限に達しました');
      const started = Date.now();
      let result;
      try {
        result = await run(command.argv, {
          cwd: await confined(dir, command.cwd),
          env: processEnv({
            ...(await profileEnvironment(this.config, task.config.environment.profile)),
            ...task.config.environment.env,
            ...command.env,
          }),
          signal,
          timeout: Math.min(command.timeout_seconds, remaining),
          log,
        });
      } catch (e) {
        if (!signal.aborted && (e as NodeJS.ErrnoException).code === 'ENOENT') {
          result = {
            code: 127,
            stdout: '',
            stderr: errorMessage(e),
            milliseconds: Date.now() - started,
          };
          await atomicWrite(log, failureEvidence(e));
        } else {
          this.store.finishRun(runId, 'failed', { name, log, error: errorMessage(e) });
          this.store.change(task.id, (t) => {
            t.activeMilliseconds += Date.now() - started;
          });
          throw e;
        }
      }
      task.activeMilliseconds += result.milliseconds;
      results.push({ name, code: result.code, log });
      this.store.finishRun(runId, result.code === 0 ? 'completed' : 'failed', {
        name,
        sha: revision.sha,
        environment: environment.definition,
        code: result.code,
        log,
        milliseconds: result.milliseconds,
      });
      if (result.code !== 0) break;
    }
    await this.guard(task, signal);
    if ((await this.git.head(dir)) !== revision.sha || (await this.git.dirty(dir)))
      throw new UserError(
        '検証コマンドが追跡対象のファイルを変更しました。成果物を確認してください',
      );
    if ((await this.config.environmentHash()) !== environment.definition)
      throw new UserError('検証中に環境定義が変わりました');
    const passed = results.length === names.length && results.every((r) => r.code === 0);
    task.verification = {
      sha: revision.sha!,
      baseSha: revision.baseSha,
      environment: environment.definition,
      passed,
      results,
    };
    await this.github.status(
      task.repo,
      revision.sha!,
      'factory/verification',
      passed ? 'success' : 'failure',
      passed ? 'ローカル検証成功' : 'ローカル検証失敗',
    );
    if (!passed) {
      revision.iterations++;
      revision.feedback = `検証に失敗しました。ログを確認して修正してください: ${JSON.stringify(results)}`;
      if (
        recoveryDecision(
          'repair',
          revision.iterations - 1,
          task.config.review.max_fix_iterations,
        ) === 'exhausted'
      ) {
        this.store.save(task);
        throw new UserError('検証の修正回数上限に達しました');
      }
      this.save(task, 'implementing', '検証失敗を修正します');
      return;
    }
    this.save(task, 'implementation_reviewing', 'ローカル検証が成功しました');
  }
  private async waitApproval(task: Task, phase: Phase, signal: AbortSignal) {
    const pr = await this.currentPull(task, phase, signal);
    if (!pr) return;
    if (phase === 'implementation' && (await this.fixChecks(task, signal))) return;
    if (!reviewRequirementMet(task, phase)) {
      this.save(
        task,
        phase === 'design' ? 'design_reviewing' : 'implementation_reviewing',
        'レビューを再確認します',
      );
      return;
    }
    if (pr.draft) return;
    if (await this.humanChanges(task, phase, signal)) return;
    const actor = await this.github.approval(
      task.repo,
      pr.number,
      pr.head.sha,
      task[phase].approvalAfter ?? task.createdAt,
    );
    if (actor) {
      await this.guard(task, signal);
      task[phase].approval = {
        sha: pr.head.sha,
        inputHash: task.inputHash,
        actor,
        source: 'github',
        at: now(),
      };
      this.save(
        task,
        phase === 'design' ? 'design_merging' : 'ready_to_merge',
        'GitHub の人間の承認を受け付けました',
      );
      this.store.event(task.id, 'approval', JSON.stringify({ phase, ...task[phase].approval }));
    }
  }
  private async merge(task: Task, phase: Phase, signal: AbortSignal) {
    const pr = await this.currentPull(task, phase, signal);
    if (!pr) return;
    if (pr.draft) return;
    if (phase === 'implementation' && (await this.fixChecks(task, signal))) return;
    if (await this.humanChanges(task, phase, signal)) return;
    if (!reviewRequirementMet(task, phase)) throw new UserError('最新の AI レビューがありません');
    let automatic = false;
    if (phase === 'design') {
      await this.checkDesignFiles(task, pr);
      if (
        !approved(task, 'design') ||
        task.design.approval?.source !== 'github' ||
        !(await this.github.approval(
          task.repo,
          pr.number,
          pr.head.sha,
          task.design.approvalAfter ?? task.createdAt,
        ))
      ) {
        delete task.design.approval;
        this.save(task, 'awaiting_design_approval', 'GitHub の設計 PR で承認してください');
        return;
      }
    } else {
      if (!task.design.mergedSha || !approved(task, 'design'))
        throw new UserError('設計の承認・マージが必要です');
      const env = await environmentStatus(this.config, this.store);
      if (!env.valid) throw new UserError('VM の環境が変わりました');
      const v = task.verification;
      if (
        !v?.passed ||
        v.sha !== pr.head.sha ||
        v.environment !== env.definition ||
        v.baseSha !== task.implementation.baseSha
      ) {
        delete task.implementation.approval;
        this.save(task, 'verifying', '最新環境で再検証します');
        return;
      }
      if (!approved(task, 'implementation')) {
        const reasons = autoMergeReasons(
          task,
          await this.changeFiles(task, 'implementation'),
          env.definition,
        );
        if (reasons.length) {
          this.save(task, 'awaiting_implementation_approval', reasons.join('\n'));
          return;
        }
        automatic = true;
      }
    }
    await this.github.status(
      task.repo,
      pr.head.sha,
      phase === 'design' ? 'factory/design-approval' : 'factory/implementation-approval',
      'success',
      phase === 'design'
        ? '人間の設計承認を確認しました'
        : automatic
          ? '実装の自動マージ条件を確認しました'
          : '人間の実装承認を確認しました',
    );
    await this.guard(task, signal);
    // Internal checks must be published before GitHub calculates mergeability; otherwise a
    // required factory/policy context would keep its own merge gate pending forever.
    await this.github.status(
      task.repo,
      pr.head.sha,
      'factory/policy',
      'success',
      'Factory 内部のマージ条件を満たしました',
    );
    const gate = await this.github.gate(task.repo, pr, task.config, automatic);
    if (!gate.allowed) {
      task.waitingChecksSince ??= Date.now();
      if (
        Date.now() - task.waitingChecksSince >
        task.config.verification.github_timeout_seconds * 1000
      )
        throw new UserError('GitHub 条件の待機時間を超えました: ' + gate.reasons.join('\n'));
      this.save(
        task,
        phase === 'design' ? 'design_merging' : 'ready_to_merge',
        gate.reasons.join('\n'),
      );
      return;
    }
    await this.guard(task, signal);
    const fresh = await this.github.pull(task.repo, pr.number);
    if (
      fresh.head.sha !== pr.head.sha ||
      (await this.github.branchSha(task.repo, fresh.base.ref)) !== task[phase].baseSha
    )
      throw new UserError('マージ直前に PR または基準ブランチが更新されました');
    await this.guard(task, signal);
    const key = `merge:${task.repo}:${pr.number}:${pr.head.sha}`;
    this.store.putOperation(key, 'merge', 'running', {
      taskId: task.id,
      phase,
      sha: pr.head.sha,
      pr: pr.number,
    });
    const result = await this.github.merge(
      task.repo,
      pr.number,
      pr.head.sha,
      task.config.merge.method,
    );
    if (!result.merged) throw new UserError(result.message || 'マージできませんでした');
    const merged = await this.github.pull(task.repo, pr.number);
    if (!merged.merged) throw new UserError('GitHub のマージ結果を確認できません');
    this.store.putOperation(key, 'merge', 'done', {
      taskId: task.id,
      phase,
      sha: pr.head.sha,
      mergeSha: merged.merge_commit_sha,
    });
    // A cancellation may race with the external merge; record the externally committed outcome.
    const current = this.store.task(task.id);
    if (phase === 'design') {
      task.design.mergedSha = merged.merge_commit_sha ?? result.sha;
      if (current.generation !== task.generation) {
        this.store.change(task.id, (t) => {
          t.design.mergedSha = task.design.mergedSha;
        });
        return;
      }
      this.save(task, 'implementing', '承認済みの設計をマージしました');
    } else {
      if (current.generation !== task.generation) {
        this.store.change(task.id, (t) => {
          t.state = 'completed';
          t.reason = '停止要求とマージが競合しました。実装はマージ済みです';
        });
        return;
      }
      this.save(task, 'completed', '実装 PR をマージしました');
    }
  }
  private async internalComment(task: Task, message: string, key: string) {
    const comment = await this.github.commentOnce(
      task.repo,
      task.issueNumber,
      `${message}\n\n<!-- factory:internal:${task.id} -->`,
      `${task.id}:${key}`,
    );
    this.service.registerInternalComment(task, comment.id);
    return comment;
  }
  private async checkDesignFiles(task: Task, pr: Pull) {
    const prefix = task.config.design.directory.replace(/\/$/, '') + '/',
      files = await this.changeFiles(task, 'design');
    if (
      !files.length ||
      !files.some((f) => f.filename === this.designPath(task)) ||
      files.some(
        (f) =>
          [f.filename, f.previous_filename].filter(Boolean).some((p) => !p!.startsWith(prefix)) ||
          f.status === 'removed' ||
          f.mode !== '100644' ||
          !f.filename.endsWith('.md') ||
          !f.patch,
      )
    )
      throw new UserError('設計 PR の変更範囲・設計書を確認できません');
  }
  private async changeFiles(task: Task, phase: Phase) {
    const revision = task[phase],
      dir = inside(this.config.workspacesDir, revision.workspace);
    const [files, current, base] = await Promise.all([
      this.github.files(task.repo, revision.pr!),
      this.git.modes(dir, revision.sha!),
      this.git.modes(dir, revision.baseSha),
    ]);
    return files.map((f) => ({
      ...f,
      mode: current.get(f.filename),
      previousMode: base.get(f.previous_filename ?? f.filename),
    }));
  }
  private async fixChecks(task: Task, signal: AbortSignal) {
    const revision = task.implementation,
      failures = await this.github.checkFailures(task.repo, revision.sha!);
    if (!failures.length) return false;
    await this.guard(task, signal);
    revision.iterations++;
    revision.feedback =
      'GitHub CI が失敗しました。原因を調査し、設計の範囲内で修正してください。\n' +
      failures.join('\n\n');
    delete revision.approval;
    delete revision.review;
    delete task.verification;
    this.store.save(task);
    if (
      recoveryDecision('repair', revision.iterations - 1, task.config.review.max_fix_iterations) ===
      'exhausted'
    )
      throw new UserError('CI の修正回数上限に達しました: ' + failures.join('\n'));
    this.save(task, 'implementing', 'GitHub CI の失敗を修正します');
    return true;
  }
  private async humanChanges(task: Task, phase: Phase, signal: AbortSignal) {
    const revision = task[phase],
      changes = (await this.github.requestedChanges(task.repo, revision.pr!)).filter(
        (c) => !revision.handledReviews?.includes(c.key),
      );
    if (!changes.length) return false;
    await this.guard(task, signal);
    revision.handledReviews = [...(revision.handledReviews ?? []), ...changes.map((c) => c.key)];
    revision.feedback = changes.map((c) => c.text).join('\n\n');
    delete revision.approval;
    delete revision.review;
    delete task.verification;
    this.save(
      task,
      phase === 'design' ? 'designing' : 'implementing',
      'GitHub の修正要求を反映します',
    );
    return true;
  }
}
