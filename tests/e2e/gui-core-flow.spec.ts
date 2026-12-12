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
    await page.getByRole('button', { name: 'Conversation' }).click();
    await page.getByLabel('Message to agent').fill('offline fixture message');
    const messageResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/commands' && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Send message' }).click();
    const messageResult = await messageResponse;
    expect(messageResult.status()).toBeLessThan(500);
    expect(await messageResult.json()).toMatchObject({ command: 'message' });
    await page.getByRole('button', { name: 'Pause' }).click();
    await expect(page.locator('.notice').filter({ hasText: /pause:/ })).toBeVisible();
    await page.getByRole('button', { name: 'Resume' }).click();
    await expect(page.locator('.notice').filter({ hasText: /resume:/ })).toBeVisible();
  } finally {
    await server.stop();
  }
});
