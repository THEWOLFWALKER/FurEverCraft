import { createHash } from 'node:crypto';
import type { WorldObservation } from '../motor/contracts.js';
import { observationInventory } from '../motor/contracts.js';
import { observationSequence } from '../motor/observation-authority.js';

/**
 * MC-specific, bounded goal-relevant change summary for the model context.
 *
 * The caller must have validated the frame against the actual attached producer (producer
 * stamp, active binding, age, clock, canonical sequence). This module never authenticates a
 * shallow copy by trusting its fields: `trusted` is set only after that check.
 *
 * Strict rules:
 *  - only a strict forward sequence produces deltas; same sequence can be re-read, but a
 *    different payload at the same sequence is rejected as non-successor;
 *  - a cell withdrawn from coverage becomes `unknown` (pending observation), never air/free;
 *  - `observed-free` requires both frames to have covered the cell and the current frame to say free;
 *  - no raw account/scope/epoch or durable reason strings leave this module; epochs are hashed aliases,
 *    execution ids are opaque aliases, and status/detail values are bounded enums;
 *  - baseline, pending delivery, and dedupe are partitioned per session/goal/revision/epoch;
 *  - items are marked delivered only after they are actually packed into the returned summary;
 *    truncated items stay pending for the next read;
 *  - the final object is measured as one JSON UTF-8 string and always obeys the hard byte cap.
 *  - no authorization is granted by this summary; the ordinary tools/admission/effect barriers remain.
 */

export type McChangeKind =
  | 'obstacle-inserted'
  | 'cell-observed-free'
  | 'cell-pending-observation'
  | 'inventory-not-increased'
  | 'inventory-increased'
  | 'inventory-unavailable'
  | 'connection-unavailable'
  | 'observation-stale'
  | 'observation-gap'
  | 'observation-untrusted'
  | 'observation-not-successor'
  | 'binding-epoch-changed'
  | 'execution-feedback';

export type McActionFeedback = {
  readonly executionId: string;
  readonly skillId: string;
  readonly status: string;
  readonly outcome?: string;
  readonly effects?: ReadonlyArray<{ readonly status: string; readonly target?: { x: number; y: number; z?: number } }>;
};

export type McChangeItem = {
  readonly kind: McChangeKind;
  readonly source: string;
  readonly epoch: string;
  readonly freshness: string;
  readonly goalRelevant: boolean;
  readonly detail?: string;
  readonly cell?: string;
  readonly from?: string;
  readonly to?: string;
  readonly revisions?: string;
  readonly count?: number;
  readonly previousCount?: number;
  readonly executionId?: string;
  readonly skillId?: string;
  readonly status?: string;
  /** Inventory/action correlation has no trustworthy dispatch/frame ordering. */
  readonly causality?: 'unconfirmed';
};

export type McChangeSummary = {
  readonly version: 1;
  readonly goalId: string | null;
  readonly observationState: 'unknown' | 'observed-empty' | 'observed-changes';
  readonly baseline: 'none' | 'previous' | 'untrusted';
  readonly source: string;
  readonly epoch: string;
  readonly freshness: string;
  readonly gap: boolean;
  readonly revision: string | null;
  readonly items: readonly McChangeItem[];
  readonly omittedDuplicates: number;
  readonly truncated: boolean;
  readonly pointQuery: 'get_state';
  readonly notice: string;
};

export type McChangeInput = {
  readonly observation?: WorldObservation;
  readonly available: boolean;
  /** True only when the caller validated the actual producer stamp/binding/age/sequence. */
  readonly trusted?: boolean;
  readonly sequence?: string;
  /** Isolation key: session identity + goal id + goal revision + epoch alias. */
  readonly scopeKey?: string;
  readonly goalId?: string;
  readonly actions?: readonly McActionFeedback[];
  readonly maxItems?: number;
  readonly maxBytes?: number;
};

export type McChangePreview = {
  readonly summary: McChangeSummary;
  /** Host-local, one-shot confirmation of the exact entries packed by this preview. */
  readonly confirmDelivery: () => void;
};

export const MC_CHANGE_MAX_ITEMS = 8;
export const MC_CHANGE_MAX_BYTES = 2048;
const NEARBY_RADIUS = 2;
const MAX_COMPARED_CELLS = 96;
const MAX_PARTITIONS = 16;
const MAX_PENDING = 64;
const MAX_DELIVERED = 128;

const SAFE_STATUS = new Set(['running', 'verifying', 'succeeded', 'failed', 'canceled', 'prepared', 'may-have-dispatched', 'confirmed', 'partial', 'ambiguous', 'unknown']);
const SAFE_SKILL = new Set(['navigate_to', 'observe_ui', 'send_chat', 'wait_for_condition', 'explore_area', 'gather_blocks', 'return_to_place', 'dig_one', 'place_one', 'look_at', 'collect_nearby']);
const SAFE_OUTCOME = new Set(['confirmed', 'partial', 'ambiguous', 'failed', 'canceled', 'unknown']);

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function alias(prefix: string, value: string): string {
  return prefix + digest(value).slice(0, 12);
}

function rawEpoch(observation: WorldObservation): string {
  const context = observation.context;
  return [context.serverProfileId, context.accountId ?? '', context.worldGenerationId ?? '', context.dimension,
    context.connectionEpoch, context.bodyEpoch].join('|');
}

/** Non-leaking, bounded epoch alias; raw server/account/world ids never leave this module. */
function epochAlias(observation: WorldObservation): string {
  return alias('ep_', rawEpoch(observation) + '|' + (observation.bindingGeneration ?? '') + '|' + observation.source);
}

function bindingOf(observation: WorldObservation): string {
  return `${rawEpoch(observation)}|${observation.bindingGeneration ?? ''}|${observation.source}|${observation.coordinateMapping}`;
}

function sequenceOf(observation: WorldObservation): bigint | undefined {
  return observationSequence(observation.revision);
}

/** Canonical frame digest used only to distinguish a same-sequence re-read from a payload change. */
function frameDigest(observation: WorldObservation): string {
  const cells = [...observation.cells.entries()]
    .map(([key, cell]) => [key, cell.cell, cell.revision, cell.block ?? ''] as const)
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  return digest(JSON.stringify({
    context: observation.context, revision: observation.revision, worldRevision: observation.worldRevision,
    observedAt: observation.observedAt, pose: observation.pose, cells,
    inventory: observation.inventoryEvidence, binding: observation.bindingGeneration,
    source: observation.source, freshness: observation.freshness, gap: observation.gap,
  }));
}

function inventoryOf(observation: WorldObservation): ReturnType<typeof observationInventory> | undefined {
  if (observation.freshness !== 'current' || observation.gap) return undefined;
  return observationInventory(observation);
}

function actionTargets(actions: readonly McActionFeedback[] | undefined): Set<string> {
  const keys = new Set<string>();
  for (const action of actions ?? []) {
    for (const effect of action.effects ?? []) {
      const target = effect.target;
      if (!target || !Number.isInteger(target.x) || !Number.isInteger(target.y) || !Number.isInteger(target.z)) continue;
      keys.add(`${target.x},${target.y},${target.z}`);
    }
  }
  return keys;
}

function nearbyKeys(observation: WorldObservation): string[] {
  const floorX = Math.floor(observation.pose.x);
  const floorY = Math.floor(observation.pose.y);
  const floorZ = Math.floor(observation.pose.z);
  const interesting: string[] = [];
  for (const key of observation.cells.keys()) {
    const [x, y, z] = key.split(',').map(Number) as [number, number, number];
    if (![x, y, z].every(Number.isInteger)) continue;
    if (Math.max(Math.abs(x - floorX), Math.abs(y - floorY), Math.abs(z - floorZ)) > NEARBY_RADIUS) continue;
    interesting.push(key);
  }
  return interesting.sort();
}

function cellLabel(cell: { cell: string; block?: string } | undefined): string {
  return cell ? (cell.block ? `${cell.cell}:${cell.block}` : cell.cell) : 'withdrawn';
}

function safeStatus(value: string): string {
  return SAFE_STATUS.has(value) ? value : 'unknown';
}
function safeOutcome(value: string | undefined): string | undefined {
  return value !== undefined && SAFE_OUTCOME.has(value) ? value : value === undefined ? undefined : 'unknown';
}
function safeSkill(value: string): string {
  return SAFE_SKILL.has(value) ? value : 'unknown';
}
function safeAlias(prefix: string, value: string): string {
  return alias(prefix, value);
}

function stateItem(kind: McChangeKind, observation: WorldObservation | undefined, detail: string): McChangeItem {
  return {
    kind,
    source: observation?.source ?? 'unknown',
    epoch: observation ? epochAlias(observation) : '',
    freshness: observation?.freshness ?? 'unknown',
    goalRelevant: false,
    detail,
  };
}

/** Compare one known/covered cell pair. A withdrawn cell is unknown, not air. */
function compareCell(current: WorldObservation, previous: WorldObservation, key: string, goalRelevant: boolean): McChangeItem | undefined {
  const now = current.cells.get(key);
  const before = previous.cells.get(key);
  if (!now && !before) return undefined;
  if (!before && !now) return undefined;
  const from = before?.cell;
  const to = now ? now.cell : 'unknown';
  const seq = `${sequenceOf(previous) ?? '?'}->${sequenceOf(current) ?? '?'}`;
  const common = {
    source: current.source, epoch: epochAlias(current), freshness: current.freshness, goalRelevant,
    cell: key, from: from ?? 'absent', to, revisions: seq,
  } as const;
  if (!now) return { ...common, kind: 'cell-pending-observation', detail: 'cell-withdrawn' };
  if (from === 'free' && to === 'blocked') return { ...common, kind: 'obstacle-inserted', detail: `free->${cellLabel(now)}` };
  if (from === 'blocked' && to === 'free') return { ...common, kind: 'cell-observed-free', detail: 'blocked->free' };
  if (to === 'unknown') return { ...common, kind: 'cell-pending-observation', detail: `${from ?? 'absent'}->unknown` };
  return undefined;
}

type Partition = {
  baseline?: { observation: WorldObservation; sequence: bigint; digest: string; binding: string };
  pending: Array<{ key: string; item: McChangeItem }>;
  delivered: Set<string>;
  deliveredOrder: string[];
};

export class McChangeTracker {
  private readonly partitions = new Map<string, Partition>();

  private partition(key: string): Partition {
    let part = this.partitions.get(key);
    if (!part) {
      part = { pending: [], delivered: new Set(), deliveredOrder: [] };
      this.partitions.set(key, part);
      if (this.partitions.size > MAX_PARTITIONS) this.partitions.delete(this.partitions.keys().next().value!);
    }
    return part;
  }

  preview(input: McChangeInput): McChangePreview {
    const maxItems = Math.min(Math.max(Math.trunc(input.maxItems ?? MC_CHANGE_MAX_ITEMS), 1), MC_CHANGE_MAX_ITEMS);
    const maxBytes = Math.min(Math.max(Math.trunc(input.maxBytes ?? MC_CHANGE_MAX_BYTES), 256), MC_CHANGE_MAX_BYTES);
    const part = this.partition(input.scopeKey ?? 'default');
    const observation = input.observation;
    const sequence = observation ? sequenceOf(observation) : undefined;
    const current = input.available && input.trusted === true && observation && sequence !== undefined
      && observation.freshness === 'current' && !observation.gap ? observation : undefined;
    const statusItems: McChangeItem[] = [];
    let omittedDuplicates = 0;
    let observationState: McChangeSummary['observationState'] = 'unknown';
    let baseline: McChangeSummary['baseline'] = part.baseline ? 'previous' : 'none';

    const enqueue = (item: McChangeItem, seqKey = '') => {
      const key = [item.kind, item.cell ?? '', item.revisions ?? '', item.from ?? '', item.to ?? '',
        item.count ?? '', item.previousCount ?? '', item.executionId ?? '', item.status ?? '', seqKey].join('|');
      if (part.delivered.has(key) || part.pending.some(pending => pending.key === key)) {
        omittedDuplicates += 1;
        return;
      }
      part.pending.push({ key, item });
      if (part.pending.length > MAX_PENDING) part.pending.shift();
    };

    if (!input.available) {
      statusItems.push(stateItem('connection-unavailable', undefined, 'observation-unavailable'));
    } else if (!observation) {
      statusItems.push(stateItem('connection-unavailable', undefined, 'no-observation-sample'));
    } else if (!current) {
      baseline = 'untrusted';
      if (observation.freshness === 'stale') statusItems.push(stateItem('observation-stale', observation, 'freshness=stale'));
      else if (observation.gap) statusItems.push(stateItem('observation-gap', observation, 'gap=true'));
      else if (input.trusted !== true) statusItems.push(stateItem('observation-untrusted', observation, 'producer-proof-missing'));
      else statusItems.push(stateItem('observation-not-successor', observation, 'sequence-untrusted'));
    } else {
      observationState = 'observed-empty';
      if (!part.baseline) {
        part.baseline = { observation: current, sequence: sequence!, digest: frameDigest(current), binding: bindingOf(current) };
      } else {
        const prior = part.baseline;
        const priorSequence = prior.sequence;
        const nextDigest = frameDigest(current);
        if (sequence! < priorSequence || (sequence! === priorSequence && nextDigest !== prior.digest)) {
          statusItems.push(stateItem('observation-not-successor', current, 'stale-or-replayed-sequence'));
          baseline = 'untrusted';
        } else if (sequence! === priorSequence) {
          // Same frame re-read: keep the existing baseline/pending, do not fabricate a delta.
        } else {
          const binding = bindingOf(current);
          if (binding !== prior.binding) {
            statusItems.push(stateItem('binding-epoch-changed', current, 'epoch-or-binding-changed'));
            part.pending = [];
            part.baseline = { observation: current, sequence: sequence!, digest: nextDigest, binding };
          } else {
            const targets = actionTargets(input.actions);
            const comparison = new Set<string>([...targets]);
            for (const key of [...nearbyKeys(prior.observation), ...nearbyKeys(current)]) {
              comparison.add(key);
              if (comparison.size >= MAX_COMPARED_CELLS) break;
            }
            for (const key of [...comparison].sort()) {
              const change = compareCell(current, prior.observation, key, targets.has(key));
              if (change) enqueue(change, `${priorSequence}->${sequence}`);
            }
            const before = inventoryOf(prior.observation);
            const after = inventoryOf(current);
            const dispatched = (input.actions ?? []).some(action => action.effects?.some(effect =>
              ['may-have-dispatched', 'confirmed', 'partial', 'ambiguous'].includes(effect.status)));
            if (after?.status === 'complete' && before?.status === 'complete') {
              if (after.count < before.count) {
                enqueue({
                  kind: 'inventory-not-increased', source: current.source, epoch: epochAlias(current), freshness: current.freshness,
                  goalRelevant: true, previousCount: before.count, count: after.count, detail: 'inventory-decreased',
                  causality: 'unconfirmed',
                }, `${priorSequence}->${sequence}`);
              } else if (dispatched && after.count === before.count) {
                enqueue({
                  kind: 'inventory-not-increased', source: current.source, epoch: epochAlias(current), freshness: current.freshness,
                  goalRelevant: true, previousCount: before.count, count: after.count,
                  detail: 'inventory-delta-unconfirmed', causality: 'unconfirmed',
                }, `${priorSequence}->${sequence}`);
              } else if (dispatched && after.count > before.count) {
                enqueue({
                  kind: 'inventory-increased', source: current.source, epoch: epochAlias(current), freshness: current.freshness,
                  goalRelevant: true, previousCount: before.count, count: after.count,
                  detail: 'inventory-delta-unconfirmed', causality: 'unconfirmed',
                }, `${priorSequence}->${sequence}`);
              }
            } else if (!after || after.status !== 'complete') {
              enqueue({
                kind: 'inventory-unavailable', source: current.source, epoch: epochAlias(current), freshness: current.freshness,
                goalRelevant: true, detail: `inventory-${after?.status ?? 'missing'}`,
              }, `${priorSequence}->${sequence}`);
            }
            part.baseline = { observation: current, sequence: sequence!, digest: nextDigest, binding };
          }
        }
      }
      // Existing execution/effect records are scoped feedback, never proof of causality or permission.
      for (const action of (input.actions ?? []).slice(0, 3)) {
        enqueue({
          kind: 'execution-feedback', source: current.source, epoch: epochAlias(current), freshness: current.freshness,
          goalRelevant: true, executionId: safeAlias('ex_', action.executionId), skillId: safeSkill(action.skillId),
          status: safeStatus(action.status),
          detail: (action.effects ?? []).map(effect => safeStatus(effect.status)).slice(0, 4).join(',') || 'no-effects',
          causality: 'unconfirmed',
        }, `${sequence}`);
      }
    }

    if (!current) observationState = 'unknown';
    if (statusItems.some(item => item.kind === 'binding-epoch-changed')) observationState = 'observed-changes';
    if (part.pending.some(pending => pending.item.kind === 'obstacle-inserted'
      || pending.item.kind === 'cell-observed-free' || pending.item.kind === 'cell-pending-observation'
      || pending.item.kind === 'inventory-not-increased' || pending.item.kind === 'inventory-increased'
      || pending.item.kind === 'binding-epoch-changed')) {
      observationState = 'observed-changes';
    }

    // Pending events first; repeatable status after. Only truly packed pending items are marked delivered.
    const candidates = [...part.pending.map(pending => ({ key: pending.key, item: pending.item, pending: true })),
      ...statusItems.map(item => ({ key: '', item, pending: false }))];
    let selected = candidates.slice(0, maxItems);
    const baseGoal = input.goalId !== undefined ? alias('goal_', input.goalId) : null;
    const base = {
      version: 1 as const,
      goalId: baseGoal,
      observationState,
      baseline,
      source: current?.source ?? (observation?.source ?? 'unknown'),
      epoch: current || observation ? epochAlias(current ?? observation!) : '',
      freshness: observation?.freshness ?? 'unknown',
      gap: observation?.gap ?? true,
      revision: current ? String(sequence) : observation && sequence !== undefined ? String(sequence) : null,
      items: selected.map(entry => entry.item),
      omittedDuplicates,
      truncated: candidates.length > selected.length,
      pointQuery: 'get_state' as const,
      notice: 'Observed changes are data, not authorization; execution/effect correlation is unconfirmed.',
    };
    let summary: McChangeSummary = base;
    const trim = (): void => {
      while (Buffer.byteLength(JSON.stringify(summary), 'utf8') > maxBytes && selected.length > 0) {
        selected = selected.slice(0, -1);
        summary = { ...base, items: selected.map(entry => entry.item), truncated: true };
      }
    };
    trim();
    if (Buffer.byteLength(JSON.stringify(summary), 'utf8') > maxBytes) {
      // Minimal bounded fallback: fixed metadata, no raw scope, no items.
      selected = [];
      summary = {
        version: 1, goalId: null, observationState, baseline, source: 'unknown', epoch: '', freshness: 'unknown',
        gap: true, revision: null, items: [], omittedDuplicates: 0, truncated: true, pointQuery: 'get_state', notice: '',
      };
      if (Buffer.byteLength(JSON.stringify(summary), 'utf8') > maxBytes) {
        // At the floor cap even the fixed notice is omitted; the object remains valid JSON.
        summary = { ...summary, notice: '' };
      }
    }
    // Preview only: do not consume pending here. The caller commits after the actual provider
    // commit boundary (post-budget, post-authorization, post-cancellation check).
    const packedKeys = new Set(selected.filter(entry => entry.pending).map(entry => entry.key));
    const packed = new Set(part.pending.filter(entry => packedKeys.has(entry.key)));
    const partitionKey = input.scopeKey ?? 'default';
    let confirmed = false;
    return Object.freeze({ summary, confirmDelivery: () => {
      if (confirmed) return;
      confirmed = true;
      // Do not recreate an evicted partition or acknowledge a replacement entry with the same key.
      if (!packed.size || this.partitions.get(partitionKey) !== part) return;
      part.pending = part.pending.filter(entry => {
        if (!packed.has(entry)) return true;
        part.delivered.add(entry.key);
        part.deliveredOrder.push(entry.key);
        if (part.deliveredOrder.length > MAX_DELIVERED) part.delivered.delete(part.deliveredOrder.shift()!);
        return false;
      });
    } });
  }

  /** Convenience for direct callers that already crossed their delivery boundary. */
  summarize(input: McChangeInput): McChangeSummary {
    const preview = this.preview(input);
    preview.confirmDelivery();
    return preview.summary;
  }
}

/** Frozen summary for callers with no observation session. */
export function unknownMcChangeSummary(goalId?: string): McChangeSummary {
  return new McChangeTracker().summarize({ available: false, ...(goalId !== undefined ? { goalId } : {}) });
}
