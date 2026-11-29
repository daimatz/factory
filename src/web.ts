import Fastify from 'fastify';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';
import { parse } from 'yaml';
import { repoConfigYaml } from './config.js';
import { Service } from './service.js';
import { environmentStatus } from './environment.js';
import { hash, inside, redact, UserError } from './util.js';

export async function createWeb(service: Service) {
  const app = Fastify({ logger: false, bodyLimit: 256 * 1024 });
  const { config, store } = service;
  const writeToken = () => process.env[config.value.server.config_write_token_env];
  const canConfigure = () => Buffer.byteLength(writeToken() ?? '') >= 32;
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
    try {
      const value = JSON.parse(body.toString());
      (_req as any).rawBody = body;
      done(null, value);
    } catch (e) {
      done(e as Error, undefined);
    }
  });
  app.addHook('onRequest', async (req, reply) => {
    reply
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'same-origin')
      .header(
        'Content-Security-Policy',
        "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
      );
    if (req.url.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      if (req.headers['x-factory-request'] !== '1')
        throw new UserError('操作ヘッダーがありません', 403);
      if (req.headers.origin) {
        const origin = new URL(req.headers.origin);
        if (
          origin.host !== req.headers.host &&
          origin.origin !== new URL(config.value.server.public_url).origin
        )
          throw new UserError('Origin が一致しません', 403);
      }
      if (!req.headers['content-type']?.startsWith('application/json'))
        throw new UserError('JSON を送信してください', 415);
    }
  });
  app.setErrorHandler((error, req, reply) => {
    const err = error as Error & { statusCode?: number };
    reply
      .code(err instanceof z.ZodError ? 400 : (err.statusCode ?? 500))
      .send({ error: redact(err.message) });
  });
  const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
  for (const [url, file, type] of [
    ['/', 'index.html', 'text/html; charset=utf-8'],
    ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
    ['/style.css', 'style.css', 'text/css; charset=utf-8'],
  ])
    app.get(url!, async (_req, reply) =>
      reply.type(type!).send(await readFile(path.join(publicDir, file!))),
    );
  app.get('/health', async () => ({ ok: true, project: config.value.project.name }));
  app.get('/api/state', async () => ({
    project: config.value.project.name,
    paused: store.get('paused', false),
    discord: store.get('discord.status', '未接続'),
    lastSync: store.get('sync.last_success', null),
    repositories: config.value.repositories.map((r) => ({
      ...r,
      error: store.get('sync.error:' + r.github, null),
      updated: store.get('issues.updated:' + r.github, null),
    })),
    issues: config.value.repositories.flatMap((r) =>
      store
        .get<any[]>('issues:' + r.github, [])
        .map((issue) => ({ ...issue, repo: r.github, alias: r.alias })),
    ),
    tasks: store.tasks(),
    intakes: store.operations('intake').filter((o) => o.status !== 'done'),
    events: store.events(),
    backup: store.get('backup.last', null),
  }));
  app.get<{ Params: { id: string } }>('/api/tasks/:id', async (req) => {
    const task = store.task(req.params.id);
    return {
      task,
      runs: store.runs(task.id),
      events: store.events(task.id),
      history: store.history(task.id),
    };
  });
  app.post('/api/issues', async (req) => {
    const body = z
      .object({
        repo: z.string(),
        title: z.string().min(1).max(240),
        body: z.string().max(50000).default(''),
        actor: z.string().min(1),
        requestId: z.string().min(1).max(200),
      })
      .parse(req.body);
    return service.create(body.repo, body.title, body.body, `web:${body.actor}`, body.requestId);
  });
  app.post('/api/start', async (req) => {
    const body = z.object({ issue: z.string() }).parse(req.body);
    return { task: await service.start(body.issue) };
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/action', async (req) => {
    const body = z
      .object({
        action: z.enum([
          'approve',
          'pause',
          'resume',
          'cancel',
          'reject',
          'changes',
          'accept-findings',
        ]),
        actor: z.string().min(1),
        sha: z.string().optional(),
        inputHash: z.string().optional(),
        message: z.string().optional(),
      })
      .parse(req.body);
    return { task: await service.action(req.params.id, body.action, { ...body, source: 'web' }) };
  });
  app.post<{ Params: { id: string } }>('/api/tasks/:id/reply', async (req) => {
    const body = z
      .object({
        message: z.string().min(1),
        actor: z.string().min(1),
        requestId: z.string().min(1),
      })
      .parse(req.body);
    await service.reply(req.params.id, body.message, body.actor, body.requestId);
    return { ok: true, pending: service.pendingReplies(req.params.id) };
  });
  app.post('/api/control', async (req) => {
    const body = z.object({ paused: z.boolean() }).parse(req.body);
    store.set('paused', body.paused);
    if (body.paused) for (const t of store.tasks()) service.onCancel(t.id);
    store.event(
      null,
      'control',
      body.paused ? 'プロジェクトを停止しました' : 'プロジェクトを再開しました',
    );
    return { ok: true };
  });
  app.post('/api/sync', async () => {
    await service.poll();
    return { ok: true };
  });
  app.get('/api/environment', async () => ({
    status: await environmentStatus(config, store),
    lastApplied: store.get('environment.applied_at', null),
  }));
  app.get<{ Params: { alias: string } }>('/api/repositories/:alias/config', async (req) => {
    const repo = config.repository(req.params.alias),
      value = await config.repoConfig(repo);
    return { yaml: repoConfigYaml(value), revision: hash(value), writable: canConfigure() };
  });
  app.put<{ Params: { alias: string } }>('/api/repositories/:alias/config', async (req) => {
    if (!canConfigure())
      throw new UserError(
        'Web からの設定変更は無効です。VM 上で設定ファイルを編集するか、32 バイト以上の設定用トークンを設定してください',
        403,
      );
    const actual = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ?? '';
    const digest = (value: string) => createHash('sha256').update(value).digest();
    if (!timingSafeEqual(digest(actual), digest(writeToken()!)))
      throw new UserError('設定変更用トークンが一致しません', 401);
    const body = z.object({ yaml: z.string().max(50000), revision: z.string() }).parse(req.body),
      repo = config.repository(req.params.alias);
    if (hash(await config.repoConfig(repo)) !== body.revision)
      throw new UserError('設定が更新されています。再読み込みしてください', 409);
    await config.saveRepo(repo, parse(body.yaml));
    store.event(null, 'config', repo.github + ' の設定を更新しました');
    return { ok: true };
  });
  app.get<{ Params: { id: string; run: string } }>(
    '/api/tasks/:id/logs/:run',
    async (req, reply) => {
      const runs = store.runs(req.params.id),
        entry = runs.find((r) => r.id === req.params.run);
      if (!entry) throw new UserError('ログがありません', 404);
      const log =
        (entry.body as any).log ?? path.join(config.dataDir, 'logs', req.params.run, 'agent.log');
      return reply
        .type('text/plain; charset=utf-8')
        .send(redact(await readFile(inside(config.dataDir, log), 'utf8')));
    },
  );
  app.post('/webhooks/github', async (req, reply) => {
    if (config.value.github.sync_mode !== 'webhook')
      throw new UserError('Webhook 同期が無効です', 409);
    const secret = process.env[config.value.github.webhook_secret_env];
    if (!secret) throw new UserError('Webhook が設定されていません', 503);
    const raw = (req as any).rawBody as Buffer | undefined,
      signature = req.headers['x-hub-signature-256'];
    const actual = typeof signature === 'string' ? Buffer.from(signature) : Buffer.alloc(0),
      expected = Buffer.from(
        'sha256=' +
          createHmac('sha256', secret)
            .update(raw ?? Buffer.alloc(0))
            .digest('hex'),
      );
    if (!raw || actual.length !== expected.length || !timingSafeEqual(actual, expected))
      throw new UserError('Webhook の署名が一致しません', 403);
    const delivery = String(req.headers['x-github-delivery'] ?? '');
    if (!delivery) throw new UserError('配信 ID がありません');
    if (!store.operation('webhook:' + delivery))
      store.putOperation('webhook:' + delivery, 'webhook', 'pending', {
        event: req.headers['x-github-event'],
      });
    reply.code(202);
    return { accepted: true };
  });
  return app;
}
