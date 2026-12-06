import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, linkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { RuntimeOwnershipLock } from '../../src/execution/ownership.js';
import { createRuntime } from '../../src/execution/factory.js';
import { runDemo, runDoctorCommand } from '../../src/cli/main.js';
import { SQLiteStore } from '../../src/persistence/store.js';

const directories: string[] = [];
function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'db-identity-')));
  directories.push(root);
  const dir = join(root, 'actual');
  mkdirSync(dir);
  const alias = join(root, 'alias');
  symlinkSync(dir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  return { root, dir, alias, file: join(dir, 'runtime.sqlite'), spelling: join(alias, 'runtime.sqlite') };
}
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('storage owner path identity (read-only path probes)', () => {
  it('agrees for existing and absent leaves through an existing directory alias', () => {
    const { file, spelling } = fixture();
    for (const exists of [false, true]) {
      if (exists) writeFileSync(file, 'synthetic file identity only');
      const direct = new RuntimeOwnershipLock(file);
      expect(new RuntimeOwnershipLock(spelling).lockPath).toBe(direct.lockPath);
      expect(new RuntimeOwnershipLock(relative(process.cwd(), file)).lockPath).toBe(direct.lockPath);
      expect(existsSync(direct.lockPath)).toBe(false);
    }
  });

  it.skipIf(process.platform === 'win32')('resolves an existing leaf alias and refuses one with no destination', () => {
    const { root, file } = fixture();
    const spelling = join(root, 'file-link');
    const dangling = join(root, 'dangling');
    writeFileSync(file, 'identity only');
    symlinkSync(file, spelling, 'file');
    symlinkSync(join(root, 'absent'), dangling, 'file');
    expect(new RuntimeOwnershipLock(spelling).lockPath).toBe(new RuntimeOwnershipLock(file).lockPath);
    expect(() => new RuntimeOwnershipLock(dangling)).toThrow('runtime-database-path-unresolved');
  });

  it('refuses a non-file, missing parent, multiply linked file, and the memory sentinel', () => {
    const { dir, root, file } = fixture();
    writeFileSync(file, 'identity only');
    linkSync(file, join(root, 'other-link'));
    for (const input of [dir, join(dir, 'missing', 'db'), file, ':memory:', '', `${file} `]) {
      expect(() => new RuntimeOwnershipLock(input), input).toThrow('runtime-database-path-unresolved');
    }
  });
});

describe('owner lifecycle', () => {
  it('opens a canonical file, and a readonly doctor does not replace the live owner', async () => {
    const { file, spelling } = fixture();
    const writer = createRuntime({ db: spelling });
    try {
      expect(writer.store.db.name).toBe(file);
      const before = readFileSync(writer.ownership!.lockPath, 'utf8');
      const contender = new RuntimeOwnershipLock(file);
      expect(() => contender.acquire()).toThrow('runtime-control-owned');
      expect(contender.release()).toBe(false);
      expect(runDoctorCommand({ db: spelling })).toMatchObject({ store: { state: 'available', durable: true } });
      expect(readFileSync(writer.ownership!.lockPath, 'utf8')).toBe(before);
    } finally { await writer.close(); }
    expect(existsSync(`${file}.owner.lock`)).toBe(false);
    const reopened = createRuntime({ db: file });
    try { expect(reopened.ownership?.held).toBe(true); } finally { await reopened.close(); }
  });

  it('keeps low-level store parent creation and only admits matching injected paths', async () => {
    const { dir, file, spelling } = fixture();
    const nested = new SQLiteStore(join(dir, 'create-parent', 'db.sqlite'));
    nested.close();
    expect(existsSync(join(dir, 'create-parent', 'db.sqlite'))).toBe(true);
    const injected = new SQLiteStore(spelling);
    const readonly = new SQLiteStore(spelling, { readonly: true });
    try {
      expect(() => createRuntime({ store: readonly })).toThrow('runtime-store-readonly');
      expect(existsSync(`${file}.owner.lock`)).toBe(false);
      expect(() => createRuntime({ store: injected, db: join(dir, 'other.sqlite') })).toThrow('runtime-store-path-mismatch');
      const runtime = createRuntime({ store: injected, db: file });
      try { expect(runtime.ownership?.databasePath).toBe(file); } finally { await runtime.close(); }
    } finally { readonly.close(); injected.close(); }
  });

  it('does not silently create a file for an explicit memory recovery demo', async () => {
    await expect(runDemo(':memory:', 'crash-recovery')).rejects.toThrow('demo-crash-recovery-requires-file');
  });

  it('does not create a missing file for doctor; independent memory runtimes are unowned', async () => {
    const { file, spelling } = fixture();
    expect(runDoctorCommand({ db: spelling })).toMatchObject({ store: { state: 'unavailable', reason: 'store-not-found' } });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.owner.lock`)).toBe(false);
    const first = createRuntime();
    const second = createRuntime({ db: ':memory:' });
    try {
      expect(first.ownership).toBeUndefined();
      expect(second.ownership).toBeUndefined();
      expect(first.store.db).not.toBe(second.store.db);
    } finally { await first.close(); await second.close(); }
  });
});
