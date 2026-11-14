import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: 'test/browser',
  workers: 1,
  retries: 0,
  timeout: 30000,
  use: {
    baseURL: 'http://127.0.0.1:3099',
    viewport: { width: 1440, height: 1000 },
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node --import tsx test/ui-server.ts',
    url: 'http://127.0.0.1:3099/health',
    reuseExistingServer: false,
    timeout: 30000,
  },
});
