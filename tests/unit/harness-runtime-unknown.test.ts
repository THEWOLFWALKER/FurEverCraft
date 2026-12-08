import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarnessRuntime } from '../../src/harness/core/runtime.js';
import { createWorkspace } from '../../src/harness/composition.js';
import { canonicalJson, HarnessStore } from '../../src/harness/storage/operations.js';
import { tempDir } from '../harness/helpers.js';

describe('crash-left operation recovery', () => {
  it('resolves a pending operation to unknown instead of executing it after restart', async () => {
    const stateDir = tempDir('harness-unknown-');
    const { workspaceId } = createWorkspace(stateDir);
    const store = new HarnessStore(join(stateDir, 'harness.sqlite'));
    try {
      store.acquireOwner(workspaceId, 'operator_local', 'boot_unknown');
      store.openSession('sess_unknown', workspaceId, 'operator_local');
      const envelope = { requestId: 'req_pending', command: 'goal.set' as const, payload: { sessionId: 'sess_unknown', text: 'should not run' } };
      store.beginOperation({
        scopeKey: `op:operator_local:${workspaceId}:sess_unknown`,
        requestId: envelope.requestId, workspaceId, operatorId: 'operator_local', sessionId: 'sess_unknown',
        command: envelope.command, requestHash: createHash('sha256').update(canonicalJson({ operatorId: 'operator_local', workspaceId, command: envelope.command, payload: envelope.payload, expectedRevision: null })).digest('hex'),
      });
      const runtime = new HarnessRuntime({ store, workspaceId, operatorId: 'operator_local', bootId: 'boot_unknown' });
      const receipt = await runtime.executeCommand(envelope);
      expect(receipt).toEqual({ requestId: 'req_pending', command: 'goal.set', status: 'unknown', code: 'operation-outcome-unknown', replayed: true });
      expect(store.listGoals('sess_unknown')).toEqual([]);
      expect(store.getOperation(`op:operator_local:${workspaceId}:sess_unknown`, 'req_pending')).toMatchObject({ status: 'unknown', code: 'operation-outcome-unknown' });
      await runtime.close();
    } finally { store.close(); }
  });
});
