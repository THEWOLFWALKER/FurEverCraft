import { afterEach, describe, expect, it, vi } from 'vitest';
import net from 'node:net';
import {
  createRelayObserverPublisher,
  runRelayEntry,
} from '../../src/bridge/relay/entry.js';
import { ObserverSessionRegistry, type WorkerInbound } from '../../src/bridge/observer/worker.js';
import { ObserverWorkerHost, type WorkerLike } from '../../src/bridge/observer/host.js';
import { createBoundedObserver, type ObserverDirection, type ObserverEvent } from '../../src/bridge/observer/bounded.js';
import { BridgeService, type ObserverMonitor } from '../../src/bridge/service/orchestrator.js';
import { runBridgeServiceEntry, serviceCommandReply, type BridgeServiceEntryConfig } from '../../src/bridge/service/entry.js';
import { ProcessSupervisor, type ChildProcessLike } from '../../src/bridge/supervisor.js';
import { IpcRequestSchema, type IpcRequest } from '../../src/bridge/ipc/protocol.js';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

afterEach(() => {
  vi.useRealTimers();
});

const frame = (body: Buffer) => Buffer.concat([Buffer.from([body.length]), body]);

const observation = (frameSequence: string, direction: ObserverDirection = 'client-to-server'): ObserverEvent => ({
  kind: 'observation', source: 'client', sessionEpoch: 'observer_synthetic', direction, frameSequence,
  phase: 'UNKNOWN', compression: 'unknown', availability: 'degraded',
  payload: { kind: 'frame-metadata', bytes: 2, payloadBytes: 1, offsetStart: '0', offsetEnd: '2', compressed: false },
});

const request = (command: string, sessionEpoch = 'epoch'): IpcRequest => IpcRequestSchema.parse({
  type: 'request', protocolVersion: 1, requestId: `request-${command}`, sessionEpoch, command, payload: {},
});

class FakeWorker implements WorkerLike {
  readonly posted: unknown[] = [];
  terminated = false;
  private readonly handlers = new Map<string, Set<(value?: unknown) => void>>();
  postMessage(value: unknown) { this.posted.push(value); }
  on(event: 'message' | 'error' | 'exit', listener: (value?: unknown) => void) { const set = this.handlers.get(event) ?? new Set(); set.add(listener); this.handlers.set(event, set); return this; }
  emit(event: 'message' | 'error' | 'exit', value?: unknown) { for (const listener of this.handlers.get(event) ?? []) listener(value); }
  async terminate() { this.terminated = true; return 0; }
}

class RegistryWorker extends FakeWorker {
  private readonly registry = new ObserverSessionRegistry({
    onEvent: event => this.emit('message', { type: 'event', event }),
  });
  constructor(private readonly acknowledgeChunks = true) {
    super();
    queueMicrotask(() => this.emit('message', { type: 'ready' }));
  }
  override postMessage(value: unknown) {
    super.postMessage(value);
    const message = value as WorkerInbound;
    if (message.type === 'chunk' && this.acknowledgeChunks) {
      this.registry.attach(message.sessionEpoch, message.direction, message.bytes);
      this.emit('message', { type: 'ack', chunkId: message.chunkId });
    } else if (message.type === 'close-session') {
      this.registry.close(message.sessionEpoch);
    }
  }
  override async terminate() {
    await this.registry.closeAll();
    return super.terminate();
  }
}

async function relayFixture(options: {
  enabled?: boolean;
  createWorker?: () => WorkerLike;
  limits?: { maxInFlightMessages?: number; ackTimeoutMs?: number };
} = {}) {
  const upstream = net.createServer(socket => socket.on('data', chunk => socket.write(chunk)));
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const sent: Array<Record<string, any>> = [];
  let listener: ((message?: unknown) => void) | undefined;
  const relay = await runRelayEntry({
    listenHost: '127.0.0.1', listenPort: 0, targetHost: '127.0.0.1', targetPort: (upstream.address() as net.AddressInfo).port,
    allowMinecraftUpstream: true, heartbeatMs: 10,
    observer: { enabled: options.enabled ?? true, limits: options.limits },
  }, {
    send: message => { sent.push(message as Record<string, any>); return true; },
    on: (event, handler) => { if (event === 'message') listener = handler; },
    off: (event, handler) => { if (event === 'message' && handler === listener) listener = undefined; },
  }, { createWorker: options.createWorker ?? (() => new RegistryWorker()) }).catch(async error => {
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    throw error;
  });
  const epoch = sent.find(message => message.type === 'hello')!.sessionEpoch as string;
  let sequence = 0;
  const ask = async (command: string) => {
    const id = `fixture-${++sequence}`;
    listener?.({ ...request(command, epoch), requestId: id });
    await waitFor(() => sent.some(message => message.requestId === id), id);
    return sent.find(message => message.requestId === id)!;
  };
  const port = (await ask('status')).result.address.port as number;
  return { sent, port, ask, stop: async () => {
    await relay.stop();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  } };
}

function clientFrames(messages: Array<Record<string, any>>) {
  return messages.filter(message => message.payload?.kind === 'observation' && message.payload.direction === 'client-to-server');
}

async function exchange(socket: net.Socket, payload: Buffer): Promise<void> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  const receive = (chunk: Buffer) => { chunks.push(chunk); bytes += chunk.length; };
  socket.on('data', receive);
  try {
    socket.write(payload);
    await waitFor(() => bytes >= payload.length, 'loopback-echo');
    expect(Buffer.concat(chunks)).toEqual(payload);
  } finally { socket.off('data', receive); }
}

const peer = (port: number) => new Promise<net.Socket>(resolve => {
  const socket = net.createConnection(port, '127.0.0.1', () => resolve(socket));
});
const waitFor = async (predicate: () => boolean, label: string, timeoutMs = 2_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`timeout:${label}`);
};

describe('Round 5 — observer state is per TCP session', () => {
  it('isolates partial frames from concurrent sockets and starts fresh on reconnect', async () => {
    const fixture = await relayFixture();
    try {
      const first = await peer(fixture.port);
      const second = await peer(fixture.port);
      await exchange(first, Buffer.from([2, 0x11]));
      await exchange(second, frame(Buffer.from([0x22])));
      await exchange(first, Buffer.from([0x33]));
      await waitFor(() => clientFrames(fixture.sent).length === 2, 'concurrent-session-frames');
      const initial = clientFrames(fixture.sent).map(message => message.payload);
      expect(new Set(initial.map(item => item.sessionEpoch)).size).toBe(2);
      expect(initial.map(item => [item.frameSequence, item.payload.offsetStart, item.payload.payloadBytes]))
        .toEqual([['1', '0', 1], ['1', '0', 2]]);
      first.destroy();
      second.destroy();
      await waitFor(() => fixture.sent.some(message => message.event === 'relay-state' && message.payload.sessions === 0), 'closed-sockets');
      const third = await peer(fixture.port);
      await exchange(third, frame(Buffer.from([0x44])));
      await waitFor(() => clientFrames(fixture.sent).length === 3, 'reconnected-session-frame');
      const next = clientFrames(fixture.sent).at(-1)!.payload;
      expect(initial.map(item => item.sessionEpoch)).not.toContain(next.sessionEpoch);
      expect(next).toMatchObject({ frameSequence: '1', payload: { offsetStart: '0', payloadBytes: 1 } });
      third.destroy();
    } finally { await fixture.stop(); }
  });

  it('keeps an over-budget TCP stream parked while another stream can still be observed', async () => {
    const workers: RegistryWorker[] = [];
    const fixture = await relayFixture({
      createWorker: () => { const worker = new RegistryWorker(false); workers.push(worker); return worker; },
      limits: { maxInFlightMessages: 1 },
    });
    try {
      const stale = await peer(fixture.port);
      await exchange(stale, frame(Buffer.from([1])));
      await exchange(stale, frame(Buffer.from([2])));
      await waitFor(() => fixture.sent.some(message => message.payload?.gap?.reason === 'observer-credit-exhausted'), 'credit-gap');
      const original = await fixture.ask('status');
      const started = await fixture.ask('start-observer');
      expect(started).toMatchObject({ ok: true, result: { completed: true, recovered: false, observer: {
        observerEpoch: original.result.observer.observerEpoch, awaitingReconnect: 1,
      } } });
      const before = workers[0]!.posted.filter(message => (message as WorkerInbound).type === 'chunk').length;
      await exchange(stale, frame(Buffer.from([3])));
      expect(workers[0]!.posted.filter(message => (message as WorkerInbound).type === 'chunk')).toHaveLength(before);
      const fresh = await peer(fixture.port);
      await exchange(fresh, frame(Buffer.from([4])));
      expect(workers[0]!.posted.filter(message => (message as WorkerInbound).type === 'chunk').length).toBeGreaterThan(before);
      stale.destroy();
      fresh.destroy();
    } finally { await fixture.stop(); }
  });

  it('reinstalls a worker after an ACK timeout and only resumes observation on fresh sockets', async () => {
    const workers: RegistryWorker[] = [];
    const fixture = await relayFixture({ createWorker: () => {
      const worker = new RegistryWorker(workers.length > 0);
      workers.push(worker);
      return worker;
    }, limits: { ackTimeoutMs: 30 } });
    try {
      const before = (await fixture.ask('status')).result.observer.observerEpoch;
      const first = await peer(fixture.port);
      await exchange(first, frame(Buffer.from([1])));
      await waitFor(() => workers[0]!.terminated && fixture.sent.some(message => message.payload?.reason === 'observer-ack-timeout'), 'worker-retired');
      const started = await fixture.ask('start-observer');
      expect(started).toMatchObject({ ok: true, result: { recovered: true, observer: { running: true, awaitingReconnect: 1 } } });
      expect(started.result.observer.observerEpoch).not.toBe(before);
      await exchange(first, frame(Buffer.from([2])));
      expect(workers[1]!.posted).toHaveLength(0);
      const fresh = await peer(fixture.port);
      await exchange(fresh, frame(Buffer.from([3])));
      await waitFor(() => clientFrames(fixture.sent).length === 1, 'fresh-observation');
      expect(clientFrames(fixture.sent)[0]!.payload.frameSequence).toBe('1');
      first.destroy();
      fresh.destroy();
    } finally { await fixture.stop(); }
  });

  it('reports a rejected recovery when worker creation fails', async () => {
    const fixture = await relayFixture({ createWorker: () => { throw new Error('observer-worker-unavailable'); } });
    try {
      expect(await fixture.ask('start-observer')).toMatchObject({ ok: false, error: { code: 'observer-start-failed' } });
      expect((await fixture.ask('status')).result.observer).toMatchObject({ running: false, availability: 'unknown' });
      expect(fixture.sent.some(message => message.payload?.kind === 'observer-failure')).toBe(true);
    } finally { await fixture.stop(); }
  });

  it('reports observer commands as unsupported when observation is disabled', async () => {
    const createWorker = vi.fn(() => new RegistryWorker());
    const fixture = await relayFixture({ enabled: false, createWorker });
    try {
      for (const command of ['start-observer', 'stop-observer']) {
        expect(await fixture.ask(command)).toMatchObject({ ok: false, error: { code: 'unsupported-command' } });
      }
      expect(createWorker).not.toHaveBeenCalled();
      expect(fixture.sent.find(message => message.type === 'hello')!.capabilities).toEqual(['control']);
    } finally { await fixture.stop(); }
  });

  it('advertises only relay IPC capabilities that are implemented', async () => {
    const sent: Array<Record<string, any>> = [];
    const handle = await runRelayEntry({
      listenHost: '127.0.0.1', listenPort: 0, targetHost: '127.0.0.1', targetPort: 1,
      allowMinecraftUpstream: true, observer: { enabled: true },
    }, {
      send: message => { sent.push(message as Record<string, any>); return true; },
      on: () => undefined,
      off: () => undefined,
    });
    try {
      const hello = sent.find(message => message.type === 'hello')!;
      expect(hello.capabilities).toEqual(['control', 'observer']);
      expect(hello.capabilities).not.toContain('observe');
    } finally {
      await handle.stop();
    }
  });
});

describe('Round 5 — IPC channel contract (false means queued)', () => {
  it('relay publisher treats false as queued exactly once and reports no false gap', () => {
    const delivered: Array<Record<string, any>> = [];
    const publisher = createRelayObserverPublisher(
      { send: message => { delivered.push(message as Record<string, any>); return false; } },
      'relay_entry_epoch',
      'relay_session_queued',
    );
    publisher.event(observation('1'));
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      relaySessionEpoch: 'relay_session_queued',
      payload: { kind: 'observation', frameSequence: '1', relaySessionEpoch: 'relay_session_queued' },
    });
    expect(publisher.pending()).toBeUndefined();
    publisher.event(observation('2'));
    expect(delivered).toHaveLength(2);
    expect(delivered.some(message => message.payload?.kind === 'observer_gap')).toBe(false);
  });

  it('backpressures subsequent relay observations until the native send callback, then emits a gap', async () => {
    const delivered: unknown[] = [];
    let drained: ((error: Error | null) => void) | undefined;
    const publisher = createRelayObserverPublisher({
      send: () => { throw new Error('fixture bypassed the native callback'); },
      sendWithFeedback: (message, complete) => {
        delivered.push(message);
        if (delivered.length === 1) { drained = complete; return false; }
        complete(null);
        return true;
      },
    }, 'relay-entry');
    publisher.event(observation('1'));
    publisher.event(observation('2'));
    publisher.event(observation('3'));
    expect(delivered).toHaveLength(1);
    expect(publisher.pending()).toMatchObject({ dropped: 2 });
    drained?.(null);
    await tick();
    publisher.flushGap();
    expect(delivered).toMatchObject([
      { payload: { kind: 'observation', frameSequence: '1' } },
      { payload: { kind: 'observer_gap', gap: { dropped: 2 } } },
    ]);
    expect(publisher.pending()).toBeUndefined();
  });

  it('supervisor does not reject a request because send() returned false; one request is sent', async () => {
    class QueueingChild implements ChildProcessLike {
      readonly pid = 999;
      readonly sent: unknown[] = [];
      private readonly handlers = new Map<string, Set<(value?: unknown) => void>>();
      send(message: unknown) { this.sent.push(message); return false; }
      on(event: 'message' | 'exit' | 'error', listener: (value?: unknown) => void) { const set = this.handlers.get(event) ?? new Set(); set.add(listener); this.handlers.set(event, set); return this; }
      kill() { return true; }
      emit(event: 'message' | 'exit' | 'error', value?: unknown) { for (const listener of this.handlers.get(event) ?? []) listener(value); }
    }
    const child = new QueueingChild();
    const supervisor = new ProcessSupervisor({ spawn: () => child, ipcTimeoutMs: 200 });
    try {
      await supervisor.start();
      child.emit('message', { type: 'hello', protocolVersion: 1, process: 'relay', sessionEpoch: 'child-epoch', bootEpoch: 'boot', capabilities: [] });
      await tick();
      const pending = supervisor.request<{ sessions: number }>('status');
      await tick();
      const requests = child.sent.filter(message => (message as { type?: string }).type === 'request');
      expect(requests).toHaveLength(1);
      const sentRequest = requests[0] as { requestId: string };
      child.emit('message', { type: 'response', protocolVersion: 1, requestId: sentRequest.requestId, sessionEpoch: 'child-epoch', ok: true, result: { sessions: 0 } });
      await expect(pending).resolves.toEqual({ sessions: 0 });
      expect(child.sent.filter(message => (message as { type?: string }).type === 'request')).toHaveLength(1);
    } finally {
      await supervisor.stop();
    }
  });

  it('service does not report overflow/backpressure for a false/queued channel and delivers once', () => {
    const delivered: unknown[] = [];
    const events: string[] = [];
    const service = new BridgeService({
      ipc: { send: message => { delivered.push(message); return false; } },
      maxIpcMessages: 1,
    });
    service.on(event => events.push(event.type));
    return service.start().then(async () => {
      expect(service.status().ipc).toMatchObject({ globalUnknown: false, backpressured: false });
      service.publishObserver(observation('1'));
      service.publishObserver(observation('2'));
      expect(delivered.filter(message => (message as { type?: string }).type === 'observer-event')).toHaveLength(2);
      expect(events.filter(type => type === 'ipc-overflow')).toHaveLength(0);
      expect(service.status().ipc).toMatchObject({ globalUnknown: false, backpressured: false });
      await service.stop();
    });
  });
});

describe('Round 5 — arm is refused during an active IPC episode', () => {
  it('refuses arm while global unknown and revokes again for a later drop after recovery', async () => {
    let mode: 'ok' | 'fail' = 'ok';
    const sent: unknown[] = [];
    const relay = { state: 'running', start: async () => undefined, stop: async () => undefined, onExit: () => () => undefined };
    const service = new BridgeService({
      relay,
      controlReadiness: () => ({ ready: true, reasons: [] }),
      ipc: { trySend: message => { if (mode === 'fail') throw new Error('channel-unavailable'); sent.push(message); return true; } },
      maxIpcMessages: 1,
    });
    const events: string[] = [];
    service.on(event => events.push(event.type));
    try {
      await service.start();
      expect(service.armControl('initial').allowed).toBe(true);
      expect(service.status().admissionOpen).toBe(true);

      mode = 'fail';
      service.publishObserver(observation('1')); // fills the single slot; flush fails
      service.publishObserver(observation('2')); // drop in the same episode
      expect(service.status()).toMatchObject({ admissionOpen: false, controlRevoked: true, ipc: { globalUnknown: true, backpressured: true } });
      expect(events.filter(type => type === 'ipc-overflow')).toHaveLength(1);

      // Re-arming must not reopen admission while the channel is still failing.
      expect(service.armControl('during-episode').allowed).toBe(false);
      expect(service.status()).toMatchObject({ admissionOpen: false, controlRevoked: true });
      const refused = serviceCommandReply(request('arm'), { sessionEpoch: 'epoch', service });
      expect(refused).toMatchObject({ kind: 'reply', ok: false, error: { code: 'control-arm-refused' } });

      const lossRevision = service.status().ipc.lossRevision;
      expect(service.confirmIpcResync(lossRevision)).toBe(false);
      mode = 'ok';
      service.flush();
      expect(service.status().ipc).toMatchObject({ globalUnknown: true, backpressured: false });
      expect(sent).toContainEqual(expect.objectContaining({ type: 'ipc-overflow', lossRevision }));
      expect(service.confirmIpcResync(lossRevision - 1)).toBe(false);
      expect(service.confirmIpcResync(lossRevision)).toBe(true);
      expect(service.status().admissionOpen).toBe(false);
      expect(service.armControl('after-recovery').allowed).toBe(true);
      expect(service.status().admissionOpen).toBe(true);

      // A later drop is a new episode and revokes admission again.
      mode = 'fail';
      service.publishObserver(observation('3'));
      service.publishObserver(observation('4'));
      expect(service.status()).toMatchObject({ admissionOpen: false, controlRevoked: true, ipc: { globalUnknown: true } });
      expect(events.filter(type => type === 'ipc-overflow')).toHaveLength(2);
    } finally {
      mode = 'ok';
      service.flush();
      await service.stop();
    }
  });
});

describe('Round 5 — stopped sessions stop producing observations', () => {
  it('drops both directions of a parked socket and continues delivering for another socket', async () => {
    const worker = new FakeWorker();
    const events: ObserverEvent[] = [];
    const host = new ObserverWorkerHost({
      createWorker: () => worker,
      onEvent: event => events.push(event),
      limits: { maxInFlightMessages: 1 },
    });
    host.start();
    try {
      expect(host.attach('client-to-server', new Uint8Array([1]), 'stale')).toBe(true);
      expect(host.attach('client-to-server', new Uint8Array([2]), 'stale')).toBe(false);
      const stopEvents = events.length;
      for (const direction of ['client-to-server', 'server-to-client'] as const) {
        worker.emit('message', { type: 'event', event: { ...observation('9', direction), sessionEpoch: 'stale' } });
      }
      worker.emit('message', { type: 'state', sessionEpoch: 'stale', direction: 'client-to-server', state: { availability: 'degraded', phase: 'PLAY' } });
      expect(events).toHaveLength(stopEvents);
      expect(host.state().availability).toBe('unknown');
      expect(host.attach('server-to-client', new Uint8Array([1]), 'fresh')).toBe(true);
      worker.emit('message', { type: 'event', event: { ...observation('1', 'server-to-client'), sessionEpoch: 'fresh' } });
      expect(events.at(-1)).toMatchObject({ kind: 'observation', sessionEpoch: 'fresh', direction: 'server-to-client' });
    } finally { await host.stop(); }
  });
});

describe('Round 5 — ack deadlines track progress, not absolute post time', () => {
  it('keeps a worker that acknowledges slowly but steadily', async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const failures: string[] = [];
    const host = new ObserverWorkerHost({
      createWorker: () => worker,
      onEvent: () => {},
      onFailure: reason => failures.push(reason),
      limits: { ackTimeoutMs: 100 },
    });
    host.start();
    // Eight chunks are posted immediately; each ack arrives only 40ms apart. Every chunk's
    // absolute post deadline would be ~100ms, but progress resets the idle deadline.
    for (let index = 0; index < 8; index += 1) expect(host.attach('client-to-server', new Uint8Array([index]))).toBe(true);
    for (const chunk of worker.posted as Array<{ chunkId: string }>) {
      await vi.advanceTimersByTimeAsync(40);
      worker.emit('message', { type: 'ack', chunkId: chunk.chunkId });
    }
    await vi.advanceTimersByTimeAsync(500);
    expect(failures).toEqual([]);
    expect(worker.terminated).toBe(false);
    expect(host.state()).toMatchObject({ running: true });
    await host.stop();
  });
});

describe('Round 5 — global park anchoring', () => {
  it('does not resume the un-anchored direction when only one direction is reset', async () => {
    const observer = createBoundedObserver({ maxQueuedFrames: 1 });
    const observations: Array<Extract<ObserverEvent, { kind: 'observation' }>> = [];
    observer.subscribe(event => { if (event.kind === 'observation') observations.push(event); });
    // Overflow parks both directions globally.
    observer.attach('client-to-server', Buffer.from([1, 1, 1, 2]));
    expect(observer.health).toBe('unknown');
    observer.reset('client-to-server');
    observer.attach('client-to-server', frame(Buffer.from([1])));
    observer.attach('server-to-client', frame(Buffer.from([2])));
    await tick();
    expect(observations.map(event => event.direction)).toEqual(['client-to-server']);
    expect(observer.state().upstream.availability).toBe('unknown');
    observer.resetAll();
    observer.attach('server-to-client', frame(Buffer.from([3])));
    await tick();
    expect(observations.map(event => event.direction)).toEqual(['client-to-server', 'server-to-client']);
  });
});

describe('Round 5 — service command and capability truthfulness', () => {
  const config: BridgeServiceEntryConfig = {
    relay: {
      listenHost: '127.0.0.1', listenPort: 0, targetHost: '10.20.30.40', targetPort: 25_565,
      allowMinecraftUpstream: true, rewriteHandshake: true, heartbeatMs: 50,
    },
    observer: { enabled: true },
    profile: 'client-offline',
    network: 'upstream-explicit',
  };

  it('reports the real configured profile, network and target instead of hardcoded values', () => {
    const service = new BridgeService();
    const reply = serviceCommandReply(request('capabilities'), { sessionEpoch: 'epoch', service, config });
    expect(reply).toMatchObject({
      kind: 'reply', ok: true,
      result: {
        profile: 'client-offline',
        network: 'upstream-explicit',
        target: { host: '10.20.30.40', port: 25_565, source: 'configured-target' },
        upstream: { enabled: true, rewriteHandshake: true },
      },
    });
  });

  it('does not invent a profile when the caller did not supply one', () => {
    const service = new BridgeService();
    const relayOnly: BridgeServiceEntryConfig = { ...config, profile: undefined, network: undefined };
    const reply = serviceCommandReply(request('capabilities'), { sessionEpoch: 'epoch', service, config: relayOnly });
    expect(reply).toMatchObject({ kind: 'reply', ok: true, result: { profile: 'unspecified', network: 'upstream-explicit', target: { host: '10.20.30.40', port: 25_565 } } });
    expect(reply.kind === 'reply' ? reply.result : undefined).not.toMatchObject({ profile: 'client-offline' });
  });

  it('returns explicit command-unsupported for observer commands with no observer', () => {
    const service = new BridgeService();
    expect(serviceCommandReply(request('start-observer'), { sessionEpoch: 'epoch', service }))
      .toMatchObject({ kind: 'reply', ok: false, error: { code: 'command-unsupported' } });
    expect(serviceCommandReply(request('stop-observer'), { sessionEpoch: 'epoch', service }))
      .toMatchObject({ kind: 'reply', ok: false, error: { code: 'command-unsupported' } });
    const observer: ObserverMonitor = { start: () => undefined, stop: async () => undefined, state: () => ({ running: false }) };
    expect(serviceCommandReply(request('start-observer'), { sessionEpoch: 'epoch', service, observer }))
      .toMatchObject({ kind: 'start-observer' });
  });
});

describe('Round 5 — service start failure is not reported as success', () => {
  it('forwards start-observer to the relay child and returns the new observer epoch', async () => {
    class RespondingRelayChild implements ChildProcessLike {
      readonly pid = 4321;
      readonly sent: Array<Record<string, any>> = [];
      private readonly handlers = new Map<string, Set<(value?: unknown) => void>>();
      send(message: unknown) {
        const request = message as Record<string, any>;
        this.sent.push(request);
        queueMicrotask(() => {
          if (request.type === 'hello') {
            this.emit('message', { type: 'hello', protocolVersion: 1, process: 'relay', sessionEpoch: 'relay_child_epoch', bootEpoch: 'relay_boot', capabilities: [] });
          } else if (request.type === 'request' && request.command === 'start-observer') {
            this.emit('message', {
              type: 'response', protocolVersion: 1, requestId: request.requestId, sessionEpoch: 'relay_child_epoch', ok: true,
              result: { accepted: true, completed: true, recovered: true, observer: { running: true, availability: 'degraded', observerEpoch: 'observer_new_epoch', awaitingReconnect: 0 } },
            });
          } else if (request.type === 'request' && request.command === 'shutdown') {
            this.emit('message', { type: 'response', protocolVersion: 1, requestId: request.requestId, sessionEpoch: 'relay_child_epoch', ok: true, result: { stopped: true } });
            this.emit('exit', 0);
          }
        });
        // queued, not rejected: the service must still wait for the correlated response.
        return false;
      }
      on(event: 'message' | 'exit' | 'error', listener: (value?: unknown) => void) {
        const set = this.handlers.get(event) ?? new Set(); set.add(listener); this.handlers.set(event, set); return this;
      }
      kill() { return true; }
      emit(event: 'message' | 'exit' | 'error', value?: unknown) { for (const listener of this.handlers.get(event) ?? []) listener(value); }
    }
    const child = new RespondingRelayChild();
    relaySpawnState.child = child;
    const sent: Array<Record<string, any>> = [];
    let onMessage: ((value?: unknown) => void) | undefined;
    const ipc = {
      send: (message: unknown) => { sent.push(message as Record<string, any>); return true; },
      on: (event: 'message' | 'disconnect', listener: (value?: unknown) => void) => { if (event === 'message') onMessage = listener; return undefined; },
      off: () => undefined,
    };
    const handle = await runBridgeServiceEntry({
      relay: { listenHost: '127.0.0.1', listenPort: 0, targetHost: '127.0.0.1', targetPort: 25565, allowMinecraftUpstream: true },
      observer: { enabled: true },
      helloTimeoutMs: 500,
    }, ipc, { log: () => undefined });
    try {
      expect(sent.some(message => message.type === 'hello')).toBe(true);
      const hello = sent.find(message => message.type === 'hello')!;
      // Only implemented capabilities are advertised: the passive observer is present, but
      // there is no `observe` IPC command on this service.
      expect(hello.capabilities).toEqual(['control', 'relay', 'observer']);
      expect(hello.capabilities).not.toContain('observe');
      expect(onMessage).toBeDefined();
      onMessage!({ type: 'request', protocolVersion: 1, requestId: 'recover-1', sessionEpoch: handle.sessionEpoch, command: 'start-observer', payload: {} });
      await waitFor(() => sent.some(message => message.type === 'response' && message.requestId === 'recover-1'), 'observer-recovery-response');
      const recovery = sent.find(message => message.type === 'response' && message.requestId === 'recover-1')!;
      expect(recovery).toMatchObject({ ok: true, result: { completed: true, recovered: true, observer: { observerEpoch: 'observer_new_epoch' } } });
      // The service forwarded a real relay command rather than returning a local no-op success.
      expect(child.sent.some(message => message.type === 'request' && message.command === 'start-observer')).toBe(true);
    } finally {
      await handle.stop('test-cleanup');
    }
  });

  it('sends the shutdown reply only after the service stop completes', async () => {
    const order: string[] = [];
    const exitCodes: number[] = [];
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { exitCodes.push(code ?? 0); return undefined as never; }) as typeof process.exit);
    class SlowRelayChild implements ChildProcessLike {
      readonly pid = 9876;
      readonly sent: Array<Record<string, any>> = [];
      private readonly handlers = new Map<string, Set<(value?: unknown) => void>>();
      send(message: unknown) {
        const request = message as Record<string, any>;
        this.sent.push(request);
        queueMicrotask(() => {
          if (request.type === 'hello') {
            this.emit('message', { type: 'hello', protocolVersion: 1, process: 'relay', sessionEpoch: 'relay_child_epoch', bootEpoch: 'relay_boot', capabilities: [] });
          } else if (request.type === 'request' && request.command === 'shutdown') {
            order.push('relay-stop-requested');
            setTimeout(() => {
              order.push('relay-exited');
              this.emit('message', { type: 'response', protocolVersion: 1, requestId: request.requestId, sessionEpoch: 'relay_child_epoch', ok: true, result: { stopped: true } });
              this.emit('exit', 0);
            }, 30);
          }
        });
        return true;
      }
      on(event: 'message' | 'exit' | 'error', listener: (value?: unknown) => void) {
        const set = this.handlers.get(event) ?? new Set(); set.add(listener); this.handlers.set(event, set); return this;
      }
      kill() { return true; }
      emit(event: 'message' | 'exit' | 'error', value?: unknown) { for (const listener of this.handlers.get(event) ?? []) listener(value); }
    }
    relaySpawnState.child = new SlowRelayChild();
    const sent: Array<Record<string, any>> = [];
    let onMessage: ((value?: unknown) => void) | undefined;
    const ipc = {
      send: (message: unknown) => {
        const value = message as Record<string, any>;
        sent.push(value);
        if (value.type === 'response' && value.requestId === 'shutdown-order') order.push('service-shutdown-reply');
        return true;
      },
      on: (event: 'message' | 'disconnect', listener: (value?: unknown) => void) => { if (event === 'message') onMessage = listener; return undefined; },
      off: () => undefined,
    };
    const handle = await runBridgeServiceEntry({
      relay: { listenHost: '127.0.0.1', listenPort: 0, targetHost: '127.0.0.1', targetPort: 25565, allowMinecraftUpstream: true },
      observer: { enabled: false },
      helloTimeoutMs: 500,
      shutdownGraceMs: 1_000,
    }, ipc, { log: () => undefined });
    try {
      onMessage!({ type: 'request', protocolVersion: 1, requestId: 'shutdown-order', sessionEpoch: handle.sessionEpoch, command: 'shutdown', payload: {} });
      await waitFor(() => sent.some(message => message.type === 'response' && message.requestId === 'shutdown-order'), 'shutdown-response', 2_000);
      const reply = sent.find(message => message.type === 'response' && message.requestId === 'shutdown-order')!;
      expect(reply).toMatchObject({ ok: true, result: { stopped: true } });
      // The reply must not precede the relay child's stop completion.
      expect(order).toEqual(['relay-stop-requested', 'relay-exited', 'service-shutdown-reply']);
      expect(exitCodes).toEqual([0]);
    } finally {
      await handle.stop('test-cleanup');
      exit.mockRestore();
    }
  });

  it('never sends hello when the service never reaches running and rejects the entry', async () => {
    const handlers = new Map<string, Set<(value?: unknown) => void>>();
    const fakeChild = {
      pid: 1234,
      send: (_message: unknown) => false,
      on: (event: string, listener: (value?: unknown) => void) => {
        const set = handlers.get(event) ?? new Set(); set.add(listener); handlers.set(event, set); return fakeChild;
      },
      kill: () => true,
    };
    relaySpawnState.child = fakeChild;
    const sent: Array<Record<string, any>> = [];
    const ipc = {
      send: (message: unknown) => { sent.push(message as Record<string, any>); return true; },
      on: () => undefined,
      off: () => undefined,
    };
    const failingConfig: BridgeServiceEntryConfig = {
      relay: { listenHost: '127.0.0.1', listenPort: 0, targetHost: '127.0.0.1', targetPort: 25565, allowMinecraftUpstream: true },
      observer: { enabled: false },
      helloTimeoutMs: 50,
    };
    await expect(runBridgeServiceEntry(failingConfig, ipc, { log: () => undefined })).rejects.toThrow(/ipc-hello-timeout|supervisor/);
    expect(sent.filter(message => message.type === 'hello')).toHaveLength(0);
  });
});

/**
 * `runBridgeServiceEntry` forks the relay through this module. The start-failure test
 * replaces the spawner with a child that never sends its hello, so no real process is
 * launched while the failure path itself stays real.
 */
const relaySpawnState = vi.hoisted(() => ({ child: undefined as ChildProcessLike | undefined }));
vi.mock('../../src/bridge/relay/spawn.js', () => ({
  spawnRelayProcess: () => {
    if (!relaySpawnState.child) throw new Error('relay-spawn-not-configured');
    return relaySpawnState.child;
  },
}));
