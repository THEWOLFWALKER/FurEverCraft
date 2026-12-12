import { describe, expect, it } from 'vitest';
import { AdapterRegistry } from '../../../src/adapters/registry.js';
import { loadAdapter } from '../../../src/adapters/loader.js';
import { ManualClock, type BodyContext } from '../../../src/contracts/index.js';
import { fixtureManifest } from '../../../src/adapters/registry.js';

const context: BodyContext = { serverProfileId: 'fixture', accountId: 'a', worldGenerationId: 'w', dimension: 'overworld', connectionEpoch: '1', bodyEpoch: '1' };
describe('minimal body adapter registry', () => {
  it('loads the existing simulated body by exact manifest', () => { const registry = new AdapterRegistry(); registry.register(fixtureManifest); const body = loadAdapter(registry, 'simulated-3d', '1.0.0', { context, clock: new ManualClock() }); expect(body.source).toBe('simulated'); expect(() => registry.resolve('simulated-3d', '2.0.0')).toThrow('adapter-not-found'); });
  it('rejects unavailable evidence before calling the factory', () => { const registry = new AdapterRegistry(); registry.register({ ...fixtureManifest, id: 'real', evidence: 'blocked-external', create: () => { throw new Error('unexpected factory'); } }); expect(() => loadAdapter(registry, 'real', '1.0.0', { context, clock: new ManualClock() })).toThrow('adapter-unavailable'); });
  it('rejects duplicate exact manifests', () => { const registry = new AdapterRegistry(); registry.register(fixtureManifest); expect(() => registry.register(fixtureManifest)).toThrow('adapter-already-registered'); });
});

import { createRuntime } from '../../../src/execution/factory.js';
import { getAttachedBodyAdapter } from '../../../src/motor/contracts.js';

it('attaches the exact selected body once and never falls back on a missing manifest', async () => {
  const registry = new AdapterRegistry();
  expect(() => createRuntime({ profile: 'simulated-3d', bodyRegistry: registry })).toThrow('adapter-not-found');
  let calls = 0;
  registry.register({ ...fixtureManifest, create: options => { calls++; return fixtureManifest.create(options); } });
  const runtime = createRuntime({ profile: 'simulated-3d', bodyRegistry: registry });
  try {
    expect(calls).toBe(1);
    expect(getAttachedBodyAdapter(runtime.bridge)).toBe(runtime.bodyAdapter);
    expect(await runtime.bodyAdapter!.observe()).toMatchObject({ source: 'simulated', context: runtime.bridge.context });
    expect(runtime.bodyAdapter!.clock).toBe(runtime.clock);
  } finally { await runtime.close(); }
});
