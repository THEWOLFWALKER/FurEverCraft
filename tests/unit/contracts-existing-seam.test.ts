import { expect, it } from 'vitest';
import { ManualClock } from '../../src/contracts/index.js';
import { ActionGateway } from '../../src/execution/action-gateway.js';
import { createSimulatedBodyAdapter } from '../../src/fixtures/body-adapter.js';
import { SQLiteStore } from '../../src/persistence/store.js';
import type { BodyAdapter, MotionPlan } from '../../src/motor/contracts.js';

it.each(['bodyEpoch', 'accountId', 'connectionEpoch', 'dimension', 'serverProfileId', 'worldGenerationId', 'canceled', 'current'])('fences a fixture motion receipt against %s through the existing execution ledger', async field => {
  const clock = new ManualClock();
  let context = { serverProfileId: 'fixture', accountId: 'test', worldGenerationId: 'world', dimension: 'overworld', connectionEpoch: '1', bodyEpoch: '1' };
  const body: BodyAdapter = createSimulatedBodyAdapter(context, clock);
  const frame = await body.observe();
  const plan: MotionPlan = { context: frame.context, observationRef: frame.revision, commandId: 'cmd', leaseId: 'lease', ownerToken: 'exec', issuedAt: clock.now(), deadline: clock.now() + 100, maxAge: 100, intent: { kind: 'stop' } };
  const store = new SQLiteStore(':memory:');
  try {
    store.saveExecution({ executionId: 'exec', proposalId: 'p', proposalHash: 'h', goalId: 'g', skillId: 'navigate_to', skillVersion: '1', status: 'running', context });
    const gateway = new ActionGateway(store, () => context);
    gateway.prepareEffect({ effectId: 'e', executionId: 'exec', intent: plan, logicalActionId: 'motion', actionOrdinal: 0 });
    expect(gateway.markDispatched('e', { commandId: plan.commandId }).status).toBe('applied');
    const receipt = await body.submit(plan);
    expect(receipt).toMatchObject({ commandId: 'cmd', accepted: true });
    if (field === 'canceled') store.updateExecutionStatus('exec', 'canceled');
    else if (field !== 'current') context = { ...context, [field]: 'changed' };
    const outcome = gateway.settleEffect('e', 'confirmed', { receipt, observed: (await body.observe()).revision });
    expect(outcome.status).toBe(field === 'current' ? 'applied' : 'invalid');
    expect(store.listEffects()).toMatchObject([{ status: field === 'current' ? 'confirmed' : 'may-have-dispatched', context: frame.context, intent: { commandId: 'cmd', observationRef: frame.revision } }]);
  } finally { store.close(); }
});
