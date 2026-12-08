import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { client, createWorkspace, pair, serve, tempDir } from '../harness/helpers.js';

function startHeldCompatible() {
  const requests: Array<Record<string, unknown>> = [];
  let release: ((status: number, body: unknown) => void) | undefined;
  let respondCount = 0;
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => { raw += String(chunk); });
    request.on('end', () => {
      requests.push(JSON.parse(raw || '{}'));
      respondCount += 1;
      const send = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      if (respondCount === 1) release = send;
      else send(200, { choices: [{ message: { role: 'assistant', content: 'unexpected second round' }, finish_reason: 'stop' }] });
    });
  });
  return new Promise<{ url: string; requests: Array<Record<string, unknown>>; release: () => void; close: () => Promise<void> }>(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/v1`, requests,
        release: () => release?.(200, { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'late_call', type: 'function', function: { name: 'agent_get_status', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }),
        close: () => new Promise(r => server.close(() => r())),
      });
    });
  });
}

describe('owner lease fencing across two real processes', () => {
  it('stops the old owner from settling or sending a second round after takeover', async () => {
    const stateDir = tempDir('harness-ownerfence-');
    const workspaceId = await createWorkspace(stateDir);
    const fixture = await startHeldCompatible();
    const cfgDir = tempDir('harness-ownerfence-cfg-');
    writeFileSync(join(cfgDir, 'key.txt'), 'sk-owner-fence\n', { mode: 0o600 });
    const providerConfig = join(cfgDir, 'provider.json');
    writeFileSync(providerConfig, JSON.stringify({
      baseURL: fixture.url, model: 'fixture', keyRef: 'key.txt', allowModelNetwork: true,
      disclosureGrant: {
        grantId: 'grant_owner_1',
        workspaceId, sessionId: 'sess_owner', endpoint: fixture.url, model: 'fixture',
        dataCategories: ['goal', 'message', 'history', 'status'], maxRequests: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    }), { mode: 0o600 });

    const a = await serve(stateDir, workspaceId, 'pair-code-owner-a', ['--owner-stale-ms', '300', '--provider-config', providerConfig]);
    let b: Awaited<ReturnType<typeof serve>> | undefined;
    let stopped = false;
    try {
      const apiA = client(a.url, await pair(a.url, 'pair-code-owner-a'));
      await apiA.command({ requestId: 'o0', command: 'session.open', payload: { sessionId: 'sess_owner' } });
      await apiA.command({ requestId: 'o1', command: 'goal.set', payload: { sessionId: 'sess_owner', goalId: 'goal_owner', text: 'owner fence goal' } });
      const messageA = apiA.command({ requestId: 'msg_owner', command: 'message', payload: { sessionId: 'sess_owner', goalId: 'goal_owner', text: 'hold this round' } });
      const deadline = Date.now() + 10_000;
      while (fixture.requests.length < 1 && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
      expect(fixture.requests).toHaveLength(1);

      // Pause only this test child; wait on the database heartbeat, not a fixed sleep.
      process.kill(a.child.pid!, 'SIGSTOP');
      const db = new Database(join(stateDir, 'harness.sqlite'), { readonly: true });
      let heartbeat = 0;
      const staleDeadline = Date.now() + 5_000;
      while (Date.now() < staleDeadline) {
        heartbeat = (db.prepare('SELECT owner_heartbeat FROM harness_workspaces WHERE workspace_id=?').get(workspaceId) as { owner_heartbeat: number }).owner_heartbeat;
        if (Date.now() - heartbeat > 350) break;
        await new Promise(r => setTimeout(r, 25));
      }
      db.close();
      expect(Date.now() - heartbeat).toBeGreaterThan(300);

      b = await serve(stateDir, workspaceId, 'pair-code-owner-b', ['--owner-stale-ms', '300', '--provider-config', providerConfig]);
      const apiB = client(b.url, await pair(b.url, 'pair-code-owner-b'));
      const ownerB = (new Database(join(stateDir, 'harness.sqlite'), { readonly: true }).prepare('SELECT owner_boot FROM harness_workspaces WHERE workspace_id=?').get(workspaceId) as { owner_boot: string }).owner_boot;
      const replay = await apiB.command({ requestId: 'msg_owner', command: 'message', payload: { sessionId: 'sess_owner', goalId: 'goal_owner', text: 'hold this round' } });
      expect(replay.body.receipt).toMatchObject({ status: 'unknown', code: 'operation-outcome-unknown', replayed: true });
      const exhausted = await apiB.command({ requestId: 'msg_after_takeover', command: 'message', payload: { sessionId: 'sess_owner', goalId: 'goal_owner', text: 'must not send' } });
      expect(exhausted.body.receipt).toMatchObject({ status: 'rejected', code: 'model-grant-budget' });
      expect(fixture.requests).toHaveLength(1);

      process.kill(a.child.pid!, 'SIGCONT');
      stopped = true;
      const staleCommand = await apiA.command({ requestId: 'after_takeover', command: 'goal.set', payload: { sessionId: 'sess_owner', goalId: 'goal_late', text: 'must not write' } });
      expect(staleCommand.status).toBe(409);
      expect(['workspace-owned', 'operation-canceled']).toContain(staleCommand.body.code);
      fixture.release();
      const late = await messageA;
      expect(late.status).toBe(409);
      expect(late.body.code).toBe('workspace-owned');
      // The old process neither sent the second round nor overwrote the unknown receipt.
      expect(fixture.requests).toHaveLength(1);
      const verify = new Database(join(stateDir, 'harness.sqlite'), { readonly: true });
      try {
        expect(verify.prepare('SELECT status FROM harness_operations WHERE request_id=?').get('msg_owner')).toEqual({ status: 'unknown' });
      } finally { verify.close(); }
      // A closing after losing ownership must not clear B's live lease.
      await a.stop();
      const afterA = new Database(join(stateDir, 'harness.sqlite'), { readonly: true });
      try {
        expect(afterA.prepare('SELECT owner_boot, owner_status FROM harness_workspaces WHERE workspace_id=?').get(workspaceId)).toEqual({ owner_boot: ownerB, owner_status: 'active' });
      } finally { afterA.close(); }
    } finally {
      if (!stopped && a.child.pid) { try { process.kill(a.child.pid, 'SIGCONT'); } catch { /* gone */ } }
      await a.stop().catch(() => undefined);
      await b?.stop().catch(() => undefined);
      await fixture.close();
    }
  }, 60_000);
});
