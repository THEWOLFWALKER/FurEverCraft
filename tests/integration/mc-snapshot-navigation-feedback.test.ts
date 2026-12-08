import { afterEach, describe, expect, it } from 'vitest';
import { attachBodyAdapter, type BodyAdapter, type WorldObservation } from '../../src/motor/contracts.js';
import { createRuntime, type RuntimeAssembly } from '../../src/execution/factory.js';
import { FakeClientBridge } from '../../src/bridge/fake/index.js';
import { createControlServer } from '../../src/server/index.js';
import { ScriptedModelProvider, type ModelResponse } from '../../src/providers/scripted/index.js';
import { observationBinding, registerObservationProducer } from '../../src/motor/observation-authority.js';
import { buildWorld, makeFixture, mcContext, type Fixture } from '../fixtures/mc-feedback-fixture.js';

/**
 * Task 3 — end-to-end effect feedback through the real public read surface.
 *
 * SYNTHETIC/FIXTURE ONLY. This assembly is the same composition root as
 * `serve`'s loopback/simulated profile: real Fastify control server with a
 * paired browser session, the real ControlService/Router/ActionGateway, the
 * SQLite store and the offline simulated body. No real Minecraft server, no
 * real desktop input, no model network. The scripted provider only chooses
 * which existing tool to call; the router's own result is never stubbed.
 */

const PAIR_CODE = 'fixture-pair-code-not-a-secret';
/**
 * A resolved stable scope (server profile + account + world + dimension) so the public
 * reads are the scoped ones operators see. The account id is a fixture label, not a real
 * account.
 */
const harnessContext = { ...mcContext, accountId: 'fixture-account' };

type Harness = {
  runtime: RuntimeAssembly;
  fixture: Fixture;
  /** The control-plane bridge whose context is the runtime's binding identity. */
  bridge: FakeClientBridge;
  url: string;
  csrf: string;
  cookie: string;
  close(): Promise<void>;
};

const open: Harness[] = [];
afterEach(async () => { while (open.length) await open.pop()!.close(); });

async function startHarness(responses: ModelResponse[], options: { fixture?: Fixture; context?: typeof harnessContext; body?: BodyAdapter } = {}): Promise<Harness> {
  const fixture = options.fixture ?? makeFixture({ world: buildWorld(harnessContext, { width: 2 }), context: harnessContext });
  const context = options.context ?? { ...fixture.adapter.context };
  const bridge = new FakeClientBridge(16, { context });
  const runtime = createRuntime({
    // The factory's temporary simulated test assembly (see the task book's execution scope).
    profile: 'simulated',
    bridge,
    clock: fixture.clock,
    bodyAdapter: options.body ?? fixture.adapter,
    provider: new ScriptedModelProvider(responses),
  });
  const server = createControlServer(runtime, { pairing: true, pairingCode: PAIR_CODE });
  await runtime.start();
  const url = await server.listen({ port: 0, host: '127.0.0.1' });
  const paired = await fetch(url + '/api/v1/pair', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: url },
    body: JSON.stringify({ code: PAIR_CODE }),
  });
  expect(paired.status).toBe(200);
  const body = await paired.json() as { csrfToken: string };
  const setCookie = paired.headers.getSetCookie();
  expect(setCookie.length).toBeGreaterThan(0);
  const cookie = setCookie[0]!.split(';')[0]!;
  const harness: Harness = {
    runtime, fixture, bridge, url, csrf: body.csrfToken, cookie,
    close: async () => { await server.close(); await runtime.close(); },
  };
  open.push(harness);
  return harness;
}

const read = async (harness: Harness, path: string) => {
  const response = await fetch(harness.url + path, { headers: { cookie: harness.cookie } });
  expect(response.status, path).toBe(200);
  return response.json() as Promise<any>;
};

const write = (harness: Harness, requestId: string, command: string, payload: Record<string, unknown> = {}) => fetch(harness.url + '/api/v1/commands', {
  method: 'POST',
  headers: { 'content-type': 'application/json', origin: harness.url, cookie: harness.cookie, 'x-csrf-token': harness.csrf },
  body: JSON.stringify({ requestId, command, payload }),
});

const skillCall = (id: string, skill: string, args: Record<string, unknown>): ModelResponse => ({
  stopReason: 'tool_calls',
  toolCalls: [{ id, name: 'start_skill', arguments: JSON.stringify({ skill, ...args }) }],
});
const endTurn: ModelResponse = { stopReason: 'end_turn', text: 'fixture turn complete' };

type ExecutionRow = { executionId: string; skillId: string; status: string; outcome?: string; reason?: string };
type EffectRow = { effectId: string; executionId: string; status: string; intent: Record<string, unknown>; evidence: Record<string, unknown> };

const newExecutions = (before: ExecutionRow[], after: ExecutionRow[]) => after.filter(row => !before.some(previous => previous.executionId === row.executionId));

describe('paired public surface: snapshot navigation and gather feedback', () => {
  it('rejects an unpaired reader and an unpaired writer on the same routes', async () => {
    const harness = await startHarness([endTurn]);
    const unpairedRead = await fetch(harness.url + '/api/v1/status');
    expect(unpairedRead.status).toBe(401);
    expect(await unpairedRead.json()).toEqual({ error: { code: 'pairing-session-required' } });
    const unpairedWrite = await fetch(harness.url + '/api/v1/commands', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'unpaired', command: 'message', payload: { text: 'x' } }),
    });
    expect(unpairedWrite.status).toBe(401);
  });

  it('omits unavailable inventory instead of publishing a zero', async () => {
    const fixture = makeFixture({ world: buildWorld(harnessContext, { width: 2 }), context: harnessContext, adapter: { inventoryEvidence: 'missing' } });
    const harness = await startHarness([endTurn], { fixture });
    const status = await read(harness, '/api/v1/status');
    expect(status).not.toHaveProperty('inventory');
    expect(status.body).toMatchObject({ threeDimensional: true, mode: '3d' });
    expect(status.observation).toMatchObject({ freshness: 'current', gap: false });
  });

  it.each([
    { label: 'no generation in either frame', before: (s: WorldObservation) => ({ ...s, bindingGeneration: undefined }), expected: 'failed' },
    { label: 'copied self-labeled observed-server frame', before: (s: WorldObservation) => ({ ...s, source: 'observed-server' as const }), expected: 'failed' },
    { label: 'current label on aged observation', trusted: true, before: (s: WorldObservation) => ({ ...s, observedAt: 0 }), expected: 'failed' },
    { label: 'missing pre-dispatch world revision', trusted: true, before: (s: WorldObservation) => ({ ...s, worldRevision: undefined }), expected: 'failed' },
    { label: 'missing post-dispatch world revision', after: (s: WorldObservation) => ({ ...s, worldRevision: undefined }), expected: 'ambiguous' },
    { label: 'numeric growth at equal time', after: (s: WorldObservation, b: WorldObservation) => ({ ...s, observedAt: b.observedAt }), expected: 'ambiguous' },
    { label: 'numeric growth at regressed time', after: (s: WorldObservation, b: WorldObservation) => ({ ...s, observedAt: b.observedAt - 1 }), expected: 'ambiguous' },
    { label: 'opaque revision at equal time', after: (s: WorldObservation, b: WorldObservation) => ({ ...s, worldRevision: 'opaque', revision: 'other', observedAt: b.observedAt }), expected: 'ambiguous' },
    { label: 'free target with unchanged cell version', after: (s: WorldObservation, b: WorldObservation) => {
      const cells = new Map(s.cells);
      cells.set('1,0,0', { ...cells.get('1,0,0')!, revision: b.cells.get('1,0,0')!.revision });
      return { ...s, cells };
    }, expected: 'ambiguous' },
  ])('rejects unsupported gather evidence: $label', async ({ label, before, after, expected, trusted }) => {
    const fixture = makeFixture({ context: harnessContext });
    const target = { x: 1, y: 0, z: 0 };
    fixture.world.setBlock(target, 'full_cube', 'coal_ore');
    if (label === 'current label on aged observation') {
      fixture.clock.advance(501);
      fixture.adapter.advance(1); // Distinguish the real fresh frame from the trusted fault publisher's aged frame.
    } else fixture.clock.advance(25);
    const dig = fixture.adapter.digBlock.bind(fixture.adapter);
    const observe = fixture.adapter.observe.bind(fixture.adapter);
    const digSink: string[] = [];
    let previous: WorldObservation;
    // Admit an explicit local fault publisher, then corrupt fields inside that
    // producer boundary. This makes the ordering tests independent of the
    // unregistered-object checks (the first two return unregistered copies).
    const port: BodyAdapter = {
      get context() { return fixture.adapter.context; }, source: 'simulated', clock: fixture.clock,
      capabilities: fixture.adapter.capabilities, reportsMotionDispatch: true,
      observe: async options => inject(await observe(options)), peek: () => inject(fixture.adapter.peek()),
      submit: (plan, dispatch) => fixture.adapter.submit(plan, dispatch), release: owner => fixture.adapter.release(owner),
      findBlock: block => fixture.adapter.findBlock(block), digBlock: (...args) => fixture.adapter.digBlock(...args),
    };
    const producer = registerObservationProducer(port, fixture.clock, 'simulated');
    function inject(sample: WorldObservation): WorldObservation {
      const binding = producer.bind(fixture.adapter);
      const value = digSink.length > 0 && after ? after(sample, previous) : before ? before(sample) : sample;
      const signed = trusted || after || !before ? producer.sample(binding, value) : value;
      if (trusted || after) expect(observationBinding(signed, port)).toBe(binding);
      if (digSink.length === 0) previous = signed;
      return signed;
    }
    fixture.adapter.digBlock = async (pos, block, options) => {
      // Independent actual fixture action and inventory, regardless of returned sample.
      const receipt = await dig(pos, block, options);
      if (receipt.accepted) digSink.push(receipt.commandId!);
      fixture.clock.advance(20);
      return receipt;
    };
    const harness = await startHarness([skillCall('trust', 'gather_blocks', { block: 'coal_ore', count: 1 }), endTurn], { fixture, body: port });
    const response = await write(harness, 'trust', 'message', { text: 'gather coal ore' });
    expect(response.status).toBe(200);
    const dispatched = expected === 'ambiguous';
    expect(digSink).toHaveLength(dispatched ? 1 : 0);
    expect(fixture.body.inventory).toBe(dispatched ? 1 : 0);
    expect(fixture.world.get(target).cell).toBe(dispatched ? 'free' : 'blocked');
    const executions = await read(harness, '/api/v1/executions') as ExecutionRow[];
    expect(executions).toHaveLength(1);
    expect(executions[0]).toMatchObject(dispatched ? { outcome: 'ambiguous' } : { status: 'failed' });
    const effects = await read(harness, '/api/v1/effects') as { items: EffectRow[] };
    expect(effects.items).toHaveLength(dispatched ? 1 : 0);
    if (dispatched) expect(effects.items[0]).toMatchObject({ status: 'ambiguous', evidence: { commandId: digSink[0] } });
    expect(harness.runtime.store.db.prepare('SELECT status FROM effects').all()).toEqual(dispatched ? [{ status: 'ambiguous' }] : []);
  });

  it('refuses late inventory from the exact old adapter even under an identical context', async () => {
    const fixture = makeFixture({ context: { ...harnessContext } });
    const harness = await startHarness([endTurn], { fixture });
    const observe = fixture.adapter.observe.bind(fixture.adapter);
    let entered!: () => void;
    let resume!: () => void;
    const queued = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    fixture.adapter.observe = async options => { const frame = await observe(options); entered(); await gate; return frame; };
    const pending = harness.runtime.router.invoke({ name: 'get_inventory', id: 'old-port', arguments: '{}' });
    await queued;
    attachBodyAdapter(harness.bridge, makeFixture({ context: { ...harnessContext } }).adapter);
    resume();
    expect(await pending).toMatchObject({ ok: false, error: 'inventory-unavailable' });
    expect(harness.runtime.store.db.prepare('SELECT status FROM effects').all()).toEqual([]);
  });

  it('writes no effect if the dig sink resumes with a superseded frame', async () => {
    const fixture = makeFixture({ context: { ...harnessContext } });
    const target = { x: 1, y: 0, z: 0 };
    fixture.world.setBlock(target, 'full_cube', 'coal_ore');
    const dig = fixture.adapter.digBlock.bind(fixture.adapter);
    let entered!: () => void;
    let resume!: () => void;
    const queued = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    fixture.adapter.digBlock = async (...args) => { entered(); await gate; return dig(...args); };
    const harness = await startHarness([skillCall('queued-dig', 'gather_blocks', { block: 'coal_ore', count: 1 }), endTurn], { fixture });
    const pending = write(harness, 'queued-dig', 'message', { text: 'gather coal ore' });
    await queued;
    fixture.world.setBlock({ x: 0, y: 1, z: 0 }, 'full_cube', 'stone');
    resume();
    expect((await pending).status).toBe(200);
    expect(fixture.world.get(target).cell).toBe('blocked');
    expect(fixture.body.inventory).toBe(0);
    expect(await read(harness, '/api/v1/executions')).toEqual([expect.objectContaining({ status: 'failed', reason: 'dig-authority-revoked' })]);
    expect((await read(harness, '/api/v1/effects')).items).toEqual([]);
    expect(harness.runtime.store.db.prepare('SELECT status FROM effects').all()).toEqual([]);
  });

  it('does not promote a current label on an expired frame to public inventory or pose', async () => {
    const fixture = makeFixture({ context: harnessContext });
    fixture.clock.advance(600);
    fixture.adapter.setObservationOverride({ observationLagMs: 550 });
    const harness = await startHarness([endTurn], { fixture });
    const envelope = await harness.runtime.router.invoke({ name: 'get_inventory', id: 'expired', arguments: '{}' });
    expect(envelope).toMatchObject({ ok: false, error: 'inventory-unavailable' });
    expect(envelope).not.toHaveProperty('result');
    const status = await read(harness, '/api/v1/status');
    expect(status).not.toHaveProperty('inventory');
    for (const field of ['pose', 'x', 'y', 'z']) expect(status.body).not.toHaveProperty(field);
  });

  it('confirms a navigation plus harvest through executions/effects/status with an independent witness', async () => {
    const fixture = makeFixture({ world: buildWorld(harnessContext, { width: 2 }), context: harnessContext });
    fixture.world.setBlock({ x: 2, y: 0, z: 0 }, 'full_cube', 'coal_ore');
    const harness = await startHarness([skillCall('g1', 'gather_blocks', { block: 'coal_ore', count: 1 }), endTurn], { fixture });

    const before = (await read(harness, '/api/v1/executions')) as ExecutionRow[];
    expect(before).toEqual([]);
    const response = await write(harness, 'mc-normal-1', 'message', { text: 'gather the nearby coal ore' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ requestId: 'mc-normal-1', command: 'message', state: 'terminal' });

    // One request produced exactly one skill execution: the requestId -> executionId map.
    const executions = newExecutions(before, (await read(harness, '/api/v1/executions')) as ExecutionRow[]);
    expect(executions).toHaveLength(1);
    const execution = executions[0]!;
    expect(execution).toMatchObject({ skillId: 'gather_blocks', status: 'succeeded', outcome: 'confirmed' });
    expect(execution).not.toHaveProperty('reason');

    const effectsPage = await read(harness, '/api/v1/effects') as { items: EffectRow[]; total: number };
    const effects = effectsPage.items.filter(effect => effect.executionId === execution.executionId);
    expect(effects).toHaveLength(1);
    const effect = effects[0]!;
    expect(effect.status).toBe('confirmed');
    expect(effect.evidence).toMatchObject({ observedFree: true, inventoryDelta: 1, inventoryEvidence: 'complete' });
    expect(effect.evidence.beforeRevision).not.toBe(effect.evidence.afterRevision);

    const status = await read(harness, '/api/v1/status');
    expect(status).toMatchObject({ state: 'running', inventory: 1 });
    expect(status.body).toMatchObject({ threeDimensional: true, mode: '3d', source: 'simulated' });
    expect(status.observation).toMatchObject({ freshness: 'current', gap: false, threeDimensional: true, mode: '3d' });
    // The public DTO stays small: no credential material or raw packet bytes are exposed.
    const serialized = JSON.stringify({ status, effectsPage });
    expect(serialized).not.toMatch(/bearer|authorization|pairingCode|csrf/i);

    // Independent witnesses: the fixture world really lost the block and the body really gained it.
    expect(fixture.world.get({ x: 2, y: 0, z: 0 }).cell).toBe('free');
    expect(fixture.adapter.inventory).toBe(1);
    // The navigation really went through the motor sink (not a stubbed router result).
    expect(fixture.sink.filter(entry => entry.kind === 'walk').length).toBeGreaterThanOrEqual(1);
  });

  it('does not dispatch the invalidated edge after an obstacle insertion and reports no confirmed effect', async () => {
    const fixture = makeFixture({ world: buildWorld(harnessContext, { width: 2 }), context: harnessContext });
    const harness = await startHarness([skillCall('n1', 'navigate_to', { x: 3, y: 0, z: 0 }), endTurn], { fixture });
    const submit = fixture.adapter.submit.bind(fixture.adapter);
    let injected = false;
    fixture.adapter.submit = async (plan, onDispatch) => {
      const receipt = await submit(plan, onDispatch);
      if (receipt.accepted && plan.intent.kind === 'walk' && !injected) {
        injected = true;
        // A full observed wall one column ahead: every neighbouring cell of the invalidated
        // edge is known-blocked, so no side corridor is assumed either.
        for (let z = -2; z <= 2; z++) {
          fixture.world.setBlock({ x: 2, y: 0, z }, 'full_cube', 'stone');
          fixture.world.setBlock({ x: 2, y: 1, z }, 'full_cube', 'stone');
        }
      }
      return receipt;
    };

    const response = await write(harness, 'mc-obstacle-1', 'message', { text: 'walk to the far corner' });
    expect(response.status).toBe(200);
    const executions = (await read(harness, '/api/v1/executions')) as ExecutionRow[];
    expect(executions).toHaveLength(1);
    expect(executions[0]!.skillId).toBe('navigate_to');
    expect(executions[0]!.status).not.toBe('succeeded');
    // No command ever entered the invalidated edge or beyond it.
    const motions = fixture.sink.filter(entry => entry.kind === 'walk' || entry.kind === 'jump');
    expect(motions.length).toBeGreaterThan(0);
    expect(motions.every(entry => (entry.toward?.x ?? 0) <= 1)).toBe(true);
    expect(fixture.body.currentPose.x).toBeLessThan(1.6);
    // A failed navigation creates no world effect, and the surface says so honestly.
    const effects = await read(harness, '/api/v1/effects') as { items: EffectRow[] };
    expect(effects.items).toEqual([]);
    // The landed pose in the public state matches the fixture body, not the planned endpoint.
    const status = await read(harness, '/api/v1/status');
    expect(status.body.x).toBeLessThan(1.6);
  });

  it('does not confirm a harvest when the inventory did not increase', async () => {
    const fixture = makeFixture({ world: buildWorld(harnessContext, { width: 2 }), context: harnessContext, adapter: { inventoryPerDig: 0 } });
    fixture.world.setBlock({ x: 1, y: 0, z: 0 }, 'full_cube', 'coal_ore');
    const harness = await startHarness([skillCall('g2', 'gather_blocks', { block: 'coal_ore', count: 1 }), endTurn], { fixture });

    const response = await write(harness, 'mc-no-inventory-1', 'message', { text: 'gather the nearby coal ore' });
    expect(response.status).toBe(200);
    const executions = (await read(harness, '/api/v1/executions')) as ExecutionRow[];
    expect(executions).toHaveLength(1);
    expect(executions[0]!.skillId).toBe('gather_blocks');
    expect(executions[0]!.status).not.toBe('succeeded');
    expect(executions[0]!.outcome).not.toBe('confirmed');

    const effects = (await read(harness, '/api/v1/effects') as { items: EffectRow[] }).items;
    expect(effects).toHaveLength(1);
    expect(effects[0]!.status).not.toBe('confirmed');
    // The block did disappear, but that alone is not collection evidence.
    expect(effects[0]!.evidence).toMatchObject({ observedFree: true, inventoryDelta: 0, inventoryEvidence: 'complete' });
    expect(fixture.world.get({ x: 1, y: 0, z: 0 }).cell).toBe('free');
    expect((await read(harness, '/api/v1/status')).inventory).toBe(0);
  });

  it('treats a harvest reply that arrives after an epoch rollover as ambiguous and only accepts a fresh sample', async () => {
    const fixture = makeFixture({ world: buildWorld(harnessContext, { width: 2 }), context: harnessContext });
    fixture.world.setBlock({ x: 1, y: 0, z: 0 }, 'full_cube', 'coal_ore');
    const harness = await startHarness([
      skillCall('g3', 'gather_blocks', { block: 'coal_ore', count: 1 }), endTurn,
      skillCall('g4', 'gather_blocks', { block: 'coal_ore', count: 1 }), endTurn,
    ], { fixture });

    const dig = fixture.adapter.digBlock!.bind(fixture.adapter);
    let rollovers = 0;
    fixture.adapter.digBlock = async (pos, block, options) => {
      const result = await dig(pos, block, options);
      // The dispatch crossed the old binding and its reply arrives after the session rolled over.
      // Both the body sample and the control-plane context move to the new session identity.
      if (rollovers === 0) {
        rollovers = 1;
        const epoch = 'epoch-after-rollover-1';
        fixture.adapter.context.connectionEpoch = epoch;
        harness.bridge.context.connectionEpoch = epoch;
      }
      return result;
    };
    const sinkBefore = fixture.sink.length;

    const first = await write(harness, 'mc-rollover-1', 'message', { text: 'gather the nearby coal ore' });
    expect(first.status).toBe(200);
    const afterFirst = (await read(harness, '/api/v1/executions')) as ExecutionRow[];
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0]!.status).not.toBe('succeeded');
    expect(afterFirst[0]!.outcome).not.toBe('confirmed');

    const effectsAfterRollover = (await read(harness, '/api/v1/effects') as { items: EffectRow[] }).items;
    expect(effectsAfterRollover).toHaveLength(1);
    expect(effectsAfterRollover[0]!.status).toBe('ambiguous');
    expect(effectsAfterRollover[0]!.evidence).toMatchObject({ verification: 'no-trusted-successor' });
    // No retry entitlement: the old dispatch was not re-executed by the ambiguity.
    expect(fixture.sink.length).toBeGreaterThanOrEqual(sinkBefore);
    expect(fixture.sink.length - sinkBefore).toBeLessThan(40);
    // The old state is not restored: the observed context is the new epoch.
    const rolled = await read(harness, '/api/v1/status');
    expect(rolled.context.connectionEpoch).toBe('epoch-after-rollover-1');

    // A fresh, complete sample under the new binding allows a new (separately requested) action.
    fixture.world.setBlock({ x: 0, y: 0, z: 1 }, 'full_cube', 'coal_ore');
    const second = await write(harness, 'mc-rollover-2', 'message', { text: 'gather the other coal ore' });
    expect(second.status).toBe(200);
    const afterSecond = newExecutions(afterFirst, (await read(harness, '/api/v1/executions')) as ExecutionRow[]);
    expect(afterSecond).toHaveLength(1);
    expect(afterSecond[0]).toMatchObject({ skillId: 'gather_blocks', status: 'succeeded', outcome: 'confirmed' });
    const confirmed = (await read(harness, '/api/v1/effects') as { items: EffectRow[] })
      .items.filter(effect => effect.executionId === afterSecond[0]!.executionId);
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]!.status).toBe('confirmed');
  });
});