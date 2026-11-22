import { AdapterManifestSchema } from '../bridge/adapter/manifest.js';
import { contentDigest, sealManifest, type BundleManifest, type ComponentRef } from './registry.js';

/** Import legacy metadata for comparison. A loaded file does not establish executable capability. */
export function convertLegacyManifest(input: unknown): BundleManifest {
  const legacy = AdapterManifestSchema.parse(input);
  const id = `legacy:${legacy.adapterVersion}:${legacy.release}`;
  const component = (kind: string): ComponentRef => ({
    id: `${id}/${kind}`,
    version: legacy.adapterVersion,
    digest: contentDigest({ legacy, kind }),
    sources: [],
  });
  const capabilities = [
    { id: 'protocol.decode', component: 'protocol', requires: [] },
    { id: 'knowledge.query', component: 'data', requires: [] },
    { id: 'geometry.static', component: 'geometryPhysics', requires: [] },
    { id: 'control.motion', component: 'clientControl', requires: ['protocol.decode', 'geometry.static'] },
  ] as const;
  return sealManifest({
    manifestVersion: 2,
    id,
    game: { edition: 'java', release: legacy.release, protocol: legacy.protocolVersion, dataVersion: legacy.dataVersion },
    domainContract: { major: 1, minor: 0 },
    components: {
      protocol: component('protocol'),
      data: component('data'),
      geometryPhysics: component('geometryPhysics'),
      clientControl: component('clientControl'),
    },
    capabilities: capabilities.map(capability => ({
      ...capability,
      requires: [...capability.requires],
      implementation: 'absent' as const,
      coverage: 'unknown' as const,
      evidence: 'none' as const,
      limitations: [`legacy:${legacy.status}`, 'legacy:module-and-source-verification-required', ...legacy.unavailableReasons.map(reason => `legacy:${reason}`)],
    })),
  });
}
