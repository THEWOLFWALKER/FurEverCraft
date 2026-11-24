import type { ObserverEvent } from '../observer/bounded.js';
import { randomUUID } from 'node:crypto';
import { ObserverWorkerHost, stoppedObserverState, type ObserverHostLimits, type WorkerLike } from '../observer/host.js';
import { IpcRequestSchema } from '../ipc/protocol.js';
import { redactError } from '../../diagnostics/redaction.js';
import { createRawTcpRelay, type RelayConfig } from './raw.js';
import type { CandidatePlayEvent } from '../observer/candidate-play.js';

export type RelayCandidateEvent = (CandidatePlayEvent | { kind: 'session-open' | 'session-close'; sessionEpoch: string }) & { observerEpoch: string };

/**
 * Relay child entry. Started by the local supervisor via child_process fork. It owns only the
 * raw TCP relay; it accepts control/status requests and posts redacted state, never raw socket
 * write authority to the Runtime.
 *
 * When an observer worker is enabled it lives inside this process and receives a passive copy
 * of every source chunk. Observer failure is reported over IPC and never stops forwarding.
 * start-observer/stop-observer really create and terminate that worker; a completed response is
 * only sent after the worker reports ready or has actually stopped.
 */
export type RelayEntryConfig = RelayConfig & {
  heartbeatMs?: number;
  observer?: {
    enabled?: boolean;
    maxSessions?: number;
    limits?: Partial<ObserverHostLimits>;
    readyTimeoutMs?: number;
    /** Explicit unverified 26.3 observation channel. Never grants control. */
    candidatePlay?: boolean;
  };
};

type RelayIpc = {
  send(message: unknown): boolean;
  sendWithFeedback?(message: unknown, complete: (error: Error | null) => void): boolean;
  on(event: 'message' | 'disconnect', listener: (message?: unknown) => void): unknown;
  off?(event: 'message' | 'disconnect', listener: (message?: unknown) => void): unknown;
};

export type RelayObserverPublisher = {
  /** Forward one observer event, coalescing observations while the IPC channel is unavailable. */
  event(event: ObserverEvent): void;
  candidate(event: RelayCandidateEvent): void;
  /** Retry a pending coalesced gap; called from the bounded heartbeat, never per chunk. */
  flushGap(): void;
  pending(): { dropped: number } | undefined;
};

/**
 * Bounded relay->service observation bridge.
 *
 * The channel contract is explicit: `ipc.send()` returning false means the parent channel
 * queued the message; it was handed off once and must not be retried. Observation
 * observations are dropped and coalesced while the real channel is busy or a send fails.
 * Relay forwarding never consults this state.
 */
export function createRelayObserverPublisher(
  ipc: Pick<RelayIpc, 'send' | 'sendWithFeedback'>,
  sessionEpoch: string,
  relaySessionEpoch?: string,
): RelayObserverPublisher {
  let pressure: { dropped: number } | undefined;
  let nativePending = false;
  const recordDrop = (count = 1) => {
    pressure ??= { dropped: 0 };
    pressure.dropped += count;
  };
  const withIdentity = (event: ObserverEvent): ObserverEvent => (
    relaySessionEpoch === undefined
      ? event
      : ({ ...event, relaySessionEpoch } as ObserverEvent & { relaySessionEpoch: string })
  );
  const send = (event: string, payload: unknown, droppedOnFailure = 1): boolean => {
    if (nativePending) return false;
    const message = { type: 'event', protocolVersion: 1, sessionEpoch, ...(relaySessionEpoch === undefined ? {} : { relaySessionEpoch }), event, payload };
    try {
      const feedback = ipc.sendWithFeedback;
      if (!feedback) {
        ipc.send(message);
        return true;
      }
      const ready = feedback.call(ipc, message, error => {
        queueMicrotask(() => {
          if (!ready) nativePending = false;
          if (error) recordDrop(droppedOnFailure);
        });
      });
      if (!ready) nativePending = true;
      return true;
    } catch { return false; }
  };
  const sendGap = (dropped: number): boolean => send('observer', withIdentity({
    kind: 'observer_gap', source: 'client', sessionEpoch: `observer_ipc_${relaySessionEpoch ?? sessionEpoch}`,
    gap: { scope: 'global', reason: 'relay-ipc-backpressure', dropped },
  } satisfies ObserverEvent), dropped);
  return {
    event(event) {
      if (pressure) { recordDrop(); return; }
      if (send('observer', withIdentity(event))) return;
      recordDrop();
    },
    candidate(event) {
      if (pressure || !send('candidate-play', event)) recordDrop();
    },
    flushGap() {
      if (!pressure) return;
      if (sendGap(pressure.dropped)) pressure = undefined;
    },
    pending() { return pressure ? { ...pressure } : undefined; },
  };
}

export async function runRelayEntry(
  config: RelayEntryConfig,
  ipc: RelayIpc,
  options: { createWorker?: () => WorkerLike; exit?: (code: number) => void } = {},
): Promise<{ stop: () => Promise<void> }> {
  const sessionEpoch = `relay_session_${randomUUID()}`;
  const publisher = createRelayObserverPublisher(ipc, sessionEpoch);
  const { observer: observerConfig, ...relayConfig } = config;
  let observer: ObserverWorkerHost | undefined;
  const observationEnabled = observerConfig?.enabled === true;
  const activeSessions = new Set<string>();
  let observerEpoch: string | undefined;
  const awaitingReconnect = new Set<string>();
  let startingObserver: ReturnType<typeof installObserver> | undefined;
  let observerGeneration = 0;
  const observerState = () => ({
    ...(observer?.state() ?? stoppedObserverState()),
    observerEpoch,
    awaitingReconnect: awaitingReconnect.size,
  });
  const sendDiagnostic = (reason: string) => {
    try { ipc.send({ type: 'event', protocolVersion: 1, sessionEpoch, event: 'diagnostic', payload: { kind: 'observer-failure', reason } }); }
    catch { /* parent loss is handled by the disconnect event */ }
  };

  const installObserver = async (generation: number) => {
    if (stopping) throw new Error('relay-stopping');
    if (observer?.state().running) return { recovered: false, observer: observerState() };
    if (observer) {
      await observer.stop();
      observer = undefined;
    }
    const host = new ObserverWorkerHost({
      createWorker: options.createWorker,
      suppressCandidateChat: true,
      onEvent: event => {
        if (observer !== host || !activeSessions.has(event.sessionEpoch) || awaitingReconnect.has(event.sessionEpoch)) return;
        if (event.kind === 'observer_gap' && event.gap.scope === 'global') awaitingReconnect.add(event.sessionEpoch);
        publisher.event(event);
      },
      ...(observerConfig?.candidatePlay === true ? { onCandidatePlay: (event: CandidatePlayEvent) => {
        if (observer !== host || !observerEpoch || !activeSessions.has(event.sessionEpoch) || awaitingReconnect.has(event.sessionEpoch)) return;
        // Server chat can echo credentials. Keep free-form text inside the observer until
        // the authenticated action broker can classify and redact it in the correct scope.
        const safeEvent = event.kind === 'play-packet' && event.result.status === 'decoded'
          ? { ...event, result: { ...event.result, events: event.result.events.filter(item => item.domain !== 'chat') } }
          : event;
        publisher.candidate({ ...safeEvent, observerEpoch });
      } } : {}),
      onFailure: reason => {
        if (observer !== host) return;
        for (const epoch of activeSessions) awaitingReconnect.add(epoch);
        sendDiagnostic(reason);
      },
      limits: {
        ...(observerConfig?.maxSessions === undefined ? {} : { maxSessions: observerConfig.maxSessions }),
        ...observerConfig?.limits,
      },
    });
    try {
      host.start();
      await host.ready(observerConfig?.readyTimeoutMs ?? 2_000);
    } catch (error) {
      await host.stop().catch(() => undefined);
      throw error;
    }
    if (stopping || generation !== observerGeneration) {
      await host.stop().catch(() => undefined);
      throw new Error(stopping ? 'relay-stopping' : 'observer-start-superseded');
    }
    // A new worker cannot infer framing from a TCP stream it joined midway through.
    for (const epoch of activeSessions) awaitingReconnect.add(epoch);
    observer = host;
    observerEpoch = randomUUID();
    return { recovered: true, observer: observerState() };
  };

  const startObserver = () => {
    if (!startingObserver) {
      startingObserver = installObserver(++observerGeneration).finally(() => { startingObserver = undefined; });
    }
    return startingObserver;
  };

  const stopObserver = async (): Promise<unknown> => {
    observerGeneration++;
    const current = observer;
    observer = undefined;
    observerEpoch = undefined;
    if (current) await current.stop();
    await startingObserver?.catch(() => undefined);
    return observerState();
  };

  let stopping = false;
  if (observationEnabled) {
    try { await startObserver(); }
    catch { sendDiagnostic('observer-worker-unavailable'); }
  }

  const relay = createRawTcpRelay({
    ...relayConfig,
    onChunk: (direction, chunk, relaySessionEpoch) => {
      // The worker owns bounded framing; a failure here degrades observation only.
      try { if (!awaitingReconnect.has(relaySessionEpoch)) observer?.attach(direction, chunk, relaySessionEpoch); } catch { /* never block forwarding */ }
    },
    onSessionClose: relaySessionEpoch => {
      if (observerConfig?.candidatePlay && observerEpoch) publisher.candidate({ kind: 'session-close', sessionEpoch: relaySessionEpoch, observerEpoch });
      activeSessions.delete(relaySessionEpoch);
      awaitingReconnect.delete(relaySessionEpoch);
      try { observer?.closeSession(relaySessionEpoch); } catch { /* never block teardown */ }
    },
  });
  const unsubscribeSessions = relay.onSession(session => {
    activeSessions.add(session.sessionEpoch);
    if (observerConfig?.candidatePlay && observerEpoch) publisher.candidate({ kind: 'session-open', sessionEpoch: session.sessionEpoch, observerEpoch });
  });
  try { await relay.start(); }
  catch (error) {
    await stopObserver();
    throw error;
  }
  // Advertise only commands this entry actually implements. `observe` is not an IPC command
  // here (observation is passive); advertising it invites a caller to request an operation
  // that can only fail with command-unsupported. `observer` is advertised when observation is
  // configured for this relay (matching the v0.2 `observers.enabled` semantics).
  ipc.send({
    type: 'hello', protocolVersion: 1, process: 'relay', sessionEpoch, bootEpoch: sessionEpoch,
    capabilities: observationEnabled ? ['control', 'observer'] : ['control'],
  });
  const heartbeat = setInterval(() => {
    publisher.flushGap();
    try { ipc.send({
      type: 'event', protocolVersion: 1, sessionEpoch, event: 'relay-state',
      payload: { sessions: relay.sessions().length, listenPort: relay.address.port, quota: relay.quota(), observer: observerState() },
    }); } catch { /* disconnect owns shutdown */ }
  }, config.heartbeatMs ?? 250);

  let stopPromise: Promise<void> | undefined;
  const stop = () => {
    if (stopPromise) return stopPromise;
    stopping = true;
    clearInterval(heartbeat);
    ipc.off?.('message', onMessage);
    ipc.off?.('disconnect', onDisconnect);
    unsubscribeSessions();
    stopPromise = Promise.all([stopObserver(), relay.stop()]).then(() => undefined);
    return stopPromise;
  };
  const onMessage = (value?: unknown) => {
    if (stopping) return;
    const parsed = IpcRequestSchema.safeParse(value);
    if (!parsed.success) return;
    const request = parsed.data;
    const reply = (result: unknown) => ipc.send({ type: 'response', protocolVersion: 1, requestId: request.requestId, sessionEpoch, ok: true, result });
    const reject = (code: string, message: string) => ipc.send({ type: 'response', protocolVersion: 1, requestId: request.requestId, sessionEpoch, ok: false, error: { code, message } });
    if (request.sessionEpoch !== sessionEpoch) {
      reject('stale-session', 'session epoch mismatch');
      return;
    }
    switch (request.command) {
      case 'status':
        reply({ sessions: relay.sessions().length, address: relay.address, quota: relay.quota(), observer: observerState() });
        break;
      case 'start-observer':
      case 'stop-observer':
        if (!observationEnabled) {
          reject('unsupported-command', 'observer disabled');
          break;
        }
        if (request.command === 'start-observer') {
          void startObserver().then(
            outcome => reply({ accepted: true, completed: true, status: 'running', ...outcome }),
            error => reject('observer-start-failed', redactError(error)),
          ).catch(onDisconnect);
        } else {
          void stopObserver().then(
            observer => reply({ accepted: true, completed: true, status: 'stopped', observer }),
            error => reject('observer-stop-failed', redactError(error)),
          ).catch(onDisconnect);
        }
        break;
      case 'shutdown':
        void stop().then(
          () => { reply({ stopped: true }); options.exit?.(0); },
          error => { reject('relay-stop-failed', redactError(error)); options.exit?.(1); },
        ).catch(onDisconnect);
        break;
      default:
        reject('unsupported-command', request.command);
    }
  };
  const onDisconnect = () => { void stop().then(() => options.exit?.(0), () => options.exit?.(1)); };
  ipc.on('message', onMessage);
  ipc.on('disconnect', onDisconnect);
  return { stop };
}

// Entry points are only launched when this module is the process entry. Requiring the config
// env var (which the spawn helper always sets) keeps the bootstrap from firing when the module
// is merely imported by a test harness that happens to expose an IPC channel.
if (process.send && process.env.FUREVERCRAFT_RELAY_CONFIG) {
  const config = JSON.parse(process.env.FUREVERCRAFT_RELAY_CONFIG) as RelayEntryConfig;
  void runRelayEntry(config, { send: message => process.send!(message, () => undefined), sendWithFeedback: (message, complete) => process.send!(message, complete), on: (event, listener) => process.on(event, listener), off: (event, listener) => process.off(event, listener) }, { exit: code => { process.exitCode = code; if (process.connected) process.disconnect?.(); } }).then(handle => {
    // SIGTERM is a graceful request (flush/close sessions), not an abrupt kill. The supervisor
    // falls back to force-kill only when the bounded grace expires without an exit.
    const shutdown = () => { void handle.stop().then(() => process.exit(0)).catch(() => process.exit(1)); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }, () => { process.exit(1); });
}
