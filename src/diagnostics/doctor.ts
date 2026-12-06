import type { RuntimeAssembly } from '../execution/factory.js';
import type { BridgeServiceStatus } from '../bridge/service/orchestrator.js';
import { redact } from './redaction.js';
import { bodyStateView, type BodyStateView } from '../motor/contracts.js';
import { SQLiteStore } from '../persistence/store.js';
import { KnowledgeService } from '../autonomous/knowledge.js';

/**
 * Doctor: a read-only report of the capabilities the assembled Runtime and its
 * Store actually have right now.
 *
 * The report never starts recovery, dispatches input, opens a network socket or
 * calls a model. When a capability is missing it is labelled `disabled` or
 * `unavailable` with a reason instead of being optimistically reported as on.
 */

export type CapabilityState = 'available' | 'disabled' | 'unavailable' | 'unknown';

export type DoctorCapability = {
  state: CapabilityState;
  reason?: string;
};

export type DoctorProviderReport = DoctorCapability & {
  provider: 'scripted' | 'openai' | 'anthropic' | 'unknown';
  configured: boolean | null;
  model?: string;
  transport: 'fixture' | 'network' | 'unavailable' | 'unknown';
  networkEnabled: boolean | null;
  canonicalPath: boolean | null;
};

export type DoctorBodyReport = DoctorCapability & {
  mode: '3d' | 'legacy-2d' | 'unknown';
  threeDimensional: boolean;
  legacy2d: boolean;
  source: string;
  dimension: string;
  inputs: DoctorCapability;
  jump: 'none' | 'short' | 'unknown';
  capabilities: Record<string, unknown>;
  observation?: { revision: string; freshness: string; gap: boolean };
};

export type DoctorOwnershipReport = DoctorCapability & {
  path?: string;
  pid?: number;
  hostname?: string;
  runtimeId?: string;
  epoch?: string;
};

export type DoctorRecoveryReport = DoctorCapability & {
  sessionState: string;
  attempts: number | null;
  budget: number | null;
  countScope: 'database';
  pendingEffects: number | null;
  effectCounts: Record<string, number> | null;
  lastFault?: { kind: string; seq: string; reason: string };
};

export type DoctorKnowledgeReport = DoctorCapability & {
  activeReleaseId?: string;
  activeVersion?: string;
  countScope: 'database';
  releaseCount: number | null;
  coverage?: { unknown: boolean; sources?: unknown; namespaces?: unknown; conflicts?: number };
};

export type DoctorBridgeServiceReport = DoctorCapability & {
  attached: boolean;
  status?: DoctorBridgeStatus;
  bridge?: unknown;
};

export type DoctorStoreReport = DoctorCapability & {
  path: string;
  durable: boolean;
  health: 'ok' | 'error';
  countScope: 'database';
  executions: number | null;
  effects: number | null;
  goals: number | null;
};

export type DoctorReport = {
  version: 1;
  source: 'runtime' | 'database';
  generatedAt: number;
  status: 'ok' | 'degraded' | 'unavailable';
  runtimeProfile?: RuntimeAssembly['runtimeProfile'];
  serverProfileId?: string;
  profile: {
    id: string;
    simulated: boolean;
    source: string;
    dimension: string;
    worldGenerationId?: string;
    connectionEpoch: string;
    bodyEpoch: string;
  };
  provider: DoctorProviderReport;
  network: DoctorCapability;
  paidModelApi: DoctorCapability;
  body: DoctorBodyReport;
  ownership: DoctorOwnershipReport;
  recovery: DoctorRecoveryReport;
  knowledge: DoctorKnowledgeReport;
  bridgeService: DoctorBridgeServiceReport;
  store: DoctorStoreReport;
  external: { osInput: DoctorCapability; screenCapture: DoctorCapability; liveMinecraft: DoctorCapability };
  warnings: string[];
};

export type DoctorOptions = { generatedAt?: number };

const nowOf = (options: DoctorOptions): number => options.generatedAt ?? Date.now();

const providerReasonOf = (runtime: RuntimeAssembly): string | undefined => {
  // UnavailableProvider exposes the concrete fail-closed reason at runtime; prefer it over guessing.
  const reason = (runtime.provider as unknown as { reason?: unknown }).reason;
  return typeof reason === 'string' ? reason : undefined;
};

function providerReport(runtime: RuntimeAssembly, metadata: RuntimeAssembly['providerMetadata'], concrete: string | undefined): DoctorProviderReport {
  const networkEnabled = metadata.networkEnabled === true && metadata.transport === 'network';
  let state: CapabilityState = 'unavailable';
  let reason: string | undefined;
  if (metadata.transport === 'fixture') state = 'available';
  else if (metadata.configured && metadata.transport === 'network') state = 'available';
  else if (metadata.provider === 'scripted') reason = 'scripted-provider-no-model';
  else if (concrete === 'model-provider-not-configured') reason = 'model-provider-not-configured';
  else if (concrete === 'model-network-disabled' || !networkEnabled) reason = 'network-gate-disabled';
  else reason = 'provider-transport-unavailable';
  return {
    state,
    ...(reason ? { reason } : {}),
    provider: metadata.provider,
    configured: metadata.configured,
    ...(metadata.model ? { model: metadata.model } : {}),
    transport: metadata.transport,
    networkEnabled,
    canonicalPath: runtime.canonicalProviderPath,
  };
}

function networkReport(metadata: RuntimeAssembly['providerMetadata'], concrete: string | undefined): DoctorCapability {
  if (metadata.transport === 'fixture') return { state: 'disabled', reason: 'injected-fixture-transport' };
  if (metadata.transport === 'network' && metadata.networkEnabled === true) return { state: 'available' };
  if (metadata.provider !== 'scripted' && concrete === 'model-provider-not-configured') {
    return { state: 'disabled', reason: 'provider-not-configured' };
  }
  return { state: 'disabled', reason: 'network-gate-disabled' };
}

function bodyReport(runtime: RuntimeAssembly): DoctorBodyReport {
  const adapter = runtime.bodyAdapter;
  if (adapter) {
    let observation: BodyStateView | undefined;
    let observationError: string | undefined;
    try {
      if (!runtime.observationAvailable()) observationError = 'session-observation-unavailable';
      else {
        observation = bodyStateView(adapter, runtime.bridge.context);
        if (adapter.peek && !observation) observationError = 'observation-context-unavailable';
      }
    } catch { observationError = 'observation-read-failed'; }
    const capabilities = adapter.capabilities as unknown as Record<string, unknown>;
    const threeDimensional = capabilities.threeDimensional === true && observation?.threeDimensional !== false;
    // A failed synchronous observation is not a healthy body view, even if the adapter's
    // declared capabilities are 3D.
    const state: CapabilityState = observationError ? 'unavailable' : threeDimensional ? 'available' : 'unavailable';
    return {
      state,
      ...(observationError ? { reason: observationError } : threeDimensional ? {} : { reason: 'adapter-not-three-dimensional' }),
      mode: threeDimensional ? '3d' : 'unknown',
      threeDimensional,
      legacy2d: false,
      source: adapter.source,
      dimension: adapter.context.dimension,
      inputs: runtime.inputsEnabled
        ? { state: 'available' }
        : { state: 'disabled', reason: 'input-gate-disabled' },
      jump: capabilities.jump === 'short' ? 'short' : capabilities.jump === 'none' ? 'none' : 'unknown',
      capabilities: redact(capabilities) as Record<string, unknown>,
      ...(observation ? { observation: { revision: observation.revision, freshness: observation.freshness, gap: observation.gap } } : {}),
    };
  }
  if (runtime.runtimeProfile === 'client-offline') return {
    state: 'unavailable', reason: 'verified-client-body-unavailable', mode: 'unknown', threeDimensional: false,
    legacy2d: false, source: 'unknown', dimension: runtime.bridge.context.dimension,
    inputs: { state: 'disabled', reason: 'input-gate-disabled' }, jump: 'unknown', capabilities: {},
  };
  // Without an adapter, the simulated body is the explicit legacy planar bridge. Planar
  // x/y is never promoted to a 3D pose.
  const bridge = runtime.bridge as unknown as {
    lookAt?: unknown; walk?: unknown; dig?: unknown;
    capabilities?: { source?: string; limitations?: string[] };
  };
  const capabilities = {
    threeDimensional: false,
    turn: typeof bridge.lookAt === 'function',
    walk: typeof bridge.walk === 'function',
    dig: typeof bridge.dig === 'function',
    jump: 'none',
    stepUp: false,
    controlledDrop: false,
  };
  const available = readOrUnknown(() => runtime.observationAvailable());
  return {
    state: available ? 'available' : 'unavailable',
    reason: available === null ? 'observation-read-failed' : available ? 'legacy-2d-body' : 'session-observation-unavailable',
    mode: 'legacy-2d',
    threeDimensional: false,
    legacy2d: true,
    source: String(bridge.capabilities?.source ?? 'legacy-2d'),
    dimension: runtime.bridge.context.dimension,
    inputs: runtime.inputsEnabled ? { state: 'available' } : { state: 'disabled', reason: 'input-gate-disabled' },
    jump: 'none',
    capabilities,
  };
}

function ownershipReport(runtime: RuntimeAssembly): DoctorOwnershipReport {
  const lock = runtime.ownership;
  if (!lock) return { state: 'unavailable', reason: 'in-memory-store-no-lock' };
  if (!lock.held) return { state: 'disabled', reason: 'lock-not-held', path: lock.lockPath };
  const owner = lock.owner;
  return {
    state: 'available',
    path: lock.lockPath,
    ...(owner ? { pid: owner.pid, hostname: owner.hostname, runtimeId: owner.runtimeId, epoch: owner.epoch } : {}),
  };
}

function readOrUnknown<T>(read: () => T): T | null {
  try { return read(); } catch { return null; }
}

function storeReport(store: SQLiteStore): DoctorStoreReport {
  const path = store.db.name;
  // Keep each aggregate independent; an unreadable table is not an empty one.
  const check = readOrUnknown(() => store.db.pragma('quick_check(1)', { simple: true }));
  const executions = readOrUnknown(() => store.countExecutions());
  const effects = readOrUnknown(() => store.countEffects());
  const goals = readOrUnknown(() => store.countGoals());
  const reason = check !== 'ok' ? 'store-integrity-check-failed'
    : executions === null || effects === null || goals === null ? 'store-count-read-failed' : undefined;
  return {
    state: reason ? 'unavailable' : 'available', ...(reason ? { reason } : {}),
    path, durable: path !== ':memory:', health: reason ? 'error' : 'ok',
    countScope: 'database', executions, effects, goals,
  };
}

function effectSummary(store: SQLiteStore): Pick<DoctorRecoveryReport, 'countScope' | 'effectCounts' | 'pendingEffects'> {
  const effectCounts = readOrUnknown(() => store.effectStatusCounts());
  const pendingEffects = effectCounts === null ? null : Object.entries(effectCounts)
    .filter(([status]) => status !== 'confirmed' && status !== 'partial' && status !== 'not-dispatched')
    .reduce((total, [, count]) => total + count, 0);
  return { countScope: 'database', effectCounts, pendingEffects };
}

function recoveryReport(runtime: RuntimeAssembly): DoctorRecoveryReport {
  const session = runtime.session;
  const effects = effectSummary(runtime.store);
  let reason = effects.effectCounts === null ? 'effect-status-read-failed' : undefined;
  let lastFault: DoctorRecoveryReport['lastFault'];
  try {
    // This report only needs the classification, never the persisted payload or context.
    const latest = Number(runtime.store.getLatestCriticalSequence());
    const event = runtime.store.db.prepare(`SELECT CAST(event_seq AS INTEGER) AS seq, kind FROM critical_events
      WHERE CAST(event_seq AS INTEGER)>? AND kind IN ('runtime.recovery_failed', 'runtime.stopping', 'session.failed')
      ORDER BY CAST(event_seq AS INTEGER) DESC LIMIT 1`).safeIntegers().get(Math.max(0, latest - 1000)) as
      { seq: bigint; kind: 'runtime.recovery_failed' | 'runtime.stopping' | 'session.failed' } | undefined;
    if (event) {
      const reasons = { 'runtime.recovery_failed': 'runtime-recovery-failed', 'runtime.stopping': 'runtime-stopping', 'session.failed': 'session-failed' } as const;
      lastFault = { kind: event.kind, seq: String(event.seq), reason: reasons[event.kind] };
    }
  } catch {
    reason ??= 'recovery-event-read-failed';
  }
  const suspended = session.state === 'suspended';
  const state: CapabilityState = suspended || effects.effectCounts === null ? 'unavailable'
    : session.state === 'recoverable-failure' ? 'disabled'
      : session.state === 'running' ? 'available'
        : session.state === 'idle' ? 'disabled' : 'unknown';
  const stateReason = suspended ? 'recovery-budget-exhausted'
    : session.state === 'recoverable-failure' ? 'recovery-retry-available'
      : session.state === 'idle' ? 'session-not-started'
        : session.state === 'starting' ? 'session-starting' : undefined;
  return {
    state,
    ...(reason ? { reason } : stateReason ? { reason: stateReason } : {}),
    sessionState: session.state,
    attempts: session.recoveryAttempts,
    budget: session.recoveryBudget,
    ...effects,
    ...(lastFault ? { lastFault } : {}),
  };
}

function knowledgeReport(store: SQLiteStore, knowledge: KnowledgeService): DoctorKnowledgeReport {
  const count = readOrUnknown(() => (store.db.prepare('SELECT COUNT(*) AS count FROM knowledge_releases').get() as { count: number }).count);
  const base = { countScope: 'database' as const, releaseCount: count };
  const active = readOrUnknown(() => store.getActiveKnowledgeRelease());
  if (active === null) return { ...base, state: 'unavailable', reason: 'knowledge-active-read-failed' };
  if (active === undefined) return { ...base, state: 'unavailable', reason: count === null ? 'knowledge-count-read-failed' : 'no-active-release' };
  const identity = { activeReleaseId: active.releaseId, activeVersion: active.version };
  const coverage = readOrUnknown(() => knowledge.coverage(active.releaseId));
  if (!coverage || coverage.unknown) return { ...base, ...identity, state: 'unavailable', reason: 'knowledge-coverage-unknown', coverage: { unknown: true } };
  return {
    ...base, ...identity,
    state: count === null ? 'unavailable' : 'available', ...(count === null ? { reason: 'knowledge-count-read-failed' } : {}),
    coverage: { unknown: false, sources: coverage.sources, namespaces: coverage.namespaces, conflicts: coverage.conflicts },
  };
}

const CONTROL_REASON_CODES = new Set([
  'not-armed', 'preconditions-not-ready', 'preconditions-lost', 'control-generation-changed',
  'invalid-control-evidence', 'control-evidence-unavailable', 'control-evidence-not-ready', 'observer-control-unknown',
  'helper-release-pending', 'helper-release-unverified',
]);
const SHUTDOWN_ERROR_CODES = new Set(['relay-stop-failed', 'observer-stop-failed', 'helper-stop-failed']);
const RELAY_STATE_CODES = new Set(['absent', 'idle', 'starting', 'running', 'paused', 'stopping', 'stopped', 'failed']);
const BRIDGE_LIFECYCLE_CODES = new Set<string>(['idle', 'starting', 'running', 'degraded', 'restarting', 'stopping', 'stopped', 'failed']);
const BRIDGE_LIMITATION_CODES = new Set(['protocol-observer-unavailable', 'native-input-disabled', 'screen-capture-disabled',
  'authentication-disabled', 'offline-profile-required-for-real-client-actions']);
const optionalBool = (value: unknown): boolean | undefined => typeof value === 'boolean' ? value : undefined;
const countValue = (value: unknown): number | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const safeCodes = (values: unknown, codes: ReadonlySet<string>, fallback: string): string[] | undefined => Array.isArray(values)
  ? [...new Set(values.map(value => typeof value === 'string' && codes.has(value) ? value : fallback))] : undefined;

function bridgeCapabilityView(value: unknown) {
  if (value === null || typeof value !== 'object') return undefined;
  const { profile, source, protocolObservation, protocolForwarding, nativeInput, windowHealth, screenCapture,
    authentication, stableNavigation, limitations } = value as Record<string, unknown>;
  return {
    profile: profile === 'client-offline' || profile === 'simulated' ? profile : undefined,
    source: source === 'fixture' || source === 'simulated' || source === 'client' ? source : undefined,
    protocolObservation: optionalBool(protocolObservation), protocolForwarding: optionalBool(protocolForwarding),
    nativeInput: optionalBool(nativeInput), windowHealth: optionalBool(windowHealth), screenCapture: optionalBool(screenCapture),
    authentication: optionalBool(authentication), stableNavigation: optionalBool(stableNavigation),
    limitations: safeCodes(limitations, BRIDGE_LIMITATION_CODES, 'bridge-limitation-withheld'),
  };
}

function bridgeStatusView(status: BridgeServiceStatus) {
  const { state, relay, observer, helper, control, admissionOpen, controlRevoked, restarts, ipc, shutdown } = status;
  return {
    state: BRIDGE_LIFECYCLE_CODES.has(state) ? state : 'unknown' as const,
    relay: { state: RELAY_STATE_CODES.has(relay.state) ? relay.state : 'unknown', pid: countValue(relay.pid) },
    observerAttached: observer != null, helperAttached: helper != null,
    admissionOpen: optionalBool(admissionOpen), controlRevoked: optionalBool(controlRevoked),
    control: { allowed: optionalBool(control.allowed), generation: countValue(control.generation), reasons: safeCodes(control.reasons, CONTROL_REASON_CODES, 'control-detail-withheld') },
    restarts: { attempts: countValue(restarts.attempts), max: countValue(restarts.max), lastDelayMs: countValue(restarts.lastDelayMs) },
    ipc: { messages: countValue(ipc.messages), bytes: countValue(ipc.bytes), dropped: countValue(ipc.dropped),
      controlLost: optionalBool(ipc.controlLost), globalUnknown: optionalBool(ipc.globalUnknown), backpressured: optionalBool(ipc.backpressured), lossRevision: countValue(ipc.lossRevision) },
    shutdown: { forced: optionalBool(shutdown.forced), graceMs: countValue(shutdown.graceMs), releaseUncertain: optionalBool(shutdown.releaseUncertain),
      errors: safeCodes(shutdown.errors, SHUTDOWN_ERROR_CODES, 'shutdown-detail-withheld') },
  };
}

type DoctorBridgeStatus = ReturnType<typeof bridgeStatusView>;

function bridgeServiceReport(runtime: RuntimeAssembly): DoctorBridgeServiceReport {
  const bridge = bridgeCapabilityView((runtime.bridge as { capabilities?: unknown }).capabilities);
  if (!runtime.bridgeService) {
    return { state: 'unavailable', reason: 'bridge-service-not-attached', attached: false, ...(bridge === undefined ? {} : { bridge }) };
  }
  try {
    const status = bridgeStatusView(runtime.bridgeService.status());
    const lifecycle = status.state;
    const state: CapabilityState = lifecycle === 'running' ? 'available'
      : lifecycle === 'failed' ? 'unavailable'
        : lifecycle === 'degraded' || lifecycle === 'stopped' || lifecycle === 'idle' ? 'disabled' : 'unknown';
    return {
      state,
      ...(state === 'available' ? {} : { reason: `bridge-service-${lifecycle}` }),
      attached: true,
      // Observer/helper views and reasons can carry errors from child processes.
      // Only project known diagnostic codes and operational fields.
      status,
      ...(bridge === undefined ? {} : { bridge }),
    };
  } catch {
    return { state: 'unavailable', reason: 'bridge-status-read-failed', attached: true, ...(bridge === undefined ? {} : { bridge }) };
  }
}

function externalReport(runtime: RuntimeAssembly): DoctorReport['external'] {
  const capabilities = (runtime.bridge as { capabilities?: { nativeInput?: boolean; screenCapture?: boolean; protocolObservation?: boolean } }).capabilities;
  return {
    osInput: capabilities?.nativeInput === true
      ? { state: 'available' }
      : { state: 'disabled', reason: 'os-input-gate-disabled' },
    screenCapture: capabilities?.screenCapture === true
      ? { state: 'available' }
      : { state: 'disabled', reason: 'screen-capture-gate-disabled' },
    // There is no live Minecraft connection in this offline assembly. Never claim one.
    liveMinecraft: { state: 'disabled', reason: 'live-minecraft-not-connected' },
  };
}

/** Build a truthful doctor report from an assembled Runtime. Read-only. */
export function collectDoctorReport(runtime: RuntimeAssembly, options: DoctorOptions = {}): DoctorReport {
  const metadata = readOrUnknown(() => runtime.providerMetadata);
  const concrete = readOrUnknown(() => providerReasonOf(runtime)) ?? undefined;
  const modelUnavailable = { state: 'unknown', reason: 'model-metadata-read-failed' } as const;
  const provider: DoctorProviderReport = metadata ? providerReport(runtime, metadata, concrete)
    : { ...modelUnavailable, provider: 'unknown', configured: null, transport: 'unknown', networkEnabled: null, canonicalPath: null };
  const network = metadata ? networkReport(metadata, concrete) : modelUnavailable;
  const body = bodyReport(runtime);
  const ownership = ownershipReport(runtime);
  const recovery = recoveryReport(runtime);
  const knowledge = knowledgeReport(runtime.store, runtime.knowledge);
  const bridgeService = bridgeServiceReport(runtime);
  const store = storeReport(runtime.store);
  const external = externalReport(runtime);
  const context = runtime.bridge.context;

  const warnings: string[] = [];
  const check = (name: string, capability: { state: CapabilityState; reason?: string }) => {
    if (capability.state !== 'available') warnings.push(`${name}:${capability.reason ?? capability.state}`);
  };
  check('provider', provider); check('network', network); check('body', body);
  // A legacy body is usable but cannot serve 3D actions; keep that boundary visible.
  if (body.state === 'available' && !body.threeDimensional) warnings.push(`body:${body.reason ?? 'legacy-2d-body'}`);
  check('body-inputs', body.inputs); check('ownership', ownership); check('recovery', recovery);
  check('knowledge', knowledge); check('bridge-service', bridgeService); check('store', store);
  check('os-input', external.osInput); check('screen-capture', external.screenCapture);

  const blockers = store.state !== 'available' || recovery.state === 'unavailable';
  const degraded = provider.state !== 'available' || network.state !== 'available' || !body.threeDimensional
    || ownership.state !== 'available' || knowledge.state !== 'available' || bridgeService.state !== 'available';
  const status: DoctorReport['status'] = blockers ? 'unavailable' : degraded ? 'degraded' : 'ok';

  return {
    version: 1,
    source: 'runtime',
    generatedAt: nowOf(options),
    status,
    runtimeProfile: runtime.runtimeProfile,
    serverProfileId: context.serverProfileId,
    profile: {
      id: context.serverProfileId,
      simulated: context.serverProfileId === 'simulated',
      source: runtime.runtimeProfile === 'client-offline' ? body.source
        : String((runtime.bridge as { capabilities?: { source?: string } }).capabilities?.source ?? 'simulated'),
      dimension: context.dimension,
      ...(context.worldGenerationId ? { worldGenerationId: context.worldGenerationId } : {}),
      connectionEpoch: context.connectionEpoch,
      bodyEpoch: context.bodyEpoch,
    },
    provider,
    network,
    paidModelApi: network.state === 'unknown' ? network : network.state === 'available' ? { state: 'available' } : { state: 'disabled', reason: 'offline-batch-paid-api-disabled' },
    body,
    ownership,
    recovery,
    knowledge,
    bridgeService,
    store,
    external,
    warnings,
  };
}

export type UnavailableDoctorInput = {
  profile: string;
  reason: string;
  dbPath?: string;
  generatedAt?: number;
};

/**
 * An explicit report for a runtime that could not be assembled at all (for
 * example client-offline without a real body, or a storage path owned by
 * another process). Every capability is unavailable; nothing is guessed.
 */
export function unavailableDoctorReport(input: UnavailableDoctorInput): DoctorReport {
  const capability: DoctorCapability = { state: 'unavailable', reason: input.reason };
  const body: DoctorBodyReport = { ...capability, mode: 'unknown', threeDimensional: false, legacy2d: false, source: 'unavailable', dimension: 'unknown', inputs: capability, jump: 'unknown', capabilities: {} };
  return {
    version: 1,
    source: 'runtime',
    generatedAt: input.generatedAt ?? Date.now(),
    status: 'unavailable',
    profile: { id: input.profile, simulated: false, source: 'unavailable', dimension: 'unknown', connectionEpoch: 'unknown', bodyEpoch: 'unknown' },
    provider: { ...capability, provider: 'unknown', configured: null, transport: 'unknown', networkEnabled: null, canonicalPath: null },
    network: { state: 'disabled', reason: 'network-gate-disabled' },
    paidModelApi: { state: 'disabled', reason: 'offline-batch-paid-api-disabled' },
    body,
    ownership: { ...capability, ...(input.dbPath ? { path: `${input.dbPath}.owner.lock` } : {}) },
    recovery: { ...capability, sessionState: 'unavailable', attempts: null, budget: null, countScope: 'database', pendingEffects: null, effectCounts: null },
    knowledge: { ...capability, countScope: 'database', releaseCount: null },
    bridgeService: { ...capability, attached: false },
    store: { ...capability, path: input.dbPath ?? '<unavailable>', durable: false, health: 'error', countScope: 'database', executions: null, effects: null, goals: null },
    external: {
      osInput: { state: 'disabled', reason: 'os-input-gate-disabled' },
      screenCapture: { state: 'disabled', reason: 'screen-capture-gate-disabled' },
      liveMinecraft: { state: 'disabled', reason: 'live-minecraft-not-connected' },
    },
    warnings: [`runtime:${input.reason}`],
  };
}

/** Inspect a database without assembling a Runtime or acquiring its owner lock. */
export function collectDatabaseDoctorReport(path: string, options: DoctorOptions = {}): DoctorReport {
  const unknown = { state: 'unknown', reason: 'database-only-no-live-runtime' } as const;
  const report = unavailableDoctorReport({ profile: 'unknown', reason: unknown.reason, dbPath: path, generatedAt: nowOf(options) });
  report.source = 'database';
  report.provider = { ...report.provider, ...unknown };
  report.ownership = unknown;
  report.body = { ...report.body, ...unknown, inputs: unknown };
  report.bridgeService = { ...report.bridgeService, ...unknown };
  report.network = report.paidModelApi = unknown;
  report.external = { osInput: unknown, screenCapture: unknown, liveMinecraft: unknown };
  report.recovery = { ...report.recovery, ...unknown, sessionState: 'unknown' };
  let store: SQLiteStore;
  try { store = new SQLiteStore(path, { readonly: true }); }
  catch (error) {
    const code = error instanceof Error ? error.message : '';
    const reason = code === 'store-not-found' || code === 'readonly-store-requires-file' ? code : 'store-open-failed';
    return { ...report, store: { ...report.store, reason }, knowledge: { ...report.knowledge, reason }, warnings: [`store:${reason}`] };
  }
  try {
    return store.db.transaction((): DoctorReport => {
      const storage = storeReport(store);
      const recovery = { ...report.recovery, ...effectSummary(store) };
      const knowledge = knowledgeReport(store, new KnowledgeService({ store }));
      const warnings: string[] = [unknown.reason];
      if (storage.reason) warnings.push(`store:${storage.reason}`);
      if (recovery.effectCounts === null) warnings.push('recovery:effect-status-read-failed');
      if (knowledge.reason) warnings.push(`knowledge:${knowledge.reason}`);
      return { ...report, status: storage.health === 'ok' && recovery.effectCounts !== null && knowledge.releaseCount !== null ? 'degraded' : 'unavailable',
        store: storage, recovery, knowledge, warnings };
    })();
  } catch {
    return { ...report, store: { ...report.store, reason: 'store-read-failed' }, warnings: ['store:store-read-failed'] };
  } finally { store.close(); }
}

/** Convenience alias for the capability report. */
export const doctor = collectDoctorReport;
