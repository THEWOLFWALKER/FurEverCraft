import { randomUUID } from 'node:crypto';
import {
  DirectionalFrameDecoder,
  type ControlEvent,
  type ControlEventRecognizer,
  type DecodedFrame,
  type ObserverCompressionState,
  type ObserverDirection,
  type ObserverPhase,
} from './framing.js';

export type ObserverLimits = {
  maxFrameBytes: number;
  maxDecompressedBytes: number;
  maxQueuedFrames: number;
  maxQueuedBytes: number;
  maxConcurrency: number;
  taskTimeoutMs: number;
  maxCompressionRatio: number;
  compressionRatioFloorBytes: number;
  maxVarIntBytes: number;
  maxDecompressMs: number;
};
export type { ObserverDirection, ObserverCompressionState, ObserverPhase, ControlEvent };

/**
 * Framing is per direction. `phase` stays `UNKNOWN` until a recognised control event
 * establishes it; compression is tracked independently for each direction as well.
 * `UNKNOWN` means interpretation for that direction stopped, not that a phase was
 * guessed from packet boundaries.
 */
export type ObserverPhaseState = ObserverPhase;
export type ObserverPayloadKind = 'frame-metadata';
export type ObserverDirectionState = {
  direction: ObserverDirection;
  byteOffset: string;
  frameSequence: string;
  phase: ObserverPhaseState;
  compression: ObserverCompressionState;
  compressionThreshold: number | null;
  assumedCompression?: 'uncompressed';
  payloadKind: ObserverPayloadKind;
  availability: 'degraded' | 'unknown';
  stoppedReason?: string;
};
export type ObserverHealth = 'healthy' | 'degraded' | 'unknown' | 'stopped';
export type ObserverEvent =
  | {
      kind: 'observation';
      source: 'client';
      sessionEpoch: string;
      direction: ObserverDirection;
      frameSequence: string;
      phase: ObserverPhaseState;
      compression: ObserverCompressionState;
      compressionAssumed?: 'uncompressed';
      availability: 'degraded';
      payload: {
        kind: ObserverPayloadKind;
        bytes: number;
        payloadBytes: number;
        offsetStart: string;
        offsetEnd: string;
        compressed: boolean;
      };
    }
  | {
      kind: 'observer_gap';
      source: 'client';
      sessionEpoch: string;
      gap: { scope: 'global' | 'domain'; reason: string; direction?: ObserverDirection; fromFrame?: string; toFrame?: string; dropped?: number };
    };
export type ObserverListener = (event: ObserverEvent) => unknown;
type PendingFrame = DecodedFrame;

const defaults: ObserverLimits = {
  maxFrameBytes: 8 * 1024 * 1024,
  maxDecompressedBytes: 32 * 1024 * 1024,
  maxQueuedFrames: 128,
  maxQueuedBytes: 32 * 1024 * 1024,
  maxConcurrency: 2,
  taskTimeoutMs: 2_000,
  maxCompressionRatio: 256,
  compressionRatioFloorBytes: 1024 * 1024,
  maxVarIntBytes: 5,
  maxDecompressMs: 2_000,
};
const PAYLOAD_KIND: ObserverPayloadKind = 'frame-metadata';

export type BoundedObserverOptions = {
  limits?: Partial<ObserverLimits>;
  /** Optional control-event recogniser. It must not scan bytes for a plausible boundary. */
  recogniseControl?: ControlEventRecognizer;
  /** Injectable inflation for tests; defaults to bounded zlib inflate. */
  inflate?: (data: Buffer, maxOutputLength: number) => Buffer;
  now?: () => number;
  /**
   * Relay connection epoch this observer belongs to. Each TCP connection gets its own
   * observer, so events are attributed to the connection instead of a shared worker epoch.
   */
  sessionEpoch?: string;
};

export class BoundedObserver {
  readonly sessionEpoch: string;
  private healthValue: ObserverHealth = 'degraded';
  private readonly listeners = new Set<ObserverListener>();
  private readonly isolatedListeners = new Set<ObserverListener>();
  private readonly decoders: Record<ObserverDirection, DirectionalFrameDecoder>;
  private readonly pending: PendingFrame[] = [];
  private readonly generations: Record<ObserverDirection, number> = { 'client-to-server': 0, 'server-to-client': 0 };
  private queuedBytes = 0;
  private stopped = false;
  private draining = false;
  private inflight = 0;
  private readonly slotWaiters = new Set<() => void>();
  private readonly stopSignal: Promise<void>;
  private resolveStopSignal!: () => void;
  private readonly limits: ObserverLimits;
  private readonly now: () => number;

  constructor(options: Partial<ObserverLimits> & Pick<BoundedObserverOptions, 'recogniseControl' | 'inflate' | 'now' | 'sessionEpoch'> = {}) {
    this.limits = { ...defaults, ...options };
    this.sessionEpoch = options.sessionEpoch ?? `observer_${randomUUID()}`;
    this.now = options.now ?? (() => Number(process.hrtime.bigint() / 1_000_000n));
    this.stopSignal = new Promise<void>(resolve => { this.resolveStopSignal = resolve; });
    const decoderOptions = {
      recogniseControl: options.recogniseControl,
      inflate: options.inflate,
      now: this.now,
    };
    this.decoders = {
      'client-to-server': new DirectionalFrameDecoder('client-to-server', this.limits, decoderOptions),
      'server-to-client': new DirectionalFrameDecoder('server-to-client', this.limits, decoderOptions),
    };
  }

  get health(): ObserverHealth { return this.healthValue; }
  queued(): { frames: number; bytes: number } { return { frames: this.pending.length, bytes: this.queuedBytes }; }

  attach(direction: ObserverDirection, chunk: Uint8Array): void {
    if (this.stopped) return;
    const decoder = this.decoders[direction];
    if (decoder.stopped) return;
    const result = decoder.attach(chunk);
    if (result.failure) {
      this.markUnknownFromDecoder(direction, result.failure.reason);
      return;
    }
    for (const frame of result.frames) if (!this.enqueue(frame)) return;
    void this.drain();
  }

  /** Apply an explicitly recognised per-direction control event. */
  control(direction: ObserverDirection, event: ControlEvent | undefined): void {
    if (this.stopped) return;
    this.decoders[direction].control(event);
    if (this.decoders[direction].stopped) this.markUnknownFromDecoder(direction, this.decoders[direction].stopReason ?? 'control-unknown');
  }

  setCompression(direction: ObserverDirection, enabled: boolean, threshold = 0): void {
    this.decoders[direction].setCompression(enabled, threshold);
    if (this.decoders[direction].stopped) this.markUnknownFromDecoder(direction, this.decoders[direction].stopReason ?? 'compression-control-invalid');
  }

  setPhase(direction: ObserverDirection, phase: ObserverPhase): void {
    this.decoders[direction].setPhase(phase);
  }

  subscribe(listener: ObserverListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  state() {
    const directions = this.directionStates();
    return {
      upstream: directions.find(state => state.direction === 'server-to-client')!,
      downstream: directions.find(state => state.direction === 'client-to-server')!,
    };
  }

  markUnknown(reason = 'framing-loss', direction?: ObserverDirection, fromFrame?: string): void {
    if (this.stopped) return;
    this.healthValue = 'unknown';
    for (const key of Object.keys(this.decoders) as ObserverDirection[]) {
      this.decoders[key].markUnknown(reason);
      this.generations[key]++;
    }
    this.dropPending();
    this.gap('global', reason, direction, fromFrame);
  }

  /** A directional reset establishes one new framing anchor. Its peer stays parked. */
  reset(direction: ObserverDirection): void {
    if (this.stopped) return;
    this.generations[direction]++;
    this.decoders[direction].reset();
    this.dropPending(direction);
    this.healthValue = this.directionStates().some(state => state.availability === 'unknown') ? 'unknown' : 'degraded';
  }

  resetAll(): void {
    this.reset('client-to-server');
    this.reset('server-to-client');
  }

  private directionStates(): ObserverDirectionState[] {
    return (Object.keys(this.decoders) as ObserverDirection[]).map(direction => {
      const decoder = this.decoders[direction];
      return {
        direction,
        byteOffset: decoder.byteOffset,
        frameSequence: decoder.frameSequence,
        phase: decoder.phase,
        compression: decoder.compression,
        compressionThreshold: decoder.compressionThreshold,
        ...(decoder.compressionAssumed === undefined ? {} : { assumedCompression: decoder.compressionAssumed }),
        payloadKind: PAYLOAD_KIND,
        availability: decoder.stopped ? 'unknown' : 'degraded',
        ...(decoder.stopReason === undefined ? {} : { stoppedReason: decoder.stopReason }),
      };
    });
  }

  private markUnknownFromDecoder(direction: ObserverDirection, reason: string): void {
    this.markUnknown(reason, direction);
  }

  private enqueue(frame: DecodedFrame): boolean {
    if (this.pending.length >= this.limits.maxQueuedFrames || this.queuedBytes + frame.payloadBytes > this.limits.maxQueuedBytes) {
      // The dropped frame may have changed the wire contract in both directions.
      this.markUnknown('queue-overflow', frame.direction, frame.frameSequence);
      return false;
    }
    this.pending.push(frame);
    this.queuedBytes += frame.payloadBytes;
    return true;
  }

  private dropPending(direction?: ObserverDirection): void {
    for (let index = this.pending.length - 1; index >= 0; index -= 1) {
      const frame = this.pending[index]!;
      if (direction && frame.direction !== direction) continue;
      this.queuedBytes = Math.max(0, this.queuedBytes - frame.payloadBytes);
      this.pending.splice(index, 1);
    }
  }

  private async drain(): Promise<void> {
    if (this.draining || this.stopped) return;
    this.draining = true;
    try {
      while (!this.stopped && this.pending.length > 0) {
        // Never dispatch over capacity. A timed-out listener keeps its slot until it truly
        // settles (or the observer stops), so capacity can legitimately be zero here.
        if (this.inflight >= this.limits.maxConcurrency) {
          await this.waitForSlot();
          continue;
        }
        const item = this.pending.shift()!;
        this.queuedBytes = Math.max(0, this.queuedBytes - item.payloadBytes);
        void this.dispatch(item);
      }
    } finally {
      this.draining = false;
      if (!this.stopped && this.pending.length > 0) void this.drain();
    }
  }

  private waitForSlot(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise<void>(resolve => { this.slotWaiters.add(resolve); });
  }

  private releaseSlot(): void {
    this.inflight = Math.max(0, this.inflight - 1);
    const waiter = this.slotWaiters.values().next().value as (() => void) | undefined;
    if (waiter) { this.slotWaiters.delete(waiter); waiter(); }
  }

  private async dispatch(item: PendingFrame): Promise<void> {
    // Frame metadata only: the outer length is framing, not a decoded packet ID; no
    // packet fields are parsed or exposed.
    const event: ObserverEvent = {
      kind: 'observation',
      source: 'client',
      sessionEpoch: this.sessionEpoch,
      direction: item.direction,
      frameSequence: item.frameSequence,
      phase: item.phase,
      compression: item.compression,
      ...(item.compressionAssumed === undefined ? {} : { compressionAssumed: item.compressionAssumed }),
      availability: 'degraded',
      payload: {
        kind: PAYLOAD_KIND,
        bytes: item.frameBytes,
        payloadBytes: item.payloadBytes,
        offsetStart: item.offsetStart,
        offsetEnd: item.offsetEnd,
        compressed: item.compressed,
      },
    };
    const generation = this.generations[item.direction];
    this.inflight += 1;
    const outcomes = [...this.listeners]
      .filter(listener => !this.isolatedListeners.has(listener))
      .map(listener => {
        let settled = false;
        const promise = Promise.resolve()
          .then(() => {
            if (!this.stopped && this.generations[item.direction] === generation) return listener(event);
          })
          .catch(() => undefined)
          .finally(() => { settled = true; });
        return { listener, settled: () => settled, promise };
      });
    const work = Promise.all(outcomes.map(outcome => outcome.promise)).then(() => undefined);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        timedOut = true;
        if (this.healthValue === 'healthy') this.healthValue = 'degraded';
        resolve();
      }, this.limits.taskTimeoutMs);
    });
    await Promise.race([work, timeout, this.stopSignal]);
    if (timer) clearTimeout(timer);
    if (timedOut && !this.stopped) {
      // A timed-out subscriber is not cancelled but must never receive another event. The
      // concurrency slot remains occupied until its current invocation actually settles.
      for (const outcome of outcomes) {
        if (!outcome.settled()) this.isolatedListeners.add(outcome.listener);
      }
    }
    // stop() resolves this wait even when a listener is hung, so shutdown is bounded.
    await Promise.race([work, this.stopSignal]);
    this.releaseSlot();
  }

  private gap(scope: 'global' | 'domain', reason: string, direction?: ObserverDirection, fromFrame?: string): void {
    if (this.healthValue === 'healthy') this.healthValue = 'degraded';
    this.emit({
      kind: 'observer_gap',
      source: 'client',
      sessionEpoch: this.sessionEpoch,
      gap: {
        scope,
        reason,
        direction,
        fromFrame,
        toFrame: direction ? this.decoders[direction].frameSequence : undefined,
      },
    });
  }

  private emit(event: ObserverEvent): void {
    for (const listener of this.listeners) {
      try { void listener(event); } catch { /* observer consumers are isolated */ }
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.healthValue = 'stopped';
    this.pending.length = 0;
    this.queuedBytes = 0;
    this.listeners.clear();
    this.isolatedListeners.clear();
    // Resolve any in-flight dispatch/drain waits. Hung listeners may still be running, but
    // stop() must not wait for them.
    this.resolveStopSignal();
    for (const waiter of [...this.slotWaiters]) { this.slotWaiters.delete(waiter); waiter(); }
  }
}

export function createBoundedObserver(limits: ConstructorParameters<typeof BoundedObserver>[0] = {}): BoundedObserver {
  return new BoundedObserver(limits);
}
