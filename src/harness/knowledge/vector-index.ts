import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  EmbeddingError,
  cosineSimilarity,
  validateEmbeddingFingerprint,
  validateEmbeddingVector,
  type EmbeddingFingerprint,
  type EmbeddingProviderPort,
} from '../core/embeddings.js';
import { knowledgePartitionDigest, type KnowledgeBinding, type KnowledgeEntry } from '../core/knowledge-source.js';
import { readTrustedFile } from './trusted-file.js';

/**
 * Optional local vector index for hybrid retrieval (rev20 R3).
 *
 * Operators either supply a prebuilt index produced by an explicitly configured local embedding
 * model, or ask the host to build one at startup. The index is bound to the authorized
 * workspace/version/namespace, the exact corpus id set, the embedding model fingerprint and the
 * vector dimension. Any mismatch invalidates the index explicitly; it is never silently rebuilt
 * from a different model or downgraded to a fake "semantic" vector.
 */

export const VECTOR_INDEX_MAX_BYTES = 16 * 1024 * 1024;
export const VECTOR_INDEX_MAX_ENTRIES = 5_000;
export const VECTOR_BUILD_BATCH = 32;

const FingerprintSchema = z.object({
  providerId: z.string().min(1).max(128),
  modelId: z.string().min(1).max(128),
  modelVersion: z.string().min(1).max(128),
  dimension: z.number().int().min(1).max(4096),
  normalizerVersion: z.string().min(1).max(128),
}).strict();

const EntrySchema = z.object({
  id: z.string().min(1).max(200),
  vector: z.array(z.number()).max(4096),
}).strict();

const IndexSchema = z.object({
  indexVersion: z.literal(1),
  corpusId: z.string().min(1).max(128),
  workspaceId: z.string().min(1).max(128),
  version: z.string().min(1).max(64),
  namespace: z.string().min(1).max(64),
  permission: z.object({
    basis: z.string().min(1).max(200),
    redistribution: z.literal('local-only'),
  }).strict(),
  /** Canonical digest of the authorized partition content this snapshot was built from. */
  partitionDigest: z.string().regex(/^[a-f0-9]{64}$/),
  fingerprint: FingerprintSchema,
  entries: z.array(EntrySchema).max(VECTOR_INDEX_MAX_ENTRIES),
}).strict();

export type KnowledgeVectorIndex = {
  readonly fingerprint: EmbeddingFingerprint;
  readonly vectors: ReadonlyMap<string, Float32Array>;
  readonly generation: string;
};

/** Stable identity of one index snapshot: scope content + vectors + model fingerprint. */
export function vectorIndexGeneration(
  fingerprint: EmbeddingFingerprint,
  vectors: ReadonlyMap<string, Float32Array>,
  partitionDigest: string,
): string {
  const rows = [...vectors.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([id, vector]) => [id, [...vector]]);
  return createHash('sha256').update(JSON.stringify([fingerprint, partitionDigest, rows]), 'utf8').digest('hex');
}


export type KnowledgeVectorIndexResult =
  | { readonly ok: true; readonly index: KnowledgeVectorIndex }
  | { readonly ok: false; readonly reason: 'vector-index-invalidated' | 'vector-index-unavailable' };

function sameFingerprint(left: EmbeddingFingerprint, right: EmbeddingFingerprint): boolean {
  return left.providerId === right.providerId && left.modelId === right.modelId
    && left.modelVersion === right.modelVersion && left.dimension === right.dimension
    && left.normalizerVersion === right.normalizerVersion;
}

function invalidated(): KnowledgeVectorIndexResult { return { ok: false, reason: 'vector-index-invalidated' }; }

/** Load a prebuilt index and validate it against the authorized partition and provider. */
export function loadVectorIndex(options: {
  readonly file: string;
  readonly binding: KnowledgeBinding;
  readonly entries: readonly KnowledgeEntry[];
  readonly expectedFingerprint: EmbeddingFingerprint;
}): KnowledgeVectorIndexResult {
  let raw: string;
  try { raw = readTrustedFile(options.file, VECTOR_INDEX_MAX_BYTES, () => { throw new EmbeddingError('embedding/unavailable'); }).toString('utf8'); }
  catch { return { ok: false, reason: 'vector-index-unavailable' }; }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return invalidated(); }
  const result = IndexSchema.safeParse(parsed);
  if (!result.success) return invalidated();
  const index = result.data;
  const binding = options.binding;
  if (index.corpusId !== binding.corpusId || index.workspaceId !== binding.workspaceId
    || index.version !== binding.version || index.namespace !== binding.namespace) return invalidated();
  if (!sameFingerprint(index.fingerprint, options.expectedFingerprint)) return invalidated();
  const authorized = new Map(options.entries
    .filter(entry => entry.workspaceId === binding.workspaceId && entry.version === binding.version && entry.namespace === binding.namespace)
    .map(entry => [entry.id, entry]));
  if (authorized.size === 0) return invalidated();
  if (index.partitionDigest !== knowledgePartitionDigest(binding, options.entries)) return invalidated();
  const vectors = new Map<string, Float32Array>();
  for (const entry of index.entries) {
    if (!authorized.has(entry.id)) return invalidated();
    if (vectors.has(entry.id)) return invalidated();
    try { vectors.set(entry.id, validateEmbeddingVector(entry.vector, index.fingerprint.dimension)); }
    catch { return invalidated(); }
  }
  if (vectors.size !== authorized.size) return invalidated();
  return {
    ok: true,
    index: {
      fingerprint: index.fingerprint, vectors,
      generation: vectorIndexGeneration(index.fingerprint, vectors, index.partitionDigest),
    },
  };
}

/** Build an index from the authorized entries with an explicitly configured local provider. */
export async function buildVectorIndex(options: {
  readonly entries: readonly KnowledgeEntry[];
  readonly binding: KnowledgeBinding;
  readonly provider: EmbeddingProviderPort;
  readonly maxEntries?: number;
  readonly signal?: AbortSignal;
  readonly checkAuthorized?: () => boolean;
}): Promise<KnowledgeVectorIndexResult> {
  let fingerprint: EmbeddingFingerprint;
  try {
    fingerprint = options.provider.fingerprint();
    validateEmbeddingFingerprint(fingerprint);
  } catch { return { ok: false, reason: 'vector-index-invalidated' }; }
  const entries = options.entries;
  if (entries.length > (options.maxEntries ?? VECTOR_INDEX_MAX_ENTRIES)) return { ok: false, reason: 'vector-index-invalidated' };
  if (new Set(entries.map(entry => entry.id)).size !== entries.length) return { ok: false, reason: 'vector-index-invalidated' };
  const partitionDigest = knowledgePartitionDigest(options.binding, entries);
  const vectors = new Map<string, Float32Array>();
  const stillAuthorized = () => {
    if (options.signal?.aborted) return false;
    if (options.checkAuthorized && !options.checkAuthorized()) return false;
    return true;
  };
  try {
    for (let start = 0; start < entries.length; start += VECTOR_BUILD_BATCH) {
      if (!stillAuthorized()) return { ok: false, reason: 'vector-index-unavailable' };
      const batch = entries.slice(start, start + VECTOR_BUILD_BATCH);
      const embedded = await options.provider.embed(batch.map(entry => entry.text), { ...(options.signal ? { signal: options.signal } : {}) });
      // A late batch is discarded when authorization/cancellation changed while it was in flight.
      if (!stillAuthorized()) return { ok: false, reason: 'vector-index-unavailable' };
      if (!Array.isArray(embedded) || embedded.length !== batch.length) return { ok: false, reason: 'vector-index-unavailable' };
      for (let offset = 0; offset < batch.length; offset++) {
        vectors.set(batch[offset]!.id, validateEmbeddingVector(embedded[offset], fingerprint.dimension));
      }
    }
  } catch { return { ok: false, reason: 'vector-index-unavailable' }; }
  return {
    ok: true,
    index: { fingerprint, vectors, generation: vectorIndexGeneration(fingerprint, vectors, partitionDigest) },
  };
}

export { cosineSimilarity };
