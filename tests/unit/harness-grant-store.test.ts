import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarnessStore } from '../../src/harness/storage/operations.js';
import { createWorkspace } from '../../src/harness/composition.js';
import { tempDir } from '../harness/helpers.js';

const grant = (maxRequests: number) => ({
  grantId: 'grant_store_1', workspaceId: '', sessionId: 'sess_store', endpoint: 'https://models.example.com/v1',
  model: 'm', categories: ['goal', 'message', 'history', 'status'], maxRequests,
  expiresAt: '2099-01-01T00:00:00.000Z', semanticHash: `hash-${maxRequests}`,
});

describe('durable grant reservation', () => {
  it('atomically shares one budget across two database connections and never refunds', () => {
    const stateDir = tempDir('harness-grant-store-');
    const { workspaceId } = createWorkspace(stateDir);
    const path = join(stateDir, 'harness.sqlite');
    const first = new HarnessStore(path);
    const second = new HarnessStore(path);
    try {
      first.acquireOwner(workspaceId, 'operator_local', 'boot_store');
      first.ensureGrant({ ...grant(1), workspaceId });
      expect(first.reserveGrant({ grantId: 'grant_store_1', semanticHash: 'hash-1', workspaceId, sessionId: 'sess_store', bootId: 'boot_store' }))
        .toEqual({ ok: true, used: 1, remaining: 0 });
      // Same signed identity, second connection: no fresh budget, and the failed reserve is not refunded.
      expect(second.reserveGrant({ grantId: 'grant_store_1', semanticHash: 'hash-1', workspaceId, sessionId: 'sess_store', bootId: 'boot_store' }))
        .toEqual({ ok: false, code: 'model-grant-budget' });
      expect(second.reserveGrant({ grantId: 'grant_store_1', semanticHash: 'hash-1', workspaceId, sessionId: 'sess_store', bootId: 'another_boot' }))
        .toEqual({ ok: false, code: 'workspace-owned' });
      expect(first.grantUsage('grant_store_1', 'hash-1')).toEqual({ used: 1, maxRequests: 1 });
    } finally { first.close(); second.close(); }
  });

  it('rejects a widened or otherwise changed config under the same grantId', () => {
    const stateDir = tempDir('harness-grant-store-');
    const { workspaceId } = createWorkspace(stateDir);
    const store = new HarnessStore(join(stateDir, 'harness.sqlite'));
    try {
      store.ensureGrant({ ...grant(1), workspaceId });
      expect(() => store.ensureGrant({ ...grant(2), workspaceId })).toThrow('model-grant-identity-mismatch');
      // A new explicit grant identity starts with its own budget.
      store.ensureGrant({ ...grant(2), grantId: 'grant_store_2', workspaceId });
      expect(store.reserveGrant({ grantId: 'grant_store_2', semanticHash: 'hash-2', workspaceId, sessionId: 'sess_store', bootId: 'boot_store' }))
        .toEqual({ ok: false, code: 'workspace-owned' });
    } finally { store.close(); }
  });
});
