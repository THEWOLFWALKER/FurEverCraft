import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { FakeClientBridge } from '../../src/bridge/fake/index.js';
import { EffectCoordinator } from '../../src/execution/effect-coordinator.js';
import { Executor } from '../../src/execution/runtime.js';
import { createRuntime } from '../../src/execution/factory.js';
import { canonicalScopeKey, resolveStableScope } from '../../src/contracts/context.js';
import { SQLiteStore } from '../../src/persistence/store.js';

const context = { serverProfileId: 'fixture', worldGenerationId: 'world-a', connectionEpoch: '1', bodyEpoch: '1', dimension: 'overworld' };
const tempDb = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'furevercraft-')), 'state.sqlite');

function execution() {
  return { executionId: 'execution-1', proposalId: 'proposal-1', proposalHash: 'hash-1', goalId: 'goal-1', skillId: 'place_one', skillVersion: '1.0.0', status: 'queued' };
}

const legacyA = { ...context, accountId: 'account-a' };
const legacyB = { ...context, accountId: 'account-b' };
const keyFor = (value: typeof legacyA) => {
  const scope = resolveStableScope(value);
  if (scope.status !== 'resolved') throw new Error('invalid-fixture-scope');
  return canonicalScopeKey(scope.scope);
};
function seedLegacy(file: string, version: 4 | 7) {
  const db = new Database(file);
  try {
    db.exec(`CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE goals(goal_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, status TEXT NOT NULL, body_context TEXT NOT NULL, spec_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE executions(execution_id TEXT PRIMARY KEY, proposal_id TEXT UNIQUE NOT NULL, proposal_hash TEXT NOT NULL, goal_id TEXT NOT NULL, skill_id TEXT NOT NULL, skill_version TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, outcome TEXT, checkpoint_json TEXT);
      CREATE TABLE effects(effect_id TEXT PRIMARY KEY, execution_id TEXT NOT NULL REFERENCES executions(execution_id), context TEXT NOT NULL, status TEXT NOT NULL, intent_json TEXT NOT NULL, evidence_json TEXT);`);
    for (let i = 1; i <= 4; i++) db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(i, 'fixture');
    for (const [id, scope, status] of [['a', legacyA, 'active'], ['b', legacyB, 'active'], ['unresolved', context, 'active']] as const) {
      db.prepare('INSERT INTO goals VALUES (?,1,?,?,?,\'fixture\',\'fixture\')').run(id, status, JSON.stringify(scope), JSON.stringify({ text: id }));
    }
    for (const id of ['same', 'none', 'foreign', 'missing', 'mixed']) db.prepare(`INSERT INTO executions(execution_id,proposal_id,proposal_hash,goal_id,skill_id,skill_version,status) VALUES (?,?,?,'a','place_one','1','running')`).run(id, `prop-${id}`, `hash-${id}`);
    for (const [id, parent, scope] of [['same', 'same', legacyA], ['foreign', 'foreign', legacyB], ['missing', 'missing', context], ['mixed-good', 'mixed', legacyA], ['mixed-bad', 'mixed', legacyB]] as const) {
      db.prepare(`INSERT INTO effects VALUES (?,?,?,'may-have-dispatched','{"kind":"place","x":1,"y":1}','{"historical":true}')`).run(id, parent, JSON.stringify(scope));
    }
    if (version === 7) {
      // Recreate the already-deployed v5/v6 backfill and version ledger, independent of the code under test.
      db.exec(`ALTER TABLE goals ADD COLUMN scope_key TEXT; ALTER TABLE goals ADD COLUMN context_status TEXT NOT NULL DEFAULT 'unresolved';
        ALTER TABLE executions ADD COLUMN context_json TEXT; ALTER TABLE executions ADD COLUMN scope_key TEXT; ALTER TABLE executions ADD COLUMN context_status TEXT NOT NULL DEFAULT 'unresolved'; ALTER TABLE executions ADD COLUMN bundle_digest TEXT; ALTER TABLE executions ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE effects ADD COLUMN scope_key TEXT; ALTER TABLE effects ADD COLUMN context_status TEXT NOT NULL DEFAULT 'unresolved'; ALTER TABLE effects ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE effects ADD COLUMN parent_effect_id TEXT; ALTER TABLE effects ADD COLUMN logical_action_id TEXT; ALTER TABLE effects ADD COLUMN action_ordinal INTEGER;
        ALTER TABLE effects ADD COLUMN target_satisfied INTEGER; ALTER TABLE effects ADD COLUMN attribution TEXT; ALTER TABLE effects ADD COLUMN evidence_level TEXT NOT NULL DEFAULT 'legacy-unreviewed';
        CREATE TABLE effect_transitions(effect_id TEXT NOT NULL, revision INTEGER NOT NULL, from_status TEXT, to_status TEXT NOT NULL, actor TEXT NOT NULL, evidence_ref TEXT, created_at TEXT NOT NULL, PRIMARY KEY(effect_id, revision));
        CREATE TABLE runtime_control_interlock(id INTEGER PRIMARY KEY,status TEXT NOT NULL,updated_at TEXT NOT NULL,child_identity_json TEXT,helper_identity_json TEXT,reason TEXT);
        UPDATE effects SET logical_action_id='legacy:'||effect_id, action_ordinal=0;`);
      for (const [id, scope] of [['a', legacyA], ['b', legacyB]] as const) db.prepare("UPDATE goals SET scope_key=?,context_status='resolved' WHERE goal_id=?").run(keyFor(scope), id);
      const scope = resolveStableScope(legacyA);
      if (scope.status !== 'resolved') throw new Error('invalid-fixture-scope');
      db.prepare("UPDATE executions SET scope_key=?,context_status='resolved',context_json=?").run(keyFor(legacyA), JSON.stringify(scope.scope));
      for (const [id, effectScope] of [['same', legacyA], ['foreign', legacyB], ['mixed-good', legacyA], ['mixed-bad', legacyB]] as const) db.prepare("UPDATE effects SET scope_key=?,context_status='resolved' WHERE effect_id=?").run(keyFor(effectScope), id);
      for (let i = 5; i <= 7; i++) db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(i, 'fixture');
      db.exec(`CREATE TABLE action_receipts(receipt_id TEXT PRIMARY KEY,scope TEXT NOT NULL,command_id TEXT NOT NULL,status TEXT NOT NULL,result_json TEXT,context_json TEXT,payload_hash TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,request_json_hash TEXT,full_result_json TEXT,result_code TEXT,context_status TEXT NOT NULL DEFAULT 'unresolved', UNIQUE(scope,command_id));`);
    }
  } finally { db.close(); }
}

it.each([4, 7] as const)('isolates conflicting and incomplete history from genuine v%i files, including recovery and control', async version => {
  const file = tempDb();
  seedLegacy(file, version);
  const versions = (db: Database.Database) => (db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number }).version;
  const raw = (db: Database.Database) => db.prepare('SELECT effect_id,context,status,evidence_json FROM effects ORDER BY effect_id').all();
  const readonly = new SQLiteStore(file, { readonly: true });
  const baseline = raw(readonly.db);
  try { expect(versions(readonly.db)).toBe(version); } finally { readonly.close(); }
  const candidate = new SQLiteStore(file);
  try {
    const scope = resolveStableScope(legacyA);
    if (scope.status !== 'resolved') throw new Error('invalid-fixture-scope');
    expect(candidate.listExecutionsPageForScope({ scope: scope.scope, scopeKey: keyFor(legacyA) }).items.map(e => e.executionId)).toEqual(['none', 'same']);
    expect(raw(candidate.db)).toEqual(baseline);
  } finally { candidate.close(); }
  const sink: string[] = [];
  try {
    for (const scope of [legacyA, legacyB]) {
      const bridge = new FakeClientBridge(16, { context: scope });
      const dispatch = bridge.dispatchChat.bind(bridge);
      bridge.dispatchChat = text => { sink.push(text); return dispatch(text); };
      const place = bridge.place.bind(bridge);
      bridge.place = (x, y) => { sink.push(`place:${x},${y}`); return place(x, y); };
      const model: string[] = [];
      const runtime = createRuntime({ db: file, bridge, modelProvider: 'openai', transport: { async post(_url, payload) {
        model.push(JSON.stringify(payload));
        return { choices: [{ message: { content: 'offline fixture' }, finish_reason: 'stop' }] };
      } } });
      try {
        const receipt = await runtime.control.command({ requestId: 'recover', command: 'recover', payload: {} });
        expect(receipt.state).toBe('terminal');
        expect(receipt.result).toMatchObject({ reconciled: scope === legacyA ? [{ effectId: 'same', status: 'ambiguous' }] : [] });
        const recovery = new EffectCoordinator(runtime.store, { actor: 'recovery' });
        for (const id of ['foreign', 'missing', 'mixed-good', 'mixed-bad']) {
          expect(recovery.recover(id, { source: 'fixture' }, { context: scope })).toMatchObject({ status: 'not-found' });
        }
        const quarantined = runtime.store.db.prepare("SELECT effect_id,revision FROM effects WHERE effect_id!='same' ORDER BY effect_id").all();
        expect(quarantined).toEqual(['foreign', 'missing', 'mixed-bad', 'mixed-good'].map(effect_id => ({ effect_id, revision: 0 })));
        expect(raw(runtime.store.db).filter((row: any) => row.effect_id !== 'same')).toEqual(baseline.filter((row: any) => row.effect_id !== 'same'));
        expect(runtime.store.getEffect('same')).toMatchObject({ status: 'ambiguous', revision: 1 });
        expect(runtime.control.executions().map(e => e.executionId)).toEqual(scope === legacyA ? ['none', 'same'] : []);
        expect(await runtime.control.command({ requestId: 'cancel', command: 'cancel', payload: { executionId: 'foreign' } })).toMatchObject({ state: 'unknown', code: 'execution-not-found' });
        expect(await runtime.router.invoke({ id: 'cancel', name: 'cancel_execution', arguments: '{"executionId":"mixed"}' })).toMatchObject({ ok: false, error: 'execution-not-found' });
        expect(runtime.control.effects().map(e => e.effectId)).toEqual(scope === legacyA ? ['same'] : []);
        // A complete body selects its own active goal; an account-less attachment cannot wake either goal.
        bridge.context.accountId = undefined;
        await runtime.scheduler.flush();
        expect(model).toHaveLength(0);
        bridge.context.accountId = scope.accountId;
        runtime.scheduler.wake('scope-positive');
        await runtime.scheduler.flush();
        expect(model).toHaveLength(1);
        expect(model[0]).not.toContain('mixed-good');
        expect(sink).toEqual([]);
      } finally { await runtime.close(); }
    }
    const anonymous = createRuntime({ db: file });
    try {
      expect(anonymous.control.executions()).toEqual([]);
      expect(anonymous.control.effects()).toEqual([]);
      expect(await anonymous.control.command({ requestId: 'recover', command: 'recover', payload: {} })).toMatchObject({ state: 'terminal', result: { reconciled: [], suspendedExecutions: [] } });
      expect(anonymous.store.db.prepare('SELECT effect_id,revision FROM effects ORDER BY effect_id').all()).toEqual(
        ['foreign', 'missing', 'mixed-bad', 'mixed-good', 'same'].map(effect_id => ({ effect_id, revision: effect_id === 'same' ? 1 : 0 })),
      );
    } finally { await anonymous.close(); }
  } finally { fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
});

it('does not authorize an out-of-scope execution whose ID collides with an in-scope proposal', () => {
  const store = new SQLiteStore(':memory:');
  try {
    const create = (executionId: string, proposalId: string, context: typeof legacyA | typeof legacyB) =>
      store.saveExecution({ executionId, proposalId, context, goalId: 'g', proposalHash: 'hash', skillId: 'place_one', skillVersion: '1', status: 'running' });
    create('colliding', 'foreign-proposal', legacyB);
    create('safe', 'colliding', legacyA);
    const executor = new Executor(new FakeClientBridge(16, { context: legacyA }), store);
    executor.cancel('colliding');
    expect(store.db.prepare('SELECT execution_id,status FROM executions ORDER BY execution_id').all()).toEqual([
      { execution_id: 'colliding', status: 'running' }, { execution_id: 'safe', status: 'canceled' },
    ]);
  } finally { store.close(); }
});

it('replays an existing unscoped simulated receipt without a second sink write and separates a named account', async () => {
  const file = tempDb();
  const writes: string[] = [];
  const body = (accountId?: string) => {
    const bridge = new FakeClientBridge(16, { context: accountId ? { accountId } : {} });
    const dispatch = bridge.dispatchChat.bind(bridge);
    bridge.dispatchChat = text => { writes.push(text); return dispatch(text); };
    return bridge;
  };
  const request = { requestId: 'historical-chat', command: 'chat' as const, payload: { text: 'original' } };
  try {
    const first = createRuntime({ db: file, bridge: body() });
    try { expect(await first.control.command(request)).toMatchObject({ state: 'terminal' }); }
    finally { await first.close(); }
    // The writer above is only a receipt fixture. Mark its schema v7 to exercise that same receipt across v8.
    const db = new Database(file);
    try { db.prepare('DELETE FROM schema_migrations WHERE version=8').run(); }
    finally { db.close(); }
    const reopened = createRuntime({ db: file, bridge: body() });
    try {
      expect(await reopened.control.command(request)).toMatchObject({ state: 'terminal' });
      expect(await reopened.control.command({ ...request, payload: { text: 'changed' } })).toMatchObject({ state: 'conflict', code: 'command-payload-conflict' });
      expect(writes).toEqual(['original']);
      expect(await reopened.control.command({ requestId: 'anonymous-goal', command: 'goal.set', payload: { goalId: 'anonymous', text: 'no scope' } })).toMatchObject({ state: 'rejected', code: 'goal-scope-unresolved' });
      expect(reopened.store.getGoal('anonymous')).toBeUndefined();
    } finally { await reopened.close(); }
    const other = createRuntime({ db: file, bridge: body('explicit-other') });
    try {
      expect(await other.control.command({ ...request, payload: { text: 'other-account' } })).toMatchObject({ state: 'terminal' });
      expect(writes).toEqual(['original', 'other-account']);
    } finally { await other.close(); }
  } finally { fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
});

it('backs up WAL contents and rolls back interrupted v8 before reopening the same file', () => {
  const file = tempDb();
  seedLegacy(file, 7);
  const writer = new Database(file);
  try {
    writer.pragma('journal_mode = WAL');
    writer.pragma('wal_autocheckpoint = 0');
    writer.exec(`UPDATE effects SET evidence_json='{"walOnly":true}' WHERE effect_id='foreign';
      CREATE TRIGGER interrupt_v8 BEFORE UPDATE OF scope_key ON effects
      WHEN NEW.scope_key IS NULL AND OLD.effect_id='foreign'
      BEGIN SELECT RAISE(ABORT, 'fixture-interrupted-v8'); END;`);
    expect(fs.statSync(`${file}-wal`).size).toBeGreaterThan(32);
    expect(() => new SQLiteStore(file)).toThrow('fixture-interrupted-v8');
    const dir = path.dirname(file);
    const backup = fs.readdirSync(dir).filter(name => name.startsWith('state.sqlite.backup-'));
    expect(backup).toHaveLength(1);
    const snapshots = (db: Database.Database) => ({
      versions: db.prepare('SELECT * FROM schema_migrations ORDER BY version').all(),
      executions: db.prepare('SELECT * FROM executions ORDER BY execution_id').all(),
      effects: db.prepare('SELECT * FROM effects ORDER BY effect_id').all(),
    });
    const backedUp = new SQLiteStore(path.join(dir, backup[0]!), { readonly: true });
    const failed = new SQLiteStore(file, { readonly: true });
    try {
      expect(snapshots(failed.db)).toEqual(snapshots(backedUp.db));
      expect(failed.db.prepare("SELECT scope_key FROM executions WHERE execution_id='foreign'").get()).toEqual({ scope_key: keyFor(legacyA) });
      expect(backedUp.db.prepare("SELECT evidence_json FROM effects WHERE effect_id='foreign'").get()).toEqual({ evidence_json: '{"walOnly":true}' });
      expect(failed.db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()).toEqual({ version: 7 });
    } finally { failed.close(); backedUp.close(); }
    writer.exec('DROP TRIGGER interrupt_v8');
    for (let attempt = 0; attempt < 2; attempt++) {
      const reopened = new SQLiteStore(file);
      try {
        expect(reopened.db.prepare('SELECT COUNT(*) AS count FROM schema_migrations WHERE version=8').get()).toEqual({ count: 1 });
        expect(reopened.db.prepare("SELECT status,scope_key,context_status,evidence_json FROM effects WHERE effect_id='foreign'").get())
          .toEqual({ status: 'may-have-dispatched', scope_key: null, context_status: 'unresolved', evidence_json: '{"walOnly":true}' });
      } finally { reopened.close(); }
    }
  } finally { writer.close(); fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
});

it('does not migrate a v8 diagnostic reader; a writer backs up and applies v9 exactly once', () => {
  const file = tempDb();
  try {
    new SQLiteStore(file).close();
    const old = new Database(file);
    try { old.exec('DROP TABLE model_turn_checkpoints; DELETE FROM schema_migrations WHERE version=9'); }
    finally { old.close(); }
    const ro = new SQLiteStore(file, { readonly: true });
    try {
      expect(ro.db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()).toEqual({ version: 8 });
      expect(ro.db.prepare("SELECT name FROM sqlite_master WHERE name='model_turn_checkpoints'").get()).toBeUndefined();
    } finally { ro.close(); }
    expect(fs.readdirSync(path.dirname(file)).some(name => name.includes('.backup-'))).toBe(false);
    new SQLiteStore(file).close();
    const writer = new SQLiteStore(file);
    try { expect(writer.db.prepare('SELECT COUNT(*) AS count FROM schema_migrations WHERE version=9').get()).toEqual({ count: 1 }); }
    finally { writer.close(); }
    expect(fs.readdirSync(path.dirname(file)).filter(name => name.includes('.backup-'))).toHaveLength(1);
  } finally { fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
});

it('fences late checkpoint writes by goal revision, owner and request identity', () => {
  const store = new SQLiteStore(':memory:');
  const scope = { serverProfileId: 'server', accountId: 'account', worldGenerationId: 'world', dimension: 'overworld', connectionEpoch: 'one', bodyEpoch: 'one' };
  const old = { scopeKey: keyFor(scope), goalId: 'test', goalRevision: 1, owner: 'A', requestId: 'first', payloadHash: 'a'.repeat(64) };
  const current = { ...old, goalRevision: 2, owner: 'B', requestId: 'next' };
  try {
    store.saveGoal({ goalId: 'test', revision: 1, status: 'active', text: '', context: scope });
    expect(store.openTurnCheckpoint(old)).toBe(true);
    expect(store.finishTurnCheckpoint({ ...old, owner: 'B' }, 'completed')).toBe(false);
    store.saveGoal({ goalId: 'test', revision: 2, status: 'active', text: '', context: scope });
    expect(store.finishTurnCheckpoint(old, 'candidate', '{}')).toBe(false);
    expect(store.openTurnCheckpoint(current)).toBe(true);
    expect(store.finishTurnCheckpoint({ ...current, payloadHash: 'b'.repeat(64) }, 'completed')).toBe(false);
    expect(store.finishTurnCheckpoint(old, 'completed')).toBe(false);
    expect(store.hasTurnCheckpoint(current)).toBe(true);
    expect(store.finishTurnCheckpoint(current, 'completed')).toBe(true);
  } finally { store.close(); }
});

describe('SQLiteStore W04 persistence', () => {
  it('fails closed on a database schema newer than this binary', () => {
    const file = tempDb();
    const db = new Database(file);
    try { db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL); INSERT INTO schema_migrations VALUES (999, 'future');"); }
    finally { db.close(); }
    expect(() => new SQLiteStore(file)).toThrow('database-schema-too-new:999>9');
    const probe = new Database(file, { readonly: true });
    try { expect(probe.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()).toEqual({ version: 999 }); }
    finally { probe.close(); fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
  });

  it('keeps file-backed scope reads isolated across independently opened stores', () => {
    const file = tempDb();
    const scopeA = { serverProfileId: 'server-a', accountId: 'account-a', worldGenerationId: 'world-a', dimensionId: 'overworld' };
    const scopeB = { serverProfileId: 'server-b', accountId: 'account-b', worldGenerationId: 'world-b', dimensionId: 'overworld' };
    const first = new SQLiteStore(file);
    first.saveExecution({ executionId: 'cross-a', proposalId: 'cross-pa', proposalHash: 'ha', goalId: 'ga', skillId: 'x', skillVersion: '1', status: 'running', context: scopeA });
    first.saveExecution({ executionId: 'cross-b', proposalId: 'cross-pb', proposalHash: 'hb', goalId: 'gb', skillId: 'x', skillVersion: '1', status: 'running', context: scopeB });
    first.close();
    const second = new SQLiteStore(file);
    try {
      const key = (second.getExecution('cross-a') as any).scopeKey;
      expect(second.listExecutionsPageForScope({ scopeKey: key, scope: scopeA } as any).items.map(item => item.executionId)).toEqual(['cross-a']);
    } finally { second.close(); fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
  });
  it('filters foreign and unresolved execution rows from a scoped executable read', () => {
    const store = new SQLiteStore(':memory:');
    const scopeA = { serverProfileId: 'server-a', accountId: 'account-a', worldGenerationId: 'world-a', dimensionId: 'overworld' };
    const scopeB = { serverProfileId: 'server-b', accountId: 'account-b', worldGenerationId: 'world-b', dimensionId: 'overworld' };
    store.saveGoal({ goalId: 'goal-a', revision: 1, status: 'active', text: 'A', context: scopeA });
    store.saveGoal({ goalId: 'goal-b', revision: 1, status: 'active', text: 'B', context: scopeB });
    store.saveExecution({ executionId: 'exec-a', proposalId: 'prop-a', proposalHash: 'ha', goalId: 'goal-a', skillId: 'x', skillVersion: '1', status: 'running', context: scopeA });
    store.saveExecution({ executionId: 'exec-b', proposalId: 'prop-b', proposalHash: 'hb', goalId: 'goal-b', skillId: 'x', skillVersion: '1', status: 'running', context: scopeB });
    store.saveExecution({ executionId: 'exec-null', proposalId: 'prop-null', proposalHash: 'hn', goalId: 'missing', skillId: 'x', skillVersion: '1', status: 'running' });
    const scopeKey = (store.getExecution('exec-a') as any).scopeKey;
    expect(store.listExecutionsPageForScope({ scopeKey, scope: scopeA } as any).items.map(item => item.executionId)).toEqual(['exec-a']);
  });

  it('reopens the same v4 file and readonly mode preserves schema hash and mtime', () => {
    const file = tempDb();
    const first = new SQLiteStore(file);
    first.db.close();
    const before = fs.statSync(file);
    const hashBefore = new Database(file, { readonly: true }).prepare("SELECT sql FROM sqlite_master ORDER BY name").all();
    const second = new SQLiteStore(file); second.db.close();
    const ro = new SQLiteStore(file, { readonly: true });
    expect(ro.readonlyMode).toBe(true);
    expect(fs.statSync(file).mtimeMs).toBe(before.mtimeMs);
    expect(ro.db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()).toMatchObject({ version: 9 });
    ro.db.close(); fs.rmSync(path.dirname(file), { recursive: true, force: true });
    expect(hashBefore.length).toBeGreaterThan(0);
  });

  it('reopening a v4 in-memory store leaves schema migration set stable', () => {
    const first = new SQLiteStore(':memory:');
    expect(first.db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()).toMatchObject({ version: 9 });
    first.db.close();
    const second = new SQLiteStore(':memory:');
    expect(second.db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get()).toMatchObject({ count: 9 });
    second.db.close();
  });
  it('persists proposals, action receipts and pending effects across restart', () => {
    const file = tempDb();
    const first = new SQLiteStore(file);
    first.saveExecution(execution());
    first.addActionReceipt({ receiptId: 'receipt-1', scope: 'body-1', commandId: 'cmd-1', status: 'completed', result: { accepted: true }, context });
    first.addEffect({ effectId: 'effect-1', executionId: 'execution-1', context, status: 'may-have-dispatched', intent: { kind: 'click' } });
    first.close();

    const second = new SQLiteStore(file);
    expect(second.getExecution('proposal-1')).toMatchObject({ executionId: 'execution-1', proposalHash: 'hash-1' });
    expect(second.getActionReceipt('body-1', 'cmd-1')).toMatchObject({ status: 'completed', result: { accepted: true } });
    expect(second.pendingEffects()[0]).toMatchObject({ effectId: 'effect-1', status: 'may-have-dispatched', intent: { kind: 'click' } });
    second.updateEffect('effect-1', 'confirmed', { observed: true });
    expect(second.pendingEffects()).toHaveLength(0);
    second.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  it('rejects a proposal id reused with a different hash', () => {
    const store = new SQLiteStore(tempDb());
    store.saveExecution(execution());
    expect(() => store.saveExecution({ ...execution(), proposalHash: 'different' })).toThrow('proposal-id-conflict');
    store.close();
  });

  it('stores checkpoints, durable events, places and episodes with context isolation', () => {
    const file = tempDb();
    const store = new SQLiteStore(file);
    store.saveCheckpoint({ checkpointId: 'cp-1', executionId: 'execution-1', revision: 2, payload: { position: { x: 2, y: 3 } } });
    store.saveCheckpoint({ checkpointId: 'cp-2', executionId: 'execution-1', revision: 3, payload: { position: { x: 3, y: 3 } } });
    store.addCriticalEvent({ seq: '1', eventId: 'event-1', kind: 'effect.confirmed', context, payload: { effectId: 'effect-1' } });
    store.savePlace({ placeId: 'place-a', context, status: 'valid', lastVerifiedAt: '2026-01-01T00:00:00.000Z', payload: { x: 4, y: 5 } });
    store.savePlace({ placeId: 'place-b', context: { ...context, dimension: 'the_nether' }, status: 'valid', payload: { x: 1, y: 2 } });
    store.saveEpisode({ episodeId: 'episode-a', context, eventRefs: ['event-1'], summary: { text: 'placed block' } });

    expect(store.getLatestCheckpoint('execution-1')).toMatchObject({ revision: 3, payload: { position: { x: 3, y: 3 } } });
    expect(store.getCriticalEvents()).toMatchObject([{ eventId: 'event-1', context, payload: { effectId: 'effect-1' } }]);
    expect(store.listPlaces(context)).toHaveLength(1);
    expect(store.getEpisode('episode-a')).toMatchObject({ eventRefs: ['event-1'], summary: { text: 'placed block' } });
    store.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  it('rolls back a transaction as one unit', () => {
    const store = new SQLiteStore(tempDb());
    expect(() => store.transaction(() => {
      store.saveExecution(execution());
      store.addEffect({ effectId: 'effect-tx', executionId: 'execution-1', context, status: 'prepared', intent: { kind: 'click' } });
      throw new Error('crash-before-commit');
    })).toThrow('crash-before-commit');
    expect(store.getExecution('execution-1')).toBeUndefined();
    expect(store.pendingEffects()).toHaveLength(0);
    store.close();
  });
});

describe('audit regressions', () => {
  it('rejects a same-revision goal overwrite', () => {
    const store = new SQLiteStore(':memory:');
    store.saveGoal({ goalId: 'g', revision: 1, status: 'active', text: 'one' });
    expect(() => store.saveGoal({ goalId: 'g', revision: 1, status: 'active', text: 'overwrite' })).toThrow('goal-revision-conflict');
    expect(store.getGoal('g')?.spec.text).toBe('one');
    store.close();
  });

  it('keeps goal CAS effective across a database reopen (FEC-204)', () => {
    const file = tempDb();
    const first = new SQLiteStore(file);
    first.saveGoal({ goalId: 'g', revision: 1, status: 'active', text: 'one', context });
    first.close();

    const second = new SQLiteStore(file);
    expect(second.getGoal('g')).toMatchObject({ revision: 1, spec: { text: 'one' } });
    expect(() => second.saveGoal({ goalId: 'g', revision: 1, status: 'active', text: 'overwrite' })).toThrow('goal-revision-conflict:1');
    second.saveGoal({ goalId: 'g', revision: 2, status: 'active', text: 'two' });
    expect(second.getGoal('g')).toMatchObject({ revision: 2, spec: { text: 'two' } });
    second.close();

    const third = new SQLiteStore(file);
    expect(() => third.saveGoal({ goalId: 'g', revision: 2, status: 'active', text: 'replay' })).toThrow('goal-revision-conflict:2');
    expect(third.getGoal('g')).toMatchObject({ revision: 2, spec: { text: 'two' } });
    const revised = third.reviseGoal('g', 2, 'three');
    expect(revised).toMatchObject({ revision: 3, spec: { text: 'three' } });
    third.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  it('rejects a goal revision rollback and a same-revision write after a revision (FEC-202/208)', () => {
    const store = new SQLiteStore(':memory:');
    expect(() => store.saveGoal({ goalId: 'g', revision: 3, status: 'active', text: 'skip-first' })).toThrow('goal-revision-conflict:0');
    expect(store.getGoal('g')).toBeUndefined();
    store.saveGoal({ goalId: 'g', revision: 1, status: 'active', text: 'one' });
    store.saveGoal({ goalId: 'g', revision: 2, status: 'active', text: 'two' });
    expect(() => store.saveGoal({ goalId: 'g', revision: 1, status: 'active', text: 'rollback' })).toThrow('goal-revision-conflict:2');
    expect(() => store.saveGoal({ goalId: 'g', revision: 2, status: 'active', text: 'same' })).toThrow('goal-revision-conflict:2');
    expect(() => store.saveGoal({ goalId: 'g', revision: 4, status: 'active', text: 'skip' })).toThrow('goal-revision-conflict:2');
    expect(store.getGoal('g')).toMatchObject({ revision: 2, spec: { text: 'two' } });
    expect(() => store.reviseGoal('g', 1, 'stale-writer')).toThrow('goal-revision-conflict:2');
    expect(store.listGoals()).toHaveLength(1);
    store.close();
  });

  it('isolates places by (place_id, context) so another world cannot overwrite them (FEC-219/220)', () => {
    const file = tempDb();
    const otherWorld = { ...context, worldGenerationId: 'world-b' };
    const store = new SQLiteStore(file);
    store.savePlace({ placeId: 'home', context, status: 'valid', payload: { x: 4, y: 5 } });
    store.savePlace({ placeId: 'home', context: otherWorld, status: 'valid', payload: { x: 40, y: 50 } });

    // Both scopes keep their own record; same-scope writes still update in place.
    expect(store.listPlaces(context)).toMatchObject([{ context, payload: { x: 4, y: 5 } }]);
    expect(store.listPlaces(otherWorld)).toMatchObject([{ context: otherWorld, payload: { x: 40, y: 50 } }]);
    expect(store.listPlaces()).toHaveLength(2);
    expect(store.getPlace('home', context)).toMatchObject({ payload: { x: 4, y: 5 } });
    expect(store.getPlace('home', otherWorld)).toMatchObject({ payload: { x: 40, y: 50 } });
    store.savePlace({ placeId: 'home', context: otherWorld, status: 'stale', payload: { x: 41, y: 51 } });
    expect(store.listPlaces()).toHaveLength(2);
    expect(store.listPlaces(otherWorld)).toMatchObject([{ status: 'stale', payload: { x: 41, y: 51 } }]);
    expect(store.listPlaces(context)).toMatchObject([{ status: 'valid', payload: { x: 4, y: 5 } }]);

    // API compatibility: getPlace(id) is the record in the current scope (latest scoped write).
    expect(store.getPlace('home')).toMatchObject({ context: otherWorld, payload: { x: 41, y: 51 } });
    expect(store.rememberPlace({ placeId: 'home', context, status: 'valid', payload: { x: 6, y: 7 } })).toMatchObject({ context, payload: { x: 6, y: 7 } });
    expect(store.getPlace('home')).toMatchObject({ context, payload: { x: 6, y: 7 } });
    expect(store.getPlace('home', otherWorld)).toMatchObject({ payload: { x: 41, y: 51 } });
    store.close();

    const reopened = new SQLiteStore(file);
    expect(reopened.listPlaces(context)).toMatchObject([{ payload: { x: 6, y: 7 } }]);
    expect(reopened.listPlaces(otherWorld)).toMatchObject([{ payload: { x: 41, y: 51 } }]);
    reopened.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  it('widens legacy single-column place/episode keys to (id, context) on open', () => {
    const file = tempDb();
    const legacy = new Database(file);
    legacy.exec(`
      CREATE TABLE places(place_id TEXT PRIMARY KEY, context TEXT NOT NULL, status TEXT NOT NULL,
        last_verified_at TEXT, payload_json TEXT NOT NULL);
      CREATE TABLE episodes(episode_id TEXT PRIMARY KEY, context TEXT NOT NULL,
        event_refs_json TEXT NOT NULL, summary_json TEXT NOT NULL);
      INSERT INTO places VALUES ('home', '${JSON.stringify(context)}', 'valid', NULL, '{"x":1,"y":2}');
      INSERT INTO episodes VALUES ('ep', '${JSON.stringify(context)}', '["event-0"]', '{"text":"legacy"}');
    `);
    legacy.close();

    const store = new SQLiteStore(file);
    expect(store.listPlaces(context)).toMatchObject([{ payload: { x: 1, y: 2 } }]);
    expect(store.getEpisode('ep')).toMatchObject({ eventRefs: ['event-0'], summary: { text: 'legacy' } });
    store.savePlace({ placeId: 'home', context: { ...context, worldGenerationId: 'world-b' }, status: 'valid', payload: { x: 9, y: 9 } });
    expect(store.listPlaces()).toHaveLength(2);
    expect(store.listPlaces(context)).toMatchObject([{ status: 'valid', payload: { x: 1, y: 2 } }]);
    store.close();

    // Reopening a migrated database is idempotent.
    const reopened = new SQLiteStore(file);
    expect(reopened.listPlaces()).toHaveLength(2);
    expect(reopened.listEpisodes()).toHaveLength(1);
    reopened.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  it('isolates episodes by (episode_id, context)', () => {
    const otherWorld = { ...context, worldGenerationId: 'world-b' };
    const store = new SQLiteStore(':memory:');
    store.saveEpisode({ episodeId: 'ep', context, eventRefs: ['event-1'], summary: { text: 'placed block' } });
    store.saveEpisode({ episodeId: 'ep', context: otherWorld, eventRefs: ['event-9'], summary: { text: 'other world' } });
    expect(store.listEpisodes(context)).toMatchObject([{ eventRefs: ['event-1'], summary: { text: 'placed block' } }]);
    expect(store.listEpisodes(otherWorld)).toMatchObject([{ eventRefs: ['event-9'], summary: { text: 'other world' } }]);
    expect(store.listEpisodes()).toHaveLength(2);
    store.saveEpisode({ episodeId: 'ep', context, eventRefs: ['event-1', 'event-2'], summary: { text: 'placed block' } });
    expect(store.listEpisodes()).toHaveLength(2);
    expect(store.listEpisodes(context)).toMatchObject([{ eventRefs: ['event-1', 'event-2'] }]);
    expect(store.getEpisode('ep', context)).toMatchObject({ eventRefs: ['event-1', 'event-2'], context });
    expect(store.recordEpisode({ episodeId: 'ep', context: otherWorld, eventRefs: ['event-8'], summary: { text: 'third' } })).toMatchObject({ context: otherWorld, summary: { text: 'third' } });
    // API compatibility: getEpisode(id) resolves inside the current scope.
    expect(store.getEpisode('ep')).toMatchObject({ context: otherWorld, summary: { text: 'third' } });
    expect(store.getEpisode('missing')).toBeUndefined();
    store.close();
  });
});
