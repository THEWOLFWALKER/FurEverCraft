import { describe, expect, it, vi } from 'vitest';
import { FakeClientBridge } from '../../src/bridge/fake/index.js';
import { createRuntime } from '../../src/execution/factory.js';
import type { ModelMessage, ModelResponse } from '../../src/providers/scripted/index.js';
import { ProviderSession } from '../../src/providers/session.js';

describe('runtime model context', () => {
  it('rebuilds facts and clears previous-world history after a body transition', async () => {
    const bridge = new FakeClientBridge(12, { context: { accountId: 'local' } });
    const requests: ModelMessage[][] = [];
    const provider = {
      async complete(messages: ModelMessage[]) {
        requests.push(messages);
        return { stopReason: 'stop', text: 'ok' };
      },
      cancel() {},
    };
    const runtime = createRuntime({ bridge, providers: { openai: provider } });
    try {
      const goal = runtime.goalManager.propose({ text: 'survey the overworld' });
      await runtime.loop.run([{ role: 'user', content: 'old world turn' }], undefined, undefined, {
        goalId: goal.goalId, goalRevision: goal.revision, store: runtime.store,
      });
      expect(requests[0]?.[0]).toMatchObject({ role: 'system', content: expect.stringContaining('survey the overworld') });
      bridge.context.dimension = 'the_nether';
      bridge.context.bodyEpoch = '2';
      await runtime.loop.run([{ role: 'user', content: 'new world turn' }]);
      const second = JSON.stringify(requests[1]);
      expect(second).toContain('the_nether');
      expect(second).not.toContain('survey the overworld');
      expect(second).not.toContain('old world turn');
      expect(runtime.providerSession?.history.snapshot().some(message => message.role === 'system')).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  it('refuses tools from a response that completed under an expired body context', async () => {
    let resolveResponse!: (response: ModelResponse) => void;
    let identity = 'old';
    const execute = vi.fn(async () => ({ ok: true }));
    const session = new ProviderSession({
      providers: { test: {
        complete: () => new Promise<ModelResponse>(resolve => { resolveResponse = resolve; }),
        cancel() {},
      } },
      execute,
      context: { identity: () => identity, read: () => ({}) },
    });
    const turn = session.run('inspect');
    identity = 'new';
    resolveResponse({ stopReason: 'tool_calls', toolCalls: [{ id: 'x', name: 'get_state', arguments: '{}' }] });
    await expect(turn).rejects.toThrow('provider-context-changed');
    expect(execute).not.toHaveBeenCalled();
  });

  it('includes tool declarations in the request budget before a provider call', async () => {
    const complete = vi.fn(async () => ({ stopReason: 'stop' }));
    const session = new ProviderSession({
      providers: { test: { complete, cancel() {} } }, execute: async () => ({}),
      tools: [{ description: 'x'.repeat(4096) }], maxRequestBytes: 1024,
    });
    await expect(session.run('inspect')).rejects.toThrow('canonical-history-budget-exceeded');
    expect(complete).not.toHaveBeenCalled();
  });
});

it('settles runtime shutdown when an injected provider ignores cancellation', async () => {
  let start!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const runtime = createRuntime({
    providers: { openai: {
      async complete() { start(); return new Promise<ModelResponse>(() => undefined); },
      cancel() {},
    } },
  });
  const run = runtime.loop.run([{ role: 'user', content: 'inspect' }]);
  const canceled = expect(run).rejects.toMatchObject({ name: 'AbortError' });
  await started;
  await expect(runtime.close()).resolves.toMatchObject({ complete: true });
  await canceled;
});

it('compacts completed tool pairs and announces omitted history on the next request', async () => {
  const sent: ModelMessage[][] = [];
  const session = new ProviderSession({
    providers: {
      test: {
        async complete(messages) {
          sent.push(messages);
          return sent.length <= 4
            ? { stopReason: 'tool_calls', toolCalls: [{ id: `read-${sent.length}`, name: 'get_state', arguments: '{}' }] }
            : { stopReason: 'stop', text: 'done' };
        },
        cancel() {},
      },
    },
    execute: async () => ({ ok: true, details: 'x'.repeat(300) }),
    maxRequestBytes: 2500,
  });
  await session.run('keep this task');
  const compacted = sent.at(-1)!;
  expect(compacted).toContainEqual(expect.objectContaining({ role: 'system', content: expect.stringContaining('History was compacted') }));
  expect(compacted).toContainEqual({ role: 'user', content: 'keep this task' });
  const calls = new Set(compacted.flatMap(message => message.toolCalls?.map(call => call.id) ?? []));
  const results = compacted.flatMap(message => message.toolResult ? [message.toolResult.toolCallId] : []);
  expect(new Set(results)).toEqual(calls);
  expect(calls.size).toBeLessThan(4);
});
