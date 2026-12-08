import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { client, createWorkspace, pair, runCli, serve, tempDir } from '../harness/helpers.js';

function startCompatible() {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => { raw += String(chunk); });
    request.on('end', () => {
      requests.push(JSON.parse(raw || '{}'));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `answer-${requests.length}` }, finish_reason: 'stop' }] }));
    });
  });
  return new Promise<{ url: string; requests: Array<Record<string, unknown>>; close: () => Promise<void> }>(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ url: `http://127.0.0.1:${port}/v1`, requests, close: () => new Promise(r => server.close(() => r())) });
    });
  });
}

function writeConfig(dir: string, endpoint: string, workspaceId: string, grantId: string, maxRequests = 1, reordered = false) {
  writeFileSync(join(dir, 'key.txt'), 'sk-budget-sentinel\n', { mode: 0o600 });
  const grant = {
    grantId, workspaceId, sessionId: 'sess_budget', endpoint, model: 'budget-model',
    dataCategories: ['goal', 'message', 'history', 'status'], maxRequests,
    expiresAt: '2099-01-01T00:00:00.000Z',
  };
  const config = reordered
    ? { disclosureGrant: { expiresAt: grant.expiresAt, grantId: grant.grantId, model: grant.model, endpoint: grant.endpoint, sessionId: grant.sessionId, workspaceId: grant.workspaceId, maxRequests: grant.maxRequests, dataCategories: grant.dataCategories }, allowModelNetwork: true, model: grant.model, keyRef: 'key.txt', baseURL: endpoint }
    : { baseURL: endpoint, model: grant.model, keyRef: 'key.txt', allowModelNetwork: true, disclosureGrant: grant };
  const file = join(dir, `${grantId}-${reordered ? 'reordered' : 'plain'}.json`);
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  return file;
}

describe('durable grant budget identity', () => {
  it('shares one signed authorization budget across restart/takeover semantics and rejects widened reuse', async () => {
    const fixture = await startCompatible();
    const stateDir = tempDir('harness-budget-');
    const workspaceId = await createWorkspace(stateDir);
    try {
      const config1 = writeConfig(stateDir, fixture.url, workspaceId, 'grant_budget_1');
      const a = await serve(stateDir, workspaceId, 'pair-code-budget-a', ['--provider-config', config1]);
      try {
        const apiA = client(a.url, await pair(a.url, 'pair-code-budget-a'));
        await apiA.command({ requestId: 'g0', command: 'session.open', payload: { sessionId: 'sess_budget' } });
        await apiA.command({ requestId: 'g1', command: 'goal.set', payload: { sessionId: 'sess_budget', goalId: 'goal_budget', text: 'budget goal' } });
        const first = await apiA.command({ requestId: 'g2', command: 'message', payload: { sessionId: 'sess_budget', goalId: 'goal_budget', text: 'first lease' } });
        expect(first.body.receipt).toMatchObject({ status: 'completed' });
        expect(fixture.requests).toHaveLength(1);
      } finally { await a.stop(); }

      // Same grantId, reordered JSON, same semantics: the durable budget is already consumed.
      const config2 = writeConfig(stateDir, fixture.url, workspaceId, 'grant_budget_1', 1, true);
      const b = await serve(stateDir, workspaceId, 'pair-code-budget-b', ['--provider-config', config2]);
      try {
        const apiB = client(b.url, await pair(b.url, 'pair-code-budget-b'));
        await apiB.command({ requestId: 'g3', command: 'session.open', payload: { sessionId: 'sess_budget' } });
        const blocked = await apiB.command({ requestId: 'g4', command: 'message', payload: { sessionId: 'sess_budget', goalId: 'goal_budget', text: 'must not leave' } });
        expect(blocked.body.receipt).toMatchObject({ status: 'rejected', code: 'model-grant-budget' });
        expect(fixture.requests).toHaveLength(1);
      } finally { await b.stop(); }

      // Same grantId with a widened maxRequests is not a new budget.
      const widened = writeConfig(stateDir, fixture.url, workspaceId, 'grant_budget_1', 2);
      const codeFile = join(tempDir('hpair-'), 'pair.txt');
      writeFileSync(codeFile, 'pair-code-budget-widen\n', { mode: 0o600 });
      const rejected = await runCli(['serve', '--profile', 'standalone', '--workspace', workspaceId, '--state-dir', stateDir,
        '--host', '127.0.0.1', '--port', '0', '--pair-code-file', codeFile, '--provider-config', widened]);
      expect(rejected.code).not.toBe(0);
      expect(JSON.parse(rejected.stderr.trim())).toEqual({ ok: false, code: 'model-grant-identity-mismatch' });
      expect(fixture.requests).toHaveLength(1);

      // Explicit new grant identity (new grantId) gets its own durable budget.
      const config3 = writeConfig(stateDir, fixture.url, workspaceId, 'grant_budget_2');
      const c = await serve(stateDir, workspaceId, 'pair-code-budget-c', ['--provider-config', config3]);
      try {
        const apiC = client(c.url, await pair(c.url, 'pair-code-budget-c'));
        await apiC.command({ requestId: 'g5', command: 'session.open', payload: { sessionId: 'sess_budget' } });
        const next = await apiC.command({ requestId: 'g6', command: 'message', payload: { sessionId: 'sess_budget', goalId: 'goal_budget', text: 'new identity' } });
        expect(next.body.receipt).toMatchObject({ status: 'completed' });
        expect(fixture.requests).toHaveLength(2);
      } finally { await c.stop(); }
    } finally { await fixture.close(); }
  }, 90_000);
});
