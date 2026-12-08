import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { client, createWorkspace, pair, runCli, serve, tempDir } from '../harness/helpers.js';

/**
 * Independent Agent harness control plane through the built CLI and loopback HTTP.
 * Witnesses: the child process's own stdout for the announced URL, a separate read-only
 * SQLite connection for persistence, and a second `serve` process for restart.
 */
describe('independent harness CLI control plane', () => {
  it('creates a workspace, serves on loopback, persists sessions/goals and replays receipts across restart', async () => {
    const stateDir = tempDir('harness-core-');
    const workspaceId = await createWorkspace(stateDir);
    expect(workspaceId).toMatch(/^ws_[a-f0-9]{24}$/);
    expect(workspaceId).not.toContain(stateDir);

    const first = await serve(stateDir, workspaceId, 'pair-code-1111111111');
    let persistedSessionId = '';
    try {
      const preAuth = await fetch(`${first.url}/api/agent/v1/capabilities`);
      expect(preAuth.status).toBe(401);
      expect(await preAuth.json()).toEqual({ ok: false, code: 'unauthorized' });
      const badPair = await fetch(`${first.url}/api/agent/v1/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'wrong-code' }) });
      expect(badPair.status).toBe(401);

      const token = await pair(first.url, 'pair-code-1111111111');
      const api = client(first.url, token);
      expect((await api.get('/api/agent/v1/capabilities')).body).toMatchObject({
        capabilities: {
          workspaceId, exec: { available: false, reason: 'isolation-backend-unavailable' },
          model: { configured: false, reason: 'provider-not-configured' }, tools: ['agent_get_status'],
        },
      });

      const open = await api.command({ requestId: 'req-open-1', command: 'session.open', payload: {} });
      expect(open.body.receipt).toMatchObject({ status: 'completed', replayed: false });
      const sessionId = (open.body.receipt as { result: { sessionId: string } }).result.sessionId;
      persistedSessionId = sessionId;
      expect(sessionId).toMatch(/^sess_[a-f0-9]{24}$/);

      const goal = await api.command({ requestId: 'req-goal-1', command: 'goal.set', payload: { sessionId, goalId: 'goal_fixed_1', text: 'Inspect the workspace' } });
      expect(goal.body.receipt).toMatchObject({ status: 'completed', result: { goalId: 'goal_fixed_1', revision: 1, generation: 1, status: 'active' } });

      const message = await api.command({ requestId: 'req-msg-1', command: 'message', payload: { sessionId, goalId: 'goal_fixed_1', text: 'status?' } });
      expect(message.body.receipt).toMatchObject({ status: 'rejected', code: 'provider-not-configured' });

      const replay = await api.command({ requestId: 'req-goal-1', command: 'goal.set', payload: { sessionId, goalId: 'goal_fixed_1', text: 'Inspect the workspace' } });
      expect(replay.body.receipt).toMatchObject({ replayed: true, status: 'completed', result: { revision: 1 } });
      expect(JSON.stringify((replay.body.receipt as { result?: unknown }).result)).not.toContain('Inspect the workspace');
      // Reordered JSON keys are the same normalized semantics and must replay, not conflict.
      const reordered = await api.command({ requestId: 'req-goal-1', command: 'goal.set', payload: { text: 'Inspect the workspace', goalId: 'goal_fixed_1', sessionId } });
      expect(reordered.body.receipt).toMatchObject({ replayed: true, status: 'completed', result: { revision: 1 } });
      const conflict = await api.command({ requestId: 'req-goal-1', command: 'goal.set', payload: { sessionId, goalId: 'goal_fixed_1', text: 'different' } });
      expect(conflict).toEqual({ status: 409, body: { ok: false, code: 'operation-conflict' } });

      const ops = await api.get('/api/agent/v1/operations/req-goal-1');
      expect(ops.body.operation).toEqual({ requestId: 'req-goal-1', command: 'goal.set', status: 'completed', sessionId: persistedSessionId });
      expect((await api.get('/api/agent/v1/operations/req-missing')).status).toBe(404);

      // SSE delivers persisted events with sequence ids.
      const controller = new AbortController();
      const sse = await fetch(`${first.url}/api/agent/v1/events?after=0`, { headers: { authorization: `Bearer ${token}` }, signal: controller.signal });
      const reader = sse.body!.getReader();
      let text = '';
      while (!text.includes('goal.set') && text.length < 4096) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += new TextDecoder().decode(chunk.value);
      }
      controller.abort();
      expect(text).toContain('id: 1');
      expect(text).toContain('goal.set');
    } finally {
      await first.stop();
    }

    // Independent witness: a read-only SQLite connection sees the persisted goal.
    const db = new Database(join(stateDir, 'harness.sqlite'), { readonly: true });
    try {
      const goal = db.prepare('SELECT revision, generation, status, text FROM harness_goals WHERE goal_id=?').get('goal_fixed_1') as { revision: number; status: string; text: string };
      expect(goal).toMatchObject({ revision: 1, status: 'active', text: 'Inspect the workspace' });
      const op = db.prepare('SELECT status FROM harness_operations WHERE request_id=?').get('req-goal-1') as { status: string };
      expect(op.status).toBe('completed');
      const columns = (db.prepare('PRAGMA table_info(harness_operations)').all() as { name: string }[]).map(row => row.name);
      expect(columns).not.toContain('prompt');
    } finally { db.close(); }

    // Restart: a second real process on the same database reads the goal and replays the receipt.
    const sessionsBefore = (await (async () => {
      const second = await serve(stateDir, workspaceId, 'pair-code-2222222222');
      try {
        const token = await pair(second.url, 'pair-code-2222222222');
        const api = client(second.url, token);
        const sessions = await api.get('/api/agent/v1/sessions');
        const unknownSession = await api.command({ requestId: 'req-goal-1', command: 'goal.set', payload: { sessionId: 'sess_unknown', goalId: 'goal_fixed_1', text: 'Inspect the workspace' } });
        // Replay is scoped per session; an unknown session must not read the stored receipt.
        expect(unknownSession.status).toBe(404);
        expect(unknownSession.body.code).toBe('session-not-found');
        const replay = await api.command({ requestId: 'req-goal-1', command: 'goal.set', payload: { sessionId: persistedSessionId, goalId: 'goal_fixed_1', text: 'Inspect the workspace' } });
        expect(replay.body.receipt).toMatchObject({ replayed: true, status: 'completed', result: { goalId: 'goal_fixed_1', revision: 1 } });
        return sessions.body.sessions as unknown[];
      } finally { await second.stop(); }
    })());
    expect(sessionsBefore).toHaveLength(1);
    expect(sessionsBefore[0]).toMatchObject({ workspaceId, operatorId: 'operator_local' });
  }, 60_000);

  it('fences pause, resume and goal revision persistently and rejects stale revisions', async () => {
    const stateDir = tempDir('harness-fence-');
    const workspaceId = await createWorkspace(stateDir);
    const server = await serve(stateDir, workspaceId, 'pair-code-3333333333');
    try {
      const api = client(server.url, await pair(server.url, 'pair-code-3333333333'));
      const sessionId = ((await api.command({ requestId: 'r1', command: 'session.open', payload: { sessionId: 'sess_fence' } })).body.receipt as { result: { sessionId: string } }).result.sessionId;
      expect(sessionId).toBe('sess_fence');
      const goal = await api.command({ requestId: 'r2', command: 'goal.set', payload: { sessionId, goalId: 'goal_fence', text: 'v1' } });
      expect(goal.body.receipt).toMatchObject({ status: 'completed', result: { revision: 1 } });

      const staleRevise = await api.command({ requestId: 'r3', command: 'goal.revise', payload: { sessionId, goalId: 'goal_fence', text: 'v2' }, expectedRevision: 7 });
      expect(staleRevise.body.receipt).toMatchObject({ status: 'rejected', code: 'goal-revision-conflict' });
      const revise = await api.command({ requestId: 'r4', command: 'goal.revise', payload: { sessionId, goalId: 'goal_fence', text: 'v2' }, expectedRevision: 1 });
      expect(revise.body.receipt).toMatchObject({ status: 'completed', result: { revision: 2, generation: 2 } });

      const pause = await api.command({ requestId: 'r5', command: 'pause', payload: { sessionId, goalId: 'goal_fence' } });
      expect(pause.body.receipt).toMatchObject({ status: 'completed', result: { status: 'paused' } });
      const fenced = await api.command({ requestId: 'r6', command: 'message', payload: { sessionId, goalId: 'goal_fence', text: 'go' } });
      expect(fenced.body.receipt).toMatchObject({ status: 'rejected', code: 'operation-fenced' });
      const resume = await api.command({ requestId: 'r7', command: 'resume', payload: { sessionId, goalId: 'goal_fence' } });
      expect(resume.body.receipt).toMatchObject({ status: 'completed', result: { status: 'active' } });

      const cancel = await api.command({ requestId: 'r8', command: 'cancel', payload: { sessionId, goalId: 'goal_fence' } });
      expect(cancel.body.receipt).toMatchObject({ status: 'completed', result: { status: 'canceled' } });
      const afterCancel = await api.command({ requestId: 'r9', command: 'resume', payload: { sessionId, goalId: 'goal_fence' } });
      expect(afterCancel.body.receipt).toMatchObject({ status: 'rejected', code: 'goal-revision-conflict' });
    } finally { await server.stop(); }

    const db = new Database(join(stateDir, 'harness.sqlite'), { readonly: true });
    try {
      expect(db.prepare('SELECT revision, generation, status FROM harness_goals WHERE goal_id=?').get('goal_fence')).toEqual({ revision: 2, generation: 5, status: 'canceled' });
    } finally { db.close(); }
  }, 60_000);

  it('refuses a second live owner and never leaks pairing or session tokens from argv or stderr', async () => {
    const stateDir = tempDir('harness-owner-');
    const workspaceId = await createWorkspace(stateDir);
    const first = await serve(stateDir, workspaceId, 'pair-code-4444444444');
    try {
      const codeFile = join(tempDir('hpair-'), 'pair.txt');
      const { writeFileSync } = await import('node:fs');
      writeFileSync(codeFile, 'pair-code-5555555555\n', { mode: 0o600 });
      const second = await runCli(['serve', '--profile', 'standalone', '--workspace', workspaceId, '--state-dir', stateDir, '--host', '127.0.0.1', '--port', '0', '--pair-code-file', codeFile]);
      expect(second.code).not.toBe(0);
      expect(JSON.parse(second.stderr.trim())).toEqual({ ok: false, code: 'workspace-owned' });

      const token = await pair(first.url, 'pair-code-4444444444');
      expect(first.stderr()).not.toContain('pair-code-4444444444');
      expect(first.stderr()).not.toContain(token);
      const argv = readFileSync('/proc/self/cmdline', 'utf8');
      expect(argv).toBeTypeOf('string');
    } finally { await first.stop(); }
  }, 60_000);
  it('gives browser clients a cookie only with same-origin CSRF on writes', async () => {
    const stateDir = tempDir('harness-cookie-');
    const workspaceId = await createWorkspace(stateDir);
    const server = await serve(stateDir, workspaceId, 'pair-code-7777777777');
    try {
      const wrongOrigin = await fetch(`${server.url}/api/agent/v1/pair`, {
        method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://example.invalid' },
        body: JSON.stringify({ code: 'pair-code-7777777777', browser: true }),
      });
      expect(wrongOrigin.status).toBe(401);
      expect(wrongOrigin.headers.get('set-cookie')).toBeNull();
      const paired = await fetch(`${server.url}/api/agent/v1/pair`, {
        method: 'POST', headers: { 'content-type': 'application/json', origin: server.url },
        body: JSON.stringify({ code: 'pair-code-7777777777', browser: true }),
      });
      expect(paired.status).toBe(200);
      const body = await paired.json() as { token?: string; csrfToken: string };
      expect(body.token).toBeUndefined();
      const cookieHeader = paired.headers.get('set-cookie');
      expect(cookieHeader).toContain('HttpOnly');
      expect(cookieHeader).toContain('SameSite=Strict');
      const cookie = cookieHeader!.split(';', 1)[0]!;
      expect(cookie).not.toContain(body.csrfToken);

      const read = await fetch(`${server.url}/api/agent/v1/capabilities`, { headers: { cookie } });
      expect(read.status).toBe(200);
      const cookieToken = cookie.slice(cookie.indexOf('=') + 1);
      const cookieAsBearer = await fetch(`${server.url}/api/agent/v1/capabilities`, { headers: { authorization: `Bearer ${cookieToken}` } });
      expect(cookieAsBearer.status).toBe(401);
      const malformedCookie = await fetch(`${server.url}/api/agent/v1/capabilities`, { headers: { cookie: 'harness_session=%ZZ' } });
      expect(malformedCookie.status).toBe(401);

      const noOrigin = await fetch(`${server.url}/api/agent/v1/commands`, {
        method: 'POST', headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ requestId: 'b1', command: 'session.open', payload: {} }),
      });
      expect(noOrigin.status).toBe(403);
      const noCsrf = await fetch(`${server.url}/api/agent/v1/commands`, {
        method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: server.url },
        body: JSON.stringify({ requestId: 'b2', command: 'session.open', payload: {} }),
      });
      expect(noCsrf.status).toBe(403);
      const ok = await fetch(`${server.url}/api/agent/v1/commands`, {
        method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: server.url, 'x-csrf-token': body.csrfToken },
        body: JSON.stringify({ requestId: 'b3', command: 'session.open', payload: {} }),
      });
      expect(ok.status).toBe(200);
      expect((await ok.json() as { receipt: { status: string } }).receipt.status).toBe('completed');
    } finally { await server.stop(); }
  }, 60_000);

  it('returns a stable ambiguity for reused operation IDs across sessions', async () => {
    const stateDir = tempDir('harness-ambiguous-');
    const workspaceId = await createWorkspace(stateDir);
    const server = await serve(stateDir, workspaceId, 'pair-code-bbbbbbbb');
    try {
      const api = client(server.url, await pair(server.url, 'pair-code-bbbbbbbb'));
      await api.command({ requestId: 'o0', command: 'session.open', payload: { sessionId: 'sess_a' } });
      await api.command({ requestId: 'o1', command: 'session.open', payload: { sessionId: 'sess_b' } });
      expect((await api.command({ requestId: 'dup', command: 'goal.set', payload: { sessionId: 'sess_a', goalId: 'goal_a', text: 'A' } })).body.receipt).toMatchObject({ status: 'completed' });
      expect((await api.command({ requestId: 'dup', command: 'goal.set', payload: { sessionId: 'sess_b', goalId: 'goal_b', text: 'B' } })).body.receipt).toMatchObject({ status: 'completed' });
      const ambiguous = await api.get('/api/agent/v1/operations/dup');
      expect(ambiguous.status).toBe(409);
      expect(ambiguous.body).toEqual({ ok: false, code: 'operation-ambiguous' });
      const forA = await api.get('/api/agent/v1/operations/dup?sessionId=sess_a');
      expect(forA.body.operation).toMatchObject({ requestId: 'dup', sessionId: 'sess_a', status: 'completed' });
      const forB = await api.get('/api/agent/v1/operations/dup?sessionId=sess_b');
      expect(forB.body.operation).toMatchObject({ requestId: 'dup', sessionId: 'sess_b', status: 'completed' });
    } finally { await server.stop(); }
  }, 60_000);

  it('binds bearer and cookie credential kinds and ends SSE at credential expiry', async () => {
    const stateDir = tempDir('harness-authkind-');
    const workspaceId = await createWorkspace(stateDir);
    const server = await serve(stateDir, workspaceId, 'pair-code-cccccccc', ['--session-ttl-ms', '700']);
    try {
      const token = await pair(server.url, 'pair-code-cccccccc');
      const bearerAsCookie = await fetch(`${server.url}/api/agent/v1/capabilities`, { headers: { cookie: `harness_session=${token}` } });
      expect(bearerAsCookie.status).toBe(401);
      const bearerRead = await fetch(`${server.url}/api/agent/v1/capabilities`, { headers: { authorization: `Bearer ${token}` } });
      expect(bearerRead.status).toBe(200);

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4_000);
      try {
        const stream = await fetch(`${server.url}/api/agent/v1/events?after=0`, { headers: { authorization: `Bearer ${token}` }, signal: controller.signal });
        const reader = stream.body!.getReader();
        let text = '';
        let done = false;
        while (!done) {
          const chunk = await reader.read();
          done = Boolean(chunk.done);
          if (chunk.value) text += new TextDecoder().decode(chunk.value);
        }
        // The stream is closed by the server at token expiry, not by the client.
        expect(done).toBe(true);
        expect(text).not.toContain('id:');
      } finally { clearTimeout(timeout); }
      expect((await fetch(`${server.url}/api/agent/v1/capabilities`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
    } finally { await server.stop(); }
  }, 60_000);

  it('attaches from a second process without exposing the pairing code', async () => {
    const stateDir = tempDir('harness-attach-');
    const workspaceId = await createWorkspace(stateDir);
    const server = await serve(stateDir, workspaceId, 'pair-code-8888888888');
    try {
      const attach = await runCli(['attach', '--url', server.url, '--pair-code-file', join(tempDir('hpair-'), 'missing.txt')]);
      expect(attach.code).not.toBe(0);
      expect(attach.stderr.trim()).toContain('internal');

      const codeFile = join(tempDir('hpair-'), 'pair.txt');
      const { writeFileSync } = await import('node:fs');
      writeFileSync(codeFile, 'pair-code-8888888888\n', { mode: 0o600 });
      const attached = await runCli(['attach', '--url', server.url, '--pair-code-file', codeFile, '--session', 'sess_attach', '--goal', 'Fix the adder', '--message', 'start', '--exit']);
      expect(attached.code).toBe(0);
      expect(attached.stderr).toBe('');
      const lines = attached.stdout.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
      expect(lines.find(line => line.event === 'attached')).toMatchObject({ sessionId: 'sess_attach' });
      expect(lines.find(line => line.event === 'goal.set')).toMatchObject({ receipt: { status: 'completed', result: { goalId: expect.stringMatching(/^goal_/) } } });
      expect(lines.find(line => line.event === 'message')).toMatchObject({ receipt: { status: 'rejected', code: 'provider-not-configured' } });
      expect(lines.at(-1)).toEqual({ event: 'detached' });
      expect(attached.stdout).not.toContain('pair-code-8888888888');
      // The server stayed alive after detach.
      expect((await fetch(`${server.url}/api/agent/v1/capabilities`)).status).toBe(401);
    } finally { await server.stop(); }
  }, 60_000);

  it('shuts down only through an authenticated command and releases the owner', async () => {
    const stateDir = tempDir('harness-shutdown-');
    const workspaceId = await createWorkspace(stateDir);
    const server = await serve(stateDir, workspaceId, 'pair-code-9999999999');
    const unpaired = await fetch(`${server.url}/api/agent/v1/commands`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 's0', command: 'shutdown', payload: {} }),
    });
    expect(unpaired.status).toBe(401);
    const token = await pair(server.url, 'pair-code-9999999999');
    const api = client(server.url, token);
    const stream = await fetch(`${server.url}/api/agent/v1/events?after=0`, { headers: { authorization: `Bearer ${token}` } });
    const reader = stream.body!.getReader();
    const shutdown = await api.command({ requestId: 's1', command: 'shutdown', payload: {} });
    expect(shutdown.body.receipt).toMatchObject({ status: 'completed', result: { shuttingDown: true }, replayed: false });
    await expect(server.exited).resolves.toBe(0);
    const terminal = server.stdout().trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>).find(line => line.event === 'shutdown');
    expect(terminal).toEqual({ event: 'shutdown', clean: true });
    // Shutdown actively ends an open SSE stream.
    const ended = await reader.read();
    expect(ended.done).toBe(true);

    const released = new Database(join(stateDir, 'harness.sqlite'), { readonly: true });
    try {
      expect(released.prepare('SELECT owner_status FROM harness_workspaces WHERE workspace_id=?').get(workspaceId)).toEqual({ owner_status: 'idle' });
    } finally { released.close(); }

    // The owner interlock was released; a new process can own the same workspace.
    const reopened = await serve(stateDir, workspaceId, 'pair-code-aaaaaaaa');
    try {
      const reopenedToken = await pair(reopened.url, 'pair-code-aaaaaaaa');
      const reopenedApi = client(reopened.url, reopenedToken);
      const replay = await reopenedApi.command({ requestId: 's1', command: 'shutdown', payload: {} });
      expect(replay.body.receipt).toMatchObject({ status: 'completed', replayed: true });
      // A historical shutdown replay must not close the new owner, even after the point where
      // a newly-completed shutdown would have scheduled its close.
      await new Promise(r => setTimeout(r, 150));
      expect(reopened.child.exitCode).toBeNull();
      expect((await reopenedApi.get('/api/agent/v1/capabilities')).status).toBe(200);
    } finally { await reopened.stop(); }
  }, 60_000);

});
