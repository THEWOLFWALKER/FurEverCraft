import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { assertNoSentinel, createIsolationFixture, withIsolationFixture } from '../harness/isolation-fixtures.js';

describe('reusable B1/B2 isolation fixture', () => {
  it('creates distinct host/sibling/control/env canaries and catches leaks without printing the value', () => {
    const fixture = createIsolationFixture();
    try {
      expect(fixture.sentinels).toHaveLength(4);
      expect(new Set(fixture.canaries).size).toBe(4);
      expect(() => assertNoSentinel(fixture.canaries[0]!, fixture, 'stdout')).toThrow('isolation-sentinel-leak:stdout:host-file');
      expect(() => assertNoSentinel('clean output', fixture, 'stdout')).not.toThrow();
      expect(fixture.canaries[0]).not.toContain('isolation-sentinel-leak');
    } finally { fixture.cleanup(); }
  });

  it('cleans the temporary tree even when the probe throws', async () => {
    let root = '';
    await expect(withIsolationFixture('harness-fixture-cleanup-', async fixture => {
      root = fixture.root;
      throw new Error('probe-failed');
    })).rejects.toThrow('probe-failed');
    expect(root).not.toBe('');
    expect(existsSync(root)).toBe(false);
  });
});
