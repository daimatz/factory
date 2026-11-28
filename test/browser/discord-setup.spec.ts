import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PermissionFlagsBits as P } from 'discord.js';
import { discordSetupFixture, testBotToken } from '../discord-setup-helper.js';

test('Bot トークンから招待・権限の修正・名前での選択・保存まで操作できる', async ({
  page,
  context,
}, testInfo) => {
  const f = await discordSetupFixture();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    const session = await f.start();
    await context.route('**/*', (route) =>
      new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
    );
    await context.route('https://discord.com/oauth2/authorize?*', async (route) => {
      const url = new URL(route.request().url());
      expect(url.searchParams.get('client_id')).toBe('100');
      expect(url.href).not.toContain(testBotToken);
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<button>認証</button>',
      });
    });
    await page.goto(session.url.href);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Factory の Discord 接続');
    await page.screenshot({ path: testInfo.outputPath('discord-setup.png'), fullPage: true });
    await page.getByLabel('Bot トークン', { exact: true }).fill(testBotToken);
    await page.getByRole('button', { name: 'Bot を確認', exact: true }).click();
    await expect(page.locator('#identity')).toHaveText('接続する Bot: <Factory & Bot>');
    await expect(page.getByLabel('Bot トークン', { exact: true })).toHaveValue('');
    const popupPromise = context.waitForEvent('page');
    await page.getByRole('link', { name: 'Discord に招待する', exact: true }).click();
    const popup = await popupPromise;
    await popup.getByRole('button', { name: '認証', exact: true }).click();
    f.remote.added = true;
    f.remote.overwrites = [{ id: '300', type: 0, deny: String(P.SendMessages), allow: '0' }];
    await popup.close();
    // Waiting for the automatic refresh verifies that no Discord callback URL is required.
    await expect(page.locator('#guild option[value="300"]')).toHaveText('開発チーム', {
      timeout: 10000,
    });
    await page.getByLabel('サーバー', { exact: true }).selectOption({ label: '開発チーム' });
    await expect(page.locator('#channel option[value="400"]')).toBeDisabled();
    await expect(page.getByRole('button', { name: '設定を保存する', exact: true })).toBeDisabled();
    await expect(page.locator('#permissions')).toContainText('SendMessages');
    f.remote.overwrites = [];
    await page.getByRole('button', { name: '一覧と権限を更新' }).click();
    await expect(page.locator('#channel option[value="400"]')).toBeEnabled();
    await page.getByLabel('チャンネル', { exact: true }).selectOption({ label: '#factory' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({
      path: testInfo.outputPath('discord-setup-channel-mobile.png'),
      fullPage: true,
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    expect(await page.content()).not.toContain(testBotToken);
    await page.getByRole('button', { name: '設定を保存する', exact: true }).click();
    await expect(page.getByRole('status')).toContainText('/factory コマンドを登録しました');
    await session.done;
    expect(await readFile(path.join(f.root, 'secrets.env'), 'utf8')).toContain(testBotToken);
    expect(errors).toEqual([]);
  } finally {
    await f.close();
  }
});
