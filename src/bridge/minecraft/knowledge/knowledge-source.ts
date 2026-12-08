import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  MAX_KNOWLEDGE_ITEMS,
  knowledgeFactMatchesScope,
  resolveKnowledgeScope,
} from '../../../autonomous/knowledge.js';
import type { StableScope } from '../../../contracts/context.js';

/**
 * Read-only Minecraft knowledge source adapter (Goal rev20, MC-specific stage).
 *
 * Design constraints from the independent review:
 * - The corpus port is a bounded, **scope/release/namespace-bound** index with point lookup. The
 *   query path never materialises a whole release, never sees rows outside the authorized
 *   partition, and never slices a full in-memory result array to fake a bounded scan.
 * - Authorization is an explicit witness adapter call per request; shape validation of a scope is
 *   not authorization. No scope can arrive through query input.
 * - The public response is a function of the authorized visible rows and the contract only: no
 *   exclusion counters, global offsets/watermarks or whole-library hit counts are exposed.
 * - Budgets measure the complete serialized UTF-8 response (including cursor/limits), not just hits.
 * - Reads are point lookups by ID; missing is uniformly unreadable and never synthesized as `null`.
 *
 * Declared knowledge only, never a live world observation. Lexical search only; no vector,
 * semantic, harness or game wiring is implemented or claimed.
 */

export type McKnowledgeNamespace = 'rule' | 'example';
export type McKnowledgeScope = {
  readonly serverProfileId?: string;
  readonly accountId?: string;
  readonly worldGenerationId?: string;
  readonly dimensionId?: string;
};
export type McKnowledgeScopeKind = 'global' | 'server';

export type McKnowledgeReleaseInfo = {
  readonly releaseId: string;
  readonly version: string;
  readonly createdAt?: string;
};

/** Minimal, provenance-bearing source view. */
export type McKnowledgeCorpusSource = {
  readonly sourceId: string;
  readonly version: string;
  readonly kind: 'verified-rules' | 'examples' | 'reference' | 'fixture';
  readonly verified: boolean;
  readonly integrity?: 'verified' | 'failed';
  readonly inherited?: boolean;
  readonly evidence?: 'file-verified' | 'candidate-inherited-unverified' | 'synthetic-contract' | 'none';
};

export type McKnowledgeCorpusEntry = {
  readonly id: string;
  readonly namespace: McKnowledgeNamespace;
  readonly predicate: string;
  readonly subject?: string;
  readonly value: unknown;
  readonly sourceId: string;
  readonly sourceVersion: string;
  readonly scopeKind?: McKnowledgeScopeKind;
  readonly scope?: McKnowledgeScope;
};

/** One row of a scoped index, with the source metadata resolved at trusted ingest. */
export type McKnowledgeIndexEntry = {
  readonly entry: McKnowledgeCorpusEntry;
  readonly source: McKnowledgeCorpusSource;
};

/** Complete state of one visible (namespace,id) after admission and grouping. */
export type McKnowledgeIdentitySlot =
  | { readonly state: 'conflict'; readonly id: string }
  | { readonly state: 'entry'; readonly id: string; readonly row: McKnowledgeIndexEntry;
      readonly duplicates: number; readonly body: string; readonly digest: string };

export type McKnowledgeIndexPage = {
  readonly entries: readonly McKnowledgeIdentitySlot[];
  /** Next scoped identity position, required when the page is not complete. */
  readonly nextPosition?: number;
  readonly complete: boolean;
};

/** A prepared partition. Strictly increasing complete identity slots, never raw bucket prefixes. */
export interface McKnowledgeScopedIndex {
  readonly releaseId: string;
  readonly releaseVersion: string;
  /** Stable fingerprint of the immutable visible partition, not of excluded or raw rows. */
  readonly generation: string;
  /** True only for a port explicitly retaining a prefix of whole slots. */
  readonly truncated: boolean;
  readonly slotCount: number;
  page(input: { readonly position: number; readonly limit: number }): McKnowledgeIndexPage;
  lookup(id: string): McKnowledgeIdentitySlot | undefined;
}

export type McKnowledgeReleaseState = {
  readonly releaseId: string;
  readonly version: string;
  readonly integrity?: 'verified' | 'failed';
};

/**
 * Future-neutral read-only corpus port. A harness, CLI, bridge, game session binder or test can
 * implement it without importing this repository's runtime.
 */
export interface McKnowledgeCorpus {
  listReleases(): readonly McKnowledgeReleaseInfo[];
  inspectRelease(releaseId: string): McKnowledgeReleaseState | undefined;
  openIndex(request: {
    readonly releaseId: string;
    readonly namespace: McKnowledgeNamespace;
    readonly scope: McKnowledgeScope;
    readonly scopeKey: string;
  }): McKnowledgeScopedIndex | undefined;
}

export type McKnowledgeAuthorization =
  | { readonly status: 'authorized'; readonly scope: McKnowledgeScope; readonly witness: string }
  | { readonly status: 'denied'; readonly reason: string }
  | { readonly status: 'unresolved'; readonly missing: readonly string[] };

/**
 * Per-request authorization adapter. The scope must come from a bound game-session/authority, never
 * from query input or the model. The witness proves the adapter produced the authorization.
 */
export interface McKnowledgeAuthorizer {
  authorize(): McKnowledgeAuthorization;
}

export type McKnowledgeKnowledgeClass = 'rule' | 'reference' | 'example';
export type McKnowledgeEvidence = 'verified' | 'candidate-inherited-unverified';

export const MC_KNOWLEDGE_CAPABILITIES = Object.freeze({
  lexicalSearch: 'implemented' as const,
  vectorSearch: 'not-implemented' as const,
  semanticSearch: 'not-implemented' as const,
  liveObservation: 'not-provided' as const,
  harnessRegistry: 'not-connected' as const,
  authority: 'declared-knowledge' as const,
  readonly: true as const,
});

/** Reuse the core bound so there is never a second competing "max knowledge items" number. */
export const MC_KNOWLEDGE_MAX_HITS = MAX_KNOWLEDGE_ITEMS;
export const MC_KNOWLEDGE_MAX_RESPONSE_BYTES = 16 * 1024;
export const MC_KNOWLEDGE_MIN_RESPONSE_BYTES = 2048;
export const MC_KNOWLEDGE_MAX_SCAN_ENTRIES = 500;
export const MC_KNOWLEDGE_MAX_SNIPPET_CODE_POINTS = 96;
export const MC_KNOWLEDGE_MAX_TITLE_CODE_POINTS = 160;
export const MC_KNOWLEDGE_MAX_READ_BYTES = 8192;
export const MC_KNOWLEDGE_MAX_READ_RESPONSE_BYTES = 16 * 1024;
export const MC_KNOWLEDGE_MAX_QUERY_CODE_POINTS = 200;
export const MC_KNOWLEDGE_MAX_CURSOR_BYTES = 4096;
export const MC_KNOWLEDGE_MAX_ID_BYTES = 2048;
const WITNESS_CONTEXT = 'mc-knowledge-authorizer-v1';

export type McKnowledgeHit = {
  readonly id: string;
  readonly title: string;
  readonly snippet: string;
  /** Actual fact source version, not the release version. */
  readonly version: string;
  readonly source: string;
  readonly namespace: McKnowledgeNamespace;
  readonly releaseId: string;
  readonly releaseVersion: string;
  readonly knowledgeClass: McKnowledgeKnowledgeClass;
  readonly evidence: McKnowledgeEvidence;
  readonly match: 'title' | 'snippet';
  /** Identical visible content from the same source was matches into this hit. */
  readonly duplicates: number;
};

export type McKnowledgeSearchInput = {
  readonly releaseId: string;
  readonly query: string;
  /** Defaults to `['rule']`. `reference` is a source kind, not a namespace. */
  readonly namespaces?: readonly McKnowledgeNamespace[];
  readonly limit?: number;
  readonly cursor?: string;
};

export type McKnowledgeSearchResult = {
  readonly status: 'hits' | 'no_matches';
  readonly releaseId: string;
  readonly releaseVersion: string;
  readonly query: string;
  readonly namespaces: readonly McKnowledgeNamespace[];
  readonly items: readonly McKnowledgeHit[];
  readonly nextCursor?: string;
  readonly truncated: boolean;
  /** True only when the entire reachable authorized prefix was traversed in this call. */
  readonly completeScan: boolean;
  /** Exact count within the authorized visible set; only present when `completeScan` is true. */
  readonly totalMatches?: number;
  readonly limits: {
    readonly maxHits: number;
    readonly maxBytes: number;
    readonly maxScanEntries: number;
    readonly maxSnippetCodePoints: number;
  };
  readonly authority: 'declared-knowledge';
  readonly capabilities: typeof MC_KNOWLEDGE_CAPABILITIES;
};

export type McKnowledgeReadInput = {
  readonly releaseId: string;
  readonly namespace: McKnowledgeNamespace;
  readonly id: string;
  /** Expected fact source version; a mismatch fails closed. */
  readonly version?: string;
  /** Expected SHA-256 of the immutable entry text; a mismatch fails closed. */
  readonly digest?: string;
  /** Byte offset for random access. Aligned down to a UTF-8 code-point boundary. */
  readonly offset?: number;
  /** Bound continuation cursor returned by a previous read. */
  readonly cursor?: string;
  /** Chunk payload limit; may only lower the configured maximum. */
  readonly maxBytes?: number;
};

export type McKnowledgeReadResult =
  | {
    readonly status: 'entry';
    readonly releaseId: string;
    readonly releaseVersion: string;
    readonly namespace: McKnowledgeNamespace;
    readonly id: string;
    readonly title: string;
    readonly version: string;
    readonly source: string;
    readonly knowledgeClass: McKnowledgeKnowledgeClass;
    readonly evidence: McKnowledgeEvidence;
    readonly contentType: 'application/json' | 'text/plain';
    readonly text: string;
    readonly offset: number;
    readonly nextOffset?: number;
    /** Bound continuation; rejects stale release/namespace/version/digest views. */
    readonly nextCursor?: string;
    readonly byteLength: number;
    readonly totalBytes: number;
    readonly done: boolean;
    readonly digest: string;
    readonly limits: { readonly maxChunkBytes: number; readonly maxResponseBytes: number };
    readonly authority: 'declared-knowledge';
  }
  | {
    readonly status: 'not_found';
    readonly releaseId: string;
    readonly namespace: McKnowledgeNamespace;
    readonly id: string;
    readonly authority: 'declared-knowledge';
  };

export type McKnowledgeSourceOptions = {
  corpus: McKnowledgeCorpus;
  authorizer: McKnowledgeAuthorizer;
  /** HMAC secret shared with the authorizer wiring; the adapter refuses unwitnessed scopes. */
  witnessSecret: string;
  maxHits?: number;
  maxScanEntriesPerPage?: number;
  maxResponseBytes?: number;
  maxSnippetCodePoints?: number;
  maxReadBytes?: number;
  maxReadResponseBytes?: number;
};

const NAMESPACE_ORDER: readonly McKnowledgeNamespace[] = ['rule', 'example'];

function fail(code: string, detail?: string): never {
  throw new Error(detail === undefined ? code : `${code}:${detail}`);
}

function clampInteger(value: number | undefined, minimum: number, maximum: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(value)));
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** HMAC witness for a resolved scope key. Shared by the authorizer factory and the adapter. */
export function witnessForScope(secret: string, scopeKey: string): string {
  if (typeof secret !== 'string' || secret.length < 16) fail('mc-knowledge-witness-secret-invalid');
  return createHmac('sha256', secret).update(`${WITNESS_CONTEXT}:${scopeKey}`).digest('base64url');
}

function sameWitness(actual: unknown, expected: string): boolean {
  if (typeof actual !== 'string' || actual.length !== expected.length) return false;
  const left = Buffer.from(actual, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/** This boundary accepts four short scalar IDs, never a scope object requiring an arbitrary walk. */
export function resolveMcKnowledgeScope(value: unknown) {
  if (!value || typeof value !== 'object') return { status: 'unresolved', missing: ['scope'] } as const;
  const { serverProfileId, accountId, worldGenerationId, dimensionId, dimension } = value as McKnowledgeScope & { dimension?: unknown };
  const scope = { serverProfileId, accountId, worldGenerationId, dimensionId: dimensionId ?? dimension };
  const missing = Object.entries(scope).filter(([, id]) =>
    typeof id !== 'string' || !id || id.length > 512 || Buffer.byteLength(id, 'utf8') > 512).map(([key]) => key);
  if (missing.length) return { status: 'unresolved', missing } as const;
  return resolveKnowledgeScope(scope);
}

/**
 * Reference authorization adapter for a real consumer: it reads a *bound session* binding, not
 * query input. `resolveKnowledgeScope` only validates shape; authorization comes from the binding
 * state and is witnessed with the shared secret.
 */
export function createBoundSessionAuthorizer(input: { bind: () => unknown; witnessSecret: string }): McKnowledgeAuthorizer {
  if (typeof input.bind !== 'function') fail('mc-knowledge-binding-missing');
  if (typeof input.witnessSecret !== 'string' || input.witnessSecret.length < 16) fail('mc-knowledge-witness-secret-invalid');
  return {
    authorize: () => {
      let bound: unknown;
      try { bound = input.bind(); } catch { return { status: 'unresolved', missing: ['binding'] }; }
      if (!bound || typeof bound !== 'object') return { status: 'unresolved', missing: ['binding'] };
      const record = bound as Record<string, unknown>;
      if (record.state === 'unbound' || record.bound === false) return { status: 'denied', reason: 'session-unbound' };
      if (record.state !== 'bound') return { status: 'denied', reason: 'session-unbound' };
      const scopeValue = record.scope;
      if (!scopeValue || typeof scopeValue !== 'object') return { status: 'unresolved', missing: ['scope'] };
      const resolution = resolveMcKnowledgeScope(scopeValue);
      if (resolution.status !== 'resolved') return { status: 'unresolved', missing: resolution.missing };
      return { status: 'authorized', scope: scopeValue as McKnowledgeScope, witness: witnessForScope(input.witnessSecret, resolution.scopeKey) };
    },
  };
}

export function stableJson(value: unknown): string {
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

function codePoints(text: string): string[] {
  return Array.from(text);
}

function truncateDisplay(text: string, maximum: number): string {
  const points = codePoints(text);
  if (points.length <= maximum) return text;
  return `${points.slice(0, maximum - 1).join('')}…`;
}

function displayText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function makeTitle(predicate: string, subject: string | undefined): string {
  return truncateDisplay(subject ? `${predicate} ${subject}` : predicate, MC_KNOWLEDGE_MAX_TITLE_CODE_POINTS);
}

function knowledgeClassOf(entry: McKnowledgeCorpusEntry, source: McKnowledgeCorpusSource): McKnowledgeKnowledgeClass {
  if (entry.namespace === 'example' || !source.verified) return 'example';
  if (source.kind === 'reference') return 'reference';
  return 'rule';
}

function evidenceOf(source: McKnowledgeCorpusSource): McKnowledgeEvidence {
  return source.inherited === true || source.evidence === 'candidate-inherited-unverified'
    ? 'candidate-inherited-unverified'
    : 'verified';
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeNamespaces(input: readonly McKnowledgeNamespace[] | undefined): readonly McKnowledgeNamespace[] {
  if (input === undefined) return ['rule'];
  if (!Array.isArray(input) || input.length === 0 || input.length > 2) fail('mc-knowledge-namespace-empty');
  const requested = new Set<McKnowledgeNamespace>();
  for (const namespace of input) {
    if (namespace !== 'rule' && namespace !== 'example') fail('mc-knowledge-namespace-unsupported', String(namespace));
    requested.add(namespace);
  }
  return NAMESPACE_ORDER.filter(namespace => requested.has(namespace));
}

function normalizeQuery(query: string): { raw: string; matched: string } {
  if (typeof query !== 'string' || query.length > 4096) fail('mc-knowledge-query-invalid', 'not-a-string');
  const raw = query.trim();
  if (!raw) fail('mc-knowledge-query-invalid', 'empty');
  if (codePoints(raw).length > MC_KNOWLEDGE_MAX_QUERY_CODE_POINTS) fail('mc-knowledge-query-too-long', String(codePoints(raw).length));
  return { raw, matched: raw.toLowerCase() };
}

function requireString(value: unknown, code: string): string {
  if (typeof value !== 'string' || !value || value.length > MC_KNOWLEDGE_MAX_ID_BYTES ||
      Buffer.byteLength(value, 'utf8') > MC_KNOWLEDGE_MAX_ID_BYTES) fail(code);
  return value;
}

type PreparedValue = {
  entry: McKnowledgeCorpusEntry;
  title: string;
  body: string;
  digest: string;
  duplicates: number;
  knowledgeClass: McKnowledgeKnowledgeClass;
  evidence: McKnowledgeEvidence;
};

type PreparedEntry = PreparedValue & { match: 'title' | 'snippet' };

export function indexRowIsVisible(
  row: McKnowledgeIndexEntry, namespace: McKnowledgeNamespace, scope: StableScope,
): boolean {
  const entry = row?.entry;
  const source = row?.source;
  return Boolean(entry && typeof entry.id === 'string' && entry.id &&
    Buffer.byteLength(entry.id, 'utf8') <= MC_KNOWLEDGE_MAX_ID_BYTES && entry.namespace === namespace &&
    typeof entry.predicate === 'string' && entry.predicate &&
    (entry.subject === undefined || typeof entry.subject === 'string') && entry.value !== undefined &&
    knowledgeFactMatchesScope(entry, scope) && source && typeof source.sourceId === 'string' && source.sourceId &&
    source.sourceId === entry.sourceId && typeof source.version === 'string' && source.version &&
    source.integrity !== 'failed' && entry.sourceVersion === source.version && source.verified === (namespace === 'rule'));
}

const CURSOR_PREFIX = 'mc2.';
const CURSOR_POSITION_BYTES = 9; // uint8 namespace ordinal + uint64 next slot or byte offset
const CURSOR_PAYLOAD_BYTES = CURSOR_POSITION_BYTES + 32;
type CursorKind = 'search' | 'read';

function cursorMac(secret: string, kind: CursorKind, binding: string, position: Buffer): Buffer {
  return createHmac('sha256', secret).update(`mc-knowledge-cursor-v2:${kind}:`)
    .update(binding, 'hex').update(position).digest();
}

function encodeCursor(secret: string, kind: CursorKind, binding: string, n: number, position: number): string {
  const payload = Buffer.alloc(CURSOR_PAYLOAD_BYTES);
  payload.writeUInt8(n);
  payload.writeBigUInt64BE(BigInt(position), 1);
  cursorMac(secret, kind, binding, payload.subarray(0, CURSOR_POSITION_BYTES)).copy(payload, CURSOR_POSITION_BYTES);
  return `${CURSOR_PREFIX}${payload.toString('base64url')}`;
}

function decodeCursor(cursor: unknown, secret: string, kind: CursorKind, binding: string): { n: number; position: number } {
  const code = kind === 'search' ? 'mc-knowledge-invalid-cursor' : 'mc-knowledge-read-cursor-mismatch';
  if (typeof cursor !== 'string' || cursor.length > MC_KNOWLEDGE_MAX_CURSOR_BYTES ||
      cursor.length !== CURSOR_PREFIX.length + Math.ceil(CURSOR_PAYLOAD_BYTES * 4 / 3) || !cursor.startsWith(CURSOR_PREFIX)) fail(code);
  const body = cursor.slice(CURSOR_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) fail(code);
  const payload = Buffer.from(body, 'base64url');
  if (payload.length !== CURSOR_PAYLOAD_BYTES || payload.toString('base64url') !== body) fail(code);
  const expected = cursorMac(secret, kind, binding, payload.subarray(0, CURSOR_POSITION_BYTES));
  if (!timingSafeEqual(payload.subarray(CURSOR_POSITION_BYTES), expected)) fail(code);
  const position = payload.readBigUInt64BE(1);
  if (position > BigInt(Number.MAX_SAFE_INTEGER)) fail(code);
  return { n: payload.readUInt8(0), position: Number(position) };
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
  if (end === start && start < buffer.length) {
    // maxBytes is validated to be at least the largest UTF-8 scalar (4), so this cannot silently
    // overflow the payload contract; it is a defensive fail-closed branch.
    fail('mc-knowledge-read-budget-too-small', String(maxBytes));
  }
  return { text: buffer.subarray(start, end).toString('utf8'), nextOffset: end };
}

/** Read-only bounded adapter over authorized knowledge partitions. */
export class McKnowledgeSource {
  readonly #corpus: McKnowledgeCorpus;
  readonly #authorizer: McKnowledgeAuthorizer;
  readonly #witnessSecret: string;
  readonly #maxHits: number;
  readonly #maxScanEntriesPerPage: number;
  readonly #maxResponseBytes: number;
  readonly #maxSnippetCodePoints: number;
  readonly #maxReadBytes: number;
  readonly #maxReadResponseBytes: number;

  constructor(options: McKnowledgeSourceOptions) {
    if (!options || !options.corpus) fail('mc-knowledge-corpus-missing');
    if (!options.authorizer || typeof options.authorizer.authorize !== 'function') fail('mc-knowledge-authorizer-missing');
    if (typeof options.witnessSecret !== 'string' || options.witnessSecret.length < 16) fail('mc-knowledge-witness-secret-invalid');
    this.#corpus = options.corpus;
    this.#authorizer = options.authorizer;
    this.#witnessSecret = options.witnessSecret;
    this.#maxHits = clampInteger(options.maxHits, 1, MC_KNOWLEDGE_MAX_HITS, 8);
    this.#maxScanEntriesPerPage = clampInteger(options.maxScanEntriesPerPage, 1, MC_KNOWLEDGE_MAX_SCAN_ENTRIES, 200);
    this.#maxResponseBytes = clampInteger(options.maxResponseBytes, MC_KNOWLEDGE_MIN_RESPONSE_BYTES, MC_KNOWLEDGE_MAX_RESPONSE_BYTES, 4096);
    this.#maxSnippetCodePoints = clampInteger(options.maxSnippetCodePoints, 16, 240, MC_KNOWLEDGE_MAX_SNIPPET_CODE_POINTS);
    this.#maxReadBytes = clampInteger(options.maxReadBytes, 4, MC_KNOWLEDGE_MAX_READ_BYTES, 2048);
    this.#maxReadResponseBytes = clampInteger(options.maxReadResponseBytes, 1024, MC_KNOWLEDGE_MAX_READ_RESPONSE_BYTES, 16 * 1024);
  }

  capabilities(): typeof MC_KNOWLEDGE_CAPABILITIES { return MC_KNOWLEDGE_CAPABILITIES; }

  listReleases(): readonly McKnowledgeReleaseInfo[] {
    return this.#corpus.listReleases().map(item => ({ releaseId: item.releaseId, version: item.version, ...(item.createdAt ? { createdAt: item.createdAt } : {}) }));
  }

  /** Bounded lexical search over authorized partitions. */
  search(input: McKnowledgeSearchInput): McKnowledgeSearchResult {
    const releaseId = requireString(input?.releaseId, 'mc-knowledge-release-id-invalid');
    const query = normalizeQuery(input.query);
    const namespaces = normalizeNamespaces(input.namespaces);
    const limit = clampInteger(input.limit, 1, this.#maxHits, this.#maxHits);
    const authorization = this.#authorize();
    const release = this.#requireRelease(releaseId);
    const indexes = namespaces.map(namespace => this.#requireIndex(release, namespace, authorization));
    const fingerprint = sha256(JSON.stringify([
      releaseId, release.version, sha256(authorization.scopeKey), namespaces, query.raw,
      indexes.map(index => index.generation),
    ]));
    const start = input.cursor === undefined
      ? { n: 0, position: 0 }
      : decodeCursor(input.cursor, this.#witnessSecret, 'search', fingerprint);
    if (start.n >= indexes.length || start.position > indexes[start.n]!.slotCount) fail('mc-knowledge-invalid-cursor');

    const matches: Array<PreparedEntry & { n: number; end: number }> = [];
    let namespaceIndex = start.n;
    let position = start.position;
    let visited = 0;
    const provenComplete = indexes.every(index => !index.truncated);
    while (namespaceIndex < namespaces.length) {
      const namespace = namespaces[namespaceIndex]!;
      const index = indexes[namespaceIndex]!;
      if (position === index.slotCount) {
        namespaceIndex++;
        position = 0;
        continue;
      }
      if (visited === this.#maxScanEntriesPerPage) break;
      let last: string | undefined;
      while (position < index.slotCount && visited < this.#maxScanEntriesPerPage) {
        const pageLimit = Math.min(this.#maxScanEntriesPerPage - visited, 64);
        const count = Math.min(pageLimit, index.slotCount - position);
        const end = position + count;
        const page = index.page({ position, limit: pageLimit });
        if (!Array.isArray(page.entries) || page.entries.length !== count) fail('mc-knowledge-corpus-contract-violation', 'page-size');
        const done = end === index.slotCount;
        if (page.complete !== done || page.nextPosition !== (done ? undefined : end)) {
          fail('mc-knowledge-corpus-contract-violation', 'page-continuation');
        }
        for (const slot of page.entries) {
          visited++;
          position++;
          if (!slot || typeof slot.id !== 'string' || !slot.id || Buffer.byteLength(slot.id, 'utf8') > MC_KNOWLEDGE_MAX_ID_BYTES ||
              (last !== undefined && compareText(last, slot.id) >= 0)) fail('mc-knowledge-corpus-contract-violation', 'page-order');
          last = slot.id;
          const prepared = this.#prepare(slot, namespace, authorization.scope);
          if (!prepared) continue;
          const scored = this.#score(prepared, query.matched);
          if (scored) matches.push({ ...scored, n: namespaceIndex, end: position });
        }
      }
    }
    const scanStopped = namespaceIndex < namespaces.length;

    const maxPack = Math.min(limit, matches.length);
    const build = (packCount: number): McKnowledgeSearchResult => {
      let nextCursor: string | undefined;
      if (packCount > 0 && packCount < matches.length) {
        const lastPacked = matches[packCount - 1]!;
        nextCursor = encodeCursor(this.#witnessSecret, 'search', fingerprint, lastPacked.n, lastPacked.end);
      } else if (scanStopped) {
        nextCursor = encodeCursor(this.#witnessSecret, 'search', fingerprint, namespaceIndex, position);
      }
      const items = matches.slice(0, packCount).map(item => this.#toHit(item, release));
      return {
        status: items.length > 0 ? 'hits' : 'no_matches',
        releaseId: release.releaseId,
        releaseVersion: release.version,
        query: query.raw,
        namespaces,
        items,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
        truncated: nextCursor !== undefined || !provenComplete,
        completeScan: provenComplete && !scanStopped,
        ...(provenComplete && !scanStopped && input.cursor === undefined ? { totalMatches: matches.length } : {}),
        limits: {
          maxHits: limit,
          maxBytes: this.#maxResponseBytes,
          maxScanEntries: this.#maxScanEntriesPerPage,
          maxSnippetCodePoints: this.#maxSnippetCodePoints,
        },
        authority: MC_KNOWLEDGE_CAPABILITIES.authority,
        capabilities: MC_KNOWLEDGE_CAPABILITIES,
      };
    };

    let packCount = maxPack;
    let result = build(packCount);
    while (packCount > 0 && Buffer.byteLength(JSON.stringify(result), 'utf8') > this.#maxResponseBytes) {
      packCount--;
      result = build(packCount);
    }
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > this.#maxResponseBytes) fail('mc-knowledge-response-budget-exceeded');
    if (packCount === 0 && matches.length > 0) fail('mc-knowledge-response-budget-exceeded');
    return result;
  }

  /** Point-read one entry by authorized id, in UTF-8-safe chunks. */
  read(input: McKnowledgeReadInput): McKnowledgeReadResult {
    const releaseId = requireString(input?.releaseId, 'mc-knowledge-release-id-invalid');
    const id = requireString(input?.id, 'mc-knowledge-id-invalid');
    const namespace = input.namespace;
    if (namespace !== 'rule' && namespace !== 'example') fail('mc-knowledge-namespace-unsupported', String(namespace));
    if (input.cursor !== undefined && input.offset !== undefined) fail('mc-knowledge-read-cursor-conflict');
    const authorization = this.#authorize();
    const release = this.#requireRelease(releaseId);
    const index = this.#requireIndex(release, namespace, authorization);
    const slot = index.lookup(id);
    if (slot && slot.id !== id) fail('mc-knowledge-corpus-contract-violation', 'lookup-id');
    const item = slot && this.#prepare(slot, namespace, authorization.scope);
    if (!item) {
      if (input.cursor !== undefined) fail('mc-knowledge-read-cursor-mismatch');
      const missing: McKnowledgeReadResult = { status: 'not_found', releaseId: release.releaseId, namespace, id, authority: MC_KNOWLEDGE_CAPABILITIES.authority };
      if (Buffer.byteLength(JSON.stringify(missing), 'utf8') > this.#maxReadResponseBytes) fail('mc-knowledge-response-budget-exceeded');
      return missing;
    }
    if (input.version !== undefined && input.version !== item.entry.sourceVersion) fail('mc-knowledge-version-mismatch');
    const { body: text, digest } = item;
    const contentType = typeof item.entry.value === 'string' ? 'text/plain' : 'application/json';
    if (input.digest !== undefined && input.digest !== digest) fail('mc-knowledge-digest-mismatch');
    const buffer = Buffer.from(text, 'utf8');
    const totalBytes = buffer.length;
    const readFingerprint = sha256(JSON.stringify([
      releaseId, release.version, sha256(authorization.scopeKey), namespace, index.generation, id, item.entry.sourceVersion, digest,
    ]));
    let rawOffset = input.offset ?? 0;
    if (input.cursor !== undefined) {
      const resume = decodeCursor(input.cursor, this.#witnessSecret, 'read', readFingerprint);
      if (resume.n !== 0 || resume.position <= 0 || resume.position >= totalBytes ||
          alignDown(buffer, resume.position) !== resume.position) fail('mc-knowledge-read-cursor-mismatch');
      rawOffset = resume.position;
    }
    if (!Number.isInteger(rawOffset) || rawOffset < 0 || rawOffset > totalBytes) fail('mc-knowledge-invalid-offset', String(rawOffset));
    let maxBytes: number;
    if (input.maxBytes === undefined) maxBytes = this.#maxReadBytes;
    else {
      if (!Number.isInteger(input.maxBytes) || input.maxBytes < 4) fail('mc-knowledge-read-budget-too-small', String(input.maxBytes));
      // A request may only tighten the configured payload cap, never widen it.
      maxBytes = Math.min(input.maxBytes, this.#maxReadBytes);
    }
    const start = alignDown(buffer, rawOffset);
    const chunk = utf8Chunk(buffer, start, maxBytes);
    const response: McKnowledgeReadResult = {
      status: 'entry',
      releaseId: release.releaseId,
      releaseVersion: release.version,
      namespace,
      id: item.entry.id,
      title: makeTitle(item.entry.predicate, item.entry.subject),
      version: item.entry.sourceVersion,
      source: item.entry.sourceId,
      knowledgeClass: item.knowledgeClass,
      evidence: item.evidence,
      contentType,
      text: chunk.text,
      offset: start,
      ...(chunk.nextOffset < totalBytes ? {
        nextOffset: chunk.nextOffset,
        nextCursor: encodeCursor(this.#witnessSecret, 'read', readFingerprint, 0, chunk.nextOffset),
      } : {}),
      byteLength: chunk.nextOffset - start,
      totalBytes,
      done: chunk.nextOffset >= totalBytes,
      digest,
      limits: { maxChunkBytes: maxBytes, maxResponseBytes: this.#maxReadResponseBytes },
      authority: MC_KNOWLEDGE_CAPABILITIES.authority,
    };
    if (Buffer.byteLength(JSON.stringify(response), 'utf8') > this.#maxReadResponseBytes) fail('mc-knowledge-response-budget-exceeded');
    return response;
  }

  #authorize(): { scope: StableScope; scopeKey: string } {
    const authorization = this.#authorizer.authorize();
    if (!authorization || typeof authorization !== 'object') fail('mc-knowledge-not-authorized', 'missing');
    if (authorization.status === 'denied') fail('mc-knowledge-not-authorized', authorization.reason);
    if (authorization.status === 'unresolved') {
      const missing = Array.isArray(authorization.missing) ? authorization.missing.map(String).join(',') : 'unresolved';
      fail('mc-knowledge-scope-untrusted', missing || 'unresolved');
    }
    if (authorization.status !== 'authorized') fail('mc-knowledge-not-authorized', 'invalid-status');
    const resolution = resolveMcKnowledgeScope(authorization.scope);
    if (resolution.status !== 'resolved') fail('mc-knowledge-scope-untrusted', resolution.missing.join(','));
    const expected = witnessForScope(this.#witnessSecret, resolution.scopeKey);
    if (!sameWitness(authorization.witness, expected)) fail('mc-knowledge-authorization-invalid');
    return { scope: resolution.scope, scopeKey: resolution.scopeKey };
  }

  #requireIndex(release: McKnowledgeReleaseState, namespace: McKnowledgeNamespace,
    authorization: { scope: StableScope; scopeKey: string }): McKnowledgeScopedIndex {
    const index = this.#corpus.openIndex({ releaseId: release.releaseId, namespace, ...authorization });
    if (!index) fail('mc-knowledge-index-not-ready');
    if (index.releaseId !== release.releaseId || index.releaseVersion !== release.version || !/^[a-f0-9]{64}$/.test(index.generation) ||
        !Number.isSafeInteger(index.slotCount) || index.slotCount < 0) {
      fail('mc-knowledge-corpus-contract-violation', 'partition');
    }
    return index;
  }

  #requireRelease(releaseId: string): McKnowledgeReleaseState {
    const release = this.#corpus.inspectRelease(releaseId);
    if (!release) fail('mc-knowledge-index-not-ready');
    if (release.releaseId !== releaseId) fail('mc-knowledge-release-mismatch', `${release.releaseId}!=${releaseId}`);
    if (release.integrity === 'failed') fail('mc-knowledge-release-integrity-failed', releaseId);
    return release;
  }

  #prepare(slot: McKnowledgeIdentitySlot, namespace: McKnowledgeNamespace, scope: StableScope): PreparedValue | undefined {
    if (slot.state === 'conflict') fail('mc-knowledge-ambiguous-id', slot.id);
    if (slot.state !== 'entry' || slot.row?.entry.id !== slot.id || !Number.isSafeInteger(slot.duplicates) || slot.duplicates < 1) {
      fail('mc-knowledge-corpus-contract-violation', 'identity-slot');
    }
    if (!indexRowIsVisible(slot.row, namespace, scope)) return undefined;
    const { entry, source } = slot.row;
    return {
      entry, title: makeTitle(entry.predicate, entry.subject), body: slot.body,
      digest: slot.digest, duplicates: slot.duplicates,
      knowledgeClass: knowledgeClassOf(entry, source), evidence: evidenceOf(source),
    };
  }

  #score(prepared: PreparedValue, matched: string): PreparedEntry | undefined {
    if (prepared.title.toLowerCase().includes(matched)) return { ...prepared, match: 'title' };
    if (prepared.body.toLowerCase().includes(matched)) return { ...prepared, match: 'snippet' };
    return undefined;
  }

  #toHit(item: PreparedEntry, release: McKnowledgeReleaseState): McKnowledgeHit {
    return {
      id: item.entry.id,
      title: item.title,
      snippet: truncateDisplay(displayText(item.body), this.#maxSnippetCodePoints),
      version: item.entry.sourceVersion,
      source: item.entry.sourceId,
      namespace: item.entry.namespace,
      releaseId: release.releaseId,
      releaseVersion: release.version,
      knowledgeClass: item.knowledgeClass,
      evidence: item.evidence,
      match: item.match,
      duplicates: item.duplicates,
    };
  }
}

export function createMcKnowledgeSource(options: McKnowledgeSourceOptions): McKnowledgeSource {
  return new McKnowledgeSource(options);
}
