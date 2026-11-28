import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { PermissionFlagsBits as P } from 'discord.js';
import { Config } from '../src/config.js';
import { startDiscordSetup } from '../src/discord-setup.js';
import { DiscordSetupClient, discordSetupPermissions } from '../src/discord-setup-client.js';
import { atomicWrite, readOptional } from '../src/util.js';
import { setup } from '../src/setup.js';
import { discordSetupFixture, testBotToken } from './discord-setup-helper.js';

test('Bot の照合・招待・選択・権限確認から設定保存とコマンド登録まで進む', async (t) => {
  const f = await discordSetupFixture();
  t.after(f.close);
  const s = await f.start();
  const result = await s.post('/token', { token: testBotToken });
  assert.equal(result.statusCode, 200);
  assert.ok(!result.body.includes(testBotToken));
  const invite = new URL(result.json().invite);
  assert.equal(invite.origin, 'https://discord.com');
  assert.equal(invite.searchParams.get('client_id'), '100');
  assert.equal(invite.searchParams.get('scope'), 'bot applications.commands');
  assert.equal(invite.searchParams.get('permissions'), String(discordSetupPermissions));
  assert.equal(BigInt(invite.searchParams.get('permissions')!) & P.Administrator, 0n);
  assert.equal(invite.searchParams.has('redirect_uri'), false);
  assert.deepEqual((await s.post('/guilds')).json(), { guilds: [] });
  f.remote.added = true;
  assert.deepEqual((await s.post('/guilds')).json().guilds, f.remote.guilds);
  assert.deepEqual((await s.post('/channels', { guildId: '300' })).json().channels, [
    { id: '400', name: 'factory', missing: [] },
  ]);
  assert.equal((await s.post('/complete', { guildId: '300', channelId: '400' })).statusCode, 200);
  await s.done;
  const saved = await Config.load(f.root, false);
  assert.equal(saved.value.discord.enabled, true);
  assert.equal(saved.value.discord.application_id, '100');
  assert.equal(saved.value.discord.guild_id, '300');
  assert.equal(saved.value.discord.channel_id, '400');
  assert.equal(process.env[f.tokenKey], testBotToken);
  const file = path.join(f.root, 'secrets.env');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.match(await readFile(file, 'utf8'), new RegExp(`${f.tokenKey}=${testBotToken}`));
  assert.ok(
    !(await readFile(path.join(f.root, 'config/factory.yaml'), 'utf8')).includes(testBotToken),
  );
  assert.deepEqual(
    f.calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.route]),
    [['POST', '/applications/100/guilds/300/commands']],
  );
  assert.equal((await s.post('/complete', { guildId: '300', channelId: '400' })).statusCode, 409);
});

test('Host・Cookie・Origin を検証し、未認証操作やトークンを含むエラーを返さない', async (t) => {
  const f = await discordSetupFixture();
  t.after(f.close);
  const s = await f.start();
  for (const headers of [
    { host: s.url.host, origin: s.url.origin, 'x-factory-setup': '1' },
    { ...s.headers, host: 'attacker.example' },
    { ...s.headers, origin: 'https://attacker.example' },
    { ...s.headers, 'x-factory-setup': '' },
  ]) {
    const response = await s.app.inject({
      method: 'POST',
      url: '/token',
      headers,
      payload: { token: testBotToken },
    });
    assert.equal(response.statusCode, 403);
    assert.ok(!response.body.includes(testBotToken));
  }
  assert.equal(f.calls.length, 0);
  const invalid = await s.post('/token', { token: 'unrecognized.secret.token' });
  assert.ok(!invalid.body.includes('unrecognized.secret.token'));
  assert.match(invalid.json().error, /無効/);
  assert.equal((await s.post('/token', { token: 'foo\nGITHUB_TOKEN=bar' })).statusCode, 400);
  assert.equal((await s.post('/guilds')).statusCode, 409);
  assert.equal(await readOptional(path.join(f.root, 'secrets.env')), undefined);
});

test('チャンネルの上書き権限を順に評価し、保存時の権限変更や偽の接続先を拒否する', async (t) => {
  const f = await discordSetupFixture();
  t.after(f.close);
  f.remote.added = true;
  const s = await f.start();
  await s.post('/token', { token: testBotToken });
  const channels = () => s.post('/channels', { guildId: '300' });
  const complete = () => s.post('/complete', { guildId: '300', channelId: '400' });
  assert.deepEqual((await channels()).json().channels[0].missing, []);
  f.remote.overwrites = [{ id: '300', type: 0, deny: String(P.SendMessages), allow: '0' }];
  assert.deepEqual((await channels()).json().channels[0].missing, ['SendMessages']);
  assert.equal((await complete()).statusCode, 409);
  assert.equal(f.calls.filter((c) => c.method !== 'GET').length, 0);
  f.remote.overwrites.push({ id: '301', type: 0, deny: '0', allow: String(P.SendMessages) });
  assert.deepEqual((await channels()).json().channels[0].missing, []);
  f.remote.roles.push('302');
  f.remote.overwrites.push({ id: '302', type: 0, deny: String(P.SendMessages), allow: '0' });
  assert.deepEqual((await channels()).json().channels[0].missing, []);
  f.remote.overwrites.push({ id: '200', type: 1, deny: String(P.SendMessages), allow: '0' });
  assert.deepEqual((await channels()).json().channels[0].missing, ['SendMessages']);
  f.remote.basePermissions = String(P.Administrator);
  assert.deepEqual((await channels()).json().channels[0].missing, []);
  assert.equal((await s.post('/complete', { guildId: '300', channelId: '401' })).statusCode, 409);
  assert.equal((await s.post('/complete', { guildId: '999', channelId: '400' })).statusCode, 502);
  assert.equal(await readOptional(path.join(f.root, 'secrets.env')), undefined);
});

test('既存トークンを再利用し、他の秘密値・設定・コマンドを保存したまま再設定する', async (t) => {
  const f = await discordSetupFixture();
  t.after(f.close);
  const file = path.join(f.root, 'secrets.env');
  await atomicWrite(
    file,
    `# keep\nGITHUB_TOKEN=original\nexport ${f.tokenKey} = "old"\n${f.tokenKey}=duplicate\n`,
  );
  process.env[f.tokenKey] = testBotToken;
  f.remote.commands.push({ id: '502', name: 'factory' });
  f.remote.added = true;
  const s = await f.start();
  assert.equal((await s.post('/state')).json().hasToken, true);
  await s.post('/token', { token: '' });
  const latest = await Config.load(f.root, false);
  latest.value.server.public_url = 'https://factory.example.com';
  await latest.save();
  assert.equal((await s.post('/complete', { guildId: '300', channelId: '400' })).statusCode, 200);
  assert.equal(
    await readFile(file, 'utf8'),
    `# keep\nGITHUB_TOKEN=original\n${f.tokenKey}=${testBotToken}\n`,
  );
  assert.equal(
    (await Config.load(f.root, false)).value.server.public_url,
    'https://factory.example.com',
  );
  assert.deepEqual(
    f.calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.route]),
    [['PATCH', '/applications/100/guilds/300/commands/502']],
  );
  await s.close();
  const next = await f.start();
  assert.equal((await next.post('/token', { token: '' })).statusCode, 200);
});

test('登録失敗や設定の競合では秘密情報を上書きせず、修正後に再試行できる', async (t) => {
  const f = await discordSetupFixture();
  t.after(f.close);
  f.remote.added = true;
  const file = path.join(f.root, 'secrets.env');
  await atomicWrite(file, '# original\n');
  const originalConfig = await readFile(path.join(f.root, 'config/factory.yaml'), 'utf8');
  const s = await f.start();
  await s.post('/token', { token: testBotToken });
  f.remote.registerFails = true;
  const response = await s.post('/complete', { guildId: '300', channelId: '400' });
  assert.equal(response.statusCode, 502);
  assert.ok(!response.body.includes(testBotToken));
  assert.equal(await readFile(file, 'utf8'), '# original\n');
  assert.equal(await readFile(path.join(f.root, 'config/factory.yaml'), 'utf8'), originalConfig);
  f.remote.registerFails = false;
  const latest = await Config.load(f.root, false);
  latest.value.discord.channel_id = '999';
  await latest.save();
  assert.equal((await s.post('/complete', { guildId: '300', channelId: '400' })).statusCode, 409);
  await f.config.save();
  assert.equal((await s.post('/complete', { guildId: '300', channelId: '400' })).statusCode, 200);
});

test('並行起動を拒否し、中断後の再起動とページング、非互換の Bot 設定を扱う', async (t) => {
  const f = await discordSetupFixture();
  t.after(f.close);
  const s = await f.start();
  await assert.rejects(
    startDiscordSetup(f.config, { port: 0, clientFactory: f.clientFactory }),
    /別の Factory 処理/,
  );
  f.remote.codeGrant = true;
  assert.match((await s.post('/token', { token: testBotToken })).json().error, /Code Grant/);
  f.remote.codeGrant = false;
  f.remote.endpoint = 'https://example.com/interactions';
  assert.match((await s.post('/token', { token: testBotToken })).json().error, /Endpoint URL/);
  f.remote.endpoint = '';
  await s.close();
  const next = await f.start();
  assert.equal((await next.post('/token', { token: testBotToken })).statusCode, 200);
  f.remote.added = true;
  f.remote.guilds = Array.from({ length: 201 }, (_, i) => ({
    id: String(1000 + i),
    name: 'guild' + i,
  }));
  assert.equal((await new DiscordSetupClient(f.rest).guilds()).length, 201);
  await assert.rejects(setup(f.root, { discordBot: true, connect: false }), /同時に指定できません/);
  await assert.rejects(setup(f.root, { discordBot: true, discord: false }), /同時に指定できません/);
  await assert.rejects(setup(f.root, { discordBot: true, channel: '123' }), /ID の指定は不要/);
});

test('設定ファイルの保存に失敗した場合は既存トークンを復元し、再試行で更新する', async (t) => {
  const f = await discordSetupFixture();
  t.after(f.close);
  f.remote.added = true;
  const file = path.join(f.root, 'secrets.env');
  const previous = `${f.tokenKey}=old-token\nGITHUB_TOKEN=keep\n`;
  await atomicWrite(file, previous);
  process.env[f.tokenKey] = 'old-token';
  const s = await f.start();
  await s.post('/token', { token: testBotToken });
  assert.equal(await readFile(file, 'utf8'), previous);
  const save = t.mock.method(Config.prototype, 'save', async () => {
    throw new Error('disk failed');
  });
  assert.equal((await s.post('/complete', { guildId: '300', channelId: '400' })).statusCode, 502);
  assert.equal(await readFile(file, 'utf8'), previous);
  assert.equal(process.env[f.tokenKey], 'old-token');
  assert.equal((await Config.load(f.root, false)).value.discord.enabled, false);
  save.mock.restore();
  assert.equal((await s.post('/complete', { guildId: '300', channelId: '400' })).statusCode, 200);
  assert.equal(process.env[f.tokenKey], testBotToken);
  assert.equal(await readFile(file, 'utf8'), `GITHUB_TOKEN=keep\n${f.tokenKey}=${testBotToken}\n`);
});
