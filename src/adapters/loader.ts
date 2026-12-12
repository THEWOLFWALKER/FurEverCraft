import type { AdapterManifest, AdapterRegistry } from './registry.js';
import type { BodyAdapter } from '../motor/contracts.js';

/** Synchronous local factory; external initialization is not part of this fixture path. */
export function loadAdapter(registry: AdapterRegistry, id: string, version: string, options: Parameters<AdapterManifest['create']>[0]): BodyAdapter {
  const manifest = registry.resolve(id, version);
  if (manifest.evidence !== 'done-offline' && manifest.evidence !== 'done-limited') throw new Error('adapter-unavailable');
  return manifest.create(options);
}
