import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { FakeClientBridge } from '../../src/bridge/fake/index.js';
import { commandScopeFor } from '../../src/control/service.js';
import { createRuntime } from '../../src/execution/factory.js';
import { SQLiteStore } from '../../src/persistence/store.js';

const context = { accountId: 'recovery-fixture-account' };
const original = { requestId: 'model-1', command: 'message', payload: { text: 'perform one action' } };
const reply = { choices: [{ message: { content: null, tool_calls: [{ id: 'write', type: 'function', function: { name: 'send_chat', arguments: '{"text":"fixture external action"}' } }] }, finish_reason: 'tool_calls' }] };
const output = (sink: string) => readFileSync(sink, 'utf8').trim().split('\n').filter(Boolean);
class SinkBridge extends FakeClientBridge {
  constructor(private readonly sink: string, private readonly uncertain = false) { super(12, { context }); }
  override dispatchChat(text: string) {
    appendFileSync(this.sink, `${text}\n`, { flush: true });
    const response = super.dispatchChat(text);
    return this.uncertain ? { ...response, accepted: false, ambiguous: true } : response;
  }
  // Explicitly exercise the factory's persisted interlock for a shutdown-capable body.
  async shutdown() {}
}

it('keeps a canceled model receipt and confirmed write across natural clean shutdown and explicit recover', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fec-model-clean-'));
  const db = join(dir, 'state.sqlite');
  const sink = join(dir, 'sink.log');
  let first: ReturnType<typeof createRuntime> | undefined;
  let reopened: ReturnType<typeof createRuntime> | undefined;
  let abortModel!: () => void;
  try {
    const followup = new Promise<void>(resolve => { abortModel = resolve; });
    let calls = 0;
    first = createRuntime({ db, bridge: new SinkBridge(sink), modelProvider: 'openai', transport: {
      async post(_url, _body, _headers, signal) {
        if (++calls === 1) return reply;
        return new Promise<never>((_, reject) => {
          const abort = () => reject(new DOMException('The operation was aborted', 'AbortError'));
          if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
          abortModel();
        });
      },
    } });
    await first.start();
    const pending = first.control.command(original);
    const gateDeadline = AbortSignal.timeout(2000);
    await Promise.race([followup, once(gateDeadline, 'abort').then(() => { throw new Error('follow-up gate timed out'); }), pending.then(() => { throw new Error('model turn finished before the follow-up gate'); })]);
    expect(output(sink)).toEqual(['fixture external action']);
    expect(first.store.listEffects()).toMatchObject([{ status: 'confirmed' }]);
    expect(await first.close()).toEqual({ complete: true, uncertain: [] });
    const canceled = await pending;
    expect(canceled).toMatchObject({ state: 'unknown', code: 'model-turn-incomplete', result: { toolTurnsCompleted: 1 } });
    const inspect = new SQLiteStore(db, { readonly: true });
    try {
      expect(inspect.getRuntimeInterlock()).toMatchObject({ status: 'clean' });
      expect(inspect.getActionReceipt(commandScopeFor(new SinkBridge(sink).context), original.requestId)).toMatchObject({ status: 'unknown', fullResult: canceled });
    } finally { inspect.close(); }

    let reopenedProviderCalls = 0;
    reopened = createRuntime({ db, bridge: new SinkBridge(sink), modelProvider: 'openai', transport: {
      async post() { reopenedProviderCalls++; return reply; },
    } });
    expect(await reopened.control.command({ requestId: 'explicit-recover', command: 'recover', payload: {} })).toMatchObject({ state: 'terminal' });
    expect(await reopened.control.command(original)).toEqual(canceled);
    expect(await reopened.control.command({ ...original, payload: { text: 'different' } })).toMatchObject({ state: 'conflict', code: 'command-payload-conflict' });
    expect(reopenedProviderCalls).toBe(0);
    expect(reopened.store.listEffects()).toMatchObject([{ status: 'confirmed' }]);
    expect(output(sink)).toEqual(['fixture external action']);

    expect(await reopened.control.command({ requestId: 'make-goal', command: 'goal.set', payload: { goalId: 'goal', text: 'first', status: 'paused' } })).toMatchObject({ state: 'terminal' });
    expect(await reopened.control.command({ requestId: 'revise-goal', command: 'goal.revise', payload: { goalId: 'goal', expectedRevision: 1, change: 'second' } })).toMatchObject({ state: 'terminal' });
    expect(await reopened.control.command({ requestId: 'stale-goal', command: 'message', payload: { goalId: 'goal', goalRevision: 1, text: 'late' } })).toMatchObject({ state: 'conflict', code: 'goal-revision-conflict' });
    expect(reopened.store.getGoal('goal')?.revision).toBe(2);
    expect(reopenedProviderCalls).toBe(0);
    expect(output(sink)).toEqual(['fixture external action']);
  } finally {
    await reopened?.close();
    await first?.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

it.each(['first-provider', 'pre-dispatch-refusal', 'uncertain-after-dispatch'] as const)('classifies %s cancellation by real router dispatch evidence', async mode => {
  const dir = mkdtempSync(join(tmpdir(), 'fec-model-cancel-'));
  const sink = join(dir, 'sink.log');
  writeFileSync(sink, '');
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { entered = resolve; });
  let calls = 0;
  let followupRequest: unknown;
  const runtime = createRuntime({ db: join(dir, 'state.sqlite'), bridge: new SinkBridge(sink, mode === 'uncertain-after-dispatch'), inputsEnabled: mode !== 'pre-dispatch-refusal', modelProvider: 'openai', transport: {
    async post(_url, body, _headers, signal) {
      if (++calls === 1 && mode !== 'first-provider') return reply;
      followupRequest = body;
      return new Promise<never>((_, reject) => {
        const cancel = () => reject(new DOMException('The operation was aborted', 'AbortError'));
        if (signal?.aborted) cancel(); else signal?.addEventListener('abort', cancel, { once: true });
        entered();
      });
    },
  } });
  try {
    await runtime.start();
    const receipt = runtime.control.command(original);
    await Promise.race([gate, receipt.then(received => { throw new Error(`finished before gate: ${received.code}`); }), once(AbortSignal.timeout(2000), 'abort').then(() => { throw new Error('follow-up gate timed out'); })]);
    expect(calls).toBe(mode === 'first-provider' ? 1 : 2);
    if (mode === 'pre-dispatch-refusal') expect(JSON.stringify(followupRequest)).toContain('input-disabled');
    expect(output(sink)).toEqual(mode === 'uncertain-after-dispatch' ? ['fixture external action'] : []);
    expect(runtime.store.listEffects().map(effect => effect.status)).toEqual(mode === 'uncertain-after-dispatch' ? ['ambiguous'] : []);
    expect(await runtime.close()).toMatchObject({ complete: true });
    expect(await receipt).toMatchObject(mode === 'uncertain-after-dispatch'
      ? { state: 'unknown', code: 'model-turn-incomplete' }
      : { state: 'rejected', code: 'stopping' });
  } finally { await runtime.close(); rmSync(dir, { force: true, recursive: true }); }
});

// The child imports current compiled production artifacts; build before running this case.
const childSource = `
import { appendFileSync } from 'node:fs';
import { FakeClientBridge } from ${JSON.stringify(new URL('../../dist/bridge/fake/index.js', import.meta.url).href)};
import { createRuntime } from ${JSON.stringify(new URL('../../dist/execution/factory.js', import.meta.url).href)};
class SinkBridge extends FakeClientBridge {
  constructor() { super(12, { context: ${JSON.stringify(context)} }); }
  dispatchChat(text) { appendFileSync(process.env.FEC_TEST_SINK, text + '\\n', { flush: true }); return super.dispatchChat(text); }
  async shutdown() {}
}
const runtime = createRuntime({ db: process.env.FEC_TEST_DB, bridge: new SinkBridge(), modelProvider: 'openai', transport: {
  async post() {
    if (++calls === 1) return ${JSON.stringify(reply)};
    process.send('followup-entered');
    return new Promise(() => {});
  },
} });
let calls = 0;
setInterval(() => {}, 1000);
await runtime.start();
await runtime.control.command(${JSON.stringify(original)});
`;

it.skipIf(process.platform === 'win32')('does not take over an unclean controlled-body interlock after the model process is killed', { timeout: 10_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fec-model-killed-'));
  const db = join(dir, 'state.sqlite');
  const sink = join(dir, 'sink.log');
  let child: ChildProcess | undefined;
  try {
    child = spawn(process.execPath, ['--input-type=module', '--eval', childSource], {
      env: { ...process.env, FEC_TEST_DB: db, FEC_TEST_SINK: sink }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
    const [ready] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(3000) }),
      exited.then(([code, signal]) => { throw new Error(`model child exited before follow-up: ${code}/${signal}`); }),
    ]);
    expect(ready).toBe('followup-entered');
    expect(output(sink)).toEqual(['fixture external action']);
    child.kill('SIGKILL');
    expect(await exited).toEqual([null, 'SIGKILL']);
    expect(JSON.parse(readFileSync(`${db}.owner.lock`, 'utf8'))).toMatchObject({ pid: child.pid });
    const inspect = new SQLiteStore(db, { readonly: true });
    try {
      expect(inspect.getActionReceipt(commandScopeFor(new SinkBridge(sink).context), original.requestId)).toMatchObject({ status: 'pending' });
      expect(inspect.listEffects()).toMatchObject([{ status: 'confirmed' }]);
      expect(inspect.getRuntimeInterlock()).toMatchObject({ status: 'active' });
    } finally { inspect.close(); }
    let unexpected: ReturnType<typeof createRuntime> | undefined;
    try {
      expect(() => { unexpected = createRuntime({ db, bridge: new SinkBridge(sink) }); }).toThrow('runtime-control-interlock-unclean');
    } finally { await unexpected?.close(); }
    expect(output(sink)).toEqual(['fixture external action']);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit', { signal: AbortSignal.timeout(2000) });
      child.kill('SIGKILL');
      await exit;
    }
    rmSync(dir, { force: true, recursive: true });
  }
});
