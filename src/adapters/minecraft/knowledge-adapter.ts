import { dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import {
  KnowledgeSource,
  type KnowledgeBinding,
  type KnowledgeEntry,
  type KnowledgePartitionPort,
} from '../../harness/core/knowledge-source.js';
import type { RuntimeKnowledgeOptions } from '../../harness/core/runtime.js';
import { readTrustedFile } from '../../harness/knowledge/trusted-file.js';

/**
 * Optional Minecraft declared-knowledge adapter for the neutral harness (rev20 optional MC source).
 *
 * Imported only when an operator explicitly passes `--minecraft-knowledge-config`. It contains no
 * static import of MC/autonomous modules: the MC knowledge core and scoped index are loaded at
 * preparation time via a runtime-computed specifier, so a default harness CLI never loads them.
 *
 * Preparation and query are separated: `prepareMinecraftKnowledgeSource` validates one trusted
 * local release/config, builds a bounded read-only partition once, and returns a neutral
 * `KnowledgeSource` plus provenance. Queries later use the ordinary harness `knowledge_search`/
 * `knowledge_read` tools and registry — no new registry and no live-world claim.
 */

export const MC_KNOWLEDGE_RELEASE_MAX_BYTES = 32 * 1024 * 1024;
export const MC_KNOWLEDGE_MAX_PARTITION_ENTRIES = 5_000;

const configSchema = z.object({
  schemaVersion: z.literal(1),
  enabled: z.literal(true),
  permission: z.object({
    basis: z.string().min(1).max(200),
    redistribution: z.literal('local-only'),
  }).strict(),
  releaseRef: z.string().min(1).max(1024),
  workspaceId: z.string().min(1).max(128),
  releaseId: z.string().min(1).max(256),
  releaseVersion: z.string().min(1).max(64),
  namespace: z.enum(['rule', 'example']),
  scope: z.object({
    serverProfileId: z.string().min(1).max(512),
    accountId: z.string().min(1).max(512),
    worldGenerationId: z.string().min(1).max(512),
    dimensionId: z.string().min(1).max(512),
  }).strict(),
  autoInject: z.boolean().optional(),
  maxResults: z.number().int().min(1).max(10).optional(),
  maxReadBytes: z.number().int().min(4).max(8192).optional(),
  maxResponseBytes: z.number().int().min(1024).max(16 * 1024).optional(),
  minScore: z.number().min(0).max(1000).optional(),
  injectMaxBytes: z.number().int().min(0).max(16 * 1024).optional(),
  injectMaxTokens: z.number().int().min(0).max(4096).optional(),
}).strict();

export type MinecraftKnowledgeProvenance = {
  readonly kind: 'minecraft-declared-knowledge';
  readonly authority: 'declared-knowledge';
  readonly liveObservation: false;
  readonly hybrid: 'not-supported';
  readonly releaseId: string;
  readonly releaseVersion: string;
  readonly namespace: 'rule' | 'example';
  readonly permission: 'local-only';
  readonly sourceCount: number;
  readonly unverifiedSourceCount: number;
};

export type PreparedMinecraftKnowledge = {
  readonly knowledge: RuntimeKnowledgeOptions;
  readonly provenance: MinecraftKnowledgeProvenance;
};

export class MinecraftKnowledgeUnavailable extends Error {
  constructor() {
    super('mc-knowledge-unavailable');
    this.name = 'MinecraftKnowledgeUnavailable';
  }
}

function unavailable(): never { throw new MinecraftKnowledgeUnavailable(); }

function readTrustedJson(file: string, maxBytes: number): unknown {
  let raw: string;
  try { raw = readTrustedFile(file, maxBytes, unavailable).toString('utf8'); }
  catch { unavailable(); }
  try { return JSON.parse(raw); } catch { unavailable(); }
}

/** Dynamic specifier keeps the static harness import graph free of MC modules. */
function dynamicSpecifier(parts: readonly string[]): string {
  return new URL(parts.join('/'), import.meta.url).href;
}

type McSlot = {
  state: 'entry' | 'conflict';
  id: string;
  row?: { entry: Record<string, unknown>; source: Record<string, unknown> };
  duplicates?: number;
  body?: string;
};

/** Load one trusted local release and build the neutral partition. No network, no game access. */
export async function prepareMinecraftKnowledgeSource(input: {
  readonly configFile: string;
  readonly workspaceId: string;
}): Promise<PreparedMinecraftKnowledge> {
  if (typeof input.configFile !== 'string' || !input.configFile) unavailable();
  const configFile = resolve(input.configFile);
  const parsed = configSchema.safeParse(readTrustedJson(configFile, 1024 * 1024));
  if (!parsed.success) unavailable();
  const config = parsed.data;
  if (config.workspaceId !== input.workspaceId) unavailable();
  const releaseFile = isAbsolute(config.releaseRef) ? config.releaseRef : resolve(dirname(configFile), config.releaseRef);
  const releaseJson = readTrustedJson(releaseFile, MC_KNOWLEDGE_RELEASE_MAX_BYTES);

  const mcCore = await import(dynamicSpecifier(['..', '..', 'autonomous', 'knowledge.js']));
  const mcCorpus = await import(dynamicSpecifier(['..', '..', 'bridge', 'minecraft', 'knowledge', 'knowledge-service-corpus.js']));
  const mcSource = await import(dynamicSpecifier(['..', '..', 'bridge', 'minecraft', 'knowledge', 'knowledge-source.js']));

  try { mcCore.validateKnowledgeRelease(releaseJson); } catch { unavailable(); }
  const release = releaseJson as {
    releaseId?: unknown; version?: unknown; integrity?: unknown; manifest?: { sources?: unknown };
  };
  if (!release || typeof release !== 'object') unavailable();
  if (release.integrity === 'failed') unavailable();
  if (release.version !== config.releaseVersion) unavailable();
  if (release.releaseId !== config.releaseId) unavailable();

  const resolution = mcSource.resolveMcKnowledgeScope(config.scope) as
    | { status: 'resolved'; scopeKey: string }
    | { status: 'unresolved'; missing: unknown };
  if (!resolution || resolution.status !== 'resolved') unavailable();

  const service = new mcCore.KnowledgeService();
  const preparedCorpus = mcCorpus.corpusFromKnowledgeService(service);
  const releaseRecordForId = releaseJson as { releaseId?: unknown; version?: unknown };
  if (typeof releaseRecordForId.releaseId !== 'string' || typeof releaseRecordForId.version !== 'string') unavailable();
  const published = { releaseId: releaseRecordForId.releaseId, version: releaseRecordForId.version };
  try {
    preparedCorpus.prepareIndex({ release: releaseJson, scope: config.scope, namespaces: [config.namespace] });
  } catch { unavailable(); }
  const index = preparedCorpus.corpus.openIndex({
    releaseId: published.releaseId,
    namespace: config.namespace,
    scope: config.scope,
    scopeKey: resolution.scopeKey,
  });
  if (!index || index.releaseVersion !== published.version) unavailable();

  const entries: KnowledgeEntry[] = [];
  const visibleSources = new Map<string, { verified: boolean; candidate: boolean }>();
  const seen = new Set<string>();
  let position = 0;
  let guard = 0;
  for (;;) {
    if (++guard > 100_000) unavailable();
    const page = index.page({ position, limit: 64 }) as { entries?: McSlot[]; complete?: boolean; nextPosition?: number };
    if (!Array.isArray(page.entries)) unavailable();
    for (const slot of page.entries) {
      if (slot.state !== 'entry' || !slot.row) continue; // conflicts stay unreadable
      const entry = slot.row.entry as { id?: unknown; namespace?: unknown; predicate?: unknown; subject?: unknown };
      if (typeof entry.id !== 'string' || !entry.id || seen.has(entry.id)) unavailable();
      seen.add(entry.id);
      if (entries.length >= MC_KNOWLEDGE_MAX_PARTITION_ENTRIES) unavailable();
      const subject = typeof entry.subject === 'string' ? entry.subject : undefined;
      const sourceMeta = slot.row.source as {
        sourceId?: unknown; verified?: unknown; kind?: unknown; inherited?: unknown; evidence?: unknown; integrity?: unknown;
      };
      const sourceId = String(sourceMeta.sourceId);
      // Evidence is taken from the source's own metadata. Only an explicitly verified source may
      // be labelled `verified`; a failed integrity check is refused, and a candidate/inherited
      // source keeps its `candidate-inherited-unverified` label. Anything else (unverified
      // examples/references, missing or unknown evidence) is `unverified`, never upgraded.
      const sourceEvidence = sourceMeta.evidence;
      if (Object.prototype.hasOwnProperty.call(sourceMeta, 'integrity') && sourceMeta.integrity !== 'verified') unavailable();
      // `verified:true` is the admission marker for rule-namespace visibility; for reference and
      // example content it is not proof. Only an explicit `verified`/`file-verified` evidence marker
      // proves that content. A missing or `none` marker stays unverified, even when verified:true.
      const contentKind = sourceMeta.kind === 'reference' || sourceMeta.kind === 'examples';
      const evidenceProof = sourceEvidence === 'verified' || sourceEvidence === 'file-verified';
      const evidence: 'verified' | 'candidate-inherited-unverified' | 'unverified' =
        sourceMeta.verified !== true
          ? 'unverified'
          : sourceMeta.inherited === true || sourceEvidence === 'candidate-inherited-unverified'
            ? 'candidate-inherited-unverified'
            : contentKind && !evidenceProof
              ? 'unverified'
              : sourceEvidence === undefined || evidenceProof
                ? 'verified'
                : 'unverified';
      const sourceVerified = evidence === 'verified';
      const candidate = evidence === 'candidate-inherited-unverified';
      const knowledgeClass: 'rule' | 'reference' | 'example' = sourceMeta.kind === 'examples'
        ? 'example'
        : sourceMeta.kind === 'reference'
          ? 'reference'
          : config.namespace === 'example'
            ? 'example'
            : 'rule';
      visibleSources.set(sourceId, { verified: sourceVerified, candidate });
      entries.push(Object.freeze({
        id: entry.id,
        title: subject ? `${String(entry.predicate)} ${subject}` : String(entry.predicate),
        text: slot.body ?? '',
        source: sourceId,
        version: published.version,
        namespace: config.namespace,
        workspaceId: config.workspaceId,
        evidence,
        knowledgeClass,
      }));
    }
    if (page.complete === true) break;
    if (typeof page.nextPosition !== 'number' || page.nextPosition <= position) unavailable();
    position = page.nextPosition;
  }
  if (entries.length === 0) unavailable();
  entries.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));

  const binding: KnowledgeBinding = Object.freeze({
    corpusId: `mc:${published.releaseId}`,
    workspaceId: config.workspaceId,
    version: published.version,
    namespace: config.namespace,
    maxEntries: Math.min(index.slotCount as number, MC_KNOWLEDGE_MAX_PARTITION_ENTRIES),
  });
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const partition: KnowledgePartitionPort = Object.freeze({
    binding: () => binding,
    entries: () => entries,
    lookup: (id: string) => byId.get(id),
  });
  const source = new KnowledgeSource({
    partition,
    maxResults: config.maxResults ?? 5,
    maxReadBytes: config.maxReadBytes ?? 2048,
    ...(config.maxResponseBytes !== undefined ? { maxResponseBytes: config.maxResponseBytes } : {}),
  });
  // Only sources that actually contributed a visible authorized entry are counted. Sources that
  // merely exist elsewhere in the manifest (other scope/namespace, unreadable, legacy) do not
  // change public capabilities.
  const unverifiedSourceCount = [...visibleSources.values()].filter(source => !source.verified).length;
  const provenance: MinecraftKnowledgeProvenance = Object.freeze({
    kind: 'minecraft-declared-knowledge',
    authority: 'declared-knowledge',
    liveObservation: false,
    hybrid: 'not-supported',
    releaseId: published.releaseId,
    releaseVersion: published.version,
    namespace: config.namespace,
    permission: 'local-only',
    sourceCount: visibleSources.size,
    unverifiedSourceCount,
  });
  return {
    knowledge: {
      source,
      autoInject: config.autoInject ?? false,
      maxResults: config.maxResults ?? 5,
      injectMaxBytes: config.injectMaxBytes ?? 2048,
      injectMaxTokens: config.injectMaxTokens ?? 512,
      minScore: config.minScore ?? 1,
      maxReadBytes: config.maxReadBytes ?? 2048,
      provenance,
    },
    provenance,
  };
}
