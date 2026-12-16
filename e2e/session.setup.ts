import { test as setup } from '@playwright/test';

/**
 * Seeds the demo sign-in session once and saves it as storage state for the
 * chromium project. The app gates /app behind an explicit name+role session
 * (AppShell, 12h expiry) since the auth change; specs that navigate directly
 * need this fixture. This is the DEMO session, not backend authentication.
 */
const AUTH_KEY = 'mineos.auth';

setup('seed a demo operator session', async ({ page }) => {
  await page.goto('/');
  await page.evaluate((key) => {
    localStorage.setItem(key, JSON.stringify({ name: 'E2E Operator', role: 'dewatering-engineer', signedInAt: Date.now() }));
  }, AUTH_KEY);
  await page.context().storageState({ path: 'test-results/.auth.json' });
});
