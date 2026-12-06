import { expect, test } from '@playwright/test';
import { cleanupAll, startServer } from './support.js';

test.afterEach(cleanupAll);

test('paired Web UI exposes ordinary status but no workspace-note control or note data', async ({ page }) => {
  const server = await startServer();
  const requests: string[] = [];
  const pageErrors: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin !== new URL(server.url).origin) requests.push(request.url());
  });
  page.on('pageerror', error => pageErrors.push(error.message));
  try {
    await page.goto(server.url);
    await expect(page.getByRole('dialog', { name: 'Pair this browser' })).toBeVisible();
    await page.getByLabel('Pairing code').fill(server.pairingCode);
    await page.getByRole('button', { name: 'Pair', exact: true }).click();
    await expect(page.locator('.app-bar')).toContainText('live');
    await expect(page.locator('.hero-meta')).toContainText('profile simulated');
    await expect(page.getByRole('heading', { name: 'Runtime status', exact: true })).toBeVisible();
    const visibleText = await page.locator('body').innerText();
    expect(visibleText).not.toMatch(/workspace note|workspace-note|workspace_consult|workspace_read_note/i);
    const ordinary = await page.evaluate(async () => {
      const status = await fetch('/api/v1/status');
      const executions = await fetch('/api/v1/executions');
      return { status: status.status, executions: executions.status, body: await status.json() };
    });
    expect(ordinary.status).toBe(200);
    expect(ordinary.executions).toBe(200);
    expect(JSON.stringify(ordinary.body)).not.toMatch(/workspace|sentinel|note/i);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(await page.evaluate(() => document.documentElement.clientWidth));
  } finally { await server.stop(); }
  expect(requests).toEqual([]);
  expect(pageErrors).toEqual([]);
});
