import { z } from 'zod';

export type AdapterEvidence = 'done-offline' | 'done-limited' | 'blocked-external' | 'not-done';
export type AdapterBody = unknown;
export type AdapterManifest = {
  id: string;
  version: string;
  supports: readonly string[];
  capabilities: readonly string[];
  license: string;
  evidence: AdapterEvidence;
  create: (options?: unknown) => AdapterBody | Promise<AdapterBody>;
};

const manifestShape = z.object({ id: z.string().min(1), version: z.string().min(1), supports: z.array(z.string()), capabilities: z.array(z.string()), license: z.string().min(1), evidence: z.enum(['done-offline', 'done-limited', 'blocked-external', 'not-done']) });
export function validateManifest(manifest: AdapterManifest): AdapterManifest {
  manifestShape.parse(manifest);
  if (typeof manifest.create !== 'function') throw new Error('adapter-factory-required');
  return manifest;
}

export class AdapterRegistry {
  private readonly manifests = new Map<string, AdapterManifest>();
  register(manifest: AdapterManifest): void {
    const valid = validateManifest(manifest);
    const key = `${valid.id}@${valid.version}`;
    if (this.manifests.has(key)) throw new Error('adapter-already-registered');
    this.manifests.set(key, valid);
  }
  resolve(id: string, version: string): AdapterManifest {
    const manifest = this.manifests.get(`${id}@${version}`);
    if (!manifest) throw new Error('adapter-not-found');
    return manifest;
  }
  list(): AdapterManifest[] { return [...this.manifests.values()]; }
}
