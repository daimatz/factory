import Fastify from 'fastify';
import { createPrivateKey, randomBytes } from 'node:crypto';
import { chmod, mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { Config } from './config.js';
import { githubAppJwt, GitHubError } from './github.js';
import { lock } from './process.js';
import { atomicWrite, readOptional, UserError } from './util.js';

const permissions = {
  contents: 'write',
  issues: 'write',
  pull_requests: 'write',
  statuses: 'write',
  checks: 'read',
  administration: 'read',
  metadata: 'read',
} as const;
const pendingSchema = z.object({
  app_id: z.string().regex(/^\d+$/),
  slug: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  owner: z.string(),
  pem: z.string(),
});
type PendingApp = z.infer<typeof pendingSchema>;
type Options = {
  port?: number;
  fetcher?: typeof fetch;
  checkIntervalMs?: number;
};
const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

function page(body: string): string {
  return `<!doctype html><html lang="ja"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Factory · GitHub 接続</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:64px auto;padding:0 24px;line-height:1.8;color:#17212f;background:#f7f9fc}main{background:white;padding:32px;border:1px solid #dce2eb;border-radius:12px}h1{font-size:24px}button,.button{display:inline-block;background:#2157a5;color:white;border:0;border-radius:6px;padding:12px 20px;font:inherit;text-decoration:none;cursor:pointer}code{overflow-wrap:anywhere}#status{white-space:pre-wrap}li{margin:6px 0}</style>
<main><h1>Factory の GitHub 接続</h1>${body}</main></html>`;
}

// This server is temporary and loopback-only. It never exposes credentials to the browser.
export async function startGitHubAppSetup(config: Config, options: Options = {}) {
  const port = options.port ?? 8787;
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new UserError('GitHub セットアップのポートが不正です');
  if (config.value.github.api_url.replace(/\/$/, '') !== 'https://api.github.com')
    throw new UserError('GitHub App の自動セットアップは GitHub.com に対応しています');
  if (process.env[config.value.github.token_env])
    throw new UserError(
      `${config.value.github.token_env} を環境変数・secrets.env から外して再実行してください。既存トークンを使う場合は --github-app を省略してください`,
    );
  const repos = config.value.repositories.map((r) => r.github);
  const owner = repos[0]?.split('/')[0];
  if (!owner) throw new UserError('--github-app には --repo owner/repo を指定してください');
  if (repos.some((repo) => repo.split('/')[0]!.toLowerCase() !== owner.toLowerCase()))
    throw new UserError(
      '専用 GitHub App の対象 repo は同じ個人アカウントまたは Organization にそろえてください',
    );
  const credentialsFile = path.resolve(config.root, 'config', config.value.github.credentials_file);
  const directory = path.dirname(credentialsFile);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const unlock = await lock(credentialsFile + '.setup.lock');
  const app = Fastify({ logger: false, bodyLimit: 4096 });
  const pendingFile = credentialsFile + '.pending';
  const state = randomBytes(32).toString('hex');
  const cookie = `factory_github_setup=${randomBytes(32).toString('hex')}`;
  const entry = `/start/${state}`;
  let origin = '';
  let pending: PendingApp | undefined;
  let converting = false;
  let consumed = false;
  let completed = false;
  let limited: GitHubError | undefined;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await app.close();
    } finally {
      await unlock();
    }
  };
  const api = async (method: string, endpoint: string, jwt?: string) => {
    if (limited?.retryAt && limited.retryAt > Date.now()) throw limited;
    let response: Response;
    try {
      response = await (options.fetcher ?? fetch)(`https://api.github.com${endpoint}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'factory/0.1',
          ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
        },
      });
    } catch {
      throw new UserError('GitHub に接続できません。ネットワークを確認してください', 502);
    }
    // Conversion responses and URLs can contain credentials or one-time codes.
    if (!response.ok) {
      const error = new GitHubError(
        response.status,
        `GitHub の接続設定に失敗しました (HTTP ${response.status})`,
        response.headers,
      );
      if (error.retryAt) limited = error;
      throw error;
    }
    try {
      return await response.json();
    } catch {
      throw new UserError('GitHub の応答を読み取れませんでした', 502);
    }
  };
  try {
    const existing = await readOptional(credentialsFile);
    if (existing) {
      let saved;
      try {
        saved = JSON.parse(existing);
      } catch {
        throw new UserError(
          '既存の GitHub 認証設定を読み取れません。secrets の JSON を確認してください',
        );
      }
      if (!saved.app_id || !saved.installation_id || !saved.private_key_file)
        throw new UserError('既存の GitHub 認証設定があります。自動セットアップでは上書きしません');
      await close();
      return undefined;
    }
    const raw = await readOptional(pendingFile);
    if (raw) {
      try {
        pending = pendingSchema.parse(JSON.parse(raw));
        createPrivateKey(pending.pem);
      } catch {
        throw new UserError('作成途中の GitHub App の保存情報を読み取れません');
      }
      if (pending.owner.toLowerCase() !== owner.toLowerCase())
        throw new UserError('作成途中の GitHub App と repo の所有者が異なります');
    }
    const account = await api('GET', `/users/${encodeURIComponent(owner)}`);
    if (!['User', 'Organization'].includes(account.type))
      throw new UserError('GitHub の個人アカウントまたは Organization を指定してください');
    const registration =
      account.type === 'Organization'
        ? `https://github.com/organizations/${encodeURIComponent(owner)}/settings/apps/new`
        : 'https://github.com/settings/apps/new';

    app.addHook('onRequest', async (req, reply) => {
      reply
        .header('Cache-Control', 'no-store')
        .header('Referrer-Policy', 'no-referrer')
        .header('X-Content-Type-Options', 'nosniff')
        .header(
          'Content-Security-Policy',
          "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self' https://github.com; frame-ancestors 'none'; base-uri 'none'",
        );
      if (req.headers.host !== new URL(origin).host)
        throw new UserError('セットアップ URL が一致しません', 403);
      if (req.url === entry && req.method === 'GET') return;
      if (!req.headers.cookie?.split(';').some((c) => c.trim() === cookie))
        throw new UserError('ターミナルに表示されたセットアップ URL から開いてください', 403);
      if (
        req.method === 'POST' &&
        (req.headers.origin !== origin || req.headers['x-factory-setup'] !== '1')
      )
        throw new UserError('セットアップ画面から操作してください', 403);
    });
    app.setErrorHandler((error, _req, reply) => {
      // Never return zod errors, response bodies, or file contents containing a PEM.
      const message =
        error instanceof UserError
          ? error.message
          : '接続設定を保存できませんでした。VPS のターミナルとファイルの状態を確認してください';
      reply.code(error instanceof UserError ? error.statusCode : 500).send({ error: message });
    });
    const installationPage = () =>
      page(`
<p>対象：${repos.map((repo) => `<code>${escape(repo)}</code>`).join('、')}</p>
<p id="status" role="status">インストールを確認しています…</p>
<div id="installation-actions"><p>まだインストールしていない場合や対象が足りない場合は、GitHub でリポジトリを選んでください。</p>
<p><a class="button" target="_blank" rel="noopener noreferrer" href="https://github.com/apps/${escape(pending!.slug)}/installations/new">GitHub でインストールする</a></p>
<p>このタブは開いたままにしてください。完了するとターミナルのセットアップが続きます。</p></div>
<script src="/setup.js" defer></script>`);
    app.get(entry, async (_req, reply) => {
      reply.header('Set-Cookie', `${cookie}; HttpOnly; SameSite=Lax; Path=/; Max-Age=3600`);
      const targets = `<p>対象：${repos.map((repo) => `<code>${escape(repo)}</code>`).join('、')}</p>`;
      if (pending) return reply.type('text/html').send(installationPage());
      if (consumed)
        return reply
          .type('text/html')
          .send(
            page(
              '<p>GitHub App の登録結果を確定できませんでした。GitHub の App 設定で作成結果を確認してください。新しい App の重複作成を避けるため、この画面から再登録はしません。</p>',
            ),
          );
      const name = config.value.project.name.replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 15);
      const manifest = {
        name: `factory-${name || 'project'}-${state.slice(0, 6)}`,
        url: `https://github.com/${owner}`,
        redirect_url: `${origin}/callback`,
        setup_url: `${origin}/installed`,
        setup_on_update: true,
        // Polling needs no webhook. Omit hook_attributes entirely: GitHub validates
        // hook URLs even when inactive, and rejects loopback/private addresses.
        public: false,
        request_oauth_on_install: false,
        default_permissions: permissions,
        default_events: [],
      };
      return reply.type('text/html').send(
        page(`${targets}
<p><strong>${escape(owner)}</strong> が所有する非公開の GitHub App を作成します。${account.type === 'Organization' ? 'この Organization の App を作成できるアカウント' : 'このアカウント'}で GitHub にログインしてください。</p>
<p>必要な権限と認証情報は Factory が設定します。GitHub では App の作成と、対象リポジトリへのインストールを確定してください。</p>
<form action="${registration}?state=${state}" method="post"><input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest))}"><button type="submit">GitHub で専用 App を作成する</button></form>`),
      );
    });
    app.get<{ Querystring: { state?: string; code?: string } }>('/callback', async (req, reply) => {
      if (req.query.state !== state || !/^[a-zA-Z0-9_-]{1,256}$/.test(req.query.code ?? ''))
        throw new UserError('GitHub からの戻り先を確認できません', 403);
      if (converting || consumed || pending)
        throw new UserError(
          'App の登録は受け付け済みです。セットアップ URL を開き直してください',
          409,
        );
      converting = true;
      // A conversion code is one-use. An ambiguous failure must not create a second app silently.
      consumed = true;
      try {
        const result = await api('POST', `/app-manifests/${req.query.code}/conversions`);
        const created = pendingSchema.parse({
          app_id: String(result.id),
          slug: result.slug,
          pem: result.pem,
          owner,
        });
        createPrivateKey(created.pem);
        // One atomic file preserves all information needed to resume before installation.
        await atomicWrite(pendingFile, JSON.stringify(created) + '\n');
        pending = created;
      } finally {
        converting = false;
      }
      return reply.redirect(`https://github.com/apps/${pending.slug}/installations/new`);
    });
    app.get('/installed', async (_req, reply) => {
      if (!pending) throw new UserError('先に専用 App を作成してください', 409);
      // setup_url query parameters are untrusted; installation is checked via the API below.
      return reply.type('text/html').send(installationPage());
    });
    let lastCheck = 0;
    let status = { complete: false, message: 'GitHub で App をインストールしてください' };
    let checking: Promise<typeof status> | undefined;
    const checkInstallation = async () => {
      if (!pending) return status;
      const jwt = githubAppJwt(pending.app_id, pending.pem);
      let installationId: string | undefined;
      for (const repo of repos) {
        let installed;
        try {
          installed = await api('GET', `/repos/${repo}/installation`, jwt);
        } catch (e) {
          if (e instanceof GitHubError && e.status === 404)
            return {
              complete: false,
              message: `${repo} へのインストールを待っています。GitHub の対象リポジトリに含めてください`,
            };
          throw e;
        }
        if (
          String(installed.app_id) !== pending.app_id ||
          installed.account?.login?.toLowerCase() !== owner.toLowerCase() ||
          installed.suspended_at
        )
          throw new UserError('対象リポジトリで有効な App のインストールを確認できません', 409);
        const id = String(installed.id);
        if (!/^\d+$/.test(id) || (installationId && installationId !== id))
          throw new UserError('対象 repo の Installation が一致しません', 409);
        for (const [name, level] of Object.entries(permissions)) {
          const actual = installed.permissions?.[name];
          if (actual !== 'write' && actual !== level)
            throw new UserError(`GitHub App の ${name}: ${level} 権限を確認してください`, 409);
        }
        installationId = id;
      }
      // The ID comes from authenticated GitHub API responses, never a browser callback parameter.
      const keyFile = `github-app-${pending.app_id}.pem`;
      await atomicWrite(path.join(directory, keyFile), pending.pem);
      if (await readOptional(credentialsFile))
        throw new UserError('別の GitHub 認証設定が保存されました。上書きせず停止します', 409);
      await atomicWrite(
        credentialsFile,
        JSON.stringify(
          { app_id: pending.app_id, installation_id: installationId, private_key_file: keyFile },
          null,
          2,
        ) + '\n',
      );
      await unlink(pendingFile);
      completed = true;
      return {
        complete: true,
        message:
          'GitHub の接続設定を保存しました。ターミナルでリポジトリのセットアップを続けています。この画面は閉じられます。',
      };
    };
    app.post('/status', async () => {
      if (completed) return status;
      if (checking) return checking;
      if (Date.now() - lastCheck < (options.checkIntervalMs ?? 3000)) return status;
      checking = checkInstallation().then((value) => (status = value));
      try {
        return await checking;
      } finally {
        checking = undefined;
        lastCheck = Date.now();
      }
    });
    app.addHook('onResponse', async (req) => {
      if (req.url === '/status' && completed) resolveDone();
    });
    app.get('/setup.js', async (_req, reply) =>
      reply.type('text/javascript').send(`
async function check() {
  const status = document.getElementById('status');
  try {
    const response = await fetch('/status', { method: 'POST', headers: { 'X-Factory-Setup': '1' } });
    const result = await response.json();
    status.textContent = result.message || result.error;
    if (result.complete) {
      document.getElementById('installation-actions').hidden = true;
      return;
    }
  } catch { status.textContent = '接続を確認中です。VPS のコマンドを終了した場合は、再実行して新しい URL を開いてください。'; }
  setTimeout(check, 3000);
}
check();`),
    );
    origin = await app.listen({ host: '127.0.0.1', port });
    return { app, url: origin + entry, done, close };
  } catch (e) {
    await close();
    if (e instanceof z.ZodError) throw new UserError('GitHub App の登録情報が不正です');
    throw e;
  }
}

export async function configureGitHubApp(config: Config, port = 8787) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new UserError('--github-port は 1〜65535 の整数で指定してください');
  const session = await startGitHubAppSetup(config, { port });
  if (!session) {
    process.stdout.write('既存の GitHub App 接続設定を使います。\n');
    return;
  }
  process.stdout.write(
    `GitHub App の設定を待っています。次の URL をブラウザーで開いてください:\n${session.url}\nVPS の場合は手元の端末で SSH トンネルを開きます:\nssh -N -L ${port}:127.0.0.1:${port} USER@VPS\n`,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop!: () => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    stop = () =>
      reject(new UserError('GitHub App の設定を中断しました。同じコマンドで再開できます'));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    timer = setTimeout(
      () =>
        reject(
          new UserError('GitHub App の設定待機が30分を超えました。同じコマンドで再開してください'),
        ),
      30 * 60 * 1000,
    );
  });
  try {
    await Promise.race([session.done, interrupted]);
    config.value.github.sync_mode = 'polling';
    await config.save();
    process.stdout.write('GitHub App の接続設定を保存しました。\n');
  } finally {
    clearTimeout(timer);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await session.close();
  }
}
