import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_ISOLATION_CONFIG_BYTES } from '../../src/adapters/workspace/linux-capabilities.js';
import { runCli, tempDir, trustedTempDir } from '../harness/helpers.js';

const declaration = {
  version: 1,
  backend: 'linux-namespaces',
  declaration: 'host-declaration',
  features: {
    userNamespaces: true, mountIsolation: true, pidIsolation: true, networkIsolation: true,
    seccomp: true, closedCommunication: true, resourceLimits: true, wholeTreeReclamation: true,
  },
  toolchain: { readOnly: true, immutable: true },
};
const json = JSON.stringify(declaration);

const doctor = (stdout: string) => {
  expect(stdout.trim().split('\n')).toHaveLength(1);
  return JSON.parse(stdout) as { ok: boolean; doctor: Record<string, unknown> };
};
const doctorConfig = async (file: string) => {
  const result = await runCli(['doctor', '--isolation-config', file], {}, 5_000);
  expect(result.code).toBe(0);
  expect(result.stderr).toBe('');
  return doctor(result.stdout).doctor as {
    config: { loaded: boolean; code?: string };
    isolation: { status: string; proof: string; exec: { available: boolean; registered: boolean }; verification: { g1: string; g2: string } };
    exec: { available: boolean; registered: boolean };
  };
};

describe('read-only agent doctor isolation self-check', () => {
  it('reports the stable unavailable reason and does not leak environment or config paths', async () => {
    const stateDir = tempDir('harness-doctor-');
    const secret = 'B0_ENV_SENTINEL_91f';
    const result = await runCli(['doctor'], { HARNESS_B0_SECRET: secret, HOME: stateDir }, 5_000);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    const output = doctor(result.stdout);
    expect(output.ok).toBe(true);
    expect(output.doctor).toMatchObject({
      exec: { registered: false, available: false, reason: 'isolation-backend-unavailable' },
      config: { loaded: false },
      isolation: {
        status: 'unavailable', reason: 'isolation-backend-unavailable', prerequisitesPresent: false,
        proof: 'none', exec: { registered: false, available: false, reason: 'isolation-backend-unavailable' },
        verification: { g1: 'not-run', g2: 'not-run' },
      },
    });
    expect(result.stdout).not.toContain(secret);
    expect(result.stdout).not.toContain(stateDir);
  });

  it('enforces the trusted-path, size, regular-file and single-descriptor boundaries through the real CLI', async () => {
    const dir = trustedTempDir('harness-doctor-config-');
    try {
      const small = join(dir, 'small.json');
      writeFileSync(small, json, { mode: 0o600 });
      const smallResult = await doctorConfig(small);
      expect(smallResult.config.loaded).toBe(true);
      expect(smallResult.isolation).toMatchObject({
        status: 'prerequisites-present', proof: 'none',
        exec: { registered: false, available: false }, verification: { g1: 'not-run', g2: 'not-run' },
      });
      expect(smallResult.exec).toMatchObject({ registered: false, available: false });

      const exact = join(dir, 'exact.json');
      writeFileSync(exact, json + ' '.repeat(MAX_ISOLATION_CONFIG_BYTES - Buffer.byteLength(json)), { mode: 0o600 });
      expect((await doctorConfig(exact)).config.loaded).toBe(true);

      const over = join(dir, 'over.json');
      writeFileSync(over, json + ' '.repeat(MAX_ISOLATION_CONFIG_BYTES - Buffer.byteLength(json) + 1), { mode: 0o600 });
      expect(await doctorConfig(over)).toMatchObject({ config: { loaded: false, code: 'isolation-config-invalid' }, exec: { available: false } });

      const grown = join(dir, 'grown.json');
      writeFileSync(grown, json, { mode: 0o600 });
      // Simulate a file that has grown past the size gate before the read.
      writeFileSync(grown, json + ' '.repeat(MAX_ISOLATION_CONFIG_BYTES), { mode: 0o600 });
      expect((await doctorConfig(grown)).config.loaded).toBe(false);

      const writable = join(dir, 'writable.json');
      writeFileSync(writable, json, { mode: 0o600 });
      chmodSync(writable, 0o666);
      expect((await doctorConfig(writable)).config.loaded).toBe(false);

      const target = join(dir, 'target.json');
      writeFileSync(target, json, { mode: 0o600 });
      const finalLink = join(dir, 'final-link.json');
      symlinkSync(target, finalLink);
      expect((await doctorConfig(finalLink)).config.loaded).toBe(false);

      const base = join(dir, 'base');
      mkdirSync(base, { recursive: true, mode: 0o700 });
      writeFileSync(join(base, 'host.json'), json, { mode: 0o600 });
      const ancestorLink = join(dir, 'ancestor-link');
      symlinkSync(base, ancestorLink);
      expect((await doctorConfig(join(ancestorLink, 'host.json'))).config.loaded).toBe(false);

      const fifo = join(dir, 'fifo');
      execFileSync('mkfifo', [fifo], { timeout: 5_000 });
      expect((await doctorConfig(fifo)).config.loaded).toBe(false);
      const swapped = join(dir, 'swapped');
      writeFileSync(swapped, json, { mode: 0o600 });
      unlinkSync(swapped);
      execFileSync('mkfifo', [swapped], { timeout: 5_000 });
      expect((await doctorConfig(swapped)).config.loaded).toBe(false);

      const symlinkSwap = join(dir, 'symlink-swap');
      writeFileSync(symlinkSwap, json, { mode: 0o600 });
      unlinkSync(symlinkSwap);
      symlinkSync(target, symlinkSwap);
      expect((await doctorConfig(symlinkSwap)).config.loaded).toBe(false);

      expect((await doctorConfig(dir)).config.loaded).toBe(false);
      expect((await doctorConfig(join(dir, 'missing.json'))).config.loaded).toBe(false);

      const untrusted = tempDir('harness-doctor-untrusted-');
      try {
        const untrustedFile = join(untrusted, 'host.json');
        writeFileSync(untrustedFile, json, { mode: 0o600 });
        expect((await doctorConfig(untrustedFile)).config.loaded).toBe(false);
      } finally { rmSync(untrusted, { recursive: true, force: true }); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  it('rejects raw parent components before normalization and keeps the three real-CLI controls', async () => {
    const dir = trustedTempDir('harness-doctor-dotdot-');
    try {
      const safe = join(dir, 'safe');
      const other = join(dir, 'other');
      mkdirSync(join(other, 'child'), { recursive: true, mode: 0o700 });
      mkdirSync(safe, { recursive: true, mode: 0o700 });
      chmodSync(other, 0o777);
      symlinkSync(join(other, 'child'), join(safe, 'jump'));
      writeFileSync(join(safe, 'input'), json, { mode: 0o600 });
      writeFileSync(join(other, 'input'), json, { mode: 0o600 });

      const normal = await doctorConfig(join(safe, 'input'));
      expect(normal.config.loaded).toBe(true);
      expect(normal.exec).toMatchObject({ available: false, registered: false });
      expect((await doctorConfig(join(other, 'input'))).config.loaded).toBe(false);
      // Construct the raw string without path.join normalization.
      const rawParent = `${safe}/jump/../input`;
      const traversed = await doctorConfig(rawParent);
      expect(traversed.config.loaded).toBe(false);
      expect(traversed.exec).toMatchObject({ available: false, registered: false });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('turns a missing or invalid config into the same stable unavailable reason', async () => {
    const dir = trustedTempDir('harness-doctor-invalid-');
    try {
      const invalid = join(dir, 'invalid.json');
      writeFileSync(invalid, JSON.stringify({ version: 1, backend: 'linux-namespaces' }), { mode: 0o600 });
      for (const args of [['doctor', '--isolation-config', join(dir, 'missing.json')], ['doctor', '--isolation-config', invalid]]) {
        const result = await runCli(args, {}, 5_000);
        expect(result.code).toBe(0);
        const output = doctor(result.stdout);
        expect(output.doctor).toMatchObject({
          exec: { available: false, reason: 'isolation-backend-unavailable' },
          config: { loaded: false, code: 'isolation-config-invalid' },
          isolation: { status: 'unavailable', reason: 'isolation-backend-unavailable', proof: 'none' },
        });
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
