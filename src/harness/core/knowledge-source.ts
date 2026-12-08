import { createHash } from 'node:crypto';
import { cosineSimilarity, type EmbeddingFingerprint, type EmbeddingProviderPort } from './embeddings.js';

/**
 * Neutral, read-only knowledge contract for the independent harness (rev20 R1).
 *
 * Scope model: a trusted host builds one bounded, versioned partition per authorized
 * workspace/version/namespace. The model never supplies workspace, version or namespace; it can
 * only search or read inside the partition the host opened. Filtering happens before scoring, so
 * rows from another workspace/version/namespace cannot change public results or cursors.
 *
 * The module is independent of Minecraft, provider code and storage. It adds no write path.
 */

export type KnowledgeBinding = {
  readonly corpusId: string;
  readonly workspaceId: string;
  readonly version: string;
  readonly namespace: string;
  /** ISO instant after which the corpus is unavailable (no data, not an empty claim). */
  readonly expiresAt?: string;
  /** Hard bound on the number of authorized rows in this partition. */
  readonly maxEntries: number;
};

export type KnowledgeEvidence = 'verified' | 'candidate-inherited-unverified' | 'unverified';

export type KnowledgeEntry = {
  readonly id: string;
  readonly title?: string;
  readonly text: string;
  readonly source: string;
  readonly version: string;
  readonly namespace: string;
  readonly workspaceId: string;
  /** Declared evidence level; absent means the source did not provide a label. */
  readonly evidence?: KnowledgeEvidence;
  /** Declared knowledge class; absent means the source did not provide a label. */
  readonly knowledgeClass?: 'rule' | 'reference' | 'example';
};

/**
 * A host-built partition. `entries()` must already be filtered to the binding's scope, must be
 * bounded by `binding.maxEntries`, and `lookup` must be a point lookup (no scan).
 */
export interface KnowledgePartitionPort {
  binding(): KnowledgeBinding;
  entries(): readonly KnowledgeEntry[];
  lookup(id: string): KnowledgeEntry | undefined;
}

export const KNOWLEDGE_ERROR_CODES = [
  'knowledge/index-invalid',
  'knowledge/invalid-query',
  'knowledge/invalid-cursor',
  'knowledge/invalid-offset',
  'knowledge/read-budget-too-small',
  'knowledge/read-cursor-mismatch',
  'knowledge/response-budget-exceeded',
  'knowledge/digest-mismatch',
] as const;
export type KnowledgeErrorCode = (typeof KNOWLEDGE_ERROR_CODES)[number];

export class KnowledgeSourceError extends Error {
  constructor(readonly code: KnowledgeErrorCode) {
    super(code);
    this.name = 'KnowledgeSourceError';
  }
}

export const KNOWLEDGE_MAX_QUERY_CODE_POINTS = 200;
export const KNOWLEDGE_MAX_RESULTS = 10;
export const KNOWLEDGE_MAX_RESPONSE_BYTES = 16 * 1024;
export const KNOWLEDGE_MAX_READ_BYTES = 8192;
export const KNOWLEDGE_MAX_READ_RESPONSE_BYTES = 16 * 1024;
export const KNOWLEDGE_MAX_CURSOR_BYTES = 4096;
export const KNOWLEDGE_MAX_ID_BYTES = 512;

const CITATION_PREFIX = 'k1_';
const NAMESPACE_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

function fail(code: KnowledgeErrorCode): never {
  throw new KnowledgeSourceError(code);
}

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256(value: string): string {
  return hash(value);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(',')}}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return 'null';
  return JSON.stringify(value) ?? 'null';
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

/**
 * Canonical digest of the authorized partition content. It binds index snapshots and cursors to
 * the actual rows that may affect ranking (embedding input), returned text and citation identity.
 * Rows outside this binding must not change it.
 */
export function knowledgePartitionDigest(binding: KnowledgeBinding, entries: readonly KnowledgeEntry[]): string {
  const rows = entries
    .filter(entry => entry.workspaceId === binding.workspaceId && entry.version === binding.version && entry.namespace === binding.namespace)
    .map(entry => JSON.stringify([entry.id, entry.title ?? null, entry.text, entry.source, entry.version, entry.namespace, entry.workspaceId]))
    .sort();
  return sha256(JSON.stringify([
    binding.corpusId, binding.workspaceId, binding.version, binding.namespace,
    binding.expiresAt ?? null, rows,
  ]));
}

function clampInteger(value: number | undefined, minimum: number, maximum: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(value)));
}

/** Stable public citation id. The internal path/id is not exposed as the citation itself. */
export function knowledgeCitationId(binding: Pick<KnowledgeBinding, 'corpusId' | 'version' | 'namespace'>, id: string): string {
  return `${CITATION_PREFIX}${sha256([binding.corpusId, binding.version, binding.namespace, id].join('\u0000')).slice(0, 16)}`;
}

function rankOf(entry: KnowledgeEntry, terms: readonly string[], phrase: string): { score: number; snippet: string; matched: boolean } {
  const title = entry.title ?? entry.id;
  const titleLower = title.toLowerCase();
  const textLower = entry.text.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (titleLower.includes(term)) score += 3;
    if (textLower.includes(term)) score += 1;
  }
  if (phrase.length > 1 && titleLower.includes(phrase)) score += 5;
  if (phrase.length > 1 && textLower.includes(phrase)) score += 2;
  if (score === 0) return { score: 0, snippet: '', matched: false };
  return { score, snippet: snippetAround(entry.text, terms, 160), matched: true };
}

function snippetAround(text: string, terms: readonly string[], limit: number): string {
  const normalized = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const lowered = normalized.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const found = lowered.indexOf(term);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  const start = at <= 24 ? 0 : at - 24;
  const leading = start > 0 ? 1 : 0;
  const trailing = start + limit < codePointLength(normalized) ? 1 : 0;
  const slice = codePointSlice(normalized, start, Math.max(1, limit - leading - trailing));
  const clipped = start + leading + Array.from(slice).length < codePointLength(normalized);
  return `${leading ? '…' : ''}${slice}${clipped ? '…' : ''}`;
}

function codePointSlice(value: string, start: number, limit: number): string {
  return Array.from(value).slice(start, start + limit).join('');
}

function semanticSnippet(text: string): string {
  const normalized = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const points = Array.from(normalized);
  if (points.length <= 160) return normalized;
  return `${points.slice(0, 159).join('')}…`;
}

function termsOf(query: string): string[] {
  const lowered = query.toLowerCase();
  const words = lowered.split(/[\s,，。；;、]+/).filter(Boolean);
  return [...new Set([lowered, ...words])];
}

type CursorReason = 'embedding-unavailable' | 'vector-index-invalidated';
const CURSOR_REASONS: ReadonlySet<string> = new Set(['embedding-unavailable', 'vector-index-invalidated']);

type LexicalExtras = {
  readonly degraded?: 'lexical-fallback';
  readonly reason?: KnowledgeSearchResult['reason'];
  readonly retrieval?: 'hybrid' | 'vector';
};

type SearchCursor = { v: 1; f: string; o: number };
type ReadCursor = { v: 1; f: string; o: number };

function encodeCursor(payload: SearchCursor | ReadCursor): string {
  const token = `k1.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
  if (Buffer.byteLength(token, 'utf8') > KNOWLEDGE_MAX_CURSOR_BYTES) fail('knowledge/invalid-cursor');
  return token;
}

function decodeCursor(cursor: unknown): Record<string, unknown> {
  if (typeof cursor !== 'string' || !cursor.startsWith('k1.')) fail('knowledge/invalid-cursor');
  if (Buffer.byteLength(cursor, 'utf8') > KNOWLEDGE_MAX_CURSOR_BYTES) fail('knowledge/invalid-cursor');
  const body = cursor.slice(3);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) fail('knowledge/invalid-cursor');
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { fail('knowledge/invalid-cursor'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('knowledge/invalid-cursor');
  return parsed as Record<string, unknown>;
}

function alignDown(buffer: Buffer, offset: number): number {
  let at = Math.min(offset, buffer.length);
  while (at > 0 && at < buffer.length && (buffer[at]! & 0xc0) === 0x80) at--;
  return at;
}

function utf8Chunk(buffer: Buffer, offset: number, maxBytes: number): { text: string; nextOffset: number } {
  const start = alignDown(buffer, offset);
  let end = Math.min(buffer.length, start + maxBytes);
  while (end > start && end < buffer.length && (buffer[end]! & 0xc0) === 0x80) end--;
  if (end === start && start < buffer.length) fail('knowledge/read-budget-too-small');
  return { text: buffer.subarray(start, end).toString('utf8'), nextOffset: end };
}

export type KnowledgeSearchHit = {
  readonly citationId: string;
  readonly id: string;
  readonly title: string;
  readonly snippet: string;
  readonly version: string;
  readonly namespace: string;
  readonly source: string;
  readonly score: number;
  readonly evidence?: KnowledgeEvidence;
  readonly knowledgeClass?: 'rule' | 'reference' | 'example';
};

export type KnowledgeSemanticSummary = {
  readonly configured: boolean;
  readonly mode?: 'hybrid' | 'vector';
  readonly fallback?: 'none' | 'lexical';
  readonly index?: 'pending' | 'loaded' | 'invalidated' | 'unavailable';
  readonly fingerprint?: EmbeddingFingerprint;
  readonly generation?: string;
};

export type KnowledgeVectorIndexResult =
  | {
    readonly ok: true;
    readonly fingerprint: EmbeddingFingerprint;
    readonly vectors: ReadonlyMap<string, Float32Array>;
    /** Bound to the authorized partition digest, vectors snapshot and model fingerprint. */
    readonly generation: string;
  }
  | { readonly ok: false; readonly reason: 'vector-index-invalidated' | 'vector-index-unavailable' };

export type KnowledgeSemanticDispatch = {
  /** Re-check current scope/session/owner/goal/grant before any dispatch and after every await. */
  readonly authorize?: () => boolean;
  readonly signal?: AbortSignal;
};

export type KnowledgeSemanticOptions = {
  readonly mode: 'hybrid' | 'vector';
  readonly fallback: 'none' | 'lexical';
  readonly embedder: EmbeddingProviderPort;
  /** Lazy so startup can stay bounded when the local backend or index is unavailable. */
  readonly index: (dispatch: KnowledgeSemanticDispatch) => Promise<KnowledgeVectorIndexResult>;
  /** Cosine floor for vector-only candidates (and non-lexical hybrid additions). */
  readonly minSemanticScore?: number;
};

export type KnowledgeSearchResult = {
  readonly status: 'ok' | 'no_matches' | 'unavailable';
  readonly corpusId: string;
  readonly version: string;
  readonly items: readonly KnowledgeSearchHit[];
  readonly nextCursor?: string;
  readonly truncated: boolean;
  readonly limits: { readonly maxResults: number; readonly maxBytes: number };
  readonly reason?: 'knowledge-expired' | 'knowledge-unavailable' | 'embedding-unavailable' | 'vector-index-invalidated' | 'knowledge-unauthorized' | 'operation-canceled';
  /** Explicit retrieval mode; absent only in the legacy lexical result shape. */
  readonly retrieval?: 'hybrid' | 'vector';
  /** Present only when an explicitly requested semantic mode degraded to lexical. */
  readonly degraded?: 'lexical-fallback';
  readonly semantic?: { readonly providerId: string; readonly modelId: string; readonly modelVersion: string; readonly dimension: number };
};

export type KnowledgeReadResult =
  | {
    readonly status: 'ok';
    readonly corpusId: string;
    readonly version: string;
    readonly namespace: string;
    readonly citationId: string;
    readonly id: string;
    readonly title: string;
    readonly source: string;
    readonly evidence?: KnowledgeEvidence;
    readonly knowledgeClass?: 'rule' | 'reference' | 'example';
    readonly text: string;
    readonly offset: number;
    readonly nextOffset?: number;
    readonly nextCursor?: string;
    readonly byteLength: number;
    readonly totalBytes: number;
    readonly done: boolean;
    readonly digest: string;
    readonly limits: { readonly maxChunkBytes: number; readonly maxResponseBytes: number };
  }
  | {
    readonly status: 'not_found' | 'version-mismatch' | 'digest-mismatch' | 'unavailable';
    readonly corpusId: string;
    readonly id: string;
    readonly reason?: 'knowledge-expired' | 'knowledge-unavailable';
  };

export type KnowledgeSearchInput = {
  readonly query: string;
  readonly limit?: number;
  readonly cursor?: string;
};

export type KnowledgeReadInput = {
  readonly id: string;
  readonly version?: string;
  readonly digest?: string;
  readonly offset?: number;
  readonly cursor?: string;
  readonly maxBytes?: number;
};

export type KnowledgeSourceOptions = {
  partition: KnowledgePartitionPort;
  now?: () => number;
  maxResults?: number;
  maxResponseBytes?: number;
  maxReadBytes?: number;
  maxReadResponseBytes?: number;
  semantic?: KnowledgeSemanticOptions;
};

/**
 * Bounded search/read over one authorized partition. Every response is measured as its complete
 * serialized UTF-8 envelope (including cursor and limits), and low-level data never crosses the
 * partition boundary.
 */
export class KnowledgeSource {
  readonly #partition: KnowledgePartitionPort;
  readonly #now: () => number;
  readonly #maxResults: number;
  readonly #maxResponseBytes: number;
  readonly #maxReadBytes: number;
  readonly #maxReadResponseBytes: number;
  readonly #semantic: KnowledgeSemanticOptions | undefined;
  readonly #minSemanticScore: number;
  #semanticIndexPromise?: Promise<KnowledgeVectorIndexResult>;
  #semanticGeneration?: string;
  #semanticSummary: KnowledgeSemanticSummary;

  constructor(options: KnowledgeSourceOptions) {
    this.#partition = options.partition;
    this.#now = options.now ?? Date.now;
    this.#maxResults = clampInteger(options.maxResults, 1, KNOWLEDGE_MAX_RESULTS, 5);
    this.#maxResponseBytes = clampInteger(options.maxResponseBytes, 1024, KNOWLEDGE_MAX_RESPONSE_BYTES, 16 * 1024);
    this.#maxReadBytes = clampInteger(options.maxReadBytes, 4, KNOWLEDGE_MAX_READ_BYTES, 2048);
    this.#maxReadResponseBytes = clampInteger(options.maxReadResponseBytes, 1024, KNOWLEDGE_MAX_READ_RESPONSE_BYTES, 16 * 1024);
    this.#semantic = options.semantic;
    this.#minSemanticScore = options.semantic?.minSemanticScore === undefined
      ? 0.25 : Math.min(1, Math.max(-1, options.semantic.minSemanticScore));
    this.#semanticSummary = options.semantic
      ? { configured: true, mode: options.semantic.mode, fallback: options.semantic.fallback, index: 'pending' }
      : { configured: false };
  }

  semanticSummary(): KnowledgeSemanticSummary { return this.#semanticSummary; }

  binding(): KnowledgeBinding { return this.#partition.binding(); }

  available(): { ok: true } | { ok: false; reason: 'knowledge-expired' | 'knowledge-unavailable' } {
    const binding = this.#partition.binding();
    if (!NAMESPACE_PATTERN.test(binding.namespace) || !binding.corpusId || !binding.version) {
      return { ok: false, reason: 'knowledge-unavailable' };
    }
    if (binding.expiresAt !== undefined) {
      const expires = Date.parse(binding.expiresAt);
      if (!Number.isFinite(expires) || expires <= this.#now()) return { ok: false, reason: 'knowledge-expired' };
    }
    return { ok: true };
  }

  search(input: KnowledgeSearchInput): KnowledgeSearchResult {
    return this.#lexicalSearch(input);
  }

  /** Shared lexical packer so fallback metadata is measured in the same envelope as content. */
  #lexicalSearch(input: KnowledgeSearchInput, extras: LexicalExtras = {}): KnowledgeSearchResult {
    const binding = this.#partition.binding();
    if (typeof input?.query !== 'string') fail('knowledge/invalid-query');
    const query = input.query.trim();
    if (!query || codePointLength(query) > KNOWLEDGE_MAX_QUERY_CODE_POINTS) fail('knowledge/invalid-query');
    const availability = this.available();
    if (!availability.ok) {
      return { status: 'unavailable', corpusId: binding.corpusId, version: binding.version, items: [], truncated: false, limits: this.#searchLimits(), reason: availability.reason, ...extras };
    }
    const limit = clampInteger(input.limit, 1, this.#maxResults, this.#maxResults);
    const snapshotEntries = this.#partition.entries();
    const fingerprint = this.#lexicalFingerprint(binding, snapshotEntries, query);
    let offset = 0;
    if (input.cursor !== undefined) {
      const cursor = decodeCursor(input.cursor);
      if (cursor.v !== 1 || cursor.f !== fingerprint) fail('knowledge/invalid-cursor');
      if (typeof cursor.o !== 'number' || !Number.isInteger(cursor.o) || cursor.o < 0) fail('knowledge/invalid-cursor');
      offset = cursor.o;
    }
    const terms = termsOf(query);
    const ranked: Array<{ entry: KnowledgeEntry; score: number; snippet: string }> = [];
    for (const entry of snapshotEntries) {
      if (entry.workspaceId !== binding.workspaceId || entry.version !== binding.version || entry.namespace !== binding.namespace) continue;
      if (entry.text === undefined) continue;
      const rank = rankOf(entry, terms, query.toLowerCase());
      if (!rank.matched) continue;
      ranked.push({ entry, score: rank.score, snippet: rank.snippet });
    }
    ranked.sort((left, right) => right.score - left.score || (left.entry.id < right.entry.id ? -1 : left.entry.id > right.entry.id ? 1 : 0));
    const build = (count: number): KnowledgeSearchResult => {
      const packed = ranked.slice(offset, offset + count).map(item => ({
        citationId: knowledgeCitationId(binding, item.entry.id),
        id: item.entry.id,
        title: item.entry.title ?? item.entry.id,
        snippet: item.snippet,
        version: item.entry.version,
        namespace: item.entry.namespace,
        source: item.entry.source,
        score: item.score,
        ...(item.entry.evidence !== undefined ? { evidence: item.entry.evidence } : {}),
        ...(item.entry.knowledgeClass !== undefined ? { knowledgeClass: item.entry.knowledgeClass } : {}),
      }));
      const more = offset + packed.length < ranked.length;
      return {
        status: packed.length ? 'ok' : 'no_matches',
        corpusId: binding.corpusId,
        version: binding.version,
        items: packed,
        ...(more ? { nextCursor: encodeCursor({ v: 1, f: fingerprint, o: offset + packed.length, ...(extras.degraded ? { r: extras.reason } : {}) }) } : {}),
        truncated: more,
        limits: this.#searchLimits(),
        ...extras,
      };
    };
    let count = Math.min(limit, Math.max(0, ranked.length - offset));
    let result = build(count);
    while (count > 0 && Buffer.byteLength(JSON.stringify(result), 'utf8') > this.#maxResponseBytes) {
      count--;
      result = build(count);
    }
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > this.#maxResponseBytes) fail('knowledge/response-budget-exceeded');
    if (count === 0 && ranked.length > offset) fail('knowledge/response-budget-exceeded');
    return result;
  }

  /**
   * Hybrid/vector search over the same authorized partition. Default remains `search()` (lexical).
   * A missing backend/index degrades only when explicitly configured, and is reported as such.
   */
  async searchSemantic(input: KnowledgeSearchInput, dispatch: KnowledgeSemanticDispatch = {}): Promise<KnowledgeSearchResult> {
    if (!this.#semantic) return this.search(input);
    const binding = this.#partition.binding();
    if (typeof input?.query !== 'string') fail('knowledge/invalid-query');
    const query = input.query.trim();
    if (!query || codePointLength(query) > KNOWLEDGE_MAX_QUERY_CODE_POINTS) fail('knowledge/invalid-query');
    const availability = this.available();
    if (!availability.ok) {
      return { status: 'unavailable', corpusId: binding.corpusId, version: binding.version, items: [], truncated: false, limits: this.#searchLimits(), reason: availability.reason, retrieval: this.#semantic.mode };
    }
    const limit = clampInteger(input.limit, 1, this.#maxResults, this.#maxResults);
    const authorize = (): 'ok' | 'knowledge-unauthorized' | 'operation-canceled' => {
      if (dispatch.signal?.aborted) return 'operation-canceled';
      const auth = dispatch.authorize?.();
      if (auth === false) return 'knowledge-unauthorized';
      if (!this.available().ok) return 'knowledge-unauthorized';
      return 'ok';
    };
    const stop = (reason: 'knowledge-unauthorized' | 'operation-canceled'): KnowledgeSearchResult => ({
      status: 'unavailable', corpusId: binding.corpusId, version: binding.version, items: [],
      truncated: false, limits: this.#searchLimits(), reason: this.#semantic!.mode === 'hybrid' || this.#semantic!.mode === 'vector' ? reason : reason,
      retrieval: this.#semantic!.mode,
    });
    const degrade = (reason: 'embedding-unavailable' | 'vector-index-invalidated'): KnowledgeSearchResult => {
      // Authorization and cancellation are not backend failures: never leak lexical content then.
      const state = authorize();
      if (state !== 'ok') return stop(state);
      if (this.#semantic!.fallback === 'lexical') {
        // Metadata is part of every page's serialized envelope; the shared packer shrinks pages
        // and regenerates the continuation cursor instead of appending fields after measuring.
        return this.#lexicalSearch(input, { degraded: 'lexical-fallback', reason, retrieval: this.#semantic!.mode });
      }
      return {
        status: 'unavailable', corpusId: binding.corpusId, version: binding.version, items: [],
        truncated: false, limits: this.#searchLimits(), reason, retrieval: this.#semantic!.mode,
      };
    };

    let state = authorize();
    if (state !== 'ok') return stop(state);
    let fingerprint: EmbeddingFingerprint;
    try { fingerprint = this.#semantic.embedder.fingerprint(); } catch { return degrade('embedding-unavailable'); }
    const snapshotEntries = this.#partition.entries();
    const partitionDigest = knowledgePartitionDigest(binding, snapshotEntries);
    const lexicalFingerprint = this.#lexicalFingerprint(binding, snapshotEntries, query);

    // A cursor is a statement about one concrete page source. Validate it before any index build
    // or query embedding can run. A fallback page cursor continues as lexical fallback; a
    // semantic cursor is only valid against the already-loaded generation.
    let cursorPayload: { o: number } | undefined;
    let fallbackContinuation: LexicalExtras | undefined;
    if (input.cursor !== undefined) {
      const cursor = decodeCursor(input.cursor);
      if (cursor.v !== 1 || typeof cursor.f !== 'string') fail('knowledge/invalid-cursor');
      if (typeof cursor.o !== 'number' || !Number.isInteger(cursor.o) || cursor.o < 0) fail('knowledge/invalid-cursor');
      if (cursor.f === lexicalFingerprint) {
        if (this.#semantic!.fallback !== 'lexical') fail('knowledge/invalid-cursor');
        const reason: CursorReason = typeof cursor.r === 'string' && CURSOR_REASONS.has(cursor.r)
          ? cursor.r as CursorReason : 'embedding-unavailable';
        const continuationState = authorize();
        if (continuationState !== 'ok') return stop(continuationState);
        return this.#lexicalSearch(input, { degraded: 'lexical-fallback', reason, retrieval: this.#semantic!.mode });
      }
      if (!this.#semanticGeneration) fail('knowledge/invalid-cursor');
      cursorPayload = { o: cursor.o };
    }

    if (!this.#semanticIndexPromise) this.#semanticIndexPromise = this.#loadSemanticIndex(fingerprint, dispatch);
    const index = await this.#semanticIndexPromise;
    state = authorize();
    if (state !== 'ok') return stop(state);
    if (!index.ok) return degrade(index.reason === 'vector-index-invalidated' ? 'vector-index-invalidated' : 'embedding-unavailable');
    if (index.fingerprint.providerId !== fingerprint.providerId || index.fingerprint.modelId !== fingerprint.modelId
      || index.fingerprint.modelVersion !== fingerprint.modelVersion || index.fingerprint.dimension !== fingerprint.dimension
      || index.fingerprint.normalizerVersion !== fingerprint.normalizerVersion) {
      return degrade('vector-index-invalidated');
    }

    const fingerprintKey = sha256(JSON.stringify([
      binding.corpusId, binding.workspaceId, binding.version, binding.namespace,
      partitionDigest, index.generation, query,
      this.#semantic.mode, fingerprint.providerId, fingerprint.modelId, fingerprint.modelVersion, fingerprint.dimension, fingerprint.normalizerVersion,
    ]));
    let offset = 0;
    if (input.cursor !== undefined) {
      const cursor = decodeCursor(input.cursor);
      if (cursor.v !== 1 || cursor.f !== fingerprintKey) fail('knowledge/invalid-cursor');
      if (cursorPayload === undefined) fail('knowledge/invalid-cursor');
      offset = cursorPayload.o;
    }

    state = authorize();
    if (state !== 'ok') return stop(state);
    let queryVector: Float32Array;
    try {
      const embedded = await this.#semantic.embedder.embed([query], { ...(dispatch.signal ? { signal: dispatch.signal } : {}) });
      state = authorize();
      if (state !== 'ok') return stop(state); // late response is never consumed
      if (!Array.isArray(embedded) || embedded.length !== 1) return degrade('embedding-unavailable');
      const vector = embedded[0]!;
      if (!Array.isArray(vector) || vector.length !== fingerprint.dimension) return degrade('embedding-unavailable');
      queryVector = Float32Array.from(vector.map(value => {
        if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('invalid');
        return value;
      }));
    } catch { return degrade('embedding-unavailable'); }
    const terms = termsOf(query);
    const lexicalScores = new Map<string, number>();
    const snippets = new Map<string, string>();
    const candidates: Array<{ entry: KnowledgeEntry; score: number; snippet: string }> = [];
    let maxLexical = 0;
    for (const entry of snapshotEntries) {
      if (entry.workspaceId !== binding.workspaceId || entry.version !== binding.version || entry.namespace !== binding.namespace) continue;
      if (entry.text === undefined) continue;
      const rank = rankOf(entry, terms, query.toLowerCase());
      const lexical = rank.matched ? rank.score : 0;
      if (lexical > maxLexical) maxLexical = lexical;
      lexicalScores.set(entry.id, lexical);
      if (rank.matched) snippets.set(entry.id, rank.snippet);
    }
    for (const entry of snapshotEntries) {
      if (entry.workspaceId !== binding.workspaceId || entry.version !== binding.version || entry.namespace !== binding.namespace) continue;
      if (entry.text === undefined) continue;
      const vector = index.vectors.get(entry.id);
      if (!vector) continue;
      const similarity = cosineSimilarity(queryVector, vector);
      const lexical = lexicalScores.get(entry.id) ?? 0;
      const lexicalNorm = maxLexical > 0 ? lexical / maxLexical : 0;
      if (this.#semantic.mode === 'vector') {
        if (similarity < this.#minSemanticScore) continue;
        candidates.push({ entry, score: similarity, snippet: snippets.get(entry.id) ?? semanticSnippet(entry.text) });
        continue;
      }
      if (lexical === 0 && similarity < this.#minSemanticScore) continue;
      const hybrid = 0.5 * lexicalNorm + 0.5 * Math.max(0, similarity);
      candidates.push({ entry, score: hybrid, snippet: snippets.get(entry.id) ?? semanticSnippet(entry.text) });
    }
    candidates.sort((left, right) => right.score - left.score || (left.entry.id < right.entry.id ? -1 : left.entry.id > right.entry.id ? 1 : 0));
    const build = (count: number): KnowledgeSearchResult => {
      const packed = candidates.slice(offset, offset + count).map(item => ({
        citationId: knowledgeCitationId(binding, item.entry.id),
        id: item.entry.id,
        title: item.entry.title ?? item.entry.id,
        snippet: item.snippet,
        version: item.entry.version,
        namespace: item.entry.namespace,
        source: item.entry.source,
        score: Number(item.score.toFixed(6)),
        ...(item.entry.evidence !== undefined ? { evidence: item.entry.evidence } : {}),
        ...(item.entry.knowledgeClass !== undefined ? { knowledgeClass: item.entry.knowledgeClass } : {}),
      }));
      const more = offset + packed.length < candidates.length;
      return {
        status: packed.length ? 'ok' : 'no_matches',
        corpusId: binding.corpusId,
        version: binding.version,
        items: packed,
        ...(more ? { nextCursor: encodeCursor({ v: 1, f: fingerprintKey, o: offset + packed.length }) } : {}),
        truncated: more,
        limits: this.#searchLimits(),
        retrieval: this.#semantic!.mode,
        semantic: {
          providerId: fingerprint.providerId, modelId: fingerprint.modelId,
          modelVersion: fingerprint.modelVersion, dimension: fingerprint.dimension,
        },
      };
    };
    let count = Math.min(limit, Math.max(0, candidates.length - offset));
    let result = build(count);
    while (count > 0 && Buffer.byteLength(JSON.stringify(result), 'utf8') > this.#maxResponseBytes) {
      count--;
      result = build(count);
    }
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > this.#maxResponseBytes) fail('knowledge/response-budget-exceeded');
    if (count === 0 && candidates.length > offset) fail('knowledge/response-budget-exceeded');
    return result;
  }

  async #loadSemanticIndex(fingerprint: EmbeddingFingerprint, dispatch: KnowledgeSemanticDispatch): Promise<KnowledgeVectorIndexResult> {
    try {
      const result = await this.#semantic!.index(dispatch);
      if (result.ok) this.#semanticGeneration = result.generation;
      this.#semanticSummary = {
        ...this.#semanticSummary,
        index: result.ok ? 'loaded' : (result.reason === 'vector-index-invalidated' ? 'invalidated' : 'unavailable'),
        ...(result.ok ? { fingerprint, generation: result.generation } : {}),
      };
      return result;
    } catch {
      this.#semanticSummary = { ...this.#semanticSummary, index: 'unavailable' };
      return { ok: false, reason: 'vector-index-unavailable' };
    }
  }

  read(input: KnowledgeReadInput): KnowledgeReadResult {
    const binding = this.#partition.binding();
    if (typeof input?.id !== 'string' || !input.id || Buffer.byteLength(input.id, 'utf8') > KNOWLEDGE_MAX_ID_BYTES) fail('knowledge/invalid-query');
    if (input.cursor !== undefined && input.offset !== undefined) fail('knowledge/invalid-cursor');
    const availability = this.available();
    if (!availability.ok) {
      return { status: 'unavailable', corpusId: binding.corpusId, id: input.id, reason: availability.reason };
    }
    const entry = this.#partition.lookup(input.id);
    if (!entry || entry.workspaceId !== binding.workspaceId || entry.version !== binding.version || entry.namespace !== binding.namespace) {
      return { status: 'not_found', corpusId: binding.corpusId, id: input.id };
    }
    if (input.version !== undefined && input.version !== entry.version) {
      return { status: 'version-mismatch', corpusId: binding.corpusId, id: input.id };
    }
    const digest = sha256(entry.text);
    if (input.digest !== undefined && input.digest !== digest) {
      return { status: 'digest-mismatch', corpusId: binding.corpusId, id: input.id };
    }
    const buffer = Buffer.from(entry.text, 'utf8');
    const totalBytes = buffer.length;
    const readFingerprint = sha256(JSON.stringify([binding.corpusId, binding.workspaceId, binding.version, binding.namespace, entry.id, digest]));
    let rawOffset = input.offset ?? 0;
    if (input.cursor !== undefined) {
      const cursor = decodeCursor(input.cursor);
      if (cursor.v !== 1 || cursor.f !== readFingerprint) fail('knowledge/read-cursor-mismatch');
      if (typeof cursor.o !== 'number' || !Number.isInteger(cursor.o) || cursor.o < 0) fail('knowledge/invalid-cursor');
      rawOffset = cursor.o;
    }
    if (!Number.isInteger(rawOffset) || rawOffset < 0 || rawOffset > totalBytes) fail('knowledge/invalid-offset');
    let maxBytes: number;
    if (input.maxBytes === undefined) maxBytes = this.#maxReadBytes;
    else {
      if (!Number.isInteger(input.maxBytes) || input.maxBytes < 4) fail('knowledge/read-budget-too-small');
      maxBytes = Math.min(input.maxBytes, this.#maxReadBytes);
    }
    const start = alignDown(buffer, rawOffset);
    const chunk = utf8Chunk(buffer, start, maxBytes);
    const response: KnowledgeReadResult = {
      status: 'ok',
      corpusId: binding.corpusId,
      version: entry.version,
      namespace: entry.namespace,
      citationId: knowledgeCitationId(binding, entry.id),
      id: entry.id,
      title: entry.title ?? entry.id,
      source: entry.source,
      ...(entry.evidence !== undefined ? { evidence: entry.evidence } : {}),
      ...(entry.knowledgeClass !== undefined ? { knowledgeClass: entry.knowledgeClass } : {}),
      text: chunk.text,
      offset: start,
      ...(chunk.nextOffset < totalBytes ? {
        nextOffset: chunk.nextOffset,
        nextCursor: encodeCursor({ v: 1, f: readFingerprint, o: chunk.nextOffset }),
      } : {}),
      byteLength: chunk.nextOffset - start,
      totalBytes,
      done: chunk.nextOffset >= totalBytes,
      digest,
      limits: { maxChunkBytes: maxBytes, maxResponseBytes: this.#maxReadResponseBytes },
    };
    if (Buffer.byteLength(JSON.stringify(response), 'utf8') > this.#maxReadResponseBytes) fail('knowledge/response-budget-exceeded');
    return response;
  }

  #lexicalFingerprint(binding: KnowledgeBinding, entries: readonly KnowledgeEntry[], query: string): string {
    return sha256(JSON.stringify([
      binding.corpusId, binding.workspaceId, binding.version, binding.namespace,
      knowledgePartitionDigest(binding, entries), query,
    ]));
  }

  #searchLimits() { return { maxResults: this.#maxResults, maxBytes: this.#maxResponseBytes }; }
}
