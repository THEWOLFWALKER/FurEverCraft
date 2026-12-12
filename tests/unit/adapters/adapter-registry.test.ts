import { describe, expect, it } from 'vitest';
import { AdapterRegistry, type AdapterManifest } from '../../../src/adapters/registry.js';
import { loadAdapter } from '../../../src/adapters/loader.js';

describe('minimal body adapter registry', () => {
  const fixture: AdapterManifest = {
    id: 'fixture', version: '1.0.0', supports: ['fixture'], capabilities: ['observe', 'motion'],
    license: 'internal', evidence: 'done-offline', create: () => ({ id: 'body-1' }),
  };
  it('selects an exact manifest and loads its body factory', async () => {
    const registry = new AdapterRegistry(); registry.register(fixture);
    expect(registry.resolve('fixture', '1.0.0')).toBe(fixture);
    await expect(loadAdapter(registry, 'fixture', '1.0.0')).resolves.toEqual({ id: 'body-1' });
  });
  it('rejects unavailable evidence instead of pretending a body is ready', async () => {
    const registry = new AdapterRegistry();
    registry.register({ ...fixture, id: 'real', evidence: 'blocked-external', create: () => ({}) });
    await expect(loadAdapter(registry, 'real', '1.0.0')).rejects.toThrow('adapter-unavailable');
  });
  it('does not silently choose another version', () => {
    const registry = new AdapterRegistry(); registry.register(fixture);
    expect(() => registry.resolve('fixture', '2.0.0')).toThrow('adapter-not-found');
  });
});
