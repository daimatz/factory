import path from 'node:path';
import { Config, RepoConfig, Repository, AIProfile } from './config.js';
import { checkAI } from './ai-cli.js';
import { lock } from './process.js';
import { Store } from './store.js';
import { GitHub } from './github.js';
import { Comment, Issue, Phase, Revision, Task, terminal } from './types.js';
import { hash, now, uid, UserError, errorMessage } from './util.js';
import { reviewRequirementMet } from './policy.js';

export function issueInputHash(
  issue: Issue,
  comments: Comment[],
  internalIds: number[] = [],
  designFeedback: NonNullable<Task['designFeedback']> = [],
): string {
  return hash({
    title: issue.title,
    body: issue.body ?? '',
    comments: comments
      .filter((c) => !internalIds.includes(c.id))
      .map((c) => ({ id: c.id, body: c.body })),
    ...(designFeedback.length ? { designFeedback } : {}),
  });
}
export function newRevision(id: string, phase: Phase, number = 1): Revision {
  return {
    number,
    branch: `factory/${id}/${phase}${number > 1 ? '-' + number : ''}`,
    workspace: `${id}/${phase}-${number}`,
    baseSha: '',
    iterations: 0,
  };
}

interface ModelSetting {
  name: string;
  adapter: AIProfile['adapter'];
  model: string | null;
}
interface ModelChange {
  changed: boolean;
  profiles: ModelSetting[];
  paused: string[];
  duplicate?: boolean;
}

export class Service {
  registerInternalComment(task: Task, id: number) {
    const key = 'internalcomments:' + task.issueId;
    this.store.set(key, [...new Set([...this.store.get<number[]>(key, []), id])]);
  }
  private flushing?: Promise<void>;
  private polling?: Promise<void>;
  onCancel: (id: string) => void = () => {};
  onChange: () => void = () => {};
  constructor(
    public config: Config,
    public store: Store,
    public github: GitHub,
  ) {}
  models(profile?: string): ModelSetting[] {
    const profiles = this.config.value.ai.profiles;
    if (profile && !Object.hasOwn(profiles, profile))
      throw new UserError(`AI プロファイル ${profile} が未定義です`);
    return Object.entries(profiles)
      .filter(([name]) => !profile || name === profile)
      .map(([name, value]) => ({ name, adapter: value.adapter, model: value.model ?? null }));
  }
  async changeModel(
    model: string,
    input: { profile?: string; actor: string; requestId: string },
  ): Promise<ModelChange> {
    model = model.trim();
    if (!model || model.length > 200 || /^-|[\s\x00-\x1f\x7f]/.test(model))
      throw new UserError('モデル ID は空白を含まない 1〜200 文字で指定してください');
    if (!input.actor.trim() || !input.requestId || input.requestId.length > 200)
      throw new UserError('操作者と送信 ID が必要です');
    const key = 'ai-model:' + input.requestId;
    const fingerprint = hash({ model, profile: input.profile ?? null, actor: input.actor });
    const previous = this.store.operation<{ fingerprint: string; result: ModelChange }>(key);
    if (previous) {
      if (previous.body.fingerprint !== fingerprint)
        throw new UserError('送信 ID が別のモデル変更に使われています', 409);
      return { ...previous.body.result, duplicate: true };
    }
    // Use the same lock as configuration approval so two writers cannot overwrite each other.
    const unlock = await lock(path.join(this.config.dataDir, 'configure.lock'));
    try {
      const latest = await Config.load(this.config.root, false);
      if (latest.aiHash() !== this.config.aiHash())
        throw new UserError(
          'AI 設定が外部で変更されています。サーバーを再起動して再実行してください',
          409,
        );
      const names = input.profile ? [input.profile] : ['author', 'reviewer'];
      const before = names.map((name) => {
        if (!Object.hasOwn(latest.value.ai.profiles, name))
          throw new UserError(`AI プロファイル ${name} が未定義です。profile を指定してください`);
        const profile = latest.value.ai.profiles[name]!;
        if (profile.adapter === 'command')
          throw new UserError(
            `${name}: command アダプターのモデルは外部コマンド側で設定してください`,
          );
        if (profile.adapter === 'opencode' && !/^[^/]+\/[^#]+(?:#.+)?$/.test(model))
          throw new UserError('OpenCode のモデルは provider/model で指定してください');
        return { name, adapter: profile.adapter, model: profile.model ?? null };
      });
      if (!input.profile && new Set(before.map((p) => p.adapter)).size > 1)
        throw new UserError(
          '作成用とレビュー用の CLI が異なります。profile を指定して変更してください',
        );
      const result: ModelChange = {
        changed: before.some((p) => p.model !== model),
        profiles: before.map((p) => ({ ...p, model })),
        paused: [],
      };
      if (!result.changed) {
        this.store.putOperation(key, 'ai-model', 'done', { fingerprint, result });
        return result;
      }
      for (const adapter of new Set(before.map((p) => p.adapter)))
        await checkAI(latest.value.ai.profiles[before.find((p) => p.adapter === adapter)!.name]!);
      if (hash((await Config.load(this.config.root, false)).value) !== hash(latest.value))
        throw new UserError('操作中にプロジェクト設定が変更されました。再実行してください', 409);
      for (const name of names) latest.value.ai.profiles[name]!.model = model;
      // A failed write leaves the running configuration and Task states untouched.
      await latest.save();
      this.config.value.ai = latest.value.ai;
      this.store.transaction(() => {
        // runtimeHash includes all AI profiles. Every unfinished Task must re-evaluate it.
        for (const task of this.store.tasks()) {
          if (terminal.has(task.state)) continue;
          const generation = task.generation;
          if (!['paused', 'blocked', 'clarifying'].includes(task.state))
            task.previousState = task.state;
          task.generation++;
          task.state = 'paused';
          task.reason = `${input.actor} が AI モデルを変更しました。再開すると新しい設定で設計から再評価します`;
          delete task.retry;
          this.store.save(task, generation);
          this.store.event(task.id, 'model_changed', task.reason);
          result.paused.push(task.id);
        }
        this.store.event(
          null,
          'model_changed',
          JSON.stringify({ actor: input.actor, before, after: result.profiles }),
        );
        this.store.putOperation(key, 'ai-model', 'done', { fingerprint, result });
      });
      for (const id of result.paused) this.onCancel(id);
      this.onChange();
      return result;
    } finally {
      await unlock();
    }
  }
  parseIssue(ref: string): { repo: Repository; number: number } {
    let value = ref.trim();
    const url = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)(?:[?#].*)?$/.exec(value);
    if (url) value = `${url[1]}#${url[2]}`;
    const match = /^(.+)#(\d+)$/.exec(value);
    if (!match) throw new UserError('repo#番号 または GitHub Issue URL を指定してください');
    return { repo: this.config.repository(match[1]!), number: Number(match[2]) };
  }
  async start(ref: string, source = 'web', recovery = false): Promise<Task> {
    const { repo, number } = this.parseIssue(ref);
    if (!repo.enabled) throw new UserError('repo が無効です');
    const issue = await this.github.issue(repo.github, number),
      existing = this.store.issueTask(issue.id);
    if (existing) return existing;
    if (issue.state !== 'open') throw new UserError('open の Issue を指定してください');
    const comments = await this.github.comments(repo.github, number),
      config = await this.config.repoConfig(repo),
      id = 'F-' + uid().slice(0, 12);
    const prior =
      comments.some((c) => c.body.includes('<!-- factory:progress:')) ||
      issue.labels.some((l) => l.name.startsWith(this.config.value.tickets.status_label_prefix));
    const task: Task = {
      id,
      issueId: issue.id,
      repo: repo.github,
      issueNumber: number,
      issue,
      comments,
      inputHash: issueInputHash(
        issue,
        comments,
        this.store.get<number[]>('internalcomments:' + issue.id, []),
      ),
      state: prior || recovery ? 'blocked' : 'queued',
      reason: prior ? '過去の作業記録があります。復旧内容を確認し、再開してください' : '',
      createdAt: now(),
      updatedAt: now(),
      generation: 0,
      config,
      configHash: hash(config),
      runtimeHash: this.config.runtimeHash(repo),
      design: newRevision(id, 'design'),
      implementation: newRevision(id, 'implementation'),
      activeMilliseconds: 0,
      runs: 0,
      recovery: prior || recovery,
    };
    const saved = this.store.insert(task);
    this.store.event(saved.id, 'created', `${repo.github}#${number} を受け付けました (${source})`);
    this.onChange();
    return saved;
  }
  async create(
    repoRef: string,
    title: string,
    body: string,
    source: string,
    key: string,
  ): Promise<{ task?: Task; pending?: string }> {
    const repo = this.config.repository(repoRef);
    if (!repo.enabled) throw new UserError('repo が無効です');
    if (!title.trim() || title.length > 240)
      throw new UserError('タイトルは 1〜240 文字で入力してください');
    const operationKey = 'intake:' + key,
      old = this.store.operation<any>(operationKey);
    if (old) {
      if (old.body.repo !== repo.github || old.body.title !== title || old.body.body !== body)
        throw new UserError('送信 ID が別の依頼に使われています', 409);
      if (old.body.issue)
        return { task: await this.start(`${repo.github}#${old.body.issue}`, source) };
      return this.retryIntake(operationKey);
    }
    this.store.putOperation(operationKey, 'intake', 'pending', {
      repo: repo.github,
      title,
      body,
      source,
      attempted: false,
    });
    return this.retryIntake(operationKey);
  }
  async retryIntake(key: string): Promise<{ task?: Task; pending?: string }> {
    const op = this.store.operation<any>(key)!;
    if (op.status === 'running') return { pending: key };
    const data = op.body;
    this.store.putOperation(key, 'intake', 'running', data);
    const marker = `<!-- factory:intake:${hash(key)} -->`;
    try {
      let issue: Issue | undefined;
      if (data.attempted)
        issue = (await this.github.issues(data.repo)).find((i) => i.body?.includes(marker));
      if (data.attempted && !issue) {
        this.store.putOperation(key, 'intake', 'uncertain', {
          ...data,
          error: 'Issue 作成の成否を確定できません。GitHub を確認して再照合してください',
        });
        return { pending: key };
      }
      if (!issue) {
        data.attempted = true;
        this.store.putOperation(key, 'intake', 'running', data);
        issue = await this.github.createIssue(
          data.repo,
          data.title,
          `${data.body}\n\n依頼元: ${data.source}\n\n${marker}`,
          [],
        );
      }
      this.store.putOperation(key, 'intake', 'done', { ...data, issue: issue.number });
      return { task: await this.start(`${data.repo}#${issue.number}`, data.source) };
    } catch (e) {
      this.store.putOperation(key, 'intake', 'pending', { ...data, error: errorMessage(e) });
      return { pending: key };
    }
  }
  async reply(id: string, message: string, actor: string, key: string): Promise<void> {
    if (!message.trim()) throw new UserError('補足を入力してください');
    const task = this.store.task(id);
    const old = this.store.operation<any>('reply:' + key);
    if (old) {
      if (old.body.taskId !== id || old.body.message !== message)
        throw new UserError('送信 ID が別の補足に使われています', 409);
      if (old.status === 'done') return;
    }
    if (!old) {
      const designPr = !task.design.mergedSha ? task.design.pr : undefined;
      this.store.putOperation('reply:' + key, 'reply', 'pending', {
        taskId: id,
        message,
        actor,
        designPr,
      });
    }
    await this.flushReplies();
    await this.refresh(task.id);
    this.onChange();
  }
  async flushReplies() {
    if (this.flushing) return this.flushing;
    this.flushing = this.deliverReplies();
    try {
      await this.flushing;
    } finally {
      this.flushing = undefined;
    }
  }
  private async deliverReplies() {
    for (const op of this.store.operations('reply', 'pending')) {
      const task = this.store.task(op.body.taskId);
      try {
        const designPr = op.body.designPr;
        const comment = await this.github.commentOnce(
          task.repo,
          designPr ?? task.issueNumber,
          `${op.body.message}\n\n入力元: ${op.body.actor}`,
          op.key,
        );
        if (designPr) {
          const key = 'designreplies:' + task.id;
          this.store.set(key, [...new Set([...this.store.get<number[]>(key, []), comment.id])]);
        }
        this.store.putOperation(op.key, 'reply', 'done', op.body);
      } catch (e) {
        this.store.event(task.id, 'sync_error', errorMessage(e));
      }
    }
  }
  pendingReplies(id: string) {
    return this.store.operations('reply', 'pending').some((o) => o.body.taskId === id);
  }
  async refresh(id: string, snapshot?: Issue): Promise<Task> {
    const task = this.store.task(id);
    const pr = !task.design.mergedSha && !terminal.has(task.state) ? task.design.pr : undefined;
    const [issue, comments, feedback] = await Promise.all([
      snapshot ?? this.github.issue(task.repo, task.issueNumber),
      this.github.comments(task.repo, task.issueNumber),
      pr
        ? this.github.designFeedback(
            task.repo,
            pr,
            this.store.get<number[]>('designreplies:' + id, []),
          )
        : undefined,
    ]);
    const previousFeedback = task.designFeedback ?? [];
    const designFeedback =
      pr && feedback
        ? [
            ...previousFeedback.filter((entry) => entry.pr !== pr),
            ...(feedback.length
              ? [
                  {
                    pr,
                    comments: feedback.sort((a, b) =>
                      a.id.localeCompare(b.id, 'en', { numeric: true }),
                    ),
                  },
                ]
              : []),
          ]
        : previousFeedback;
    const designChanged = hash(designFeedback) !== hash(previousFeedback);
    const inputHash = issueInputHash(
      issue,
      comments,
      this.store.get<number[]>('internalcomments:' + issue.id, []),
      designFeedback,
    );
    const changed = inputHash !== task.inputHash;
    if (issue.state === 'open' && task.issue.state === 'closed' && terminal.has(task.state)) {
      return this.store.change(id, (current) => {
        current.issue = issue;
        current.comments = comments;
        current.inputHash = inputHash;
        current.generation++;
        current.design = newRevision(id, 'design', current.design.number + 1);
        current.implementation = newRevision(
          id,
          'implementation',
          current.implementation.number + 1,
        );
        delete current.verification;
        current.state = 'paused';
        current.previousState = 'designing';
        current.reason = 'Issue が reopen されました。内容を確認して再開してください';
      });
    }
    if (changed && !terminal.has(task.state)) {
      let applied = false;
      this.store.change(id, (current) => {
        if (current.generation !== task.generation) return;
        applied = true;
        current.issue = issue;
        current.comments = comments;
        current.inputHash = inputHash;
        if (designFeedback.length || current.designFeedback)
          current.designFeedback = designFeedback;
        const requests = feedback?.flatMap((item) =>
          item.changeRequest ? [item.changeRequest] : [],
        );
        if (requests?.length)
          current.design.handledReviews = [
            ...new Set([...(current.design.handledReviews ?? []), ...requests]),
          ];
        current.generation++;
        if (current.state === 'clarifying' && !current.design.mergedSha) {
          current.designClarificationAsked = true;
          delete current.design.review;
          delete current.design.approval;
          current.state = 'designing';
          current.reason = '回答を受け付けました';
        } else if (!current.design.pr) {
          current.state = current.state === 'paused' ? 'paused' : 'designing';
          current.reason = 'Issue の変更を設計へ反映します';
        } else {
          if (current.design.mergedSha) {
            const old = current.implementation;
            if (old.pr)
              this.store.putOperation(
                `supersede:${current.repo}:${old.pr}`,
                'close-pr',
                'pending',
                { repo: current.repo, pr: old.pr },
              );
            current.implementation = newRevision(id, 'implementation', old.number + 1);
            current.implementation.feedback = `以前の作業は ${old.workspace} に保持しています。新しい設計に合わせて必要な変更を取り込んでください。`;
            current.design = newRevision(id, 'design', current.design.number + 1);
          } else {
            if (current.design.review) {
              const { summary, questions, findings } = current.design.review;
              current.design.feedback =
                '前版の AI の所見\n' + JSON.stringify({ summary, questions, findings });
            }
            delete current.design.review;
            delete current.design.approval;
          }
          delete current.implementation.approval;
          delete current.implementation.review;
          delete current.verification;
          const paused = current.state === 'paused';
          current.state = paused ? 'paused' : 'designing';
          if (paused) current.previousState = 'designing';
          current.reason = designChanged
            ? '設計 PR のコメントを反映します'
            : 'Issue の更新により設計を再評価します';
        }
      });
      if (applied) {
        this.onCancel(id);
        this.store.event(
          id,
          'requirements_changed',
          designChanged ? '設計 PR のコメントを取り込みました' : 'Issue の要件が更新されました',
        );
      }
    } else
      this.store.change(id, (current) => {
        if (current.generation !== task.generation) return;
        current.issue = issue;
        current.comments = comments;
        current.inputHash = inputHash;
      });
    let current = this.store.task(id);
    if (issue.state === 'closed' && !terminal.has(current.state)) {
      const pr = current.implementation.pr
        ? await this.github.pull(current.repo, current.implementation.pr)
        : undefined;
      await this.action(id, pr?.merged ? 'complete-external' : 'cancel', {
        actor: 'github',
        message: 'Issue が close されました',
      });
      current = this.store.task(id);
    }
    return current;
  }
  async action(
    id: string,
    action: string,
    input: { actor: string; source?: string; sha?: string; inputHash?: string; message?: string },
  ): Promise<Task> {
    if (action === 'resume') await this.refresh(id);
    const task = this.store.task(id),
      phase: Phase =
        task.state.includes('design') || !task.design.mergedSha ? 'design' : 'implementation';
    if (action === 'accept-findings') {
      if (phase === 'design')
        throw new UserError('設計への所見は GitHub の設計 PR で判断してください', 409);
      if (task.state !== 'blocked' || !input.message?.trim())
        throw new UserError('blocked のレビュー指摘に対する受容理由が必要です');
      const updated = await this.refresh(id),
        rev = updated[phase];
      if (
        updated.generation !== task.generation ||
        !rev.review ||
        input.sha !== rev.sha ||
        input.inputHash !== updated.inputHash ||
        rev.review.sha !== rev.sha ||
        rev.review.inputHash !== updated.inputHash ||
        rev.review.questions.length ||
        rev.review.design_changed
      )
        throw new UserError('最新のレビューを確認してください', 409);
      const pr = await this.github.pull(task.repo, rev.pr!);
      if (pr.head.sha !== input.sha) throw new UserError('PR が更新されています', 409);
      rev.exception = {
        sha: rev.sha!,
        reviewHash: hash(rev.review),
        actor: input.actor,
        reason: input.message,
        at: now(),
      };
      if (!reviewRequirementMet(updated, phase))
        throw new UserError('受け入れ条件や未解決事項は例外扱いにできません');
      const approvalAfter = now();
      await this.github.ready(task.repo, pr);
      this.store.change(id, (t) => {
        if (t.generation !== task.generation) throw new UserError('状態が変わりました', 409);
        t.generation++;
        t[phase].exception = rev.exception;
        t[phase].approvalAfter = approvalAfter;
        t.state = 'awaiting_implementation_approval';
        t.reason = '指摘の例外判断を記録しました。別途、人間の承認が必要です';
      });
      this.store.event(id, 'review_exception', JSON.stringify(rev.exception));
      await this.github.status(
        task.repo,
        rev.sha!,
        'factory/ai-review',
        'success',
        '人間が根拠を記録して指摘を受容しました',
      );
    } else if (action === 'approve') {
      if (!['awaiting_design_approval', 'awaiting_implementation_approval'].includes(task.state))
        throw new UserError('現在は承認待ちではありません', 409);
      if (phase === 'design')
        throw new UserError('設計の承認は GitHub の設計 PR で Approve を選んでください', 409);
      const updated = await this.refresh(id);
      if (updated.generation !== task.generation || updated.inputHash !== task.inputHash)
        throw new UserError('Issue が変更されました。最新の内容を確認してください', 409);
      const rev = updated[phase],
        pr = await this.github.pull(updated.repo, rev.pr!);
      if (
        pr.draft ||
        !input.sha ||
        input.sha !== pr.head.sha ||
        input.sha !== rev.sha ||
        input.inputHash !== updated.inputHash ||
        !reviewRequirementMet(updated, phase)
      )
        throw new UserError('承認対象が更新されました。最新の PR を確認してください', 409);
      if (!input.actor.trim()) throw new UserError('承認者名が必要です');
      this.store.change(id, (t) => {
        if (t.generation !== task.generation || t.state !== task.state)
          throw new UserError('操作中に状態が変わりました', 409);
        t.generation++;
        t[phase].approval = {
          sha: input.sha!,
          inputHash: t.inputHash,
          actor: input.actor,
          source: input.source ?? 'web',
          at: now(),
        };
        t.state = 'ready_to_merge';
        t.reason = '承認を受け付けました';
      });
      this.store.event(
        id,
        'approval',
        JSON.stringify({
          phase,
          sha: input.sha,
          inputHash: task.inputHash,
          actor: input.actor,
          source: input.source ?? 'web',
        }),
      );
    } else if (
      action === 'pause' ||
      action === 'cancel' ||
      action === 'reject' ||
      action === 'complete-external'
    ) {
      if (terminal.has(task.state)) return task;
      this.onCancel(id);
      this.store.change(id, (t) => {
        t.previousState = t.state;
        t.generation++;
        t.state =
          action === 'pause'
            ? 'paused'
            : action === 'cancel'
              ? 'cancelled'
              : action === 'reject'
                ? 'rejected'
                : 'completed';
        t.reason = input.message ?? input.actor + ' による ' + action;
      });
    } else if (action === 'resume') {
      if (!['paused', 'blocked', 'clarifying', 'cancelled', 'rejected'].includes(task.state))
        throw new UserError('この Task は再開待ちではありません');
      if (task.issue.state === 'closed')
        throw new UserError('GitHub で Issue を reopen してから再開してください');
      if (task.recovery)
        throw new UserError(
          '過去のローカル記録がありません。バックアップを復元するか、新しい Issue で開始してください',
        );
      const config = await this.config.repoConfig(this.config.repository(task.repo));
      this.store.change(id, (t) => {
        if (t.generation !== task.generation || t.state !== task.state)
          throw new UserError('操作中に状態が変わりました。最新の状態で再開してください', 409);
        const policy = (value: RepoConfig) => ({
          ...value,
          limits: undefined,
          review: { ...value.review, max_fix_iterations: undefined },
        });
        const changed =
          hash(policy(t.config)) !== hash(policy(config)) ||
          t.runtimeHash !== this.config.runtimeHash(this.config.repository(t.repo));
        if ((t.state === 'clarifying' || t.previousState === 'clarifying') && !t.design.mergedSha)
          t.designClarificationAsked = true;
        if (t.state === 'clarifying' && t.design.pr && reviewRequirementMet(t, 'design'))
          t.previousState = 'design_reviewing';
        const repair = t[phase].reviewRepair;
        if (
          phase === 'implementation' &&
          t.state === 'blocked' &&
          repair &&
          repair.stalled >= t.config.review.max_fix_iterations
        )
          delete t[phase].reviewRepair;
        t.generation++;
        t.config = config;
        t.configHash = hash(config);
        t.runtimeHash = this.config.runtimeHash(this.config.repository(t.repo));
        t.state =
          t.previousState &&
          !terminal.has(t.previousState) &&
          !['paused', 'blocked', 'clarifying'].includes(t.previousState)
            ? t.previousState
            : t.design.mergedSha
              ? 'implementing'
              : 'designing';
        t.reason = '再開しました';
        delete t.retry;
        delete t.waitingChecksSince;
        if (changed) {
          for (const rev of [t.design, t.implementation])
            if (rev.pr && !rev.mergedSha)
              this.store.putOperation(`supersede:${t.repo}:${rev.pr}`, 'close-pr', 'pending', {
                repo: t.repo,
                pr: rev.pr,
              });
          t.design = newRevision(t.id, 'design', t.design.number + 1);
          t.implementation = newRevision(t.id, 'implementation', t.implementation.number + 1);
          delete t.verification;
          t.state = 'designing';
          t.reason = '設定変更を新しい設計・検証で評価します';
        }
      });
    } else if (action === 'changes') {
      if (!input.message?.trim()) throw new UserError('修正内容を入力してください');
      if (terminal.has(task.state))
        throw new UserError('完了・取消済みの Task は修正できません', 409);
      if (phase === 'design' && task.design.pr)
        throw new UserError('設計への修正依頼は GitHub の設計 PR にコメントしてください', 409);
      this.onCancel(id);
      this.store.change(id, (t) => {
        t.generation++;
        delete t[phase].approval;
        delete t[phase].review;
        delete t.verification;
        t[phase].feedback = input.message;
        t.state = phase === 'design' ? 'designing' : 'implementing';
        t.reason = '修正要求を受け付けました';
      });
    } else throw new UserError('未対応の操作です');
    this.store.event(id, action, `${input.actor}: ${input.message ?? action}`);
    this.onChange();
    return this.store.task(id);
  }
  async syncProgress(id: string): Promise<void> {
    const task = this.store.task(id);
    const text = [
      '## Factory',
      `設計 PR: ${task.design.url ?? '準備中'}`,
      `実装 PR: ${task.implementation.url ?? '準備中'}`,
      `[Web UI](${this.config.value.server.public_url}/?task=${task.id})`,
      `<!-- factory:internal:${task.id} -->`,
    ].join('\n\n');
    try {
      if (task.publishedState !== hash(text)) {
        const commentId = await this.github.progress(
          task.repo,
          task.issueNumber,
          text,
          task.id,
          task.progressCommentId,
        );
        this.registerInternalComment(task, commentId);
        this.store.change(id, (t) => {
          t.progressCommentId = commentId;
        });
        this.store.change(id, (t) => {
          t.publishedState = hash(text);
          delete t.syncError;
        });
      }
      if (terminal.has(task.state) && task.issue.state === 'open') {
        if (task.state !== 'completed')
          for (const rev of [task.design, task.implementation])
            if (rev.pr) {
              const pr = await this.github.pull(task.repo, rev.pr);
              if (pr.state === 'open') await this.github.closePull(task.repo, pr.number);
            }
        await this.github.closeIssue(task.repo, task.issueNumber, task.state === 'completed');
        this.store.change(id, (t) => {
          t.issue.state = 'closed';
        });
      }
      this.store.change(id, (t) => {
        delete t.syncError;
      });
    } catch (e) {
      this.store.change(id, (t) => {
        t.syncError = errorMessage(e);
      });
    }
  }
  async poll(): Promise<void> {
    if (this.polling) return this.polling;
    this.polling = this.pollOnce();
    try {
      await this.polling;
    } finally {
      this.polling = undefined;
    }
  }
  private async pollOnce(): Promise<void> {
    await this.flushClosures();
    for (const op of this.store.operations('intake'))
      if (['pending', 'uncertain'].includes(op.status)) await this.retryIntake(op.key);
    await this.flushReplies();
    for (const repo of this.config.value.repositories.filter((r) => r.enabled)) {
      let issues: Issue[];
      try {
        const started = new Date(Date.now() - 1000).toISOString();
        const updates = await this.github.issues(
          repo.github,
          undefined,
          this.store.get<string | undefined>('issues.since:' + repo.github, undefined),
        );
        const cached = new Map(
          this.store.get<Issue[]>('issues:' + repo.github, []).map((i) => [i.id, i]),
        );
        for (const issue of updates) cached.set(issue.id, issue);
        issues = [...cached.values()];
        this.store.set('issues:' + repo.github, issues);
        this.store.set('issues.updated:' + repo.github, now());
        this.store.set('issues.since:' + repo.github, started);
        for (const issue of issues)
          if (
            issue.state === 'open' &&
            issue.labels.some((l) => l.name === this.config.value.tickets.start_label) &&
            !this.store.issueTask(issue.id)
          )
            await this.start(`${repo.github}#${issue.number}`, 'github');
      } catch (e) {
        this.store.set('sync.error:' + repo.github, errorMessage(e));
        continue;
      }
      this.store.set('sync.error:' + repo.github, null);
      for (const task of this.store.tasks().filter((t) => t.repo === repo.github)) {
        try {
          // Retain snapshots even if a prior comment fetch failed after advancing since.
          const issue = issues.find((i) => i.id === task.issueId);
          if (
            !terminal.has(task.state) ||
            task.syncError ||
            (issue &&
              (issue.updated_at !== task.issue.updated_at || hash(issue) !== hash(task.issue)))
          )
            await this.refresh(task.id, issue);
          else if (terminal.has(task.state) && !task.syncError && task.issue.state === 'closed')
            continue;
          await this.syncProgress(task.id);
        } catch (e) {
          this.store.change(task.id, (t) => {
            t.syncError = errorMessage(e);
          });
        }
      }
    }
  }
  async flushClosures() {
    for (const op of this.store.operations('close-pr', 'pending')) {
      try {
        const pr = await this.github.pull(op.body.repo, op.body.pr);
        if (pr.state === 'open') await this.github.closePull(op.body.repo, op.body.pr);
        this.store.putOperation(op.key, 'close-pr', 'done', op.body);
      } catch (e) {
        this.store.event(null, 'sync_error', errorMessage(e));
      }
    }
  }
}
