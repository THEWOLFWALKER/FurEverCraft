import { createHash } from 'node:crypto';
import type { StableScope } from '../../../contracts/context.js';
import {
  indexRowIsVisible, stableJson,
  type McKnowledgeIdentitySlot, type McKnowledgeIndexEntry, type McKnowledgeNamespace,
  type McKnowledgeReleaseState, type McKnowledgeScopedIndex,
} from './knowledge-source.js';

export const indexBudgetExceeded = (kind: string): never => { throw new Error(`mc-knowledge-index-budget-exceeded:${kind}`); };
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

/** Trusted staging primitive. The caller supplies bounded, immutable plain data. */
export function stageIdentityPartition(input: {
  release: McKnowledgeReleaseState;
  namespace: McKnowledgeNamespace;
  scope: StableScope;
  maxEntries: number;
  charge: (bytes: number) => void;
}) {
  const { release, namespace, scope } = input;
  const grouped = new Map<string, { slot: McKnowledgeIdentitySlot; key?: string }>();
  let sealed = false;
  return {
    add(row: McKnowledgeIndexEntry) {
      if (sealed) throw new Error('mc-knowledge-index-already-sealed');
      if (!indexRowIsVisible(row, namespace, scope)) return;
      const { entry, source } = row;
      const previous = grouped.get(entry.id);
      if (previous?.slot.state === 'conflict') return;
      if (!previous && grouped.size >= input.maxEntries) indexBudgetExceeded('identities');
      const body = typeof entry.value === 'string' ? entry.value : stableJson(entry.value);
      const key = stableJson([entry.predicate, entry.subject ?? null, entry.scopeKind,
        typeof entry.value, body, source.sourceId, source.version, source.kind, source.verified,
        source.integrity ?? null, source.inherited === true, source.evidence ?? null]);
      if (previous?.slot.state === 'entry') {
        if (previous.key === key) {
          previous.slot = { ...previous.slot, duplicates: previous.slot.duplicates + 1 };
        } else {
          // Never keep a representative, even if the query would match only that candidate.
          grouped.set(entry.id, { slot: { state: 'conflict', id: entry.id } });
        }
      } else {
        // Retained slot/key, ordered array and map references, plus UTF-16 storage allowance.
        input.charge(256 + 2 * (entry.id.length + key.length + body.length));
        const digest = createHash('sha256').update(body, 'utf8').digest('hex');
        grouped.set(entry.id, { slot: { state: 'entry', id: entry.id, row, duplicates: 1, body, digest }, key });
      }
    },
    seal(): McKnowledgeScopedIndex {
      if (sealed) throw new Error('mc-knowledge-index-already-sealed');
      sealed = true;
      const ordered = [...grouped.values()].sort((a, b) => compare(a.slot.id, b.slot.id));
      const generation = createHash('sha256');
      const byId = new Map<string, McKnowledgeIdentitySlot>();
      const slots = ordered.map(({ slot, key }) => {
        generation.update(JSON.stringify([slot.id, slot.state, key ?? null,
          slot.state === 'entry' ? slot.duplicates : null]));
        byId.set(slot.id, Object.freeze(slot));
        return slot;
      });
      grouped.clear();
      return makePartition(release, generation.digest('hex'), slots, byId);
    },
  };
}

function makePartition(release: McKnowledgeReleaseState, generation: string,
  slots: readonly McKnowledgeIdentitySlot[], byId: ReadonlyMap<string, McKnowledgeIdentitySlot>): McKnowledgeScopedIndex {
  const partition: McKnowledgeScopedIndex = {
    releaseId: release.releaseId,
    releaseVersion: release.version,
    generation,
    truncated: false,
    slotCount: slots.length,
    page: ({ position, limit }) => {
      if (!Number.isInteger(limit) || limit < 1 || limit > 64) throw new Error('mc-knowledge-corpus-page-limit-invalid');
      if (!Number.isSafeInteger(position) || position < 0 || position > slots.length) throw new Error('mc-knowledge-corpus-page-position-invalid');
      const entries = slots.slice(position, position + limit);
      const end = position + entries.length;
      const complete = end === slots.length;
      return { entries, complete, ...(!complete ? { nextPosition: end } : {}) };
    },
    lookup: id => byId.get(id),
  };
  return Object.freeze(partition);
}
