import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FakeClientBridge } from '../../../src/bridge/fake/index.js';
import { createRuntime } from '../../../src/execution/factory.js';
import { commandScopeFor } from '../../../src/control/service.js';
import { ProviderError } from '../../../src/providers/shared.js';
import { describe, expect, it, vi } from 'vitest';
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

  it('keeps missing inventory evidence distinct from a zero count', async () => {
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

  it('observes a delayed walk only on its third virtual tick, never on acceptance', async () => {
    const clock = new ManualClock();
    const adapter = createSimulatedBodyAdapter(context, clock, { radius: 3, latencyTicks: 3 });
    const before = await adapter.observe();
    const dispatch = vi.fn();
    expect(await adapter.submit(plan(), dispatch)).toMatchObject({ accepted: true });
    adapter.advance(2);
    const pending = await adapter.observe();
    expect(pending.revision).not.toBe(before.revision);
    expect(pending.pose.x).toBe(before.pose.x);
    adapter.advance(1);
    const applied = await adapter.observe();
    expect(applied.pose.x).toBeGreaterThan(before.pose.x);
    expect(applied.observedAt - before.observedAt).toBe(60);
    expect(dispatch).toHaveBeenCalledTimes(1);
    await adapter.release('fixture-owner');
    adapter.advance(3);
    expect((await adapter.observe()).pose.x).toBe(applied.pose.x);
  });

  it('does not confirm a lost pickup or replay its unknown request after SQLite recovery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fec-fixture-recover-'));
    const db = join(dir, 'fixture.sqlite');
    const ore = { x: 1, y: 0, z: 0 };
    const request = { requestId: 'lost-pickup', command: 'message', payload: { text: 'Gather coal ore.' } };
    function open(epoch: string) {
      const scope = { ...context, bodyEpoch: epoch, connectionEpoch: epoch };
      const clock = new ManualClock();
      const adapter = createSimulatedBodyAdapter(scope, clock, { radius: 3, inventoryPerDig: 0 });
      adapter.world.setBlock(ore, 'full_cube', 'coal_ore');
      const dig = vi.spyOn(adapter, 'digBlock');
      let calls = 0;
      const runtime = createRuntime({ db, profile: 'simulated-3d', clock, bodyAdapter: adapter,
        bridge: new FakeClientBridge(16, { context: scope }), modelProvider: 'openai',
        transport: { async post() {
          if (++calls > 1) throw new ProviderError('fixture-response-lost');
          return { choices: [{ message: { content: null, tool_calls: [{ id: 'dig', type: 'function', function: {
            name: 'start_skill', arguments: JSON.stringify({ skill: 'gather_blocks', block: 'coal_ore', count: 1 }),
          } }] }, finish_reason: 'tool_calls' }] };
        } },
      });
      return { runtime, adapter, dig, calls: () => calls };
    }
    const first = open('1');
    let reopened: ReturnType<typeof open> | undefined;
    try {
      await first.runtime.start();
      const receipt = await first.runtime.control.command(request);
      expect(receipt).toMatchObject({ state: 'unknown', code: 'model-turn-incomplete' });
      expect(first.dig).toHaveBeenCalledTimes(1);
      expect(first.adapter.world.get(ore).cell).toBe('free');
      first.adapter.advance(2);
      expect(observationInventory(await first.adapter.observe())).toEqual({ status: 'complete', count: 0 });
      const effects = first.runtime.store.listEffects();
      expect(effects).toMatchObject([{ status: 'partial', evidence: { inventoryDelta: 0, observedFree: true } }]);
      expect(await first.runtime.control.command(request)).toEqual(receipt);
      expect(first.dig).toHaveBeenCalledTimes(1);
      await first.runtime.close();
      reopened = open('2');
      const { runtime, adapter, dig } = reopened;
      await runtime.start();
      expect(runtime.store.getActionReceipt(commandScopeFor(adapter.context), request.requestId)).toMatchObject({ status: 'unknown' });
      expect(await runtime.control.command({ requestId: 'recover', command: 'recover', payload: {} })).toMatchObject({ state: 'terminal' });
      expect(await runtime.control.command(request)).toEqual(receipt);
      expect(reopened.calls()).toBe(0);
      expect(dig).not.toHaveBeenCalled();
      expect(adapter.world.get(ore).cell).toBe('blocked');
      expect(runtime.store.listEffects()).toEqual(effects);
    } finally {
      await (reopened ?? first).runtime.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
