import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { Collection, ChannelType } from 'discord.js';
import { fixture, advance, approve } from './helpers.js';
import { DiscordBot } from '../src/discord.js';
import { stopInterruptedProcesses } from '../src/process.js';

test('残存プロセスは PID・起動時刻・VM の boot ID を照合して停止する', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    detached: true,
    stdio: 'ignore',
  });
  t.after(() => {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {}
  });
  const closed = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const stat = await readFile(`/proc/${child.pid}/stat`, 'utf8'),
    start = stat.split(') ').slice(1).join(') ').split(' ')[19],
    boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
    logs = path.join(f.config.dataDir, 'logs');
  await mkdir(logs, { recursive: true });
  await writeFile(
    path.join(logs, 'interrupted.process.json'),
    JSON.stringify({ pid: child.pid, start, boot }),
  );
  await stopInterruptedProcesses(logs);
  await closed;
  assert.equal(child.signalCode, 'SIGKILL');
});
test('再起動で running Run を中断扱いにし、Task を確認待ちにする', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1');
  f.store.run(task.id, 'design', { phase: 'design' });
  f.store.set('paused', true);
  await f.engine.start();
  assert.equal(f.store.task(task.id).state, 'blocked');
  assert.equal(f.store.runs(task.id)[0]!.status, 'interrupted');
  await f.engine.stop();
});
test('検証コマンド変更後の再開で古い検証・承認を使わない', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const task = await f.service.start('web#1');
  await approve(f, await advance(f, task.id, 'awaiting_design_approval'));
  await advance(f, task.id, 'awaiting_implementation_approval');
  await f.service.action(task.id, 'pause', { actor: 'human' });
  const repo = f.config.value.repositories[0]!,
    config = await f.config.repoConfig(repo);
  config.commands.test.argv = [process.execPath, '-e', 'process.exit(1)'];
  await f.config.saveRepo(repo, config);
  const resumed = await f.service.action(task.id, 'resume', { actor: 'human' });
  assert.equal(resumed.state, 'designing');
  assert.equal(resumed.verification, undefined);
  assert.equal(resumed.implementation.approval, undefined);
  assert.equal(resumed.design.number, 2);
});
test('Discord ボタンは先に defer し、対象版・状態を確認して承認する', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  f.config.value.discord.guild_id = 'guild';
  f.config.value.discord.channel_id = 'channel';
  const task = await f.service.start('web#1');
  await approve(f, await advance(f, task.id, 'awaiting_design_approval'));
  const current = await advance(f, task.id, 'awaiting_implementation_approval'),
    bot = new DiscordBot(f.service);
  t.after(() => bot.stop());
  const rows = (bot as any).buttons(current),
    customId = rows[0].components[0].data.custom_id;
  const calls: string[] = [];
  let message = '';
  const interaction: any = {
    guildId: 'guild',
    channelId: 'channel',
    channel: null,
    user: { id: 'human' },
    customId,
    deferred: false,
    replied: false,
    isButton: () => true,
    async deferReply() {
      calls.push('defer');
      this.deferred = true;
    },
    async editReply(body: any) {
      calls.push('reply');
      message = body.content;
    },
  };
  await (bot as any).interact(interaction);
  assert.deepEqual(calls, ['defer', 'reply']);
  assert.equal(f.store.task(task.id).state, 'ready_to_merge');
  assert.equal(f.store.task(task.id).implementation.approval?.actor, 'discord:human');
  await (bot as any).interact(interaction);
  assert.match(message, /状態が変わりました/);
});
test('Discord の進捗は既存のスレッド・メッセージを更新し、再送で増殖しない', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  f.config.value.discord.channel_id = 'channel';
  const task = await f.service.start('web#1');
  let serial = 0,
    sends = 0,
    edits = 0;
  const channels = new Map<string, any>();
  const makeChannel = (id: string, thread = false) => {
    const messages = new Collection<string, any>();
    const channel: any = {
      id,
      type: thread ? ChannelType.PublicThread : ChannelType.GuildText,
      archived: false,
      isThread: () => thread,
      async setArchived(value: boolean) {
        this.archived = value;
      },
      messages: {
        async fetch(arg: any) {
          if (typeof arg === 'string') {
            const value = messages.get(arg);
            if (!value) throw new Error('not found');
            return value;
          }
          return messages;
        },
      },
      async send(payload: any) {
        sends++;
        const message: any = {
          id: String(++serial),
          content: payload.content,
          author: { id: 'bot' },
          thread: null,
          async edit(next: any) {
            edits++;
            this.content = next.content;
          },
          async startThread() {
            this.thread = makeChannel('thread-' + this.id, true);
            return this.thread;
          },
        };
        messages.set(message.id, message);
        return message;
      },
    };
    channels.set(id, channel);
    return channel;
  };
  makeChannel('channel');
  const bot = new DiscordBot(f.service);
  t.after(() => bot.stop());
  Object.defineProperty(bot.client, 'user', { value: { id: 'bot' } });
  bot.client.isReady = (() => true) as any;
  bot.client.channels.fetch = (async (id) => channels.get(id as string)) as any;
  await bot.notify();
  assert.ok(f.store.task(task.id).discordThread);
  assert.equal(sends, 2);
  await bot.notify();
  assert.equal(sends, 2);
  await f.service.action(task.id, 'pause', { actor: 'human' });
  await bot.notify();
  assert.equal(sends, 2);
  assert.equal(edits, 1);
});
