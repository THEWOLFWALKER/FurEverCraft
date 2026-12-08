import { createServer } from 'node:http';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KnowledgeSource,
  knowledgePartitionDigest,
  type KnowledgeBinding,
  type KnowledgeEntry,
  type KnowledgePartitionPort,
  type KnowledgeVectorIndexResult,
} from '../../src/harness/core/knowledge-source.js';
import { EmbeddingError, type EmbeddingFingerprint, type EmbeddingProviderPort } from '../../src/harness/core/embeddings.js';
import { buildVectorIndex, loadVectorIndex } from '../../src/harness/knowledge/vector-index.js';
import { LocalLoopbackEmbeddingProvider } from '../../src/harness/knowledge/local-embedding-provider.js';

// Deterministic fixture embedding space. This proves ranking/index plumbing and fallback
// behaviour only; it is not a semantic model and makes no quality claim.
const WORKSPACE = 'ws_0123456789abcdef01234567';
const VERSION = '2026.12';
const NS = 'notes';
const fingerprint: EmbeddingFingerprint = {
  providerId: 'fixture-embedder', modelId: 'fixture-model', modelVersion: '1.0.0', dimension: 4, normalizerVersion: 'v1',
};
const vectors: Record<string, number[]> = {
  'note-paraphrase': [1, 0, 0, 0],
  'note-exact': [0.3, 0.9, 0, 0],
  'note-unrelated': [0, 0, 1, 0],
  'note-private': [1, 0, 0, 0],
};
const queryVectors: Record<string, number[]> = {
  'quota allowance': [1, 0, 0, 0],
  'quota': [0.3, 0.9, 0, 0],
};

const entry = (id: string, title: string, text: string, extra: Partial<KnowledgeEntry> = {}): KnowledgeEntry => ({
  id, title, text, source: `fixture://${id}`, version: VERSION, namespace: NS, workspaceId: WORKSPACE, ...extra,
});
const entries: KnowledgeEntry[] = [
  entry('note-exact', 'Quota policy', 'The quota is capped.'),
  entry('note-paraphrase', 'Reimbursement note', 'Compensation for leftover balance is prorated.'),
  entry('note-unrelated', 'Foliage', 'Leaves are green.'),
  entry('note-private', 'Quota private', 'The quota is capped. Private duplicate.', { workspaceId: 'ws_fedcba9876543210fedcba98' }),
];
const binding: KnowledgeBinding = { corpusId: 'fixture-corpus', workspaceId: WORKSPACE, version: VERSION, namespace: NS, maxEntries: 100 };

class FixtureEmbedder implements EmbeddingProviderPort {
  fail = false;
  async embed(texts: readonly string[]): Promise<readonly number[][]> {
    if (this.fail) throw new EmbeddingError('embedding/unavailable');
    return texts.map(text => {
      const known = queryVectors[text] ?? vectors[`note-${text}`] ?? null;
      const id = Object.keys(vectors).find(key => key === text);
      if (known) return known;
      if (id) return vectors[id]!;
      return [0, 0, 0, 1];
    });
  }
  fingerprint(): EmbeddingFingerprint { return fingerprint; }
}

const partition: KnowledgePartitionPort = {
  binding: () => binding,
  entries: () => entries,
  lookup: (id: string) => entries.find(item => item.id === id),
};
const builtVectors = new Map(Object.entries(vectors).map(([id, vector]) => [id, Float32Array.from(vector)]));
const builtIndex: KnowledgeVectorIndexResult = {
  ok: true,
  fingerprint,
  vectors: builtVectors,
  generation: `gen-${knowledgePartitionDigest(binding, entries).slice(0, 16)}`,
};

function semanticSource(options: {
  embedder?: FixtureEmbedder;
  index?: () => Promise<KnowledgeVectorIndexResult>;
  mode?: 'hybrid' | 'vector';
  fallback?: 'none' | 'lexical';
} = {}) {
  const embedder = options.embedder ?? new FixtureEmbedder();
  return new KnowledgeSource({
    partition,
    semantic: {
      mode: options.mode ?? 'hybrid',
      fallback: options.fallback ?? 'none',
      embedder,
      index: options.index ?? (() => Promise.resolve(builtIndex)),
      minSemanticScore: 0.5,
    },
  });
}

describe('optional hybrid/vector retrieval R3 (fixture-only ranking contract)', () => {
  it('finds a paraphrase that lexical misses and preserves exact lexical hits, without unrelated rows', async () => {
    const lexical = semanticSource().search({ query: 'quota allowance' });
    expect(lexical.items.map(item => item.id)).not.toContain('note-paraphrase');
    const hybrid = await semanticSource().searchSemantic({ query: 'quota allowance' });
    expect(hybrid).toMatchObject({ status: 'ok', retrieval: 'hybrid' });
    const ids = hybrid.items.map(item => item.id);
    expect(ids).toContain('note-paraphrase');
    expect(ids).toContain('note-exact');
    expect(ids).not.toContain('note-unrelated');
    // Cross-scope duplicate is never authorized into the partition.
    expect(ids).not.toContain('note-private');
    expect(hybrid.items[0]!.citationId).toMatch(/^k1_[a-f0-9]{16}$/);
    expect(Buffer.byteLength(JSON.stringify(hybrid), 'utf8')).toBeLessThanOrEqual(hybrid.limits.maxBytes);
  });

  it('vector-only mode obeys the cosine floor and keeps authorized scope', async () => {
    const result = await semanticSource({ mode: 'vector' }).searchSemantic({ query: 'quota allowance' });
    expect(result.items.map(item => item.id)).toEqual(['note-paraphrase']);
    expect(result.items[0]!.score).toBeCloseTo(1, 5);
  });

  it('reports explicit lexical fallback versus unavailable when embeddings fail', async () => {
    const embedder = new FixtureEmbedder();
    embedder.fail = true;
    const fallback = await semanticSource({ embedder, fallback: 'lexical' }).searchSemantic({ query: 'quota allowance' });
    expect(fallback).toMatchObject({ degraded: 'lexical-fallback', reason: 'embedding-unavailable', retrieval: 'hybrid' });
    expect(fallback.items.map(item => item.id)).toContain('note-exact');
    const unavailable = await semanticSource({ embedder, fallback: 'none' }).searchSemantic({ query: 'quota allowance' });
    expect(unavailable).toMatchObject({ status: 'unavailable', reason: 'embedding-unavailable', items: [] });
  });

  it('invalidates a stale index instead of silently using it', async () => {
    const invalid = await semanticSource({
      index: () => Promise.resolve({ ok: false, reason: 'vector-index-invalidated' }),
      fallback: 'lexical',
    }).searchSemantic({ query: 'quota allowance' });
    expect(invalid).toMatchObject({ degraded: 'lexical-fallback', reason: 'vector-index-invalidated' });
    const none = await semanticSource({
      index: () => Promise.resolve({ ok: false, reason: 'vector-index-invalidated' }),
      fallback: 'none',
    }).searchSemantic({ query: 'quota allowance' });
    expect(none.status).toBe('unavailable');
  });

  it('measures fixed-corpus recall against the lexical baseline (fixture-only numbers)', async () => {
    const corpus = [
      { query: 'quota allowance', expected: 'note-paraphrase' },
      { query: 'quota', expected: 'note-exact' },
      { query: 'foliage', expected: 'note-unrelated' },
    ];
    let lexicalHits = 0;
    let hybridHits = 0;
    for (const item of corpus) {
      const lexical = semanticSource().search({ query: item.query });
      const hybrid = await semanticSource().searchSemantic({ query: item.query });
      if (lexical.items.slice(0, 3).some(hit => hit.id === item.expected)) lexicalHits++;
      if (hybrid.items.slice(0, 3).some(hit => hit.id === item.expected)) hybridHits++;
    }
    const lexicalRecall = lexicalHits / corpus.length;
    const hybridRecall = hybridHits / corpus.length;
    expect(lexicalRecall).toBeCloseTo(2 / 3, 5);
    expect(hybridRecall).toBeCloseTo(1, 5);
    // The cross-scope private duplicate never enters either baseline.
    const privateQuery = await semanticSource().searchSemantic({ query: 'quota' });
    expect(JSON.stringify(privateQuery)).not.toContain('note-private');
  });

  it('rejects a semantic cursor in lexical mode and across modes', async () => {
    const source = semanticSource();
    const first = await source.searchSemantic({ query: 'quota allowance', limit: 1 });
    expect(first.nextCursor).toBeTypeOf('string');
    expect(() => source.search({ query: 'quota allowance', cursor: first.nextCursor })).toThrow(/knowledge\/invalid-cursor/);
  });
});

describe('vector index fingerprints and scope validation', () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
  function writeIndex(overrides: Record<string, unknown> = {}): string {
    const dir = mkdtempSync(join(process.cwd(), '.semantic-index-'));
    chmodSync(dir, 0o700);
    dirs.push(dir);
    const file = join(dir, 'vectors.json');
    writeFileSync(file, JSON.stringify({
      indexVersion: 1,
      corpusId: binding.corpusId, workspaceId: WORKSPACE, version: VERSION, namespace: NS,
      permission: { basis: 'operator synthetic fixture', redistribution: 'local-only' },
      partitionDigest: knowledgePartitionDigest(binding, entries),
      fingerprint,
      entries: entries
        .filter(item => item.workspaceId === binding.workspaceId)
        .map(item => ({ id: item.id, vector: vectors[item.id] ?? [0, 0, 0, 1] })),
      ...overrides,
    }));
    return file;
  }

  it('loads a matching index and rejects model/dimension/scope/coverage mismatches as invalidated', () => {
    expect(loadVectorIndex({ file: writeIndex(), binding, entries, expectedFingerprint: fingerprint })).toMatchObject({ ok: true });
    expect(loadVectorIndex({ file: writeIndex({ fingerprint: { ...fingerprint, modelVersion: '2.0.0' } }), binding, entries, expectedFingerprint: fingerprint })).toMatchObject({ ok: false, reason: 'vector-index-invalidated' });
    expect(loadVectorIndex({ file: writeIndex({ version: '2027.01' }), binding, entries, expectedFingerprint: fingerprint })).toMatchObject({ ok: false, reason: 'vector-index-invalidated' });
    const shortVector = entries.map((item, index) => ({ id: item.id, vector: index === 0 ? [1, 0] : [0, 0, 0, 1] }));
    expect(loadVectorIndex({ file: writeIndex({ entries: shortVector }), binding, entries, expectedFingerprint: fingerprint })).toMatchObject({ ok: false, reason: 'vector-index-invalidated' });
    expect(loadVectorIndex({ file: writeIndex({ entries: [{ id: 'note-exact', vector: [0, 1, 0, 0] }] }), binding, entries, expectedFingerprint: fingerprint })).toMatchObject({ ok: false, reason: 'vector-index-invalidated' });
  });

  it('invalidates a stale index when the same id changes text, and accepts private-row changes', () => {
    const file = writeIndex();
    expect(loadVectorIndex({ file, binding, entries, expectedFingerprint: fingerprint })).toMatchObject({ ok: true });
    const changedText = entries.map(item => item.id === 'note-exact' ? { ...item, text: 'completely changed corpus content' } : item);
    expect(loadVectorIndex({ file, binding, entries: changedText, expectedFingerprint: fingerprint })).toMatchObject({ ok: false, reason: 'vector-index-invalidated' });
    const changedPrivate = entries.map(item => item.workspaceId === 'ws_fedcba9876543210fedcba98' ? { ...item, text: 'private change' } : item);
    expect(loadVectorIndex({ file, binding, entries: changedPrivate, expectedFingerprint: fingerprint })).toMatchObject({ ok: true });
    const duplicate = entries.filter(item => item.workspaceId === WORKSPACE);
    expect(loadVectorIndex({
      file: writeIndex({ entries: [...duplicate.map(item => ({ id: item.id, vector: vectors[item.id] ?? [0, 0, 0, 1] })), { id: duplicate[0]!.id, vector: [0, 0, 0, 1] }] }),
      binding, entries, expectedFingerprint: fingerprint,
    })).toMatchObject({ ok: false, reason: 'vector-index-invalidated' });
  });

  it('builds an index with an explicit provider and refuses provider failure', async () => {
    const built = await buildVectorIndex({ entries, binding, provider: new FixtureEmbedder() });
    expect(built).toMatchObject({ ok: true });
    const broken = new FixtureEmbedder();
    broken.fail = true;
    expect(await buildVectorIndex({ entries, binding, provider: broken })).toMatchObject({ ok: false, reason: 'vector-index-unavailable' });
  });
});

describe('local embedding provider boundary', () => {
  const config = (baseURL: string) => ({
    kind: 'loopback-http' as const,
    baseURL,
    providerId: 'local-fixture', modelId: 'fixture-embed', modelVersion: '1.0.0',
    dimension: 4, normalizerVersion: 'v1', timeoutMs: 2000,
    license: { basis: 'operator local fixture', redistribution: 'local-only' as const },
  });

  it('rejects non-numeric-loopback and malformed endpoints before any transport', () => {
    for (const baseURL of ['http://10.0.0.1:1234', 'http://localhost:1234', 'https://127.0.0.1:1234', 'http://127.0.0.1:1234/?q=1', 'file:///tmp/x']) {
      expect(() => new LocalLoopbackEmbeddingProvider(config(baseURL))).toThrow(/embedding\//);
    }
  });

  it('refuses a redirect instead of following it to a second loopback endpoint', async () => {
    let secondRequests = 0;
    const second = createServer((_request, response) => { secondRequests++; response.writeHead(200); response.end('{}'); });
    await new Promise<void>(resolve => second.listen(0, '127.0.0.1', () => resolve()));
    const secondAddress = second.address();
    const secondPort = typeof secondAddress === 'object' && secondAddress ? secondAddress.port : 0;
    const first = createServer((_request, response) => {
      response.writeHead(302, { location: `http://127.0.0.1:${secondPort}/embeddings` });
      response.end();
    });
    await new Promise<void>(resolve => first.listen(0, '127.0.0.1', () => resolve()));
    const firstAddress = first.address();
    const firstPort = typeof firstAddress === 'object' && firstAddress ? firstAddress.port : 0;
    try {
      const provider = new LocalLoopbackEmbeddingProvider(config(`http://127.0.0.1:${firstPort}`));
      await expect(provider.embed(['quota'])).rejects.toMatchObject({ code: 'embedding/unavailable' });
      expect(secondRequests).toBe(0);
    } finally {
      await new Promise<void>(resolve => first.close(() => resolve()));
      await new Promise<void>(resolve => second.close(() => resolve()));
    }
  });

  it('sends only to the configured loopback endpoint and rejects wrong dimensions', async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests++;
      let raw = '';
      request.on('data', chunk => { raw += String(chunk); });
      request.on('end', () => {
        const body = JSON.parse(raw) as { input: string[] };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: body.input.map(() => ({ embedding: [1, 0] })) }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      const provider = new LocalLoopbackEmbeddingProvider(config(`http://127.0.0.1:${port}`));
      expect(requests).toBe(0); // no eager/automatic network
      await expect(provider.embed(['quota'])).rejects.toMatchObject({ code: 'embedding/dimension-mismatch' });
      expect(requests).toBe(1);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('R3 authorization, generation and cancellation boundaries', () => {
  class CountingEmbedder implements EmbeddingProviderPort {
    calls = 0;
    hook?: () => void;
    async embed(texts: readonly string[]): Promise<readonly number[][]> {
      this.calls++;
      this.hook?.();
      return texts.map(() => [1, 0, 0, 0]);
    }
    fingerprint(): EmbeddingFingerprint { return fingerprint; }
  }

  it('rejects a cursor from another index generation before embedding', async () => {
    const embedderA = new CountingEmbedder();
    const sourceA = new KnowledgeSource({
      partition,
      semantic: { mode: 'hybrid', fallback: 'none', embedder: embedderA, index: () => Promise.resolve(builtIndex), minSemanticScore: 0.5 },
    });
    const first = await sourceA.searchSemantic({ query: 'quota allowance', limit: 1 });
    expect(first.nextCursor).toBeTypeOf('string');

    const otherVectors = new Map(builtVectors);
    otherVectors.set('note-exact', Float32Array.from([1, 0, 0, 0]));
    const otherIndex: KnowledgeVectorIndexResult = { ...builtIndex, vectors: otherVectors, generation: 'other-generation' };
    const embedderB = new CountingEmbedder();
    const sourceB = new KnowledgeSource({
      partition,
      semantic: { mode: 'hybrid', fallback: 'none', embedder: embedderB, index: () => Promise.resolve(otherIndex), minSemanticScore: 0.5 },
    });
    await sourceB.searchSemantic({ query: 'warm' });
    const callsBeforeB = embedderB.calls;
    await expect(sourceB.searchSemantic({ query: 'quota allowance', cursor: first.nextCursor })).rejects.toThrow(/knowledge\/invalid-cursor/);
    expect(embedderB.calls).toBe(callsBeforeB);

    const embedderC = new CountingEmbedder();
    const sourceC = new KnowledgeSource({
      partition,
      semantic: { mode: 'hybrid', fallback: 'none', embedder: embedderC, index: () => Promise.resolve(builtIndex), minSemanticScore: 0.5 },
    });
    await sourceC.searchSemantic({ query: 'warm' });
    const callsBeforeC = embedderC.calls;
    // Same index generation is the positive control: the cursor remains usable.
    await expect(sourceC.searchSemantic({ query: 'quota allowance', cursor: first.nextCursor })).resolves.toMatchObject({ status: 'ok' });
    expect(embedderC.calls).toBe(callsBeforeC + 1);
  });

  it('stops before the next request when expiry happens during an embedding await', async () => {
    let nowMs = Date.parse('2026-12-08T00:00:00.000Z');
    const expiringBinding: KnowledgeBinding = { ...binding, expiresAt: '2026-12-08T00:00:01.000Z' };
    const embedder = new CountingEmbedder();
    embedder.hook = () => { nowMs = Date.parse('2026-12-08T00:00:02.000Z'); };
    const source = new KnowledgeSource({
      partition: { binding: () => expiringBinding, entries: () => entries, lookup: id => entries.find(item => item.id === id) },
      now: () => nowMs,
      semantic: { mode: 'hybrid', fallback: 'none', embedder, index: () => Promise.resolve(builtIndex), minSemanticScore: 0.5 },
    });
    const result = await source.searchSemantic({ query: 'quota allowance' });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'knowledge-unauthorized' });
    expect(embedder.calls).toBe(1); // the already-sent request is not retracted, but nothing is used
  });

  it('propagates cancellation and discards a late embedding response', async () => {
    const embedder = new CountingEmbedder();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    embedder.hook = () => { void gate; };
    const controller = new AbortController();
    const source = new KnowledgeSource({
      partition,
      semantic: { mode: 'hybrid', fallback: 'none', embedder, index: () => Promise.resolve(builtIndex), minSemanticScore: 0.5 },
    });
    // Use a deferred embedder for this case.
    const deferred = new Promise<number[][]>(resolve => { release = () => resolve([[1, 0, 0, 0]]); });
    const slowEmbedder: EmbeddingProviderPort = {
      fingerprint: () => fingerprint,
      embed: async () => { embedder.calls++; return deferred; },
    };
    const slowSource = new KnowledgeSource({
      partition,
      semantic: { mode: 'hybrid', fallback: 'none', embedder: slowEmbedder, index: () => Promise.resolve(builtIndex), minSemanticScore: 0.5 },
    });
    const pending = slowSource.searchSemantic({ query: 'quota allowance' }, { signal: controller.signal });
    await new Promise(resolve => setTimeout(resolve, 0));
    controller.abort();
    release();
    await expect(pending).resolves.toMatchObject({ status: 'unavailable', reason: 'operation-canceled' });
    expect(embedder.calls).toBe(1);
  });

  it('stops the build before a new batch when authorization is withdrawn mid-build', async () => {
    const manyEntries = Array.from({ length: 40 }, (_, index) => entry(`build-${index}`, `Build ${index}`, `synthetic build body ${index}`));
    const manyBinding: KnowledgeBinding = { ...binding, corpusId: 'build-corpus' };
    let authorized = true;
    let calls = 0;
    const provider: EmbeddingProviderPort = {
      fingerprint: () => fingerprint,
      embed: async texts => {
        calls++;
        authorized = false; // withdraw after the first batch resolves
        return texts.map(() => [1, 0, 0, 0]);
      },
    };
    const built = await buildVectorIndex({
      entries: manyEntries, binding: manyBinding, provider,
      checkAuthorized: () => authorized,
    });
    expect(built).toMatchObject({ ok: false, reason: 'vector-index-unavailable' });
    expect(calls).toBe(1); // no second batch after revocation
  });
});

describe('R3 lexical-fallback envelope and pagination', () => {
  const budgetEntries: KnowledgeEntry[] = Array.from({ length: 5 }, (_, index) => ({
    id: `budget-${index}`,
    title: `Quota entry ${index}`,
    text: `quota ${'payload '.repeat(14)}`,
    source: `fixture://budget-${index}`,
    version: VERSION,
    namespace: NS,
    workspaceId: WORKSPACE,
  }));
  const budgetBinding: KnowledgeBinding = { ...binding, corpusId: 'budget-corpus' };
  const budgetPartition: KnowledgePartitionPort = {
    binding: () => budgetBinding,
    entries: () => budgetEntries,
    lookup: id => budgetEntries.find(item => item.id === id),
  };
  class FailingEmbedder implements EmbeddingProviderPort {
    calls = 0;
    fingerprint(): EmbeddingFingerprint { return fingerprint; }
    async embed(): Promise<readonly number[][]> { this.calls++; throw new EmbeddingError('embedding/unavailable'); }
  }
  const unavailableIndex = () => Promise.resolve({ ok: false as const, reason: 'vector-index-unavailable' as const });
  const lexicalAt = (maxResponseBytes: number) => new KnowledgeSource({ partition: budgetPartition, maxResponseBytes, maxResults: 10 });
  const fallbackAt = (maxResponseBytes: number, fallback: 'none' | 'lexical' = 'lexical') => new KnowledgeSource({
    partition: budgetPartition, maxResponseBytes, maxResults: 10,
    semantic: { mode: 'hybrid', fallback, embedder: new FailingEmbedder(), index: unavailableIndex, minSemanticScore: 0.5 },
  });
  const envelope = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

  it('includes fallback metadata in the measured envelope and paginates without loss or duplicates', async () => {
    // Smallest self-consistent budget at which all five lexical hits fit (limits.maxBytes digit
    // width is part of the envelope, so compute a fixpoint rather than reusing another limit).
    let limit = 1024;
    let plainAtLimit = lexicalAt(limit).search({ query: 'quota' });
    while (plainAtLimit.items.length < 5 || envelope(plainAtLimit) > limit) {
      limit++;
      if (limit > 16 * 1024) throw new Error('fixture does not fit');
      plainAtLimit = lexicalAt(limit).search({ query: 'quota' });
    }
    expect(plainAtLimit.items).toHaveLength(5);
    expect(envelope(plainAtLimit)).toBeLessThanOrEqual(limit);

    const first = await fallbackAt(limit).searchSemantic({ query: 'quota' });
    expect(first).toMatchObject({ degraded: 'lexical-fallback', retrieval: 'hybrid' });
    expect(envelope(first)).toBeLessThanOrEqual(limit);
    expect(first.items.length).toBeLessThan(plainAtLimit.items.length);
    expect(first.nextCursor).toBeTypeOf('string');

    const ids: string[] = [];
    let page = first;
    let guard = 0;
    for (;;) {
      expect(envelope(page)).toBeLessThanOrEqual(limit);
      for (const item of page.items) ids.push(item.id);
      if (page.nextCursor === undefined) break;
      page = await fallbackAt(limit).searchSemantic({ query: 'quota', cursor: page.nextCursor });
      if (++guard > 20) throw new Error('fallback page loop');
    }
    expect(ids).toEqual(plainAtLimit.items.map(item => item.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('holds a fixed 1638-byte boundary on every page of a degraded result', async () => {
    const plain = lexicalAt(1638).search({ query: 'quota' });
    expect(envelope(plain)).toBeLessThanOrEqual(1638);
    expect(plain.items.length).toBeGreaterThan(0);
    const source = fallbackAt(1638);
    let page = await source.searchSemantic({ query: 'quota' });
    let guard = 0;
    for (;;) {
      expect(envelope(page)).toBeLessThanOrEqual(1638);
      if (page.nextCursor === undefined) break;
      page = await source.searchSemantic({ query: 'quota', cursor: page.nextCursor });
      if (++guard > 20) throw new Error('fallback page loop');
    }
  });

  it('does not return fallback lexical content when authorization is gone', async () => {
    const embedder = new FailingEmbedder();
    let authorized = true;
    const source = new KnowledgeSource({
      partition: budgetPartition,
      semantic: { mode: 'hybrid', fallback: 'lexical', embedder, index: unavailableIndex, minSemanticScore: 0.5 },
    });
    authorized = false;
    const result = await source.searchSemantic({ query: 'quota' }, { authorize: () => authorized });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'knowledge-unauthorized' });
    expect(JSON.stringify(result)).not.toContain('payload');
  });
});
