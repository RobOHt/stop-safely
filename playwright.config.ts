import { defineConfig } from '@playwright/test';

const port = Number(process.env.E2E_PORT ?? '4195');
const baseURL = `http://localhost:${port}`;
const noBuild = process.env.E2E_NO_BUILD === '1';
const reuseExistingServer = process.env.E2E_REUSE_SERVER === '1';

const previewCmd = `npx --no-install vite preview --config web/vite.config.ts --port ${port} --strictPort --bypass-lock`;
const serverCommand = noBuild ? previewCmd : `npm run build && ${previewCmd}`;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  use: {
    baseURL,
    viewport: { width: 1280, height: 800 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { browserName: 'chromium' },
    },
  ],
  webServer: {
    command: serverCommand,
    url: baseURL,
    reuseExistingServer,
    timeout: 60_000,
  },
});
