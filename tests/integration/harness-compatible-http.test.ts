import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { client, createWorkspace, pair, runCli, serve, tempDir } from '../harness/helpers.js';

type Recorded = { url: string; authorization: string | undefined; body: Record<string, unknown> };

type FakeBehaviour = (request: Recorded, index: number, respond: (status: number, body: unknown, headers?: Record<string, string>) => void) => void;

function startCompatible(behaviour: FakeBehaviour): Promise<{ url: string; requests: Recorded[]; close: () => Promise<void>; server: Server }> {
  const requests: Recorded[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let raw = '';
    request.on('data', chunk => { raw += String(chunk); });
    request.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>;
      const recorded = { url: request.url ?? '', authorization: request.headers.authorization, body };
      requests.push(recorded);
      behaviour(recorded, requests.length - 1, (status, payload, headers = {}) => {
        response.writeHead(status, { 'content-type': 'application/json', ...headers });
        response.end(JSON.stringify(payload));
      });
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ url: `http://127.0.0.1:${port}/v1`, requests, server, close: () => new Promise(r => server.close(() => r())) });
    });
  });
}

const completion = (message: Record<string, unknown>) => ({ id: 'cmpl-1', choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] });

describe('compatible provider through the independent harness', () => {
  const cleanup: Array<() => Promise<void>> = [];
  afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

  async function configuredHarness(endpoint: string, stateDir: string, workspaceId: string, overrides: Record<string, unknown> = {}) {
    const dir = tempDir('harness-provider-cfg-');
    const keyFile = join(dir, 'key.txt');
    writeFileSync(keyFile, 'sk-test-sentinel-0123456789\n', { mode: 0o600 });
    const configFile = join(dir, 'provider.json');
    writeFileSync(configFile, JSON.stringify({
      baseURL: endpoint,
      model: 'fixture-model-1',
      keyRef: 'key.txt',
      allowModelNetwork: true,
      disclosureGrant: {
        grantId: 'grant_provider_1',
        workspaceId, sessionId: 'sess_provider', endpoint, model: 'fixture-model-1',
        dataCategories: ['goal', 'message', 'history', 'status'], maxRequests: 8,
        expiresAt: '2099-01-01T00:00:00.000Z',
        ...(overrides.grant ?? {}),
      },
      ...(overrides.config ?? {}),
    }), { mode: 0o600 });
    const server = await serve(stateDir, workspaceId, 'pair-code-6666666666', ['--provider-config', configFile]);
    cleanup.push(server.stop);
    return { server, configFile };
  }

  it('runs two model rounds with agent_get_status and the paired tool result', async () => {
    const fixture = await startCompatible((request, index, respond) => {
      if (index === 0) {
        respond(200, completion({
          role: 'assistant', content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'agent_get_status', arguments: '{}' } }],
        }));
      } else {
        respond(200, completion({ role: 'assistant', content: 'The workspace is idle.' }));
      }
    });
    cleanup.push(fixture.close);
    const stateDir = tempDir('harness-provider-');
    const workspaceId = await createWorkspace(stateDir);
    const { server } = await configuredHarness(fixture.url, stateDir, workspaceId);
    cleanup.push(server.stop);

    const api = client(server.url, await pair(server.url, 'pair-code-6666666666'));
    expect((await api.command({ requestId: 'p0', command: 'session.open', payload: { sessionId: 'sess_provider' } })).body.receipt).toMatchObject({ status: 'completed' });
    expect((await api.command({ requestId: 'p1', command: 'goal.set', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'Check status' } })).body.receipt).toMatchObject({ status: 'completed' });
    const message = await api.command({ requestId: 'p2', command: 'message', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'what is the status?' } });
    expect(message.body.receipt).toMatchObject({ status: 'completed', result: { state: 'completed', text: 'The workspace is idle.', goalRevision: 1 } });

    expect(fixture.requests).toHaveLength(2);
    for (const request of fixture.requests) {
      expect(request.url).toBe('/v1/chat/completions');
      expect(request.authorization).toBe('Bearer sk-test-sentinel-0123456789');
      expect(request.body.model).toBe('fixture-model-1');
      const tools = request.body.tools as Array<{ type: string; function: { name: string; parameters: unknown } }>;
      expect(tools).toHaveLength(1);
      expect(tools[0]).toEqual({
        type: 'function',
        function: { name: 'agent_get_status', description: expect.any(String), parameters: { type: 'object', properties: {}, additionalProperties: false } },
      });
      expect(JSON.stringify(request.body)).not.toContain('agent.get_status');
    }
    const second = fixture.requests[1]!.body.messages as Array<Record<string, unknown>>;
    const assistantCall = second.find(entry => Array.isArray(entry.tool_calls));
    const toolResult = second.find(entry => entry.role === 'tool');
    expect(assistantCall).toMatchObject({ role: 'assistant', tool_calls: [{ id: 'call_1', function: { name: 'agent_get_status' } }] });
    expect(toolResult).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
    expect(String(toolResult!.content)).toContain('isolation-backend-unavailable');

    // Receipt replay does not call the fixture again.
    const replay = await api.command({ requestId: 'p2', command: 'message', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'what is the status?' } });
    expect(replay.body.receipt).toMatchObject({ replayed: true, status: 'completed' });
    expect(fixture.requests).toHaveLength(2);
    expect(server.stderr()).not.toContain('sk-test-sentinel-0123456789');

    // A second real process on the same database replays the completed message receipt
    // without contacting the compatible endpoint again.
    await server.stop();
    const restarted = await configuredHarness(fixture.url, stateDir, workspaceId);
    const restartedApi = client(restarted.server.url, await pair(restarted.server.url, 'pair-code-6666666666'));
    const durableReplay = await restartedApi.command({ requestId: 'p2', command: 'message', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'what is the status?' } });
    expect(durableReplay.body.receipt).toMatchObject({ replayed: true, status: 'completed', result: { state: 'completed', goalRevision: 1 } });
    expect(JSON.stringify(durableReplay.body)).not.toContain('The workspace is idle.');
    expect(fixture.requests).toHaveLength(2);
  }, 90_000);

  it('sends zero requests without explicit grants and stops after mid-run revocation', async () => {
    let releaseFirst: ((status: number, body: unknown) => void) | undefined;
    const fixture = await startCompatible((_request, index, respond) => {
      if (index === 0) {
        // Hold the first response until after the pause fence is persisted.
        releaseFirst = respond;
      } else {
        respond(200, completion({ role: 'assistant', content: 'unexpected second call' }));
      }
    });
    cleanup.push(fixture.close);
    const stateDir = tempDir('harness-provider-');
    const workspaceId = await createWorkspace(stateDir);

    // No grant network: allowModelNetwork=false must fail before transport.
    const noNetwork = await configuredHarness(fixture.url, stateDir, workspaceId, { config: { allowModelNetwork: false } });
    let api = client(noNetwork.server.url, await pair(noNetwork.server.url, 'pair-code-6666666666'));
    await api.command({ requestId: 'n0', command: 'session.open', payload: { sessionId: 'sess_provider' } });
    await api.command({ requestId: 'n1', command: 'goal.set', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'Check status' } });
    const blocked = await api.command({ requestId: 'n2', command: 'message', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'go' } });
    expect(blocked.body.receipt).toMatchObject({ status: 'rejected', code: 'model-network-disabled' });
    await noNetwork.server.stop();
    expect(fixture.requests).toHaveLength(0);

    // Grant scoped to another workspace also fails before transport.
    const wrongScope = await configuredHarness(fixture.url, stateDir, workspaceId, { grant: { grantId: 'grant_wrong_scope', workspaceId: 'ws_000000000000000000000000' } });
    api = client(wrongScope.server.url, await pair(wrongScope.server.url, 'pair-code-6666666666'));
    await api.command({ requestId: 'w0', command: 'session.open', payload: { sessionId: 'sess_provider' } });
    await api.command({ requestId: 'w1', command: 'goal.set', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'Check status' } });
    const outOfScope = await api.command({ requestId: 'w2', command: 'message', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'go' } });
    expect(outOfScope.body.receipt).toMatchObject({ status: 'rejected', code: 'model-grant-scope' });
    await wrongScope.server.stop();
    expect(fixture.requests).toHaveLength(0);

    // Revocation in the middle: pause fences the goal after round 1; round 2 must not be requested.
    const granted = await configuredHarness(fixture.url, stateDir, workspaceId);
    api = client(granted.server.url, await pair(granted.server.url, 'pair-code-6666666666'));
    await api.command({ requestId: 'g0', command: 'session.open', payload: { sessionId: 'sess_provider' } });
    await api.command({ requestId: 'g1', command: 'goal.set', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'Check status' } });
    const pending = api.command({ requestId: 'g2', command: 'message', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'go' } });
    for (let i = 0; i < 200 && fixture.requests.length < 1; i++) await new Promise(r => setTimeout(r, 25));
    expect(releaseFirst).toBeTypeOf('function');
    const pause = await api.command({ requestId: 'g3', command: 'pause', payload: { sessionId: 'sess_provider', goalId: 'goal_provider' } });
    expect(pause.body.receipt).toMatchObject({ status: 'completed' });
    releaseFirst!(200, completion({ role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'agent_get_status', arguments: '{}' } }] }));
    const result = await pending;
    expect(['operation-fenced', 'operation-canceled']).toContain((result.body.receipt as { code?: string }).code);
    await new Promise(r => setTimeout(r, 300));
    expect(fixture.requests).toHaveLength(1);
  }, 90_000);

  it('bounds shutdown while a provider round is stalled and closes SSE', async () => {
    let release: ((status: number, body: unknown) => void) | undefined;
    const fixture = await startCompatible((_request, _index, respond) => { release = respond; });
    cleanup.push(fixture.close);
    const stateDir = tempDir('harness-provider-');
    const workspaceId = await createWorkspace(stateDir);
    const { server } = await configuredHarness(fixture.url, stateDir, workspaceId);
    const token = await pair(server.url, 'pair-code-6666666666');
    const api = client(server.url, token);
    const stream = await fetch(`${server.url}/api/agent/v1/events?after=0`, { headers: { authorization: `Bearer ${token}` } });
    const reader = stream.body!.getReader();
    await api.command({ requestId: 'b0', command: 'session.open', payload: { sessionId: 'sess_provider' } });
    await api.command({ requestId: 'b1', command: 'goal.set', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'goal' } });
    const pending = api.command({ requestId: 'b2', command: 'message', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'hold' } });
    for (let i = 0; i < 200 && fixture.requests.length < 1; i++) await new Promise(r => setTimeout(r, 25));
    expect(release).toBeTypeOf('function');
    const shutdown = await api.command({ requestId: 'b3', command: 'shutdown', payload: {} });
    expect(shutdown.body.receipt).toMatchObject({ status: 'completed', replayed: false });
    await expect(server.exited).resolves.toBe(0);
    const terminal = server.stdout().trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>).find(line => line.event === 'shutdown');
    expect(terminal).toEqual({ event: 'shutdown', clean: true });
    const ended = await reader.read();
    expect(ended.done).toBe(true);
    release!(200, completion({ role: 'assistant', content: 'late' }));
    const late = await pending;
    expect(late.body.receipt).toMatchObject({ status: 'rejected' });
    await server.stop();
  }, 90_000);

  it('drops prior history when the goal revision or generation changes', async () => {
    const fixture = await startCompatible((_request, index, respond) => {
      respond(200, completion({ role: 'assistant', content: index === 0 ? 'HISTORY_SENTINEL_FIRST' : 'second answer' }));
    });
    cleanup.push(fixture.close);
    const stateDir = tempDir('harness-provider-');
    const workspaceId = await createWorkspace(stateDir);
    const { server } = await configuredHarness(fixture.url, stateDir, workspaceId);
    cleanup.push(server.stop);
    const api = client(server.url, await pair(server.url, 'pair-code-6666666666'));
    await api.command({ requestId: 'h0', command: 'session.open', payload: { sessionId: 'sess_provider' } });
    await api.command({ requestId: 'h1', command: 'goal.set', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'first goal' } });
    expect((await api.command({ requestId: 'h2', command: 'message', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'first message' } })).body.receipt).toMatchObject({ status: 'completed' });
    expect((await api.command({ requestId: 'h3', command: 'goal.revise', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'second goal' }, expectedRevision: 1 })).body.receipt).toMatchObject({ status: 'completed', result: { revision: 2, generation: 2 } });
    expect((await api.command({ requestId: 'h4', command: 'message', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'second message' } })).body.receipt).toMatchObject({ status: 'completed' });
    const secondRequest = JSON.stringify(fixture.requests[1]!.body.messages);
    expect(secondRequest).toContain('second message');
    expect(secondRequest).not.toContain('HISTORY_SENTINEL_FIRST');
    expect(secondRequest).not.toContain('first message');
  }, 90_000);

  it('does not cancel an in-flight request on an invalid revision or foreign session', async () => {
    let releaseFirst: ((status: number, body: unknown) => void) | undefined;
    const fixture = await startCompatible((_request, index, respond) => {
      if (index === 0) { releaseFirst = respond; return; }
      respond(200, completion({ role: 'assistant', content: 'still completed' }));
    });
    cleanup.push(fixture.close);
    const stateDir = tempDir('harness-provider-');
    const workspaceId = await createWorkspace(stateDir);
    const { server } = await configuredHarness(fixture.url, stateDir, workspaceId);
    cleanup.push(server.stop);
    const api = client(server.url, await pair(server.url, 'pair-code-6666666666'));
    await api.command({ requestId: 'i0', command: 'session.open', payload: { sessionId: 'sess_provider' } });
    await api.command({ requestId: 'i1', command: 'goal.set', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'keep me' } });
    const pending = api.command({ requestId: 'i2', command: 'message', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'go' } });
    for (let i = 0; i < 200 && fixture.requests.length < 1; i++) await new Promise(r => setTimeout(r, 25));
    expect(releaseFirst).toBeTypeOf('function');
    const stale = await api.command({ requestId: 'i3', command: 'goal.revise', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'v2' }, expectedRevision: 999 });
    expect(stale.body.receipt).toMatchObject({ status: 'rejected', code: 'goal-revision-conflict' });
    const foreign = await api.command({ requestId: 'i4', command: 'goal.revise', payload: { sessionId: 'sess_provider', goalId: 'goal_missing', text: 'v2' }, expectedRevision: 1 });
    expect(foreign.body.receipt).toMatchObject({ status: 'rejected', code: 'goal-revision-conflict' });
    releaseFirst!(200, completion({ role: 'assistant', content: null, tool_calls: [{ id: 'call_ok', type: 'function', function: { name: 'agent_get_status', arguments: '{}' } }] }));
    const result = await pending;
    expect(result.body.receipt).toMatchObject({ status: 'completed', result: { state: 'completed', text: 'still completed' } });
    expect(fixture.requests).toHaveLength(2);
  }, 90_000);

  it('persists only hashed semantics and allow-listed receipts, never the prompt or answer', async () => {
    const promptSentinel = 'MESSAGE_SENTINEL_71b3f0';
    const goalSentinel = 'GOAL_SENTINEL_71b3f0';
    const answerSentinel = 'ASSISTANT_SENTINEL_71b3f0';
    const fixture = await startCompatible((_request, _index, respond) => {
      respond(200, completion({ role: 'assistant', content: answerSentinel }));
    });
    cleanup.push(fixture.close);
    const stateDir = tempDir('harness-provider-');
    const workspaceId = await createWorkspace(stateDir);
    const { server } = await configuredHarness(fixture.url, stateDir, workspaceId);
    cleanup.push(server.stop);
    const api = client(server.url, await pair(server.url, 'pair-code-6666666666'));
    await api.command({ requestId: 'd0', command: 'session.open', payload: { sessionId: 'sess_provider' } });
    await api.command({ requestId: 'd1', command: 'goal.set', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: goalSentinel } });
    const first = await api.command({ requestId: 'd2', command: 'message', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: promptSentinel } });
    expect(first.body.receipt).toMatchObject({ status: 'completed', result: { text: answerSentinel } });

    const replay = await api.command({ requestId: 'd2', command: 'message', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: promptSentinel } });
    expect(replay.body.receipt).toMatchObject({ replayed: true, status: 'completed', result: { state: 'completed', goalRevision: 1 } });
    expect(JSON.stringify(replay.body)).not.toContain(answerSentinel);
    expect(JSON.stringify(replay.body)).not.toContain(promptSentinel);
    const operation = await api.get('/api/agent/v1/operations/d2?sessionId=sess_provider');
    expect(operation.body.operation).toEqual({ requestId: 'd2', command: 'message', status: 'completed', sessionId: 'sess_provider' });
    expect(JSON.stringify(operation.body)).not.toContain(answerSentinel);

    const dbPath = join(stateDir, 'harness.sqlite');
    const db = new Database(dbPath, { readonly: true });
    try {
      const row = db.prepare('SELECT request_hash, result_json FROM harness_operations WHERE request_id=?').get('d2') as { request_hash: string; result_json: string };
      expect(row.request_hash).toMatch(/^[a-f0-9]{64}$/);
      expect(row.request_hash).not.toContain(promptSentinel);
      expect(row.request_hash).not.toContain(goalSentinel);
      expect(row.result_json).not.toContain(answerSentinel);
      expect(row.result_json).not.toContain(promptSentinel);
      const eventText = (db.prepare('SELECT payload_json FROM harness_events').all() as { payload_json: string }[]).map(row => row.payload_json).join('\n');
      expect(eventText).not.toContain(answerSentinel);
      expect(eventText).not.toContain(promptSentinel);
      const goal = db.prepare('SELECT text FROM harness_goals WHERE goal_id=?').get('goal_provider') as { text: string };
      // Goal text is the one deliberately durable target field.
      expect(goal.text).toBe(goalSentinel);
    } finally { db.close(); }
    for (const file of [dbPath, `${dbPath}-wal`]) {
      if (!existsSync(file)) continue;
      const bytes = readFileSync(file).toString('utf8');
      expect(bytes).not.toContain(promptSentinel);
      expect(bytes).not.toContain(answerSentinel);
    }
    expect(server.stderr()).not.toContain(answerSentinel);
    expect(server.stderr()).not.toContain(promptSentinel);
  }, 90_000);

  it('authorizes the actual assembled categories and filters status to one session', async () => {
    let messageSentinelSeen = false;
    const fixture = await startCompatible((request, _index, respond) => {
      const messages = request.body.messages as Array<{ content?: unknown }>;
      const all = JSON.stringify(messages);
      messageSentinelSeen ||= all.includes('SESSION_A_MARKER');
      if (!all.includes('"role":"tool"')) {
        respond(200, completion({ role: 'assistant', content: null, tool_calls: [{ id: 'call_status', type: 'function', function: { name: 'agent_get_status', arguments: '{}' } }] }));
      } else {
        respond(200, completion({ role: 'assistant', content: 'done' }));
      }
    });
    cleanup.push(fixture.close);
    const stateDir = tempDir('harness-provider-');
    const workspaceId = await createWorkspace(stateDir);
    const { server } = await configuredHarness(fixture.url, stateDir, workspaceId);
    cleanup.push(server.stop);
    const api = client(server.url, await pair(server.url, 'pair-code-6666666666'));
    await api.command({ requestId: 's0', command: 'session.open', payload: { sessionId: 'sess_provider' } });
    await api.command({ requestId: 's1', command: 'goal.set', payload: { sessionId: 'sess_provider', goalId: 'goal_a', text: 'SESSION_A_MARKER goal' } });
    await api.command({ requestId: 's2', command: 'session.open', payload: { sessionId: 'sess_other' } });
    await api.command({ requestId: 's3', command: 'goal.set', payload: { sessionId: 'sess_other', goalId: 'goal_b', text: 'SESSION_B_MARKER must not leak' } });
    const message = await api.command({ requestId: 's4', command: 'message', payload: { sessionId: 'sess_provider', goalId: 'goal_a', text: 'SESSION_A_MARKER message' } });
    expect(message.body.receipt).toMatchObject({ status: 'completed' });
    expect(messageSentinelSeen).toBe(true);
    const first = JSON.stringify(fixture.requests[0]!.body);
    expect(first).not.toContain('SESSION_B_MARKER');
    expect(first).not.toContain('sess_other');
    const toolResult = (fixture.requests[1]!.body.messages as Array<Record<string, unknown>>).find(entry => entry.role === 'tool');
    const toolText = JSON.stringify(toolResult);
    expect(toolText).toContain('sess_provider');
    expect(toolText).toContain('goal_a');
    expect(toolText).not.toContain('sess_other');
    expect(toolText).not.toContain('goal_b');
    expect(toolText).not.toContain('SESSION_B_MARKER');

    // Missing `message` category: no target bytes leave, zero transport calls.
    await server.stop();
    const noMessage = await configuredHarness(fixture.url, stateDir, workspaceId, { grant: { grantId: 'grant_no_message', dataCategories: ['goal', 'status'] } });
    const noMessageApi = client(noMessage.server.url, await pair(noMessage.server.url, 'pair-code-6666666666'));
    await noMessageApi.command({ requestId: 'nm0', command: 'session.open', payload: { sessionId: 'sess_provider' } });
    await noMessageApi.command({ requestId: 'nm1', command: 'goal.set', payload: { sessionId: 'sess_provider', goalId: 'goal_nm', text: 'goal' } });
    const blocked = await noMessageApi.command({ requestId: 'nm2', command: 'message', payload: { sessionId: 'sess_provider', goalId: 'goal_nm', text: 'must not leave' } });
    expect(blocked.body.receipt).toMatchObject({ status: 'rejected', code: 'model-grant-categories' });
    expect(fixture.requests).toHaveLength(2);
    await noMessage.server.stop();

    // Missing `status` category: the first round may already be sent, but no second round.
    const noStatus = await configuredHarness(fixture.url, stateDir, workspaceId, { grant: { grantId: 'grant_no_status', dataCategories: ['goal', 'message', 'history'] } });
    const noStatusApi = client(noStatus.server.url, await pair(noStatus.server.url, 'pair-code-6666666666'));
    await noStatusApi.command({ requestId: 'ns0', command: 'session.open', payload: { sessionId: 'sess_provider' } });
    await noStatusApi.command({ requestId: 'ns1', command: 'goal.set', payload: { sessionId: 'sess_provider', goalId: 'goal_ns', text: 'goal' } });
    const noSecond = await noStatusApi.command({ requestId: 'ns2', command: 'message', payload: { sessionId: 'sess_provider', goalId: 'goal_ns', text: 'first may leave' } });
    expect(noSecond.body.receipt).toMatchObject({ status: 'rejected', code: 'model-grant-categories' });
    // The first request of this phase was sent, but the tool-result round was not.
    expect(fixture.requests).toHaveLength(3);
    await noStatus.server.stop();

    // Missing `history` category: the fresh first message is allowed, a later message with
    // prior assistant/tool material must fail before transport.
    const noHistory = await configuredHarness(fixture.url, stateDir, workspaceId, { grant: { grantId: 'grant_no_history', sessionId: 'sess_history', dataCategories: ['goal', 'message', 'status'] } });
    const noHistoryApi = client(noHistory.server.url, await pair(noHistory.server.url, 'pair-code-6666666666'));
    await noHistoryApi.command({ requestId: 'nh0', command: 'session.open', payload: { sessionId: 'sess_history' } });
    await noHistoryApi.command({ requestId: 'nh1', command: 'goal.set', payload: { sessionId: 'sess_history', goalId: 'goal_history', text: 'goal' } });
    const fresh = await noHistoryApi.command({ requestId: 'nh2', command: 'message', payload: { sessionId: 'sess_history', goalId: 'goal_history', text: 'first' } });
    expect(fresh.body.receipt).toMatchObject({ status: 'completed' });
    expect(fixture.requests).toHaveLength(5);
    const historyBlocked = await noHistoryApi.command({ requestId: 'nh3', command: 'message', payload: { sessionId: 'sess_history', goalId: 'goal_history', text: 'second' } });
    expect(historyBlocked.body.receipt).toMatchObject({ status: 'rejected', code: 'model-grant-categories' });
    expect(fixture.requests).toHaveLength(5);
    await noHistory.server.stop();
  }, 90_000);

  it('uses the formal attach CLI to create the session/goal and receive the two-round answer', async () => {
    const fixture = await startCompatible((_request, index, respond) => {
      if (index === 0) {
        respond(200, completion({ role: 'assistant', content: null, tool_calls: [{ id: 'call_attach', type: 'function', function: { name: 'agent_get_status', arguments: '{}' } }] }));
      } else {
        respond(200, completion({ role: 'assistant', content: 'Attached status is idle.' }));
      }
    });
    cleanup.push(fixture.close);
    const stateDir = tempDir('harness-provider-');
    const workspaceId = await createWorkspace(stateDir);
    const { server } = await configuredHarness(fixture.url, stateDir, workspaceId);
    cleanup.push(server.stop);
    const codeFile = join(tempDir('hpair-'), 'pair.txt');
    writeFileSync(codeFile, 'pair-code-6666666666\n', { mode: 0o600 });
    const attached = await runCli(['attach', '--url', server.url, '--pair-code-file', codeFile,
      '--session', 'sess_provider', '--goal', 'Check status', '--message', 'what is the status?', '--exit']);
    expect(attached.code).toBe(0);
    expect(attached.stderr).toBe('');
    const lines = attached.stdout.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
    expect(lines.find(line => line.event === 'attached')).toMatchObject({ sessionId: 'sess_provider' });
    expect(lines.find(line => line.event === 'goal.set')).toMatchObject({ receipt: { status: 'completed' } });
    expect(lines.find(line => line.event === 'message')).toMatchObject({
      receipt: { status: 'completed', result: { state: 'completed', text: 'Attached status is idle.', goalRevision: 1 } },
    });
    expect(attached.stdout).not.toContain('pair-code-6666666666');
    expect(fixture.requests).toHaveLength(2);
    expect(fixture.requests[1]!.body.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', tool_call_id: 'call_attach' }),
    ]));
  }, 90_000);

  it('refuses redirects and fixed-codes provider failures without leaking bodies', async () => {
    const redirectFixture = await startCompatible((_request, _index, respond) => {
      respond(307, { error: 'move' }, { location: 'http://example.invalid/v1/chat/completions' });
    });
    cleanup.push(redirectFixture.close);
    const stateDir = tempDir('harness-provider-');
    const workspaceId = await createWorkspace(stateDir);
    const redirected = await configuredHarness(redirectFixture.url, stateDir, workspaceId, { grant: { grantId: 'grant_redirect' } });
    let api = client(redirected.server.url, await pair(redirected.server.url, 'pair-code-6666666666'));
    await api.command({ requestId: 'd0', command: 'session.open', payload: { sessionId: 'sess_provider' } });
    await api.command({ requestId: 'd1', command: 'goal.set', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'Check status' } });
    const redirect = await api.command({ requestId: 'd2', command: 'message', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'go' } });
    expect(redirect.body.receipt).toMatchObject({ status: 'rejected', code: 'model-redirect-refused' });
    expect(redirectFixture.requests).toHaveLength(1);
    await redirected.server.stop();

    const sentinel = 'PROVIDER_SECRET_SENTINEL_9d2c';
    const failingFixture = await startCompatible((_request, _index, respond) => { respond(500, { error: { message: sentinel }, key: sentinel }); });
    cleanup.push(failingFixture.close);
    const failing = await configuredHarness(failingFixture.url, stateDir, workspaceId, { grant: { grantId: 'grant_failing' } });
    api = client(failing.server.url, await pair(failing.server.url, 'pair-code-6666666666'));
    await api.command({ requestId: 'f0', command: 'session.open', payload: { sessionId: 'sess_provider' } });
    await api.command({ requestId: 'f1', command: 'goal.set', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'Check status' } });
    const failure = await api.command({ requestId: 'f2', command: 'message', payload: { sessionId: 'sess_provider', goalId: 'goal_provider', text: 'go' } });
    expect(failure.body.receipt).toMatchObject({ status: 'rejected', code: 'model-http-error' });
    expect(JSON.stringify(failure.body)).not.toContain(sentinel);
    expect(failing.server.stderr()).not.toContain(sentinel);
  }, 90_000);
});
