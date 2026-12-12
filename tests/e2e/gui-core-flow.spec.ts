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
    expect(messageResult.status()).toBeGreaterThanOrEqual(200);
    expect(messageResult.status()).toBeLessThan(300);
    const messageBody = await messageResult.json() as { command?: string; requestId?: string; state?: string };
    expect(messageBody).toMatchObject({ command: 'message' });
    expect(messageBody.requestId).toEqual(expect.any(String));
    expect(['accepted', 'terminal', 'unknown']).toContain(messageBody.state);
    const pauseResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/commands' && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Pause' }).click();
    const pauseResult = await pauseResponse;
    expect(pauseResult.status()).toBe(200);
    expect(await pauseResult.json()).toMatchObject({ command: 'pause', requestId: expect.any(String), state: 'terminal' });
    await expect(page.getByRole('status').filter({ hasText: /pause: terminal/ })).toBeVisible();
    const resumeResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/commands' && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Resume' }).click();
    const resumeResult = await resumeResponse;
    expect(resumeResult.status()).toBe(200);
    expect(await resumeResult.json()).toMatchObject({ command: 'resume', requestId: expect.any(String), state: 'terminal' });
    await expect(page.getByRole('status').filter({ hasText: /resume: terminal/ })).toBeVisible();
  } finally {
    await server.stop();
  }
});

test('GUI preserves command rejection envelopes and paired state across restart', async ({ page }) => {
  const server = await startServer({ unresolvedScope: true });
  const streams: string[] = [];
  page.on('request', request => {
    try { if (new URL(request.url()).pathname === '/api/v1/events/stream') streams.push(request.url()); } catch { /* ignore */ }
  });
  try {
    await page.goto(server.url);
    await page.getByLabel('Pairing code').fill(server.pairingCode);
    await page.getByRole('button', { name: 'Pair', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Pair this browser' })).toHaveCount(0);
    await expect.poll(() => streams.length).toBeGreaterThanOrEqual(1);

    await page.getByRole('button', { name: 'Conversation' }).click();
    await page.getByLabel('Goal id').fill('error-goal');
    await page.getByLabel('Goal text').fill('This must remain rejected without a resolved scope');
    const rejectedRequest = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/commands' && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Set goal' }).click();
    const rejected = await rejectedRequest;
    expect(rejected.status()).toBe(400);
    expect(await rejected.json()).toMatchObject({ command: 'goal.set', requestId: expect.any(String), state: 'rejected', code: 'goal-scope-unresolved' });
    await expect(page.getByRole('alert')).toContainText('Command failed');

    const pauseRequest = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/commands' && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Pause' }).click();
    const pause = await pauseRequest;
    expect(pause.status()).toBe(200);
    expect(await pause.json()).toMatchObject({ command: 'pause', requestId: expect.any(String), state: 'terminal' });
    const pausedMessage = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/commands' && response.request().method() === 'POST');
    await page.getByLabel('Message to agent').fill('must be rejected while paused');
    await page.getByRole('button', { name: 'Send message' }).click();
    const pausedResult = await pausedMessage;
    expect(pausedResult.status()).toBe(400);
    expect(await pausedResult.json()).toMatchObject({ command: 'message', requestId: expect.any(String), state: 'rejected', code: 'paused' });

    await page.reload();
    await expect(page.getByRole('dialog', { name: 'Pair this browser' })).toHaveCount(0);
    await expect(page.locator('.app-bar')).toContainText('live');
    await expect(page.locator('.hero-status')).toContainText('Paused');
    const resumeRequest = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/commands' && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Conversation' }).click();
    await page.getByRole('button', { name: 'Resume' }).click();
    const resumed = await resumeRequest;
    expect(resumed.status()).toBe(200);
    expect(await resumed.json()).toMatchObject({ command: 'resume', requestId: expect.any(String), state: 'terminal' });
    await expect.poll(() => streams.length).toBeGreaterThanOrEqual(2);
  } finally {
    await server.stop();
  }
});
