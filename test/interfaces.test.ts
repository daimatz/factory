import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile, writeFile, mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import * as tar from 'tar';
import { fixture, advance, approve, result } from './helpers.js';
import { createWeb } from '../src/web.js';
import { backup, restore } from '../src/backup.js';
import { Config, repoSchema, projectSchema } from '../src/config.js';
import { Store } from '../src/store.js';
import { Agent } from '../src/agent.js';
import { run } from '../src/process.js';
import { environmentStatus } from '../src/environment.js';
import { commands } from '../src/discord.js';

test('Web UI / API から Issue 作成・一覧・承認を操作でき、クロスオリジン変更を拒否する', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const app = await createWeb(f.service);
  t.after(() => app.close());
  assert.equal((await app.inject('/health')).json().ok, true);
  const page = await app.inject('/');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /チケット/);
  assert.match((await app.inject('/app.js')).body, /renderTickets/);
  const payload = {
    repo: 'web',
    title: 'Web 依頼',
    body: '本文',
    actor: 'tester',
    requestId: 'web-1',
  };
  assert.equal((await app.inject({ method: 'POST', url: '/api/issues', payload })).statusCode, 403);
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/issues',
        payload,
        headers: { 'x-factory-request': '1', origin: 'https://evil.example' },
      })
    ).statusCode,
    403,
  );
  const created = await app.inject({
    method: 'POST',
    url: '/api/issues',
    payload,
    headers: { 'x-factory-request': '1' },
  });
  assert.equal(created.statusCode, 200);
  const id = created.json().task.id;
  assert.equal((await app.inject('/api/state')).json().tasks.length, 1);
  const task = await advance(f, id, 'awaiting_design_approval');
  const approval = await app.inject({
    method: 'POST',
    url: `/api/tasks/${id}/action`,
    headers: { 'x-factory-request': '1' },
    payload: {
      action: 'approve',
      actor: 'tester',
      sha: task.design.sha,
      inputHash: task.inputHash,
    },
  });
  assert.equal(approval.statusCode, 409);
  assert.match(approval.json().error, /GitHub の設計 PR/);
  assert.equal((await approve(f, task)).state, 'design_merging');
  const old = await app.inject('/api/repositories/web/config');
  process.env.FACTORY_TEST_WRITE_TOKEN = 'test-write-token-'.repeat(3);
  f.config.value.server.config_write_token_env = 'FACTORY_TEST_WRITE_TOKEN';
  t.after(() => {
    delete process.env.FACTORY_TEST_WRITE_TOKEN;
  });
  const saved = await app.inject({
    method: 'PUT',
    url: '/api/repositories/web/config',
    headers: {
      'x-factory-request': '1',
      authorization: `Bearer ${process.env.FACTORY_TEST_WRITE_TOKEN}`,
    },
    payload: { yaml: old.json().yaml, revision: 'stale' },
  });
  assert.equal(saved.statusCode, 409);
});
test('Webhook の署名を検証し、同じ delivery を二重登録しない', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const app = await createWeb(f.service);
  t.after(() => app.close());
  process.env.FACTORY_TEST_WEBHOOK_SECRET = 'test-webhook-secret';
  f.config.value.github.webhook_secret_env = 'FACTORY_TEST_WEBHOOK_SECRET';
  f.config.value.github.sync_mode = 'webhook';
  t.after(() => {
    delete process.env.FACTORY_TEST_WEBHOOK_SECRET;
  });
  const raw = JSON.stringify({ action: 'opened' }),
    headers = {
      'content-type': 'application/json',
      'x-github-delivery': 'delivery1',
      'x-github-event': 'issues',
      'x-hub-signature-256':
        'sha256=' + createHmac('sha256', 'test-webhook-secret').update(raw).digest('hex'),
    };
  assert.equal(
    (await app.inject({ method: 'POST', url: '/webhooks/github', headers, payload: raw }))
      .statusCode,
    202,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url: '/webhooks/github', headers, payload: raw }))
      .statusCode,
    202,
  );
  assert.equal(f.store.operations('webhook').length, 1);
  assert.equal(
    (await app.inject({ method: 'POST', url: '/webhooks/github', headers, payload: '{}' }))
      .statusCode,
    403,
  );
});
test('バックアップは未 push commit・未追跡成果物を復元し、秘密情報を除外する', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1');
  await advance(f, task.id, 'awaiting_design_approval');
  const workspace = path.join(f.config.workspacesDir, task.design.workspace);
  await writeFile(path.join(workspace, 'uncommitted.txt'), '作業中');
  await writeFile(path.join(workspace, '.env'), 'TOP_SECRET=never-copy');
  await writeFile(path.join(f.root, 'secrets.env'), 'GITHUB_TOKEN=never-copy');
  await writeFile(path.join(workspace, 'committed.txt'), '未 push commit');
  await f.git.command(workspace, ['add', 'committed.txt']);
  await f.git.command(workspace, ['commit', '-m', 'unpublished']);
  const head = await f.git.head(workspace);
  const archive = path.join(f.dir, 'backup.tar.gz');
  await backup(f.config, f.store, archive);
  assert.equal(f.store.get('paused', false), true);
  const entries: string[] = [];
  await tar.t({
    file: archive,
    onReadEntry: (e) => {
      entries.push(e.path);
    },
  });
  assert.ok(entries.some((e) => e.endsWith('secrets.env.example')));
  assert.ok(!entries.some((e) => e.endsWith('/.env') || e === 'secrets.env'));
  const root = path.join(f.dir, 'restored');
  await restore(root, archive);
  const config = await Config.load(root),
    store = new Store(path.join(config.dataDir, 'factory.sqlite'));
  try {
    const restored = store.task(task.id);
    assert.equal(restored.state, 'paused');
    assert.equal(store.get('paused', false), true);
    assert.equal(store.get('environment.applied', null), null);
    assert.equal(
      await readFile(
        path.join(config.workspacesDir, task.design.workspace, 'uncommitted.txt'),
        'utf8',
      ),
      '作業中',
    );
    assert.equal(await f.git.head(path.join(config.workspacesDir, task.design.workspace)), head);
    assert.equal(restored.verification, undefined);
  } finally {
    store.close();
  }
});
test('外部を指すシンボリックリンク入りアーカイブの復元を拒否する', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const malicious = path.join(f.dir, 'malicious');
  await mkdir(path.join(malicious, 'workspaces'), { recursive: true });
  await symlink('/etc', path.join(malicious, 'workspaces', 'escape'));
  const archive = path.join(f.dir, 'bad.tar.gz');
  await tar.c({ cwd: malicious, file: archive }, ['workspaces']);
  await assert.rejects(restore(path.join(f.dir, 'bad-restore'), archive), /復元できない/);
});
test('VM 定義の変更を検出し、古い検証結果ではマージしない', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1');
  await approve(f, await advance(f, task.id, 'awaiting_design_approval'));
  const impl = await advance(f, task.id, 'awaiting_implementation_approval');
  await approve(f, impl);
  const file = path.join(f.root, 'config/bootstrap/10-tools.sh');
  await writeFile(file, (await readFile(file, 'utf8')) + '\n# environment changed\n');
  assert.equal((await environmentStatus(f.config, f.store)).valid, false);
  await f.engine.tick();
  assert.equal(f.store.task(task.id).state, 'blocked');
  assert.equal(f.github.mergeCalls.length, 1);
});
test('command AI アダプターは stdin と構造化 JSON を処理しトークンを子プロセスへ渡さない', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1'),
    agent = new Agent(),
    script = path.join(f.dir, 'adapter.mjs');
  await writeFile(
    script,
    `let prompt='';for await(const chunk of process.stdin)prompt+=chunk;if(!prompt.includes('README'))process.exit(2);if(process.env.GITHUB_TOKEN)process.exit(3);console.log(JSON.stringify({summary:'ok',questions:[],findings:[],risk:'low',design_changed:false,acceptance:[]}));`,
  );
  const previous = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-private-token';
  try {
    const output = await agent.execute(
      {
        adapter: 'command',
        argv: [process.execPath, script],
        timeout_seconds: 10,
        max_cost_usd: 1,
      },
      {
        task,
        phase: 'design',
        review: false,
        workspace: f.root,
        designPath: 'docs/design.md',
        references: [],
      },
      path.join(f.dir, 'artifacts'),
      new AbortController().signal,
    );
    assert.equal(output.result.summary, 'ok');
  } finally {
    if (previous === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previous;
  }
});
test('設計の再レビューは方式の評価と前回の指摘を渡し、解消根拠を受け取る', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const task = await f.service.start('web#1');
  task.design.reviewRepair = {
    sha: 'previous-sha',
    tree: 'previous-tree',
    inputHash: task.inputHash,
    blockers: ['正常版に戻る条件が未定義'],
    stalled: 1,
  };
  const resolution = { id: 1, evidence: 'docs/design.md に復旧条件を定義した' };
  const script = path.join(f.dir, 'review.mjs');
  await writeFile(
    script,
    `import fs from 'node:fs';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const schema = JSON.parse(fs.readFileSync(process.env.FACTORY_SCHEMA_FILE, 'utf8'));
if (!prompt.includes('Review the design approach first') ||
    !prompt.includes('正常版に戻る条件が未定義') ||
    !schema.required.includes('resolved_blockers')) process.exit(2);
console.log(JSON.stringify(${JSON.stringify({ ...result, resolved_blockers: [resolution] })}));`,
  );
  const output = await new Agent().execute(
    { adapter: 'command', argv: [process.execPath, script], timeout_seconds: 10, max_cost_usd: 1 },
    {
      task,
      phase: 'design',
      review: true,
      workspace: f.root,
      designPath: 'docs/design.md',
      references: [],
    },
    path.join(f.dir, 'review-artifacts'),
    new AbortController().signal,
  );
  assert.deepEqual(output.result.resolved_blockers, [resolution]);
});

test('実行プロセスのキャンセル・タイムアウトが有効', async () => {
  const controller = new AbortController(),
    timer = setTimeout(() => controller.abort(), 100);
  try {
    await assert.rejects(
      run([process.execPath, '-e', 'setInterval(()=>{},1000)'], { signal: controller.signal }),
      /停止/,
    );
  } finally {
    clearTimeout(timer);
  }
  const result = await run([process.execPath, '-e', 'setInterval(()=>{},1000)'], { timeout: 0.1 });
  assert.equal(result.code, 124);
});
test('Discord コマンド定義に受付・補足・停止・再開を含める', () => {
  const options = commands()[0]!.options!.map((o) => o.name);
  for (const name of [
    'new',
    'start',
    'status',
    'reply',
    'changes',
    'pause',
    'resume',
    'cancel',
    'list',
    'model',
  ])
    assert.ok(options.includes(name));
});
