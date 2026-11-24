import { AdapterRegistry, contentDigest, sealManifest } from './registry.js';
import { TARGET_BUNDLE_MANIFEST } from './target.js';
import { decodeTargetPlay, PacketReader, TARGET_PLAY_LAYOUTS } from './target-play.js';
import type { PacketDecodeResult, ProtocolFrame } from './ports.js';

/** Upstream candidate layout snapshot for the offline lifecycle and PLAY subset. */
export const LIFECYCLE_SCHEMA_SOURCE = Object.freeze({
  commit: '924e26d6b3bb8f97a5d1e73d6190b09879c2e1e2',
  path: 'data/pc/26.3/protocol.json',
  sha256: '13a10695aa1ed3604ed674ce8fdc8a759f48118714eab98644e685a3d1960727',
});
const id = 'java-26.3-lifecycle-candidate';
const protocolRef = {
  ...TARGET_BUNDLE_MANIFEST.components.protocol,
  id: `${id}/protocol`,
  version: '0.4.0-candidate',
  digest: contentDigest({ source: LIFECYCLE_SCHEMA_SOURCE, layouts: ['login.compress', 'login.acknowledged', 'configuration.finish', 'configuration.dimension_registry', ...TARGET_PLAY_LAYOUTS] }),
};

export const TARGET_LIFECYCLE_BUNDLE = sealManifest({
  ...TARGET_BUNDLE_MANIFEST,
  id,
  components: { ...TARGET_BUNDLE_MANIFEST.components, protocol: protocolRef },
  capabilities: TARGET_BUNDLE_MANIFEST.capabilities.map(capability => capability.id === 'protocol.decode'
    ? { ...capability, implementation: 'available', coverage: 'partial', evidence: 'synthetic-contract', limitations: ['upstream-candidate-schema', 'limited-lifecycle-and-play', 'no-client-capture-verification'] }
    : capability),
});

/** Decode one already-framed packet. Phase, compression changes and input remain caller-owned. */
function decodeLifecycle(frame: Readonly<ProtocolFrame>): PacketDecodeResult {
  const reader = new PacketReader(frame.payload, 0);
  let packetId: number;
  try { packetId = reader.varInt(); } catch { return { status: 'invalid', reason: 'invalid-packet-id', affectedDomains: ['lifecycle'] }; }
  const phase = frame.phase.toUpperCase();
  if (phase === 'PLAY') return decodeTargetPlay(frame, packetId, reader);
  if (packetId !== 3 || (phase !== 'LOGIN' && phase !== 'CONFIGURATION')) {
    return { status: 'unsupported', dependency: '26.3-packet-layout-unverified', affectedDomains: ['all'] };
  }
  let payload: Record<string, unknown> = {};
  let kind: string;
  if (phase === 'LOGIN' && frame.direction === 'server-to-client') {
    try { payload = { threshold: reader.varInt() }; }
    catch { return { status: 'invalid', reason: 'invalid-compression-threshold', affectedDomains: ['lifecycle'] }; }
    kind = 'lifecycle.set-compression';
  } else if (phase === 'LOGIN') {
    kind = 'lifecycle.login-acknowledged';
  } else {
    kind = 'lifecycle.finish-configuration';
  }
  return {
    status: 'decoded',
    consumedBytes: reader.offset,
    events: [{ domain: 'lifecycle', kind, payload, source: 'synthetic' }],
  };
}

/** Explicit offline opt-in. The default Runtime registry still requires verified production adapters. */
export function registerTargetLifecycleCandidate(registry: AdapterRegistry) {
  return registry.register(TARGET_LIFECYCLE_BUNDLE, {
    protocol: () => ({ ...protocolRef, decode: decodeLifecycle }),
  });
}
