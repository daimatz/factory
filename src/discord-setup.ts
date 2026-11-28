import Fastify, { type FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { Config } from './config.js';
import { DiscordSetupClient } from './discord-setup-client.js';
import { discordSetupPage, discordSetupScript } from './discord-setup-page.js';
import { lock } from './process.js';
import { atomicWrite, readOptional, UserError } from './util.js';

type Options = {
  port?: number;
  clientFactory?: (token: string) => DiscordSetupClient;
};
const snowflake = z.string().regex(/^\d{1,20}$/);

export async function startDiscordSetup(config: Config, options: Options = {}) {
  const port = options.port ?? 8787;
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new UserError('Discord セットアップのポートが不正です');
  const tokenKey = config.value.discord.bot_token_env;
  if (!/^[A-Z_][A-Z0-9_]*$/.test(tokenKey))
    throw new UserError('discord.bot_token_env には環境変数名を指定してください');
  await mkdir(config.dataDir, { recursive: true });
  const unlock = await lock(path.join(config.dataDir, 'discord-setup.lock'));
  const app = Fastify({ logger: false, bodyLimit: 4096 });
  const entry = `/start/${randomBytes(32).toString('hex')}`;
  const cookie = `factory_discord_setup=${randomBytes(32).toString('hex')}`;
  const originalDiscord = JSON.stringify(config.value.discord);
  let origin = '',
    busy = false,
    completed = false,
    closed = false;
  let connection:
    | {
        client: DiscordSetupClient;
        token: string;
        identity: Awaited<ReturnType<DiscordSetupClient['identity']>>;
      }
    | undefined;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await app.close();
    } finally {
      connection = undefined;
      await unlock();
    }
  };
  const connected = () => {
    if (!connection) throw new UserError('先に Bot トークンを確認してください', 409);
    return connection;
  };
  const serial =
    (fn: (request: FastifyRequest) => Promise<unknown>) => async (request: FastifyRequest) => {
      if (completed || busy) throw new UserError('処理中、または設定済みです', 409);
      busy = true;
      try {
        return await fn(request);
      } finally {
        busy = false;
      }
    };
  try {
    app.addHook('onRequest', async (req, reply) => {
      reply
        .header('Cache-Control', 'no-store')
        .header('Referrer-Policy', 'no-referrer')
        .header('X-Content-Type-Options', 'nosniff')
        .header(
          'Content-Security-Policy',
          "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        );
      if (req.headers.host !== new URL(origin).host)
        throw new UserError('セットアップ URL が一致しません', 403);
      if (req.method === 'GET' && req.url === entry) return;
      if (!req.headers.cookie?.split(';').some((part) => part.trim() === cookie))
        throw new UserError('ターミナルに表示されたセットアップ URL から開いてください', 403);
      if (
        req.method === 'POST' &&
        (req.headers.origin !== origin || req.headers['x-factory-setup'] !== '1')
      )
        throw new UserError('セットアップ画面から操作してください', 403);
    });
    app.setErrorHandler((error, _req, reply) => {
      // Discord REST errors can include request bodies. Never serialize raw errors or tokens.
      const status = (error as { status?: number }).status;
      const message =
        error instanceof UserError
          ? error.message
          : status === 401
            ? 'Bot トークンが無効です。Developer Portal で確認してください'
            : status === 403
              ? 'Bot の権限が不足しています。招待とチャンネルの権限を確認してください'
              : '接続・保存に失敗しました。Discord の設定、通信状態、保存先を確認して再試行してください';
      reply
        .code(
          error instanceof UserError ? error.statusCode : error instanceof z.ZodError ? 400 : 502,
        )
        .send({ error: message });
    });
    app.get(entry, async (_req, reply) =>
      reply.header('Set-Cookie', `${cookie}; HttpOnly; SameSite=Strict; Path=/`).redirect('/'),
    );
    app.get('/', async (_req, reply) => reply.type('text/html').send(discordSetupPage));
    app.get('/setup.js', async (_req, reply) =>
      reply.type('application/javascript').send(discordSetupScript),
    );
    app.post('/state', async () => ({ hasToken: !!process.env[tokenKey] }));
    app.post(
      '/token',
      serial(async (req) => {
        const body = z
          .object({ token: z.string().trim().max(512) })
          .strict()
          .parse(req.body);
        const token = body.token || process.env[tokenKey];
        if (!token || !/^[A-Za-z0-9._-]+$/.test(token))
          throw new UserError('Bot トークンを入力してください（Bot プレフィックスは不要です）');
        const client = (options.clientFactory ?? DiscordSetupClient.create)(token);
        const identity = await client.identity();
        connection = { client, token, identity };
        return { name: identity.name, invite: client.invite(identity.applicationId) };
      }),
    );
    app.post(
      '/guilds',
      serial(async () => ({ guilds: await connected().client.guilds() })),
    );
    app.post(
      '/channels',
      serial(async (req) => {
        const { guildId } = z.object({ guildId: snowflake }).strict().parse(req.body);
        const { client, identity } = connected();
        return { channels: await client.channels(guildId, identity.botId) };
      }),
    );
    app.post(
      '/complete',
      serial(async (req) => {
        const { guildId, channelId } = z
          .object({ guildId: snowflake, channelId: snowflake })
          .strict()
          .parse(req.body);
        const { client, token, identity } = connected();
        // Recheck the actual membership and overwrites at save time; browser IDs are not evidence.
        const channel = (await client.channels(guildId, identity.botId)).find(
          (c) => c.id === channelId,
        );
        if (!channel)
          throw new UserError('選択したサーバーに通常のテキストチャンネルがありません', 409);
        if (channel.missing.length)
          throw new UserError(
            `チャンネルの権限が不足しています: ${channel.missing.join(', ')}`,
            409,
          );
        const latest = await Config.load(config.root, false);
        if (JSON.stringify(latest.value.discord) !== originalDiscord)
          throw new UserError(
            'Discord 設定が別の操作で変更されました。セットアップを再起動してください',
            409,
          );
        await client.register(identity.applicationId, guildId);
        const file = path.join(config.root, 'secrets.env');
        const previous = await readOptional(file);
        // Preserve unrelated secrets and comments; remove duplicate/exported assignments of this key.
        const lines = (previous ?? '').split('\n').filter((line) => {
          const match = /^(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/.exec(line.trim());
          return match?.[1] !== tokenKey;
        });
        const next = lines.join('\n').replace(/\n*$/, '\n') + `${tokenKey}=${token}\n`;
        await atomicWrite(file, next);
        latest.value.discord = {
          ...latest.value.discord,
          enabled: true,
          application_id: identity.applicationId,
          guild_id: guildId,
          channel_id: channelId,
        };
        try {
          await latest.save();
        } catch (error) {
          if ((await readOptional(file)) === next) {
            if (previous === undefined) await unlink(file);
            else await atomicWrite(file, previous);
          }
          throw error;
        }
        process.env[tokenKey] = token;
        config.value = latest.value;
        completed = true;
        connection = undefined;
        return { complete: true };
      }),
    );
    app.addHook('onResponse', async (req, reply) => {
      if (completed && req.url === '/complete' && reply.statusCode === 200) resolveDone();
    });
    origin = await app.listen({ host: '127.0.0.1', port });
    return { app, url: origin + entry, done, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function configureDiscord(config: Config, port = 8787) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new UserError('--discord-port / --port は 1〜65535 の整数で指定してください');
  const session = await startDiscordSetup(config, { port });
  process.stdout.write(
    `Discord の設定を待っています。次の URL をブラウザーで開いてください:\n${session.url}\nVPS の場合は手元の端末で SSH トンネルを開きます:\nssh -N -L ${port}:127.0.0.1:${port} USER@VPS\n`,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop!: () => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    stop = () =>
      reject(new UserError('Discord の設定を中断しました。factory discord-setup で再開できます'));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    timer = setTimeout(
      () =>
        reject(
          new UserError(
            'Discord の設定待機が30分を超えました。factory discord-setup で再開してください',
          ),
        ),
      30 * 60 * 1000,
    );
  });
  try {
    await Promise.race([session.done, interrupted]);
    process.stdout.write('Discord の接続設定を保存し、/factory コマンドを登録しました。\n');
  } finally {
    clearTimeout(timer);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await session.close();
  }
}
