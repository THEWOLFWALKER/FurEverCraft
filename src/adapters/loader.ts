import type { AdapterBody, AdapterRegistry } from './registry.js';

const usableEvidence = new Set(['done-offline', 'done-limited']);
export async function loadAdapter(registry: AdapterRegistry, id: string, version: string, options?: unknown): Promise<AdapterBody> {
  const manifest = registry.resolve(id, version);
  if (!usableEvidence.has(manifest.evidence)) throw new Error('adapter-unavailable');
  return manifest.create(options);
}
