import { expect, type Page } from '@playwright/test';

/**
 * Wait until the app's background engineering calculation has finished.
 *
 * Mission Control / engineering views show a "Calculating engineering results"
 * region (and a "Background calculation" status) while the simulation worker
 * computes. Assertions on computed values must run after it clears; on a
 * loaded machine this takes far longer than a fixed expect timeout, which was
 * the root cause of the historical E2E flakiness. This waits on the real app
 * state (not a sleep) and fails if the calculation never completes.
 */
export async function settle(page: Page, timeout = 120_000): Promise<void> {
  const region = page.getByRole('region', { name: 'Calculating engineering results' });
  await expect(region).toBeHidden({ timeout });
}
