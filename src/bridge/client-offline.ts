import type { ProfileConfig } from '../config/profile.js';
import { AdapterRegistry } from '../compat/registry.js';
import { registerTargetLifecycleCandidate } from '../compat/target-lifecycle.js';
import { SystemClock, type BodyContext } from '../contracts/index.js';
import { resolveStableScope } from '../contracts/context.js';
import type { ClientBridgeCapabilities } from './capabilities.js';
import { ProtocolBodyProjection } from './protocol/body-projection.js';
import type { RelayCandidateEvent } from './relay/entry.js';
import { spawnRelayProcess } from './relay/spawn.js';
import { RelayObserverMonitor } from './service/entry.js';
import { BridgeService } from './service/orchestrator.js';
import { ProcessSupervisor } from './supervisor.js';
import { createWindowsDryRunMonitor } from './windows/dry-run-monitor.js';
import { projectMinecraftReadiness, type MinecraftCandidateReadiness } from './minecraft/readiness.js';

function unavailable(): never { throw new Error('verified-client-body-unavailable'); }

/** A scoped diagnostic projection. Candidate output never becomes a Runtime BodyAdapter. */
class CandidateObservation {
  private connection?: { sessionEpoch: string; observerEpoch: string; retired: boolean; generation: number };
  private projection?: ProtocolBodyProjection;
  private readonly bundle = registerTargetLifecycleCandidate(new AdapterRegistry());

  constructor(private readonly context: BodyContext, private readonly clock: SystemClock) {}

  accept(input: unknown): void {
    const event = input as RelayCandidateEvent | undefined;
    if (!event || typeof event !== 'object' || !event.sessionEpoch || !event.observerEpoch) return;
    if (event.kind === 'session-open') {
      if (this.connection?.observerEpoch === event.observerEpoch
        && (!this.connection.retired || this.connection.sessionEpoch === event.sessionEpoch)) return;
      this.projection?.invalidate();
      this.projection = undefined;
      this.connection = { sessionEpoch: event.sessionEpoch, observerEpoch: event.observerEpoch, retired: false, generation: 0 };
      return;
    }
    const connection = this.connection;
    if (!connection || event.sessionEpoch !== connection.sessionEpoch || event.observerEpoch !== connection.observerEpoch) return;
    if (event.kind === 'session-close') { this.reset(); return; }
    if (connection.retired || !('source' in event) || event.source !== 'synthetic' || !Number.isSafeInteger(event.phaseGeneration)) return;
    if (event.kind === 'play-baseline' && event.phaseGeneration === connection.generation + 1) {
      this.projection?.invalidate();
      this.projection = new ProtocolBodyProjection({
        context: { ...this.context, connectionEpoch: event.sessionEpoch, bodyEpoch: `${event.sessionEpoch}:${event.phaseGeneration}` },
        sessionId: event.sessionEpoch, registryEpoch: String(event.phaseGeneration),
        startAfter: event.startAfter, dimensionLayouts: event.dimensionLayouts, bundle: this.bundle, clock: this.clock,
        synthetic: true, syntheticContinuousMotion: true,
      });
      connection.generation = event.phaseGeneration;
      return;
    }
    if (event.phaseGeneration !== connection.generation) return;
    if (event.kind === 'play-retired') {
      this.projection?.invalidate();
      this.projection = undefined;
    } else if (event.kind === 'play-packet' && this.projection) {
      if (this.projection.acceptCandidate(event).status === 'invalid') this.invalidate();
    }
  }

  invalidate(): void {
    if (this.connection) this.connection.retired = true;
    this.projection?.invalidate();
    this.projection = undefined;
  }

  reset(): void {
    this.invalidate();
    this.connection = undefined;
  }

  status() {
    const connection = this.connection;
    let freshness: 'current' | 'stale' | 'unknown' = 'unknown';
    try { freshness = this.projection?.peek().freshness ?? 'unknown'; } catch { /* no anchor */ }
    const state: MinecraftCandidateReadiness['state'] = connection?.retired ? 'gap' : freshness === 'current'
      ? 'candidate-anchor' : this.projection ? 'awaiting-anchor' : 'awaiting-play';
    // Publish evidence metadata only. Candidate bytes do not establish stable
    // identity or a trustworthy pose, and cannot fill the top-level body fields.
    return {
      source: 'synthetic' as const, state, controlEligible: false,
      scope: resolveStableScope(this.context),
      ...(connection ? { generation: { sessionEpoch: connection.sessionEpoch, observerEpoch: connection.observerEpoch, phaseGeneration: connection.generation } } : {}),
      ...(freshness !== 'unknown' ? { anchorEvidence: { source: 'synthetic' as const, freshness } } : {}),
    };
  }
}

/** The original client is the only eligible body. Without verified artifacts this composition
 * starts as diagnostics, including on platforms without an input helper. */
export function createClientOfflineBridge(config?: ProfileConfig) {
  const clock = new SystemClock();
  const context: BodyContext = Object.freeze({
    serverProfileId: 'client-offline', dimension: 'unknown', connectionEpoch: 'unbound', bodyEpoch: 'unbound',
  });
  const upstream = config?.allowMinecraftUpstream === true;
  const targetHost = config?.targetHost;
  const targetPort = config?.targetPort;
  const listenHost = config?.listenHost ?? '127.0.0.1';
  const candidateEnabled = config?.observeCandidate === true;
  if (config?.allowOsInput) throw new Error('client-input-calibration-unavailable');
  if (config?.allowScreenCapture) throw new Error('client-screen-capture-unavailable');
  const helper = config?.windowsHelper && createWindowsDryRunMonitor(config.windowsHelper);
  if (upstream && (!targetHost || !targetPort)) throw new Error('client-offline-target-required');
  if (listenHost !== '127.0.0.1' && listenHost !== '::1') throw new Error('client-offline-relay-requires-loopback');
  if (candidateEnabled && !upstream) throw new Error('candidate-observer-requires-upstream-gate');
  const candidate = candidateEnabled ? new CandidateObservation(context, clock) : undefined;
  const relay = upstream && targetHost && targetPort ? new ProcessSupervisor({
    maxRestarts: 0,
    spawn: () => spawnRelayProcess({
      listenHost, listenPort: config?.listenPort ?? 25566,
      targetHost, targetPort, allowMinecraftUpstream: true, maxConnections: 1, maxUpstreamConnections: 1,
      rewriteHandshake: config?.rewriteHandshake, handshakeLimitBytes: config?.handshakeLimitBytes,
      handshakeTimeoutMs: config?.handshakeTimeoutMs,
      observer: { enabled: true, candidatePlay: candidateEnabled },
    }),
  }) : undefined;
  const candidateStatus = () => candidate?.status() ?? { state: 'disabled' as const };
  const readinessFor = (status: ReturnType<typeof candidateStatus>) => projectMinecraftReadiness({
    state: status.state,
    sessionPresent: 'generation' in status && status.generation !== undefined,
    freshness: 'anchorEvidence' in status ? status.anchorEvidence?.freshness ?? 'unknown' : 'unknown',
  });
  let service!: BridgeService;
  const monitor = relay && new RelayObserverMonitor(
    event => service.publishObserver(event),
    (command, payload) => relay.request(command, payload),
    () => relay.state === 'running',
    event => candidate?.accept(event),
  );
  const unsubscribe = monitor && relay?.onMessage(message => monitor.handle(message));
  const reasons = [
    ...(!upstream ? ['minecraft-upstream-disabled'] : []),
    'verified-26.3-body-unavailable', 'client-input-calibration-unavailable',
  ];
  service = new BridgeService({
    relay,
    helper,
    observer: {
      start: () => monitor?.start(),
      async stop() { await monitor?.stop(); },
      onFailure: listener => monitor?.onFailure(listener) ?? (() => undefined),
      state: () => {
        const status = candidateStatus();
        return { listenPort: relay?.state === 'running' ? monitor?.localPort() : undefined,
          transport: monitor?.state(), candidate: status, minecraft: readinessFor(status) };
      },
    },
    controlReadiness: () => ({ ready: false, reasons }),
    onEvent(event) {
      if (event.type === 'relay-exit' || event.type === 'relay-restart') candidate?.reset();
      if (event.type === 'control-revoked' && event.reason !== 'operator-disarm' && event.reason !== 'operator-pause') candidate?.invalidate();
    },
  });
  const body: ClientBridgeCapabilities & { shutdown(): Promise<void> } = {
    context, size: 0, get position() { return unavailable(); }, get inventory() { return unavailable(); },
    snapshot: unavailable, cell: () => 'unknown', walk: unavailable, place: unavailable, setUi: unavailable,
    async shutdown() { unsubscribe?.(); candidate?.reset(); },
  };
  return { body, clock, bridgeService: { service }, observationReady: () => false, inputsEnabled: false,
    inspectReadiness: () => readinessFor(candidateStatus()) };
}
