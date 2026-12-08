import { mkdirSync, chmodSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ISOLATION_UNAVAILABLE_REASON,
  MAX_ISOLATION_CONFIG_BYTES,
  loadTrustedIsolationConfig,
  probeLinuxIsolation,
  type TrustedHostIsolationDeclaration,
} from '../../src/adapters/workspace/linux-capabilities.js';
import { tempDir, trustedTempDir } from '../harness/helpers.js';

const declaration = (overrides: {
  features?: Partial<TrustedHostIsolationDeclaration['features']>;
  toolchain?: Partial<TrustedHostIsolationDeclaration['toolchain']>;
} = {}): TrustedHostIsolationDeclaration => ({
  version: 1,
  backend: 'linux-namespaces',
  declaration: 'host-declaration',
  features: {
    userNamespaces: true, mountIsolation: true, pidIsolation: true, networkIsolation: true,
    seccomp: true, closedCommunication: true, resourceLimits: true, wholeTreeReclamation: true,
    ...overrides.features,
  },
  toolchain: { readOnly: true, immutable: true, ...overrides.toolchain },
});

const probe = (config: unknown, platform: NodeJS.Platform = 'linux') => probeLinuxIsolation({ platform, hostConfig: config });

describe('B0 Linux isolation capability probe', () => {
  it('reports prerequisites-present only as dependency evidence, never as exec availability', () => {
    const capability = probe(declaration());
    expect(capability).toMatchObject({
      status: 'prerequisites-present', prerequisitesPresent: true, backend: 'linux-namespaces',
      reason: ISOLATION_UNAVAILABLE_REASON, proof: 'none',
      exec: { registered: false, available: false, reason: ISOLATION_UNAVAILABLE_REASON },
      verification: { g1: 'not-run', g2: 'not-run' },
    });
    expect(capability.missing).toEqual([]);
    expect(capability.checks.every(entry => entry.ok && entry.evidence === 'trusted-declaration')).toBe(true);
    expect(JSON.stringify(capability)).not.toContain(process.version);
  });

  it('rejects non-Linux and missing/invalid trusted configuration with the stable reason', () => {
    for (const capability of [
      probe(declaration(), 'win32'),
      probe(undefined),
      probe({ version: 1 }),
      probe({ ...declaration(), declaration: 'detectedOnly' }),
    ]) {
      expect(capability.status).toBe('unavailable');
      expect(capability.reason).toBe(ISOLATION_UNAVAILABLE_REASON);
      expect(capability.exec.available).toBe(false);
      expect(capability.proof).toBe('none');
      expect(capability.verification.g1).toBe('not-run');
    }
    expect(probe(declaration(), 'win32').missing).toContain('platform-linux');
    expect(probe(undefined).missing).toContain('trusted-host-config');
  });

  it('covers every missing capability independently without claiming availability', () => {
    const cases: Array<[string, unknown]> = [
      ['isolation-user-namespace', declaration({ features: { userNamespaces: false } })],
      ['isolation-mount', declaration({ features: { mountIsolation: false } })],
      ['isolation-pid', declaration({ features: { pidIsolation: false } })],
      ['isolation-network', declaration({ features: { networkIsolation: false } })],
      ['isolation-seccomp', declaration({ features: { seccomp: false } })],
      ['toolchain-readonly', declaration({ toolchain: { readOnly: false } })],
      ['toolchain-immutable', declaration({ toolchain: { immutable: false } })],
      ['closed-communication', declaration({ features: { closedCommunication: false } })],
      ['resource-limits', declaration({ features: { resourceLimits: false } })],
      ['whole-tree', declaration({ features: { wholeTreeReclamation: false } })],
    ];
    for (const [name, config] of cases) {
      const capability = probe(config);
      expect(capability.status, name).toBe('unavailable');
      expect(capability.reason, name).toBe(ISOLATION_UNAVAILABLE_REASON);
      expect(capability.prerequisitesPresent, name).toBe(false);
      expect(capability.exec.available, name).toBe(false);
      expect(capability.proof, name).toBe('none');
      expect(capability.checks.some(entry => !entry.ok && entry.evidence === 'missing'), name).toBe(true);
    }
    expect(probe(declaration({ features: { userNamespaces: false } })).missing).toEqual(['isolation']);
    expect(probe(declaration({ toolchain: { readOnly: false } })).missing).toEqual(['read-only-toolchain']);
  });

  it('loads only one bounded trusted regular file and rejects FIFO/symlink/directory growth or swap', () => {
    const dir = trustedTempDir('harness-isolation-config-');
    try {
      const file = join(dir, 'host.json');
      writeFileSync(file, JSON.stringify(declaration()), { mode: 0o600 });
      expect(loadTrustedIsolationConfig(file)).toMatchObject({ ok: true });

      const exact = join(dir, 'exact.json');
      const json = JSON.stringify(declaration());
      writeFileSync(exact, json + ' '.repeat(MAX_ISOLATION_CONFIG_BYTES - Buffer.byteLength(json)), { mode: 0o600 });
      expect(loadTrustedIsolationConfig(exact)).toMatchObject({ ok: true });
      const over = join(dir, 'over.json');
      writeFileSync(over, json + ' '.repeat(MAX_ISOLATION_CONFIG_BYTES - Buffer.byteLength(json) + 1), { mode: 0o600 });
      expect(loadTrustedIsolationConfig(over)).toEqual({ ok: false, code: 'isolation-config-invalid' });

      const writable = join(dir, 'writable.json');
      writeFileSync(writable, json, { mode: 0o600 });
      chmodSync(writable, 0o666);
      expect(loadTrustedIsolationConfig(writable)).toEqual({ ok: false, code: 'isolation-config-invalid' });

      const target = join(dir, 'target.json');
      writeFileSync(target, json, { mode: 0o600 });
      const finalLink = join(dir, 'final-link.json');
      symlinkSync(target, finalLink);
      expect(loadTrustedIsolationConfig(finalLink)).toEqual({ ok: false, code: 'isolation-config-invalid' });

      const base = join(dir, 'base');
      mkdirSync(base, { recursive: true, mode: 0o700 });
      const baseFile = join(base, 'host.json');
      writeFileSync(baseFile, json, { mode: 0o600 });
      const ancestorLink = join(dir, 'ancestor-link');
      symlinkSync(base, ancestorLink);
      expect(loadTrustedIsolationConfig(join(ancestorLink, 'host.json'))).toEqual({ ok: false, code: 'isolation-config-invalid' });

      expect(loadTrustedIsolationConfig(join(dir, 'missing.json'))).toEqual({ ok: false, code: 'isolation-config-invalid' });
      expect(loadTrustedIsolationConfig(dir)).toEqual({ ok: false, code: 'isolation-config-invalid' });

      const fifo = join(dir, 'fifo');
      execFileSync('mkfifo', [fifo], { timeout: 5_000 });
      expect(loadTrustedIsolationConfig(fifo)).toEqual({ ok: false, code: 'isolation-config-invalid' });

      // Same path was a regular file, then swapped for a FIFO; the single nonblocking fd is
      // verified with fstat before any read and must reject quickly.
      const swapped = join(dir, 'swapped');
      writeFileSync(swapped, json, { mode: 0o600 });
      unlinkSync(swapped);
      execFileSync('mkfifo', [swapped], { timeout: 5_000 });
      expect(loadTrustedIsolationConfig(swapped)).toEqual({ ok: false, code: 'isolation-config-invalid' });

      const safe = join(dir, 'safe');
      const other = join(dir, 'other');
      mkdirSync(join(other, 'child'), { recursive: true, mode: 0o700 });
      mkdirSync(safe, { recursive: true, mode: 0o700 });
      chmodSync(other, 0o777);
      const safeInput = join(safe, 'input');
      writeFileSync(safeInput, json, { mode: 0o600 });
      symlinkSync(join(other, 'child'), join(safe, 'jump'));
      expect(loadTrustedIsolationConfig(safeInput)).toMatchObject({ ok: true });
      expect(loadTrustedIsolationConfig(`${safe}/jump/../input`)).toEqual({ ok: false, code: 'isolation-config-invalid' });
      expect(loadTrustedIsolationConfig(`${safe}/../input`)).toEqual({ ok: false, code: 'isolation-config-invalid' });

      const untrusted = tempDir('harness-isolation-untrusted-');
      const untrustedFile = join(untrusted, 'host.json');
      writeFileSync(untrustedFile, json, { mode: 0o600 });
      expect(loadTrustedIsolationConfig(untrustedFile)).toEqual({ ok: false, code: 'isolation-config-invalid' });
      rmSync(untrusted, { recursive: true, force: true });

      const report = JSON.stringify(probeLinuxIsolation({ platform: 'linux', hostConfig: declaration() }));
      expect(report).not.toContain(dir);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('never imports a process-spawning module', () => {
    const source = readFileSync(join(process.cwd(), 'src/adapters/workspace/linux-capabilities.ts'), 'utf8');
    expect(source).not.toMatch(/node:child_process|child_process/);
    expect(source).not.toMatch(/\bspawn\s*\(|\bexecFile\s*\(|\bfork\s*\(/);
  });
});
