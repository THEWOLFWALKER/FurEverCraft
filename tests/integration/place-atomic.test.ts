import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SQLiteStore } from '../../src/persistence/store.js';

it.each(['update', 'insert'] as const)('rolls back the %s of a place when updating current scope fails', mode => {
  const dir = mkdtempSync(join(tmpdir(), 'fec-place-transaction-'));
  const file = join(dir, 'state.sqlite');
  const store = new SQLiteStore(file);
  const reader = new SQLiteStore(file, { readonly: true });
  try {
    const context = { serverProfileId: 'test', accountId: 'agent', worldGenerationId: 'fixture', dimensionId: 'overworld' };
    const place = { placeId: 'first', context, status: 'known', payload: { x: 1 } };
    store.savePlace(place);
    const saved = () => reader.db.prepare('SELECT place_id, payload_json, revision FROM places ORDER BY place_id').all();
    const scope = () => reader.db.prepare('SELECT key,value FROM memory_scope').all();
    const before = saved();
    const scopeBefore = scope();
    expect(before).toEqual([{ place_id: 'first', payload_json: '{"x":1}', revision: 0 }]);
    expect(scopeBefore).toHaveLength(1);
    store.db.exec(`CREATE TEMP TRIGGER fail_scope BEFORE UPDATE ON memory_scope BEGIN SELECT RAISE(ABORT, 'fixture-scope-failure'); END;`);
    expect(() => store.savePlace({ ...place, placeId: mode === 'insert' ? 'second' : 'first', payload: { x: 2 } })).toThrow('fixture-scope-failure');
    expect(saved()).toEqual(before);
    expect(scope()).toEqual(scopeBefore);
  } finally { reader.close(); store.close(); rmSync(dir, { force: true, recursive: true }); }
});
