import type { ToolRouter } from './router.js';
import type { ClientBridgeCapabilities } from '../bridge/capabilities.js';
import { matchesBridgeScope } from '../bridge/capabilities.js';
import type { MemoryService, MemoryScope } from '../autonomous/memory.js';
import type { SQLiteStore } from '../persistence/store.js';
import { getAttachedBodyAdapter } from '../motor/contracts.js';
import { observationAgeIssue, observationBinding, observationSequence, observationTime } from '../motor/observation-authority.js';
import { leaseContextEpoch } from '../execution/runtime.js';
import { redact } from '../diagnostics/redaction.js';
import { canonicalScopeKey, resolveStableScope } from '../contracts/context.js';
import { McChangeTracker, type McActionFeedback } from './mc-change-summary.js';
import type { PreparedModelContext } from '../providers/session.js';

export type ModelContextProvider = {
  identity(): string;
  /** Non-consuming data-only read for local diagnostics. */
  read(goalId?: string): unknown;
  /** Non-consuming snapshot with a host-local receipt attached to these exact facts. */
  prepare(goalId: string | undefined, sessionKey: string): PreparedModelContext;
};

const textLimit = (value: unknown, limit: number) =>
  typeof value === 'string' ? String(redact(value)).slice(0, limit) : undefined;

/** A small, local snapshot for each request. Tool reads remain the source of detailed evidence. */
export function createModelContextProvider(
  bridge: ClientBridgeCapabilities,
  store: SQLiteStore,
  memory: MemoryService,
  currentScope: () => MemoryScope,
  router: ToolRouter,
  observationAvailable: () => boolean = () => true,
): ModelContextProvider {
  const tracker = new McChangeTracker();
  function prepare(goalId?: string, sessionKey?: string): PreparedModelContext {
    const { dimension, connectionEpoch, bodyEpoch } = bridge.context;
    const identity = leaseContextEpoch(bridge.context);
    let observation: object = { freshness: 'unknown', gap: true };
    let sample: import('../motor/contracts.js').WorldObservation | ReturnType<typeof bridge.snapshot> | undefined;
    let worldSample: import('../motor/contracts.js').WorldObservation | undefined;
    let worldTrusted = false;
    try {
      sample = observationAvailable() ? readSample() : undefined;
      if (worldSample && leaseContextEpoch(worldSample.context) !== leaseContextEpoch(bridge.context)) { worldSample = undefined; sample = undefined; }
      if (worldSample) {
        const body = getAttachedBodyAdapter(bridge);
        const stamp = body ? observationBinding(worldSample, body, bridge.context) : undefined;
        const sequence = observationSequence(worldSample.revision);
        const age = observationAgeIssue(worldSample, observationTime(worldSample));
        worldTrusted = Boolean(stamp && sequence !== undefined && !age && worldSample.freshness === 'current' && !worldSample.gap
          && worldSample.threeDimensional && worldSample.coordinateMapping === 'world-xyz');
      }
      if (sample && leaseContextEpoch(sample.context) === leaseContextEpoch(bridge.context)) {
        const metadata = { source: sample.source, revision: sample.revision, freshness: sample.freshness, gap: sample.gap };
        observation = sample.freshness === 'current' && !sample.gap
          ? { ...metadata, position: 'pose' in sample ? sample.pose : sample.position }
          : metadata;
      }
    } catch { /* A missing observation remains unknown. */ }
    function readSample() {
      const body = getAttachedBodyAdapter(bridge);
      if (!body) return bridge.snapshot();
      // Keep an untrusted/stale frame for status reporting; only a frame carrying the real
      // producer stamp is ever considered. A shallow copy has no WeakMap stamp and is rejected
      // here, before any of its fields can reach the model.
      const raw = body.peek?.();
      if (!raw) return undefined;
      const stamp = observationBinding(raw, body, bridge.context);
      if (!stamp || observationSequence(raw.revision) === undefined) {
        worldSample = undefined;
        return undefined;
      }
      worldSample = raw;
      return raw;
    }
    const scope = currentScope();
    const history = memory.queryPlaces({ scope, limit: 4 });
    const places = history.items.map(place => ({
      id: textLimit(place.placeId, 96),
      verification: place.status,
    }));
    const row = goalId ? store.getGoal(goalId) : undefined;
    const goal = row && matchesBridgeScope(row.context, bridge)
      ? { id: textLimit(row.goal_id, 96), revision: row.revision, status: row.status, text: textLimit(row.spec?.text, 1024) }
      : undefined;
    const actions = recentActions(goalId);
    const summaryPreview = tracker.preview({
      available: observationAvailable(),
      ...(worldSample ? { observation: worldSample } : {}),
      trusted: worldTrusted,
      ...(worldSample ? { sequence: worldSample.revision } : {}),
      // Real ProviderSession identity, not a lease/goal approximation.
      scopeKey: JSON.stringify([sessionKey, identity, goalId, row?.revision]),
      ...(goalId ? { goalId } : {}),
      ...(actions.length ? { actions } : {}),
    });
    return Object.freeze({
      data: {
        version: 1,
        body: { dimension, connectionEpoch, bodyEpoch },
        goal: goal ?? null,
        observation,
        changeSummary: summaryPreview.summary,
        availableSkills: router.availableSkills(),
        historicalPlaceRefs: places,
      },
      confirmDelivery: summaryPreview.confirmDelivery,
    });

    /** Bounded, scoped feedback from the existing execution/effect records. */
    function recentActions(id: string | undefined): McActionFeedback[] {
      try {
        const stable = resolveStableScope(bridge.context);
        if (stable.status !== 'resolved' || !id) return [];
        const read = { scopeKey: canonicalScopeKey(stable.scope), scope: stable.scope };
        const executions = store.listExecutionsPageForGoalForScope(read, id, { limit: 3 }).items;
        return executions.map(item => {
          const effects = store.listEffectsPageForScope(read, { executionId: item.executionId, limit: 4 }).items;
          return {
            executionId: item.executionId,
            skillId: item.skillId,
            status: item.status,
            ...(item.outcome !== undefined ? { outcome: item.outcome } : {}),
            effects: effects.map(effect => ({
              status: effect.status,
              ...(effect.intent && typeof effect.intent === 'object' && Number.isInteger((effect.intent as { x?: unknown }).x)
                && Number.isInteger((effect.intent as { y?: unknown }).y)
                ? { target: {
                  x: (effect.intent as { x: number }).x,
                  y: (effect.intent as { y: number }).y,
                  ...(Number.isInteger((effect.intent as { z?: unknown }).z) ? { z: (effect.intent as { z: number }).z } : {}),
                } }
                : {}),
            })),
          };
        });
      } catch { return []; }
    }
  }
  return {
    identity: () => leaseContextEpoch(bridge.context),
    read: goalId => prepare(goalId).data,
    prepare,
  };
}
