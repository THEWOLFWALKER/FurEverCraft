import type { KnowledgeRelease, KnowledgeService } from '../../../autonomous/knowledge.js';
import {
  resolveMcKnowledgeScope, type McKnowledgeCorpus, type McKnowledgeNamespace, type McKnowledgeReleaseInfo,
  type McKnowledgeReleaseState, type McKnowledgeScope, type McKnowledgeScopedIndex,
} from './knowledge-source.js';
import { indexBudgetExceeded, stageIdentityPartition } from './scoped-index.js';

export type KnowledgeServiceCorpusOptions = {
  maxSourceFacts?: number;
  maxRawInputBytes?: number;
  maxFactBytes?: number;
  maxInputNodes?: number;
  maxEntriesPerPartition?: number;
  maxIndexBytes?: number;
  maxReadyViews?: number;
};

const bounded = (input: number | undefined, ceiling: number): number => {
  if (input === undefined) return ceiling;
  if (!Number.isSafeInteger(input) || input < 1 || input > ceiling) throw new Error('mc-knowledge-index-budget-invalid');
  return input;
};
const inputInvalid = (): never => { throw new Error('mc-knowledge-index-input-invalid'); };

/** Meter and copy plain import data incrementally, before KnowledgeService can clone any release. */
function snapshotter(maxBytes: number, maxNodes: number, maxFactBytes: number) {
  let bytes = 0;
  let nodes = 0;
  let factStart: number | undefined;
  const charge = (cost: number) => {
    bytes += cost;
    if (bytes > maxBytes) indexBudgetExceeded('input-bytes');
    if (factStart !== undefined && bytes - factStart > maxFactBytes) indexBudgetExceeded('fact-bytes');
  };
  const copy = (value: unknown, depth = 0): unknown => {
    if (++nodes > maxNodes || depth > 48) indexBudgetExceeded('input-structure');
    charge(8);
    if (typeof value === 'string') {
      if (value.length > maxBytes - bytes) indexBudgetExceeded('input-bytes');
      if (factStart !== undefined && value.length > maxFactBytes - (bytes - factStart)) indexBudgetExceeded('fact-bytes');
      charge(Buffer.byteLength(value, 'utf8'));
      return value;
    }
    if (value === null || value === undefined || typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (Array.isArray(value)) {
      if (value.length > maxNodes - nodes) indexBudgetExceeded('input-structure');
      const target: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        const item = Object.getOwnPropertyDescriptor(value, String(i));
        if (!item || !('value' in item)) return inputInvalid();
        target.push(copy(item.value, depth + 1));
      }
      return Object.freeze(target);
    }
    if (typeof value !== 'object') return inputInvalid();
    const prototype: object | null = Object.getPrototypeOf(value);
    // File JSON is plain data even when its Object.prototype comes from another realm.
    if (prototype !== null && Object.getPrototypeOf(prototype) !== null) return inputInvalid();
    const target: Record<string, unknown> = {};
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      charge(8 + Buffer.byteLength(key, 'utf8'));
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !('value' in descriptor)) return inputInvalid();
      Object.defineProperty(target, key, { enumerable: true, value: copy(descriptor.value, depth + 1) });
    }
    return Object.freeze(target);
  };
  return {
    copyHeader: copy,
    copyFact(value: unknown) {
      factStart = bytes;
      try { return copy(value); } finally { factStart = undefined; }
    },
  };
}

type IndexView = Readonly<{
  info: McKnowledgeReleaseInfo;
  release: McKnowledgeReleaseState;
  partitions: ReadonlyMap<McKnowledgeNamespace, McKnowledgeScopedIndex>;
}>;

/**
 * Host-only preparation, from the original successful import artifact (never an unbounded
 * getRelease clone). Pass only `corpus` to the reader. Prepare is synchronous and commits one
 * whole view after the identical immutable snapshot passes KnowledgeService.publish validation.
 */
export function corpusFromKnowledgeService(service: Pick<KnowledgeService, 'publish'>, options: KnowledgeServiceCorpusOptions = {}) {
  const maxSourceFacts = bounded(options.maxSourceFacts, 20_000);
  const maxRawInputBytes = bounded(options.maxRawInputBytes, 16 * 1024 * 1024);
  const maxFactBytes = bounded(options.maxFactBytes, 64 * 1024);
  const maxInputNodes = bounded(options.maxInputNodes, 500_000);
  const maxEntries = bounded(options.maxEntriesPerPartition, 20_000);
  const maxIndexBytes = bounded(options.maxIndexBytes, 16 * 1024 * 1024);
  const maxReadyViews = bounded(options.maxReadyViews, 4);
  let views = new Map<string, IndexView>();
  let releaseViews = new Map<string, IndexView>();
  let preparing = false;
  const viewKey = (releaseId: string, scopeKey: string) => JSON.stringify([releaseId, scopeKey]);
  const swap = (next: Map<string, IndexView>) => {
    const releases = new Map<string, IndexView>();
    for (const view of next.values()) releases.set(view.release.releaseId, view);
    views = next;
    releaseViews = releases;
  };
  const corpus: McKnowledgeCorpus = {
    listReleases: () => Array.from(releaseViews.values(), view => view.info),
    inspectRelease: id => releaseViews.get(id)?.release,
    openIndex: ({ releaseId, scopeKey, namespace }) => views.get(viewKey(releaseId, scopeKey))?.partitions.get(namespace),
  };

  function prepareIndex({ release, scope, namespaces }: {
    release: KnowledgeRelease; scope: McKnowledgeScope; namespaces: readonly McKnowledgeNamespace[];
  }): void {
    if (preparing) throw new Error('mc-knowledge-index-prepare-in-progress');
    preparing = true;
    try {
      const resolution = resolveMcKnowledgeScope(scope);
      if (resolution.status !== 'resolved') throw new Error('mc-knowledge-scope-untrusted');
      const { scopeKey, scope: stableScope } = resolution;
      if (!Array.isArray(namespaces) || namespaces.length < 1 || namespaces.length > 2 ||
          namespaces.some(ns => ns !== 'rule' && ns !== 'example') || new Set(namespaces).size !== namespaces.length) return inputInvalid();
      if (release?.integrity === 'failed') throw new Error('mc-knowledge-release-integrity-failed');
      if (!release || !Array.isArray(release.rules)) return inputInvalid();
      const { rules, releaseId, version, manifest, integrity, createdAt, notes } = release;
      const count = rules.length;
      if (count > maxSourceFacts) indexBudgetExceeded('source-facts');
      const { copyHeader, copyFact } = snapshotter(maxRawInputBytes, maxInputNodes, maxFactBytes);
      const header = copyHeader({ releaseId, version, manifest, integrity, createdAt, notes }) as Omit<KnowledgeRelease, 'rules'>;
      if (typeof header.releaseId !== 'string' || !header.releaseId || typeof header.version !== 'string' || !header.version ||
          !Array.isArray(header.manifest?.sources)) return inputInvalid();
      if (Buffer.byteLength(header.releaseId, 'utf8') > 2048 || Buffer.byteLength(header.version, 'utf8') > 2048) indexBudgetExceeded('release-metadata');
      if (header.manifest.sources.some(source => source?.integrity === 'failed')) throw new Error('mc-knowledge-release-integrity-failed');
      const info = Object.freeze({ releaseId: header.releaseId, version: header.version, createdAt: header.createdAt });
      const state = Object.freeze({ releaseId: header.releaseId, version: header.version, ...(header.integrity ? { integrity: header.integrity } : {}) });
      const sources = new Map(header.manifest.sources.map(source => [source.sourceId, source]));
      if (sources.size !== header.manifest.sources.length) return inputInvalid();
      let indexBytes = 0;
      const charge = (bytes: number) => {
        indexBytes += bytes;
        if (indexBytes > maxIndexBytes) indexBudgetExceeded('index-bytes');
      };
      const staging = new Map(namespaces.map(namespace => [namespace, stageIdentityPartition({
        release: state, namespace, scope: stableScope, maxEntries, charge,
      })]));
      const facts: KnowledgeRelease['rules'] = [];
      if (count > 0) for (const raw of rules) {
        const own = Object.getOwnPropertyDescriptor(rules, String(facts.length));
        if (!own || !('value' in own) || raw !== own.value) return inputInvalid();
        const fact = copyFact(raw) as KnowledgeRelease['rules'][number];
        if (!fact || typeof fact !== 'object') return inputInvalid();
        facts.push(fact);
        const source = sources.get(fact.sourceId);
        if (source) staging.get(fact.namespace)?.add(Object.freeze({ entry: fact, source }));
        if (facts.length === count) break; // Do not request a (count+1)th row from the import iterator.
      }
      if (facts.length !== count || rules.length !== count) return inputInvalid();
      Object.freeze(facts);
      const snapshot = Object.freeze({ ...header, rules: facts });
      const partitions = new Map([...staging].map(([ns, stage]) => [ns, stage.seal()]));
      const key = viewKey(snapshot.releaseId, scopeKey);
      const next = new Map(views);
      next.delete(key);
      next.set(key, { info, release: state, partitions });
      if (next.size > maxReadyViews) next.delete(next.keys().next().value!);
      // Publish only after all scope partitions are ready. Validation and service's own clone
      // consume the very same deeply frozen, metered data that supplied these partitions.
      service.publish(snapshot, false);
      swap(next);
    } catch (error) {
      if (error instanceof Error && /^(mc-knowledge-|knowledge-)/.test(error.message)) throw error;
      return inputInvalid();
    } finally { preparing = false; }
  }

  function evictIndex({ releaseId, scope }: { releaseId: string; scope: McKnowledgeScope }): void {
    if (preparing) throw new Error('mc-knowledge-index-prepare-in-progress');
    const resolution = resolveMcKnowledgeScope(scope);
    if (resolution.status !== 'resolved') return;
    const next = new Map(views);
    next.delete(viewKey(releaseId, resolution.scopeKey));
    swap(next);
  }

  return { corpus, prepareIndex, evictIndex };
}
