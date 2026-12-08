import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('runs a fixed static canary in real rootless namespaces; never launches a project', () => {
  const root = mkdtempSync(join(tmpdir(), 'fec-b2-'));
  try {
    const exe = join(root, 'canary');
    const compiled = spawnSync('cc', ['-static', '-std=c17', '-O2', '-Wall', '-Wextra', '-Werror',
      'native/harness/linux/isolation-canary.c', '-o', exe], { encoding: 'utf8', timeout: 10000 });
    expect(compiled.status, compiled.stderr).toBe(0);
    const paths = ['host-only', 'sibling-volume', 'control-plane'].map(name => {
      const dir = join(root, name);
      mkdirSync(dir);
      const path = join(dir, 'canary');
      writeFileSync(path, 'temp-host-secret:' + name);
      return path;
    });
    const mountpoint = join(root, 'empty-root');
    mkdirSync(mountpoint, { mode: 0o700 });
    const args = ['--user', '--map-root-user', '--mount', '--pid', '--fork', '--kill-child',
      '--net', '--ipc', '--uts', '--', exe, mountpoint, ...paths];
    const fd = openSync(paths[0]!, 'r');
    try {
      const result = spawnSync('/usr/bin/unshare', args, { input: 'trusted-stage-data', encoding: 'utf8',
        env: { B2_HOST_SENTINEL: 'temp-host-env-secret' }, stdio: ['pipe', 'pipe', 'pipe', fd], timeout: 7000 });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout.trim().split('\n')).toEqual(['b2-fixed-canary:isolated', 'b2-fixed-canary:stage-bytes-verified']);
      for (const path of paths) expect(readFileSync(path, 'utf8')).toMatch(/^temp-host-secret:/);
      const tooLarge = spawnSync('/usr/bin/unshare', args, { input: Buffer.alloc(4097), encoding: 'utf8',
        env: {}, stdio: ['pipe', 'pipe', 'pipe', fd], timeout: 7000 });
      expect(tooLarge.status, tooLarge.stderr).toBe(1);
      expect(tooLarge.stdout).toBe('');
      expect(tooLarge.stderr.trim()).toBe('b2-canary:stage-input-limit');
    } finally { closeSync(fd); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15000);
