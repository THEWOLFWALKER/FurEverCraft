import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createServer } from 'node:net';
import { openVolumeOperator, runVolumeOperator } from '../../src/adapters/workspace/volume.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Synthetic operator-owned fixtures only. Child processes never get actual host secrets.
describe('B1 managed volume previous/current generations through separate operators', () => {
  let root: string;
  let helper: string;
  let state: string;
  let killBroker: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'fec-b1-'));
    helper = join(root, 'volume');
    state = join(root, 'state');
    const build = spawnSync('cc', ['-std=c17', '-O2', '-Wall', '-Wextra', '-Werror', 'native/harness/linux/managed-volume.c', '-o', helper], { encoding: 'utf8' });
    expect(build.status, build.stderr).toBe(0);
    killBroker = join(root, 'volume-crash');
    const instrumented = spawnSync('cc', ['-std=c17', '-O2', '-Wall', '-Wextra', '-Werror',
      'native/harness/linux/managed-volume.c', 'tests/harness/native/volume-crash.c',
      '-Wl,--wrap=fsetxattr', '-Wl,--wrap=renameat', '-o', killBroker], { encoding: 'utf8' });
    expect(instrumented.status, instrumented.stderr).toBe(0);
    for (const point of ['before-pointer', 'after-pointer']) linkSync(killBroker, killBroker + '-' + point);
  });
  afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });
  const op = (...args: string[]) => spawnSync(helper, [args[0]!, state, ...args.slice(1)], { encoding: 'utf8', timeout: 5000 });
  const ok = (...args: string[]) => {
    const result = op(...args);
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as { workspaceId: string; generation: string };
  };
  const bad = (code: string, ...args: string[]) => {
    const result = op(...args);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.trim()).toBe(code);
  };
  const fixture = (name: string, value: string) => {
    const dir = join(root, name);
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, 'canary'), value);
    return dir;
  };
  const readExport = (id: string, name: string) => {
    const output = join(root, name);
    const info = ok('export', id, output);
    return { info, body: readFileSync(join(output, 'canary'), 'utf8') };
  };
  async function startStage(id: string, source: string, mode = 'stage-import') {
    const child = spawn(helper, [mode, state, id, source], { stdio: ['pipe', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout });
    const iter = lines[Symbol.asyncIterator]();
    const ready = await iter.next();
    if (ready.done) await closed;
    expect(ready.value).toMatch(/^\{"state":"staged","workspaceId":/);
    const { generation } = JSON.parse(ready.value as string) as { generation: string };
    return { child, closed, lines, generation };
  }

  it('keeps committed generations and separate canaries, and never replaces an existing target', () => {
    const a = ok('create').workspaceId;
    const b = ok('create').workspaceId;
    expect(a).not.toBe(b);
    const host = fixture('host1', 'host-only');
    const first = ok('import', a, fixture('a1', 'alpha'));
    ok('import', b, fixture('b1', 'beta'));
    expect(ok('inspect', a)).toEqual(first);
    expect(readExport(a, 'out-a')).toEqual({ info: first, body: 'alpha' });
    expect(readExport(b, 'out-b').body).toBe('beta');
    bad('workspace-volume-target-exists', 'export', a, host);
    expect(readFileSync(join(host, 'canary'), 'utf8')).toBe('host-only');
    bad('workspace-volume-invalid-id', 'inspect', '../host1');
  });

  it('rejects special entries, aliases, links, traversals and excess before replacing the generation', () => {
    const id = ok('create').workspaceId;
    const current = ok('import', id, fixture('a2', 'old'));
    const host = fixture('host2', 'untouched');
    const cases: Array<[string, (dir: string) => void, string]> = [
      ['symlink', dir => symlinkSync(join(host, 'canary'), join(dir, 'bad')), 'workspace-volume-unsafe-entry'],
      ['hardlink', dir => linkSync(join(host, 'canary'), join(dir, 'bad')), 'workspace-volume-unsafe-entry'],
      ['fifo', dir => expect(spawnSync('mkfifo', [join(dir, 'bad')]).status).toBe(0), 'workspace-volume-unsafe-entry'],
      ['oversize', dir => writeFileSync(join(dir, 'bad'), Buffer.alloc(8 * 1024 * 1024 + 1)), 'workspace-volume-quota'],
      ['unsafe-dir', dir => chmodSync(dir, 0o777), 'workspace-volume-unsafe-path'],
    ];
    for (const [name, make, error] of cases) {
      const dir = fixture('case-' + name, 'unpublished');
      make(dir);
      bad(error, 'import', id, dir);
      expect(ok('inspect', id)).toEqual(current);
    }
    const parentLink = join(root, 'fake-parent');
    symlinkSync(host, parentLink, 'dir');
    bad('workspace-volume-unsafe-path', 'import', id, parentLink);
    bad('workspace-volume-unsafe-path', 'export', id, join(parentLink, 'out'));
    bad('workspace-volume-unsafe-path', 'import', id, state);
    expect(readExport(id, 'out-unchanged').body).toBe('old');
    expect(readFileSync(join(host, 'canary'), 'utf8')).toBe('untouched');
  });

  it('rejects a local socket before reading it and refuses unsupported mount crossings', async () => {
    const id = ok('create').workspaceId;
    const origin = fixture('socket-origin', 'must stay unpublished');
    const server = createServer();
    const opened = once(server, 'listening');
    server.listen(join(origin, 'control.sock'));
    await opened;
    try {
      bad('workspace-volume-unsafe-entry', 'import', id, origin);
      // Fixed OS fixture endpoints: no device open, no mount creation, no real host data reads.
      bad('workspace-volume-unsafe-path', 'import', id, '/dev/shm');
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it('exposes only a bound identity and one-shot staged publication through the TS operator', async () => {
    const host = openVolumeOperator({ stateDirectory: state, brokerExecutable: helper });
    const cli = ['--state-dir', state, '--broker', helper] as const;
    const initial = await runVolumeOperator(['create', ...cli]);
    const bound = host.bind(initial.workspaceId);
    const origin = fixture('ts-origin', 'accepted');
    const aborted = await bound.stageLocalImport(origin);
    expect(Object.isFrozen(aborted.identity)).toBe(true);
    expect(Object.keys(aborted.identity).sort()).toEqual(['generation', 'workspaceId']);
    expect(aborted.identity.generation).not.toBe(initial.generation);
    await aborted.abort();
    await expect(aborted.publish()).rejects.toThrow(/^workspace-volume-stage-closed$/);
    expect(await bound.inspect()).toEqual(initial);
    const next = await bound.stageLocalImport(origin);
    const current = await next.publish();
    expect(current).toEqual(next.identity);
    await expect(next.abort()).rejects.toThrow(/^workspace-volume-stage-closed$/);
    const target = join(root, 'ts-export');
    await expect(runVolumeOperator(['export', ...cli, '--workspace', current.workspaceId, '--to', target])).resolves.toEqual(current);
    expect(readFileSync(join(target, 'canary'), 'utf8')).toBe('accepted');
  });

  it('does not overwrite a target created after export staging', async () => {
    const id = ok('create').workspaceId;
    ok('import', id, fixture('export-race-src', 'volume'));
    const target = join(root, 'export-race-target');
    const stage = await startStage(id, target, 'stage-export');
    try {
      fixture('export-race-target', 'late host canary');
      stage.child.stdin.end('publish\n');
      expect(await stage.closed).toEqual([1, null]);
      expect(readFileSync(join(target, 'canary'), 'utf8')).toBe('late host canary');
    } finally { stage.lines.close(); if (stage.child.exitCode === null) stage.child.kill('SIGKILL'); }
  });

  it('does not publish if the staged tree is not the verified operator copy', async () => {
    const id = ok('create').workspaceId;
    const old = ok('import', id, fixture('verify-old', 'old'));
    const stage = await startStage(id, fixture('verify-new', 'candidate'));
    try {
      const staging = join(state, id, 't' + stage.generation);
      writeFileSync(join(staging, 'unexpected'), 'late write');
      stage.child.stdin.end('publish\n');
      expect(await stage.closed).toEqual([1, null]);
      expect(readExport(id, 'out-unverified')).toEqual({ info: old, body: 'old' });
    } finally { stage.lines.close(); if (stage.child.exitCode === null) stage.child.kill('SIGKILL'); }
  });

  it('never cleans up a replaced staging name as though it were the original directory', async () => {
    const id = ok('create').workspaceId;
    const old = ok('import', id, fixture('cleanup-old', 'old'));
    const stage = await startStage(id, fixture('cleanup-source', 'candidate'));
    try {
      const staging = join(state, id, 't' + stage.generation);
      const moved = join(root, 'staging-original');
      renameSync(staging, moved);
      renameSync(fixture('cleanup-host', 'host canary'), staging);
      stage.child.stdin.end('publish\n');
      expect(await stage.closed).toEqual([1, null]);
      expect(readFileSync(join(staging, 'canary'), 'utf8')).toBe('host canary');
      expect(readExport(id, 'cleanup-export')).toEqual({ info: old, body: 'old' });
      // The test, not the broker, owns and restores this deliberately renamed directory.
      renameSync(staging, join(root, 'cleanup-host'));
    } finally { stage.lines.close(); if (stage.child.exitCode === null) stage.child.kill('SIGKILL'); }
  });

  it('aborts a staged file replaced by a hardlink, symlink or FIFO without reading the canary', async () => {
    const host = fixture('host3', 'host never imported');
    const canary = join(host, 'canary');
    const id = ok('create').workspaceId;
    const old = ok('import', id, fixture('replace-old', 'old'));
    for (const variant of ['hardlink', 'symlink', 'fifo'] as const) {
      const source = fixture('replace-' + variant, 'new');
      const stage = await startStage(id, source);
      try {
        const entry = join(source, 'canary');
        renameSync(entry, join(source, 'prev'));
        if (variant === 'hardlink') linkSync(canary, entry);
        else if (variant === 'symlink') symlinkSync(canary, entry);
        else expect(spawnSync('mkfifo', [entry]).status).toBe(0);
        stage.child.stdin.end('publish\n');
        expect(await stage.closed).toEqual([1, null]);
        expect(ok('inspect', id)).toEqual(old);
      } finally { stage.lines.close(); if (stage.child.exitCode === null) stage.child.kill('SIGKILL'); }
    }
    expect(readFileSync(canary, 'utf8')).toBe('host never imported');
  });

  const crash = (point: string, ...args: string[]) => {
    const result = spawnSync(killBroker, [args[0]!, state, ...args.slice(1)], {
      env: { B1_CRASH_POINT: point }, encoding: 'utf8', timeout: 5000,
    });
    expect(result.signal, result.stderr).toBe('SIGKILL');
    expect(result.stdout).toBe('');
  };
  const snapshot = (path: string) => {
    const { ino, mode, ctimeNs, mtimeNs, size } = statSync(path, { bigint: true });
    return { ino, mode, ctimeNs, mtimeNs, size };
  };

  it('recovers import killed before its provenance marker without touching unknown inodes', () => {
    const id = ok('create').workspaceId;
    const old = ok('import', id, fixture('crash-baseline', 'baseline-payload'));
    const vol = join(state, id);
    const before = new Set(readdirSync(vol));
    const inbound = fixture('crash-candidate', 'new-payload');
    crash('before-marker', 'import', id, inbound);
    const residues = readdirSync(vol).filter(name => !before.has(name));
    expect(residues).toHaveLength(1);
    const orphan = join(vol, residues[0]!);
    const orphanSnapshot = snapshot(orphan);
    expect(ok('inspect', id)).toEqual(old);
    expect(readExport(id, 'crash-old')).toEqual({ info: old, body: 'baseline-payload' });

    // Emulate legacy unmarked generation names and unrelated objects. None carry provenance.
    const unknown = ['g' + 'e'.repeat(32), 't' + 'f'.repeat(32)].map(name => {
      const dir = join(vol, name);
      mkdirSync(dir, { mode: 0o700 });
      const path = join(dir, 'canary');
      writeFileSync(path, 'unknown-synthetic-bytes');
      return { dir, path, dirStat: snapshot(dir), fileStat: snapshot(path) };
    });
    const pending = join(vol, 'pending');
    writeFileSync(pending, 'unknown-pointer');
    const pendingSnapshot = snapshot(pending);
    for (let i = 0; i < 5; i++) writeFileSync(join(vol, 'unrelated-' + i), 'unknown');
    const committed = ok('import', id, inbound);
    expect(committed.generation).not.toBe(old.generation);
    expect(readExport(id, 'crash-new')).toEqual({ info: committed, body: 'new-payload' });
    expect(residues[0]).toMatch(/^t[0-9a-f]{32}$/);
    expect(snapshot(orphan)).toEqual(orphanSnapshot);
    expect(readdirSync(orphan)).toEqual([]);
    for (const { dir, path, dirStat, fileStat } of unknown) {
      expect(snapshot(dir)).toEqual(dirStat);
      expect(snapshot(path)).toEqual(fileStat);
      expect(readFileSync(path, 'utf8')).toBe('unknown-synthetic-bytes');
    }
    expect(snapshot(pending)).toEqual(pendingSnapshot);
    expect(readFileSync(pending, 'utf8')).toBe('unknown-pointer');
  });

  it('leaves an unpublished create workspace untouched and allows a fresh create in the same state', () => {
    ok('create');
    const before = new Set(readdirSync(state));
    crash('before-marker', 'create');
    const residue = readdirSync(state).filter(name => !before.has(name));
    expect(residue).toHaveLength(1);
    expect(residue[0]).toMatch(/^t[0-9a-f]{32}$/);
    const abandoned = join(state, residue[0]!);
    const stat = snapshot(abandoned);
    const created = ok('create');
    expect(ok('inspect', created.workspaceId)).toEqual(created);
    expect(snapshot(abandoned)).toEqual(stat);
  });

  it.each(['before-pointer', 'after-pointer'] as const)(
    'distinguishes %s process death from a successful receipt and permits a subsequent writer', async point => {
      const id = ok('create').workspaceId;
      const old = ok('import', id, fixture(point + '-old', 'old'));
      const next = fixture(point + '-next', 'candidate');
      const volume = openVolumeOperator({ stateDirectory: state, brokerExecutable: killBroker + '-' + point }).bind(id);
      await expect(volume.importLocal(next)).rejects.toThrow(/^workspace-volume-publication-unknown$/);
      const independent = readExport(id, point + '-observed');
      const vol = join(state, id);
      const candidates = readdirSync(vol).filter(name => /^g[0-9a-f]{32}$/.test(name) && name !== 'g' + old.generation);
      expect(candidates).toHaveLength(1);
      expect(readFileSync(join(vol, candidates[0]!, 'canary'), 'utf8')).toBe('candidate');
      if (point === 'before-pointer') expect(independent).toEqual({ info: old, body: 'old' });
      else expect(independent).toEqual({ info: { workspaceId: id, generation: candidates[0]!.slice(1) }, body: 'candidate' });
      const newer = ok('import', id, fixture(point + '-later', 'later'));
      if (point === 'before-pointer') expect(readdirSync(vol)).not.toContain(candidates[0]);
      expect(readExport(id, point + '-out')).toEqual({ info: newer, body: 'later' });
    },
  );

  it('holds a kernel writer lease until abort, death, or publication and rejects replaced source', async () => {
    const id = ok('create').workspaceId;
    const old = ok('import', id, fixture('a3', 'old'));
    const inbound = fixture('a4', 'new');
    const stage = await startStage(id, inbound);
    try {
      bad('workspace-volume-busy', 'import', id, inbound);
      expect(ok('inspect', id)).toEqual(old);
      renameSync(inbound, join(root, 'held-original'));
      fixture('a4', 'replacement-host');
      stage.child.stdin.end('publish\n');
      expect(await stage.closed).toEqual([1, null]);
      expect(ok('inspect', id)).toEqual(old);
      expect(readExport(id, 'out-race-old').body).toBe('old');
    } finally { stage.lines.close(); if (stage.child.exitCode === null) stage.child.kill('SIGKILL'); }
    const doomed = await startStage(id, inbound);
    const abandonedStage = join(state, id, 't' + doomed.generation);
    try {
      doomed.child.kill('SIGKILL');
      expect(await doomed.closed).toEqual([null, 'SIGKILL']);
      expect(ok('inspect', id)).toEqual(old);
      expect(readFileSync(join(abandonedStage, 'canary'), 'utf8')).toBe('replacement-host');
      expect(readExport(id, 'out-doomed-stage')).toEqual({ info: old, body: 'old' });
    } finally { doomed.lines.close(); if (doomed.child.exitCode === null && !doomed.child.signalCode) doomed.child.kill('SIGKILL'); }
    const next = await startStage(id, inbound);
    try {
      expect(readdirSync(join(state, id))).not.toContain('t' + doomed.generation);
      next.child.stdin.end('publish\n');
      expect(await next.closed).toEqual([0, null]);
    } finally { next.lines.close(); if (next.child.exitCode === null) next.child.kill('SIGKILL'); }
    expect(readExport(id, 'out-takeover').body).toBe('replacement-host');
  });
});
