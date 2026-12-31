import { defineConfig } from '@playwright/test';

/**
 * The pages an installation serves itself, in a real browser: the real service, its own pages and
 * throwaway databases. With MODEL_ME_INSTALLATION_URL and MODEL_ME_SETUP_COMMAND it is one that
 * runs already, on Compose for example, and only the walk-through runs: it needs a fresh one.
 */
export const CONTROL = 'http://127.0.0.1:4181';
const outside = process.env.MODEL_ME_INSTALLATION_URL !== undefined;

export default defineConfig({
  testDir: 'tests/installed',
  ...(outside ? { testMatch: 'walk.spec.ts' } : {}),
  workers: 1,
  retries: 0,
  reporter: [['list']],
  timeout: 30_000,
  use: { browserName: 'chromium' },
  ...(outside ? {} : { webServer: { command: 'node scripts/build.ts --installed && node ../test/support/installed-server.ts', env: { PORT: new URL(CONTROL).port }, url: CONTROL, reuseExistingServer: false, timeout: 60_000 } }),
});
