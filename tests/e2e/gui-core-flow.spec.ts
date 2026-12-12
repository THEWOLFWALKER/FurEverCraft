import { expect, test } from '@playwright/test';
import { cleanupAll, startServer } from './support.js';

test.describe.configure({ mode: 'serial' });
test.afterEach(async () => { await cleanupAll(); });

test('offline fixture is visible as contract-ready and never claims a real game body', async ({ page }) => {
  const server = await startServer();
  try {
    await page.goto(server.url);
    await expect(page.getByRole('dialog', { name: 'Pair this browser' })).toBeVisible();
    await page.getByLabel('Pairing code').fill(server.pairingCode);
    await page.getByRole('button', { name: 'Pair', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Pair this browser' })).toHaveCount(0);
    const runtimePanel = page.locator('section.panel').filter({ has: page.getByRole('heading', { name: 'Runtime status', exact: true }) });
    await expect(runtimePanel).toContainText('Offline fixture · contract-ready');
    await expect(runtimePanel).toContainText('Real game body unavailable');
  } finally {
    await server.stop();
  }
});
