import { randomUUID } from 'node:crypto';
import type { IpcMessage, IpcRequest } from './ipc/protocol.js';

/**
 * Local process supervisor. It owns child process lifecycle separately from the Runtime so a
 * Runtime crash cannot hand relay ownership to a new controller. All spawning is injected so
 * offline tests never launch a real child process.
 */
export type ChildProcessLike = {
  send(message: unknown, callback?: (error: Error | null) => void): boolean;
  on(event: 'message' | 'exit' | 'error', listener: (value?: unknown) => void): unknown;
  off?(event: 'message' | 'exit' | 'error', listener: (value?: unknown) => void): unknown;
  kill(signal?: string): boolean;
  readonly pid?: number;
};

export type SupervisorState = 'idle' | 'starting' | 'running' | 'paused' | 'stopping' | 'stopped' | 'failed';
export type SupervisorOptions = {
  spawn: () => ChildProcessLike;
  now?: () => number;
  maxRestarts?: number;
  restartWindowMs?: number;
  heartbeatMs?: number;
  ownerLossMs?: number;
  ipcTimeoutMs?: number;
  /** How long a child gets to exit after an IPC shutdown request before it is killed. */
  childExitGraceMs?: number;
};

export type OwnerLossResult = { ownerLost: boolean; revoked: boolean; reason?: string; stopped?: Promise<void> };
type PendingRequest = { timer: ReturnType<typeof setTimeout>; resolve: (value: unknown) => void; reject: (error: Error) => void; epoch?: string };

export class ProcessSupervisor {
  readonly ownerEpoch = `owner_${randomUUID()}`;
  private child?: ChildProcessLike;
  private ownerLossStop?: Promise<void>;
  private childEpoch?: string;
  private childBootEpoch?: string;
  private stateValue: SupervisorState = 'idle';
  private restarts: number[] = [];
  private lastHeartbeat: number;
  private readonly now: () => number;
  private readonly maxRestarts: number;
  private readonly restartWindowMs: number;
  private readonly ownerLossMs: number;
  private readonly heartbeatMs: number;
  private readonly ipcTimeoutMs: number;
  private readonly childExitGraceMs: number;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly helloWaiters = new Set<(epoch: string) => void>();
  private readonly exitListeners = new Set<(reason: string) => void>();
  private readonly messageListeners = new Set<(message: unknown) => void>();
  private readonly exitProofRequired = new WeakSet<ChildProcessLike>();
  private readonly expectedExits = new WeakSet<ChildProcessLike>();
  private readonly notifiedExits = new WeakSet<ChildProcessLike>();
  private lastExitReasonValue?: string;

  constructor(private readonly options: SupervisorOptions) {
    this.now = options.now ?? (() => performance.now());
    this.maxRestarts = options.maxRestarts ?? 3;
    this.restartWindowMs = options.restartWindowMs ?? 60_000;
    this.ownerLossMs = options.ownerLossMs ?? 1_000;
    this.heartbeatMs = options.heartbeatMs ?? 250;
    this.ipcTimeoutMs = options.ipcTimeoutMs ?? 5_000;
    this.childExitGraceMs = Math.max(0, options.childExitGraceMs ?? 200);
    this.lastHeartbeat = this.now();
  }

  get state(): SupervisorState { return this.stateValue; }
  get pid(): number | undefined { return this.child?.pid; }
  get heartbeatIntervalMs(): number { return this.heartbeatMs; }
  get lastExitReason(): string | undefined { return this.lastExitReasonValue; }

  /** Observe child exit/error. Expected exits from stop()/restart() are labelled separately. */
  onExit(listener: (reason: string) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  /** Observe every raw child message (observer events/state from the relay child). */
  onMessage(listener: (message: unknown) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.ownerLossStop) await this.ownerLossStop;
    if (this.stateValue === 'running' || this.stateValue === 'starting') return;
    if (this.stateValue === 'stopped' || this.stateValue === 'stopping') throw new Error('supervisor-stopped');
    if (this.child) throw new Error('supervisor-previous-child-not-retired');
    this.stateValue = 'starting';
    this.childEpoch = undefined;
    this.childBootEpoch = undefined;
    const child = this.options.spawn();
    this.child = child;
    child.on('message', message => {
      if (this.child !== child) return;
      for (const listener of this.messageListeners) {
        try { listener(message); } catch { /* listeners are isolated */ }
      }
      if (isHello(message)) {
        // Adopt the first hello as the child's session identity; an in-flight identity
        // change means ownership was taken over and must not be adopted silently.
        if (!this.childEpoch) { this.childEpoch = message.sessionEpoch; this.childBootEpoch = message.bootEpoch; }
        else if (message.sessionEpoch !== this.childEpoch || (message.bootEpoch && this.childBootEpoch && message.bootEpoch !== this.childBootEpoch)) { this.stateValue = 'failed'; child.kill(); return; }
        else if (message.bootEpoch && this.childBootEpoch === undefined) this.childBootEpoch = message.bootEpoch;
        for (const waiter of this.helloWaiters) waiter(this.childEpoch!);
        this.helloWaiters.clear();
      }
      if (isResponse(message)) {
        const waiter = this.pending.get(message.requestId);
        // A response without an epoch, or for another session/boot, must not settle a request.
        if (waiter && message.sessionEpoch && message.sessionEpoch === this.childEpoch) {
          this.pending.delete(message.requestId); clearTimeout(waiter.timer);
          message.ok ? waiter.resolve(message.result) : waiter.reject(new Error(message.error?.code ?? 'ipc-request-failed'));
        }
      }
      if (message && typeof message === 'object' && 'sessionEpoch' in message && this.childEpoch
        && message.sessionEpoch === this.childEpoch) this.lastHeartbeat = this.now();
    });
    child.on('exit', () => {
      if (this.child === child) { this.child = undefined; if (this.stateValue !== 'stopping' && this.stateValue !== 'stopped') this.stateValue = 'failed'; }
      this.notifyExit(child);
    });
    child.on('error', () => {
      if (this.child === child && this.stateValue !== 'stopping' && this.stateValue !== 'stopped') this.stateValue = 'failed';
      this.notifyExit(child);
    });
    const hello: IpcMessage = { type: 'hello', protocolVersion: 1, process: 'runtime', sessionEpoch: this.ownerEpoch, bootEpoch: randomUUID(), capabilities: ['control', 'observe'] };
    // Node can return false after enqueueing a message. A send error, child exit or
    // hello deadline is evidence of failure; the queue hint is not.
    try {
      child.send(hello, error => {
        if (!error || this.child !== child || this.stateValue !== 'starting') return;
        this.stateValue = 'failed';
        child.kill();
      });
    } catch {
      this.stateValue = 'failed';
      child.kill();
      throw new Error('supervisor-hello-send-failed');
    }
    void this.promoteWhenReady();
  }

  private async promoteWhenReady() {
    try { await this.waitForHello(); if (this.stateValue === 'starting' && this.child) this.stateValue = 'running'; }
    catch { if (this.stateValue === 'starting') this.stateValue = 'failed'; }
  }

  /** Wait for the child's hello so a request is not sent before the session epoch is known. */
  waitForHello(timeoutMs = this.ipcTimeoutMs): Promise<string> {
    if (this.childEpoch) return Promise.resolve(this.childEpoch);
    if (!this.child) return Promise.reject(new Error('supervisor-no-child'));
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => { this.helloWaiters.delete(waiter); reject(new Error('ipc-hello-timeout')); }, timeoutMs);
      const waiter = (epoch: string) => { clearTimeout(timer); resolve(epoch); };
      this.helloWaiters.add(waiter);
    });
  }

  /** Send a control request to the child and await its correlated response. */
  async request<T = unknown>(command: IpcRequest['command'], payload: unknown = {}): Promise<T> {
    const child = this.child;
    if (!child) return Promise.reject(new Error('supervisor-no-child'));
    // Owner loss revokes control: a paused/failed supervisor must not keep driving the child.
    if (this.stateValue !== 'running') return Promise.reject(new Error(`supervisor-not-running:${this.stateValue}`));
    // A request before the child hello would carry the owner epoch and be rejected as stale.
    const epoch = await this.waitForHello().catch(() => { throw new Error('supervisor-hello-unavailable'); });
    if (this.child !== child) return Promise.reject(new Error('supervisor-child-replaced'));
    if (this.pending.size >= 256) throw new Error('ipc-request-capacity');
    const requestId = `sup_${randomUUID()}`;
    const message = { type: 'request', protocolVersion: 1, requestId, sessionEpoch: epoch, command, payload, timeoutMs: this.ipcTimeoutMs } satisfies IpcMessage;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error('ipc-timeout')); }, this.ipcTimeoutMs);
      this.pending.set(requestId, { timer, resolve: value => resolve(value as T), reject });
      const onSendFailure = () => {
        if (!this.pending.delete(requestId)) return;
        clearTimeout(timer);
        reject(new Error('ipc-send-failed'));
      };
      try {
        child.send(message, error => { if (error) onSendFailure(); });
      } catch {
        onSendFailure();
      }
    });
  }

  /** Returns whether the owner link is still alive. Live only while the child keeps sending traffic; a local caller cannot self-renew it. */
  heartbeat(): boolean {
    if (this.stateValue !== 'running') return false;
    return this.now() - this.lastHeartbeat <= this.ownerLossMs;
  }

  /** Explicit owner-loss check driven by the caller's clock. */
  checkOwner(now = this.now()): OwnerLossResult {
    if (this.stateValue !== 'running') return { ownerLost: false, revoked: false };
    if (now - this.lastHeartbeat <= this.ownerLossMs) return { ownerLost: false, revoked: false };
    this.stateValue = 'paused';
    this.ownerLossStop = this.stopChild('owner-loss', true).finally(() => { this.ownerLossStop = undefined; });
    void this.ownerLossStop.catch(() => undefined);
    return { ownerLost: true, revoked: true, reason: 'owner-heartbeat-expired', stopped: this.ownerLossStop };
  }

  /** Restart with a 3-per-60s budget; exceeding it pauses instead of looping. */
  async restart(): Promise<boolean> {
    if (this.stateValue === 'stopped' || this.stateValue === 'stopping') return false;
    const now = this.now();
    this.restarts = this.restarts.filter(at => now - at < this.restartWindowMs);
    if (this.restarts.length >= this.maxRestarts) { this.stateValue = 'paused'; return false; }
    this.restarts.push(now);
    await this.stopChild('restart');
    this.stateValue = 'idle';
    await this.start();
    return true;
  }

  async stop(reason = 'quit'): Promise<void> {
    if (this.stateValue === 'stopped') return;
    this.stateValue = 'stopping';
    await (this.ownerLossStop ?? this.stopChild(reason));
    this.stateValue = 'stopped';
  }

  /** Hard stop used only after the graceful deadline: never leave an orphaned child behind. */
  forceStop(): void {
    const child = this.child;
    this.child = undefined;
    this.childEpoch = undefined;
    this.childBootEpoch = undefined;
    for (const [id, waiter] of this.pending) { clearTimeout(waiter.timer); waiter.reject(new Error('ipc-disconnected')); this.pending.delete(id); }
    if (child) {
      this.expectedExits.add(child);
      try { child.kill(); } catch { /* best effort */ }
    }
    this.stateValue = 'stopped';
  }

  private notifyExit(child: ChildProcessLike): void {
    if (this.notifiedExits.has(child)) return;
    this.notifiedExits.add(child);
    const reason = this.expectedExits.has(child) ? 'expected-exit' : 'unexpected-exit';
    this.lastExitReasonValue = reason;
    for (const listener of this.exitListeners) {
      try { listener(reason); } catch { /* listeners are isolated */ }
    }
  }

  private async stopChild(reason: string, requireExit = false): Promise<void> {
    const child = this.child;
    if (child) {
      this.expectedExits.add(child);
      if (requireExit) this.exitProofRequired.add(child);
      requireExit = this.exitProofRequired.has(child);
    }
    const epoch = this.childEpoch;
    this.childEpoch = undefined;
    this.childBootEpoch = undefined;
    for (const [id, waiter] of this.pending) { clearTimeout(waiter.timer); waiter.reject(new Error('ipc-disconnected')); this.pending.delete(id); }
    if (!child) return;
    // Without a session epoch the IPC shutdown request would be rejected as stale, so there is
    // nothing graceful to wait for. Otherwise give the child a bounded window to flush and exit
    // before falling back to kill (the relay entry also treats SIGTERM as a graceful stop).
    if (!epoch) {
      if (requireExit) await this.killAndVerifyExit(child);
      else { try { child.kill(); } catch { /* best effort */ } }
      if (this.child === child) this.child = undefined;
      return;
    }
    const exited = new Promise<boolean>(resolve => {
      let settled = false;
      const finish = (value: boolean) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
      const timer = setTimeout(() => finish(false), this.childExitGraceMs);
      child.on('exit', () => finish(true));
      child.on('error', () => finish(true));
    });
    try { child.send({ type: 'request', protocolVersion: 1, requestId: `stop-${reason}`, sessionEpoch: epoch, command: 'shutdown', payload: {}, timeoutMs: 1_000 } satisfies IpcMessage, () => undefined); } catch { /* fall through to kill */ }
    if (!await exited || this.child === child) {
      if (requireExit && this.child === child) {
        await this.killAndVerifyExit(child);
      } else if (this.child === child) {
        try { child.kill(); } catch { /* best effort */ }
      }
    }
    if (this.child === child) this.child = undefined;
  }

  private killAndVerifyExit(child: ChildProcessLike): Promise<void> {
    const forced = new Promise<void>((resolve, reject) => {
      const onExit = () => { clearTimeout(timeout); resolve(); };
      const timeout = setTimeout(() => {
        child.off?.('exit', onExit);
        reject(new Error('supervisor-child-exit-unconfirmed'));
      }, Math.max(50, this.childExitGraceMs));
      child.on('exit', onExit);
    });
    try { child.kill('SIGKILL'); } catch { /* Only an observed exit settles retirement. */ }
    return forced;
  }

}

function isHello(value: unknown): value is { type: 'hello'; sessionEpoch: string; bootEpoch?: string } {
  return Boolean(value) && typeof value === 'object' && (value as { type?: unknown }).type === 'hello' && typeof (value as { sessionEpoch?: unknown }).sessionEpoch === 'string';
}

function isResponse(value: unknown): value is { type: 'response'; requestId: string; sessionEpoch?: string; ok: boolean; result?: unknown; error?: { code?: string } } {
  return Boolean(value) && typeof value === 'object' && (value as { type?: unknown }).type === 'response' && typeof (value as { requestId?: unknown }).requestId === 'string' && typeof (value as { ok?: unknown }).ok === 'boolean';
}
