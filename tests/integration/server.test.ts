import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeClientBridge } from '../../src/bridge/fake/index.js';
import { createRuntime } from '../../src/execution/factory.js';
import { createControlServer } from '../../src/server/index.js';
import { ScriptedModelProvider } from '../../src/providers/scripted/index.js';
import { ManualClock, type BodyContext } from '../../src/contracts/index.js';
import { SparseVoxelWorld } from '../../src/motor/geometry.js';
import { SimulatedBody } from '../../src/fixtures/simulated-body.js';
import { SimulatedBodyAdapter } from '../../src/fixtures/body-adapter.js';

const openServers: Array<{ close: () => Promise<void> }> = [];

async function listen(server: ReturnType<typeof createControlServer>) {
  await server.listen({ port: 0, host: '127.0.0.1' });
  const address = server.server.address();
  if (!address || typeof address === 'string') throw new Error('server-address-unavailable');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const close = () => server.close();
  openServers.push({ close });
  return { baseUrl, close };
}

async function jsonResponse(response: Response) {
  return { status: response.status, body: await response.json() as Record<string, any> };
}

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, predicate: (body: string) => boolean) {
  const decoder = new TextDecoder();
  let body = '';
  // Bound the wait so a regression fails fast instead of hanging the suite.
  const deadline = Date.now() + 4000;
  while (!predicate(body) && Date.now() < deadline) {
    const chunk = await reader.read();
    if (chunk.done) break;
    body += decoder.decode(chunk.value, { stream: true });
  }
  return body + decoder.decode();
}

afterEach(async () => {
  while (openServers.length) await openServers.pop()!.close();
});

describe('control server offline integration', () => {
  it('runs goal set then message through HTTP and scripted tool call without dispatch for plain text', async () => {
    const bridge = new FakeClientBridge(12, { context: { accountId: 'http-task-fixture' } });
    const runtime = createRuntime({ bridge, provider: new ScriptedModelProvider([
      { stopReason: 'tool_calls', toolCalls: [{ id: 'plain-noop', name: 'observe_ui', arguments: '{}' }] },
      { stopReason: 'end_turn', text: 'done' },
    ]) });
    try {
      const server = createControlServer(runtime); const { baseUrl, close } = await listen(server);
      const post = (body: unknown) => fetch(`${baseUrl}/api/v1/commands`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const goal = await jsonResponse(await post({ requestId: 'http-goal', command: 'goal.set', payload: { goalId: 'http-task', text: 'inspect' } }));
      expect(goal.body).toMatchObject({ state: 'terminal', command: 'goal.set' });
      const message = await jsonResponse(await post({ requestId: 'http-message', command: 'message', payload: { text: 'inspect now' } }));
      expect(message.body).toMatchObject({ state: 'terminal', command: 'message', result: { response: { text: 'done' } } });
      expect(runtime.control.executions()).toHaveLength(0);
      await close();
    } finally { runtime.close(); }
  });
  it('remembers an observed place through HTTP message', async () => {
    const context: BodyContext = { serverProfileId: 'simulated', worldGenerationId: 'remember-http-world', connectionEpoch: '1', bodyEpoch: '1', dimension: 'overworld', accountId: 'remember-http' }; const clock = new ManualClock(); const world = new SparseVoxelWorld(context, { id: 'remember-fixture', registryVersion: 'v1', source: 'fixture', approximate: false }); for (let x = -2; x <= 4; x++) for (let z = -2; z <= 4; z++) { world.setBlock({ x, y: -1, z }, 'full_cube', 'stone'); for (let y = 0; y <= 3; y++) world.setAir({ x, y, z }); } const body = new SimulatedBody(context, world, clock); const adapter = new SimulatedBodyAdapter(body, world, clock, { tickMs: 1, observationRadius: 16 }); const runtime = createRuntime({ profile: 'simulated-3d', bridge: new FakeClientBridge(16, { context }), bodyAdapter: adapter, provider: new ScriptedModelProvider([{ stopReason: 'tool_calls', toolCalls: [{ id: 'remember-http', name: 'remember_place', arguments: JSON.stringify({ placeId: 'base', payload: {} }) }] }, { stopReason: 'end_turn', text: 'remembered' }]) }); try { const server = createControlServer(runtime); const { baseUrl, close } = await listen(server); await runtime.start(); const response = await jsonResponse(await fetch(`${baseUrl}/api/v1/commands`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'remember-http', command: 'message', payload: { text: 'remember base' } }) })); expect(response.body).toMatchObject({ state: 'terminal' }); const remembered = runtime.memory.querySpatial({ scope: runtime.memoryScope }).items.find((place: any) => place.placeId === 'base') as any; expect(remembered).toBeTruthy(); expect(remembered.verificationStatus).toBe('verified'); expect(remembered.provenance).toMatchObject({ source: 'simulated' }); await close(); } finally { await runtime.close(); }
  });

  it('rejects stale observed remember through HTTP without memory or effects', async () => {
    const context: BodyContext = { serverProfileId: 'simulated', worldGenerationId: 'stale-http-world', connectionEpoch: '1', bodyEpoch: '1', dimension: 'overworld', accountId: 'stale-http' }; const clock = new ManualClock(); const world = new SparseVoxelWorld(context, { id: 'stale-fixture', registryVersion: 'v1', source: 'fixture', approximate: false }); const body = new SimulatedBody(context, world, clock); const adapter = new SimulatedBodyAdapter(body, world, clock, { tickMs: 1, observationRadius: 16 }); const stale = { ...adapter.peek(), context: { ...context, bodyEpoch: 'retired' } }; vi.spyOn(adapter, 'peek').mockReturnValue(stale); vi.spyOn(adapter, 'observe').mockResolvedValue(stale); const runtime = createRuntime({ profile: 'simulated-3d', bridge: new FakeClientBridge(16, { context }), bodyAdapter: adapter, provider: new ScriptedModelProvider([{ stopReason: 'tool_calls', toolCalls: [{ id: 'stale-remember', name: 'remember_place', arguments: JSON.stringify({ placeId: 'base', payload: {} }) }] }, { stopReason: 'end_turn', text: 'rejected' }]) }); try { const server = createControlServer(runtime); const { baseUrl, close } = await listen(server); await runtime.start(); const response = await jsonResponse(await fetch(`${baseUrl}/api/v1/commands`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'stale-http', command: 'message', payload: { text: 'remember base' } }) })); expect(response.body).toMatchObject({ state: 'terminal' }); expect(runtime.memory.querySpatial({ scope: runtime.memoryScope }).items.some((place: any) => place.placeId === 'base')).toBe(false); expect(runtime.control.executions().every((execution: any) => execution.status !== 'succeeded')).toBe(true); expect(runtime.store.listEffects()).toHaveLength(0); await close(); } finally { await runtime.close(); }
  });

  it('runs a scripted 3D skill through loopback HTTP commands', async () => {
    const context: BodyContext = { serverProfileId: 'simulated', worldGenerationId: 'http-world', connectionEpoch: '1', bodyEpoch: '1', dimension: 'overworld', accountId: 'http-3d' };
    const clock = new ManualClock(); const world = new SparseVoxelWorld(context, { id: 'http-fixture', registryVersion: 'v1', source: 'fixture', approximate: false });
    for (let x = -2; x <= 8; x++) for (let z = -2; z <= 8; z++) { world.setBlock({ x, y: -1, z }, 'full_cube', 'stone'); for (let y = 0; y <= 4; y++) world.setAir({ x, y, z }); } world.setBlock({ x: 1, y: 0, z: 0 }, 'full_cube', 'coal_ore');
    const body = new SimulatedBody(context, world, clock, { start: { x: 0.5, y: 0, z: 0.5, yaw: 0, pitch: 0 } }); const adapter = new SimulatedBodyAdapter(body, world, clock, { tickMs: 1, observationRadius: 16 });
    const runtime = createRuntime({ profile: 'simulated-3d', bridge: new FakeClientBridge(16, { context }), bodyAdapter: adapter, provider: new ScriptedModelProvider([{ stopReason: 'tool_calls', toolCalls: [{ id: 'nav-http', name: 'start_skill', arguments: JSON.stringify({ skill: 'gather_blocks', block: 'coal_ore', count: 1 }) }] }, { stopReason: 'end_turn', text: 'moved' }]) });
    try { const server = createControlServer(runtime); const { baseUrl, close } = await listen(server); await runtime.start(); const post = (body: unknown) => fetch(`${baseUrl}/api/v1/commands`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); const response = await jsonResponse(await post({ requestId: 'http-message-3d', command: 'message', payload: { text: 'go there' } })); expect(response.body).toMatchObject({ state: 'terminal' }); const executions = runtime.control.executions(); expect(executions).toEqual([expect.objectContaining({ status: 'succeeded' })]); expect(world.get({ x: 1, y: 0, z: 0 }).cell).toBe('free'); expect(adapter.inventory).toBeGreaterThan(0); const effects = runtime.store.listEffects(executions[0]!.executionId); expect(effects.length).toBeGreaterThan(0); expect(effects.some((effect: any) => ['confirmed', 'terminal'].includes(effect.status))).toBe(true); await close(); } finally { await runtime.close(); }
  });

  it('serves JSON routes and a JSON 404', async () => {
    const runtime = createRuntime();
    try {
      const server = createControlServer(runtime);
      const { baseUrl, close } = await listen(server);
      try {
        const status = await jsonResponse(await fetch(`${baseUrl}/api/v1/status`));
        expect(status.status).toBe(200);
        expect(status.body).toMatchObject({ state: 'idle', paused: false, stopping: false });

        const missing = await jsonResponse(await fetch(`${baseUrl}/api/v1/no-such-route`));
        expect(missing.status).toBe(404);
        expect(missing.body).toEqual({ error: { code: 'not-found' } });
      } finally {
        await close();
        const index = openServers.findIndex(item => item.close === close);
        if (index >= 0) openServers.splice(index, 1);
      }
    } finally {
      runtime.close();
    }
  });

  it('validates commands and preserves idempotency and payload conflicts', async () => {
    const runtime = createRuntime({ bridge: new FakeClientBridge(12, { context: { accountId: 'server-fixture' } }) });
    try {
      const server = createControlServer(runtime);
      const { baseUrl, close } = await listen(server);
      try {
        const invalid = await jsonResponse(await fetch(`${baseUrl}/api/v1/commands`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'bad', command: 'unknown' }),
        }));
        expect(invalid.status).toBe(400);
        expect(invalid.body).toMatchObject({ state: 'rejected', code: 'invalid-command', requestId: 'bad' });

        const command = { requestId: 'goal-1', command: 'goal.set', payload: { goalId: 'g1', text: 'explore' } };
        const first = await jsonResponse(await fetch(`${baseUrl}/api/v1/commands`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command),
        }));
        expect(first.status).toBe(200);
        expect(first.body).toMatchObject({ requestId: 'goal-1', command: 'goal.set', state: 'terminal' });

        const replay = await jsonResponse(await fetch(`${baseUrl}/api/v1/commands`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...command, payload: { text: 'explore', goalId: 'g1' } }),
        }));
        expect(replay.status).toBe(200);
        expect(replay.body).toMatchObject({ state: 'terminal', result: first.body.result });

        const conflict = await jsonResponse(await fetch(`${baseUrl}/api/v1/commands`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...command, payload: { goalId: 'g1', text: 'different' } }),
        }));
        expect(conflict.status).toBe(409);
        expect(conflict.body).toMatchObject({ requestId: 'goal-1', state: 'conflict', code: 'command-payload-conflict' });

        const revisionConflict = await jsonResponse(await fetch(`${baseUrl}/api/v1/commands`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'goal-2', command: 'goal.revise', expectedRevision: 0, payload: { goalId: 'g1', change: 'change' } }),
        }));
        expect(revisionConflict.status).toBe(409);
        expect(revisionConflict.body).toMatchObject({ state: 'conflict', code: 'goal-revision-conflict:1' });
      } finally {
        await close();
        const index = openServers.findIndex(item => item.close === close);
        if (index >= 0) openServers.splice(index, 1);
      }
    } finally {
      runtime.close();
    }
  });

  it('streams a snapshot, durable command event, and honors cursor headers', { timeout: 20_000 }, async () => {
    const runtime = createRuntime();
    try {
      const server = createControlServer(runtime, { maxSseEvents: 8, heartbeatMs: 60_000, pollMs: 10 });
      const { baseUrl, close } = await listen(server);
      try {
        const command = await fetch(`${baseUrl}/api/v1/commands`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'pause-1', command: 'pause', payload: {} }),
        });
        expect(command.status).toBe(200);

        const streamController = new AbortController();
        const stream = await fetch(`${baseUrl}/api/v1/events/stream?cursor=0`, { signal: streamController.signal });
        expect(stream.status).toBe(200);
        expect(stream.headers.get('content-type')).toContain('text/event-stream');
        const reader = stream.body!.getReader();
        // The snapshot is sent at a consistent watermark; new events arrive on the poll.
        const body = await readUntil(reader, text => text.includes('event: snapshot'));
        await reader.cancel();
        streamController.abort();
        expect(body).toContain('event: snapshot');
        const snapshotId = body.match(/id: ([^\n]+)\nevent: snapshot/)![1]!;
        const parsedSnapshot = JSON.parse(body.match(/event: snapshot\ndata: (.+)\n\n/)![1]!);
        expect(parsedSnapshot).toMatchObject({ paused: true, gap: false });
        expect(snapshotId).toMatch(new RegExp(`^boot_[a-f0-9-]+:${parsedSnapshot.cursor}$`));

        const replayController = new AbortController();
        const replay = await fetch(`${baseUrl}/events`, { headers: { 'last-event-id': String(snapshotId) }, signal: replayController.signal });
        expect(replay.status).toBe(200);
        const replayReader = replay.body!.getReader();
        const replayBody = await readUntil(replayReader, text => text.includes('event: snapshot'));
        await replayReader.cancel();
        replayController.abort();
        expect(replayBody).toContain('event: snapshot');
        // Resuming at the snapshot watermark must not replay the already-consumed event.
        expect(replayBody).not.toContain('event: runtime.pausing');
      } finally {
        await close();
        const index = openServers.findIndex(item => item.close === close);
        if (index >= 0) openServers.splice(index, 1);
      }
    } finally {
      runtime.close();
    }
  });

  it('serves the same-origin control UI while keeping unknown API paths closed', async () => {
    const runtime = createRuntime();
    const dir = mkdtempSync(join(tmpdir(), 'furevercraft-web-'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>FurEverCraft Control</title>');
    try {
      const server = createControlServer(runtime, { webRoot: dir, heartbeatMs: 60_000, pollMs: 50 });
      const { baseUrl, close } = await listen(server);
      try {
        const root = await fetch(`${baseUrl}/`);
        expect(root.status).toBe(200);
        expect(await root.text()).toContain('FurEverCraft Control');
        const unknownApi = await fetch(`${baseUrl}/api/v1/unknown`);
        expect(unknownApi.status).toBe(404);
        const missingAsset = await fetch(`${baseUrl}/assets/missing.js`);
        expect(missingAsset.status).toBe(404);
      } finally {
        await close();
        const index = openServers.findIndex(item => item.close === close);
        if (index >= 0) openServers.splice(index, 1);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      runtime.close();
    }
  });
});

describe('U02 local pairing and CSRF', () => {
  it('requires a paired HttpOnly session and matching CSRF for browser writes', { timeout: 20_000 }, async () => {
    const runtime = createRuntime();
    try {
      const server = createControlServer(runtime, { pairing: true, pairingCode: 'abcd1234' });
      const { baseUrl, close } = await listen(server);
      try {
        const unpaired = await fetch(`${baseUrl}/api/v1/commands`, {
          method: 'POST', headers: { 'content-type': 'application/json', origin: baseUrl }, body: JSON.stringify({ requestId: 'p0', command: 'pause', payload: {} }),
        });
        expect(unpaired.status).toBe(401);

        const badCode = await fetch(`${baseUrl}/api/v1/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'wrong' }) });
        expect(badCode.status).toBe(401);

        const paired = await fetch(`${baseUrl}/api/v1/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'abcd1234' }) });
        expect(paired.status).toBe(200);
        const cookie = paired.headers.get('set-cookie') ?? '';
        expect(cookie.toLowerCase()).toContain('httponly');
        expect(cookie.toLowerCase()).toContain('samesite=strict');
        const csrf = ((await paired.json()) as { csrfToken: string }).csrfToken;
        const sessionCookie = cookie.split(';')[0]!;

        const noCsrf = await fetch(`${baseUrl}/api/v1/commands`, {
          method: 'POST', headers: { 'content-type': 'application/json', origin: baseUrl, cookie: sessionCookie }, body: JSON.stringify({ requestId: 'p1', command: 'pause', payload: {} }),
        });
        expect(noCsrf.status).toBe(403);

        const ok = await fetch(`${baseUrl}/api/v1/commands`, {
          method: 'POST', headers: { 'content-type': 'application/json', origin: baseUrl, cookie: sessionCookie, 'x-csrf-token': csrf }, body: JSON.stringify({ requestId: 'p2', command: 'resume', payload: {} }),
        });
        expect(ok.status).toBe(200);

        const reuse = await fetch(`${baseUrl}/api/v1/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'abcd1234' }) });
        expect(reuse.status).toBe(409);
      } finally {
        await close();
        const index = openServers.findIndex(item => item.close === close);
        if (index >= 0) openServers.splice(index, 1);
      }
    } finally {
      runtime.close();
    }
  });

  it('allows a CLI bearer write without browser origin', async () => {
    const runtime = createRuntime();
    try {
      const server = createControlServer(runtime, { pairing: true, pairingCode: 'x', cliBearer: 'cli-secret' });
      const { baseUrl, close } = await listen(server);
      try {
        const rejected = await fetch(`${baseUrl}/api/v1/commands`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'b0', command: 'pause', payload: {} }) });
        expect(rejected.status).toBe(401);
        const accepted = await fetch(`${baseUrl}/api/v1/commands`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer cli-secret' }, body: JSON.stringify({ requestId: 'b1', command: 'pause', payload: {} }) });
        expect(accepted.status).toBe(200);
      } finally {
        await close();
        const index = openServers.findIndex(item => item.close === close);
        if (index >= 0) openServers.splice(index, 1);
      }
    } finally {
      runtime.close();
    }
  });
});
