import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openVolumeOperator } from '../../src/adapters/workspace/volume.js';
import { createWorkerLeaseAuthority } from '../../src/adapters/workspace/broker-protocol.js';
import { createPinnedVolumeReader } from '../../src/adapters/workspace/pinned-volume.js';

const payload = Buffer.from([0, 0x9c, 0x0a, 0x0d, 0xff]);
const nextPayload = Buffer.from('second generation');
const ownerId = 'a'.repeat(32);
const operationId = 'b'.repeat(32);

describe('B1→B2 one-shot read pin with a real native operator', () => {
  let root: string, stateDirectory: string, brokerExecutable: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'fec-pin-'));
    stateDirectory = join(root, 'state');
    brokerExecutable = join(root, 'broker');
    const build = spawnSync('cc', ['-std=c17', '-O2', '-Wall', '-Wextra', '-Werror',
      'native/harness/linux/managed-volume.c', '-o', brokerExecutable], { encoding: 'utf8', timeout: 5000 });
    expect(build.status, build.stderr).toBe(0);
  });
  afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });
  async function fixture(name: string) {
    const make = (label: string, content: Buffer) => {
      const dir = join(root, `${name}-${label}`);
      mkdirSync(dir, { mode: 0o700 });
      mkdirSync(join(dir, 'nested'));
      writeFileSync(join(dir, 'nested', 'entry'), content);
      writeFileSync(join(dir, 'large'), Buffer.alloc(65537));
      return dir;
    };
    const binding = { stateDirectory, brokerExecutable };
    const host = openVolumeOperator(binding);
    const a = host.bind((await host.create()).workspaceId);
    const b = host.bind((await host.create()).workspaceId);
    const old = await a.importLocal(make('old', payload));
    const sibling = await b.importLocal(make('sibling', Buffer.from('sibling-only')));
    const inbound = make('new', nextPayload);
    let scope = { ...old, ownerId, grantEpoch: 1 };
    let now = 1000;
    const leases = createWorkerLeaseAuthority({ current: id => id === sibling.workspaceId ? { ...sibling, ownerId, grantEpoch: 1 } : scope, now: () => now });
    const issue = () => leases.issue({ ...scope, operationId, deadline: 1600 });
    return { a, b, old, sibling, inbound, leases, issue, reader: createPinnedVolumeReader(binding, leases).bind(old.workspaceId),
      setNow: (at: number) => { now = at; }, setEpoch: (grantEpoch: number) => { scope = { ...scope, grantEpoch }; },
      setOwner: (id: string) => { scope = { ...scope, ownerId: id }; } };
  }

  it('pins committed bytes, blocks same-inode import and lets a sibling import independently', async () => {
    const f = await fixture('normal');
    const pin = await f.reader.open(f.issue(), 'nested/entry');
    try {
      expect(pin.identity).toEqual(f.old);
      expect(Object.isFrozen(pin.identity)).toBe(true);
      await expect(f.a.importLocal(f.inbound)).rejects.toThrow(/^workspace-volume-busy$/);
      await expect(f.a.inspect()).resolves.toEqual(f.old);
      await expect(f.b.importLocal(f.inbound)).resolves.not.toEqual(f.sibling);
      const exportDir = join(root, 'normal-independent-export');
      await expect(f.a.exportLocal(exportDir)).resolves.toEqual(f.old);
      expect(await pin.read()).toEqual(readFileSync(join(exportDir, 'nested/entry')));
      await expect(pin.read()).rejects.toThrow(/^workspace-volume-pin-closed$/);
    } finally { await pin.close(); }
    const current = await f.a.importLocal(f.inbound);
    expect(current.generation).not.toBe(f.old.generation);
    await expect(f.reader.open(f.issue(), 'nested/entry')).rejects.toThrow(/^workspace-volume-pin-stale$/);
  });

  it('rejects forged, cross-workspace, expired, revoked and changed owner/epoch leases', async () => {
    const f = await fixture('leases');
    await expect(f.reader.open({ ...f.issue() }, 'nested/entry')).rejects.toThrow(/^worker-lease-invalid$/);
    await expect(f.reader.open(f.leases.issue({ ...f.sibling, ownerId, grantEpoch: 1, operationId, deadline: 1600 }), 'nested/entry'))
      .rejects.toThrow(/^worker-lease-stale$/);
    const formerOwner = f.issue();
    f.setOwner('e'.repeat(32));
    await expect(f.reader.open(formerOwner, 'nested/entry')).rejects.toThrow(/^worker-lease-stale$/);
    f.setOwner(ownerId);
    const revoked = f.issue();
    f.leases.revoke(revoked);
    await expect(f.reader.open(revoked, 'nested/entry')).rejects.toThrow(/^worker-lease-invalid$/);
    const expired = f.issue();
    f.setNow(1600);
    await expect(f.reader.open(expired, 'nested/entry')).rejects.toThrow(/^worker-lease-expired$/);
    f.setNow(1000);
    const active = f.issue();
    const pin = await f.reader.open(active, 'nested/entry');
    f.setEpoch(2);
    await expect(pin.read()).rejects.toThrow(/^worker-lease-stale$/);
    await pin.close();
    const cancelled = f.issue();
    const next = await f.reader.open(cancelled, 'nested/entry');
    f.leases.revoke(cancelled);
    await expect(next.read()).rejects.toThrow(/^worker-lease-invalid$/);
    await next.close();
    const timedOut = await f.reader.open(f.issue(), 'nested/entry');
    f.setNow(1600);
    await expect(timedOut.read()).rejects.toThrow(/^worker-lease-expired$/);
    await timedOut.close();
    f.setNow(1000);
    const explicitlyClosed = await f.reader.open(f.issue(), 'nested/entry');
    await explicitlyClosed.close();
    await expect(explicitlyClosed.read()).rejects.toThrow(/^workspace-volume-pin-closed$/);
  });

  it('rejects escapes, aliases and over-budget files rather than widening the pin', async () => {
    const f = await fixture('paths');
    for (const path of ['/etc/passwd', '../current', 'nested//entry', 'nested/../../entry', 'nested/./entry']) {
      await expect(f.reader.open(f.issue(), path)).rejects.toThrow(/^workspace-volume-unsafe-path$/);
    }
    const dir = join(stateDirectory, f.old.workspaceId, 'g' + f.old.generation);
    const synthetic = join(root, 'pin-host-canary');
    writeFileSync(synthetic, 'host-only');
    symlinkSync(synthetic, join(dir, 'link'));
    await expect(f.reader.open(f.issue(), 'link')).rejects.toThrow(/^workspace-volume-unsafe-entry$/);
    await expect(f.reader.open(f.issue(), 'large')).rejects.toThrow(/^workspace-volume-quota$/);
    expect(readFileSync(synthetic, 'utf8')).toBe('host-only');
  });

  it('does not disclose a pinned file after the bound volume name is replaced', async () => {
    const f = await fixture('rebind');
    const before = join(stateDirectory, f.old.workspaceId);
    const moved = before + '-moved';
    const sibling = join(stateDirectory, f.sibling.workspaceId);
    const pin = await f.reader.open(f.issue(), 'nested/entry');
    renameSync(before, moved);
    renameSync(sibling, before);
    try {
      await expect(pin.read()).rejects.toThrow(/^workspace-volume-source-changed$/);
    } finally {
      await pin.close();
      renameSync(before, sibling);
      renameSync(moved, before);
    }
    await expect(f.a.inspect()).resolves.toEqual(f.old);
  });

  it('lets the native idle deadline release the lock even if no read request arrives', async () => {
    const f = await fixture('native-timeout');
    const { workspaceId, generation } = f.old;
    const child = spawn(brokerExecutable, ['pin-read', stateDirectory, workspaceId, generation, 'nested/entry', '500'],
      { stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env: {} });
    const stopped = once(child, 'close');
    const lines = createInterface({ input: child.stdout });
    let error = '';
    child.stderr.on('data', (data: Buffer) => { error += data.toString(); });
    try {
      const first = await lines[Symbol.asyncIterator]().next();
      expect(first.value && JSON.parse(first.value)).toEqual({ state: 'pinned', ...f.old });
      expect(await stopped).toEqual([1, null]);
      expect(error.trim()).toBe('workspace-volume-pin-aborted');
      await expect(f.a.inspect()).resolves.toEqual(f.old);
      await expect(f.a.importLocal(f.inbound)).resolves.not.toEqual(f.old);
    } finally {
      lines.close();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await stopped;
    }
  });

  it('preserves the generation until a killed native pin releases the real inode lock', async () => {
    const f = await fixture('kill');
    const { workspaceId, generation } = f.old;
    const child = spawn(brokerExecutable, ['pin-read', stateDirectory, workspaceId, generation, 'nested/entry', '5000'],
      { stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env: {} });
    const stopped = once(child, 'close');
    const lines = createInterface({ input: child.stdout });
    try {
      const first = await lines[Symbol.asyncIterator]().next();
      expect(first.value && JSON.parse(first.value)).toEqual({ state: 'pinned', ...f.old });
      await expect(f.a.importLocal(f.inbound)).rejects.toThrow(/^workspace-volume-busy$/);
      const oldPath = join(stateDirectory, workspaceId, 'g' + generation, 'nested/entry');
      expect(readFileSync(oldPath)).toEqual(payload);
      child.kill('SIGKILL');
      expect(await stopped).toEqual([null, 'SIGKILL']);
      await expect(f.a.inspect()).resolves.toEqual(f.old);
      const latest = await f.a.importLocal(f.inbound);
      expect(latest.generation).not.toBe(generation);
      await f.a.importLocal(f.inbound); // next writer reclaims retired generation
      expect(existsSync(oldPath)).toBe(false);
    } finally {
      lines.close();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await stopped;
    }
  });
});
