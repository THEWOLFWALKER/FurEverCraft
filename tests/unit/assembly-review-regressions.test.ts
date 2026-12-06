import { describe, expect, it, vi } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { createClientOfflineBridge } from '../../src/bridge/client-offline.js';
import { FakeClientBridge } from '../../src/bridge/fake/index.js';
import { EventHub } from '../../src/diagnostics/events.js';
import { resolveStableScope } from '../../src/contracts/context.js';
import { memoryScopeToStableScope } from '../../src/autonomous/memory.js';
import { createRuntime } from '../../src/execution/factory.js';
import { Executor, InputArbiter } from '../../src/execution/runtime.js';
import { SQLiteStore } from '../../src/persistence/store.js';
import { ProviderError } from '../../src/providers/shared.js';
import { createControlServer } from '../../src/server/index.js';

describe('assembly review regressions', () => {
  it('paginates older durable events before advancing into the ring tail', () => {
    const store = new SQLiteStore(':memory:');
    try {
      const hub = new EventHub(2, store);
      for (let n = 1; n <= 6; n++) hub.publish('review.event', { n }, true);
      expect(hub.read('0', 100).events.map(event => event.seq)).toEqual(['1', '2', '3', '4', '5', '6']);
      const actual: string[] = [];
      let cursor = '0';
      for (let page = 0; page < 3; page++) {
        const next = hub.read(cursor, 2);
        expect(next.gap).toBe(false);
        actual.push(...next.events.map(event => event.seq));
        cursor = next.scannedCursor;
      }
      expect(actual).toEqual(['1', '2', '3', '4', '5', '6']);
    } finally { store.close(); }
  });

  it('marks events as durable only after SQLite accepts them', () => {
    expect(new EventHub().publish('review.requested-durability', {}, true).durable).toBe(false);
    const store = new SQLiteStore(':memory:');
    try {
      const hub = new EventHub(2, store);
      store.db.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON critical_events WHEN NEW.kind = 'review.fail' BEGIN SELECT RAISE(ABORT, 'fixture audit failed'); END;");
      expect(() => hub.publish('review.fail', {}, true)).toThrow('fixture audit failed');
      expect(hub.publish('review.saved', {}, true)).toMatchObject({ durable: true, seq: '1' });
      expect(hub.read()).toMatchObject({ gap: false, scannedCursor: '1' });
    } finally { store.close(); }
  });

  it('replays visible SSE events after a hidden other-world event without emitting a gap', async () => {
    const runtime = createRuntime();
    const server = createControlServer(runtime, { pollMs: 10 });
    try {
      await runtime.start();
      const cursor = `${runtime.session.events.bootEpoch}:${runtime.control.eventsHead()}`;
      runtime.session.events.publish('review.foreign', {}, true, { ...runtime.bridge.context, serverProfileId: 'different' });
      runtime.session.events.publish('review.visible', {}, true, runtime.bridge.context);
      const url = await server.listen({ host: '127.0.0.1', port: 0 });
      const response = await fetch(`${url}/api/v1/events/stream?cursor=${cursor}`, { signal: AbortSignal.timeout(2_000) });
      const reader = response.body!.getReader();
      let raw = '';
      try {
        while (!/event: snapshot\ndata: [^\n]+\n\n/.test(raw)) {
          const chunk = await reader.read();
          if (chunk.done) break;
          raw += Buffer.from(chunk.value).toString('utf8');
        }
      } finally { await reader.cancel(); }
      const kinds = [...raw.matchAll(/^event: (.*)$/gm)].map(match => match[1]);
      expect(kinds).toContain('review.visible');
      expect(kinds.indexOf('snapshot')).toBeGreaterThan(kinds.indexOf('review.visible'));
      expect(kinds).not.toContain('gap');
      expect(kinds).not.toContain('review.foreign');
    } finally { await server.close(); await runtime.close(); }
  });

  it('executes one scheduled write without its own effect events causing another decision', async () => {
    const bridge = new FakeClientBridge(12, { context: { accountId: 'scheduled-fixture' } });
    const dispatch = vi.spyOn(bridge, 'dispatchChat');
    const provider = {
      async complete(messages: readonly { role: string }[]) {
        if (messages.at(-1)?.role === 'tool') return { stopReason: 'end_turn', text: 'done' };
        return { stopReason: 'tool_calls', toolCalls: [{ id: 'chat', name: 'send_chat', arguments: '{"text":"send once"}' }] };
      }, cancel() {},
    };
    const runtime = createRuntime({ bridge, provider });
    try {
      await runtime.start();
      await runtime.control.command({ requestId: 'goal', command: 'goal.set', payload: { goalId: 'review', text: 'send once' } });
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
      await delay(90);
      expect(dispatch).toHaveBeenCalledOnce();
      expect(runtime.store.listEffects().map(effect => effect.status)).toEqual(['confirmed']);
    } finally { await runtime.close(); }
  });

  it('drops a user intent that failed before any tool turn from the next model request', async () => {
    const userMessages: unknown[][] = [];
    const runtime = createRuntime({ modelProvider: 'openai', transport: { async post(_url, body) {
      userMessages.push((body as { messages: Array<{ role: string; content: unknown }> }).messages.filter(item => item.role === 'user').map(item => item.content));
      if (userMessages.length === 1) throw new ProviderError('fixture-provider-unavailable', 401);
      return { choices: [{ message: { content: 'new answer' }, finish_reason: 'stop' }] };
    } } });
    try {
      await runtime.start();
      const message = (text: string) => runtime.control.command({ requestId: text, command: 'message', payload: { text } });
      expect((await message('old instruction')).state).toBe('rejected');
      expect((await message('new question')).state).toBe('terminal');
      expect(userMessages).toEqual([['old instruction'], ['new question']]);
    } finally { await runtime.close(); }
  });

  it('keeps the write receipt and replays an incomplete model turn without dispatching again', async () => {
    const bridge = new FakeClientBridge();
    const dispatch = vi.spyOn(bridge, 'dispatchChat');
    let calls = 0;
    const runtime = createRuntime({ bridge, modelProvider: 'openai', transport: { async post() {
      if (++calls === 1) return { choices: [{ message: { content: null, tool_calls: [{
        id: 'send', type: 'function', function: { name: 'send_chat', arguments: '{"text":"sent before provider failure"}' },
      }] }, finish_reason: 'tool_calls' }] };
      throw new ProviderError('fixture-provider-unavailable', 401);
    } } });
    try {
      await runtime.start();
      const request = { requestId: 'send', command: 'message', payload: { text: 'send once' } };
      const receipt = await runtime.control.command(request);
      expect(receipt).toMatchObject({ state: 'unknown', code: 'model-turn-incomplete', result: { toolTurnsCompleted: 1 } });
      expect(runtime.store.listEffects().map(effect => effect.status)).toEqual(['confirmed']);
      expect(await runtime.control.command(request)).toEqual(receipt);
      expect(dispatch).toHaveBeenCalledOnce();
      expect(calls).toBe(2);
    } finally { await runtime.close(); }
  });

  it('does not report zero executions for an unresolved client-offline scope', async () => {
    const runtime = createRuntime({ profile: 'client-offline', ...createClientOfflineBridge() });
    try {
      await runtime.start();
      expect(runtime.control.status()).toMatchObject({ state: 'read-only', executions: undefined });
    } finally { await runtime.close(); }
  });

  it('rejects an unbound game goal without creating a placeholder world scope', async () => {
    const runtime = createRuntime({ profile: 'client-offline', ...createClientOfflineBridge() });
    try {
      await runtime.start();
      const result = await runtime.control.command({ requestId: 'goal', command: 'goal.set', payload: { goalId: 'unbound', text: 'walk' } });
      expect(result).toMatchObject({ state: 'rejected', code: 'goal-scope-unresolved' });
      expect(runtime.store.getGoal('unbound')).toBeUndefined();
    } finally { await runtime.close(); }
  });

  it('treats the offline dimension sentinel as unresolved through both identity field names', () => {
    const { dimension, ...bridgeContext } = createClientOfflineBridge().body.context;
    const identity = { ...bridgeContext, accountId: 'fixture-account', worldGenerationId: 'fixture-world' };
    const unresolved = { status: 'unresolved', missing: ['dimensionId'] };
    expect(resolveStableScope({ ...identity, dimension })).toEqual(unresolved);
    expect(resolveStableScope({ ...identity, dimensionId: dimension } as typeof identity)).toEqual(unresolved);
    expect(memoryScopeToStableScope({ ...identity, dimensionId: dimension })).toBeUndefined();
    // Only the dimension sentinel is reserved; identity fields are opaque IDs.
    expect(resolveStableScope({ ...identity, accountId: 'unknown', worldGenerationId: 'unbound', dimension: 'fixture:unknown' })).toMatchObject({ status: 'resolved' });
  });

  it('does not admit a goal while an identified offline session still has unknown dimension', async () => {
    const assembly = createClientOfflineBridge();
    // Preserve the official read-only assembly and its dimension sentinel; only
    // add the stable account and world IDs an operator could already know.
    const context = { ...assembly.body.context, accountId: 'fixture-account', worldGenerationId: 'fixture-world' };
    const body = Object.create(assembly.body, { context: { value: context } }) as typeof assembly.body;
    const runtime = createRuntime({ profile: 'client-offline', ...assembly, body });
    try {
      await runtime.start();
      const result = await runtime.control.command({ requestId: 'unknown-dimension-goal', command: 'goal.set', payload: { goalId: 'unknown-dimension', text: 'walk', status: 'paused' } });
      expect(result).toMatchObject({ state: 'rejected', code: 'goal-scope-unresolved' });
      expect(runtime.store.getGoal('unknown-dimension')).toBeUndefined();
    } finally { await runtime.close(); }
  });

  it('fences an in-flight model response at the revision selected by the control command', async () => {
    const bridge = new FakeClientBridge(12, { context: { accountId: 'goal-revision-fixture' } });
    const dispatch = vi.spyOn(bridge, 'dispatchChat');
    const store = new SQLiteStore(':memory:');
    const runtime = createRuntime({ bridge, store, modelProvider: 'openai', transport: { async post() {
      store.reviseGoal('goal', 1, 'new direction');
      return { choices: [{ message: { content: null, tool_calls: [{
        id: 'late', type: 'function', function: { name: 'send_chat', arguments: '{"text":"old direction"}' },
      }] }, finish_reason: 'tool_calls' }] };
    } } });
    try {
      await runtime.start();
      const goal = await runtime.control.command({ requestId: 'goal', command: 'goal.set', payload: { goalId: 'goal', text: 'old direction', status: 'paused' } });
      expect(goal.state).toBe('terminal');
      const message = await runtime.control.command({ requestId: 'late-response', command: 'message', payload: { goalId: 'goal', text: 'act on the goal' } });
      expect(message).toMatchObject({ state: 'conflict', code: 'goal-revision-conflict' });
      expect(store.getGoal('goal')?.revision).toBe(2);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { await runtime.close(); store.close(); }
  });

  it('replays interrupted receipts using the recovered durable status', async () => {
    const store = new SQLiteStore(':memory:');
    const bridge = new FakeClientBridge();
    const request = { requestId: 'stop', command: 'stop', payload: {} };
    let runtime = createRuntime({ store, bridge });
    try {
      await runtime.start();
      expect((await runtime.control.command(request)).state).toBe('accepted');
      await runtime.close();
      runtime = createRuntime({ store, bridge });
      expect(await runtime.control.command(request)).toMatchObject({ state: 'unknown', code: 'recovered-after-restart' });
    } finally { await runtime.close(); store.close(); }
  });

  it('keeps the committed command result when the audit event fails', async () => {
    const runtime = createRuntime({ bridge: new FakeClientBridge(12, { context: { accountId: 'audit-fixture' } }) });
    try {
      await runtime.start();
      runtime.store.db.exec("CREATE TRIGGER fixture_audit_failure BEFORE INSERT ON critical_events WHEN NEW.kind = 'control.goal.set' BEGIN SELECT RAISE(ABORT, 'fixture audit failed'); END;");
      const request = { requestId: 'audit', command: 'goal.set', payload: { goalId: 'audit', text: 'observe' } };
      const result = await runtime.control.command(request);
      expect(result.state).toBe('terminal');
      expect(await runtime.control.command(request)).toEqual(result);
      expect(runtime.session.events.read('0').events).toContainEqual(expect.objectContaining({ kind: 'runtime.audit-write-failed', durable: false }));
    } finally { await runtime.close(); }
  });

  it('keeps an unconfirmed release and failed teardown out of the completed quit receipts', async () => {
    const store = new SQLiteStore(':memory:');
    const bridge = Object.assign(new FakeClientBridge(), {
      releaseOwnedInputs: async () => ({ released: false }),
      shutdown: async () => { throw new Error('fixture helper not shut down'); },
    });
    const runtime = createRuntime({ store, bridge });
    try {
      await runtime.start();
      const quit = await runtime.control.command({ requestId: 'quit', command: 'quit' });
      expect(quit).toMatchObject({ state: 'unknown', result: { body: { released: false }, closed: false, cleanup: 'uncertain' } });
      const row = store.db.prepare("SELECT status, full_result_json FROM action_receipts WHERE command_id='quit'").get() as { status: string; full_result_json: string };
      expect(row.status).toBe('unknown');
      expect(JSON.parse(row.full_result_json)).toMatchObject({ state: 'unknown', result: { cleanup: 'uncertain', body: { released: false } } });
      expect(await runtime.close()).toMatchObject({ complete: false, uncertain: expect.arrayContaining(['body-shutdown-failed']) });
    } finally { await runtime.close(); store.close(); }
  });

  it('rejects proposal reuse across goals and replays confirmed effects from SQLite', async () => {
    const runtime = createRuntime({ bridge: new FakeClientBridge(12, { context: { accountId: 'proposal-fixture' } }) });
    try {
      await runtime.start();
      const executor = new Executor(runtime.bridge, runtime.store, new InputArbiter());
      const handler = vi.fn(() => ({ outcome: 'confirmed' }));
      const args = { proposalId: 'shared', ms: 0 };
      await executor.start('one', 'wait_for_condition', args, handler);
      await expect(executor.start('two', 'wait_for_condition', args, handler)).rejects.toThrow('proposal-id-goal-conflict');
      expect(handler).toHaveBeenCalledOnce();
      const place = { name: 'start_skill', arguments: JSON.stringify({ skill: 'place_one', x: 1, y: 0, proposalId: 'stable-place' }) };
      expect((await runtime.router.invoke({ ...place, id: 'first' })).ok).toBe(true);
      const inventory = runtime.bridge.inventory;
      expect((await runtime.router.invoke({ ...place, id: 'replay' })).ok).toBe(true);
      expect(runtime.bridge.inventory).toBe(inventory);
      expect(runtime.store.listEffects().map(effect => effect.status)).toEqual(['confirmed']);
    } finally { await runtime.close(); }
  });
});
