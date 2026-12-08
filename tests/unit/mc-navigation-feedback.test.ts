import { describe, expect, it } from 'vitest';
import { ActionPlanner } from '../../src/motor/action-graph.js';
import { worldFromObservation } from '../../src/motor/route.js';
import { navigateBody, navigateToBody } from '../../src/skills/navigation.js';
import { buildWorld, makeFixture, mcContext } from '../fixtures/mc-feedback-fixture.js';

/**
 * Task 2 — bounded route planning and pre-dispatch revalidation against the
 * same observation, using only the offline simulated body. No wall-clock
 * sleeps and no CI timing thresholds: the ManualClock and explicit setImmediate
 * insertion drive every budget and cancellation case.
 */

const nav = { leaseId: 'lease-nav', ownerToken: 'owner-nav' };

/** Every walk/jump command that reached the sink. Turns are recorded separately. */
const motions = (sink: ReturnType<typeof makeFixture>['sink']) => sink.filter(entry => entry.kind === 'walk' || entry.kind === 'jump');

describe('route planning only dispatches provable edges', () => {
  it.each(['initialRead', 'yaw-settle'] as const)('withholds walk on a wall first observed at %s', async point => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 0 }), start: { yaw: point === 'yaw-settle' ? 90 : 0 } });
    const observe = fixture.adapter.observe.bind(fixture.adapter);
    let reads = 0;
    let changed = false;
    fixture.adapter.observe = async options => {
      reads++;
      if (!changed && (point === 'initialRead' ? reads === 3 : fixture.sink.some(entry => entry.kind === 'turn'))) {
        changed = true;
        fixture.world.setBlock({ x: 1, y: 0, z: 0 }, 'full_cube', 'stone');
      }
      return observe(options);
    };
    const result = await navigateBody(fixture.adapter, fixture.clock, { x: 1, y: 0, z: 0 }, nav);
    expect(changed).toBe(true);
    expect(result.outcome).not.toBe('confirmed');
    expect(motions(fixture.sink)).toHaveLength(0);
    expect(fixture.sink.filter(entry => entry.kind === 'turn')).toHaveLength(point === 'initialRead' ? 0 : 1);
    expect(fixture.body.ownerToken).toBeUndefined();
  });

  it.each(['deadline', 'generation'] as const)('checks %s after a blocked read and before sending the action', async failure => {
    const context = { ...mcContext };
    const fixture = makeFixture({ context, world: buildWorld(context, { width: 0 }), start: { yaw: 90 } });
    const observe = fixture.adapter.observe.bind(fixture.adapter);
    let reads = 0;
    let resume!: () => void;
    let reached!: () => void;
    const atRead = new Promise<void>(resolve => { reached = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    fixture.adapter.observe = async options => {
      const sample = await observe(options);
      if (++reads === 3) { reached(); await gate; }
      return sample;
    };
    const run = navigateBody(fixture.adapter, fixture.clock, { x: 1, y: 0, z: 0 }, { ...nav, budget: { maxWallClockMs: 40 } });
    await atRead;
    if (failure === 'generation') context.bodyEpoch = 'next-body';
    else fixture.clock.advance(40);
    resume();
    const result = await run;
    expect(result.outcome).not.toBe('confirmed');
    expect(fixture.sink).toHaveLength(0);
    expect(result.released).toBe(true);
  });

  it.each(['world', 'world-without-live-peek', 'deadline', 'abort'] as const)('rechecks %s at the queued sink before input', async change => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 0 }) });
    const cancel = new AbortController();
    const submit = fixture.adapter.submit.bind(fixture.adapter);
    let entered!: () => void;
    let resume!: () => void;
    const queued = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    fixture.adapter.submit = async (plan, dispatch) => {
      if (plan.intent.kind === 'walk') { entered(); await gate; }
      return submit(plan, dispatch);
    };
    const run = navigateBody(fixture.adapter, fixture.clock, { x: 1, y: 0, z: 0 }, {
      ...nav, signal: cancel.signal, budget: { maxWallClockMs: 40 },
    });
    await queued;
    if (change === 'world-without-live-peek') Object.defineProperty(fixture.adapter, 'peek', { value: undefined });
    if (change === 'world' || change === 'world-without-live-peek') fixture.world.setBlock({ x: 1, y: 0, z: 0 }, 'full_cube', 'stone');
    if (change === 'deadline') fixture.clock.advance(40);
    if (change === 'abort') cancel.abort();
    resume();
    const result = await run;
    expect(result.outcome).not.toMatch(/confirmed|ambiguous/);
    expect(fixture.sink).toHaveLength(0);
    expect(fixture.body.ownerToken).toBeUndefined();
  });

  it('preserves observe-only reads without authorizing motion', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 0 }) });
    Object.defineProperty(fixture.adapter, 'peek', { value: undefined });
    expect(await fixture.adapter.observe()).toMatchObject({ freshness: 'current', source: 'simulated' });
    const result = await navigateBody(fixture.adapter, fixture.clock, { x: 1, y: 0, z: 0 }, nav);
    expect(result.outcome).toBe('failed');
    expect(result.reason).toBe('observation-live-witness-unavailable');
    expect(fixture.sink).toHaveLength(0);
  });

  it.each(['live', 'peek-lost'] as const)('cannot confirm stale arrival after terminal release (%s)', async mode => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 0 }) });
    const target = { x: 1, y: 0, z: 0 };
    const submit = fixture.adapter.submit.bind(fixture.adapter);
    const release = fixture.adapter.release.bind(fixture.adapter);
    let terminalStop = false;
    let motionCountAtChange = 0;
    fixture.adapter.submit = (plan, dispatch) => {
      if (plan.intent.kind === 'stop' && plan.commandId === `stop-${nav.ownerToken}`) terminalStop = true;
      return submit(plan, dispatch);
    };
    fixture.adapter.release = async owner => {
      await release(owner);
      if (terminalStop && !motionCountAtChange) {
        motionCountAtChange = motions(fixture.sink).length;
        if (mode === 'peek-lost') Object.defineProperty(fixture.adapter, 'peek', { value: undefined });
        fixture.world.setBlock({ ...target, y: 1 }, 'full_cube', 'stone');
      }
    };
    const result = await navigateBody(fixture.adapter, fixture.clock, target, nav);
    expect(motionCountAtChange).toBeGreaterThan(0);
    expect(motions(fixture.sink)).toHaveLength(motionCountAtChange);
    expect(result.outcome).toBe('ambiguous');
    expect(fixture.body.ownerToken).toBeUndefined();
  });

  it.each(['new-epoch', 'late-old'] as const)('does not confirm a dispatched last step from %s arrival', async failure => {
    const context = { ...mcContext };
    const fixture = makeFixture({ context, world: buildWorld(context, { width: 0 }) });
    const observe = fixture.adapter.observe.bind(fixture.adapter);
    let swapped = false;
    fixture.adapter.observe = async options => {
      if (!swapped && fixture.sink.some(entry => entry.kind === 'stop')) {
        swapped = true;
        const old = await observe(options);
        context.connectionEpoch = 'new-connection';
        return failure === 'late-old' ? old : observe(options);
      }
      return observe(options);
    };
    const result = await navigateBody(fixture.adapter, fixture.clock, { x: 1, y: 0, z: 0 }, nav);
    expect(swapped).toBe(true);
    expect(result.outcome).toBe('ambiguous');
    expect(motions(fixture.sink)).toHaveLength(1);
    expect(result.released).toBe(true);
    expect(fixture.body.ownerToken).toBeUndefined();
  });

  it('does not settle through a head obstruction on a same-cell route', async () => {
    const fixture = makeFixture({ start: { x: 0.1 } });
    const result = await navigateBody(fixture.adapter, fixture.clock, { x: 0, y: 0, z: 0 }, {
      ...nav, onProgress: stage => { if (stage === 'plan') fixture.world.setBlock({ x: 0, y: 1, z: 0 }, 'full_cube', 'stone'); },
    });
    expect(result.outcome).not.toBe('confirmed');
    expect(motions(fixture.sink)).toHaveLength(0);
  });

  it('plans the unique shortest route over known cells', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 0 }) });
    const observation = await fixture.adapter.observe();
    const world = worldFromObservation(observation);
    const planner = new ActionPlanner(world, { maxExpansions: 2_000, yieldEvery: 16 });
    const route = planner.planRoute({ x: 0, y: 0, z: 0 }, { x: 3, y: 0, z: 0 });
    expect(route.status).toBe('COMPLETE');
    expect(route.steps.map(step => step.edge.to)).toEqual([{ x: 1, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }, { x: 3, y: 0, z: 0 }]);
    expect(planner.validateRoute(route, world, { start: { x: 0, y: 0, z: 0 } })).toEqual({ ok: true });
  });

  it('stops on an inserted wall without dispatching the invalidated edge', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 0 }) });
    const submit = fixture.adapter.submit.bind(fixture.adapter);
    let injected = false;
    fixture.adapter.submit = async (plan, onDispatch) => {
      const receipt = await submit(plan, onDispatch);
      // Insert the obstacle only after the first real command is on the wire.
      if (receipt.accepted && plan.intent.kind === 'walk' && !injected) {
        injected = true;
        fixture.world.setBlock({ x: 2, y: 0, z: 0 }, 'full_cube', 'stone');
      }
      return receipt;
    };
    const result = await navigateToBody(fixture.adapter, fixture.clock, { x: 3, y: 0, z: 0 }, { ...nav, maxReplans: 3 });
    expect(result.status).not.toBe('confirmed');
    expect(result.outcome).toBe('partial');
    // A single-block corridor has no observed side cells, so the honest terminal reason is an
    // observation gap (NEEDS_OBSERVATION), not an invented wall or an invented "unreachable".
    expect(result.reasonCode).toBe('plan:NEEDS_OBSERVATION');
    expect(result.reason).toBe('unknown-geometry-not-air');
    // No command ever targeted the invalidated or a later edge.
    expect(motions(fixture.sink).every(entry => entry.toward?.x === 1)).toBe(true);
    expect(fixture.body.currentPose.x).toBeLessThan(1.6);
    // The owner releases held input on every exit path.
    expect(fixture.adapter.counters.releases).toBeGreaterThan(0);
    expect(fixture.body.ownerToken).toBeUndefined();
  });

  it('routes around a blocked cell within the replan budget when a known alternative exists', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }) });
    const submit = fixture.adapter.submit.bind(fixture.adapter);
    let injected = false;
    fixture.adapter.submit = async (plan, onDispatch) => {
      const receipt = await submit(plan, onDispatch);
      if (receipt.accepted && plan.intent.kind === 'walk' && !injected) {
        injected = true;
        fixture.world.setBlock({ x: 2, y: 0, z: 0 }, 'full_cube', 'stone');
      }
      return receipt;
    };
    const result = await navigateToBody(fixture.adapter, fixture.clock, { x: 3, y: 0, z: 0 }, { ...nav, maxReplans: 3 });
    expect(result.status).toBe('confirmed');
    expect(result.replans).toBeGreaterThanOrEqual(1);
    expect(fixture.body.currentPose.x).toBeGreaterThan(2.4);
    // The reroute went around the wall, never through it.
    expect(motions(fixture.sink).some(entry => entry.toward?.z !== 0)).toBe(true);
    expect(fixture.body.ownerToken).toBeUndefined();
  });

  it('keeps a far unrelated delta from clearing the map', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2, radius: 4 }) });
    const submit = fixture.adapter.submit.bind(fixture.adapter);
    let injected = false;
    fixture.adapter.submit = async (plan, onDispatch) => {
      const receipt = await submit(plan, onDispatch);
      if (receipt.accepted && plan.intent.kind === 'walk' && !injected) {
        injected = true;
        // Unrelated change four blocks away: expensive but observed, not on the route.
        fixture.world.setBlock({ x: 0, y: 0, z: -4 }, 'full_cube', 'stone');
      }
      return receipt;
    };
    const observation = await fixture.adapter.observe();
    const converted = worldFromObservation(observation);
    expect(converted.get({ x: 0, y: 0, z: 0 }).cell).toBe('free');
    const result = await navigateToBody(fixture.adapter, fixture.clock, { x: 2, y: 0, z: 0 }, { ...nav, maxReplans: 3 });
    expect(result.status).toBe('confirmed');
    expect(result.replans).toBe(0);
  });

  it('reports an unknown support under the next step as an observation gap, not a wall', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 0 }) });
    const submit = fixture.adapter.submit.bind(fixture.adapter);
    let injected = false;
    fixture.adapter.submit = async (plan, onDispatch) => {
      const receipt = await submit(plan, onDispatch);
      if (receipt.accepted && plan.intent.kind === 'walk' && !injected) {
        injected = true;
        fixture.world.setUnknown({ x: 2, y: -1, z: 0 });
      }
      return receipt;
    };
    const result = await navigateToBody(fixture.adapter, fixture.clock, { x: 3, y: 0, z: 0 }, { ...nav, maxReplans: 3 });
    expect(result.status).not.toBe('confirmed');
    expect(result.outcome).toBe('partial');
    expect(result.reasonCode).toBe('plan:NEEDS_OBSERVATION');
    expect(motions(fixture.sink).every(entry => entry.toward?.x === 1)).toBe(true);
  });

  it('reports a dispatch whose successor observation is lost as partial, never confirmed', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 0 }) });
    const observe = fixture.adapter.observe.bind(fixture.adapter);
    fixture.adapter.submit = (async (plan, onDispatch) => {
      const submit = fixture.adapter.constructor.prototype as unknown;
      void submit;
      const receipt = await (Object.getPrototypeOf(fixture.adapter) as { submit: typeof fixture.adapter.submit }).submit.call(fixture.adapter, plan, onDispatch);
      if (receipt.accepted) fixture.adapter.observe = async () => { throw new Error('fixture-observation-lost'); };
      return receipt;
    }) as typeof fixture.adapter.submit;
    void observe;
    const result = await navigateToBody(fixture.adapter, fixture.clock, { x: 2, y: 0, z: 0 }, { ...nav, maxReplans: 1 });
    expect(result.status).not.toBe('confirmed');
    expect(['partial', 'failed', 'ambiguous']).toContain(result.outcome);
  });
});

describe('planning budget, deadline and cancellation', () => {
  const planner = () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 0 }) });
    return { fixture, world: worldFromObservation(fixture.adapter.peek()) };
  };

  it('honours a tiny expansion budget without emitting a partial path', async () => {
    const { world } = planner();
    const bounded = new ActionPlanner(world, { maxExpansions: 1, yieldEvery: 1 });
    const route = bounded.planRoute({ x: 0, y: 0, z: 0 }, { x: 3, y: 0, z: 0 });
    expect(route.status).toBe('BUDGET_EXHAUSTED');
    expect(route.steps).toEqual([]);
    expect(route.expanded).toBeLessThanOrEqual(1);
  });

  it('does not dispatch any movement when the planner budget is insufficient', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 0 }) });
    const result = await navigateToBody(fixture.adapter, fixture.clock, { x: 3, y: 0, z: 0 }, { ...nav, planner: { maxExpansions: 1, yieldEvery: 1 } });
    expect(result.status).toBe('partial');
    expect(result.reasonCode).toBe('plan:BUDGET_EXHAUSTED');
    expect(fixture.sink).toHaveLength(0);
  });

  it('checks the deadline even when the search finishes in fewer than one yield batch', async () => {
    const { world } = planner();
    const search = new ActionPlanner(world, { maxExpansions: 5_000, yieldEvery: 256 });
    const now = () => 1_000;
    const expired = await search.planRouteAsync({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { deadline: 1_000, now });
    expect(expired.status).toBe('BUDGET_EXHAUSTED');
    expect(expired.steps).toEqual([]);
  });

  it('checks cancellation even when the search finishes in fewer than one yield batch', async () => {
    const { world } = planner();
    const search = new ActionPlanner(world, { maxExpansions: 5_000, yieldEvery: 256 });
    const controller = new AbortController();
    controller.abort('operator-stop');
    const canceled = await search.planRouteAsync({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { signal: controller.signal });
    expect(canceled.status).toBe('CANCELED');
    expect(canceled.steps).toEqual([]);
  });

  it.each(['abort', 'deadline'] as const)('does no more geometry reads after %s in setImmediate', async stop => {
    const { world } = planner();
    const search = new ActionPlanner(world, { maxExpansions: 5_000, yieldEvery: 1 });
    const controller = new AbortController();
    let queries = 0, beforeYield = 0, now = 0;
    const query = world.queryAabb.bind(world);
    world.queryAabb = bounds => { queries++; return query(bounds); };
    setImmediate(() => {
      beforeYield = queries;
      if (stop === 'abort') controller.abort('operator-stop');
      else now = 1;
    });
    const ended = await search.planRouteAsync({ x: 0, y: 0, z: 0 }, { x: 3, y: 0, z: 0 }, { signal: controller.signal, deadline: 1, now: () => now });
    expect(ended.status).toBe(stop === 'abort' ? 'CANCELED' : 'BUDGET_EXHAUSTED');
    expect(ended.steps).toEqual([]);
    expect(beforeYield).toBeGreaterThan(0);
    expect(queries).toBe(beforeYield);
  });

  it('never expands beyond the configured cap and never reports an expansion-budget stop as unreachable', async () => {
    const { world } = planner();
    const bounded = new ActionPlanner(world, { maxExpansions: 2, yieldEvery: 1 });
    const route = await bounded.planRouteAsync({ x: 0, y: 0, z: 0 }, { x: 3, y: 0, z: 0 }, { now: () => 0 });
    expect(route.status).toBe('BUDGET_EXHAUSTED');
    expect(route.expanded).toBeLessThanOrEqual(2);
    expect(route.reason).not.toMatch(/unreachable|no-path/i);
  });

  it('does not reset the whole-run control budget by replanning', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }) });
    const result = await navigateToBody(fixture.adapter, fixture.clock, { x: 3, y: 0, z: 0 }, {
      ...nav, maxReplans: 3, budget: { maxTicks: 2, maxTicksPerStep: 40 },
    });
    expect(result.status).not.toBe('confirmed');
    expect(result.ticks).toBeLessThanOrEqual(2);
    expect(result.reasonCode).toBe('control-budget-exhausted');
    // Held input is still released after a budget stop.
    expect(fixture.body.ownerToken).toBeUndefined();
  });

  it('stops consuming replans at the configured bound instead of looping', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 2 }) });
    const submit = fixture.adapter.submit.bind(fixture.adapter);
    let walls = 0;
    fixture.adapter.submit = async (plan, onDispatch) => {
      const receipt = await submit(plan, onDispatch);
      if (receipt.accepted && (plan.intent.kind === 'walk' || plan.intent.kind === 'jump')) {
        // Every accepted motion invalidates the remaining route: the run must exhaust its
        // bounded replans, never loop forever.
        walls += 1;
        fixture.world.setBlock({ x: Math.floor(fixture.body.currentPose.x) + 1, y: 0, z: Math.floor(fixture.body.currentPose.z) }, 'full_cube', 'stone');
      }
      return receipt;
    };
    const result = await navigateToBody(fixture.adapter, fixture.clock, { x: 3, y: 0, z: 0 }, { ...nav, maxReplans: 2 });
    expect(result.status).not.toBe('confirmed');
    expect(result.replans).toBeLessThanOrEqual(2);
    expect(walls).toBeGreaterThan(0);
    expect(fixture.body.ownerToken).toBeUndefined();
  });

  it('keeps a canceled run canceled and released without dispatching', async () => {
    const fixture = makeFixture({ world: buildWorld(mcContext, { width: 0 }) });
    const controller = new AbortController();
    controller.abort('operator-stop');
    const result = await navigateToBody(fixture.adapter, fixture.clock, { x: 2, y: 0, z: 0 }, { ...nav, signal: controller.signal });
    expect(result.status).toBe('canceled');
    expect(fixture.sink).toHaveLength(0);
    expect(result.released).toBe(true);
  });
});