import { expect, it, vi, describe } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ToolRouter, memoryScopeOf } from '../../src/agent/router.js';
import { FakeClientBridge } from '../../src/bridge/fake/index.js';
import { ManualClock } from '../../src/contracts/index.js';
import { createSimulatedBodyAdapter } from '../../src/fixtures/body-adapter.js';
import { attachBodyAdapter } from '../../src/motor/contracts.js';
import { SQLiteStore } from '../../src/persistence/store.js';
import { MemoryService } from '../../src/autonomous/memory.js';

const remember = { id: 'remember', name: 'remember_place', arguments: '{"placeId":"anchor","payload":{}}' };

describe('remember place goal CAS boundary', () => {
  it.each(['goal-id-only', 'current-goal-id-only', 'revision-only', 'foreign-write-scope', 'unbound'] as const)('fences an observed place write: %s', async mode => {
    const bridge = new FakeClientBridge(12, { context: { accountId: 'observer-a' } }); const adapter = createSimulatedBodyAdapter(bridge.context, new ManualClock()); attachBodyAdapter(bridge, adapter); const store = new SQLiteStore(':memory:'); const scope = memoryScopeOf(bridge.context); const otherScope = { ...scope, accountId: 'observer-b' }; const router = new ToolRouter(bridge, store, undefined, undefined, undefined, undefined, undefined, mode === 'foreign-write-scope' ? { memoryScope: otherScope } : {});
    try { store.saveGoal({ goalId: 'goal', revision: 1, status: 'active', text: 'remember', context: bridge.context }); if (mode === 'goal-id-only') { const observe = adapter.observe.bind(adapter); let entered!: () => void; let resume!: () => void; const atObservation = new Promise<void>(resolve => { entered = resolve; }); const release = new Promise<void>(resolve => { resume = resolve; }); vi.spyOn(adapter, 'observe').mockImplementationOnce(async options => { const observation = await observe(options); entered(); await release; return observation; }); const result = router.invoke(remember, { goalId: 'goal' }); try { await Promise.race([atObservation, result.then(() => { throw new Error('remember finished before observation gate'); })]); expect(store.findPlaceByScope('anchor', scope)).toBeUndefined(); store.reviseGoal('goal', 1, 'revised'); } finally { resume(); } expect(await result).toMatchObject({ ok: false, error: 'goal-revision-conflict' }); } else if (mode === 'revision-only') expect(await router.invoke(remember, { goalRevision: 1 })).toMatchObject({ ok: false, error: 'goal-revision-conflict' }); else if (mode === 'foreign-write-scope') expect(await router.invoke(remember)).toMatchObject({ ok: false, error: 'observation-scope-mismatch' }); else { const binding = mode === 'current-goal-id-only' ? { goalId: 'goal' } : {}; expect(await router.invoke(remember, binding)).toMatchObject({ ok: true, result: { verificationStatus: 'verified' } }); expect(store.findPlaceByScope('anchor', scope)).toMatchObject({ verificationStatus: 'verified' }); } expect(store.findPlaceByScope('anchor', otherScope)).toBeUndefined(); if (mode === 'current-goal-id-only') expect(store.findPlaceByScope('anchor', scope)).toMatchObject({ verificationStatus: 'verified' }); else if (mode !== 'unbound') expect(store.findPlaceByScope('anchor', scope)).toBeUndefined(); expect(adapter.counters.accepted).toBe(0); expect(store.listEffects()).toEqual([]); } finally { store.close(); }
  });

  it('rejects stale no-body model-authored remember before writing', async () => {
    const bridge = new FakeClientBridge(12, { context: { accountId: 'observer-a' } }); const store = new SQLiteStore(':memory:'); const router = new ToolRouter(bridge, store); const scope = memoryScopeOf(bridge.context);
    try { store.saveGoal({ goalId: 'goal', revision: 1, status: 'active', text: 'remember', context: bridge.context }); store.reviseGoal('goal', 1, 'revised'); expect(await router.invoke(remember, { goalId: 'goal', goalRevision: 1 })).toMatchObject({ ok: false, error: 'goal-revision-conflict' }); expect(store.findPlaceByScope('anchor', scope)).toBeUndefined(); } finally { store.close(); }
  });

  it('prevents a stale goal revision across a second SQLite connection', () => {
    const dir = mkdtempSync(join(tmpdir(), 'remember-cas-fixed-')); const db = `${dir}/db.sqlite`; const first = new SQLiteStore(db); const second = new SQLiteStore(db);
    try { first.saveGoal({ goalId: 'g', revision: 1, status: 'active', text: 'one', context: { serverProfileId: 's', accountId: 'a', worldGenerationId: 'w', dimensionId: 'overworld' } }); const memory = new MemoryService(first); const before = second.getGoal('g')!; second.reviseGoal('g', 1, 'second'); expect(() => memory.rememberPlace({ placeId: 'p', context: { serverProfileId: 's', accountId: 'a', worldGenerationId: 'w', dimensionId: 'overworld' }, payload: {}, expectedRevision: before.revision, expectedGoalId: 'g' })).toThrow(/goal-revision-conflict/); expect(first.findPlaceByScope('p', { accountId: 'a' })).toBeUndefined(); } finally { first.close(); second.close(); }
  });
});
