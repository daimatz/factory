import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { Config } from '../src/config.js';
import { DiscordBot, commands } from '../src/discord.js';
import { lock } from '../src/process.js';
import { fixture, advance, approve } from './helpers.js';
import { fakeCLIs } from './ai-cli-helper.js';

const model = 'opencode-go/minimax-m3.1-flash';
const oldModel = 'opencode-go/old-model';
const input = (requestId: string, profile?: string) => ({
  requestId,
  profile,
  actor: 'discord:human',
});
async function prepare(t: TestContext) {
  const f = await fixture();
  const cli = await fakeCLIs();
  t.after(f.close);
  t.after(cli.close);
  f.config.value.discord.guild_id = 'guild';
  f.config.value.discord.channel_id = 'channel';
  for (const name of ['author', 'reviewer'])
    Object.assign(f.config.value.ai.profiles[name]!, {
      adapter: 'opencode',
      model: oldModel,
      credential_env: 'TEST_AI_API_KEY',
    });
  await f.config.save();
  return f;
}
function interaction(values: Record<string, string> = {}, overrides: Record<string, unknown> = {}) {
  const replies: any[] = [];
  const calls: string[] = [];
  const value: any = {
    id: 'interaction-1',
    guildId: 'guild',
    channelId: 'channel',
    channel: null,
    user: { id: 'human' },
    deferred: false,
    replied: false,
    isButton: () => false,
    options: { getSubcommand: () => 'model', getString: (key: string) => values[key] ?? null },
    async deferReply() {
      calls.push('defer');
      this.deferred = true;
    },
    async editReply(body: unknown) {
      calls.push('reply');
      replies.push(body);
    },
    ...overrides,
  };
  return { value, calls, replies };
}

test('Discord でモデルを確認・変更し、両プロファイルを永続化して既存 Task を停止する', async (t) => {
  const f = await prepare(t);
  const bot = new DiscordBot(f.service);
  t.after(() => bot.stop());
  const definition: any = commands()[0]!.options!.find((option) => option.name === 'model');
  assert.deepEqual(
    definition.options.map((o: any) => o.name),
    ['model', 'profile'],
  );
  const task = await f.service.start('web#1');
  const original = structuredClone(f.config.value.ai);
  const view = interaction();
  await (bot as any).interact(view.value);
  assert.deepEqual(view.calls, ['defer', 'reply']);
  assert.match(view.replies[0].content, /author · opencode · opencode-go\/old-model/);
  assert.doesNotMatch(view.replies[0].content, /TEST_AI_API_KEY|test-ai-secret/);
  assert.equal(f.store.task(task.id).generation, task.generation);

  const change = interaction({ model });
  await (bot as any).interact(change.value);
  assert.match(change.replies[0].content, /再起動なし/);
  assert.match(change.replies[0].content, /既存 Task 1 件/);
  assert.deepEqual(change.replies[0].allowedMentions, { parse: [] });
  const saved = await Config.load(f.root, false);
  for (const name of ['author', 'reviewer']) {
    assert.deepEqual(saved.value.ai.profiles[name], { ...original.profiles[name], model });
    assert.deepEqual(f.config.value.ai.profiles[name], saved.value.ai.profiles[name]);
  }
  assert.equal(f.store.task(task.id).state, 'paused');
  assert.equal(f.store.task(task.id).generation, task.generation + 1);
  assert.equal(f.store.get('paused', false), false);
  assert.equal(f.github.createdIssues, 0);
  assert.equal(f.github.commentValues.length, 0); // Configuration is not an Issue requirement.
  const event = f.store.events().find((e) => e.kind === 'model_changed' && !e.task_id)!;
  assert.equal(JSON.parse(event.message).actor, 'discord:human');

  f.github.issueValue = { ...f.github.issueValue, id: 200, number: 2 };
  const next = await f.service.start('web#2');
  assert.equal(next.runtimeHash, saved.runtimeHash(saved.repository('web')));
  assert.equal(next.state, 'queued');
  const same = await f.service.changeModel(model, input('same-model'));
  assert.equal(same.changed, false);
  assert.equal(f.store.task(next.id).state, 'queued');
});

test('Task スレッドでもプロジェクト全体に反映し、指定したプロファイルだけを変更する', async (t) => {
  const f = await prepare(t);
  f.config.value.ai.profiles.custom = { ...f.config.value.ai.profiles.author!, model: 'other' };
  await f.config.save();
  const bot = new DiscordBot(f.service);
  t.after(() => bot.stop());
  const task = await f.service.start('web#1');
  f.store.change(task.id, (current) => {
    current.state = 'completed';
  });
  const completed = f.store.task(task.id);
  const author = structuredClone(f.config.value.ai.profiles.author);
  const change = interaction(
    { model, profile: 'reviewer' },
    {
      channelId: 'thread',
      channel: { isThread: () => true, parentId: 'channel' },
    },
  );
  await (bot as any).interact(change.value);
  assert.match(change.replies[0].content, /プロジェクト全体/);
  assert.deepEqual(f.config.value.ai.profiles.author, author);
  assert.equal(f.config.value.ai.profiles.reviewer?.model, model);
  assert.deepEqual(f.store.task(task.id), completed);
  await f.service.changeModel(model, input('custom', 'custom'));
  assert.equal(f.service.models('custom')[0]?.model, model);
});

test('設定済みチャンネル外・不正なモデル・未定義プロファイル・command は変更を拒否する', async (t) => {
  const f = await prepare(t);
  const bot = new DiscordBot(f.service);
  t.after(() => bot.stop());
  const task = await f.service.start('web#1');
  const original = await readFile(path.join(f.root, 'config/factory.yaml'), 'utf8');
  for (const overrides of [{ guildId: 'other' }, { channelId: 'other' }, { guildId: null }]) {
    const bad = interaction({ model }, overrides);
    await (bot as any).interact(bad.value);
    assert.match(bad.replies[0].content, /設定済みのチャンネル/);
  }
  for (const invalid of [
    '',
    'two words',
    '--model',
    'x'.repeat(201),
    'minimax-m3.1-flash',
    'provider/',
  ])
    await assert.rejects(f.service.changeModel(invalid, input('invalid')));
  for (const name of ['missing', '__proto__'])
    await assert.rejects(f.service.changeModel(model, input('bad-profile', name)), /未定義/);
  assert.equal(await readFile(path.join(f.root, 'config/factory.yaml'), 'utf8'), original);
  assert.deepEqual(f.store.task(task.id), task);
  f.config.value.ai.profiles.reviewer!.adapter = 'claude';
  await f.config.save();
  await assert.rejects(f.service.changeModel(model, input('mixed')), /CLI が異なります/);
  await f.service.changeModel('claude-model', input('reviewer-only', 'reviewer'));
  f.config.value.ai.profiles.reviewer!.adapter = 'command';
  f.config.value.ai.profiles.reviewer!.argv = ['external-ai'];
  await f.config.save();
  await assert.rejects(
    f.service.changeModel('next', input('command', 'reviewer')),
    /外部コマンド側/,
  );
});

test('Discord の再配信は後のモデル変更を巻き戻さず、同じ送信 ID の別内容を拒否する', async (t) => {
  const f = await prepare(t);
  const bot = new DiscordBot(f.service);
  t.after(() => bot.stop());
  const first = interaction({ model });
  await (bot as any).interact(first.value);
  const later = 'opencode-go/later-model';
  await f.service.changeModel(later, input('later'));
  const before = f.store.events().filter((e) => e.kind === 'model_changed').length;
  await (bot as any).interact(first.value);
  assert.match(first.replies[1].content, /処理済み/);
  assert.match(first.replies[1].content, /opencode-go\/later-model/);
  assert.equal(f.config.value.ai.profiles.author?.model, later);
  assert.equal(f.store.events().filter((e) => e.kind === 'model_changed').length, before);
  await assert.rejects(f.service.changeModel(later, input('interaction-1')), /別のモデル変更/);
});

test('保存失敗・別の設定操作・外部の AI 設定変更では実行状態を変えない', async (t) => {
  const f = await prepare(t);
  const task = await f.service.start('web#1');
  const original = await readFile(path.join(f.root, 'config/factory.yaml'), 'utf8');
  const save = Config.prototype.save;
  const mock = t.mock.method(Config.prototype, 'save', async function (this: Config) {
    if (this.value.ai.profiles.author?.model === model) throw new Error('disk unavailable');
    return save.call(this);
  });
  await assert.rejects(f.service.changeModel(model, input('write-failure')), /disk unavailable/);
  mock.mock.restore();
  assert.equal(f.config.value.ai.profiles.author?.model, oldModel);
  assert.equal(await readFile(path.join(f.root, 'config/factory.yaml'), 'utf8'), original);
  assert.deepEqual(f.store.task(task.id), task);
  const unlock = await lock(path.join(f.config.dataDir, 'configure.lock'));
  try {
    await assert.rejects(f.service.changeModel(model, input('locked')), /別の Factory 処理/);
  } finally {
    await unlock();
  }
  const latest = await Config.load(f.root, false);
  latest.value.server.public_url = 'http://example.test:8787';
  await latest.save();
  await f.service.changeModel(model, input('preserve-other-settings'));
  assert.equal(
    (await Config.load(f.root, false)).value.server.public_url,
    latest.value.server.public_url,
  );
  latest.value.ai.profiles.author!.model = 'manually-changed';
  await latest.save();
  const before = f.store.task(task.id);
  await assert.rejects(f.service.changeModel(model, input('stale')), /外部で変更/);
  assert.deepEqual(f.store.task(task.id), before);
  assert.equal(
    (await Config.load(f.root, false)).value.ai.profiles.author?.model,
    'manually-changed',
  );
});

test('モデル変更後の古い承認ボタンを拒否し、再開で新しい設計・レビュー・承認を要求する', async (t) => {
  const f = await prepare(t);
  const bot = new DiscordBot(f.service);
  t.after(() => bot.stop());
  const task = await f.service.start('web#1');
  const waiting = await advance(f, task.id, 'awaiting_design_approval');
  assert.deepEqual((bot as any).buttons(waiting), []);
  f.store.putOperation('discord-action:old-design', 'discord-action', 'pending', {
    id: waiting.id,
    action: 'approve',
    generation: waiting.generation,
    state: waiting.state,
    sha: waiting.design.sha,
    inputHash: waiting.inputHash,
  });
  await approve(f, waiting);
  assert.ok(f.store.task(task.id).design.approval);
  await f.service.changeModel(model, input('changed'));
  const button = interaction(
    {},
    {
      isButton: () => true,
      customId: 'factory:old-design',
    },
  );
  await (bot as any).interact(button.value);
  assert.match(button.replies[0].content, /状態が変わりました/);
  const resumed = await f.service.action(task.id, 'resume', { actor: 'discord:human' });
  assert.equal(resumed.state, 'designing');
  assert.equal(resumed.design.number, waiting.design.number + 1);
  assert.equal(resumed.design.approval, undefined);
  assert.equal(resumed.design.review, undefined);
  assert.equal(resumed.verification, undefined);
  assert.equal(f.github.mergeCalls.length, 0);
});

test('AI 実行中のモデル変更は旧結果を push せず、再開後の実行記録に新モデルを残す', async (t) => {
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const f = await prepare(t);
  const task = await f.service.start('web#1');
  await f.engine.tick();
  assert.equal(f.store.task(task.id).state, 'designing');
  const entered = Promise.withResolvers<void>();
  f.agent.hook = async () => {
    entered.resolve();
    await release.promise;
    return undefined;
  };
  const running = f.engine.tick();
  await Promise.race([
    entered.promise,
    running.then(() => {
      throw new Error('AI が開始されずに処理が終了しました');
    }),
  ]);
  const pending = f.store.runs(task.id)[0]!;
  assert.equal(pending.body.model, oldModel);
  await f.service.changeModel(model, input('in-flight'));
  release.resolve();
  await running;
  assert.equal(f.store.task(task.id).state, 'paused');
  assert.equal(f.github.pullValues.length, 0);
  assert.equal(f.store.runs(task.id)[0]!.body.model, oldModel);
  assert.equal(
    (
      await f.git.command(f.git.remote, [
        'for-each-ref',
        '--format=%(refname)',
        'refs/heads/factory/',
      ])
    ).trim(),
    '',
  );
  f.agent.hook = undefined;
  await f.service.action(task.id, 'resume', { actor: 'discord:human' });
  await f.engine.tick();
  assert.equal(f.store.task(task.id).state, 'design_reviewing');
  const run = f.store.runs(task.id)[0]!;
  assert.equal(run.body.model, model);
  assert.equal(run.body.adapter, 'opencode');
  assert.equal(run.body.profile, 'author');
});

test('再開操作とモデル変更が競合した場合、古い再開操作では停止を解除しない', async (t) => {
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const f = await prepare(t);
  const task = await f.service.start('web#1');
  await f.service.action(task.id, 'pause', { actor: 'human' });
  const entered = Promise.withResolvers<void>();
  const read = f.config.repoConfig.bind(f.config);
  t.mock.method(f.config, 'repoConfig', async (repo) => {
    const config = await read(repo);
    entered.resolve();
    await release.promise;
    return config;
  });
  const resumed = assert.rejects(
    f.service.action(task.id, 'resume', { actor: 'human' }),
    /状態が変わりました/,
  );
  await Promise.race([
    entered.promise,
    resumed.then(() => {
      throw new Error('設定の読み込み前に再開処理が終了しました');
    }),
  ]);
  await f.service.changeModel(model, input('competing'));
  release.resolve();
  await resumed;
  assert.equal(f.store.task(task.id).state, 'paused');
});
