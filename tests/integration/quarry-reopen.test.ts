import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { FakeClientBridge } from '../../src/bridge/fake/index.js';
import { ManualClock, type BodyContext } from '../../src/contracts/index.js';
import { commandScopeFor } from '../../src/control/service.js';
import { createRuntime } from '../../src/execution/factory.js';
import { SimulatedBodyAdapter } from '../../src/fixtures/body-adapter.js';
import { SimulatedBody } from '../../src/fixtures/simulated-body.js';
import { SparseVoxelWorld } from '../../src/motor/geometry.js';
import { createControlServer } from '../../src/server/index.js';

const ore = { x: 1, y: 0, z: 0 };
const goalId = 'quarry-reopen';
const gatherReply = { choices: [{ message: { content: null, tool_calls: [{ id: 'gather', type: 'function', function: { name: 'start_skill', arguments: '{"skill":"gather_blocks","block":"coal_ore","count":1}' } }] }, finish_reason: 'tool_calls' }] };

class CountingDigPort extends SimulatedBodyAdapter {
  readonly digs: Array<[typeof ore, string]> = [];
  override async digBlock(...args: Parameters<SimulatedBodyAdapter['digBlock']>) {
    const [pos, block] = args;
    this.digs.push([{ ...pos }, block]);
    return super.digBlock(...args);
  }
}

function fixture(epoch: string) {
  const context: BodyContext = { serverProfileId: 'simulated', worldGenerationId: 'reopen-quarry-world', accountId: 'reopen-quarry-player', dimension: 'overworld', connectionEpoch: epoch, bodyEpoch: epoch };
  const clock = new ManualClock();
  const world = new SparseVoxelWorld(context, { id: 'quarry-reopen-fixture', source: 'fixture', registryVersion: 'fixture', approximate: false });
  for (let x = -2; x <= 3; x++) for (let z = -2; z <= 3; z++) {
    world.setBlock({ x, y: -1, z }, 'full_cube', 'stone');
    for (let y = 0; y <= 3; y++) world.setAir({ x, y, z });
  }
  world.setBlock(ore, 'full_cube', 'coal_ore');
  const body = new SimulatedBody(context, world, clock, { start: { x: 0.5, y: 0, z: 0.5, yaw: 0, pitch: 0 } });
  const adapter = new CountingDigPort(body, world, clock, { tickMs: 20, observationRadius: 16 });
  return { world, adapter, clock, bridge: new FakeClientBridge(16, { context }), bodyAdapter: adapter };
}

async function command(url: string, request: object) {
  const response = await fetch(`${url}/api/v1/commands`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request), signal: AbortSignal.timeout(6_000) });
  return { status: response.status, body: await response.json() as { result?: { revision?: number } } };
}

it('returns the durable unknown quarry receipt without a new decision or dig after HTTP recover', { timeout: 15_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fec-quarry-reopen-'));
  const db = join(dir, 'state.sqlite');
  let first: ReturnType<typeof createRuntime> | undefined;
  let second: ReturnType<typeof createRuntime> | undefined;
  let firstServer: ReturnType<typeof createControlServer> | undefined;
  let secondServer: ReturnType<typeof createControlServer> | undefined;
  let pending: ReturnType<typeof command> | undefined;
  try {
    const originalBody = fixture('1');
    let enterFollowup!: (request: unknown) => void;
    const followup = new Promise<unknown>(resolve => { enterFollowup = resolve; });
    let firstCalls = 0;
    first = createRuntime({ ...originalBody, db, profile: 'simulated-3d', modelProvider: 'openai', transport: {
      async post(_url, request, _headers, signal) {
        if (++firstCalls === 1) return gatherReply;
        return new Promise<never>((_, reject) => {
          const abort = () => reject(new DOMException('fixture transport aborted', 'AbortError'));
          if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
          enterFollowup(request);
        });
      },
    } });
    firstServer = createControlServer(first);
    await first.start();
    const firstUrl = await firstServer.listen({ port: 0, host: '127.0.0.1' });
    // The goal is paused, not the runtime. An explicit revision-bound message can
    // act, but the scheduler has no active goal to legitimately plan after reopen.
    const goal = await command(firstUrl, { requestId: 'set-quarry', command: 'goal.set', payload: { goalId, text: 'Gather one coal ore.', status: 'paused' } });
    expect(goal).toMatchObject({ status: 200, body: { state: 'terminal', result: { revision: expect.any(Number), status: 'paused' } } });
    const original = { requestId: 'quarry-message', command: 'message', payload: { text: 'Gather one coal ore now.', goalId, goalRevision: goal.body.result!.revision! } };
    pending = command(firstUrl, original);
    const request = await Promise.race([
      followup,
      pending.then(receipt => { throw new Error(`message finished before follow-up: ${JSON.stringify(receipt)}`); }),
      once(AbortSignal.timeout(4_000), 'abort').then(() => { throw new Error('provider did not reach the follow-up gate'); }),
    ]) as { messages: Array<{ role: string; content: string }> };
    const tool = request.messages.filter(message => message.role === 'tool');
    expect(tool).toHaveLength(1);
    expect(JSON.parse(tool[0]!.content)).toMatchObject({ ok: true, result: { outcome: 'confirmed' } });
    expect(firstCalls).toBe(2);
    expect(originalBody.adapter.digs).toEqual([[ore, 'coal_ore']]);
    expect(originalBody.adapter.inventory).toBe(1);
    expect(originalBody.world.get(ore).cell).toBe('free');
    const effects = first.store.listEffects();
    expect(effects).toEqual([expect.objectContaining({ status: 'confirmed' })]);
    const scope = commandScopeFor(originalBody.bridge.context);

    // Close the runtime first: it owns cancellation of the outstanding model
    // request. Keep HTTP alive long enough to observe the settled receipt.
    expect(await first.close()).toEqual({ complete: true, uncertain: [] });
    const interrupted = await pending;
    expect(interrupted).toMatchObject({ status: 200, body: { state: 'unknown', code: 'model-turn-incomplete', result: { toolTurnsCompleted: 1 } } });
    await firstServer.close();

    // Fresh body/sink, with ore available to catch an actual duplicate dig.
    const reopenedBody = fixture('2');
    expect(commandScopeFor(reopenedBody.bridge.context)).toEqual(scope);
    let reopenedCalls = 0;
    second = createRuntime({ ...reopenedBody, db, profile: 'simulated-3d', modelProvider: 'openai', transport: {
      async post() { reopenedCalls++; return gatherReply; },
    } });
    secondServer = createControlServer(second);
    await second.start();
    const secondUrl = await secondServer.listen({ port: 0, host: '127.0.0.1' });
    expect(second.store.getActionReceipt(scope, original.requestId)).toMatchObject({ status: 'unknown', fullResult: interrupted.body });
    expect(await command(secondUrl, { requestId: 'recover-quarry', command: 'recover', payload: {} })).toMatchObject({ status: 200, body: { state: 'terminal' } });
    expect(await command(secondUrl, original)).toEqual(interrupted);
    expect(second.store.getActionReceipt(scope, original.requestId)).toMatchObject({ status: 'unknown', fullResult: interrupted.body });
    expect(second.store.listEffects()).toEqual(effects);
    expect(second.control.executions()).toEqual([expect.objectContaining({ goalId, skillId: 'gather_blocks', status: 'succeeded' })]);
    expect(second.store.getGoal(goalId)).toMatchObject({ status: 'paused', revision: original.payload.goalRevision });
    expect(await second.close()).toEqual({ complete: true, uncertain: [] });
    expect(reopenedCalls).toBe(0);
    expect(reopenedBody.adapter.digs).toEqual([]);
    expect(reopenedBody.adapter.inventory).toBe(0);
    expect(reopenedBody.world.get(ore)).toMatchObject({ cell: 'blocked', block: 'coal_ore' });
    expect(originalBody.adapter.digs).toEqual([[ore, 'coal_ore']]);
  } finally {
    await second?.close();
    await first?.close();
    await pending?.catch(() => undefined);
    await secondServer?.close();
    await firstServer?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
