import { describe, expect, it } from 'vitest';
import { makeFixture, buildWorld, mcContext } from '../fixtures/mc-feedback-fixture.js';
import { observationInventory, type WorldObservation } from '../../src/motor/contracts.js';
import { McChangeTracker, MC_CHANGE_MAX_BYTES, unknownMcChangeSummary, type McActionFeedback } from '../../src/agent/mc-change-summary.js';

const action = (target: { x: number; y: number; z?: number }): McActionFeedback => ({
  executionId: 'exec-summary', skillId: 'gather_blocks', status: 'succeeded', outcome: 'confirmed',
  effects: [{ status: 'confirmed', target }],
});

function trusted(observation: WorldObservation, goalId = 'goal-1', scopeKey = goalId) {
  return { available: true, observation, trusted: true, sequence: observation.revision, goalId, scopeKey } as const;
}

describe('MC goal-relevant change summary', () => {
  it('a confirmed preview is one-shot even when its event reappears under the same partition key', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }) });
    const tracker = new McChangeTracker();
    const before = trusted(await fixture.adapter.observe());
    fixture.world.setBlock({ x: 1, y: 0, z: 0 }, 'full_cube', 'stone');
    const after = trusted(await fixture.adapter.observe());
    tracker.summarize(before);
    const first = tracker.preview(after);
    const stillInFlight = tracker.preview(after);
    expect(first.summary.items).toContainEqual(expect.objectContaining({ kind: 'obstacle-inserted' }));
    first.confirmDelivery();
    expect(tracker.preview(after).summary.items).toEqual([]);
    // Overflow the bounded partition cache, then recreate this partition with the same event key.
    for (let i = 0; i < 32; i++) tracker.preview({ ...before, scopeKey: `other-${i}` });
    tracker.summarize(before);
    expect(tracker.preview(after).summary.items).toEqual(first.summary.items);
    first.confirmDelivery();
    stillInFlight.confirmDelivery();
    expect(tracker.preview(after).summary.items).toEqual(first.summary.items);
  });

  it('does not fabricate an observation when none is available', () => {
    const summary = unknownMcChangeSummary('goal-1');
    expect(summary.observationState).toBe('unknown');
    expect(summary.source).toBe('unknown');
    expect(summary.freshness).toBe('unknown');
    expect(summary.gap).toBe(true);
    expect(summary.items).toEqual([expect.objectContaining({ kind: 'connection-unavailable' })]);
    expect(JSON.stringify(summary)).not.toContain('"cell"');
  });

  it('does not leak account/raw scope and uses a bounded epoch alias', async () => {
    const fixture = makeFixture({ world: buildWorld({ ...mcContext, accountId: 'secret-account' }, { width: 2 }) });
    const summary = new McChangeTracker().summarize(trusted(await fixture.adapter.observe()));
    expect(summary.epoch).toMatch(/^ep_[a-f0-9]{12}$/);
    const bytes = JSON.stringify(summary);
    expect(bytes).not.toContain('secret-account');
    expect(bytes).not.toContain('mc-feedback-fixture');
    expect(bytes).not.toContain('world-1');
    expect(bytes).not.toContain('epoch-1');
  });

  it('distinguishes observed-empty from unknown and reports a target obstacle once', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }) });
    const tracker = new McChangeTracker();
    const initial = await fixture.adapter.observe();
    const empty = tracker.summarize(trusted(initial));
    expect(empty.observationState).toBe('observed-empty');
    expect(empty.baseline).toBe('none');
    expect(empty.items).toEqual([]);

    fixture.world.setBlock({ x: 1, y: 0, z: 0 }, 'full_cube', 'stone');
    const blocked = await fixture.adapter.observe();
    const summary = tracker.summarize({ ...trusted(blocked), actions: [action({ x: 1, y: 0, z: 0 })] });
    expect(summary.observationState).toBe('observed-changes');
    expect(summary.source).toBe('simulated');
    expect(summary.freshness).toBe('current');
    const obstacle = summary.items.find(item => item.kind === 'obstacle-inserted');
    expect(obstacle).toMatchObject({ cell: '1,0,0', from: 'free', to: 'blocked', goalRelevant: true, source: 'simulated' });
    expect(obstacle?.revisions).toMatch(/^\d+->\d+$/);

    const again = tracker.summarize({ ...trusted(blocked), actions: [action({ x: 1, y: 0, z: 0 })] });
    expect(again.observationState).toBe('observed-empty');
    expect(again.items.some(item => item.kind === 'obstacle-inserted')).toBe(false);
  });

  it('reports observed-free only with real free coverage and turns withdrawn cells into unknown', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }) });
    const tracker = new McChangeTracker();
    fixture.world.setBlock({ x: 1, y: 0, z: 0 }, 'full_cube', 'stone');
    const blocked = await fixture.adapter.observe();
    tracker.summarize(trusted(blocked, 'goal-free', 'goal-free'));
    fixture.world.setAir({ x: 1, y: 0, z: 0 });
    const free = await fixture.adapter.observe();
    const cleared = tracker.summarize({ ...trusted(free, 'goal-free', 'goal-free'), actions: [action({ x: 1, y: 0, z: 0 })] });
    expect(cleared.items.find(item => item.kind === 'cell-observed-free')).toMatchObject({ cell: '1,0,0', from: 'blocked', to: 'free' });

    // Explicit unknown is pending observation, not air.
    fixture.world.setUnknown({ x: 1, y: 0, z: 0 });
    const unknown = await fixture.adapter.observe();
    const pending = tracker.summarize({ ...trusted(unknown, 'goal-free', 'goal-free'), actions: [action({ x: 1, y: 0, z: 0 })] });
    expect(pending.items.find(item => item.kind === 'cell-pending-observation')).toMatchObject({ cell: '1,0,0', from: 'free', to: 'unknown' });

    // Coverage withdrawal is also pending/unknown, never free/air.
    fixture.world.setBlock({ x: 2, y: 0, z: 0 }, 'full_cube', 'stone');
    const covered = await fixture.adapter.observe();
    tracker.summarize({ ...trusted(covered, 'goal-withdraw', 'goal-withdraw'), actions: [action({ x: 2, y: 0, z: 0 })] });
    fixture.world.forgetFixtureCell({ x: 2, y: 0, z: 0 });
    const withdrawn = await fixture.adapter.observe();
    const withdrawnSummary = tracker.summarize({ ...trusted(withdrawn, 'goal-withdraw', 'goal-withdraw'), actions: [action({ x: 2, y: 0, z: 0 })] });
    expect(withdrawnSummary.items.find(item => item.kind === 'cell-pending-observation' && item.cell === '2,0,0')).toMatchObject({
      cell: '2,0,0', from: 'blocked', to: 'unknown', detail: 'cell-withdrawn',
    });
    expect(withdrawnSummary.items.some(item => item.kind === 'cell-observed-free')).toBe(false);
  });

  it('reports inventory correlation only as unconfirmed and never treats missing as zero', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }) });
    const tracker = new McChangeTracker();
    const before = await fixture.adapter.observe();
    expect(observationInventory(before)).toMatchObject({ status: 'complete' });
    tracker.summarize(trusted(before));

    fixture.world.setAir({ x: -2, y: 0, z: 0 });
    const unchanged = await fixture.adapter.observe();
    const noAction = tracker.summarize(trusted(unchanged));
    expect(noAction.items.some(item => item.kind === 'inventory-not-increased')).toBe(false);

    const actionTracker = new McChangeTracker();
    actionTracker.summarize(trusted(before));
    const unchangedAfterAction = actionTracker.summarize({
      ...trusted(unchanged),
      actions: [{ executionId: 'exec-dig', skillId: 'dig_one', status: 'running', effects: [{ status: 'may-have-dispatched' }] } as McActionFeedback],
    });
    const notIncreased = unchangedAfterAction.items.find(item => item.kind === 'inventory-not-increased');
    expect(notIncreased).toMatchObject({
      previousCount: (observationInventory(before) as { count: number }).count,
      count: (observationInventory(before) as { count: number }).count,
      detail: 'inventory-delta-unconfirmed', causality: 'unconfirmed',
    });
    expect(JSON.stringify(unchangedAfterAction)).not.toContain('after-action');

    const missingFixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }), adapter: { inventoryEvidence: 'missing' } });
    const missingTracker = new McChangeTracker();
    missingTracker.summarize(trusted(await missingFixture.adapter.observe()));
    missingFixture.world.setAir({ x: -2, y: 0, z: 0 });
    const missingSummary = missingTracker.summarize(trusted(await missingFixture.adapter.observe()));
    expect(missingSummary.items.find(item => item.kind === 'inventory-unavailable')).toMatchObject({ detail: 'inventory-missing' });
    expect(JSON.stringify(missingSummary)).not.toContain('"count":0');
  });

  it('rejects stale/gap/untrusted/non-successor frames and never compares them', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }) });
    const tracker = new McChangeTracker();
    const current = await fixture.adapter.observe();
    tracker.summarize(trusted(current));

    fixture.adapter.setObservationOverride({ freshness: 'stale' });
    const stale = await fixture.adapter.observe();
    const staleSummary = tracker.summarize({ available: true, observation: stale, trusted: false, sequence: stale.revision, scopeKey: 'goal-1' });
    expect(staleSummary.observationState).toBe('unknown');
    expect(staleSummary.freshness).toBe('stale');
    expect(staleSummary.items).toContainEqual(expect.objectContaining({ kind: 'observation-stale' }));

    fixture.adapter.setObservationOverride({ gap: true, freshness: 'current' });
    const gap = await fixture.adapter.observe();
    const gapSummary = tracker.summarize({ available: true, observation: gap, trusted: false, sequence: gap.revision, scopeKey: 'goal-1' });
    expect(gapSummary.items).toContainEqual(expect.objectContaining({ kind: 'observation-gap' }));

    const disconnected = tracker.summarize({ available: false, scopeKey: 'goal-1' });
    expect(disconnected.observationState).toBe('unknown');
    expect(disconnected.items).toContainEqual(expect.objectContaining({ kind: 'connection-unavailable' }));

    fixture.adapter.setObservationOverride(undefined);
    fixture.world.setBlock({ x: 1, y: 0, z: 0 }, 'full_cube', 'stone');
    const next = await fixture.adapter.observe();
    // A same-sequence payload change is not a successor.
    const forged = tracker.summarize({ available: true, observation: { ...next, revision: current.revision }, trusted: true, sequence: current.revision, scopeKey: 'goal-1' });
    expect(forged.items).toContainEqual(expect.objectContaining({ kind: 'observation-not-successor' }));
    expect(forged.items.some(item => item.kind === 'obstacle-inserted')).toBe(false);
  });

  it('partitions baseline and delivery by session/goal and resumes truncated events instead of losing them', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }) });
    const tracker = new McChangeTracker();
    const before = await fixture.adapter.observe();
    tracker.summarize(trusted(before, 'goal-a', 'session-a|goal-a'));
    fixture.world.setBlock({ x: 1, y: 0, z: 0 }, 'full_cube', 'stone');
    fixture.world.setBlock({ x: 0, y: 0, z: 1 }, 'full_cube', 'stone');
    const after = await fixture.adapter.observe();
    const first = tracker.summarize({ ...trusted(after, 'goal-a', 'session-a|goal-a'), maxItems: 1, maxBytes: 2048 });
    expect(first.truncated).toBe(true);
    expect(first.items).toHaveLength(1);
    const firstKey = first.items[0]!.cell;

    // Another goal/session has its own baseline and does not consume A's pending event.
    const other = tracker.summarize({ ...trusted(after, 'goal-b', 'session-b|goal-b') });
    expect(other.observationState).toBe('observed-empty');
    expect(other.items.some(item => item.kind === 'obstacle-inserted')).toBe(false);

    const resumed = tracker.summarize({ ...trusted(after, 'goal-a', 'session-a|goal-a'), maxItems: 8, maxBytes: 2048 });
    const cells = resumed.items.filter(item => item.kind === 'obstacle-inserted').map(item => item.cell);
    expect(resumed.items.some(item => item.kind === 'obstacle-inserted')).toBe(true);
    expect(cells.length).toBe(1);
    expect(cells).not.toContain(firstKey);
  });

  it('enforces a single serialized hard byte cap and reports truncation', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 3, radius: 4 }) });
    const tracker = new McChangeTracker();
    tracker.summarize(trusted(await fixture.adapter.observe()));
    for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) fixture.world.setBlock({ x, y: 0, z }, 'full_cube', 'stone');
    const after = await fixture.adapter.observe();
    const summary = tracker.summarize({ ...trusted(after), maxItems: 8, maxBytes: 700 });
    expect(summary.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(summary), 'utf8')).toBeLessThanOrEqual(700);
    const tiny = tracker.summarize({ ...trusted(after), maxItems: 8, maxBytes: 256 });
    expect(Buffer.byteLength(JSON.stringify(tiny), 'utf8')).toBeLessThanOrEqual(256);
    expect(MC_CHANGE_MAX_BYTES).toBeGreaterThanOrEqual(2048);
  });
});
