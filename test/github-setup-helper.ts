import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Config, projectSchema } from '../src/config.js';
import { startGitHubAppSetup } from '../src/github-setup.js';

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = keys.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
export const expectedPermissions = {
  contents: 'write',
  issues: 'write',
  pull_requests: 'write',
  statuses: 'write',
  checks: 'read',
  administration: 'read',
  metadata: 'read',
};

export async function setupFixture(accountType = 'User') {
  const root = await mkdtemp(path.join(tmpdir(), 'factory-github-setup-'));
  const config = new Config(
    root,
    projectSchema.parse({
      version: 1,
      project: { name: 'example' },
      github: { token_env: 'FACTORY_GITHUB_SETUP_TEST_TOKEN' },
      repositories: ['web', 'api'].map((alias) => ({
        alias,
        github: `acme/${alias}`,
        config: `repositories/${alias}.yaml`,
      })),
    }),
  );
  const calls: { method: string; path: string }[] = [];
  const remote = {
    selected: new Set<string>(),
    conversions: 0,
    installationId: 456,
    permissions: { ...expectedPermissions },
    suspended: false,
    failure: 0,
  };
  const fetcher: typeof fetch = async (url, init) => {
    const endpoint = new URL(String(url)).pathname;
    calls.push({ method: init?.method ?? 'GET', path: endpoint });
    if (endpoint === '/users/acme') return Response.json({ type: accountType, login: 'acme' });
    if (endpoint === '/app-manifests/test-code/conversions') {
      remote.conversions++;
      if (remote.failure)
        return new Response('do-not-expose-response ' + pem, { status: remote.failure });
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init?.headers).has('Authorization'), false);
      return Response.json({
        id: 123,
        slug: 'factory-example',
        pem,
        client_secret: 'unused-client-secret',
        webhook_secret: 'unused-webhook-secret',
      });
    }
    const jwt = new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '');
    assert.ok(jwt);
    const [head, payload, signature] = jwt.split('.');
    assert.equal(
      verify(
        'RSA-SHA256',
        Buffer.from(`${head}.${payload}`),
        keys.publicKey,
        Buffer.from(signature!, 'base64url'),
      ),
      true,
    );
    const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString());
    assert.equal(claims.iss, '123');
    assert.ok(claims.exp > Date.now() / 1000);
    assert.ok(claims.exp - claims.iat <= 600);
    if (endpoint === '/app/installations/456/access_tokens')
      return Response.json({
        token: 'installation-test-token',
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });
    const repo = /^\/repos\/(.+)\/installation$/.exec(endpoint)?.[1];
    assert.ok(repo);
    if (!remote.selected.has(repo)) return new Response('', { status: 404 });
    return Response.json({
      id: remote.installationId,
      app_id: 123,
      account: { login: 'acme' },
      permissions: remote.permissions,
      suspended_at: remote.suspended ? 'now' : null,
    });
  };
  const sessions: NonNullable<Awaited<ReturnType<typeof startGitHubAppSetup>>>[] = [];
  const start = async () => {
    const session = await startGitHubAppSetup(config, { port: 0, fetcher, checkIntervalMs: 0 });
    assert.ok(session);
    sessions.push(session);
    const url = new URL(session.url);
    const entry = await session.app.inject({ url: url.pathname, headers: { host: url.host } });
    const cookie = String(entry.headers['set-cookie']).split(';')[0]!;
    const headers = { host: url.host, cookie };
    const state = url.pathname.split('/').at(-1)!;
    const callback = () =>
      session.app.inject({ url: `/callback?state=${state}&code=test-code`, headers });
    const poll = () =>
      session.app.inject({
        method: 'POST',
        url: '/status',
        headers: { ...headers, origin: url.origin, 'x-factory-setup': '1' },
      });
    return { ...session, url, entry, headers, state, callback, poll };
  };
  return {
    root,
    config,
    remote,
    calls,
    fetcher,
    start,
    close: async () => {
      await Promise.all(sessions.map((s) => s.close()));
      await rm(root, { recursive: true, force: true });
    },
  };
}
