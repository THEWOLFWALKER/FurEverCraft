import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it.skipIf(process.platform === 'win32')('keeps preflight-failure reports private to each extracted copy, not the working directory', () => {
  const launcher = resolve('packaging/windows-offline/launcher.mjs');
  const first = mkdtempSync(join(tmpdir(), 'fec-report-first-'));
  const second = mkdtempSync(join(tmpdir(), 'fec-report-second-'));
  const sentinels = Object.fromEntries(['MINECRAFT_AGENT_PAIRING_CODE', 'MINECRAFT_AGENT_CLI_TOKEN', 'COOKIE', 'MINECRAFT_AGENT_DB', 'TRACE_PATH', 'MINECRAFT_AGENT_MODEL_API_KEY'].map((key, i) => [key, `never-report-fixture-${i}`]));
  try {
    for (const root of [first, second]) copyFileSync(launcher, join(root, 'launcher.mjs'));
    const run = (root: string, cwd: string) => {
      const child = spawnSync(process.execPath, [join(root, 'launcher.mjs')], { cwd, input: '1\n', encoding: 'utf8', timeout: 5000, env: { ...process.env, ...sentinels } });
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(1);
      const paths = readdirSync(join(root, 'logs'));
      expect(paths).toEqual([expect.stringMatching(/^[a-f0-9-]{36}\.log$/)]);
      expect(child.stdout).toContain(`Report: ${join('logs', paths[0]!)}`);
      const report = readFileSync(join(root, 'logs', paths[0]!), 'utf8');
      expect(report.trim().split('\n')).toEqual([
        'Windows x64 offline fixture; target Node v22.23.4 / ABI 127 / SQLite addon 11.8.1',
        expect.stringMatching(/^\S+ PLATFORM_MISMATCH Use the bundled Node v22\.23\.4 .*Windows x64; do not substitute system Node\.$/),
      ]);
      for (const value of [...Object.values(sentinels), first, second]) expect(report + child.stdout + child.stderr).not.toContain(value);
    };
    run(first, second);
    expect(readdirSync(second)).toEqual(['launcher.mjs']);
    run(second, first);
    expect(readdirSync(join(first, 'logs'))).toHaveLength(1);
  } finally {
    // Targets are the exact temporary directories allocated above.
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});
