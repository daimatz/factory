import { test, expect } from '@playwright/test';
test('設計を GitHub で承認し、Web UI で実装承認・完了・ログを確認する', async ({
  page,
  request,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' && !m.text().includes('favicon')) errors.push(m.text());
  });
  await page.addInitScript(() => localStorage.setItem('factory.actor', 'browser-tester'));
  await page.goto('/');
  await expect(page.locator('#project')).toHaveText('example');
  await expect(page.locator('#tickets')).toContainText('設計承認待ち');
  await page.screenshot({ path: testInfo.outputPath('dashboard.png'), fullPage: true });
  await page.getByRole('button', { name: '詳細', exact: true }).click();
  await expect(page.getByRole('link', { name: '設計 PR ↗' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'GitHub で設計をレビュー ↗' })).toHaveAttribute(
    'href',
    /\/pull\/10$/,
  );
  await expect(page.getByRole('button', { name: 'この版を承認', exact: true })).toHaveCount(0);
  expect((await request.post('/test/advance')).ok()).toBeTruthy();
  await page.reload();
  await expect(page.locator('.detail-meta')).toContainText('実装承認待ち');
  await expect(page.getByRole('link', { name: '実装 PR ↗' })).toBeVisible();
  await page.getByRole('button', { name: 'この版を承認', exact: true }).click();
  await expect(page.locator('.detail-meta')).toContainText('マージ待ち');
  expect((await request.post('/test/advance')).ok()).toBeTruthy();
  await page.reload();
  await expect(page.locator('.detail-meta')).toContainText('完了');
  await page.locator('summary').click();
  const log = page.locator('a[href*="/logs/"]').first();
  const response = await request.get((await log.getAttribute('href')) as string);
  expect(response.ok()).toBeTruthy();
  await page.getByRole('button', { name: 'VM 環境', exact: true }).click();
  await expect(page.locator('#environment')).toContainText('一致');
  await page.getByRole('button', { name: 'リポジトリ設定', exact: true }).click();
  await expect(page.locator('#config-editor')).toHaveValue(/required_commands/);
  await page.locator('#config-token').fill('ui-test-config-token-'.repeat(3));
  await page.getByRole('button', { name: '設定を保存', exact: true }).click();
  await expect(page.locator('#notice')).toHaveText('設定を保存しました');
  await expect(page.locator('#config-token')).toHaveValue('');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'チケット', exact: true }).click();
  await expect(page.locator('#heading')).toHaveText('チケット');
  await page.screenshot({ path: testInfo.outputPath('mobile.png'), fullPage: true });
  expect(errors).toEqual([]);
});
