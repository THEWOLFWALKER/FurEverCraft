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

it('quarries, remembers the observed anchor and returns through one scoped HTTP task', { timeout: 15_000 }, async () => {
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
  const adapter = new SimulatedBodyAdapter(body, world, clock, { tickMs: 20, observationRadius: 16 });
  const observed: Record<string, ReturnType<typeof poseBlock>> = {};
  const dir = mkdtempSync(join(tmpdir(), 'fec-quarry-'));
  const db = join(dir, 'task.sqlite');
  const runtime = createRuntime({ profile: 'simulated-3d', db, clock, bridge: new FakeClientBridge(16, { context }), bodyAdapter: adapter, modelProvider: 'openai', transport: {
    async post(_url, request) {
      const messages = (request as { messages: Array<{ role: string; tool_call_id?: string; content: string }> }).messages;
      const tool = messages.filter(message => message.role === 'tool').at(-1);
      if (!tool) return call('quarry-gather', 'start_skill', { skill: 'gather_blocks', block: 'coal_ore', count: 1 });
      const feedback = JSON.parse(tool.content) as ToolFeedback;
      if (tool.tool_call_id) observed[tool.tool_call_id] = poseBlock(body.currentPose);
      if (!feedback.ok) return finish(`tool refused: ${tool.tool_call_id}: ${feedback.error}`);
      switch (tool.tool_call_id) {
        case 'quarry-gather': return feedback.result?.outcome === 'confirmed' ? call('quarry-remember', 'remember_place', { placeId, payload: {} }) : finish('gather unconfirmed');
        case 'quarry-remember': return feedback.result?.verificationStatus === 'verified' && feedback.result.payload ? call('quarry-away', 'start_skill', { skill: 'navigate_to', ...away }) : finish('anchor unverified');
        case 'quarry-away': return feedback.result?.outcome === 'confirmed' ? call('quarry-return', 'start_skill', { skill: 'return_to_place', placeId }) : finish('departure unconfirmed');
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
    async function command(requestId: string, command: string, payload: object) {
      const response = await fetch(`${url}/api/v1/commands`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId, command, payload }), signal: AbortSignal.timeout(10_000) });
      return { status: response.status, body: await response.json() as { state: string; result?: { revision?: number; response?: { text?: string } } } };
    }
    // Wait for the scheduler to settle its own model turn, not for the command receipt alone.
    let settle!: () => void;
    const woke = new Promise<void>(resolve => { settle = resolve; });
    const unsubscribe = runtime.session.events.subscribe(event => {
      if (event.kind === 'scheduler.woke' && observed['quarry-return']) settle();
    });
    const goal = await command('quarry-goal', 'goal.set', { goalId, status: 'active', text: 'Gather one coal ore, remember the quarry, walk away, and return to it.' });
    expect(goal).toMatchObject({ status: 200, body: { state: 'terminal', result: { revision: expect.any(Number) } } });
    let deadline: NodeJS.Timeout | undefined;
    try {
      await Promise.race([woke, new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error('goal did not settle a return turn')), 5000);
      })]);
    } finally { clearTimeout(deadline); unsubscribe(); }
    expect(runtime.control.executions().map(row => [row.goalId, row.skillId, row.status]).sort()).toEqual([
      [goalId, 'gather_blocks', 'succeeded'], [goalId, 'navigate_to', 'succeeded'], [goalId, 'return_to_place', 'succeeded'],
    ]);
    expect(world.get(ore).cell).toBe('free');
    expect(adapter.inventory).toBe(1);
    const anchor = observed['quarry-remember'];
    expect(anchor).toEqual({ x: 0, y: 0, z: 0 });
    expect(observed['quarry-away']).toEqual(away);
    expect(observed['quarry-away']).not.toEqual(anchor);
    expect(poseBlock(body.currentPose)).toEqual(anchor);
    const scope = runtime.memoryScope;
    await server.close();
    expect(await runtime.close()).toMatchObject({ complete: true });
    const persisted = new SQLiteStore(db, { readonly: true });
    try {
      expect(persisted.findPlaceByScope(placeId, scope)).toMatchObject({ payload: anchor, verificationStatus: 'verified', provenance: { source: 'simulated', evidenceRef: expect.stringMatching(/^simulated:/) } });
      expect(persisted.findPlaceByScope(placeId, { ...scope, accountId: 'other-account' })).toBeUndefined();
    } finally { persisted.close(); }
  } finally {
    await server.close();
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
