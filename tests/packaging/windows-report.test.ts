import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it.skipIf(process.platform === 'win32')('isolates two real launcher selections in one extraction and a third in a separate extraction', () => {
  const launcher = resolve('packaging/windows-offline/launcher.mjs');
  const temp = mkdtempSync(join(tmpdir(), 'fec-report-'));
  const first = join(temp, '第一次 解压');
  const second = join(temp, '第二次 解压');
  const sentinels = Object.fromEntries(['MINECRAFT_AGENT_PAIRING_CODE', 'MINECRAFT_AGENT_CLI_TOKEN', 'COOKIE', 'MINECRAFT_AGENT_DB', 'TRACE_PATH', 'MINECRAFT_AGENT_MODEL_API_KEY'].map((key, i) => [key, `never-report-fixture-${i}`]));
  try {
    for (const root of [first, second]) {
      mkdirSync(root);
      copyFileSync(launcher, join(root, 'launcher.mjs'));
    }
    const run = (root: string, cwd: string, input = '1\n', args: string[] = []) => {
      const child = spawnSync(process.execPath, [...args, join(root, 'launcher.mjs')], { cwd, input, encoding: 'utf8', timeout: 5000, env: { ...process.env, ...sentinels } });
      expect(child.error).toBeUndefined();
      return child;
    };
    for (const input of ['\n', '', 'invalid\n', '1\n2\n', '3\n']) expect(run(first, second, input).status).toBe(0);
    expect(readdirSync(first)).toEqual(['launcher.mjs']);
    const initial = run(first, second);
    const repeated = run(first, second);
    expect(initial.status).toBe(1);
    expect(repeated.status).toBe(1);
    expect(readdirSync(second)).toEqual(['launcher.mjs']);
    expect(readdirSync(first).sort()).toEqual(['launcher.mjs', 'runs']);
    const check = (root: string, child: typeof initial) => {
      expect(child.status).toBe(1);
      const id = /Report: runs[\\/]([a-f0-9-]{36})[\\/]report\.log/.exec(child.stdout)?.[1];
      expect(id).toBeDefined();
      const dir = join(root, 'runs', id!);
      expect(readdirSync(dir)).toEqual(['report.log']);
      const report = readFileSync(join(dir, 'report.log'), 'utf8');
      expect(report.trim().split('\n')).toEqual([
        'Windows x64 offline fixture; target Node v22.23.4 / ABI 127 / SQLite addon 11.8.1',
        expect.stringMatching(/^\S+ PLATFORM_MISMATCH Use the bundled Node v22\.23\.4 .*Windows x64; do not substitute system Node\.$/),
      ]);
      for (const value of [...Object.values(sentinels), first, second]) expect(report + child.stdout + child.stderr).not.toContain(value);
      return { id, report };
    };
    const a = check(first, initial);
    const b = check(first, repeated);
    expect(a.id).not.toBe(b.id);
    expect(readdirSync(join(first, 'runs')).sort()).toEqual([a.id, b.id].sort());
    check(second, run(second, first));
    expect(readdirSync(join(second, 'runs'))).toHaveLength(1);

    // Force an exact directory collision without production test flags.
    const preload = join(temp, 'collision.cjs');
    writeFileSync(preload, `require('node:crypto').randomUUID = () => ${JSON.stringify(a.id)}; require('node:module').syncBuiltinESMExports();`);
    const collision = run(first, second, '1\n', ['--require', preload]);
    expect(collision.status).toBe(1);
    expect(collision.stdout).toContain('REPORT_WRITE_FAILED');
    expect(collision.stdout).not.toContain('Report: ');
    expect(readdirSync(join(first, 'runs')).sort()).toEqual([a.id, b.id].sort());
    for (const { id, report } of [a, b]) expect(readFileSync(join(first, 'runs', id!, 'report.log'), 'utf8')).toBe(report);
    expect(existsSync(join(first, 'logs'))).toBe(false);

    const blocked = join(temp, 'blocked extraction');
    mkdirSync(blocked);
    copyFileSync(launcher, join(blocked, 'launcher.mjs'));
    writeFileSync(join(blocked, 'runs'), 'pre-existing file');
    const unavailable = run(blocked, first);
    expect(unavailable.status).toBe(1);
    expect(unavailable.stdout).toContain('REPORT_WRITE_FAILED');
    expect(unavailable.stdout).not.toMatch(/Report: |PREFLIGHT_OK|START_OK/);
    expect(readdirSync(blocked).sort()).toEqual(['launcher.mjs', 'runs']);
    expect(readFileSync(join(blocked, 'runs'), 'utf8')).toBe('pre-existing file');
  } finally {
    // Exact absolute temporary directory returned by mkdtempSync above.
    rmSync(temp, { recursive: true, force: true });
  }
});
