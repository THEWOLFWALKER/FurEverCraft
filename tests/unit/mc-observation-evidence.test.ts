import { describe, expect, it } from 'vitest';
import { FakeClientBridge } from '../../src/bridge/fake/index.js';
import { WorldState } from '../../src/state/world.js';
import { ManualClock } from '../../src/contracts/index.js';
import type { BodyContext } from '../../src/contracts/index.js';
import { Legacy2DBodyAdapter } from '../../src/fixtures/body-adapter.js';
import { observationInventory, type WorldObservation } from '../../src/motor/contracts.js';
import { ActionPlanner } from '../../src/motor/action-graph.js';
import { observationConversionIssue, worldFromObservation, worldFromObservationCells } from '../../src/motor/route.js';
import { gatherBody, navigateToBody } from '../../src/skills/navigation.js';
import { buildWorld, makeFixture, mcContext } from '../fixtures/mc-feedback-fixture.js';

/**
 * Task 1 — same-source observation evidence and deltas.
 *
 * SYNTHETIC/FIXTURE ONLY: every observation here is produced by the offline
 * simulated body or the 2D fake bridge. Nothing in this file is 26.3 protocol,
 * real-client or real-server evidence; the probes exist to make the boundaries
 * falsifiable, not to prove live compatibility.
 */

const gatherOptions = { leaseId: 'lease-obs', ownerToken: 'owner-obs', maxReplans: 1 };

/** A frame built from a real fixture frame plus explicit mutations (never invented fields). */
function variant(observation: WorldObservation, patch: Partial<WorldObservation>): WorldObservation {
  return { ...observation, ...patch, cells: patch.cells ?? observation.cells };
}

const worldCell = (world: ReturnType<typeof worldFromObservationCells>, key: string) => {
  const [x, y, z] = key.split(',').map(Number) as [number, number, number];
  return world.get({ x, y, z }).cell;
};

describe('same-frame inventory evidence', () => {
  it('copies the count inside one sampling boundary and reports a successful dig as a frozen delta', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }) });
    fixture.world.setBlock({ x: 1, y: 0, z: 0 }, 'full_cube', 'coal_ore');
    const before = await fixture.adapter.observe();
    expect(before.inventoryEvidence).toMatchObject({ evidence: 'complete', count: 0 });
    expect(observationInventory(before)).toEqual({ status: 'complete', count: 0 });

    const result = await fixture.adapter.digBlock
      ? await fixture.adapter.digBlock({ x: 1, y: 0, z: 0 }, 'coal_ore')
      : undefined;
    expect(result).toMatchObject({ accepted: true, collected: 1 });
    const after = await fixture.adapter.observe();
    expect(observationInventory(after)).toEqual({ status: 'complete', count: 1 });
    // One body revision and a newer world frame: the delta is a same-source successor.
    expect(after.bindingGeneration).toBe(before.bindingGeneration);
    expect(after.revision).not.toBe(before.revision);
  });

  it('does not fall back to the legacy getter: a detached getter that grows is not inventory evidence', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }) });
    fixture.world.setBlock({ x: 1, y: 0, z: 0 }, 'full_cube', 'coal_ore');
    fixture.adapter.digBlock = async (pos, block, options) => {
      // The block is destroyed but the drop never reaches this body.
      options?.beforeDispatch?.();
      fixture.world.setAir(pos);
      fixture.adapter.advance(1);
      return { accepted: true, collected: 1, items: [block], commandId: 'dig-detached' };
    };
    let legacyReads = 0;
    Object.defineProperty(fixture.adapter, 'inventory', { configurable: true, get() { legacyReads += 1; return legacyReads + 4; } });
    expect(fixture.adapter.inventory).toBe(5);
    const result = await (await import('../../src/skills/navigation.js')).gatherBody(fixture.adapter, fixture.clock, 'coal_ore', gatherOptions);
    expect(result.status).toBe('partial');
    expect(result.reason).toBe('inventory-delta-unconfirmed');
    expect(legacyReads).toBe(1); // only the probe above
  });

  it('reports missing and invalid samples as unknown, never as an empty inventory', async () => {
    const fixture = makeFixture({ adapter: { inventoryEvidence: 'missing' } });
    const missing = await fixture.adapter.observe();
    expect(missing.inventoryEvidence).toMatchObject({ evidence: 'missing' });
    expect(observationInventory(missing)).toMatchObject({ status: 'missing' });

    const invalid = variant(missing, { inventoryEvidence: { evidence: 'complete', count: -1 } });
    expect(observationInventory(invalid)).toMatchObject({ status: 'unknown' });
    const fractional = variant(missing, { inventoryEvidence: { evidence: 'complete', count: 1.5 } });
    expect(observationInventory(fractional)).toMatchObject({ status: 'unknown' });
    const absent = variant(missing, { inventoryEvidence: undefined });
    expect(observationInventory(absent)).toMatchObject({ status: 'unknown' }); // a copied frame has no producer grant
  });

  it('refuses a frozen sample on a stale or gapped frame instead of treating it as current', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }) });
    const current = await fixture.adapter.observe();
    expect(observationInventory(current).status).toBe('complete');
    expect(observationInventory(variant(current, { freshness: 'stale' }))).toMatchObject({ status: 'unknown' });
    expect(observationInventory(variant(current, { gap: true }))).toMatchObject({ status: 'unknown' });
  });
});

describe('harvest confirmation evidence', () => {
  it('does not confirm from a replayed non-successor frame', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }) });
    fixture.world.setBlock({ x: 1, y: 0, z: 0 }, 'full_cube', 'coal_ore');
    // Every later read returns the identical pre-dispatch frame: a replay, not a successor.
    const frozen = await fixture.adapter.observe();
    fixture.adapter.observe = async () => frozen;
    const result = await gatherBody(fixture.adapter, fixture.clock, 'coal_ore', gatherOptions);
    expect(result.status).toBe('ambiguous');
    expect(result.reason).toBe('dig-verification-not-successor');
    // No retry was attempted and no movement was needed (the block was adjacent).
    expect(fixture.sink.filter(entry => entry.kind === 'walk')).toHaveLength(0);
  });

  it('reports a real harvest with missing inventory evidence as partial, never confirmed', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }), adapter: { inventoryEvidence: 'missing' } });
    fixture.world.setBlock({ x: 1, y: 0, z: 0 }, 'full_cube', 'coal_ore');
    const result = await gatherBody(fixture.adapter, fixture.clock, 'coal_ore', gatherOptions);
    expect(result.status).toBe('partial');
    expect(result.reason).toBe('inventory-delta-unconfirmed');
    expect(result.observedFree).toBe(true);
    expect(fixture.adapter.inventory).toBe(1); // the body did gain the item
  });
});

describe('3D conversion consumes only complete, same-source observations', () => {
  it('keeps explicit air, explicit unknown and omitted cells distinguishable', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 0 }) });
    fixture.world.setUnknown({ x: 2, y: 0, z: 0 });
    fixture.world.forgetFixtureCell({ x: 3, y: 0, z: 0 });
    const observed = await fixture.adapter.observe();
    expect(observed.cells.has('3,0,0')).toBe(false);
    const converted = worldFromObservation(observed);

    expect(worldCell(converted, '0,0,0')).toBe('free'); // explicit known air
    expect(worldCell(converted, '2,0,0')).toBe('unknown'); // explicit unknown
    expect(worldCell(converted, '3,0,0')).toBe('unknown'); // omitted is never air
    expect(worldCell(converted, '1,0,1')).toBe('unknown'); // never covered at all

    const planner = new ActionPlanner(converted, { maxExpansions: 500, yieldEvery: 16 });
    expect(planner.plan({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }).status).toBe('COMPLETE');
    // Unknown and omitted cells are a concrete observation gap, not a wall and not air.
    expect(planner.plan({ x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 0 })).toMatchObject({ status: 'NEEDS_OBSERVATION' });
    expect(planner.plan({ x: 0, y: 0, z: 0 }, { x: 3, y: 0, z: 0 })).toMatchObject({ status: 'NEEDS_OBSERVATION' });
    void fixture.clock;
  });

  it('keeps a local unknown local: the known same-frame region still plans', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }) });
    fixture.world.setUnknown({ x: 0, y: 0, z: -1 });
    const observed = await fixture.adapter.observe();
    const converted = worldFromObservation(observed);
    expect(worldCell(converted, '0,0,-1')).toBe('unknown');
    expect(worldCell(converted, '0,0,1')).toBe('free');
    expect(worldCell(converted, '0,0,0')).toBe('free');
    const planner = new ActionPlanner(converted, { maxExpansions: 500, yieldEvery: 16 });
    expect(planner.plan({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }).status).toBe('COMPLETE');
    expect(planner.plan({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -1 })).toMatchObject({ status: 'NEEDS_OBSERVATION' });
  });

  it('keeps an explicitly retracted cell unknown and never lets a later frame re-inherit it', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }) });
    fixture.world.invalidate({ x: 1, y: 0, z: 0 });
    const retracted = await fixture.adapter.observe();
    const converted = worldFromObservation(retracted);
    expect(worldCell(converted, '1,0,0')).toBe('unknown');
    // A frame that omits the retracted cell also stays unknown (no resurrected value).
    fixture.world.forgetFixtureCell({ x: 1, y: 0, z: 0 });
    fixture.adapter.advance(1);
    const laterSample = await fixture.adapter.observe();
    expect(laterSample.cells.has('1,0,0')).toBe(false);
    const later = worldFromObservation(laterSample);
    expect(worldCell(later, '1,0,0')).toBe('unknown');
  });

  it('refuses non-3D, non-authoritative, stale and gapped frames instead of converting them', async () => {
    const bridge = new FakeClientBridge();
    const legacy = new Legacy2DBodyAdapter(bridge, new ManualClock());
    const legacyObservation = await legacy.observe();
    expect(observationConversionIssue(legacyObservation)).toBe('not-3d');
    expect(() => worldFromObservation(legacyObservation)).toThrow('observation-not-3d');

    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }) });
    const current = await fixture.adapter.observe();
    expect(observationConversionIssue(current)).toBeUndefined();
    expect(observationConversionIssue(variant(current, { source: 'synthetic' }))).toBe('source-not-authoritative');
    expect(observationConversionIssue(variant(current, { freshness: 'stale' }))).toBe('not-current');
    expect(observationConversionIssue(variant(current, { gap: true }))).toBe('observation-gap');
    expect(() => worldFromObservation(variant(current, { freshness: 'stale' }))).toThrow('observation-not-current');
    expect(() => worldFromObservation(variant(current, { gap: true }))).toThrow('observation-observation-gap');
  });

  it('does not convert, plan or dispatch from a stale frame', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }) });
    fixture.adapter.setObservationOverride({ freshness: 'stale' });
    const result = await navigateToBody(fixture.adapter, fixture.clock, { x: 1, y: 0, z: 0 }, { leaseId: 'stale-lease', ownerToken: 'stale-owner' });
    expect(result.status).toBe('failed');
    expect(result.reason).toBe('observation-stale');
    expect(fixture.sink).toHaveLength(0);
  });

  it('fails closed when the legacy 2D body is the only body available', async () => {
    const bridge = new FakeClientBridge();
    const legacy = new Legacy2DBodyAdapter(bridge, new ManualClock());
    const result = await navigateToBody(legacy, new ManualClock(), { x: 1, y: 0, z: 0 }, { leaseId: 'legacy-lease', ownerToken: 'legacy-owner' });
    expect(result.status).not.toBe('confirmed');
    expect(fixtureSinkIsEmpty(bridge)).toBe(true);
  });
});

/** The legacy fake bridge never receives a 3D motion write on this path. */
function fixtureSinkIsEmpty(bridge: FakeClientBridge): boolean {
  return bridge.position.x === 0 && bridge.position.y === 0;
}

describe('the existing 2D delta fences stay intact and never become 3D authority', () => {
  const ctx: BodyContext = { serverProfileId: 'simulated', worldGenerationId: 'world-1', connectionEpoch: '1', bodyEpoch: '1', dimension: 'overworld' };
  const frame = (bridge: FakeClientBridge, sequence: string, sourceEpoch: string, baseline: 'full' | 'delta' = 'delta', now = 0) => ({
    ...bridge.snapshot(), observedAt: now, sequence, sourceEpoch, ttl: 100, baseline,
  });

  it('revokes a baseline on a sequence gap and never lets an old full preempt a newer epoch', () => {
    const bridge = new FakeClientBridge();
    const state = new WorldState(ctx, () => 0);
    const first = state.apply(frame(bridge, '1', 'epoch-a', 'full'));
    expect(first.gap).toBe(false);
    expect(first.cells['1,1']).toBe('free');
    // A skipped sequence revokes known cells instead of merging over them.
    const gapped = state.apply(frame(bridge, '3', 'epoch-a'));
    expect(gapped.gap).toBe(true);
    expect(Object.values(gapped.cells).every(cell => cell === 'unknown')).toBe(true);
    // A replay of an accepted sequence changes nothing.
    const replay = state.apply(frame(bridge, '3', 'epoch-a', 'full'));
    expect(replay.gap).toBe(true);

    const second = new WorldState(ctx, () => 0);
    second.apply(frame(bridge, '1', 'epoch-a', 'full'));
    const nextEpoch = second.apply(frame(bridge, '1', 'epoch-b', 'full'));
    expect(nextEpoch.gap).toBe(false);
    expect(nextEpoch.cells['1,1']).toBe('free');
    // A late frame from the superseded epoch cannot resurrect itself.
    expect(() => second.apply(frame(bridge, '2', 'epoch-a', 'full'))).toThrow('stale-source-epoch');
    expect(second.snapshot().gap).toBe(false);
  });

  it('does not inherit cells across epochs: a new epoch delta is unknown until its own full', () => {
    const bridge = new FakeClientBridge();
    const state = new WorldState(ctx, () => 0);
    state.apply(frame(bridge, '1', 'epoch-a', 'full'));
    bridge.block(2, 2);
    const newEpochDelta = state.apply(frame(bridge, '5', 'epoch-b', 'delta'));
    expect(newEpochDelta.gap).toBe(true);
    expect(Object.values(newEpochDelta.cells).every(cell => cell === 'unknown')).toBe(true);
    const restored = state.apply(frame(bridge, '6', 'epoch-b', 'full'));
    expect(restored.gap).toBe(false);
    expect(restored.cells['2,2']).toBe('blocked');
  });

  it('ages field evidence at read time instead of keeping a stale value current', () => {
    const bridge = new FakeClientBridge();
    const state = new WorldState(ctx, () => 500);
    const result = state.apply(frame(bridge, '1', 'epoch-a', 'full', 0));
    expect(result.fields.position.freshness).toBe('stale');
    expect(result.fields.position.available).toBe(false);
    expect(state.getInventory().count).toBeUndefined();
  });

  it('never feeds the 2D snapshot into the 3D conversion as if it were a body observation', () => {
    const bridge = new FakeClientBridge();
    const state = new WorldState(ctx, () => 0);
    state.apply(frame(bridge, '1', 'epoch-a', 'full'));
    const snapshot = state.snapshot();
    // The 2D snapshot has no 3D pose/cells contract at all; a body adapter over it is planar.
    expect(snapshot.position).toHaveProperty('y');
    const legacy = new Legacy2DBodyAdapter(bridge, new ManualClock());
    expect(observationConversionIssue(legacy.peek())).toBe('not-3d');
    expect(() => worldFromObservation(legacy.peek())).toThrow('observation-not-3d');
  });
});