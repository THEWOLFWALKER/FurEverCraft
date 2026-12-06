import { afterEach, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { main } from '../../src/cli/main.js';
import * as runtimeFactory from '../../src/execution/factory.js';
import { createRuntime } from '../../src/execution/factory.js';
import { SQLiteStore } from '../../src/persistence/store.js';

const dirs: string[] = [];
function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), 'fec-doctor-db-'));
  dirs.push(dir);
  return join(dir, 'state.sqlite');
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
async function doctor(path: string, global = false) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await main(['node', 'fec', ...(global ? ['--db', path, 'doctor'] : ['doctor', '--db', path])]);
    expect(log).toHaveBeenCalledTimes(1);
    return JSON.parse(log.mock.calls[0]![0]);
  } finally { log.mockRestore(); }
}

it('the no-db CLI outputs a fixed diagnostic stage instead of repeating an assembly exception', async () => {
  const detail = 'honey fern assembly detail';
  const factory = vi.spyOn(runtimeFactory, 'createRuntime').mockImplementation(() => { throw new Error(detail); });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await main(['node', 'fec', 'doctor']);
    expect(log).toHaveBeenCalledTimes(1);
    const text = log.mock.calls[0]![0];
    expect(text).not.toContain(detail);
    expect(JSON.parse(text)).toMatchObject({ status: 'unavailable', warnings: ['runtime:runtime-assembly-failed'], store: { executions: null } });
  } finally { factory.mockRestore(); log.mockRestore(); }
});

it('does not create a missing database or its parent, and reports unknown counts', async () => {
  const db = tempDb();
  const report = await doctor(db, true);
  expect(existsSync(db)).toBe(false);
  expect(readdirSync(dirname(db))).toEqual([]);
  const nested = join(dirname(db), 'missing', 'state.sqlite');
  expect((await doctor(nested)).store.reason).toBe('store-not-found');
  expect(existsSync(dirname(nested))).toBe(false);
  expect(report).toMatchObject({ status: 'unavailable', store: { reason: 'store-not-found', executions: null, effects: null, goals: null },
    knowledge: { releaseCount: null }, recovery: { pendingEffects: null, effectCounts: null } });
});

it('does not diagnose corrupt data as known zero or rewrite the bytes', async () => {
  const db = tempDb();
  const bytes = 'not a SQLite database';
  writeFileSync(db, bytes);
  const report = await doctor(db);
  expect(report).toMatchObject({ status: 'unavailable', store: { health: 'error', executions: null, effects: null, goals: null },
    provider: { state: 'unknown', configured: null }, knowledge: { releaseCount: null }, recovery: { pendingEffects: null, effectCounts: null } });
  expect(readFileSync(db, 'utf8')).toBe(bytes);
});

it('leaves a pending receipt and existing business/schema bytes unchanged and reports real aggregate counts', async () => {
  const db = tempDb();
  const store = new SQLiteStore(db);
  try {
    store.addActionReceipt({ scope: 'fixture-local-db', commandId: 'pending', receiptId: 'fixture-pending', status: 'pending' });
    store.saveExecution({ executionId: 'fixture-execution', proposalId: 'fixture-proposal', proposalHash: 'fixture-hash',
      goalId: 'fixture-goal', skillId: 'observe_ui', skillVersion: '1', status: 'succeeded', context: {
        serverProfileId: 'simulated', worldGenerationId: 'fixture-world', accountId: 'fixture-account', dimension: 'overworld', connectionEpoch: '1', bodyEpoch: '1',
      } });
    for (const status of ['prepared', 'confirmed']) store.addEffect({ effectId: `fixture-${status}`, executionId: 'fixture-execution', status,
      context: { serverProfileId: 'foreign-scope', worldGenerationId: 'foreign-world', accountId: 'foreign-account', dimension: 'overworld' }, intent: { kind: 'fixture-only' } });
  } finally { store.close(); }
  const before = readFileSync(db);
  const report = await doctor(db);
  const readback = new Database(db, { readonly: true, fileMustExist: true });
  try { expect(readback.prepare('SELECT status FROM action_receipts').get()).toEqual({ status: 'pending' }); }
  finally { readback.close(); }
  expect(readFileSync(db).equals(before)).toBe(true);
  expect(readdirSync(dirname(db)).filter(name => name.includes('backup') || name.includes('owner'))).toEqual([]);
  expect(report).toMatchObject({ source: 'database', store: { countScope: 'database', executions: 1, effects: 2, goals: 0 },
    knowledge: { releaseCount: 0 }, recovery: { pendingEffects: 1, effectCounts: { prepared: 1, confirmed: 1 } }, provider: { state: 'unknown', configured: null } });
});

it('reads an already-owned database without changing its lock or claiming live model state', async () => {
  const db = tempDb();
  const runtime = createRuntime({ db });
  try {
    const lock = `${db}.owner.lock`;
    const before = readFileSync(lock);
    const report = await doctor(db);
    expect(report).toMatchObject({ source: 'database', store: { health: 'ok', executions: 0 }, ownership: { state: 'unknown' },
      provider: { state: 'unknown', canonicalPath: null } });
    expect(readFileSync(lock)).toEqual(before);
  } finally { await runtime.close(); }
});

it('does not migrate a valid old/partial schema or mistake unavailable tables for empty tables', async () => {
  const db = tempDb();
  const legacy = new Database(db);
  try { legacy.exec('CREATE TABLE schema_migrations(version INTEGER); INSERT INTO schema_migrations VALUES (1); CREATE TABLE goals(x); INSERT INTO goals VALUES (1)'); }
  finally { legacy.close(); }
  const before = readFileSync(db);
  const report = await doctor(db);
  expect(readFileSync(db).equals(before)).toBe(true);
  expect(report).toMatchObject({ store: { goals: 1, executions: null, effects: null }, knowledge: { releaseCount: null } });
});
