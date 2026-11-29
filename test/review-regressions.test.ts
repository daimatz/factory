import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, writeFile, rename, access, mkdir, chmod } from 'node:fs/promises';
import { parse, stringify } from 'yaml';
import { ChannelType, Collection } from 'discord.js';
import { fixture, advance, approve } from './helpers.js';
import { createWeb } from '../src/web.js';
import { GitHub, GitHubError } from '../src/github.js';
import { DiscordBot } from '../src/discord.js';
import { Config, projectSchema } from '../src/config.js';
import { configYaml } from '../src/config-cache.js';
import { Engine } from '../src/engine.js';
import { serverOptions } from '../src/server-options.js';
import {
  applyEnvironment,
  environmentStatus,
  osIdentity,
  availablePackageVersions,
  captureEnvironment,
} from '../src/environment.js';
import { lock, run } from '../src/process.js';
import { UserError } from '../src/util.js';

test('Web 設定は未設定・短いトークン・未認証を拒否し、再開後にも攻撃コマンドを実行しない', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  f.config.value.server.config_write_token_env = 'FACTORY_REGRESSION_TOKEN';
  t.after(() => {
    delete process.env.FACTORY_REGRESSION_TOKEN;
  });
  const app = await createWeb(f.service);
  t.after(() => app.close());
  const task = await f.service.start('web#1');
  await approve(f, await advance(f, task.id, 'awaiting_design_approval'));
  await advance(f, task.id, 'verifying');
  await f.service.action(task.id, 'pause', { actor: 'test' });
  const old = (await app.inject('/api/repositories/web/config')).json();
  assert.equal(old.writable, false);
  const value = parse(old.yaml),
    marker = path.join(f.root, 'injected-command');
  value.commands.test.argv = [
    process.execPath,
    '-e',
    `require('fs').writeFileSync(${JSON.stringify(marker)},'executed')`,
  ];
  const request = (token?: string) =>
    app.inject({
      method: 'PUT',
      url: '/api/repositories/web/config',
      headers: { 'x-factory-request': '1', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      payload: { yaml: stringify(value), revision: old.revision },
    });
  assert.equal((await request()).statusCode, 403);
  process.env.FACTORY_REGRESSION_TOKEN = 'short';
  assert.equal((await request('short')).statusCode, 403);
  process.env.FACTORY_REGRESSION_TOKEN = 'a-secure-random-test-token-'.repeat(3);
  assert.equal((await request()).statusCode, 401);
  assert.equal((await request('incorrect')).statusCode, 401);
  assert.equal((await app.inject('/api/repositories/web/config')).json().revision, old.revision);
  await f.service.action(task.id, 'resume', { actor: 'test' });
  await advance(f, task.id, 'awaiting_implementation_approval');
  await assert.rejects(access(marker));
  assert.equal(f.store.task(task.id).verification?.passed, true);
  assert.equal((await request(process.env.FACTORY_REGRESSION_TOKEN)).statusCode, 200);
  assert.equal((await request(process.env.FACTORY_REGRESSION_TOKEN)).statusCode, 409);
});

test('Discord の先頭 Task の編集失敗が後続 Task の通知を止めない', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const good = await f.service.start('web#1');
  f.store.change(good.id, (task) => {
    task.discordThread = 'good';
    task.discordMessage = 'message';
  });
  const bad = structuredClone(good);
  bad.id = 'F-bad';
  bad.issueId = 101;
  bad.discordThread = 'bad';
  bad.discordMessage = 'message';
  f.store.insert(bad);
  f.config.value.discord.channel_id = 'parent';
  let edits = 0;
  const bot = new DiscordBot(f.service);
  t.after(() => bot.stop());
  Object.defineProperty(bot.client, 'user', { value: { id: 'bot' } });
  bot.client.isReady = (() => true) as any;
  bot.client.channels.fetch = (async (id: string) =>
    id === 'parent'
      ? { type: ChannelType.GuildText }
      : {
          id,
          isThread: () => true,
          archived: false,
          messages: {
            fetch: async (arg: unknown) =>
              typeof arg === 'string'
                ? {
                    id: 'message',
                    edit: async () => {
                      if (id === 'bad') throw new Error('missing permission');
                      edits++;
                    },
                  }
                : new Collection(),
          },
        }) as any;
  await bot.notify();
  assert.equal(edits, 1);
  assert.ok(f.store.task(good.id).discordVersion);
  assert.equal(f.store.task(bad.id).discordVersion, undefined);
  assert.ok(f.store.events(bad.id).some((e) => e.kind === 'discord_error'));
  await bot.notify();
  assert.equal(edits, 1);
});

test('GitHub 403 は制限ヘッダー付きだけ再試行し、待機中は HTTP を再送しない', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  let calls = 0;
  const github = new GitHub(f.config, (async () => {
    calls++;
    return new Response('{"message":"secondary rate limit"}', {
      status: 403,
      headers: { 'retry-after': '120' },
    });
  }) as typeof fetch);
  const before = Date.now();
  let captured: GitHubError | undefined;
  await assert.rejects(github.request('GET', '/test', undefined, 'test-token'), (e: unknown) => {
    assert.ok(e instanceof GitHubError);
    captured = e;
    assert.equal(e.retryable, true);
    assert.ok(e.retryAt! >= before + 120000);
    return true;
  });
  await assert.rejects(github.request('GET', '/test', undefined, 'test-token'), GitHubError);
  assert.equal(calls, 1);
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  const primary = new GitHubError(
    403,
    'primary',
    new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }),
  );
  assert.equal(primary.retryAt, Number(reset) * 1000);
  assert.equal(new GitHubError(403, 'permission denied').retryable, false);
  const task = await f.service.start('web#1');
  f.github.issue = async () => {
    throw captured!;
  };
  await f.engine.tick();
  assert.equal(f.store.task(task.id).state, 'queued');
  assert.equal(f.store.task(task.id).retry?.attempts, 1);
  assert.ok(f.store.task(task.id).retry!.due >= captured!.retryAt!);
  f.store.change(task.id, (task) => {
    task.retry!.due = 0;
  });
  f.github.issue = async () => {
    throw new GitHubError(403, 'permission denied');
  };
  await f.engine.tick();
  assert.equal(f.store.task(task.id).state, 'blocked');
});

test('polling と webhook は別の間隔で同期し、webhook 配信で早期同期する', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  let count = 0,
    time = Date.now();
  t.mock.method(Date, 'now', () => time);
  f.service.poll = async () => {
    count++;
  };
  await f.engine.sync();
  await f.engine.sync();
  assert.equal(count, 1);
  f.store.putOperation('delivery', 'webhook', 'pending', {});
  await f.engine.sync();
  assert.equal(count, 1);
  time += 60001;
  await f.engine.sync();
  assert.equal(count, 2);
  f.config.value.github.sync_mode = 'webhook';
  const engine = new Engine(f.service, f.git, f.agent);
  t.after(() => engine.stop());
  await engine.sync();
  assert.equal(count, 3);
  assert.equal(f.store.operation('delivery')?.status, 'done');
  time += 60001;
  await engine.sync();
  assert.equal(count, 3);
  f.store.putOperation('delivery2', 'webhook', 'pending', {});
  await engine.sync();
  assert.equal(count, 4);
  time += 900001;
  await engine.sync();
  assert.equal(count, 5);
  f.config.value.github.sync_mode = 'polling';
  const app = await createWeb(f.service);
  t.after(() => app.close());
  assert.equal(
    (await app.inject({ method: 'POST', url: '/webhooks/github', payload: {} })).statusCode,
    409,
  );
});

test('進捗コメント ID があれば直接更新し、削除時だけマーカーを再検索する', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const github = new GitHub(f.config),
    calls: string[] = [];
  github.request = async (method, endpoint) => {
    calls.push(method + ' ' + endpoint);
    return {} as any;
  };
  assert.equal(await github.progress('acme/web', 1, 'progress', 'F-1', 42), 42);
  assert.deepEqual(calls, ['PATCH /repos/acme/web/issues/comments/42']);
  github.request = async (method, endpoint) => {
    calls.push(method + ' ' + endpoint);
    if (method === 'PATCH') throw new GitHubError(404, 'deleted');
    return (method === 'GET' ? [] : { id: 43 }) as any;
  };
  assert.equal(await github.progress('acme/web', 1, 'progress', 'F-1', 42), 43);
  assert.equal(calls.filter((c) => c.startsWith('GET')).length, 1);
});

test('完了 Task の同期を省略しつつ編集・reopen と入力ハッシュを反映する', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1');
  await f.service.action(task.id, 'cancel', { actor: 'test' });
  await f.service.syncProgress(task.id);
  await f.service.poll();
  let comments = 0,
    issues = 0;
  const readComments = f.github.comments.bind(f.github),
    readIssue = f.github.issue.bind(f.github);
  f.github.comments = async (...args) => {
    comments++;
    return readComments(...args);
  };
  f.github.issue = async () => {
    issues++;
    return readIssue();
  };
  await f.service.poll();
  assert.equal(comments, 0);
  assert.equal(issues, 0);
  const oldHash = f.store.task(task.id).inputHash;
  f.github.issueValue.body = 'edited after completion';
  await f.service.poll();
  assert.notEqual(f.store.task(task.id).inputHash, oldHash);
  f.github.issueValue.state = 'open';
  await f.service.poll();
  assert.equal(f.store.task(task.id).state, 'paused');
  assert.equal(f.store.task(task.id).previousState, 'designing');
});

test('無変更保存は SQLite を書き込まず、TTL は未配信・監査記録を保持する', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1');
  const changes = () => Number(f.store.db.prepare('SELECT total_changes() AS n').get()!.n);
  const before = changes();
  f.store.change(task.id, () => {});
  assert.equal(changes(), before);
  f.store.putOperation('done', 'webhook', 'done', {});
  f.store.putOperation('pending', 'reply', 'pending', {});
  f.store.putOperation('audit', 'merge', 'done', {});
  f.store.putOperation('button', 'discord-action', 'pending', { id: task.id });
  f.store.db.exec("UPDATE operations SET updated_at='2000-01-01T00:00:00.000Z'");
  f.store.pruneOperations();
  assert.equal(f.store.operation('done'), undefined);
  for (const key of ['pending', 'audit', 'button']) assert.ok(f.store.operation(key));
  f.store.change(task.id, (t) => {
    t.state = 'completed';
  });
  f.store.pruneOperations();
  assert.equal(f.store.operation('button'), undefined);
});

test('AI 差分の上限超過は切り捨てず AI 呼び出し・費用計上前に停止する', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const repo = f.config.value.repositories[0]!,
    rc = await f.config.repoConfig(repo);
  rc.review.max_diff_bytes = 64;
  await f.config.saveRepo(repo, rc);
  const task = await f.service.start('web#1');
  await advance(f, task.id, 'design_reviewing');
  const cost = f.store.task(task.id).costUsd,
    calls = f.agent.calls.length;
  await f.engine.tick();
  assert.equal(f.store.task(task.id).state, 'blocked');
  assert.match(f.store.task(task.id).reason, /サイズ上限|バイト上限/);
  assert.equal(f.agent.calls.length, calls);
  assert.equal(f.store.task(task.id).costUsd, cost);
  const dir = path.join(f.config.workspacesDir, task.design.workspace),
    base = f.store.task(task.id).design.baseSha;
  await assert.rejects(
    f.git.reviewDiff(dir, base, { ...rc.review, max_diff_bytes: 100000, max_diff_lines: 1 }),
    /行数上限/,
  );
  await writeFile(path.join(dir, 'extra.txt'), 'extra\n');
  await f.git.commit(dir, 'extra');
  await assert.rejects(
    f.git.reviewDiff(dir, base, { ...rc.review, max_diff_bytes: 100000, max_diff_files: 1 }),
    /ファイル数上限/,
  );
  const result = await run([process.execPath, '-e', "process.stdout.write('あ'.repeat(100))"], {
    maxOutputBytes: 200,
  });
  assert.equal(result.code, 124);
});

test('設定キャッシュは変更を検出し、一時的な読み取り失敗では副作用を起こさず再試行する', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const file = path.join(f.root, 'config/factory.yaml'),
    original = await readFile(file, 'utf8');
  const value = await configYaml(file);
  value.project.name = 'mutated';
  assert.equal((await Config.load(f.root, false)).value.project.name, 'example');
  await writeFile(file, original.replace('example', 'updated'));
  assert.equal((await Config.load(f.root, false)).value.project.name, 'updated');
  await writeFile(file, original);
  const task = await f.service.start('web#1');
  await rename(file, file + '.hidden');
  await f.engine.tick();
  assert.equal(f.store.task(task.id).state, 'queued');
  assert.equal(f.store.task(task.id).retry?.attempts, 1);
  assert.equal(f.agent.calls.length, 0);
  await rename(file + '.hidden', file);
  f.store.change(task.id, (t) => {
    t.retry!.due = 0;
  });
  await f.engine.tick();
  assert.equal(f.store.task(task.id).state, 'designing');
});

for (const phase of ['design', 'implementation'] as const)
  test(`${phase}: prepare 中の base 更新は検証・レビューをやり直す`, async (t) => {
    const f = await fixture();
    t.after(() => f.close());
    const task = await f.service.start('web#1');
    if (phase === 'implementation')
      await approve(f, await advance(f, task.id, 'awaiting_design_approval'));
    const state = phase === 'design' ? 'design_reviewing' : 'verifying';
    await advance(f, task.id, state);
    const old = f.store.task(task.id)[phase].sha,
      calls = f.agent.calls.length;
    const sync = f.git.syncBase.bind(f.git);
    let raced = false;
    f.git.syncBase = async (...args) => {
      if (!raced) {
        raced = true;
        const initial = path.join(f.dir, 'initial');
        await f.git.command(initial, ['pull', '--ff-only', 'origin', 'main']);
        await writeFile(path.join(initial, 'base-change.txt'), 'updated\n');
        await f.git.commit(initial, 'advance main');
        await f.git.command(initial, ['push', 'origin', 'main']);
      }
      return sync(...args);
    };
    await f.engine.tick();
    const current = f.store.task(task.id);
    assert.equal(current.state, state);
    assert.notEqual(current[phase].sha, old);
    assert.equal(current[phase].review, undefined);
    assert.equal(current.verification, undefined);
    assert.equal(f.agent.calls.length, calls);
    assert.equal(
      (await f.github.pull(current.repo, current[phase].pr!)).head.sha,
      current[phase].sha,
    );
  });

test('設定の repo 名・dotenv・公開 URL とプロセスロックを検証する', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  for (const github of ['../..', 'owner/.', './repo'])
    assert.equal(
      projectSchema.safeParse({
        ...f.config.value,
        repositories: [{ alias: 'bad', github, config: 'x' }],
      }).success,
      false,
    );
  await writeFile(
    path.join(f.root, 'secrets.env'),
    'export FACTORY_TEST_DOTENV = "value with spaces"\n',
  );
  t.after(() => {
    delete process.env.FACTORY_TEST_DOTENV;
  });
  await Config.loadSecrets(f.root);
  assert.equal(process.env.FACTORY_TEST_DOTENV, 'value with spaces');
  f.config.value.server.listen = '127.0.0.1:9000';
  serverOptions(f.config);
  assert.equal(f.config.value.server.public_url, 'http://127.0.0.1:9000');
  f.config.value.server.listen = '0.0.0.0:9000';
  f.config.value.server.public_url = 'https://factory.example/';
  serverOptions(f.config);
  assert.equal(f.config.value.server.public_url, 'https://factory.example');
  f.config.value.server.listen = '127.0.0.1:9001';
  serverOptions(f.config);
  assert.equal(f.config.value.server.public_url, 'https://factory.example');
  const file = path.join(f.dir, 'lock');
  await writeFile(file, '123456789');
  const unlock = await lock(file);
  await assert.rejects(lock(file), UserError);
  await unlock();
  await writeFile(file, '123456789');
  t.mock.method(process, 'kill', () => {
    throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
  });
  await assert.rejects(
    lock(file),
    (e: unknown) => e instanceof UserError && /実行中/.test(e.message),
  );
});

test('OS は ID と VERSION_ID のみ比較し、山括弧を含む版も有効とする', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  assert.deepEqual(
    osIdentity('ID="ubuntu"\nVERSION_ID="24.04"\nPRETTY_NAME=old'),
    osIdentity('ID=ubuntu\nVERSION_ID=24.04\nPRETTY_NAME=new'),
  );
  const file = path.join(f.root, 'config/environment.yaml'),
    env = parse(await readFile(file, 'utf8'));
  env.inventory.tools.push({
    name: 'angle-version',
    argv: [process.execPath, '-e', "console.log('<1.0.0>')"],
    version: '<1.0.0>',
  });
  await writeFile(file, stringify(env));
  assert.equal((await applyEnvironment(f.config, f.store)).valid, true);
  assert.equal((await environmentStatus(f.config, f.store)).valid, true);
  assert.deepEqual(
    [...availablePackageVersions('pkg | 1.2 | https://example.test distro/main amd64 Packages\n')],
    ['pkg=1.2'],
  );
});

test('差分同期のコメント取得に失敗してもキャッシュから再試行できる', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1');
  await f.service.action(task.id, 'cancel', { actor: 'test' });
  await f.service.syncProgress(task.id);
  await f.service.poll();
  f.github.issueValue.body = 'changed';
  const comments = f.github.comments.bind(f.github);
  f.github.comments = async () => {
    throw new Error('temporary network failure');
  };
  await f.service.poll();
  assert.match(f.store.task(task.id).syncError!, /temporary/);
  f.github.comments = comments;
  f.github.issues = async () => [];
  await f.service.poll();
  assert.equal(f.store.task(task.id).issue.body, 'changed');
  assert.equal(f.store.task(task.id).syncError, undefined);
});

test('env capture は取得元不明のパッケージを記録し、復元手順を成功扱いにしない', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const bin = path.join(f.dir, 'fake-bin');
  await mkdir(bin);
  const scripts = {
    'dpkg-query':
      "#!/bin/sh\nprintf 'available\\t1.0\\tinstalled\\nprivate\\t2.0\\tinstalled\\n'\n",
    'apt-cache':
      "#!/bin/sh\nprintf 'available | 1.0 | https://example.test distro/main amd64 Packages\\n'\n",
  };
  for (const [name, body] of Object.entries(scripts)) {
    await writeFile(path.join(bin, name), body);
    await chmod(path.join(bin, name), 0o700);
  }
  const previous = process.env.PATH;
  process.env.PATH = bin + path.delimiter + previous;
  try {
    await captureEnvironment(f.config, f.store);
  } finally {
    process.env.PATH = previous;
  }
  const env = parse(await readFile(path.join(f.root, 'config/environment.yaml'), 'utf8'));
  assert.deepEqual(env.inventory.unavailable_packages, [{ name: 'private', version: '2.0' }]);
  const file = path.join(f.root, 'config/bootstrap/05-packages.sh'),
    script = await readFile(file, 'utf8');
  assert.match(script, /apt-get install[^\n]*'available=1.0'/);
  assert.doesNotMatch(script, /apt-get install[^\n]*private/);
  const output = await run(['sh', file]);
  assert.equal(output.code, 1);
  assert.match(output.stderr, /private=2.0/);
});
