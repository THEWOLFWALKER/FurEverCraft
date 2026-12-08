import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { FakeClientBridge } from '../../src/bridge/fake/index.js';
import { ManualClock, type BodyContext } from '../../src/contracts/index.js';
import { createRuntime } from '../../src/execution/factory.js';
import { SimulatedBodyAdapter } from '../../src/fixtures/body-adapter.js';
import { SimulatedBody } from '../../src/fixtures/simulated-body.js';
import { SparseVoxelWorld } from '../../src/motor/geometry.js';
import { poseBlock } from '../../src/motor/route.js';
import { SQLiteStore } from '../../src/persistence/store.js';
import { createControlServer } from '../../src/server/index.js';

const goalId = 'quarry';
const placeId = 'quarry-anchor';
const away = { x: 3, y: 0, z: 3 };
const call = (id: string, name: string, args: object) => ({ choices: [{ message: { content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] });
const finish = (content: string) => ({ choices: [{ message: { content }, finish_reason: 'stop' }] });
type ToolFeedback = { ok?: boolean; error?: string; result?: { outcome?: string; payload?: { x: number; y: number; z: number }; verificationStatus?: string } };

// The simulated adapter couples breaking and pickup in one method. Override only
// that fixture port so the real skill gets a successful break and no collected item.
class NoPickupAdapter extends SimulatedBodyAdapter {
  constructor(body: SimulatedBody, private readonly fixtureWorld: SparseVoxelWorld, clock: ManualClock) {
    super(body, fixtureWorld, clock, { tickMs: 20, observationRadius: 16 });
  }

  override async digBlock(...[pos, block, options]: Parameters<SimulatedBodyAdapter['digBlock']>) {
    const cell = this.fixtureWorld.get(pos);
    if (cell.cell !== 'blocked' || cell.block !== block) throw new Error('fixture expected a matching blocked dig target');
    options?.beforeDispatch?.();
    this.fixtureWorld.setAir(pos);
    this.advance(1); // A real successor tick, with no inventory gain.
    return { accepted: true, collected: 0, items: [], commandId: 'fixture-dig-without-pickup' };
  }
}

it.each(['pickup', 'no-pickup', 'blocked-anchor', 'revised-after-gather', 'revised-during-remember', 'disconnected-after-gather'] as const)('handles %s evidence through one scoped HTTP quarry task', { timeout: 15_000 }, async mode => {
  const context: BodyContext = { serverProfileId: 'simulated', worldGenerationId: 'quarry-fixture', accountId: 'offline-quarry', bodyEpoch: '1', connectionEpoch: '1', dimension: 'overworld' };
  const clock = new ManualClock();
  const world = new SparseVoxelWorld(context, { id: 'quarry-fixture', registryVersion: 'fixture', source: 'fixture', approximate: false });
  for (let x = -3; x <= 8; x++) for (let z = -3; z <= 8; z++) {
    world.setBlock({ x, y: -1, z }, 'full_cube', 'stone');
    for (let y = 0; y <= 4; y++) world.setAir({ x, y, z });
  }
  const ore = { x: 1, y: 0, z: 0 };
  world.setBlock(ore, 'full_cube', 'coal_ore');
  const body = new SimulatedBody(context, world, clock, { start: { x: 0.5, y: 0, z: 0.5, yaw: 0, pitch: 0 } });
  const adapter = mode === 'no-pickup'
    ? new NoPickupAdapter(body, world, clock)
    : new SimulatedBodyAdapter(body, world, clock, { tickMs: 20, observationRadius: 16 });
  let motionAtEdit: number | undefined;
  let placeAtEdit: ReturnType<SQLiteStore['findPlaceByScope']>;
  const anchorBlock = { x: 0, y: 0, z: 0 };
  const feedbacks: Array<{ id?: string; feedback: ToolFeedback }> = [];
  function gate() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  const atGatherGate = gate();
  const releaseOldDecision = gate();
  const reviseDuringRemember = mode === 'revised-during-remember';
  const revising = mode === 'revised-after-gather' || reviseDuringRemember;
  let gateRememberObservation = false;
  let oldRememberReturned = false;
  if (reviseDuringRemember) {
    const observe = adapter.observe.bind(adapter);
    adapter.observe = async options => {
      const result = await observe(options);
      if (gateRememberObservation) {
        gateRememberObservation = false;
        atGatherGate.resolve();
        await releaseOldDecision.promise;
      }
      return result;
    };
  }
  const revisedText = 'Quarry complete; hold position and do not record the old anchor.';
  const motionBefore = adapter.counters.accepted;
  const observed: Record<string, ReturnType<typeof poseBlock>> = {};
  const dir = mkdtempSync(join(tmpdir(), 'fec-quarry-'));
  const db = join(dir, 'task.sqlite');
  const bridge = new FakeClientBridge(16, { context });
  const disconnected = mode === 'disconnected-after-gather';
  // FakeClientBridge.disconnect advances its session epoch; feed that lifecycle
  // signal to the runtime instead of replacing the 3D observation or tool result.
  const initialSession = bridge.sessionEpoch;
  function disconnectFixture() {
    if (bridge.sessionEpoch === initialSession) bridge.disconnect();
  }
  let effectsBeforeDisconnect: ReturnType<SQLiteStore['listEffects']> | undefined;
  const runtime = createRuntime({ profile: 'simulated-3d', db, clock, bridge, bodyAdapter: adapter, modelProvider: 'openai',
    ...(disconnected ? { clientLifecycle: { connect: async () => {}, disconnect: async () => disconnectFixture(), observe: async () => ({ context: body.context }) } } : {}),
    transport: {
    async post(_url, request) {
      const messages = (request as { messages: Array<{ role: string; tool_call_id?: string; content: string }> }).messages;
      const tool = messages.filter(message => message.role === 'tool').at(-1);
      if (!tool) return call('quarry-gather', 'start_skill', { skill: 'gather_blocks', block: 'coal_ore', count: 1 });
      const feedback = JSON.parse(tool.content) as ToolFeedback;
      feedbacks.push({ id: tool.tool_call_id, feedback });
      if (tool.tool_call_id) observed[tool.tool_call_id] = poseBlock(body.currentPose);
      if (!feedback.ok) return finish(`tool refused: ${tool.tool_call_id}: ${feedback.error}`);
      switch (tool.tool_call_id) {
        case 'quarry-gather': {
          if (feedback.result?.outcome !== 'confirmed') return finish('gather unconfirmed');
          if (mode === 'revised-after-gather') {
            atGatherGate.resolve();
            await releaseOldDecision.promise;
            oldRememberReturned = true;
          }
          if (disconnected) {
            effectsBeforeDisconnect = runtime.store.listEffects();
            disconnectFixture();
            runtime.sessionSupervisor.invalidate();
            oldRememberReturned = true;
          }
          if (reviseDuringRemember) {
            gateRememberObservation = true;
            oldRememberReturned = true;
          }
          return call('quarry-remember', 'remember_place', { placeId, payload: {} });
        }
        case 'quarry-remember': return feedback.result?.verificationStatus === 'verified' && feedback.result.payload ? call('quarry-away', 'start_skill', { skill: 'navigate_to', ...away }) : finish('anchor unverified');
        case 'quarry-away': {
          if (feedback.result?.outcome !== 'confirmed') return finish('departure unconfirmed');
          if (mode === 'blocked-anchor') {
            // External edit at the transport boundary, after the independent body left.
            motionAtEdit = adapter.counters.accepted;
            placeAtEdit = runtime.store.findPlaceByScope(placeId, runtime.memoryScope);
            world.setBlock(anchorBlock, 'full_cube', 'stone');
          }
          return call('quarry-return', 'start_skill', { skill: 'return_to_place', placeId });
        }
        case 'quarry-return': return finish(feedback.result?.outcome === 'confirmed' ? 'quarry task complete' : 'return unconfirmed');
        default: return finish('unexpected tool result');
      }
    },
  } });
  const server = createControlServer(runtime);
  try {
    expect(runtime.canonicalProviderPath).toBe(true);
    await runtime.start();
    const url = await server.listen({ port: 0, host: '127.0.0.1' });
    async function command(requestId: string, command: string, payload: object, expectedRevision?: number) {
      const response = await fetch(`${url}/api/v1/commands`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId, command, payload, expectedRevision }), signal: AbortSignal.timeout(5_000) });
      return { status: response.status, body: await response.json() as { state: string; result?: { revision?: number; response?: { text?: string } } } };
    }
    // Wait for the scheduler to settle its own model turn, not for the command receipt alone.
    let settle!: () => void;
    const woke = new Promise<void>(resolve => { settle = resolve; });
    const unsubscribe = runtime.session.events.subscribe(event => {
      if (revising) {
        if (oldRememberReturned && ['scheduler.woke', 'scheduler.stale-wake', 'scheduler.wake-failed'].includes(event.kind)) settle();
        return;
      }
      if (disconnected && oldRememberReturned && ['scheduler.woke', 'scheduler.stale-wake', 'scheduler.wake-failed'].includes(event.kind)) { settle(); return; }
      const finalTool = mode === 'no-pickup' ? 'quarry-gather' : 'quarry-return';
      if (event.kind === 'scheduler.woke' && feedbacks.at(-1)?.id === finalTool) settle();
    });
    let deadline: NodeJS.Timeout | undefined;
    let revisedRevision: number | undefined;
    let effectsBeforeEdit: ReturnType<SQLiteStore['listEffects']> | undefined;
    let poseBeforeRevision: ReturnType<typeof poseBlock> | undefined;
    try {
      const goal = await command('quarry-goal', 'goal.set', { goalId, status: 'active', text: 'Gather one coal ore, remember the quarry, walk away, and return to it.' });
      expect(goal).toMatchObject({ status: 200, body: { state: 'terminal', result: { revision: expect.any(Number) } } });
      const limit = new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error('goal did not settle the expected quarry checkpoint')), 5000);
      });
      if (revising) {
        await Promise.race([atGatherGate.promise, limit]);
        expect(runtime.store.findPlaceByScope(placeId, runtime.memoryScope)).toBeUndefined();
        expect(adapter.inventory).toBe(1);
        effectsBeforeEdit = runtime.store.listEffects();
        expect(effectsBeforeEdit).toEqual([expect.objectContaining({ status: 'confirmed' })]);
        poseBeforeRevision = poseBlock(body.currentPose);
        const revision = goal.body.result!.revision!;
        revisedRevision = revision + 1;
        const revisionResponse = await command('quarry-revision', 'goal.set', { goalId, status: 'paused', text: revisedText }, revision);
        expect(revisionResponse).toMatchObject({ status: 200, body: { state: 'terminal', result: { revision: revisedRevision, status: 'paused', spec: { text: revisedText } } } });
        releaseOldDecision.resolve();
      }
      await Promise.race([woke, limit]);
    } finally { releaseOldDecision.resolve(); clearTimeout(deadline); unsubscribe(); }
    expect(world.get(ore).cell).toBe('free');
    const anchor = observed['quarry-remember'];
    const executions = runtime.control.executions();
    if (mode === 'no-pickup') {
      expect(adapter.inventory).toBe(0);
      expect(feedbacks).toEqual([{ id: 'quarry-gather', feedback: expect.objectContaining({ ok: false, error: 'collection-not-observed', result: expect.objectContaining({ outcome: 'partial' }) }) }]);
      expect(executions).toEqual([expect.objectContaining({ goalId, skillId: 'gather_blocks' })]);
      expect(adapter.counters.accepted).toBe(motionBefore);
      expect(runtime.store.listEffects(executions[0]!.executionId)).toEqual([expect.objectContaining({ status: 'partial' })]);
      expect(runtime.memory.querySpatial({ scope: runtime.memoryScope }).items).toEqual([]);
    } else if (disconnected) {
      expect(oldRememberReturned).toBe(true);
      expect(bridge.sessionEpoch).not.toBe(initialSession);
      expect(runtime.sessionSupervisor.state).toBe('disconnected');
      expect(feedbacks.map(item => item.id)).toEqual(['quarry-gather', 'quarry-remember']);
      expect(feedbacks.at(-1)?.feedback).toMatchObject({ ok: false, error: 'observation-unavailable' });
      expect(executions).toEqual([expect.objectContaining({ goalId, skillId: 'gather_blocks', status: 'succeeded' })]);
      expect(effectsBeforeDisconnect).toEqual([expect.objectContaining({ status: 'confirmed' })]);
      expect(runtime.store.listEffects()).toEqual(effectsBeforeDisconnect);
      expect(runtime.memory.querySpatial({ scope: runtime.memoryScope }).items).toEqual([]);
      expect(adapter.inventory).toBe(1);
      expect(adapter.counters.accepted).toBe(motionBefore);
      expect(poseBlock(body.currentPose)).toEqual(observed['quarry-gather']);
    } else if (revising) {
      expect(oldRememberReturned).toBe(true);
      expect(runtime.store.findPlaceByScope(placeId, runtime.memoryScope)).toBeUndefined();
      expect(feedbacks.map(item => item.id)).toEqual(['quarry-gather']);
      expect(executions).toEqual([expect.objectContaining({ goalId, skillId: 'gather_blocks', status: 'succeeded' })]);
      expect(runtime.store.listEffects()).toEqual(effectsBeforeEdit);
      expect(runtime.memory.querySpatial({ scope: runtime.memoryScope }).items).toEqual([]);
      expect(poseBlock(body.currentPose)).toEqual(poseBeforeRevision);
      expect(adapter.counters.accepted).toBe(motionBefore);
      expect(adapter.inventory).toBe(1);
    } else {
      expect(executions.map(row => [row.goalId, row.skillId, row.status]).sort()).toEqual([
        [goalId, 'gather_blocks', 'succeeded'], [goalId, 'navigate_to', 'succeeded'], [goalId, 'return_to_place', mode === 'blocked-anchor' ? 'suspended' : 'succeeded'],
      ]);
      expect(adapter.inventory).toBe(1);
      expect(anchor).toEqual({ x: 0, y: 0, z: 0 });
      expect(observed['quarry-away']).toEqual(away);
      expect(observed['quarry-away']).not.toEqual(anchor);
      if (mode === 'blocked-anchor') {
        expect(world.get(anchorBlock).cell).toBe('blocked');
        expect(feedbacks.at(-1)).toMatchObject({ id: 'quarry-return', feedback: { ok: false, result: { status: 'suspended' } } });
        expect(poseBlock(body.currentPose)).toEqual(away);
        expect(adapter.counters.accepted).toBe(motionAtEdit);
        expect(placeAtEdit).toMatchObject({ verificationStatus: 'verified', payload: anchor });
      } else expect(poseBlock(body.currentPose)).toEqual(anchor);
    }
    const scope = runtime.memoryScope;
    await server.close();
    expect(await runtime.close()).toMatchObject({ complete: true });
    const persisted = new SQLiteStore(db, { readonly: true });
    try {
      const place = persisted.findPlaceByScope(placeId, scope);
      if (mode === 'no-pickup') {
        expect(place).toBeUndefined();
        expect(persisted.listEffects(executions[0]!.executionId)).toEqual([expect.objectContaining({ status: 'partial' })]);
      }
      else if (disconnected) {
        expect(place).toBeUndefined();
        expect(persisted.listEffects()).toEqual(effectsBeforeDisconnect);
      } else if (revising) {
        expect(place).toBeUndefined();
        expect(persisted.getGoal(goalId)).toMatchObject({ revision: revisedRevision, status: 'paused', spec: { text: revisedText } });
        expect(persisted.listEffects()).toEqual(effectsBeforeEdit);
      } else expect(place).toMatchObject({ payload: anchor, verificationStatus: 'verified', provenance: { source: 'simulated', evidenceRef: expect.stringMatching(/^simulated:/) } });
      if (mode === 'blocked-anchor') expect(place).toEqual(placeAtEdit);
      expect(persisted.findPlaceByScope(placeId, { ...scope, accountId: 'other-account' })).toBeUndefined();
    } finally { persisted.close(); }
  } finally {
    await server.close();
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
