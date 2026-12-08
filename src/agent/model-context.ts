import type { ToolRouter } from './router.js';
import type { ClientBridgeCapabilities } from '../bridge/capabilities.js';
import { matchesBridgeScope } from '../bridge/capabilities.js';
import type { MemoryService, MemoryScope } from '../autonomous/memory.js';
import type { SQLiteStore } from '../persistence/store.js';
import { getAttachedBodyAdapter, currentBodyObservation } from '../motor/contracts.js';
import { leaseContextEpoch } from '../execution/runtime.js';
import { redact } from '../diagnostics/redaction.js';

export type ModelContextProvider = {
  identity(): string;
  read(goalId?: string): unknown;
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
  return {
    identity: () => leaseContextEpoch(bridge.context),
    read(goalId) {
      const { dimension, connectionEpoch, bodyEpoch } = bridge.context;
      let observation: object = { freshness: 'unknown', gap: true };
      try {
        const sample = observationAvailable() ? readSample() : undefined;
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
        const sample = body.peek?.();
        return sample && currentBodyObservation(sample, body, bridge.context) ? sample : undefined;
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
      return {
        version: 1,
        body: { dimension, connectionEpoch, bodyEpoch },
        goal: goal ?? null,
        observation,
        availableSkills: router.availableSkills(),
        historicalPlaceRefs: places,
      };
    },
  };
}
