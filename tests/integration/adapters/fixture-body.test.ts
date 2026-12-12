import { describe, expect, it } from 'vitest';
import { ManualClock, type BodyContext } from '../../../src/contracts/index.js';
import { createSimulatedBodyAdapter } from '../../../src/fixtures/body-adapter.js';
import { observationInventory } from '../../../src/motor/contracts.js';
import type { MotionPlan } from '../../../src/motor/contracts.js';

const context: BodyContext = {
  serverProfileId: 'fixture-only',
  worldGenerationId: 'fixture-world',
  accountId: 'offline-fixture',
  bodyEpoch: 'body-1',
  connectionEpoch: 'connection-1',
  dimension: 'overworld',
};

function plan(overrides: Partial<MotionPlan> = {}): MotionPlan {
  return {
    commandId: 'fixture-command-1',
    ownerToken: 'fixture-owner',
    leaseId: 'fixture-lease',
    issuedAt: 0,
    deadline: 10_000,
    maxAge: 10_000,
    context,
    observationRef: '1',
    intent: { kind: 'walk', direction: { x: 1, y: 0, z: 0 }, toward: { x: 1, y: 0, z: 0 } },
    ...overrides,
  };
}

describe('simulated fixture body adapter (offline provenance)', () => {
  it('accepts a valid motion plan and records a dispatchable fixture sink result', async () => {
    const clock = new ManualClock();
    const adapter = createSimulatedBodyAdapter(context, clock);

    const receipt = await adapter.submit(plan());

    expect(receipt).toMatchObject({ commandId: 'fixture-command-1', accepted: true });
    expect(adapter.counters).toMatchObject({ submitted: 1, accepted: 1, rejected: 0 });
    expect(adapter.source).toBe('simulated');
  });

  it('rejects stale context and expired plans without sending to the fixture body', async () => {
    const clock = new ManualClock();
    const adapter = createSimulatedBodyAdapter(context, clock);

    const wrongContext = await adapter.submit(plan({ context: { ...context, bodyEpoch: 'old-body' } }));
    const expired = await adapter.submit(plan({ commandId: 'expired', deadline: -1 }));

    expect(wrongContext).toMatchObject({ commandId: 'fixture-command-1', accepted: false, reason: 'context-mismatch' });
    expect(expired).toMatchObject({ commandId: 'expired', accepted: false, reason: 'input-expired' });
    expect(adapter.counters).toMatchObject({ submitted: 2, accepted: 0, rejected: 2 });
  });

  it('labels delayed observations stale and never treats them as confirmation evidence', async () => {
    const clock = new ManualClock();
    const adapter = createSimulatedBodyAdapter(context, clock, { observationRadius: 4 });
    adapter.setObservationOverride({ freshness: 'stale', observationLagMs: 500 });

    const observation = await adapter.observe();

    expect(observation.source).toBe('simulated');
    expect(observation.freshness).toBe('stale');
    expect(observation.observedAt).toBeLessThanOrEqual(clock.now() - 500);
    expect(observationInventory(observation)).toMatchObject({ status: 'unknown', reason: 'observation-stale' });
  });

  it('keeps missing/lost inventory evidence unknown and does not replay a command', async () => {
    const clock = new ManualClock();
    const adapter = createSimulatedBodyAdapter(context, clock, { inventoryEvidence: 'missing' });

    const before = await adapter.observe();
    const receipt = await adapter.submit(plan());
    const after = await adapter.observe();

    expect(receipt.accepted).toBe(true);
    expect(observationInventory(before)).toMatchObject({ status: 'missing' });
    expect(observationInventory(after)).toMatchObject({ status: 'missing' });
    expect(adapter.counters.submitted).toBe(1);
    expect(adapter.counters.accepted).toBe(1);
    expect(observationInventory(after).status).not.toBe('complete');
  });
});
