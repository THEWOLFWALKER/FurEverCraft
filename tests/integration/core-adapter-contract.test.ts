import { expect, it } from 'vitest';
import { createRuntime } from '../../src/execution/factory.js';
import type { ModelMessage, ModelProvider, ModelResponse } from '../../src/providers/scripted/index.js';

function fixture() {
  const requests: ModelMessage[][] = [];
  let release!: (response: ModelResponse) => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const first = new Promise<ModelResponse>(resolve => { release = resolve; });
  const provider: ModelProvider = {
    async complete(messages) {
      requests.push(structuredClone(messages));
      if (requests.length === 1) { started(); return first; }
      return { stopReason: 'end_turn', text: 'ok' };
    }, cancel() {},
  };
  const runtime = createRuntime({ profile: 'simulated-3d', providers: { scripted: provider } });
  return { runtime, requests, ready, release };
}

it('pairs canonical results before FIFO next-step and runs next-turn after the final reply', async () => {
  const { runtime, requests, ready, release } = fixture();
  try {
    const active = runtime.core.send('first');
    await ready;
    const later = runtime.core.send('later');
    const inserted = runtime.core.send('now', 'next-step');
    const second = runtime.core.send('second', 'next-step');
    expect(requests).toHaveLength(1);
    release({ stopReason: 'tool_calls', toolCalls: [{ id: 'x', name: 'get_status', arguments: '{}' }] });
    await Promise.all([active, later, inserted, second]);
    expect(requests).toHaveLength(3);
    expect(requests[1]!.slice(-4)).toMatchObject([{ role: 'assistant' }, { role: 'tool' }, { role: 'user', content: 'now' }, { role: 'user', content: 'second' }]);
    expect(requests[2]!.slice(-2)).toMatchObject([{ role: 'assistant', content: 'ok' }, { role: 'user', content: 'later' }]);
    const events = runtime.session.events.read().events.filter(e => e.kind === 'agent.turn-queued');
    expect(events).toHaveLength(4);
    expect(JSON.stringify(events)).not.toContain('later');
  } finally { await runtime.close(); }
});

it('interrupt cancels queued and inserted messages and a fresh turn cannot replay them', async () => {
  const { runtime, requests, ready, release } = fixture();
  try {
    const first = runtime.core.send('old');
    await ready;
    const canceled = Promise.allSettled([first, runtime.core.send('pending'), runtime.core.send('insert', 'next-step')]);
    runtime.loop.interrupt();
    expect((await canceled).map(result => result.status)).toEqual(['rejected', 'rejected', 'rejected']);
    release({ stopReason: 'end_turn', text: 'late' });
    await runtime.core.send('fresh');
    expect(requests).toHaveLength(2);
    expect(requests[1]!.filter(m => m.role === 'user')).toEqual([{ role: 'user', content: 'fresh' }]);
  } finally { await runtime.close(); }
});

it('falls back to a fresh turn once when no next tool step exists', async () => {
  const { runtime, requests, ready, release } = fixture();
  try {
    const active = runtime.core.send('first');
    await ready;
    const inserted = runtime.core.send('now', 'next-step');
    release({ stopReason: 'end_turn', text: 'done' });
    await Promise.all([active, inserted]);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.at(-1)).toMatchObject({ role: 'user', content: 'now' });
  } finally { await runtime.close(); }
});

it('drops a paired interrupted turn but retains earlier completed history', async () => {
  const requests: ModelMessage[][] = [];
  let paired!: () => void;
  const atSecondRequest = new Promise<void>(resolve => { paired = resolve; });
  const provider: ModelProvider = {
    async complete(messages) {
      requests.push(structuredClone(messages));
      if (requests.length === 2) return { stopReason: 'tool_calls', toolCalls: [{ id: 'read', name: 'get_status', arguments: '{}' }] };
      if (requests.length === 3) { paired(); return new Promise<ModelResponse>(() => {}); }
      return { stopReason: 'end_turn', text: 'done' };
    }, cancel() {},
  };
  const runtime = createRuntime({ profile: 'simulated-3d', providers: { scripted: provider } });
  try {
    await runtime.core.send('prior');
    const canceled = Promise.allSettled([runtime.core.send('old'), runtime.core.send('cancel-this', 'next-step')]);
    await atSecondRequest;
    expect(requests[2]!.slice(-2)).toMatchObject([{ role: 'tool' }, { role: 'user', content: 'cancel-this' }]);
    runtime.loop.interrupt();
    expect((await canceled).map(result => result.status)).toEqual(['rejected', 'rejected']);
    await runtime.core.send('fresh');
    expect(requests[3]!.filter(message => message.role === 'user').map(message => message.content)).toEqual(['prior', 'fresh']);
  } finally { await runtime.close(); }
});

it.each(['direct-interrupt', 'direct-error', 'inbox-error'])('preserves a completed tool pair on %s', async mode => {
  let calls = 0;
  const provider: ModelProvider = {
    async complete() {
      if (++calls === 1) return { stopReason: 'tool_calls', toolCalls: [{ id: 'read', name: 'get_status', arguments: '{}' }] };
      if (mode === 'direct-interrupt') runtime.loop.interrupt();
      throw new Error('offline-provider-failure');
    }, cancel() {},
  };
  const runtime = createRuntime({ providers: { scripted: provider } });
  try {
    const run = mode === 'inbox-error' ? runtime.core.send('read') : runtime.loop.run([{ role: 'user', content: 'read' }]);
    await expect(run).rejects.toThrow();
    expect(runtime.providerSession!.history.snapshot().slice(-2)).toMatchObject([
      { role: 'assistant', toolCalls: [{ id: 'read' }] }, { role: 'tool', toolResult: { toolCallId: 'read' } },
    ]);
  } finally { await runtime.close(); }
});
