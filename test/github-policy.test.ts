import test from 'node:test';
import assert from 'node:assert/strict';
import { Config, projectSchema, repoSchema } from '../src/config.js';
import { GitHub, GitHubError } from '../src/github.js';
import { autoMergeReasons, reviewPassed } from '../src/policy.js';
import { fixture, advance, approve } from './helpers.js';
import type { Pull } from '../src/types.js';

const pr: Pull = {
  number: 1,
  html_url: '',
  state: 'open',
  merged: false,
  draft: false,
  mergeable: true,
  mergeable_state: 'clean',
  head: { ref: 'feature', sha: 'abc' },
  base: { ref: 'main', sha: 'base' },
  merge_commit_sha: null,
};
class ChecksGitHub extends GitHub {
  checkRuns: any[] = [];
  commitStatuses: any[] = [];
  reviewValues: any[] = [];
  rules: any[] = [];
  protection: any = {};
  override async token() {
    return 'unused';
  }
  override async request<T = any>(_method: string, endpoint: string): Promise<T> {
    if (endpoint.includes('/check-runs')) return { check_runs: this.checkRuns } as T;
    if (endpoint.includes('/statuses')) return this.commitStatuses as T;
    if (endpoint.includes('/reviews')) return this.reviewValues as T;
    if (endpoint.includes('/rules/')) return this.rules as T;
    if (endpoint.endsWith('/protection')) return this.protection as T;
    throw new Error(endpoint);
  }
}
const github = () =>
  new ChecksGitHub(
    new Config(
      '/tmp/factory-policy',
      projectSchema.parse({ version: 1, project: { name: 'policy' } }),
    ),
  );
test('必須 CI の欠落・失敗・別 App のチェックはマージを許可しない', async () => {
  const gh = github(),
    config = repoSchema.parse({
      version: 1,
      verification: { required_github_checks: [{ name: 'test', app_id: 7 }] },
    });
  gh.protection = { required_status_checks: { strict: true } };
  assert.equal((await gh.gate('acme/web', pr, config, true)).allowed, false);
  gh.checkRuns = [
    { id: 1, name: 'test', app: { id: 8 }, status: 'completed', conclusion: 'success' },
  ];
  assert.equal((await gh.gate('acme/web', pr, config, true)).allowed, false);
  gh.checkRuns = [
    { id: 2, name: 'test', app: { id: 7 }, status: 'completed', conclusion: 'success' },
  ];
  assert.equal((await gh.gate('acme/web', pr, config, true)).allowed, true);
  gh.commitStatuses = [{ context: 'lint', state: 'failure' }];
  assert.equal((await gh.gate('acme/web', pr, config, true)).allowed, false);
});
test('GitHub 必須承認は Bot・古い SHA・Discord 承認で代替しない', async () => {
  const gh = github(),
    config = repoSchema.parse({ version: 1 });
  gh.protection = { required_pull_request_reviews: { required_approving_review_count: 1 } };
  gh.reviewValues = [{ user: { login: 'bot', type: 'Bot' }, state: 'APPROVED', commit_id: 'abc' }];
  assert.equal((await gh.gate('acme/web', pr, config, false)).allowed, false);
  gh.reviewValues = [
    { user: { login: 'human', type: 'User' }, state: 'APPROVED', commit_id: 'old' },
  ];
  assert.equal((await gh.gate('acme/web', pr, config, false)).allowed, false);
  gh.reviewValues[0].commit_id = 'abc';
  assert.equal((await gh.gate('acme/web', pr, config, false)).allowed, true);
  gh.reviewValues.push({
    user: { login: 'reviewer', type: 'User' },
    state: 'CHANGES_REQUESTED',
    commit_id: 'abc',
  });
  assert.equal((await gh.gate('acme/web', pr, config, false)).allowed, false);
});
test('自動マージには strict 最新化が必要で、未対応 ruleset は通過しない', async () => {
  const gh = github(),
    config = repoSchema.parse({ version: 1 });
  assert.equal((await gh.gate('acme/web', pr, config, true)).allowed, false);
  gh.rules = [
    {
      type: 'required_status_checks',
      parameters: { strict_required_status_checks_policy: true, required_status_checks: [] },
    },
  ];
  assert.equal((await gh.gate('acme/web', pr, config, true)).allowed, true);
  gh.rules.push({ type: 'merge_queue' });
  assert.equal((await gh.gate('acme/web', pr, config, true)).allowed, false);
});
test('最新チェックの成功を採用し、Factory 自身の policy 待ちで循環しない', async () => {
  const gh = github(),
    config = repoSchema.parse({ version: 1 });
  gh.commitStatuses = [
    { context: 'factory/policy', state: 'pending' },
    { context: 'test', state: 'success' },
    { context: 'test', state: 'failure' },
  ];
  gh.protection = {
    required_status_checks: { contexts: ['test', 'factory/policy'], strict: true },
  };
  assert.equal((await gh.gate('acme/web', pr, config, true)).allowed, true);
});

test('同じ SHA でも要件再評価より前の GitHub 承認を採用しない', async () => {
  const gh = github();
  gh.reviewValues = [
    {
      user: { login: 'human', type: 'User' },
      state: 'APPROVED',
      commit_id: 'abc',
      submitted_at: '2026-11-01T00:00:00Z',
    },
  ];
  assert.equal(await gh.approval('acme/web', 1, 'abc', '2026-11-02T00:00:00Z'), undefined);
  gh.reviewValues[0].submitted_at = '2026-11-03T00:00:00Z';
  assert.equal(await gh.approval('acme/web', 1, 'abc', '2026-11-02T00:00:00Z'), 'human');
});
test('自動マージは危険パス・リネーム元・シンボリックリンク・古いレビューを拒否する', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const repo = f.config.value.repositories[0]!,
    config = await f.config.repoConfig(repo);
  config.merge.auto.enabled = true;
  await f.config.saveRepo(repo, config);
  const task = await f.service.start('web#1');
  await approve(f, await advance(f, task.id, 'awaiting_design_approval'));
  const ready = await advance(f, task.id, 'ready_to_merge');
  const file = {
    filename: 'README.md',
    status: 'modified',
    additions: 2,
    deletions: 1,
    patch: 'diff',
    mode: '100644',
  };
  const env = await f.config.environmentHash();
  assert.deepEqual(autoMergeReasons(ready, [file], env), []);
  assert.ok(autoMergeReasons(ready, [{ ...file, mode: '120000' }], env).length);
  assert.ok(
    autoMergeReasons(ready, [{ ...file, previous_filename: '.github/workflows/ci.yml' }], env)
      .length,
  );
  assert.ok(autoMergeReasons(ready, [{ ...file, filename: 'docs/run.sh' }], env).length);
  ready.implementation.review!.sha = 'old';
  assert.equal(reviewPassed(ready, 'implementation'), false);
  assert.ok(autoMergeReasons(ready, [file], env).length);
});
