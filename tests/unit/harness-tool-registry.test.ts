import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  READ_ONLY_WIRE_NAME_PATTERN,
  ToolRegistry,
  createEmptyInputSchema,
  type ReadOnlyToolDescriptor,
} from '../../src/harness/core/tool-registry.js';

const INTERNAL_ID = 'agent.get_status';
const WIRE_NAME = 'agent_get_status';

function makeDescriptor(overrides: Partial<ReadOnlyToolDescriptor> = {}): ReadOnlyToolDescriptor {
  return {
    internalId: INTERNAL_ID,
    wireName: WIRE_NAME,
    description: 'Read the harness agent status.',
    inputSchema: createEmptyInputSchema(),
    handler: () => ({ status: 'ready' }),
    ...overrides,
  };
}

function registerOne(registry: ToolRegistry, overrides: Partial<ReadOnlyToolDescriptor> = {}) {
  return registry.register(makeDescriptor(overrides));
}

describe('read-only tool registry', () => {
  it('uses one descriptor for both the immutable model definition and execution', async () => {
    const handler = vi.fn((input: unknown, context: { signal: AbortSignal }) => {
      expect(input).toEqual({});
      expect(context.signal).toBeInstanceOf(AbortSignal);
      return { status: 'idle', internalOnly: 'not-on-the-wire' };
    });
    const registry = new ToolRegistry();

    expect(registerOne(registry, { handler })).toMatchObject({ ok: true });

    const definitions = registry.definitions();
    expect(definitions).toHaveLength(1);
    expect(definitions[0]).toEqual({
      name: WIRE_NAME,
      description: 'Read the harness agent status.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    });
    // The internal identity is not exposed as a model-visible name.
    expect(definitions[0]).not.toHaveProperty('internalId');
    // The registry makes no authorization, receipt or effect claims.
    expect(definitions[0]).not.toHaveProperty('effectClass');
    expect(definitions[0]).not.toHaveProperty('requiresAuthorization');
    expect(definitions[0]).not.toHaveProperty('receipt');
    expect(Object.keys(definitions[0]!).sort()).toEqual(['description', 'name', 'parameters']);

    await expect(registry.dispatch(WIRE_NAME, {})).resolves.toEqual({
      ok: true,
      tool: WIRE_NAME,
      result: { status: 'idle', internalOnly: 'not-on-the-wire' },
    });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('rejects wire names that are not ASCII identifiers within the 64 character bound', () => {
    const registry = new ToolRegistry();
    for (const wireName of ['', 'agent.get_status', 'agent status', 'agent/status', 'a'.repeat(65), '状态']) {
      expect(registerOne(registry, { wireName })).toEqual({
        ok: false,
        code: 'registry/invalid-wire-name',
      });
    }
    expect(registry.definitions()).toEqual([]);
    expect('a'.repeat(64)).toMatch(READ_ONLY_WIRE_NAME_PATTERN);
    expect('a'.repeat(65)).not.toMatch(READ_ONLY_WIRE_NAME_PATTERN);
    expect(registerOne(registry, { wireName: 'a'.repeat(64) })).toMatchObject({ ok: true });
  });

  it('rejects duplicate internal IDs and wire names without partial registration', async () => {
    const registry = new ToolRegistry();
    const first = vi.fn(() => 'first');
    expect(registerOne(registry, { handler: first })).toMatchObject({ ok: true });

    // Same internal ID, different wire name.
    expect(registerOne(registry, { wireName: 'agent_other', handler: () => 'other' })).toEqual({
      ok: false,
      code: 'registry/duplicate-internal-id',
    });
    // Same wire name, different internal ID.
    expect(registerOne(registry, { internalId: 'agent.other', handler: () => 'other' })).toEqual({
      ok: false,
      code: 'registry/duplicate-wire-name',
    });
    expect(registry.definitions().map(definition => definition.name)).toEqual([WIRE_NAME]);

    // A batch that becomes invalid after a valid entry commits nothing.
    const candidate = vi.fn(() => 'candidate');
    expect(registry.registerAll([
      makeDescriptor({ internalId: 'agent.extra', wireName: 'agent_extra', handler: candidate }),
      makeDescriptor({ wireName: 'agent_extra_2' }),
    ])).toEqual({ ok: false, code: 'registry/duplicate-internal-id' });
    expect(registry.definitions().map(definition => definition.name)).toEqual([WIRE_NAME]);
    await expect(registry.dispatch('agent_extra', {})).resolves.toEqual({ ok: false, code: 'dispatch/unknown-tool' });
    expect(candidate).not.toHaveBeenCalled();
    expect(first).not.toHaveBeenCalled();

    // Duplicate internal IDs and wire names inside the same batch are rejected atomically too.
    expect(registry.registerAll([
      makeDescriptor({ internalId: 'agent.a', wireName: 'agent_a' }),
      makeDescriptor({ internalId: 'agent.a', wireName: 'agent_b' }),
    ])).toEqual({ ok: false, code: 'registry/duplicate-internal-id' });
    expect(registry.registerAll([
      makeDescriptor({ internalId: 'agent.c', wireName: 'agent_c' }),
      makeDescriptor({ internalId: 'agent.d', wireName: 'agent_c' }),
    ])).toEqual({ ok: false, code: 'registry/duplicate-wire-name' });

    // A later invalid entry (not a duplicate) also prevents the earlier valid entries from committing.
    expect(registry.registerAll([
      makeDescriptor({ internalId: 'agent.ok', wireName: 'agent_ok' }),
      makeDescriptor({ internalId: 'agent.bad', wireName: 'agent.bad' }),
    ])).toEqual({ ok: false, code: 'registry/invalid-wire-name' });
    expect(registry.definitions().map(definition => definition.name)).toEqual([WIRE_NAME]);
    await expect(registry.dispatch('agent_ok', {})).resolves.toEqual({ ok: false, code: 'dispatch/unknown-tool' });
  });

  it('accepts only a strict empty object schema and derives the model schema from that source', () => {
    const registry = new ToolRegistry();
    const unsupported: unknown[] = [
      { type: 'object', properties: {}, additionalProperties: false },
      z.object({}),
      z.object({}).passthrough(),
      z.any(),
      z.object({}).strict().refine(() => true),
      z.object({ nested: z.object({ x: z.string() }).strict() }).strict(),
      z.object({ list: z.array(z.string()) }).strict(),
      z.object({ union: z.union([z.string(), z.number()]) }).strict(),
      z.object({ mapped: z.record(z.string()) }).strict(),
    ];
    for (const inputSchema of unsupported) {
      expect(registerOne(registry, { inputSchema: inputSchema as never })).toEqual({
        ok: false,
        code: 'registry/unsupported-input-schema',
      });
    }
    expect(registry.definitions()).toEqual([]);
    expect(registerOne(registry)).toMatchObject({ ok: true });
  });

  it('accepts a finite non-empty strict schema and projects it into the model definition', async () => {
    const registry = new ToolRegistry();
    const handler = vi.fn((input: unknown) => ({ echoed: input }));
    expect(registerOne(registry, {
      internalId: 'knowledge.search',
      wireName: 'knowledge_search',
      description: 'Search declared knowledge.',
      inputSchema: z.object({
        query: z.string().min(1).max(200),
        limit: z.number().int().min(1).max(10).optional(),
        mode: z.enum(['exact', 'broad']).optional(),
      }).strict(),
      handler,
    })).toMatchObject({ ok: true });
    expect(registry.definitions()[0]).toEqual({
      name: 'knowledge_search',
      description: 'Search declared knowledge.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 200 },
          limit: { type: 'integer', minimum: 1, maximum: 10 },
          mode: { type: 'string', enum: ['exact', 'broad'] },
        },
        required: ['query'],
        additionalProperties: false,
      },
    });
    await expect(registry.dispatch('knowledge_search', { query: 'quota' })).resolves.toEqual({
      ok: true, tool: 'knowledge_search', result: { echoed: { query: 'quota' } },
    });
    // Required, unknown and wrong-typed arguments are rejected before the handler runs.
    for (const args of [{}, { query: 'quota', extra: true }, { query: 5 }, { query: 'quota', limit: 0 }, { query: 'quota', mode: 'nope' }, null, []]) {
      await expect(registry.dispatch('knowledge_search', args)).resolves.toEqual({ ok: false, code: 'dispatch/invalid-arguments' });
    }
    expect(handler).toHaveBeenCalledTimes(1);
    expect(registry.validate('knowledge_search', { query: 'quota', limit: 2 })).toMatchObject({ ok: true, input: { query: 'quota', limit: 2 } });
    expect(registry.validate('knowledge_search', { query: 5 })).toMatchObject({ ok: false, code: 'dispatch/invalid-arguments' });
  });

  it('rejects malformed descriptors before any registration', () => {
    const registry = new ToolRegistry();
    expect(registry.register(null as never)).toEqual({ ok: false, code: 'registry/invalid-descriptor' });
    expect(registry.register({} as never)).toEqual({ ok: false, code: 'registry/invalid-internal-id' });
    expect(registerOne(registry, { internalId: '' })).toEqual({ ok: false, code: 'registry/invalid-internal-id' });
    expect(registerOne(registry, { handler: 'not-a-function' as never })).toEqual({
      ok: false,
      code: 'registry/invalid-descriptor',
    });
    expect(registry.definitions()).toEqual([]);
  });

  it('validates exact empty objects before invoking the handler', async () => {
    const handler = vi.fn(() => 'ok');
    const registry = new ToolRegistry();
    expect(registerOne(registry, { handler })).toMatchObject({ ok: true });

    for (const args of [null, [], { extra: true }, 'string', 0, true, undefined]) {
      const result = await registry.dispatch(WIRE_NAME, args);
      expect(result).toEqual({ ok: false, code: 'dispatch/invalid-arguments' });
      expect(JSON.stringify(result)).not.toContain('extra');
    }
    expect(handler).not.toHaveBeenCalled();

    await expect(registry.dispatch(WIRE_NAME, {})).resolves.toEqual({
      ok: true,
      tool: WIRE_NAME,
      result: 'ok',
    });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('dispatches only the canonical wire name, never the internal ID', async () => {
    const handler = vi.fn(() => 'ok');
    const registry = new ToolRegistry();
    expect(registerOne(registry, { handler })).toMatchObject({ ok: true });

    await expect(registry.dispatch(INTERNAL_ID, {})).resolves.toEqual({ ok: false, code: 'dispatch/unknown-tool' });
    await expect(registry.dispatch('unregistered_tool', {})).resolves.toEqual({ ok: false, code: 'dispatch/unknown-tool' });
    expect(handler).not.toHaveBeenCalled();

    await expect(registry.dispatch(WIRE_NAME, {})).resolves.toEqual({ ok: true, tool: WIRE_NAME, result: 'ok' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('does not invoke a handler after the signal is already aborted', async () => {
    const handler = vi.fn(() => 'ok');
    const registry = new ToolRegistry();
    expect(registerOne(registry, { handler })).toMatchObject({ ok: true });
    const controller = new AbortController();
    controller.abort();

    await expect(registry.dispatch(WIRE_NAME, {}, { signal: controller.signal })).resolves.toEqual({
      ok: false,
      code: 'dispatch/aborted',
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it('blocks a late handler success after cancellation', async () => {
    let markEntered!: () => void;
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    let resolveHandler!: (value: unknown) => void;
    const late = new Promise<unknown>(resolve => { resolveHandler = resolve; });
    const handler = vi.fn(() => { markEntered(); return late; });
    const registry = new ToolRegistry();
    expect(registerOne(registry, { handler })).toMatchObject({ ok: true });

    const controller = new AbortController();
    const pending = registry.dispatch(WIRE_NAME, {}, { signal: controller.signal });
    await entered;
    controller.abort();
    resolveHandler({ status: 'late-success' });

    await expect(pending).resolves.toEqual({ ok: false, code: 'dispatch/aborted' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('maps handler exceptions to a bounded code without leaking raw exception text', async () => {
    const sentinel = 'HANDLER_SECRET_SENTINEL_7c1f1d9e';
    const throwers = [
      () => { throw new Error(sentinel); },
      () => Promise.reject(new Error(sentinel)),
      () => { throw { message: sentinel, code: 'raw-provider-detail' }; },
      () => { throw sentinel; },
    ];
    for (const handler of throwers) {
      const registry = new ToolRegistry();
      expect(registerOne(registry, { handler: handler as never })).toMatchObject({ ok: true });
      const result = await registry.dispatch(WIRE_NAME, {});
      expect(result).toEqual({ ok: false, code: 'dispatch/handler-failed' });
      expect(JSON.stringify(result)).not.toContain(sentinel);
      expect(JSON.stringify(result)).not.toContain('raw-provider-detail');
      expect(Object.keys(result).sort()).toEqual(['code', 'ok']);
    }
  });

  it('returns frozen definition snapshots that cannot change registry policy or future schemas', async () => {
    const originalHandler = vi.fn(() => 'original');
    const descriptor = makeDescriptor({ handler: originalHandler });
    const registry = new ToolRegistry();
    expect(registry.register(descriptor)).toMatchObject({ ok: true });

    const snapshot = registry.definitions();
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot[0])).toBe(true);
    expect(Object.isFrozen(snapshot[0]!.parameters)).toBe(true);
    expect(Object.isFrozen(snapshot[0]!.parameters.properties)).toBe(true);

    expect(() => { (snapshot[0] as { name: string }).name = 'changed'; }).toThrow(TypeError);
    expect(() => { (snapshot as unknown as Array<unknown>).push({}); }).toThrow(TypeError);
    expect(() => {
      (snapshot[0]!.parameters.properties as Record<string, unknown>).injected = true;
    }).toThrow(TypeError);

    // Mutating the original descriptor after registration does not alter the binding.
    (descriptor as { wireName: string }).wireName = 'mutated_wire';
    (descriptor as unknown as { handler: () => string }).handler = () => 'mutated';
    expect(registry.definitions()).not.toBe(snapshot);
    expect(snapshot).toHaveLength(1);
    expect(registry.definitions()[0]).toEqual(snapshot[0]);

    // A later registration does not rewrite previously returned model schemas.
    expect(registerOne(registry, { internalId: 'agent.second', wireName: 'agent_second' })).toMatchObject({ ok: true });
    expect(snapshot).toHaveLength(1);
    expect(registry.definitions().map(definition => definition.name)).toEqual([WIRE_NAME, 'agent_second']);
    expect(registry.definitions()[0]).toEqual(snapshot[0]);

    await expect(registry.dispatch(WIRE_NAME, {})).resolves.toEqual({
      ok: true,
      tool: WIRE_NAME,
      result: 'original',
    });
    expect(originalHandler).toHaveBeenCalledTimes(1);
  });
});
