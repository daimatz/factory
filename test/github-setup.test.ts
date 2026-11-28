import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import { GitHub } from '../src/github.js';
import { startGitHubAppSetup } from '../src/github-setup.js';
import { setup } from '../src/setup.js';
import { setupFixture, expectedPermissions } from './github-setup-helper.js';

test('専用 App の登録から全対象 repo の確認・秘密鍵保存まで自動化し、通常の認証で使える', async (t) => {
  const f = await setupFixture();
  t.after(f.close);
  const s = await f.start();
  assert.equal(s.entry.statusCode, 200);
  const manifest = JSON.parse(
    s.entry.body
      .match(/name="manifest" value="([^"]+)"/)![1]!
      .replaceAll('&quot;', '"')
      .replaceAll('&amp;', '&'),
  );
  assert.equal(manifest.public, false);
  assert.equal(manifest.request_oauth_on_install, false);
  // Polling does not register a hook. Even inactive loopback hook URLs are rejected by GitHub.
  assert.equal(Object.hasOwn(manifest, 'hook_attributes'), false);
  assert.equal(manifest.redirect_url, s.url.origin + '/callback');
  assert.equal(manifest.setup_url, s.url.origin + '/installed');
  assert.deepEqual(manifest.default_permissions, expectedPermissions);
  assert.deepEqual(manifest.default_events, []);
  assert.match(s.entry.body, /action="https:\/\/github.com\/settings\/apps\/new/);
  assert.equal((s.app.server.address() as any).address, '127.0.0.1');
  assert.equal((await s.callback()).statusCode, 302);
  const pendingFile = path.join(f.root, 'secrets/github.json.pending');
  assert.equal((await stat(pendingFile)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(pendingFile))).mode & 0o777, 0o700);
  const page = await s.app.inject({ url: s.url.pathname, headers: s.headers });
  assert.match(page.body, /factory-example\/installations\/new/);
  assert.doesNotMatch(page.body, /PRIVATE KEY|unused-client-secret|unused-webhook-secret/);
  assert.equal((await s.poll()).json().complete, false);
  f.remote.selected.add('acme/web');
  assert.match((await s.poll()).json().message, /acme\/api/);
  await assert.rejects(access(path.join(f.root, 'secrets/github.json')));
  f.remote.selected.add('acme/api');
  assert.equal((await s.poll()).json().complete, true);
  await s.done;
  const file = path.join(f.root, 'secrets/github.json');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(saved, {
    app_id: '123',
    installation_id: '456',
    private_key_file: 'github-app-123.pem',
  });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(
    (await stat(path.join(f.root, 'secrets', saved.private_key_file))).mode & 0o777,
    0o600,
  );
  await assert.rejects(access(pendingFile));
  assert.equal(await new GitHub(f.config, f.fetcher).token(), 'installation-test-token');
  await s.close();
  const count = f.calls.length;
  assert.equal(await startGitHubAppSetup(f.config, { port: 0, fetcher: f.fetcher }), undefined);
  assert.equal(f.calls.length, count);
});

test('Organization の専用 App に必要な作成先を選び、中断後は同じ App のインストールから再開する', async (t) => {
  const f = await setupFixture('Organization');
  t.after(f.close);
  const first = await f.start();
  assert.match(first.entry.body, /github.com\/organizations\/acme\/settings\/apps\/new/);
  await first.callback();
  await first.close();
  const next = await f.start();
  assert.match(next.entry.body, /factory-example\/installations\/new/);
  assert.doesNotMatch(next.entry.body, /name="manifest"/);
  f.remote.selected = new Set(['acme/web', 'acme/api']);
  assert.equal((await next.poll()).json().complete, true);
  assert.equal(f.remote.conversions, 1);
});

test('callback の state・cookie、操作元・Host を照合し、偽の Installation ID を採用しない', async (t) => {
  const f = await setupFixture();
  t.after(f.close);
  const s = await f.start();
  const requests = [
    { url: `/callback?state=${s.state}&code=test-code`, headers: { host: s.url.host } },
    { url: '/callback?state=wrong&code=test-code', headers: s.headers },
    {
      url: `/callback?state=${s.state}&code=test-code`,
      headers: { ...s.headers, host: 'attacker.example' },
    },
    {
      method: 'POST' as const,
      url: '/status',
      headers: { ...s.headers, origin: 'https://attacker.example', 'x-factory-setup': '1' },
    },
    { method: 'POST' as const, url: '/status', headers: { ...s.headers, origin: s.url.origin } },
  ];
  for (const request of requests) assert.equal((await s.app.inject(request)).statusCode, 403);
  assert.equal(f.remote.conversions, 0);
  assert.equal(
    (
      await s.app.inject({
        url: `/callback?state=${s.state}&code=test-code&installation_id=999`,
        headers: s.headers,
      })
    ).statusCode,
    302,
  );
  assert.equal((await s.callback()).statusCode, 409);
  f.remote.selected = new Set(['acme/web', 'acme/api']);
  assert.equal((await s.poll()).json().complete, true);
  assert.equal(
    JSON.parse(await readFile(path.join(f.root, 'secrets/github.json'), 'utf8')).installation_id,
    '456',
  );
});

test('不足した権限・停止中のインストールでは完了せず、訂正後に接続できる', async (t) => {
  const f = await setupFixture();
  t.after(f.close);
  const s = await f.start();
  await s.callback();
  f.remote.selected = new Set(['acme/web', 'acme/api']);
  f.remote.permissions.contents = 'read';
  assert.equal((await s.poll()).statusCode, 409);
  await assert.rejects(access(path.join(f.root, 'secrets/github.json')));
  f.remote.permissions.contents = 'write';
  f.remote.suspended = true;
  assert.equal((await s.poll()).statusCode, 409);
  f.remote.suspended = false;
  assert.equal((await s.poll()).json().complete, true);
});

test('既存の認証設定を上書きせず、同じ接続先の並行セットアップを拒否する', async (t) => {
  const f = await setupFixture();
  t.after(f.close);
  const s = await f.start();
  await assert.rejects(
    startGitHubAppSetup(f.config, { port: 0, fetcher: f.fetcher }),
    /別の Factory 処理/,
  );
  await s.callback();
  f.remote.selected = new Set(['acme/web', 'acme/api']);
  const existing =
    '{"app_id":"another-app","installation_id":"original","private_key_file":"original.pem"}';
  const file = path.join(f.root, 'secrets/github.json');
  await writeFile(file, existing);
  assert.equal((await s.poll()).statusCode, 409);
  assert.equal(await readFile(file, 'utf8'), existing);
});

test('登録 API のエラーで秘密値を表示せず、同じコードの再交換を行わない', async (t) => {
  const f = await setupFixture();
  t.after(f.close);
  const s = await f.start();
  f.remote.failure = 502;
  const result = await s.callback();
  assert.equal(result.statusCode, 502);
  assert.doesNotMatch(result.body, /PRIVATE KEY|do-not-expose-response|test-code/);
  assert.equal((await s.callback()).statusCode, 409);
  assert.equal(f.remote.conversions, 1);
  assert.doesNotMatch(
    (await s.app.inject({ url: s.url.pathname, headers: s.headers })).body,
    /name="manifest"/,
  );
  await assert.rejects(access(path.join(f.root, 'secrets/github.json')));
});

test('トークン優先・複数 owner・no-connect の誤設定を外部変更前に拒否する', async (t) => {
  const f = await setupFixture();
  t.after(f.close);
  process.env.FACTORY_GITHUB_SETUP_TEST_TOKEN = 'existing-token';
  try {
    await assert.rejects(
      startGitHubAppSetup(f.config, { port: 0, fetcher: f.fetcher }),
      /--github-app を省略/,
    );
  } finally {
    delete process.env.FACTORY_GITHUB_SETUP_TEST_TOKEN;
  }
  f.config.value.repositories[1]!.github = 'another/api';
  await assert.rejects(
    startGitHubAppSetup(f.config, { port: 0, fetcher: f.fetcher }),
    /同じ個人アカウント/,
  );
  await assert.rejects(
    setup(f.root, { project: 'example', githubApp: true, connect: false }),
    /同時に指定/,
  );
  assert.equal(f.calls.length, 0);
});

test('破損した途中ファイルの内容をエラーへ漏らさず、ロックを解放する', async (t) => {
  const f = await setupFixture();
  t.after(f.close);
  const s = await f.start();
  await s.close();
  const pending = path.join(f.root, 'secrets/github.json.pending');
  await writeFile(pending, '{"pem": "sensitive-private-material');
  await assert.rejects(
    startGitHubAppSetup(f.config, { port: 0, fetcher: f.fetcher }),
    (error: Error) => {
      assert.match(error.message, /保存情報を読み取れません/);
      assert.doesNotMatch(error.message, /sensitive-private-material/);
      return true;
    },
  );
  await assert.rejects(access(path.join(f.root, 'secrets/github.json.setup.lock')));
});
