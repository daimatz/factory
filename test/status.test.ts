import test from 'node:test';
import assert from 'node:assert/strict';
import { access, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Config } from '../src/config.js';
import { checked } from '../src/process.js';
import { fixture } from './helpers.js';

const cli = (root: string, command: string) =>
  checked([process.execPath, '--import', 'tsx', 'src/cli.ts', '--root', root, command], {
    timeout: 10,
  });

test('status はサーバー、全体停止、個別タスク、依存導入の待ちを区別する', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const task = await f.service.start('web#1');
  f.store.change(task.id, (current) => {
    current.state = 'verifying';
  });
  f.store.insert({
    ...task,
    id: task.id + '-blocked',
    issueId: task.issueId + 1,
    issueNumber: 2,
    issue: { ...task.issue, title: '環境を確認する' },
    state: 'blocked',
    reason: '検証に失敗しました\nログの本文は省略',
  });
  f.store.insert({
    ...task,
    id: task.id + '-queued',
    issueId: task.issueId + 2,
    issueNumber: 3,
    state: 'queued',
  });
  f.store.set('paused', true);
  f.store.set('worker.last', task.id);
  f.store.set('worker.heartbeat', Date.now());
  f.store.set('setup.recovery:web', { state: 'awaiting_approval' });
  f.store.set('sync.error:acme/web', '接続に失敗しました');
  f.store.set('issues.updated:acme/web', '2026-11-29T01:23:45.000Z');

  const lock = path.join(f.config.dataDir, 'server.lock');
  await writeFile(lock, '2147483647');
  const offline = await cli(f.root, 'status');
  assert.match(offline, /サーバー: 停止中/);
  assert.match(offline, /ワーカー: 停止中/);
  assert.match(offline, /開発処理: 一時停止中/);
  assert.match(offline, /タスク: キュー 1 \/ 工程途中 1/);
  assert.match(offline, /\[ブロック\] acme\/web#2 環境を確認する — 検証に失敗しました/);
  assert.doesNotMatch(offline, /ログの本文は省略/);
  assert.match(offline, /セットアップ \(web\): 確認待ち/);
  assert.match(offline, /GitHub 同期エラー \(web\): 接続に失敗しました/);
  assert.match(offline, /GitHub 最終同期: 2026-11-29T01:23:45\.000Z/);

  await writeFile(lock, String(process.pid));
  f.store.set('worker.heartbeat', Date.now());
  await cli(f.root, 'resume');
  const online = await cli(f.root, 'status');
  assert.match(online, /サーバー: 起動中 \(PID \d+\)/);
  assert.match(online, /開発処理: 有効/);
  assert.match(online, /ワーカー: acme\/web#1（検証）/);
  assert.match(online, /\[ブロック\] acme\/web#2/);
  assert.match(online, /セットアップ \(web\): 確認待ち/);
});

test('status は DB が未作成でも状態を表示し DB を作らない', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const config = new Config(path.join(f.dir, 'config-only'), f.config.value);
  await config.save();
  const result = await cli(config.root, 'status');
  assert.match(result, /サーバー: 停止中/);
  assert.match(result, /開発処理: 起動待ち/);
  await assert.rejects(access(path.join(config.dataDir, 'factory.sqlite')), { code: 'ENOENT' });
});
