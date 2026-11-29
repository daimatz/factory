import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Config, RepoConfig } from './config.js';
import { Comment, DesignFeedback, FileChange, Gate, Issue, Pull } from './types.js';
import { hash, readOptional, redact, UserError } from './util.js';

export function githubAppJwt(appId: string, key: string): string {
  const timestamp = Math.floor(Date.now() / 1000);
  const head = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ iat: timestamp - 60, exp: timestamp + 540, iss: appId }),
  ).toString('base64url');
  const signer = createSign('RSA-SHA256');
  signer.update(`${head}.${payload}`);
  return `${head}.${payload}.${signer.sign(key, 'base64url')}`;
}

export class GitHubError extends UserError {
  readonly retryable: boolean;
  readonly retryAt?: number;
  constructor(
    public status: number,
    message: string,
    headers = new Headers(),
  ) {
    super(message, status === 404 ? 404 : 502);
    const limited =
      status === 429 ||
      (status === 403 &&
        (headers.has('retry-after') || headers.get('x-ratelimit-remaining') === '0'));
    this.retryable = limited || status >= 500;
    if (limited) {
      const after = headers.get('retry-after');
      const delay =
        after === null
          ? 0
          : /^\d+(\.\d+)?$/.test(after)
            ? Date.now() + Number(after) * 1000
            : Date.parse(after);
      const reset =
        headers.get('x-ratelimit-remaining') === '0'
          ? Number(headers.get('x-ratelimit-reset')) * 1000
          : 0;
      this.retryAt = Math.max(
        Date.now() + 60000,
        Number.isFinite(delay) ? delay : 0,
        Number.isFinite(reset) ? reset : 0,
      );
    }
  }
}
export class GitHub {
  private cached?: { token: string; expires: number };
  private limited?: GitHubError;
  private readonly validators = new Map<string, { etag: string; value: unknown }>();
  constructor(
    public config: Config,
    private fetcher: typeof fetch = fetch,
  ) {}
  async token(): Promise<string> {
    const direct = process.env[this.config.value.github.token_env];
    if (direct) return direct;
    if (this.cached && this.cached.expires > Date.now() + 60000) return this.cached.token;
    const file = path.resolve(
      this.config.root,
      'config',
      this.config.value.github.credentials_file,
    );
    const raw = await readOptional(file);
    if (!raw) throw new UserError('GITHUB_TOKEN または secrets/github.json を設定してください');
    const creds = JSON.parse(raw);
    if (creds.token_env && process.env[creds.token_env]) return process.env[creds.token_env]!;
    if (!creds.app_id || !creds.installation_id || !creds.private_key_file)
      throw new UserError('GitHub App の app_id / installation_id / private_key_file が必要です');
    const key = await readFile(path.resolve(path.dirname(file), creds.private_key_file), 'utf8');
    const jwt = githubAppJwt(String(creds.app_id), key);
    const result = await this.request<any>(
      'POST',
      `/app/installations/${creds.installation_id}/access_tokens`,
      {},
      jwt,
    );
    this.cached = { token: result.token, expires: Date.parse(result.expires_at) };
    return result.token;
  }
  async request<T = any>(
    method: string,
    endpoint: string,
    body?: unknown,
    token?: string,
    revalidate = false,
  ): Promise<T> {
    if (this.limited?.retryAt && Date.now() < this.limited.retryAt) throw this.limited;
    const cached = revalidate ? this.validators.get(endpoint) : undefined;
    const response = await this.fetcher(
      this.config.value.github.api_url.replace(/\/$/, '') + endpoint,
      {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
        headers: {
          Authorization: `Bearer ${token ?? (await this.token())}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
          'User-Agent': 'factory/0.1',
          ...(cached ? { 'If-None-Match': cached.etag } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    );
    if (response.status === 304 && cached) return cached.value as T;
    if (!response.ok) {
      const message = await response.text();
      const error = new GitHubError(
        response.status,
        redact(
          `GitHub ${method} ${endpoint.split('?')[0]}: ${response.status} ${message.slice(0, 500)}`,
        ),
        response.headers,
      );
      if (error.retryAt) this.limited = error;
      throw error;
    }
    if (response.status === 204) return undefined as T;
    const value = (await response.json()) as T;
    if (revalidate) {
      const etag = response.headers.get('etag');
      this.validators.delete(endpoint);
      if (etag) {
        if (this.validators.size >= 256)
          this.validators.delete(this.validators.keys().next().value!);
        this.validators.set(endpoint, { etag, value });
      }
    }
    return value;
  }
  async pages<T>(endpoint: string, key?: string, revalidate = false): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; page <= 100; page++) {
      const value = await this.request<any>(
        'GET',
        `${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`,
        undefined,
        undefined,
        revalidate,
      );
      const rows = key ? value[key] : value;
      if (!Array.isArray(rows)) throw new UserError('GitHub のページ応答が不正です');
      all.push(...rows);
      if (rows.length < 100) return all;
    }
    throw new UserError('GitHub の取得件数上限に達しました。取得範囲を絞ってください');
  }
  repo(repo: string) {
    return this.request<any>('GET', `/repos/${repo}`);
  }
  async issues(repo: string, label?: string, since?: string): Promise<Issue[]> {
    return (
      await this.pages<Issue>(
        `/repos/${repo}/issues?state=all&sort=updated&direction=desc${label ? '&labels=' + encodeURIComponent(label) : ''}${since ? '&since=' + encodeURIComponent(since) : ''}`,
      )
    ).filter((i) => !i.pull_request);
  }
  async issue(repo: string, n: number): Promise<Issue> {
    const i = await this.request<Issue>('GET', `/repos/${repo}/issues/${n}`);
    if (i.pull_request) throw new UserError('PR ではなく Issue を指定してください');
    return i;
  }
  comments(repo: string, n: number) {
    return this.pages<Comment>(`/repos/${repo}/issues/${n}/comments`, undefined, true);
  }
  createIssue(repo: string, title: string, body: string, labels: string[]) {
    return this.request<Issue>('POST', `/repos/${repo}/issues`, { title, body, labels });
  }
  closeIssue(repo: string, n: number, completed: boolean) {
    return this.request('PATCH', `/repos/${repo}/issues/${n}`, {
      state: 'closed',
      state_reason: completed ? 'completed' : 'not_planned',
    });
  }
  updateIssue(repo: string, n: number, body: { title?: string; body?: string }) {
    return this.request<Issue>('PATCH', `/repos/${repo}/issues/${n}`, body);
  }
  async commentOnce(repo: string, n: number, text: string, key: string): Promise<Comment> {
    const marker = `<!-- factory:operation:${hash(key)} -->`;
    const existing = (await this.comments(repo, n)).find((c) => c.body.includes(marker));
    if (existing) return existing;
    return this.request<Comment>('POST', `/repos/${repo}/issues/${n}/comments`, {
      body: `${text}\n\n${marker}`,
    });
  }
  async progress(
    repo: string,
    n: number,
    text: string,
    taskId: string,
    commentId?: number,
  ): Promise<number> {
    const marker = `<!-- factory:progress:${taskId} -->`,
      body = `${text}\n\n${marker}`;
    if (commentId) {
      try {
        await this.request('PATCH', `/repos/${repo}/issues/comments/${commentId}`, { body });
        return commentId;
      } catch (e) {
        if (!(e instanceof GitHubError) || e.status !== 404) throw e;
      }
    }
    const old = (await this.comments(repo, n)).find((c) => c.body.includes(marker));
    if (old) {
      if (old.body !== body)
        await this.request('PATCH', `/repos/${repo}/issues/comments/${old.id}`, { body });
      return old.id;
    }
    return (await this.request<Comment>('POST', `/repos/${repo}/issues/${n}/comments`, { body }))
      .id;
  }
  async ensureLabel(repo: string, name: string) {
    try {
      await this.request('GET', `/repos/${repo}/labels/${encodeURIComponent(name)}`);
    } catch (e) {
      if (!(e instanceof GitHubError) || e.status !== 404) throw e;
      await this.request('POST', `/repos/${repo}/labels`, {
        name,
        color: '5865f2',
        description: 'Factory workflow',
      });
    }
  }
  pull(repo: string, n: number) {
    return this.request<Pull>('GET', `/repos/${repo}/pulls/${n}`);
  }
  async findPull(repo: string, branch: string): Promise<Pull | undefined> {
    const rows = await this.pages<Pull>(
      `/repos/${repo}/pulls?state=all&head=${encodeURIComponent(repo.split('/')[0] + ':' + branch)}`,
    );
    return rows.find((p) => p.head.ref === branch);
  }
  async ensurePull(
    repo: string,
    branch: string,
    base: string,
    title: string,
    body: string,
    draft = false,
  ): Promise<Pull> {
    const old = await this.findPull(repo, branch);
    if (old) return this.pull(repo, old.number);
    return this.request<Pull>('POST', `/repos/${repo}/pulls`, {
      head: branch,
      base,
      title,
      body,
      draft,
    });
  }
  async ready(_repo: string, pr: Pull) {
    if (!pr.draft) return;
    await this.setDraft(pr, false);
  }
  async draft(_repo: string, pr: Pull) {
    if (pr.draft) return;
    await this.setDraft(pr, true);
  }
  private async setDraft(pr: Pull, draft: boolean) {
    if (!pr.node_id) throw new UserError('PR の node_id がありません');
    const mutation = draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview';
    const result = await this.request<any>('POST', '/graphql', {
      query: `mutation($id:ID!){${mutation}(input:{pullRequestId:$id}){pullRequest{isDraft}}}`,
      variables: { id: pr.node_id },
    });
    if (result.errors || result.data?.[mutation]?.pullRequest?.isDraft !== draft)
      throw new UserError('GitHub で PR のレビュー状態を変更できませんでした');
  }
  closePull(repo: string, n: number) {
    return this.request('PATCH', `/repos/${repo}/pulls/${n}`, { state: 'closed' });
  }
  files(repo: string, n: number) {
    return this.pages<FileChange>(`/repos/${repo}/pulls/${n}/files`);
  }
  reviews(repo: string, n: number) {
    return this.pages<any>(`/repos/${repo}/pulls/${n}/reviews`, undefined, true);
  }
  async designFeedback(repo: string, n: number, relayedIds: number[]): Promise<DesignFeedback[]> {
    const [comments, reviews, inline] = await Promise.all([
      this.comments(repo, n),
      this.reviews(repo, n),
      this.pages<
        Comment & {
          pull_request_review_id: number;
          path: string;
          line?: number;
          original_line?: number;
        }
      >(`/repos/${repo}/pulls/${n}/comments`, undefined, true),
    ]);
    const human = (c: Comment) => c.user?.login && c.user.type !== 'Bot';
    const feedback: DesignFeedback[] = [];
    for (const c of comments)
      if ((human(c) || relayedIds.includes(c.id)) && c.body.trim())
        feedback.push({ id: `comment:${c.id}`, author: c.user.login, body: c.body });
    for (const r of reviews)
      if (
        human(r) &&
        (r.state === 'CHANGES_REQUESTED' || (r.state === 'COMMENTED' && r.body?.trim()))
      )
        feedback.push({
          id: `review:${r.id}`,
          author: r.user.login,
          body: r.body ?? '',
          ...(r.state === 'CHANGES_REQUESTED' ? { changeRequest: String(r.id) } : {}),
        });
    const pending = new Set(reviews.filter((r) => r.state === 'PENDING').map((r) => r.id));
    for (const c of inline)
      if (human(c) && !pending.has(c.pull_request_review_id) && c.body.trim())
        feedback.push({
          id: `inline:${c.id}`,
          author: c.user.login,
          body: c.body,
          path: c.path,
          line: c.line ?? c.original_line,
        });
    return feedback;
  }
  async approval(
    repo: string,
    n: number,
    sha: string,
    after?: string,
  ): Promise<string | undefined> {
    const reviews = await this.reviews(repo, n);
    const latest = new Map<string, any>();
    for (const r of reviews) {
      if (r.user?.type === 'Bot' || !r.user?.login) continue;
      if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state))
        latest.set(r.user.login, r);
    }
    if ([...latest.values()].some((r) => r.state === 'CHANGES_REQUESTED')) return;
    return [...latest.values()].find(
      (r) =>
        r.state === 'APPROVED' &&
        r.commit_id === sha &&
        (!after || Date.parse(r.submitted_at) >= Date.parse(after)),
    )?.user.login;
  }
  async requestedChanges(repo: string, n: number): Promise<{ key: string; text: string }[]> {
    const latest = new Map<string, any>();
    for (const r of await this.reviews(repo, n))
      if (
        r.user?.type !== 'Bot' &&
        ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)
      )
        latest.set(r.user.login, r);
    const requests = [];
    for (const r of latest.values())
      if (r.state === 'CHANGES_REQUESTED') {
        const comments = await this.pages<any>(
          `/repos/${repo}/pulls/${n}/reviews/${r.id}/comments`,
        );
        requests.push({
          key: String(r.id),
          text:
            `${r.user.login}: ${r.body ?? ''}\n` +
            comments.map((c) => `${c.path}:${c.line ?? c.original_line} ${c.body}`).join('\n'),
        });
      }
    return requests;
  }
  status(
    repo: string,
    sha: string,
    context: string,
    state: 'pending' | 'success' | 'failure' | 'error',
    description: string,
  ) {
    return this.request('POST', `/repos/${repo}/statuses/${sha}`, {
      state,
      context,
      description: description.slice(0, 140),
    });
  }
  async reviewReport(repo: string, n: number, body: string, key: string) {
    await this.commentOnce(repo, n, body, key);
  }
  merge(repo: string, n: number, sha: string, method: string) {
    return this.request<{ merged: boolean; sha: string; message: string }>(
      'PUT',
      `/repos/${repo}/pulls/${n}/merge`,
      { sha, merge_method: method },
    );
  }
  async checkFailures(repo: string, sha: string): Promise<string[]> {
    const [runs, statuses] = await Promise.all([
      this.pages<any>(`/repos/${repo}/commits/${sha}/check-runs`, 'check_runs'),
      this.pages<any>(`/repos/${repo}/commits/${sha}/statuses`),
    ]);
    const latest = new Map<string, any>();
    for (const s of statuses) if (!latest.has(s.context)) latest.set(s.context, s);
    const latestRuns = new Map<string, any>();
    for (const r of runs) {
      const key = r.name + ':' + r.app?.id;
      if (!latestRuns.has(key) || r.id > latestRuns.get(key).id) latestRuns.set(key, r);
    }
    return [
      ...[...latest.values()]
        .filter((s) => !s.context.startsWith('factory/') && ['failure', 'error'].includes(s.state))
        .map((s) => `${s.context}: ${s.description ?? s.state} ${s.target_url ?? ''}`),
      ...[...latestRuns.values()]
        .filter(
          (r) =>
            !r.name.startsWith('factory/') &&
            r.status === 'completed' &&
            ['failure', 'timed_out', 'action_required', 'startup_failure'].includes(r.conclusion),
        )
        .map(
          (r) =>
            `${r.name}: ${r.conclusion}\n${String(r.output?.summary ?? '').slice(0, 10000)}\n${r.details_url ?? ''}`,
        ),
    ];
  }
  async branchSha(repo: string, branch: string): Promise<string> {
    return (await this.request<any>('GET', `/repos/${repo}/branches/${encodeURIComponent(branch)}`))
      .commit.sha;
  }
  async gate(repo: string, pr: Pull, config: RepoConfig, automatic: boolean): Promise<Gate> {
    const reasons: string[] = [];
    if (pr.state !== 'open' || pr.draft || pr.mergeable !== true)
      reasons.push('PR がマージ可能な状態ではありません');
    if (!['clean', 'unstable', 'has_hooks'].includes(pr.mergeable_state))
      reasons.push(`GitHub mergeable_state: ${pr.mergeable_state}`);
    const [runs, statuses, reviews, rules] = await Promise.all([
      this.pages<any>(`/repos/${repo}/commits/${pr.head.sha}/check-runs`, 'check_runs'),
      this.pages<any>(`/repos/${repo}/commits/${pr.head.sha}/statuses`),
      this.reviews(repo, pr.number),
      this.pages<any>(`/repos/${repo}/rules/branches/${encodeURIComponent(pr.base.ref)}`),
    ]);
    let protection: any = {};
    try {
      protection = await this.request(
        'GET',
        `/repos/${repo}/branches/${encodeURIComponent(pr.base.ref)}/protection`,
      );
    } catch (e) {
      if (!(e instanceof GitHubError) || e.status !== 404) throw e;
    }
    let strict = !!protection.required_status_checks?.strict;
    let approvals = protection.required_pull_request_reviews?.required_approving_review_count ?? 0;
    let codeowners = !!protection.required_pull_request_reviews?.require_code_owner_reviews;
    let conversation = !!protection.required_conversation_resolution?.enabled;
    const required: { name: string; app_id?: number }[] = [
      ...config.verification.required_github_checks,
    ];
    for (const check of protection.required_status_checks?.checks ?? [])
      required.push({ name: check.context, app_id: check.app_id ?? undefined });
    for (const context of protection.required_status_checks?.contexts ?? [])
      if (!required.some((c) => c.name === context)) required.push({ name: context });
    for (const rule of rules) {
      if (rule.type === 'required_status_checks') {
        strict ||= !!rule.parameters?.strict_required_status_checks_policy;
        for (const c of rule.parameters?.required_status_checks ?? [])
          required.push({ name: c.context, app_id: c.integration_id ?? undefined });
      } else if (rule.type === 'pull_request') {
        approvals = Math.max(approvals, rule.parameters?.required_approving_review_count ?? 0);
        codeowners ||= !!rule.parameters?.require_code_owner_review;
        conversation ||= !!rule.parameters?.required_review_thread_resolution;
      } else if (!['non_fast_forward', 'deletion', 'required_linear_history'].includes(rule.type))
        reasons.push(`GitHub での操作が必要なルール: ${rule.type}`);
    }
    const latestReviews = new Map<string, any>();
    for (const r of reviews)
      if (
        r.user?.type !== 'Bot' &&
        ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)
      )
        latestReviews.set(r.user?.login, r);
    if ([...latestReviews.values()].some((r) => r.state === 'CHANGES_REQUESTED'))
      reasons.push('人間の修正要求が未解決です');
    if (
      [...latestReviews.values()].filter(
        (r) => r.state === 'APPROVED' && r.commit_id === pr.head.sha,
      ).length < approvals
    )
      reasons.push('GitHub の必要な人間の承認が不足しています');
    if ((codeowners || conversation) && pr.mergeable_state !== 'clean')
      reasons.push('CODEOWNERS または会話解決の条件を確認できません');
    const latestStatuses = new Map<string, any>();
    for (const s of statuses) if (!latestStatuses.has(s.context)) latestStatuses.set(s.context, s);
    const latestRuns = new Map<string, any>();
    for (const r of runs) {
      const key = r.name + ':' + r.app?.id;
      if (!latestRuns.has(key) || r.id > latestRuns.get(key).id) latestRuns.set(key, r);
    }
    // Our own checks are evaluated independently by the workflow; avoid circular factory/policy gating.
    for (const s of latestStatuses.values())
      if (!s.context.startsWith('factory/') && s.state !== 'success')
        reasons.push(`チェック ${s.context}: ${s.state}`);
    for (const r of latestRuns.values())
      if (
        !r.name.startsWith('factory/') &&
        (r.status !== 'completed' || !['success', 'neutral', 'skipped'].includes(r.conclusion))
      )
        reasons.push(`チェック ${r.name}: ${r.conclusion ?? r.status}`);
    for (const c of required) {
      if (c.name.startsWith('factory/')) continue;
      const s = latestStatuses.get(c.name);
      const r = [...latestRuns.values()].find(
        (v) => v.name === c.name && (c.app_id === undefined || v.app?.id === c.app_id),
      );
      if (
        !(r?.status === 'completed' && r?.conclusion === 'success') &&
        !(c.app_id === undefined && s?.state === 'success')
      )
        reasons.push(`必須チェック ${c.name} が成功していません`);
    }
    if (automatic && !strict)
      reasons.push('自動マージには GitHub 側の基準ブランチ最新化の必須設定が必要です');
    return { allowed: reasons.length === 0, reasons, strict };
  }
  async gitEnv(): Promise<NodeJS.ProcessEnv> {
    return {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from('x-access-token:' + (await this.token())).toString('base64')}`,
      GIT_TERMINAL_PROMPT: '0',
    };
  }
}
