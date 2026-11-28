import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Config, projectSchema } from '../src/config.js';
import { startDiscordSetup } from '../src/discord-setup.js';
import { DiscordSetupClient, discordSetupPermissions } from '../src/discord-setup-client.js';
import type { DiscordAPI } from '../src/discord.js';

export const testBotToken = 'discord-test.secret.token';
export async function discordSetupFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'factory-discord-setup-'));
  const tokenKey = 'FACTORY_DISCORD_SETUP_TEST_TOKEN';
  const originalToken = process.env[tokenKey];
  delete process.env[tokenKey];
  const config = new Config(
    root,
    projectSchema.parse({
      version: 1,
      project: { name: 'example' },
      discord: { enabled: false, bot_token_env: tokenKey },
    }),
  );
  await config.initializeDirs();
  await config.save();
  const remote = {
    added: false,
    token: testBotToken,
    codeGrant: false,
    endpoint: '',
    basePermissions: discordSetupPermissions.toString(),
    overwrites: [] as { id: string; type: number; allow: string; deny: string }[],
    roles: ['301'],
    guilds: [{ id: '300', name: '開発チーム' }],
    commands: [{ id: '501', name: 'another-command' }],
    registerFails: false,
  };
  const calls: { method: string; route: string; body?: unknown }[] = [];
  const rest: DiscordAPI = {
    async get(route, options) {
      calls.push({ method: 'GET', route });
      if (route === '/applications/@me')
        return {
          id: '100',
          name: '<Factory & Bot>',
          bot_require_code_grant: remote.codeGrant,
          interactions_endpoint_url: remote.endpoint,
        };
      if (route === '/users/@me') return { id: '200', username: 'factory', bot: true };
      if (route === '/users/@me/guilds') {
        if (!remote.added) return [];
        const after = BigInt(options?.query?.get('after') ?? '0');
        return remote.guilds.filter((g) => BigInt(g.id) > after).slice(0, 200);
      }
      if (!remote.added) throw { status: 403, message: 'not installed' };
      if (route === '/guilds/300')
        return {
          id: '300',
          name: '開発チーム',
          roles: [
            { id: '300', permissions: '0' },
            { id: '301', permissions: remote.basePermissions },
            { id: '302', permissions: '0' },
          ],
        };
      if (route === '/guilds/300/members/200') return { roles: remote.roles };
      if (route === '/guilds/300/channels')
        return [
          { id: '400', name: 'factory', type: 0, permission_overwrites: remote.overwrites },
          { id: '401', name: 'voice', type: 2, permission_overwrites: [] },
          { id: '402', name: 'forum', type: 15, permission_overwrites: [] },
        ];
      if (route === '/applications/100/guilds/300/commands') return remote.commands;
      throw { status: 403, message: 'unknown destination' };
    },
    async post(route, options) {
      calls.push({ method: 'POST', route, body: options?.body });
      if (remote.registerFails) throw new Error('secret response ' + remote.token);
      if (route !== '/applications/100/guilds/300/commands') throw new Error('unexpected mutation');
      remote.commands.push({ id: '502', name: 'factory' });
      return { id: '502' };
    },
    async patch(route, options) {
      calls.push({ method: 'PATCH', route, body: options?.body });
      if (route !== '/applications/100/guilds/300/commands/502')
        throw new Error('unexpected mutation');
      return { id: '502' };
    },
  };
  const clientFactory = (token: string) => {
    if (token !== remote.token) throw { status: 401, message: `invalid token: ${token}` };
    return new DiscordSetupClient(rest);
  };
  const sessions: Awaited<ReturnType<typeof startDiscordSetup>>[] = [];
  const start = async () => {
    const session = await startDiscordSetup(config, { port: 0, clientFactory });
    sessions.push(session);
    const url = new URL(session.url);
    const entry = await session.app.inject({ url: url.pathname, headers: { host: url.host } });
    const headers = {
      host: url.host,
      cookie: String(entry.headers['set-cookie']).split(';')[0]!,
      origin: url.origin,
      'x-factory-setup': '1',
    };
    const post = (endpoint: string, payload: unknown = {}) =>
      session.app.inject({
        method: 'POST',
        url: endpoint,
        headers,
        payload,
      });
    return { ...session, url, headers, post };
  };
  return {
    root,
    config,
    remote,
    calls,
    rest,
    clientFactory,
    start,
    tokenKey,
    async close() {
      for (const session of sessions) await session.close();
      if (originalToken === undefined) delete process.env[tokenKey];
      else process.env[tokenKey] = originalToken;
      await rm(root, { recursive: true, force: true });
    },
  };
}
