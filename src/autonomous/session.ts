import type { BodyContext } from '../contracts/index.js';
import type { EventHub } from '../diagnostics/events.js';
import { nextId } from '../contracts/index.js';
import { bodyContextKey } from '../contracts/context.js';

export type SupervisorState = 'offline' | 'connecting' | 'observing' | 'ready' | 'disconnected' | 'reconnecting' | 'recovering' | 'suspended';
export type AuthTemplate = { id: string; promptPattern: RegExp; response: 'username' | 'secretRef' | 'approve'; allowed: boolean };
export type SecretRef = { ref: string; configured: boolean };
export type AuthDecision =
  | { status: 'waiting-observation'; reason: string; attempts: number }
  | { status: 'waiting-configuration'; reason: string; attempts: number }
  | { status: 'blocked'; reason: string; attempts: number }
  | { status: 'ready'; templateId: string; secretRef?: string; observationId: string; observedAt: number; attempts: number };
export type AuthCommand = { templateId: string; response: AuthTemplate['response']; secretRef?: string; observationId: string };
export type AuthPolicy = { maxAttempts?: number; maxPromptAgeMs?: number; requireObservedPrompt?: boolean; now?: () => number };

/**
 * Bounded authentication flow. A command is only produced for an explicit, allow-listed
 * observation, at most once per observation, and within a finite attempt budget. The prompt
 * text and secret value are never returned; only the configured secret reference is surfaced.
 */
export class AuthCoordinator {
  private attempts = 0;
  private blockedReason?: string;
  private last?: { decision: AuthDecision; template?: AuthTemplate; commandEmitted: boolean };
  private readonly maxAttempts: number;
  private readonly requireObservedPrompt: boolean;
  private readonly maxPromptAgeMs: number;
  private readonly now: () => number;
  constructor(private readonly templates: readonly AuthTemplate[] = [], policy: AuthPolicy = {}) {
    const maxAttempts = policy.maxAttempts ?? 3;
    this.maxAttempts = Number.isSafeInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : 3;
    this.requireObservedPrompt = policy.requireObservedPrompt ?? true;
    const maxAge = policy.maxPromptAgeMs ?? 15_000;
    this.maxPromptAgeMs = Number.isFinite(maxAge) && maxAge > 0 ? maxAge : 15_000;
    this.now = policy.now ?? (() => Date.now());
  }
  get attemptCount() { return this.attempts; }
  get blocked() { return this.blockedReason !== undefined; }
  match(prompt: string) {
    return this.templates.find(template => template.allowed && new RegExp(template.promptPattern).test(prompt));
  }
  observe(prompt: string, secretRef?: SecretRef): AuthDecision {
    this.last = undefined;
    if (!this.blockedReason && this.attempts >= this.maxAttempts) this.blockedReason = 'attempt-budget-exhausted';
    if (this.blockedReason) return { status: 'blocked', reason: this.blockedReason, attempts: this.attempts };
    if (this.requireObservedPrompt && (typeof prompt !== 'string' || prompt.trim().length === 0)) return { status: 'waiting-observation', reason: 'no-observed-prompt', attempts: this.attempts };
    const template = this.match(prompt);
    const observationId = nextId('authobs');
    if (!template) {
      this.attempts++;
      const decision: AuthDecision = { status: 'waiting-configuration', reason: 'no-allowlisted-template', attempts: this.attempts };
      return this.exhaustOr(decision);
    }
    if (template.response === 'secretRef' && (!secretRef?.configured || !secretRef.ref)) {
      this.attempts++;
      const decision: AuthDecision = { status: 'waiting-configuration', reason: 'secret-ref-not-configured', attempts: this.attempts };
      return this.exhaustOr(decision);
    }
    this.attempts++;
    const decision: AuthDecision = { status: 'ready', templateId: template.id, ...(template.response === 'secretRef' ? { secretRef: secretRef!.ref } : {}), observationId, observedAt: this.now(), attempts: this.attempts };
    this.last = { decision, template, commandEmitted: false };
    return decision;
  }
  /** Historical name kept for callers; authorization is the same bounded observation flow. */
  authorize(prompt: string, secretRef?: SecretRef): AuthDecision { return this.observe(prompt, secretRef); }
  /**
   * Returns at most one command for the latest ready observation. Without a fresh observed
   * prompt there is no command, and a consumed observation cannot be replayed.
   */
  nextCommand(): AuthCommand | undefined {
    if (!this.last || this.last.commandEmitted || this.last.decision.status !== 'ready') return undefined;
    const age = this.now() - this.last.decision.observedAt;
    if (!Number.isFinite(age) || age < 0 || age > this.maxPromptAgeMs) { this.last = undefined; return undefined; }
    this.last.commandEmitted = true;
    return {
      templateId: this.last.decision.templateId,
      response: this.last.template!.response,
      ...(this.last.decision.secretRef ? { secretRef: this.last.decision.secretRef } : {}),
      observationId: this.last.decision.observationId,
    };
  }
  close(reason = 'auth-closed') { this.blockedReason = reason; this.last = undefined; }
  private exhaustOr(decision: AuthDecision): AuthDecision {
    if (this.attempts >= this.maxAttempts) {
      this.blockedReason = 'attempt-budget-exhausted';
      return { status: 'blocked', reason: this.blockedReason, attempts: this.attempts };
    }
    return decision;
  }
}
export interface ClientLifecycleAdapter {
  connect(signal?: AbortSignal): Promise<void>;
  disconnect(signal?: AbortSignal): Promise<void>;
  observe(signal?: AbortSignal): Promise<{ context: BodyContext }>;
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void work.then(value => { signal.removeEventListener('abort', abort); resolve(value); },
      error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}

export class SessionSupervisor {
  state: SupervisorState = 'offline';
  private attempts = 0;
  private pending?: Promise<void>;
  private connection = new AbortController();
  private shutdown?: Promise<void>;
  private readyIdentity?: string;
  private adapterWork?: Promise<unknown>;

  constructor(
    private readonly events: EventHub,
    private readonly adapter?: ClientLifecycleAdapter,
    private readonly maxAttempts = 8,
    private readonly acceptObservation?: (context: BodyContext, signal: AbortSignal) => boolean | Promise<boolean>,
    private readonly deadlines = { openMs: 15_000, shutdownMs: 2_000 },
  ) {}

  /** A timed-out adapter may still own resources if it ignores AbortSignal. Hold its slot. */
  private async runAdapter<T>(signal: AbortSignal, work: () => T | Promise<T>): Promise<T> {
    if (this.adapterWork) await untilAborted(this.adapterWork.then(() => undefined, () => undefined), signal);
    signal.throwIfAborted();
    const current = Promise.resolve().then(() => { signal.throwIfAborted(); return work(); });
    this.adapterWork = current;
    const clear = () => { if (this.adapterWork === current) this.adapterWork = undefined; };
    void current.then(clear, clear);
    return untilAborted(current, signal);
  }

  start(): Promise<void> {
    if (this.shutdown) return Promise.reject(new Error('session-stopped'));
    if (this.pending) return this.pending;
    if (this.state === 'ready' || !this.adapter) return Promise.resolve();
    return this.open(this.adapter, false);
  }

  async recover(): Promise<boolean> {
    if (!this.adapter || this.shutdown || this.pending) return false;
    if (this.attempts >= this.maxAttempts) {
      this.state = 'suspended';
      return false;
    }
    this.attempts++;
    await this.open(this.adapter, true);
    return true;
  }

  private open(adapter: ClientLifecycleAdapter, reconnect: boolean): Promise<void> {
    this.state = reconnect ? 'reconnecting' : 'connecting';
    this.connection.abort();
    this.connection = new AbortController();
    const connection = this.connection;
    const { signal } = connection;
    let timeoutReason = 'session-connect-deadline';
    const deadline = setTimeout(() => connection.abort(new Error(timeoutReason)), this.deadlines.openMs);
    const operation = Promise.resolve().then(async () => {
      signal.throwIfAborted();
      this.events.publish('session.connecting', { reconnect });
      if (reconnect) await this.runAdapter(signal, () => adapter.disconnect(signal));
      await this.runAdapter(signal, () => adapter.connect(signal));
      signal.throwIfAborted();
      this.state = 'observing';
      timeoutReason = 'session-observation-deadline';
      const observation = await this.runAdapter(signal, () => adapter.observe(signal));
      signal.throwIfAborted();
      const identity = bodyContextKey(observation.context);
      if (identity === this.readyIdentity) throw new Error('session-observation-epoch-unchanged');
      if (this.acceptObservation && !await this.runAdapter(signal, () => this.acceptObservation!(observation.context, signal))) throw new Error('session-observation-unavailable');
      signal.throwIfAborted();
      this.readyIdentity = identity;
      this.state = 'ready';
      this.attempts = 0;
      this.events.publish('session.ready', { reconnect }, false, observation.context);
    }).catch(error => {
      const deadlineFailure = signal.aborted && signal.reason instanceof Error && signal.reason.message === timeoutReason;
      if (this.connection === connection && !this.shutdown && (!signal.aborted || deadlineFailure)) {
        this.state = 'disconnected';
        this.events.publish('session.failed', { reason: deadlineFailure ? timeoutReason : 'client-session-unavailable' }, true);
      }
      throw error;
    }).finally(() => { clearTimeout(deadline); this.pending = undefined; });
    this.pending = operation;
    return operation;
  }

  invalidate(): void {
    if (!this.adapter || this.shutdown) return;
    this.connection.abort();
    this.state = 'disconnected';
  }

  stop(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.connection.abort();
    this.state = 'offline';
    const pending = this.pending;
    if (!this.adapter && !pending) {
      this.events.publish('session.stopped', {});
      return this.shutdown = Promise.resolve();
    }
    this.shutdown = Promise.resolve().then(async () => {
      if (pending) await pending.catch(() => undefined);
      if (this.adapter) {
        const cleanup = new AbortController();
        const deadline = setTimeout(() => cleanup.abort(new Error('session-shutdown-deadline')), this.deadlines.shutdownMs);
        try { await this.runAdapter(cleanup.signal, () => this.adapter!.disconnect(cleanup.signal)); }
        finally { clearTimeout(deadline); }
      }
      this.events.publish('session.stopped', {});
    });
    return this.shutdown;
  }

  get managed(): boolean { return this.adapter !== undefined; }
  get retryCount() { return this.attempts; }
}
