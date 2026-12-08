import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeClientBridge } from '../../src/bridge/fake/index.js';
import { ManualClock, type BodyContext } from '../../src/contracts/index.js';
import { createRuntime, type RuntimeAssembly } from '../../src/execution/factory.js';
import { SimulatedBody } from '../../src/fixtures/simulated-body.js';
import { SimulatedBodyAdapter } from '../../src/fixtures/body-adapter.js';
import { SparseVoxelWorld } from '../../src/motor/geometry.js';
import { poseBlock } from '../../src/motor/route.js';
import type { ModelMessage, ModelResponse } from '../../src/providers/scripted/index.js';

/**
 * End-to-end quarry chain: gather -> remember witnessed place -> leave -> (new goal and
 * reopened runtime/session) -> return. The scripted provider only chooses ordinary tools;
 * every execution, place write, route and effect goes through the existing AgentLoop/
 * Router/ActionGateway path.
 *
 * SYNTHETIC/FIXTURE ONLY: simulated body/world and scripted provider. No game, real model
 * network or real server. A blocked-anchor variant proves the old target/route is not
 * confirmed and the body honestly stays away.
 */

const ANCHOR = { x: 0, y: 0, z: 0 };
const AWAY = { x: 3, y: 0, z: 3 };
const ORE = { x: 1, y: 0, z: 0 };
const GOAL_A = 'quarry-chain-gather';
const GOAL_B = 'quarry-chain-return';
const PLACE = 'quarry-chain-anchor';
const dirs: string[] = [];
const runtimes: RuntimeAssembly[] = [];
afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function context(epoch: string): BodyContext {
  return { serverProfileId: 'simulated', accountId: 'quarry-chain-player', worldGenerationId: 'quarry-chain-world', dimension: 'overworld', connectionEpoch: epoch, bodyEpoch: epoch };
}

function world(ctx: BodyContext, options: { ore: boolean; blockedAnchor?: boolean }): SparseVoxelWorld {
  const value = new SparseVoxelWorld(ctx, { id: 'quarry-chain-fixture', registryVersion: 'fixture', source: 'fixture', approximate: false });
  for (let x = -3; x <= 6; x++) for (let z = -3; z <= 6; z++) {
    value.setBlock({ x, y: -1, z }, 'full_cube', 'stone');
    for (let y = 0; y <= 4; y++) value.setAir({ x, y, z });
  }
  if (options.ore) value.setBlock(ORE, 'full_cube', 'coal_ore');
  if (options.blockedAnchor) value.setBlock(ANCHOR, 'full_cube', 'stone');
  return value;
}

function fixture(ctx: BodyContext, options: { ore: boolean; blockedAnchor?: boolean; start: { x: number; y: number; z: number } }) {
  const clock = new ManualClock();
  const voxels = world(ctx, options);
  const body = new SimulatedBody(ctx, voxels, clock, { start: { ...options.start, yaw: 0, pitch: 0 } });
  const adapter = new SimulatedBodyAdapter(body, voxels, clock, { tickMs: 20, observationRadius: 16 });
  return { clock, world: voxels, body, adapter };
}

function toolCall(id: string, name: string, args: object): ModelResponse {
  return { stopReason: 'tool_calls', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] };
}
function finish(text: string): ModelResponse {
  return { stopReason: 'stop', text };
}
function lastTool(messages: ModelMessage[]): { id: string; result: Record<string, any> } | undefined {
  const message = [...messages].reverse().find(item => item.role === 'tool');
  if (!message) return undefined;
  return { id: String(message.toolCallId), result: JSON.parse(String(message.content)) as Record<string, any> };
}

/** Model-facing script: each transition is chosen from the actual previous tool result. */
function quarryModel(phase: 'gather' | 'return', seen: { result?: Record<string, any> }) {
  let step: 'gather' | 'remember' | 'leave' = 'gather';
  return {
    async complete(messages: ModelMessage[]): Promise<ModelResponse> {
      const tool = lastTool(messages);
      if (phase === 'gather') {
        if (!tool) return toolCall('gather', 'start_skill', { skill: 'gather_blocks', block: 'coal_ore', count: 1 });
        const name = String(tool.result.name ?? '');
        const result = tool.result.result as Record<string, any> | undefined;
        if (step === 'gather') {
          if (name !== 'start_skill' || !tool.result.ok || result?.outcome !== 'confirmed') return finish(`paused: ${String(tool.result.error ?? result?.reason ?? 'gather unconfirmed')}`);
          step = 'remember';
          return toolCall('remember', 'remember_place', { placeId: PLACE, payload: {} });
        }
        if (step === 'remember') {
          if (name !== 'remember_place' || !tool.result.ok || result?.verificationStatus !== 'verified') return finish(`paused: ${String(tool.result.error ?? 'place unverified')}`);
          step = 'leave';
          return toolCall('leave', 'start_skill', { skill: 'navigate_to', ...AWAY });
        }
        if (name !== 'start_skill' || !tool.result.ok || result?.outcome !== 'confirmed') return finish(`paused: ${String(tool.result.error ?? result?.reason ?? 'departure unconfirmed')}`);
        return finish('gathered, remembered, left');
      }
      if (!tool) return toolCall('return', 'start_skill', { skill: 'return_to_place', placeId: PLACE });
      seen.result = tool.result;
      return finish(tool.result.ok && tool.result.result?.outcome === 'confirmed' ? 'returned to the remembered anchor' : 'paused: return not confirmed');
    },
    cancel() {},
  };
}

async function runGoal(goalId: string, text: string, fixtureValue: ReturnType<typeof fixture>, provider: ReturnType<typeof quarryModel>, db: string) {
  const bridge = new FakeClientBridge(16, { context: fixtureValue.body.context });
  const runtime = createRuntime({ profile: 'simulated', db, clock: fixtureValue.clock, bridge, bodyAdapter: fixtureValue.adapter, providers: { openai: provider } });
  runtimes.push(runtime);
  await runtime.start();
  // Drive the explicit goal/message below; disable the independent scheduler wake so the
  // scripted provider calls are not raced by a concurrent autonomous turn.
  runtime.scheduler.close();
  const goal = runtime.goalManager.propose({ text });
  const run = await runtime.loop.run([{ role: 'user', content: text }], undefined, undefined, { goalId: goal.goalId, goalRevision: goal.revision, store: runtime.store });
  return { runtime, goal, run };
}

describe('quarry chain: gather, remember, leave, cross-goal/session return', () => {
  it('returns after a different goal and a reopened runtime, bound to the stable server/world/dimension place and a fresh current pose', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quarry-chain-'));
    dirs.push(dir);
    const db = join(dir, 'state.sqlite');
    const aContext = context('1');
    const a = fixture(aContext, { ore: true, start: { x: 0.5, y: 0, z: 0.5 } });
    const providerA = quarryModel('gather', {});
    const first = await runGoal(GOAL_A, 'Gather one coal ore, remember the anchor, then leave it.', a, providerA, db);
    expect(first.runtime.control.executions().map(row => [row.skillId, row.status])).toEqual(expect.arrayContaining([['gather_blocks', 'succeeded'], ['navigate_to', 'succeeded']]));
    expect(a.world.get(ORE).cell).toBe('free');
    expect(a.adapter.inventory).toBe(1);
    expect(poseBlock(a.body.currentPose)).toEqual(AWAY);
    const place = first.runtime.store.findPlaceByScope(PLACE, first.runtime.memoryScope);
    expect(place).toMatchObject({ verificationStatus: 'verified', payload: ANCHOR, context: expect.objectContaining({ serverProfileId: 'simulated', worldGenerationId: 'quarry-chain-world', dimensionId: 'overworld' }) });
    expect(first.runtime.store.findPlaceByScope(PLACE, { ...first.runtime.memoryScope, accountId: 'other-account' })).toBeUndefined();
    expect(first.runtime.store.listEffects()).toEqual([expect.objectContaining({ status: 'confirmed' })]);
    const firstGoalId = first.goal.goalId;
    await first.runtime.close();

    // New goal + reopened runtime/session. Same stable server/world/dimension and a new body epoch;
    // the remembered place must survive, while the body starts away from the anchor.
    const bContext = context('2');
    const b = fixture(bContext, { ore: false, start: { x: 3.5, y: 0, z: 3.5 } });
    expect(b.adapter.context).toMatchObject({ serverProfileId: aContext.serverProfileId, accountId: aContext.accountId, worldGenerationId: aContext.worldGenerationId, dimension: aContext.dimension });
    const seen: { result?: Record<string, any> } = {};
    const providerB = quarryModel('return', seen);
    const second = await runGoal(GOAL_B, 'Return to the remembered quarry anchor.', b, providerB, db);
    expect(seen.result).toMatchObject({ ok: true, result: { outcome: 'confirmed' } });
    expect(second.runtime.store.listExecutionsScoped(second.runtime.runtimeScopeKey()).map(row => [row.skillId, row.status])).toEqual(expect.arrayContaining([['return_to_place', 'succeeded']]));
    expect(poseBlock(b.body.currentPose)).toEqual(ANCHOR);
    expect(second.runtime.store.findPlaceByScope(PLACE, second.runtime.memoryScope)).toMatchObject({ payload: ANCHOR, verificationStatus: 'verified' });
    expect(second.goal.goalId).not.toBe(firstGoalId);
    // The final confirmation is backed by a current, fresh observation, not a stale frame.
    const final = b.adapter.peek();
    expect(final.freshness).toBe('current');
    expect(final.gap).toBe(false);
    expect(poseBlock(final.pose)).toEqual(ANCHOR);
  }, 30_000);

  it('does not confirm a return whose anchor became blocked after departure; the body stays away', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quarry-chain-'));
    dirs.push(dir);
    const db = join(dir, 'state.sqlite');
    const a = fixture(context('1'), { ore: true, start: { x: 0.5, y: 0, z: 0.5 } });
    const first = await runGoal(GOAL_A, 'Gather one coal ore, remember the anchor, then leave it.', a, quarryModel('gather', {}), db);
    expect(first.runtime.store.findPlaceByScope(PLACE, first.runtime.memoryScope)).toBeDefined();
    await first.runtime.close();

    const b = fixture(context('2'), { ore: false, blockedAnchor: true, start: { x: 3.5, y: 0, z: 3.5 } });
    const seen: { result?: Record<string, any> } = {};
    const second = await runGoal(GOAL_B, 'Return to the remembered quarry anchor.', b, quarryModel('return', seen), db);
    expect(seen.result).toBeDefined();
    expect(seen.result!.ok).toBe(false);
    expect(seen.result!.result?.outcome).not.toBe('confirmed');
    expect(poseBlock(b.body.currentPose)).toEqual(AWAY);
    expect(b.world.get(ANCHOR).cell).toBe('blocked');
    expect(second.runtime.store.findPlaceByScope(PLACE, second.runtime.memoryScope)).toMatchObject({ payload: ANCHOR, verificationStatus: 'verified' });
  }, 30_000);
});
