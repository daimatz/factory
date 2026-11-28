import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setupFixture, expectedPermissions } from '../github-setup-helper.js';

test('ブラウザーで専用 App を作成し、そのままインストール・接続確認に進む', async ({
  page,
  context,
}, testInfo) => {
  const f = await setupFixture();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().includes('favicon'))
      errors.push(message.text());
  });
  try {
    const session = await f.start();
    // GitHub registration and installation are simulated; no real App is created.
    await context.route('**/*', (route) =>
      new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
    );
    await context.route('https://github.com/settings/apps/new?*', async (route) => {
      const request = route.request();
      expect(request.method()).toBe('POST');
      const manifest = JSON.parse(new URLSearchParams(request.postData()!).get('manifest')!);
      expect(manifest.public).toBe(false);
      expect(manifest.default_permissions).toEqual(expectedPermissions);
      expect(manifest).not.toHaveProperty('hook_attributes');
      expect(manifest.default_events).toEqual([]);
      const state = new URL(request.url()).searchParams.get('state');
      await route.fulfill({
        contentType: 'text/html',
        body: `<form action="${manifest.redirect_url}"><input name="code" value="test-code" type="hidden"><input name="state" value="${state}" type="hidden"><button>Create App</button></form>`,
      });
    });
    await context.route(`${session.url.origin}/callback?*`, async (route) => {
      const response = await route.fetch({ maxRedirects: 0 });
      expect(response.status()).toBe(302);
      const location = response.headers().location;
      expect(location).toBe('https://github.com/apps/factory-example/installations/new');
      // Playwright does not route subsequent URLs in a redirect chain. A new
      // navigation lets the mock installation page intercept this redirect too.
      await route.fulfill({
        contentType: 'text/html',
        body: `<meta http-equiv="refresh" content="0;url=${location}">`,
      });
    });
    await context.route(
      'https://github.com/apps/factory-example/installations/new',
      async (route) => {
        await route.fulfill({
          contentType: 'text/html',
          body: `<form action="${session.url.origin}/installed"><input name="installation_id" value="999" type="hidden"><button>Install selected repositories</button></form>`,
        });
      },
    );
    await page.goto(session.url.href);
    await expect(page.getByRole('heading')).toHaveText('Factory の GitHub 接続');
    await page.screenshot({ path: testInfo.outputPath('github-setup.png'), fullPage: true });
    await page.getByRole('button', { name: 'GitHub で専用 App を作成する' }).click();
    await page.getByRole('button', { name: 'Create App', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Install selected repositories' })).toBeVisible();
    f.remote.selected = new Set(['acme/web', 'acme/api']);
    await page.getByRole('button', { name: 'Install selected repositories' }).click();
    await expect(page.locator('body')).not.toContainText('PRIVATE KEY');
    await expect(page.getByRole('status')).toContainText('接続設定を保存しました', {
      timeout: 10000,
    });
    await session.done;
    await expect(page.getByRole('link', { name: 'GitHub でインストールする' })).toBeHidden();
    const saved = JSON.parse(await readFile(path.join(f.root, 'secrets/github.json'), 'utf8'));
    expect(saved.installation_id).toBe('456');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({
      path: testInfo.outputPath('github-setup-complete-mobile.png'),
      fullPage: true,
    });
    expect(errors).toEqual([]);
  } finally {
    await f.close();
  }
});
