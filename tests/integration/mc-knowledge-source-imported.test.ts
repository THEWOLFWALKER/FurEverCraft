import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { runExample, openImportedKnowledgeSource } from '../../src/bridge/minecraft/knowledge/example.js';
import {
  MC_KNOWLEDGE_CAPABILITIES,
  createBoundSessionAuthorizer,
  createMcKnowledgeSource,
  witnessForScope,
  type McKnowledgeAuthorizer,
} from '../../src/bridge/minecraft/knowledge/knowledge-source.js';
import { corpusFromKnowledgeService } from '../../src/bridge/minecraft/knowledge/knowledge-service-corpus.js';
import { KnowledgeService, resolveKnowledgeScope } from '../../src/autonomous/knowledge.js';

const secret = 'integration-witness-secret-0123456789';
const scope = { serverProfileId: 'it-server', accountId: 'it-account', worldGenerationId: 'it-world', dimensionId: 'minecraft:overworld' };
const authorizer: McKnowledgeAuthorizer = {
  authorize: () => {
    const resolution = resolveKnowledgeScope(scope);
    if (resolution.status !== 'resolved') return { status: 'unresolved', missing: resolution.missing };
    return { status: 'authorized', scope, witness: witnessForScope(secret, resolution.scopeKey) };
  },
};
const envelope = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

// The corpus is the repository's already-vendored, SHA-256 verified research subset imported through
// the existing mcmeta importer. It is declared provenance, not a complete 26.3 knowledge claim and
// not a live server observation.
describe('MC knowledge source over the existing imported 26.3 research subset', () => {
  it('runs the consumer example and exposes the evidence a formal consumer needs', () => {
    const evidence = runExample();
    expect(evidence.release.version).toBe('26.3');
    expect(evidence.release.facts).toBeGreaterThan(3000);
    expect(evidence.provenance).toMatchObject({ source: 'misode/mcmeta', version: '26.3', declaredManifestEntries: 30 });
    expect(evidence.provenance.applicableFiles).toBeGreaterThan(0);
    expect(evidence.provenance.applicableFiles).toBeLessThan(30);
    expect(evidence.search.status).toBe('hits');
    expect(evidence.search.hit).toBeDefined();
    expect(evidence.search.hit!.source).toMatch(/^mcmeta:/);
    expect(evidence.search.hit!.version).toBe('26.3');
    expect(evidence.search.responseBytes).toBeLessThanOrEqual(evidence.search.responseLimit);
    expect(evidence.read.cursorContinuation).toBe(true);
    expect(evidence.read.done).toBe(true);
    expect(evidence.read.totalBytes).toBeGreaterThan(0);
    expect(evidence.read.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(evidence.guards).toEqual({
      unboundSessionRejected: true, scopeUntrustedRejected: true, forgedWitnessRejected: true,
      wrongVersionRejected: true, forgedNamespaceReturnsNotFound: true, privateScopeCollisionIgnored: true,
    });
    expect(evidence.capabilities).toMatchObject({ lexicalSearch: 'implemented', vectorSearch: 'not-implemented' });
    expect(evidence.authority).toBe('declared-knowledge');
  });

  it('returns bounded minimal hits and serializes within the declared response budget', () => {
    const { release, source } = openImportedKnowledgeSource();
    const result = source.search({ releaseId: release.releaseId, query: 'minecraft:chest' });
    expect(result.items.length).toBeLessThanOrEqual(result.limits.maxHits);
    for (const hit of result.items) {
      expect(hit).not.toHaveProperty('value');
      expect(hit.version).toBe(hit.releaseVersion);
      expect(['rule', 'example']).toContain(hit.namespace);
      expect(['rule', 'reference', 'example']).toContain(hit.knowledgeClass);
    }
    expect(result).not.toHaveProperty('excluded');
    expect(result).not.toHaveProperty('scanned');
    expect(envelope(result)).toBeLessThanOrEqual(result.limits.maxBytes);
    const empty = source.search({ releaseId: release.releaseId, query: '完全没有这个知识' });
    expect(empty.status).toBe('no_matches');
    expect(envelope(empty)).toBeLessThanOrEqual(empty.limits.maxBytes);
  });

  it('prepares real KnowledgeService in the trusted phase, never on query', () => {
    const { release, importResult } = openImportedKnowledgeSource();
    expect(importResult.sources).toHaveLength(18);
    expect(release.rules).toHaveLength(3332);
    const service = new KnowledgeService();
    let rawVisits = 0;
    const counted = release.rules.slice();
    const iterator = counted[Symbol.iterator].bind(counted);
    Object.defineProperty(counted, Symbol.iterator, { value: function* () {
      for (const fact of iterator()) { rawVisits++; yield fact; }
    } });
    const get = vi.spyOn(service, 'getRelease');
    const publish = vi.spyOn(service, 'publish');
    const host = corpusFromKnowledgeService(service, { maxReadyViews: 1 });
    const request = { releaseId: release.releaseId, query: 'minecraft:' };
    // Synthetic scope, real imported artifact. The first ID has a nonempty UTF-8 body.
    const id = release.rules.map(row => row.id).sort()[0]!;
    const read = { releaseId: release.releaseId, id, namespace: 'rule' as const, maxBytes: 8 };
    const source = createMcKnowledgeSource({ corpus: host.corpus, authorizer, witnessSecret: secret, maxScanEntriesPerPage: 1 });
    const expectNoSourceWork = (visited: number, published: number) => {
      expect([get.mock.calls.length, rawVisits, publish.mock.calls.length]).toEqual([0, visited, published]);
    };
    expectNoSourceWork(0, 0);
    expect(() => source.search(request)).toThrow(/^mc-knowledge-index-not-ready$/);
    expect(() => source.read(read)).toThrow(/^mc-knowledge-index-not-ready$/);
    expect(host.corpus.inspectRelease(release.releaseId)).toBeUndefined();
    expectNoSourceWork(0, 0);
    const staging = { release: { ...release, rules: counted }, scope, namespaces: ['rule', 'example'] as const };
    host.prepareIndex(staging);
    expectNoSourceWork(3332, 1);
    expect(host.corpus.inspectRelease(release.releaseId)?.version).toBe('26.3');
    const witness = { pages: 0, slots: 0, lookups: 0 };
    const corpus = { ...host.corpus, openIndex: (input: Parameters<typeof host.corpus.openIndex>[0]) => {
      const index = host.corpus.openIndex(input);
      return index && { ...index,
        page: (input: Parameters<typeof index.page>[0]) => {
          const page = index.page(input); witness.pages++; witness.slots += page.entries.length; return page;
        },
        lookup: (id: string) => { witness.lookups++; return index.lookup(id); },
      };
    } };
    const ready = createMcKnowledgeSource({ corpus, authorizer, witnessSecret: secret, maxScanEntriesPerPage: 1 });
    const first = ready.search(request);
    expect(first.nextCursor).toBeTypeOf('string');
    expect(witness).toEqual({ pages: 1, slots: 1, lookups: 0 });
    expectNoSourceWork(3332, 1);
    expect(ready.search({ ...request, cursor: first.nextCursor }).nextCursor).toBeTypeOf('string');
    expect(witness).toEqual({ pages: 2, slots: 2, lookups: 0 });
    expectNoSourceWork(3332, 1);
    const chunk = ready.read(read);
    expect(chunk.status).toBe('entry');
    if (chunk.status !== 'entry' || !chunk.nextCursor) throw new Error('expected chunk continuation');
    expect(witness).toEqual({ pages: 2, slots: 2, lookups: 1 });
    const next = ready.read({ ...read, cursor: chunk.nextCursor });
    expect(next).toMatchObject({ status: 'entry', offset: chunk.nextOffset, digest: chunk.digest });
    expect(witness).toEqual({ pages: 2, slots: 2, lookups: 2 });
    expectNoSourceWork(3332, 1);
    const foreign = { ...scope, accountId: 'foreign-account' };
    const other = createMcKnowledgeSource({ corpus, authorizer: createBoundSessionAuthorizer({ bind: () => ({ state: 'bound', scope: foreign }), witnessSecret: secret }), witnessSecret: secret });
    expect(() => other.search(request)).toThrow(/^mc-knowledge-index-not-ready$/);
    expect(() => other.read(read)).toThrow(/^mc-knowledge-index-not-ready$/);
    expectNoSourceWork(3332, 1);
    host.prepareIndex({ ...staging, release, scope: foreign });
    expect(() => ready.search({ ...request, cursor: first.nextCursor })).toThrow(/^mc-knowledge-index-not-ready$/);
    expect(() => ready.read({ ...read, cursor: chunk.nextCursor })).toThrow(/^mc-knowledge-index-not-ready$/);
    expectNoSourceWork(3332, 2);
    host.prepareIndex({ ...staging, release });
    expect(ready.search({ ...request, cursor: first.nextCursor }).nextCursor).toBeTypeOf('string');
    expect(ready.read({ ...read, cursor: chunk.nextCursor })).toEqual(next);
    expectNoSourceWork(3332, 3);
    host.evictIndex({ releaseId: release.releaseId, scope });
    expect(() => ready.search(request)).toThrow(/^mc-knowledge-index-not-ready$/);
    expectNoSourceWork(3332, 3);
  });

  it.each([
    ['ASCII 800 B', 'a'.repeat(800), 800],
    ['JSON-escaped control 800 B', '\u0001'.repeat(800), 800],
    ['UTF-8 2048 B', '😀'.repeat(512), 2048],
    ['JSON-escaped control 2048 B', '\u0001'.repeat(2048), 2048],
  ])('keeps search and read continuations bounded for %s IDs on real KnowledgeService', (_label, specialId, bytes) => {
    const { release } = openImportedKnowledgeSource();
    const base = release.rules[0]!;
    const text = '分块😀'.repeat(7);
    const tailId = specialId.startsWith('😀') ? '🧭' : 'z';
    const facts = [
      { ...base, id: specialId, predicate: 'synthetic.r3', value: text },
      { ...base, id: tailId, predicate: 'synthetic.r3', value: 'next' },
    ];
    expect(Buffer.byteLength(specialId)).toBe(bytes);
    const fixture = { ...release, rules: facts };
    const make = (fixtureRelease: typeof release, fixtureScope = scope) => {
      const host = corpusFromKnowledgeService(new KnowledgeService());
      host.prepareIndex({ release: fixtureRelease, scope: fixtureScope, namespaces: ['rule', 'example'] });
      const issuer = createBoundSessionAuthorizer({ bind: () => ({ state: 'bound', scope: fixtureScope }), witnessSecret: secret });
      return createMcKnowledgeSource({ corpus: host.corpus, authorizer: issuer, witnessSecret: secret,
        maxScanEntriesPerPage: 1, maxResponseBytes: 16 * 1024, maxReadResponseBytes: 16 * 1024, maxReadBytes: 8 });
    };
    const source = make(fixture);
    const query = { releaseId: fixture.releaseId, query: 'synthetic.r3' };
    const request = { releaseId: fixture.releaseId, namespace: 'rule' as const, id: specialId };
    const first = source.search(query);
    expect(first.items.map(hit => hit.id)).toEqual([specialId]);
    expect(first.completeScan).toBe(false);
    expect(envelope(first)).toBeLessThanOrEqual(16 * 1024);
    expect(first.nextCursor).toBeTypeOf('string');
    const cursor = first.nextCursor!;
    const second = source.search({ ...query, cursor });
    expect(second.items.map(hit => hit.id)).toEqual([tailId]);
    expect(second.completeScan).toBe(true);
    expect(second.nextCursor).toBeUndefined();
    const head = source.read(request);
    if (head.status !== 'entry' || !head.nextCursor) throw new Error('missing read continuation');
    expect(cursor).toHaveLength(head.nextCursor.length);
    expect(cursor).toHaveLength(59);
    const tamperPosition = (token: string) => {
      const payload = Buffer.from(token.slice(4), 'base64url');
      payload[8] = payload[8]! ^ 1;
      return token.slice(0, 4) + payload.toString('base64url');
    };
    expect(() => source.search({ ...query, cursor: tamperPosition(cursor) })).toThrow(/mc-knowledge-invalid-cursor/);
    expect(() => source.read({ ...request, cursor: tamperPosition(head.nextCursor!) })).toThrow(/mc-knowledge-read-cursor-mismatch/);
    expect(() => source.search({ ...query, cursor: head.nextCursor })).toThrow(/mc-knowledge-invalid-cursor/);
    expect(() => source.read({ ...request, cursor })).toThrow(/mc-knowledge-read-cursor-mismatch/);
    expect(() => source.search({ ...query, cursor, namespaces: ['rule', 'example'] })).toThrow(/mc-knowledge-invalid-cursor/);
    const chunks = [head.text];
    const digest = createHash('sha256').update(text).digest('hex');
    let last = head;
    while (last.nextCursor) {
      const page = source.read({ ...request, cursor: last.nextCursor });
      if (page.status !== 'entry') throw new Error('lost point lookup');
      expect(page.offset).toBe(last.nextOffset);
      expect(page.byteLength).toBeGreaterThan(0);
      expect(page.digest).toBe(digest);
      expect(envelope(page)).toBeLessThanOrEqual(16 * 1024);
      chunks.push(page.text);
      last = page;
      expect(chunks.length).toBeLessThanOrEqual(15);
    }
    expect(last.done).toBe(true);
    expect(chunks.join('')).toBe(text);
    for (const different of [make(fixture, { ...scope, accountId: 'r3-other' }),
      make({ ...fixture, rules: [facts[0]!, { ...facts[1]!, value: 'different same-version view' }] })]) {
      expect(() => different.search({ ...query, cursor })).toThrow(/mc-knowledge-invalid-cursor/);
      expect(() => different.read({ ...request, cursor: head.nextCursor })).toThrow(/mc-knowledge-read-cursor-mismatch/);
    }
    const equivalent = make(fixture);
    expect(equivalent.search({ ...query, cursor })).toEqual(second);
    expect(equivalent.read({ ...request, cursor: head.nextCursor })).toEqual(source.read({ ...request, cursor: head.nextCursor }));
  });

  it('refuses stale versions, forged ids, wrong namespaces and unknown releases', () => {
    const { release, source } = openImportedKnowledgeSource();
    const hit = source.search({ releaseId: release.releaseId, query: 'minecraft:chest' }).items[0]!;
    expect(hit).toBeDefined();
    expect(() => source.read({ releaseId: release.releaseId, id: hit.id, namespace: hit.namespace, version: '26.2' }))
      .toThrow(/mc-knowledge-version-mismatch/);
    expect(source.read({ releaseId: release.releaseId, id: `${hit.id}:forged`, namespace: hit.namespace })).toMatchObject({ status: 'not_found' });
    expect(source.read({ releaseId: release.releaseId, id: hit.id, namespace: hit.namespace === 'rule' ? 'example' : 'rule' })).toMatchObject({ status: 'not_found' });
    expect(() => source.read({ releaseId: 'not-a-release', id: hit.id, namespace: hit.namespace }))
      .toThrow(/^mc-knowledge-index-not-ready$/);
    expect(() => source.search({ releaseId: release.releaseId, query: 'chest', namespaces: ['reference' as never] }))
      .toThrow(/mc-knowledge-namespace-unsupported/);
  });

  it('is read-only: the published release is unchanged by search/read and no write surface exists', () => {
    const { release, service, source } = openImportedKnowledgeSource();
    const before = JSON.stringify(service.getRelease(release.releaseId));
    source.search({ releaseId: release.releaseId, query: 'recipe' });
    const hit = source.search({ releaseId: release.releaseId, query: 'minecraft:chest' }).items[0]!;
    source.read({ releaseId: release.releaseId, id: hit.id, namespace: hit.namespace, maxBytes: 16 });
    expect(JSON.stringify(service.getRelease(release.releaseId))).toBe(before);
    expect(service.activeReleaseId()).toBe(release.releaseId);
    expect(MC_KNOWLEDGE_CAPABILITIES).toMatchObject({ vectorSearch: 'not-implemented', harnessRegistry: 'not-connected' });
    for (const method of ['publish', 'activate', 'write', 'delete', 'import'] as const) {
      expect((source as unknown as Record<string, unknown>)[method]).toBeUndefined();
    }
  });

  it('rejects preparation quotas and source iteration faults without publishing a prefix', () => {
    const { release } = openImportedKnowledgeSource();
    const service = new KnowledgeService();
    const publish = vi.spyOn(service, 'publish');
    const req = { releaseId: release.releaseId, query: 'recipe' };
    const seen = { visits: 0 };
    const rules = release.rules.slice();
    Object.defineProperty(rules, Symbol.iterator, { value: function* () {
      for (const row of release.rules) {
        if (++seen.visits > 3) throw new Error('sentinel-continued-reading');
        yield row;
      }
    } });
    const staging = { release: { ...release, rules }, scope, namespaces: ['rule', 'example'] as const };
    for (const options of [{ maxSourceFacts: 3 }, { maxEntriesPerPartition: 3 }, { maxRawInputBytes: 1 }, { maxIndexBytes: 1 }]) {
      const host = corpusFromKnowledgeService(service, options);
      expect(() => host.prepareIndex(options.maxEntriesPerPartition ? { ...staging, release } : staging))
        .toThrow(/^mc-knowledge-index-budget-exceeded/);
      expect(() => createMcKnowledgeSource({ corpus: host.corpus, authorizer, witnessSecret: secret }).search(req))
        .toThrow(/^mc-knowledge-index-not-ready$/);
      expect(publish).not.toHaveBeenCalled();
    }
    expect(seen.visits).toBeLessThanOrEqual(1);
    const host = corpusFromKnowledgeService(service);
    expect(() => host.prepareIndex(staging)).toThrow(/^mc-knowledge-index-input-invalid$/);
    expect(publish).not.toHaveBeenCalled();
    const shortened = release.rules.slice();
    Object.defineProperty(shortened, Symbol.iterator, { value: function* () { yield release.rules[0]; } });
    expect(() => host.prepareIndex({ ...staging, release: { ...release, rules: shortened } })).toThrow(/^mc-knowledge-index-input-invalid$/);
    expect(host.corpus.inspectRelease(release.releaseId)).toBeUndefined();
    host.prepareIndex({ ...staging, release });
    const source = createMcKnowledgeSource({ corpus: host.corpus, authorizer, witnessSecret: secret });
    const before = source.search(req);
    const duplicate = { ...release.rules[0]!, value: 'synthetic contradictory duplicate' };
    expect(() => host.prepareIndex({ ...staging, release: { ...release, rules: [...release.rules, duplicate] } }))
      .toThrow(/^knowledge-duplicate-rule/);
    expect(() => host.prepareIndex({ ...staging, release: { ...release, integrity: 'failed' } })).toThrow(/^mc-knowledge-release-integrity-failed$/);
    expect(() => host.prepareIndex(staging)).toThrow(/^mc-knowledge-index-input-invalid$/);
    expect(source.search(req)).toEqual(before);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('rejects local incomplete or mismatched imports before attempting service publication', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'fec-mc-index-import-'));
    const manifestPath = join(rootDir, 'manifest.json');
    const bytes = '{"id":"synthetic-contract"}';
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const sample = { path: 'version.json', sha256, source: 'synthetic-contract' };
    const publish = vi.spyOn(KnowledgeService.prototype, 'publish');
    try {
      writeFileSync(manifestPath, JSON.stringify({ target: { version: 'synthetic-contract' }, samples: [sample] }));
      expect(() => openImportedKnowledgeSource({ rootDir, manifestPath })).toThrow(/^example-import-failed:file-missing$/);
      writeFileSync(join(rootDir, 'version.json'), '{}');
      expect(() => openImportedKnowledgeSource({ rootDir, manifestPath })).toThrow(/^example-import-failed:file-sha256-mismatch$/);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      publish.mockRestore();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('uses one immutable snapshot for service validation and index publication', () => {
    const { release } = openImportedKnowledgeSource();
    const service = new KnowledgeService();
    const host = corpusFromKnowledgeService(service);
    const row = release.rules.find(fact => fact.predicate === 'recipe')!;
    const valueBefore = structuredClone(row.value);
    const prepare = { release, scope, namespaces: ['rule'] as const };
    const publish = vi.spyOn(service, 'publish');
    host.prepareIndex(prepare);
    const published = publish.mock.calls[0]![0];
    const resolved = resolveKnowledgeScope(scope);
    if (resolved.status !== 'resolved') throw new Error('invalid fixture scope');
    const slot = host.corpus.openIndex({ releaseId: release.releaseId, scope, scopeKey: resolved.scopeKey, namespace: 'rule' })?.lookup(row.id);
    if (slot?.state !== 'entry') throw new Error('missing prepared slot');
    expect(slot.row.entry).toBe(published.rules.find(fact => fact.id === row.id));
    expect(Object.isFrozen(slot.row.entry.value)).toBe(true);
    row.value = { mutated: true };
    expect(slot.row.entry.value).toEqual(valueBefore);
    expect(service.getRelease(release.releaseId)?.rules.find(fact => fact.id === row.id)?.value).toEqual(valueBefore);
    expect(() => host.prepareIndex(prepare)).toThrow(/^knowledge-release-conflict/);
    expect(host.corpus.openIndex({ releaseId: release.releaseId, scope, scopeKey: resolved.scopeKey, namespace: 'rule' })?.lookup(row.id)).toBe(slot);
  });

  it('prepares plain imported records from another VM realm', () => {
    const { release } = openImportedKnowledgeSource();
    const foreign = runInNewContext('JSON.parse(raw)', { raw: JSON.stringify(release) }) as typeof release;
    const service = new KnowledgeService();
    const host = corpusFromKnowledgeService(service);
    host.prepareIndex({ release: foreign, scope, namespaces: ['rule'] });
    const source = createMcKnowledgeSource({ corpus: host.corpus, authorizer, witnessSecret: secret });
    expect(source.search({ releaseId: release.releaseId, query: 'minecraft:chest' }).status).toBe('hits');
  });

  it('aborts a too-large individual value before publishing a ready view', () => {
    const { release } = openImportedKnowledgeSource();
    const service = new KnowledgeService();
    const publish = vi.spyOn(service, 'publish');
    const host = corpusFromKnowledgeService(service, { maxFactBytes: 4096 });
    const long = { ...release.rules[0]!, value: '界😀'.repeat(700) };
    expect(() => host.prepareIndex({ release: { ...release, rules: [long] }, scope, namespaces: ['rule'] }))
      .toThrow(/^mc-knowledge-index-budget-exceeded:fact-bytes$/);
    expect(host.corpus.inspectRelease(release.releaseId)).toBeUndefined();
    expect(publish).not.toHaveBeenCalled();
  });

  it('does not bind a public cursor to excluded source metadata', () => {
    const { release } = openImportedKnowledgeSource();
    const input = { release, scope, namespaces: ['rule'] as const };
    const before = corpusFromKnowledgeService(new KnowledgeService());
    const after = corpusFromKnowledgeService(new KnowledgeService());
    before.prepareIndex(input);
    const sources = release.manifest.sources.map(source => ({ ...source, origin: 'synthetic changed non-public metadata' }));
    after.prepareIndex({ ...input, release: { ...release, manifest: { ...release.manifest, sources } } });
    const query = { releaseId: release.releaseId, query: 'recipe' };
    const make = (corpus: typeof before.corpus) => createMcKnowledgeSource({ corpus, authorizer, witnessSecret: secret, maxScanEntriesPerPage: 1 });
    expect(make(before.corpus).search(query)).toEqual(make(after.corpus).search(query));
  });

  it('rejects an authorizer whose witness does not come from the bound secret', () => {
    const { release, service } = openImportedKnowledgeSource();
    const host = corpusFromKnowledgeService(service);
    const inspected = vi.spyOn(host.corpus, 'inspectRelease');
    const opened = vi.spyOn(host.corpus, 'openIndex');
    const forged = createMcKnowledgeSource({
      corpus: host.corpus,
      authorizer: { authorize: () => ({ status: 'authorized', scope, witness: 'not-a-witness' }) },
      witnessSecret: secret,
    });
    expect(() => forged.search({ releaseId: release.releaseId, query: 'chest' })).toThrow(/mc-knowledge-authorization-invalid/);
    expect(inspected).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
    host.prepareIndex({ release, scope, namespaces: ['rule'] });
    const bound = createMcKnowledgeSource({
      corpus: host.corpus,
      authorizer: createBoundSessionAuthorizer({ bind: () => ({ state: 'bound', scope }), witnessSecret: secret }),
      witnessSecret: secret,
    });
    expect(bound.search({ releaseId: release.releaseId, query: 'chest' }).status).toBe('hits');
  });
});