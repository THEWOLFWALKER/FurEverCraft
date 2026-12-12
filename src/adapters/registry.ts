import { z } from 'zod';
import type { BodyAdapter } from '../motor/contracts.js';
import type { BodyContext, Clock } from '../contracts/index.js';
import { createSimulatedBodyAdapter } from '../fixtures/body-adapter.js';

const manifestShape = z.object({
  id: z.string().min(1), version: z.string().min(1),
  supports: z.array(z.string().min(1)).nonempty().readonly(),
  capabilities: z.array(z.string().min(1)).readonly(),
  license: z.string().min(1),
  evidence: z.enum(['done-offline', 'done-limited', 'blocked-external', 'not-done']),
});
export type AdapterManifest = z.infer<typeof manifestShape> & {
  create(options: { context: BodyContext; clock: Clock }): BodyAdapter;
};

/** Body selection is separate from the protocol/data bundle registry. */
export class AdapterRegistry {
  private readonly manifests = new Map<string, AdapterManifest>();
  register(manifest: AdapterManifest): void {
    const metadata = manifestShape.parse(manifest);
    if (typeof manifest.create !== 'function') throw new Error('adapter-factory-required');
    const key = JSON.stringify([metadata.id, metadata.version]);
    if (this.manifests.has(key)) throw new Error('adapter-already-registered');
    this.manifests.set(key, Object.freeze({ ...metadata, create: manifest.create }));
  }
  resolve(id: string, version: string): AdapterManifest {
    const manifest = this.manifests.get(JSON.stringify([id, version]));
    if (!manifest) throw new Error('adapter-not-found');
    return manifest;
  }
}

export const fixtureManifest: AdapterManifest = {
  id: 'simulated-3d', version: '1.0.0', supports: ['fixture'], capabilities: ['observe', 'motion'],
  license: 'internal', evidence: 'done-offline',
  create: ({ context, clock }) => createSimulatedBodyAdapter(context, clock),
};
