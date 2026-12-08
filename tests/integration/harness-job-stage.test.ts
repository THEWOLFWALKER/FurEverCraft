import { mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openVolumeOperator } from '../../src/adapters/workspace/volume.js';
import { createWorkerLeaseAuthority } from '../../src/adapters/workspace/broker-protocol.js';
import { createLinuxWorkerAdmission } from '../../src/adapters/workspace/linux-worker.js';
import { createJobStageBridge } from '../../src/adapters/workspace/job-stage.js';

const ownerId = 'a'.repeat(32), operationId = 'b'.repeat(32);
const original = Buffer.from([0, 255, 10, 42]);
const replacement = Buffer.from('changed');
describe('B2 private job stage over independent B1 native operators', () => {
  let root: string, brokerExecutable: string, stateDirectory: string, scratchDirectory: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'fec-job-stage-'));
    brokerExecutable = join(root, 'broker');
    stateDirectory = join(root, 'volumes');
    scratchDirectory = join(root, 'jobs');
    mkdirSync(scratchDirectory, { mode: 0o700 });
    const build = spawnSync('cc', ['-std=c17', '-O2', '-Wall', '-Wextra', '-Werror',
      'native/harness/linux/managed-volume.c', '-o', brokerExecutable], { encoding: 'utf8', timeout: 5000 });
    expect(build.status, build.stderr).toBe(0);
  });
  afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  async function fixture(name: string, authorityProbe?: () => void) {
    const binding = { brokerExecutable, stateDirectory, scratchDirectory };
    const op = openVolumeOperator(binding);
    const src = join(root, name);
    mkdirSync(join(src, 'src'), { recursive: true, mode: 0o700 });
    writeFileSync(join(src, 'src', 'main.dat'), original);
    writeFileSync(join(src, 'obsolete'), 'old');
    const volume = op.bind((await op.create()).workspaceId);
    const identity = await volume.importLocal(src);
    const sibling = await op.create();
    let now = 1000;
    let epoch = 1;
    const auth = createWorkerLeaseAuthority({ now: () => now, current: id => {
      authorityProbe?.();
      return { ...(id === sibling.workspaceId ? sibling : identity), ownerId, grantEpoch: epoch };
    } });
    const issue = (scope = identity, duration = 10000) => auth.issue({ ...scope, ownerId, grantEpoch: epoch, operationId, deadline: now + duration });
    return { src, identity, sibling, volume, auth, issue,
      editor: createJobStageBridge(binding, auth).bind(identity.workspaceId),
      expire: () => { now = 20000; }, reassign: () => { epoch++; } };
  }

  it('operates on real project files, never modifies B1, and labels diff with the old base after another import', async () => {
    const f = await fixture('normal');
    const stage = await f.editor.prepare(f.issue());
    try {
      expect(stage.identity).toEqual(f.identity);
      expect(JSON.stringify(stage)).not.toContain(root);
      expect(Object.keys(stage)).not.toContain('publish');
      expect(await stage.read('src/main.dat')).toEqual(original);
      expect((await stage.list()).map(entry => entry.path)).toEqual(['obsolete', 'src', 'src/main.dat']);
      await stage.mkdir('src/generated');
      await stage.remove('src/generated');
      await stage.write('src/main.dat', replacement);
      await stage.write('src/added.txt', Buffer.from('new'));
      await stage.remove('obsolete');
      expect(await stage.read('src/main.dat')).toEqual(replacement);
      const exported = join(root, 'unmodified');
      await f.volume.exportLocal(exported);
      expect(readFileSync(join(exported, 'src/main.dat'))).toEqual(original);
      expect(readdirSync(join(exported, 'src'))).toEqual(['main.dat']);
      writeFileSync(join(f.src, 'src/main.dat'), 'independent-generation');
      const next = await f.volume.importLocal(f.src);
      const collecting = stage.finish();
      await expect(stage.write('src/late', replacement)).rejects.toThrow(/^worker-stage-closed$/);
      const diff = await collecting;
      expect(diff).toMatchObject({ status: 'pending-verification', base: f.identity, operationId,
        changes: [{ path: 'obsolete', kind: 'removed' }, { path: 'src/added.txt', kind: 'added' }, { path: 'src/main.dat', kind: 'modified' }] });
      expect(diff.base).not.toEqual(next);
      expect(await f.volume.inspect()).toEqual(next);
      const latest = join(root, 'latest');
      await f.volume.exportLocal(latest);
      expect(readFileSync(join(latest, 'src/main.dat'), 'utf8')).toBe('independent-generation');
      expect(readdirSync(scratchDirectory)).toEqual([]);
      await expect(stage.finish()).rejects.toThrow('worker-stage-closed');
    } finally { await stage.close(); }
  });

  it('rejects wrong identity, stale generation, replay and unsafe paths without exposing scratch names', async () => {
    const f = await fixture('identity');
    await expect(f.editor.prepare({ ...f.issue() })).rejects.toThrow(/^worker-lease-invalid$/);
    await expect(f.editor.prepare(f.issue(f.sibling))).rejects.toThrow(/^worker-lease-stale$/);
    const lease = f.issue();
    const stage = await f.editor.prepare(lease);
    try {
      await expect(f.editor.prepare(lease)).rejects.toThrow(/^worker-lease-invalid$/);
      for (const path of [f.src, '../volumes', 'src/../../volumes', 'src//main.dat', './obsolete']) {
        await expect(stage.read(path)).rejects.toThrow(/^worker-stage-unsafe-path$/);
      }
      expect(await stage.read('src/main.dat')).toEqual(original);
    } finally { await stage.close(); }
    await f.volume.importLocal(f.src);
    await expect(f.editor.prepare(f.issue())).rejects.toThrow(/^worker-stage-stale$/);
    expect(readdirSync(scratchDirectory)).toEqual([]);
  });

  it('suppresses late writes/results after revocation, epoch change, or expiry and removes scratch', async () => {
    const f = await fixture('cancel');
    const lease = f.issue();
    const stage = await f.editor.prepare(lease);
    const late = stage.write('src/new', replacement);
    const rejected = expect(late).rejects.toThrow('worker-lease-invalid');
    f.auth.revoke(lease);
    await rejected;
    await expect(stage.finish()).rejects.toThrow(/^worker-stage-closed$/);
    await stage.close();
    expect(readdirSync(scratchDirectory)).toEqual([]);
    const preflight = f.issue();
    const preparing = f.editor.prepare(preflight);
    const failed = expect(preparing).rejects.toThrow(/^worker-lease-invalid$/);
    f.auth.revoke(preflight);
    await failed;
    expect(readdirSync(scratchDirectory)).toEqual([]);
    const stale = await f.editor.prepare(f.issue());
    f.reassign();
    await expect(stale.finish()).rejects.toThrow(/^worker-lease-stale$/);
    await stale.close();
    const expired = await f.editor.prepare(f.issue());
    f.expire();
    await expect(expired.write('src/main.dat', replacement)).rejects.toThrow(/^worker-lease-expired$/);
    await expired.close();
    expect(readdirSync(scratchDirectory)).toEqual([]);
  });

  it.each(['claim', 'initial-deadline', 'revoke-registration', 'after-copy', 'prepare-failure', 'operation', 'finish-after-cleanup'] as const)(
    'redacts authority ENOENT and fails closed at %s', async phase => {
      let armed = false, calls = 0, fired = false;
      const sentinel = join(root, `missing-authority-${phase}`);
      const f = await fixture(`fault-${phase}`, () => {
        if (!armed || fired) return;
        calls++;
        if ((phase === 'claim' && calls === 1) ||
            (phase === 'initial-deadline' && calls === 2) ||
            (phase === 'revoke-registration' && calls === 3) ||
            (phase === 'after-copy' && calls === 4) ||
            (phase === 'prepare-failure' && calls === 4) ||
            phase === 'operation' ||
            (phase === 'finish-after-cleanup' && readdirSync(scratchDirectory).length === 0)) {
          fired = true;
          readFileSync(sentinel);
        }
      });
      if (phase === 'prepare-failure') await f.volume.importLocal(f.src); // Force native stale and then the catch-path fence.
      const lease = f.issue();
      const stage = phase === 'operation' || phase === 'finish-after-cleanup' ? await f.editor.prepare(lease) : undefined;
      try {
        if (stage) await stage.write('src/main.dat', replacement);
        armed = true;
        const rejected = stage ? phase === 'operation' ? stage.read('src/main.dat') : stage.finish() : f.editor.prepare(lease);
        const error = await rejected.then(() => undefined, (failure: unknown) => failure);
        expect(fired).toBe(true);
        expect(error).toBeInstanceOf(Error);
        expect(String(error)).not.toContain(sentinel);
        expect(error).toHaveProperty('message', 'worker-stage-authority-unavailable');
        expect(error).not.toHaveProperty('cause');
        expect(error).not.toHaveProperty('path');
        expect(readdirSync(scratchDirectory)).toEqual([]);
        if (stage) await expect(stage.finish()).rejects.toThrow(/^worker-stage-closed$/);
        await expect(f.editor.prepare(lease)).rejects.toThrow(/^worker-lease-invalid$/);
        await f.volume.importLocal(f.src); // Exclusive real B1 lock must be usable after failure.
      } finally { await stage?.close(); }
    }, 20000);

  it('fails closed on staged path rebinding to a synthetic host directory', async () => {
    const f = await fixture('rebind');
    const stage = await f.editor.prepare(f.issue());
    const tree = join(scratchDirectory, readdirSync(scratchDirectory)[0]!, 'tree');
    const sentinel = join(root, 'outside');
    mkdirSync(sentinel, { mode: 0o700 });
    writeFileSync(join(sentinel, 'main.dat'), original);
    try {
      renameSync(join(tree, 'src'), join(tree, 'src-before'));
      symlinkSync(sentinel, join(tree, 'src'));
      await expect(stage.write('src/main.dat', replacement)).rejects.toThrow(/^worker-stage-io$/);
      expect(readFileSync(join(sentinel, 'main.dat'))).toEqual(original);
      expect(readdirSync(scratchDirectory)).toEqual([]);
    } finally { await stage.close(); }
  });

  it('fills the real stage to the entry cap and rejects one more inode without publishing', async () => {
    const f = await fixture('entry-budget');
    // A single native snapshot starts near the cap; avoid 1000 repeated tree walks in the test.
    for (let i = 0; i < 1020; i++) writeFileSync(join(f.src, 'src', `fixture-${i}`), '');
    const base = await f.volume.importLocal(f.src);
    const auth = createWorkerLeaseAuthority({ now: () => performance.now(), current: () => ({ ...base, ownerId, grantEpoch: 1 }) });
    const bridge = createJobStageBridge({ brokerExecutable, stateDirectory, scratchDirectory }, auth).bind(base.workspaceId);
    const stage = await bridge.prepare(auth.issue({ ...base, ownerId, grantEpoch: 1, operationId, deadline: Math.floor(performance.now()) + 28000 }));
    try {
      expect(await stage.list()).toHaveLength(1023);
      await stage.mkdir('last-entry');
      await expect(stage.write('over-cap', Buffer.alloc(0))).rejects.toThrow(/^worker-stage-quota$/);
      expect((await stage.finish()).changes).toEqual([{ path: 'last-entry', kind: 'added', after: { type: 'directory' } }]);
    } finally { await stage.close(); }
    const exported = join(root, 'entry-budget-export');
    expect(await f.volume.exportLocal(exported)).toEqual(base);
    expect(readdirSync(exported).sort()).toEqual(['obsolete', 'src']);
    expect(readdirSync(scratchDirectory)).toEqual([]);
  }, 45000);

  it('rejects over-budget data and missing files, failing closed with cleanup on operating errors', async () => {
    const f = await fixture('budget');
    const stage = await f.editor.prepare(f.issue());
    await expect(stage.write('src/too-big', Buffer.alloc(8 * 1024 * 1024))).rejects.toThrow(/^worker-stage-quota$/);
    expect(await stage.read('src/main.dat')).toEqual(original);
    await expect(stage.write('absent/child', replacement)).rejects.toThrow(/^worker-stage-io$/);
    await stage.close();
    expect(readdirSync(scratchDirectory)).toEqual([]);
    expect(createLinuxWorkerAdmission(f.auth, { delegatedCgroupConfigured: false }).admit(f.issue()))
      .toEqual({ status: 'isolation-backend-unavailable', reason: 'delegated-cgroup-not-configured', projectSpawned: false });
  });
});
