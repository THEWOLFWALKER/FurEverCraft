import { createHash } from 'node:crypto';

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

export type KnowledgeEntry = {
  readonly id: string;
  readonly title?: string;
  readonly text: string;
  readonly source: string;
  readonly version: string;
  readonly namespace: string;
  readonly workspaceId: string;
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

function termsOf(query: string): string[] {
  const lowered = query.toLowerCase();
  const words = lowered.split(/[\s,，。；;、]+/).filter(Boolean);
  return [...new Set([lowered, ...words])];
}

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
};

export type KnowledgeSearchResult = {
  readonly status: 'ok' | 'no_matches' | 'unavailable';
  readonly corpusId: string;
  readonly version: string;
  readonly items: readonly KnowledgeSearchHit[];
  readonly nextCursor?: string;
  readonly truncated: boolean;
  readonly limits: { readonly maxResults: number; readonly maxBytes: number };
  readonly reason?: 'knowledge-expired' | 'knowledge-unavailable';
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

  constructor(options: KnowledgeSourceOptions) {
    this.#partition = options.partition;
    this.#now = options.now ?? Date.now;
    this.#maxResults = clampInteger(options.maxResults, 1, KNOWLEDGE_MAX_RESULTS, 5);
    this.#maxResponseBytes = clampInteger(options.maxResponseBytes, 1024, KNOWLEDGE_MAX_RESPONSE_BYTES, 16 * 1024);
    this.#maxReadBytes = clampInteger(options.maxReadBytes, 4, KNOWLEDGE_MAX_READ_BYTES, 2048);
    this.#maxReadResponseBytes = clampInteger(options.maxReadResponseBytes, 1024, KNOWLEDGE_MAX_READ_RESPONSE_BYTES, 16 * 1024);
  }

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
    const binding = this.#partition.binding();
    if (typeof input?.query !== 'string') fail('knowledge/invalid-query');
    const query = input.query.trim();
    if (!query || codePointLength(query) > KNOWLEDGE_MAX_QUERY_CODE_POINTS) fail('knowledge/invalid-query');
    const availability = this.available();
    if (!availability.ok) {
      return { status: 'unavailable', corpusId: binding.corpusId, version: binding.version, items: [], truncated: false, limits: this.#searchLimits(), reason: availability.reason };
    }
    const limit = clampInteger(input.limit, 1, this.#maxResults, this.#maxResults);
    const fingerprint = sha256(JSON.stringify([binding.corpusId, binding.workspaceId, binding.version, binding.namespace, query]));
    let offset = 0;
    if (input.cursor !== undefined) {
      const cursor = decodeCursor(input.cursor);
      if (cursor.v !== 1 || cursor.f !== fingerprint) fail('knowledge/invalid-cursor');
      if (typeof cursor.o !== 'number' || !Number.isInteger(cursor.o) || cursor.o < 0) fail('knowledge/invalid-cursor');
      offset = cursor.o;
    }
    const terms = termsOf(query);
    const ranked: Array<{ entry: KnowledgeEntry; score: number; snippet: string }> = [];
    for (const entry of this.#partition.entries()) {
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
      }));
      const more = offset + packed.length < ranked.length;
      return {
        status: packed.length ? 'ok' : 'no_matches',
        corpusId: binding.corpusId,
        version: binding.version,
        items: packed,
        ...(more ? { nextCursor: encodeCursor({ v: 1, f: fingerprint, o: offset + packed.length }) } : {}),
        truncated: more,
        limits: this.#searchLimits(),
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

  #searchLimits() { return { maxResults: this.#maxResults, maxBytes: this.#maxResponseBytes }; }
}
