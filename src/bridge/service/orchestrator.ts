import { ControlAuthority, type ControlDecision, type ControlReadiness } from '../../execution/control-authority.js';
import { redact } from '../../diagnostics/redaction.js';
import type { OwnerLossResult } from '../supervisor.js';
import { BoundedIpcOutbox, type IpcMessageLike } from './ipc-outbox.js';

/**
 * Process orchestrator for the body bridge. It owns local service lifecycle only:
 * relay supervisor, observer worker and (optionally) the Windows helper. Child exit
 * revokes control immediately, then a bounded exponential backoff may restart the
 * relay. Restarting never re-arms held input or replays unconfirmed actions.
 */
export type BridgeServiceState = 'idle' | 'starting' | 'running' | 'degraded' | 'restarting' | 'stopping' | 'stopped' | 'failed';

export type RelayMonitor = {
  start(): Promise<void>;
  stop(reason?: string): Promise<void>;
  /** Escalation after the graceful deadline; must be synchronous or bounded. */
  forceStop?(): void | Promise<void>;
  readonly state: string;
  readonly pid?: number;
  onExit(listener: (reason: string) => void): () => void;
  waitForHello?(timeoutMs?: number): Promise<string>;
  checkOwner?(): OwnerLossResult;
  readonly heartbeatIntervalMs?: number;
};

export type ObserverMonitor = {
  start(): void | Promise<void>;
  stop(): Promise<void>;
  forceStop?(): void | Promise<void>;
  state(): unknown;
  onFailure?(listener: (reason: string) => void): () => void;
};

export type HelperMonitor = {
  start?(): Promise<void>;
  shutdown(): Promise<void>;
  forceStop?(): void | Promise<void>;
  releaseOwnedInputs?(): Promise<unknown>;
  /** Reports helper death/crash. Control is revoked before any restart and never re-armed here. */
  onExit?(listener: (reason: string) => void): () => void;
  state?(): unknown;
};

export type BridgeServiceEvent = IpcMessageLike & (
  | { type: 'state'; state: BridgeServiceState }
  | { type: 'relay-exit'; reason: string; unexpected: boolean }
  | { type: 'relay-restart'; attempt: number; delayMs: number }
  | { type: 'observer-failure'; reason: string }
  | { type: 'observer-event'; event: unknown }
  | { type: 'helper-exit'; reason: string }
  | { type: 'control-revoked'; reason: string }
  | { type: 'ipc-overflow'; dropped: number; controlLost: boolean; globalUnknown: boolean }
  | { type: 'fatal'; reason: string }
);

export type BridgeServiceOptions = {
  /** Trusted composition evaluates fresh observation, binding and capability evidence. Absent means unavailable. */
  controlReadiness?: () => ControlReadiness;
  relay?: RelayMonitor;
  observer?: ObserverMonitor;
  helper?: HelperMonitor;
  /** Native Node send() owns the message even when it returns false. A try-send port may explicitly decline it. */
  ipc?: { send(message: unknown): boolean } | { trySend(message: unknown): boolean };
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (level: 'info' | 'warn' | 'error', event: string, fields?: Record<string, unknown>) => void;
  onFatal?: (reason: string) => void;
  onEvent?: (event: BridgeServiceEvent) => void;
  maxRestarts?: number;
  restartWindowMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  shutdownGraceMs?: number;
  maxIpcMessages?: number;
  maxIpcBytes?: number;
  helloTimeoutMs?: number;
};

export type BridgeServiceStatus = {
  state: BridgeServiceState;
  relay: { state: string; pid?: number };
  observer: unknown;
  helper: unknown;
  admissionOpen: boolean;
  controlRevoked: boolean;
  control: ControlDecision;
  restarts: { attempts: number; max: number; lastDelayMs?: number };
  ipc: { messages: number; bytes: number; dropped: number; controlLost: boolean; globalUnknown: boolean; backpressured: boolean; lossRevision: number };
  shutdown: { forced: boolean; graceMs: number; releaseUncertain: boolean; errors: string[] };
};

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export class BridgeService {
  private stateValue: BridgeServiceState = 'idle';
  private readonly authority: ControlAuthority;
  private stopPromise?: Promise<void>;
  private startPromise?: Promise<void>;
  private ownerWatch?: ReturnType<typeof setInterval>;
  private releasePromise?: Promise<void>;
  private readonly restarts: number[] = [];
  private lastDelayMs?: number;
  private restarting?: Promise<boolean>;
  private forcedShutdown = false;
  private releaseUncertain = false;
  private readonly shutdownErrors: string[] = [];
  private globalUnknown = false;
  private ipcBlocked = false;
  private ipcLossRevision = 0;
  private ipcGapPending = false;
  private readonly outbox: BoundedIpcOutbox;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly unsubscribeRelay: (() => void) | undefined;
  private readonly unsubscribeObserver: (() => void) | undefined;
  private readonly unsubscribeHelper: (() => void) | undefined;
  /** Runtime-side listeners for control/lifecycle integration (separate from options.onEvent). */
  private readonly eventListeners = new Set<(event: BridgeServiceEvent) => void>();

  constructor(private readonly options: BridgeServiceOptions = {}) {
    this.authority = new ControlAuthority(() => {
      const reasons: string[] = [];
      if (this.stateValue !== 'running') reasons.push(`bridge-${this.stateValue}`);
      if (this.globalUnknown) reasons.push('observer-control-unknown');
      if (this.options.helper && this.releasePromise) reasons.push('helper-release-pending');
      if (this.releaseUncertain) reasons.push('helper-release-unverified');
      const evidence = options.controlReadiness?.() ?? { ready: false, reasons: ['control-evidence-unavailable'] };
      if (!evidence.ready || evidence.reasons.length) reasons.push(...(evidence.reasons.length ? evidence.reasons : ['control-evidence-not-ready']));
      return { ready: reasons.length === 0, reasons };
    });
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.outbox = new BoundedIpcOutbox({ maxMessages: options.maxIpcMessages, maxBytes: options.maxIpcBytes });
    this.unsubscribeRelay = options.relay?.onExit(reason => { void this.onRelayExit(reason); });
    this.unsubscribeObserver = options.observer?.onFailure?.(reason => this.onObserverFailure(reason));
    this.unsubscribeHelper = options.helper?.onExit?.(reason => { void this.onHelperExit(reason); });
  }

  get state(): BridgeServiceState { return this.stateValue; }
  get controlRevoked(): boolean { return !this.authority.decision().allowed; }

  /** Subscribe a runtime consumer (admission/lifecycle). Returns an unsubscribe function. */
  on(listener: (event: BridgeServiceEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  start(): Promise<void> {
    if (this.isStopping()) return Promise.reject(new Error('bridge-service-stopped'));
    if (this.startPromise) return this.startPromise;
    if (this.stateValue === 'running') return Promise.resolve();
    this.startPromise = this.startOwned().finally(() => { this.startPromise = undefined; });
    return this.startPromise;
  }

  private async startOwned(): Promise<void> {
    this.stateValue = 'starting';
    this.emitState();
    try {
      await Promise.resolve(this.options.observer?.start());
      if (this.isStopping()) throw new Error('bridge-service-stopped');
      await this.options.helper?.start?.();
      if (this.isStopping()) throw new Error('bridge-service-stopped');
      if (this.options.relay) {
        await this.options.relay.start();
        if (this.options.relay.waitForHello) await this.options.relay.waitForHello(this.options.helloTimeoutMs ?? 5_000);
      }
      if (this.isStopping()) throw new Error('bridge-service-stopped');
      this.stateValue = 'running';
      this.startOwnerWatch();
      this.log('info', 'service-started', { relay: this.options.relay?.state });
      this.emitState();
    } catch (error) {
      if (!this.isStopping()) {
        this.stateValue = 'failed';
        this.log('error', 'service-start-failed', { error: errorText(error) });
        this.emitState();
      }
      throw error;
    }
  }

  /** A silent live child must lose admission even if the process never exits by itself. */
  private startOwnerWatch(): void {
    const relay = this.options.relay;
    if (!relay?.checkOwner || this.ownerWatch) return;
    this.ownerWatch = setInterval(() => {
      if (this.stateValue !== 'running' && this.stateValue !== 'degraded') return;
      const loss = relay.checkOwner!();
      if (!loss.ownerLost) return;
      const reason = loss.reason ?? 'owner-heartbeat-expired';
      this.stateValue = 'degraded';
      void this.revokeControl(reason);
      this.emitState();
      void (loss.stopped ?? Promise.resolve()).then(() => {
        if (!this.isStopping()) void this.scheduleRestart();
      }, () => { if (!this.isStopping()) this.onObserverFailure('relay-retirement-failed'); });
    }, relay.heartbeatIntervalMs ?? 250);
    this.ownerWatch.unref?.();
  }

  /** Re-evaluate trusted evidence; a reason string is not an authorization credential. */
  armControl(reason = 'operator-arm'): ControlDecision {
    const decision = this.authority.arm();
    this.log(decision.allowed ? 'info' : 'warn', decision.allowed ? 'control-armed' : 'control-arm-rejected', { reason, reasons: decision.reasons });
    this.emitState();
    return this.authority.decision();
  }

  /** Close admission and notify in-process consumers before any potentially hanging release. */
  revokeControl(reason: string): Promise<void> {
    this.authority.revoke(reason);
    if (!this.releasePromise) {
      this.releasePromise = Promise.resolve().then(() => this.options.helper?.releaseOwnedInputs?.()).then(result => {
        if (this.options.helper && !(result && typeof result === 'object' && 'released' in result
          && result.released === true && (!('ok' in result) || result.ok !== false))) this.releaseUncertain = true;
      }, () => { this.releaseUncertain = true; }).finally(() => { this.releasePromise = undefined; });
    }
    this.emit({ type: 'control-revoked', reason }, true);
    this.log('warn', 'control-revoked', { reason });
    return this.releasePromise;
  }

  onObserverFailure(reason: string): void {
    void this.revokeControl(`observer-failure:${reason}`);
    this.emit({ type: 'observer-failure', reason });
    this.log('warn', 'observer-worker-failure', { reason });
    if (this.stateValue === 'running') this.stateValue = 'degraded';
    this.emitState();
  }

  /**
   * Helper death revokes control before anything else. A later helper restart must be
   * followed by an explicit armControl after fresh observation; held input and unconfirmed
   * actions from the dead helper are never restored here.
   */
  async onHelperExit(reason: string): Promise<void> {
    if (this.stateValue === 'stopping' || this.stateValue === 'stopped') return;
    this.emit({ type: 'helper-exit', reason });
    this.log('error', 'helper-exit', { reason });
    await this.revokeControl(`helper-exit:${reason}`);
    if (this.stateValue === 'running') this.stateValue = 'degraded';
    this.emitState();
  }

  publishObserver(event: unknown): void {
    if (event && typeof event === 'object' && 'kind' in event && event.kind === 'observer_gap') {
      void this.revokeControl('observer-gap');
      this.emit({ type: 'observer-event', event }, true);
      return;
    }
    this.emit({ type: 'observer-event', event });
  }

  /** Only trusted composition can attest a fresh full view after a transport loss. */
  confirmIpcResync(lossRevision: number): boolean {
    if (!this.globalUnknown || this.ipcBlocked || this.ipcGapPending || this.isStopping()
      || lossRevision !== this.ipcLossRevision) return false;
    try {
      const evidence = this.options.controlReadiness?.();
      if (evidence?.ready !== true || !Array.isArray(evidence.reasons) || evidence.reasons.length) return false;
    } catch { return false; }
    this.globalUnknown = false;
    this.emitState();
    return !this.globalUnknown;
  }

  onIpcDeliveryFailure(): void { this.noteIpcLoss(1); }

  private noteIpcLoss(dropped: number): void {
    const firstLoss = !this.globalUnknown;
    this.globalUnknown = true;
    this.ipcGapPending = true;
    this.ipcLossRevision++;
    if (!firstLoss) return;
    void this.revokeControl('ipc-visibility-lost');
    this.notify({ type: 'ipc-overflow', dropped, controlLost: this.outbox.queued().controlLost, globalUnknown: true });
  }

  stop(reason = 'quit'): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    let resolve!: () => void; let reject!: (reason: unknown) => void;
    this.stopPromise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    void this.stopOwned(reason).then(resolve, reject);
    return this.stopPromise;
  }

  private async stopOwned(reason: string): Promise<void> {
    if (this.stateValue === 'stopped') return;
    this.stateValue = 'stopping';
    if (this.ownerWatch) clearInterval(this.ownerWatch);
    this.ownerWatch = undefined;
    this.emitState();
    const release = this.revokeControl(`stop:${reason}`);
    const graceMs = this.options.shutdownGraceMs ?? 3_000;
    const work = (async () => {
      await release;
      if (this.options.relay) await this.options.relay.stop(reason).catch(error => { this.shutdownErrors.push('relay-stop-failed'); this.log('warn', 'relay-stop-failed', { error: errorText(error) }); });
      if (this.options.observer) await this.options.observer.stop().catch(error => { this.shutdownErrors.push('observer-stop-failed'); this.log('warn', 'observer-stop-failed', { error: errorText(error) }); });
      if (this.options.helper) await this.options.helper.shutdown().catch(error => { this.shutdownErrors.push('helper-stop-failed'); this.log('warn', 'helper-stop-failed', { error: errorText(error) }); });
    })();
    const completed = await withDeadline(work, graceMs);
    if (!completed) {
      this.forcedShutdown = true;
      this.log('error', 'shutdown-deadline-exceeded', { reason, graceMs });
      // A deadline must not leave orphaned children: escalate to each monitor's hard stop.
      const forced = [
        this.options.relay?.forceStop?.(),
        this.options.observer?.forceStop?.(),
        this.options.helper?.forceStop?.(),
      ].map(item => Promise.resolve(item).catch(() => undefined));
      await withDeadline(Promise.all(forced), Math.max(50, Math.min(graceMs, 500)));
    }
    this.stateValue = 'stopped';

    this.emit({ type: 'state', state: 'stopped' });
    this.flush();
    this.unsubscribeRelay?.();
    this.unsubscribeObserver?.();
    this.unsubscribeHelper?.();
  }

  status(): BridgeServiceStatus {
    const control = this.authority.decision();
    return {
      state: this.stateValue,
      relay: { state: this.options.relay?.state ?? 'absent', ...(this.options.relay?.pid === undefined ? {} : { pid: this.options.relay.pid }) },
      observer: this.options.observer?.state() ?? null,
      helper: this.options.helper?.state?.() ?? null,
      admissionOpen: control.allowed,
      controlRevoked: !control.allowed,
      control,
      restarts: { attempts: this.restarts.length, max: this.options.maxRestarts ?? 3, ...(this.lastDelayMs === undefined ? {} : { lastDelayMs: this.lastDelayMs }) },
      ipc: { ...this.outbox.queued(), globalUnknown: this.globalUnknown, backpressured: this.ipcBlocked, lossRevision: this.ipcLossRevision },
      shutdown: { forced: this.forcedShutdown, graceMs: this.options.shutdownGraceMs ?? 3_000, releaseUncertain: this.releaseUncertain, errors: [...this.shutdownErrors] },
    };
  }

  /** Queue a message for the parent. Control loss is surfaced as global uncertainty. */
  emit(event: BridgeServiceEvent | IpcMessageLike, control?: boolean): void {
    if (this.options.ipc) {
      const before = this.outbox.queued().dropped;
      this.outbox.push(event, control);
      const after = this.outbox.queued();
      const dropped = after.dropped - before;
      if (dropped > 0) {
        this.noteIpcLoss(dropped);
        this.log('warn', 'ipc-queue-overflow', { dropped, controlLost: after.controlLost });
      }
      this.flush();
    }
    this.notify(event as BridgeServiceEvent);
  }

  private notify(event: BridgeServiceEvent): void {
    try { this.options.onEvent?.(event); } catch { /* listeners isolated */ }
    for (const listener of this.eventListeners) {
      try { listener(event); } catch { /* listeners isolated */ }
    }
  }

  /** Attempt to drain queued IPC without blocking. */
  flush(): void {
    const ipc = this.options.ipc;
    if (!ipc) return;
    const send = (message: IpcMessageLike) => {
      try {
        if ('trySend' in ipc) return ipc.trySend(message);
        ipc.send(message);
        return true;
      } catch { return false; }
    };
    const result = this.outbox.flush(send);
    this.ipcBlocked = result.queued > 0;
    if (!this.ipcBlocked && this.ipcGapPending) {
      this.ipcGapPending = !send({ type: 'ipc-overflow', dropped: this.outbox.queued().dropped,
        lossRevision: this.ipcLossRevision, controlLost: this.outbox.queued().controlLost, globalUnknown: true });
      this.ipcBlocked = this.ipcGapPending;
    }
  }

  private async onRelayExit(reason: string): Promise<void> {
    if (this.stateValue === 'stopping' || this.stateValue === 'stopped' || this.stateValue === 'failed') return;
    const unexpected = reason === 'unexpected-exit';
    this.emit({ type: 'relay-exit', reason, unexpected });
    this.log(unexpected ? 'error' : 'info', 'relay-exit', { reason });
    await this.revokeControl('relay-exit');
    if (!unexpected) return;
    this.stateValue = 'degraded';
    this.emitState();
    void this.scheduleRestart();
  }

  private scheduleRestart(): Promise<boolean> {
    if (this.restarting) return this.restarting;
    this.restarting = this.doRestart().finally(() => { this.restarting = undefined; });
    return this.restarting;
  }

  private async doRestart(): Promise<boolean> {
    const now = this.now();
    const windowMs = this.options.restartWindowMs ?? 60_000;
    const maxRestarts = this.options.maxRestarts ?? 3;
    this.restarts.splice(0, Math.max(0, this.restarts.length - maxRestarts));
    const recent = this.restarts.filter(at => now - at < windowMs);
    this.restarts.length = 0;
    this.restarts.push(...recent);
    if (this.restarts.length >= maxRestarts) {
      this.stateValue = 'failed';
      this.emit({ type: 'fatal', reason: 'restart-budget-exhausted' });
      this.log('error', 'restart-budget-exhausted', { attempts: this.restarts.length, windowMs });
      this.emitState();
      this.options.onFatal?.('restart-budget-exhausted');
      return false;
    }
    const attempt = this.restarts.length + 1;
    const base = this.options.backoffBaseMs ?? 250;
    const max = this.options.backoffMaxMs ?? 5_000;
    const delayMs = Math.min(max, base * 2 ** (attempt - 1));
    this.restarts.push(this.now());
    this.lastDelayMs = delayMs;
    this.stateValue = 'restarting';
    this.emit({ type: 'relay-restart', attempt, delayMs });
    this.emitState();
    await this.sleep(delayMs);
    if (this.isStopping()) return false;
    try {
      await this.options.relay?.start();
      if (this.options.relay?.waitForHello) await this.options.relay.waitForHello(this.options.helloTimeoutMs ?? 5_000);
      if (this.isStopping()) return false;
      this.stateValue = 'running';
      this.log('info', 'relay-restarted', { attempt, delayMs });
      this.emitState();
      return true;
    } catch (error) {
      this.log('error', 'relay-restart-failed', { attempt, error: errorText(error) });
      // A failed explicit start is itself an unexpected child failure; try again within budget.
      return this.isStopping() ? false : this.doRestart();
    }
  }

  private isStopping(): boolean { return this.stateValue === 'stopping' || this.stateValue === 'stopped'; }

  private emitState(): void {
    this.emit({ type: 'state', state: this.stateValue });
  }

  private log(level: 'info' | 'warn' | 'error', event: string, fields?: Record<string, unknown>): void {
    if (!this.options.log) return;
    try {
      this.options.log(level, event, fields === undefined ? undefined : redact(fields) as Record<string, unknown>);
    } catch { /* logging must not break control */ }
  }
}

async function withDeadline(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); });
  const result = await Promise.race([work.then(() => true).catch(() => true), deadline]);
  if (timer) clearTimeout(timer);
  return result;
}

function errorText(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error)) as string;
}
