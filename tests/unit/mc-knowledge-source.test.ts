import { describe, expect, it } from 'vitest';
import {
  createBoundSessionAuthorizer,
  createMcKnowledgeSource,
  MC_KNOWLEDGE_CAPABILITIES,
  witnessForScope,
  type McKnowledgeAuthorizer,
  type McKnowledgeCorpus,
  type McKnowledgeCorpusEntry,
  type McKnowledgeCorpusSource,
  type McKnowledgeScopedIndex,
} from '../../src/bridge/minecraft/knowledge/knowledge-source.js';
import { stageIdentityPartition } from '../../src/bridge/minecraft/knowledge/scoped-index.js';
import { resolveKnowledgeScope } from '../../src/autonomous/knowledge.js';

// ---------------------------------------------------------------------------------------------
// Synthetic fixture only (`synthetic-contract` provenance). Nothing here is presented as imported
// 26.3 data. The separate integration suite consumes the repository's verified import.
// ---------------------------------------------------------------------------------------------

const scope = { serverProfileId: 'fixture-server', accountId: 'fixture-account', worldGenerationId: 'fixture-world', dimensionId: 'minecraft:overworld' };
const otherScope = { ...scope, worldGenerationId: 'fixture-world-2' };
const secret = 'fixture-witness-secret-0123456789';
const releaseId = 'fixture-release';
const releaseVersion = 'fx-1';
const longChinese = '这是一段用于测试多字节边界的较长中文条目说明，包含标点、数字 1234 与表情符号 😀，用于验证分块续读不会截断半个字符。';
const hugeChinese = longChinese.repeat(12);

type Row = { entry: McKnowledgeCorpusEntry; source: McKnowledgeCorpusSource };

const mkSource = (sourceId: string, kind: McKnowledgeCorpusSource['kind'], verified: boolean, extra: Partial<McKnowledgeCorpusSource> = {}): McKnowledgeCorpusSource => ({
  sourceId, version: 'fx-1', kind, verified, evidence: 'synthetic-contract', ...extra,
});

const mkEntry = (id: string, predicate: string, subject: string | undefined, value: unknown, sourceId: string, extra: Partial<McKnowledgeCorpusEntry> = {}): McKnowledgeCorpusEntry => ({
  id, namespace: 'rule', predicate, ...(subject !== undefined ? { subject } : {}), value, sourceId, sourceVersion: 'fx-1', scopeKind: 'global', ...extra,
});

const rules = mkSource('fixture-rules', 'verified-rules', true);
const reference = mkSource('fixture-reference', 'reference', true);
const examples = mkSource('fixture-examples', 'examples', false);
const candidate = mkSource('fixture-candidate', 'verified-rules', true, { inherited: true, evidence: 'candidate-inherited-unverified' });
const broken = mkSource('fixture-broken', 'verified-rules', true, { integrity: 'failed' });
const wrongVersion = mkSource('fixture-version', 'verified-rules', true, { version: 'fx-2' });

const visible: Row[] = [
  { entry: mkEntry('rule-furnace', 'recipe', 'minecraft:熔炉', { note: '熔炉烧炼矿石', ticks: 200 }, 'fixture-rules'), source: rules },
  { entry: mkEntry('rule-torch', 'recipe', 'minecraft:torch', { note: '火把由煤炭和木棍合成' }, 'fixture-rules'), source: rules },
  { entry: mkEntry('ref-hardness', 'block.hardness', 'minecraft:stone', { value: 1.5, note: '参考数值' }, 'fixture-reference'), source: reference },
  { entry: mkEntry('example-furnace', 'recipe', 'minecraft:熔炉', { note: '熔炉示例（未验证）' }, 'fixture-examples', { namespace: 'example' }), source: examples },
  { entry: mkEntry('example-same-id', 'note.long', 'minecraft:示例长文', { text: hugeChinese }, 'fixture-examples', { namespace: 'example' }), source: examples },
  { entry: mkEntry('duplicate-a', 'recipe', 'minecraft:重复', { note: '完全相同的摘要' }, 'fixture-rules'), source: rules },
  { entry: mkEntry('duplicate-b', 'recipe', 'minecraft:重复', { note: '完全相同的摘要' }, 'fixture-rules'), source: rules },
  { entry: mkEntry('same-value-other-subject', 'recipe', 'minecraft:另一', { note: '完全相同的摘要' }, 'fixture-rules'), source: rules },
  { entry: mkEntry('same-value-other-predicate', 'recipe.alt', 'minecraft:重复', { note: '完全相同的摘要' }, 'fixture-rules'), source: rules },
  { entry: mkEntry('server-chest', 'server.chest', '宝箱', { x: 1, y: 2, z: 3 }, 'fixture-rules', { scopeKind: 'server', scope }), source: rules },
  { entry: mkEntry('null-value', 'note.null', 'minecraft:空值', null, 'fixture-rules'), source: rules },
  { entry: mkEntry('missing-value', 'recipe', 'minecraft:缺失', undefined, 'fixture-rules'), source: rules },
  { entry: mkEntry('candidate-recipe', 'recipe', 'minecraft:poplar_planks', { note: '候选继承配方' }, 'fixture-candidate'), source: candidate },
  { entry: mkEntry('long-value', 'note.long', 'minecraft:长条目', { text: longChinese }, 'fixture-rules'), source: rules },
  { entry: mkEntry('huge-value', 'note.huge', 'minecraft:超长条目', { text: hugeChinese }, 'fixture-rules'), source: rules },
  { entry: mkEntry('both-scope', 'note.both', 'minecraft:两侧', { text: '规则侧内容'.repeat(20) }, 'fixture-rules'), source: rules },
  { entry: mkEntry('both-scope', 'note.both', 'minecraft:两侧', { text: '示例侧内容'.repeat(20) }, 'fixture-examples', { namespace: 'example' }), source: examples },
  { entry: mkEntry(`oversized-${'x'.repeat(2030)}`, 'oversized.entry', undefined, { note: '😀'.repeat(200) }, 'fixture-rules'), source: rules },
];
const conflicts: Row[] = [
  { entry: mkEntry('collide-id', 'collision.only', 'alpha', { note: '同 id 不同内容 A' }, 'fixture-rules'), source: rules },
  { entry: mkEntry('collide-id', 'collision.only', 'beta', { note: '同 id 不同内容 B' }, 'fixture-rules'), source: rules },
];
for (let index = 0; index < 8; index++) {
  visible.push({ entry: mkEntry(`bulk-recipe-${index}`, 'recipe', `minecraft:bulk_${index}`, { note: `批量配方条目 ${index}，${'用于触发响应字节预算的较长中文说明文字'.repeat(3)}` }, 'fixture-rules'), source: rules });
}
for (let index = 0; index < 30; index++) {
  visible.push({ entry: mkEntry(`page-${String(index).padStart(2, '0')}`, 'pageable', `item:${index}`, { note: `分页条目 ${index}` }, 'fixture-rules'), source: rules });
}

/** Rows outside the authorized partition or not visible by contract. */
const privateRows: Row[] = [
  { entry: mkEntry('rule-furnace', 'recipe', 'minecraft:熔炉', { note: '另一个世界的伪造内容' }, 'fixture-rules', { scopeKind: 'server', scope: otherScope }), source: rules },
  { entry: mkEntry('rule-torch', 'recipe', 'minecraft:torch', { note: '损坏来源内容' }, 'fixture-broken'), source: broken },
  { entry: mkEntry('server-chest', 'server.chest', '宝箱', { x: 9 }, 'fixture-version'), source: wrongVersion },
  { entry: mkEntry('null-value', 'note.null', 'minecraft:空值', undefined, 'fixture-rules'), source: rules },
  { entry: mkEntry('legacy-unscoped', 'recipe', 'minecraft:legacy', { note: '旧版未声明范围' }, 'fixture-rules', { scopeKind: undefined }), source: rules },
  { entry: mkEntry('rule-furnace', 'recipe', 'minecraft:熔炉', { note: '示例命名空间' }, 'fixture-examples', { namespace: 'example' }), source: examples },
  ...Array.from({ length: 50 }, (_, index) => ({
    entry: mkEntry(`000-sentinel-${index}`, 'pageable', 'sentinel', { note: `外部世界哨兵 ${index}` }, 'fixture-rules', { scopeKind: 'server' as const, scope: otherScope }),
    source: rules,
  })),
];

type Counters = { opens: number; pages: number; entries: number; lookups: number; authorizations: number; pageLimitCap?: number };

function countersOf(): Counters { return { opens: 0, pages: 0, entries: 0, lookups: 0, authorizations: 0 }; }

/**
 * Conforming scoped corpus: publishes complete visible identity slots before queries.
 * `hostile` injects a single out-of-scope lookup to exercise adapter re-checking.
 */
function makeCorpus(input: {
  rows: Row[];
  version?: string;
  integrity?: 'verified' | 'failed';
  counters?: Counters;
  hostile?: boolean;
  maxEntriesPerPartition?: number;
}): McKnowledgeCorpus {
  const version = input.version ?? releaseVersion;
  const integrity = input.integrity ?? 'verified';
  const counters = input.counters;
  const release = { releaseId, version, integrity };
  const prepared = new Map<string, McKnowledgeScopedIndex>();
  // Fixture preparation is independent of query. It uses the production neutral staging
  // primitive, without weakening KnowledgeService's duplicate-ID validation.
  for (const fixtureScope of [scope, otherScope]) {
    const resolution = resolveKnowledgeScope(fixtureScope);
    if (resolution.status !== 'resolved') throw new Error('unresolved fixture');
    for (const namespace of ['rule', 'example'] as const) {
      const stage = stageIdentityPartition({ release, namespace, scope: resolution.scope,
        maxEntries: input.maxEntriesPerPartition ?? 10_000, charge: () => {} });
      for (const row of input.rows) stage.add(row);
      const index = stage.seal();
      const foreignRow = input.hostile ? input.rows.find(row => row.entry.scope?.worldGenerationId === otherScope.worldGenerationId
        && row.entry.namespace === namespace && !index.lookup(row.entry.id)) : undefined;
      prepared.set(`${resolution.scopeKey}:${namespace}`, {
        ...index,
        page: request => {
          if (counters) {
            counters.pages++;
            if (counters.pageLimitCap !== undefined && request.limit > counters.pageLimitCap) throw new Error(`over-visit:${request.limit}`);
          }
          const page = index.page(request);
          if (counters) counters.entries += page.entries.length;
          return page;
        },
        lookup: id => {
          if (counters) counters.lookups++;
          return index.lookup(id) ?? (foreignRow?.entry.id === id ? {
            state: 'entry', id, row: foreignRow, duplicates: 1, body: 'private', digest: '0'.repeat(64),
          } : undefined);
        },
      });
    }
  }
  return {
    listReleases: () => [{ releaseId, version }],
    inspectRelease: (id: string) => id === releaseId ? release : undefined,
    openIndex: ({ releaseId: requested, namespace, scopeKey }) => {
      if (requested !== releaseId) return undefined;
      if (counters) counters.opens++;
      return prepared.get(`${scopeKey}:${namespace}`);
    },
  };
}

function makeAuthorizer(options: { scopeValue?: unknown; witnessOverride?: string; status?: 'authorized' | 'denied' | 'unresolved'; counters?: Counters } = {}): McKnowledgeAuthorizer {
  return {
    authorize: () => {
      if (options.counters) options.counters.authorizations++;
      const status = options.status ?? 'authorized';
      if (status === 'denied') return { status: 'denied', reason: 'fixture-denied' };
      if (status === 'unresolved') return { status: 'unresolved', missing: ['worldGenerationId'] };
      const scopeValue = options.scopeValue ?? scope;
      const resolution = resolveKnowledgeScope(scopeValue);
      if (resolution.status !== 'resolved') return { status: 'unresolved', missing: resolution.missing };
      return { status: 'authorized', scope: scopeValue as typeof scope, witness: options.witnessOverride ?? witnessForScope(secret, resolution.scopeKey) };
    },
  };
}

function sourceOf(overrides: Record<string, unknown> = {}, authorizer: McKnowledgeAuthorizer = makeAuthorizer()) {
  return createMcKnowledgeSource({
    corpus: makeCorpus({ rows: [...visible, ...privateRows] }),
    authorizer,
    witnessSecret: secret,
    ...overrides,
  });
}

const envelope = (result: unknown): number => Buffer.byteLength(JSON.stringify(result), 'utf8');
const assertEnvelope = (result: { limits: { maxBytes: number } }): void => {
  expect(envelope(result)).toBeLessThanOrEqual(result.limits.maxBytes);
};
const FORBIDDEN_PUBLIC_KEYS = ['excluded', 'scanned', 'visibleEntries', 'visited', 'watermark', 'scopeKey', 'witness', 'budget'];

describe('MC knowledge source: public view and authorization', () => {
  it('finds Chinese title/snippet hits with minimal projections and explicit knowledge classes', () => {
    const knowledge = sourceOf();
    const byTitle = knowledge.search({ releaseId, query: '熔炉' });
    expect(byTitle.status).toBe('hits');
    expect(byTitle.items[0]).toMatchObject({ id: 'rule-furnace', knowledgeClass: 'rule', evidence: 'verified', match: 'title', namespace: 'rule' });
    expect(byTitle.items[0]).not.toHaveProperty('value');
    for (const key of FORBIDDEN_PUBLIC_KEYS) expect(byTitle).not.toHaveProperty(key);

    const bySnippet = knowledge.search({ releaseId, query: '煤炭和木棍' });
    expect(bySnippet.items).toHaveLength(1);
    expect(bySnippet.items[0]).toMatchObject({ id: 'rule-torch', match: 'snippet' });

    expect(knowledge.search({ releaseId, query: 'stone' }).items[0]).toMatchObject({ id: 'ref-hardness', knowledgeClass: 'reference' });
    expect(knowledge.search({ releaseId, query: 'poplar_planks' }).items[0]).toMatchObject({ id: 'candidate-recipe', evidence: 'candidate-inherited-unverified' });
    expect(knowledge.search({ releaseId, query: '熔炉', namespaces: ['example'] }).items[0]).toMatchObject({
      id: 'example-furnace', namespace: 'example', knowledgeClass: 'example', evidence: 'verified',
    });
    expect(() => knowledge.search({ releaseId, query: 'stone', namespaces: ['reference' as never] }))
      .toThrow(/mc-knowledge-namespace-unsupported/);
  });

  it('keeps distinct IDs separate regardless of identical content', () => {
    const knowledge = sourceOf();
    const result = knowledge.search({ releaseId, query: '完全相同的摘要' });
    expect(result.items.map(item => item.id)).toEqual(['duplicate-a', 'duplicate-b', 'same-value-other-predicate', 'same-value-other-subject']);
    expect(result.items[0]!.duplicates).toBe(1);
    expect(result.items[1]!.duplicates).toBe(1);
  });

  it('returns an explicit empty result for an unrelated query', () => {
    const knowledge = sourceOf();
    const result = knowledge.search({ releaseId, query: '完全不存在的内容' });
    expect(result).toMatchObject({ status: 'no_matches', items: [], truncated: false, completeScan: true });
    assertEnvelope(result);
  });

  it('makes the public response identical when private rows are added, removed or collide', () => {
    const conforming = createMcKnowledgeSource({ corpus: makeCorpus({ rows: visible }), authorizer: makeAuthorizer(), witnessSecret: secret });
    const privateHeavy = createMcKnowledgeSource({ corpus: makeCorpus({ rows: [...visible, ...privateRows] }), authorizer: makeAuthorizer(), witnessSecret: secret });
    const hostile = createMcKnowledgeSource({ corpus: makeCorpus({ rows: [...visible, ...privateRows], hostile: true }), authorizer: makeAuthorizer(), witnessSecret: secret });
    for (const query of ['recipe', '宝箱', 'minecraft:空值', 'not-there']) {
      const first = conforming.search({ releaseId, query });
      expect(JSON.stringify(privateHeavy.search({ releaseId, query }))).toBe(JSON.stringify(first));
      expect(JSON.stringify(hostile.search({ releaseId, query }))).toBe(JSON.stringify(first));
    }
    const reversed = createMcKnowledgeSource({ corpus: makeCorpus({ rows: [...privateRows].reverse().concat([...visible].reverse()) }), authorizer: makeAuthorizer(), witnessSecret: secret });
    expect(JSON.stringify(reversed.search({ releaseId, query: 'recipe' }))).toBe(JSON.stringify(conforming.search({ releaseId, query: 'recipe' })));
    expect(hostile.read({ releaseId, namespace: 'rule', id: '000-sentinel-0' })).toEqual(
      conforming.read({ releaseId, namespace: 'rule', id: '000-sentinel-0' }));
    const readConforming = conforming.read({ releaseId, namespace: 'rule', id: 'rule-torch' });
    expect(readConforming.status).toBe('entry');
    expect(JSON.stringify(privateHeavy.read({ releaseId, namespace: 'rule', id: 'rule-torch' }))).toBe(JSON.stringify(readConforming));
    expect(JSON.stringify(hostile.read({ releaseId, namespace: 'rule', id: 'rule-torch' }))).toBe(JSON.stringify(readConforming));
    const page1 = conforming.search({ releaseId, query: 'recipe', limit: 2 });
    const page2 = conforming.search({ releaseId, query: 'recipe', limit: 2, cursor: page1.nextCursor });
    expect(JSON.stringify(privateHeavy.search({ releaseId, query: 'recipe', limit: 2 }))).toBe(JSON.stringify(page1));
    expect(JSON.stringify(privateHeavy.search({ releaseId, query: 'recipe', limit: 2, cursor: page1.nextCursor }))).toBe(JSON.stringify(page2));
  });

  it('rejects denied/unresolved authorization and refuses to treat scope shape as authorization', () => {
    expect(() => sourceOf({}, makeAuthorizer({ status: 'denied' })).search({ releaseId, query: '熔炉' })).toThrow(/mc-knowledge-not-authorized/);
    expect(() => sourceOf({}, makeAuthorizer({ scopeValue: { serverProfileId: 'only-partial' } })).search({ releaseId, query: '熔炉' })).toThrow(/mc-knowledge-scope-untrusted/);
    expect(() => sourceOf({}, makeAuthorizer({ witnessOverride: 'forged-witness' })).search({ releaseId, query: '熔炉' })).toThrow(/mc-knowledge-authorization-invalid/);
    const unbound = createMcKnowledgeSource({
      corpus: makeCorpus({ rows: visible }),
      authorizer: createBoundSessionAuthorizer({ bind: () => ({ state: 'unbound' }), witnessSecret: secret }),
      witnessSecret: secret,
    });
    expect(() => unbound.search({ releaseId, query: '熔炉' })).toThrow(/mc-knowledge-not-authorized/);
    const bound = createMcKnowledgeSource({
      corpus: makeCorpus({ rows: visible }),
      authorizer: createBoundSessionAuthorizer({ bind: () => ({ state: 'bound', scope }), witnessSecret: secret }),
      witnessSecret: secret,
    });
    expect(bound.search({ releaseId, query: '熔炉' }).items[0]).toMatchObject({ id: 'rule-furnace' });
    // A scope in the query payload is ignored; only the authorizer decides.
    const counters = countersOf();
    const withPayloadScope = sourceOf({}, makeAuthorizer({ counters }));
    const injected = withPayloadScope.search({ releaseId, query: '宝箱', scope: otherScope } as never);
    expect(injected.items.map(item => item.id)).toEqual(['server-chest']);
    expect(counters.authorizations).toBe(1);
    // Another authorized scope cannot see this world's server fact.
    const otherWorld = sourceOf({ corpus: makeCorpus({ rows: visible }) }, makeAuthorizer({ scopeValue: otherScope }));
    expect(otherWorld.search({ releaseId, query: '宝箱' }).status).toBe('no_matches');
    expect(otherWorld.read({ releaseId, namespace: 'rule', id: 'server-chest' })).toMatchObject({ status: 'not_found' });
  });

  it('rejects non-scalar scope components before corpus access', () => {
    const counters = countersOf();
    const knowledge = sourceOf({ corpus: makeCorpus({ rows: visible, counters }) },
      makeAuthorizer({ scopeValue: { ...scope, accountId: { nested: 'not-an-account' } } }));
    expect(() => knowledge.search({ releaseId, query: 'recipe' })).toThrow(/^mc-knowledge-scope-untrusted/);
    expect(counters.opens).toBe(0);
  });

  it('declares only implemented capabilities', () => {
    expect(MC_KNOWLEDGE_CAPABILITIES).toMatchObject({
      lexicalSearch: 'implemented', vectorSearch: 'not-implemented', semanticSearch: 'not-implemented',
      liveObservation: 'not-provided', harnessRegistry: 'not-connected', authority: 'declared-knowledge', readonly: true,
    });
    const result = sourceOf().search({ releaseId, query: '熔炉' });
    expect(result.capabilities.vectorSearch).toBe('not-implemented');
    expect(result.authority).toBe('declared-knowledge');
  });
});

describe('MC knowledge source: bounded iteration and cursors', () => {
  it('visits at most the scan budget through bounded pages and resumes from a visible boundary', () => {
    const counters = { ...countersOf(), pageLimitCap: 5 };
    const knowledge = createMcKnowledgeSource({
      corpus: makeCorpus({ rows: [...visible, ...privateRows], counters }),
      authorizer: makeAuthorizer(),
      witnessSecret: secret,
      maxScanEntriesPerPage: 5,
    });
    const first = knowledge.search({ releaseId, query: 'pageable', limit: 2 });
    expect(first.completeScan).toBe(false);
    expect(first.totalMatches).toBeUndefined();
    expect(first.truncated).toBe(true);
    expect(counters.entries).toBe(5);
    expect(counters.pages).toBeGreaterThan(0);
    const seen = new Set(first.items.map(item => item.id));
    let cursor = first.nextCursor;
    let guard = 0;
    while (cursor !== undefined) {
      const page = knowledge.search({ releaseId, query: 'pageable', limit: 2, cursor });
      for (const item of page.items) {
        expect(seen.has(item.id)).toBe(false);
        seen.add(item.id);
      }
      cursor = page.nextCursor;
      if (++guard > 100) throw new Error('cursor loop');
    }
    expect(seen.size).toBe(30);
    expect([...seen].sort()).toEqual(Array.from({ length: 30 }, (_, index) => `page-${String(index).padStart(2, '0')}`));
  });

  it('rejects an incomplete page whose continuation skips a slot', () => {
    const base = makeCorpus({ rows: visible });
    const corpus: McKnowledgeCorpus = { ...base, openIndex: input => {
      const index = base.openIndex(input)!;
      return { ...index, page: () => ({ ...index.page({ position: 0, limit: 1 }), nextPosition: 4 }) };
    } };
    const source = createMcKnowledgeSource({ corpus, authorizer: makeAuthorizer(), witnessSecret: secret, maxScanEntriesPerPage: 1 });
    expect(() => source.search({ releaseId, query: 'recipe' })).toThrow(/mc-knowledge-corpus-contract-violation/);
  });

  it('rejects search and read cursors when the same release version has a changed visible view', () => {
    const original = sourceOf({ maxReadBytes: 8 });
    const req = { releaseId, query: 'recipe', limit: 1 };
    const read = { releaseId, namespace: 'rule' as const, id: 'huge-value' };
    const searchCursor = original.search(req).nextCursor;
    const chunk = original.read(read);
    if (!searchCursor || chunk.status !== 'entry' || !chunk.nextCursor) throw new Error('expected cursors');
    const altered = { entry: mkEntry('a-new', 'recipe', undefined, 'new', rules.sourceId), source: rules };
    const changed = createMcKnowledgeSource({ corpus: makeCorpus({ rows: [...visible, altered] }), authorizer: makeAuthorizer(), witnessSecret: secret, maxReadBytes: 8 });
    expect(() => changed.search({ ...req, cursor: searchCursor })).toThrow(/mc-knowledge-invalid-cursor/);
    expect(() => changed.read({ ...read, cursor: chunk.nextCursor })).toThrow(/mc-knowledge-read-cursor-mismatch/);
  });

  it('rejects cursors from another query, release view, scope or namespace set, and oversized tokens', () => {
    const knowledge = sourceOf();
    const first = knowledge.search({ releaseId, query: 'recipe', limit: 2 });
    expect(first.nextCursor).toBeTypeOf('string');
    expect(() => knowledge.search({ releaseId, query: 'torch', cursor: first.nextCursor })).toThrow(/mc-knowledge-invalid-cursor/);
    expect(() => knowledge.search({ releaseId, query: 'recipe', namespaces: ['rule', 'example'], cursor: first.nextCursor })).toThrow(/mc-knowledge-invalid-cursor/);
    expect(() => knowledge.search({ releaseId, query: 'recipe', cursor: 'mc1.not-json' })).toThrow(/mc-knowledge-invalid-cursor/);
    expect(() => knowledge.search({ releaseId, query: 'recipe', cursor: `mc2.${'A'.repeat(5000)}` })).toThrow(/mc-knowledge-invalid-cursor/);
    const newer = createMcKnowledgeSource({ corpus: makeCorpus({ rows: visible, version: 'fx-2' }), authorizer: makeAuthorizer(), witnessSecret: secret });
    expect(() => newer.search({ releaseId, query: 'recipe', cursor: first.nextCursor })).toThrow(/mc-knowledge-invalid-cursor/);
    const otherWorld = sourceOf({}, makeAuthorizer({ scopeValue: otherScope }));
    expect(() => otherWorld.search({ releaseId, query: 'recipe', cursor: first.nextCursor })).toThrow(/mc-knowledge-invalid-cursor/);
  });
});

describe('MC knowledge source: point reads', () => {
  it('reads by authorized id with a point lookup, not a partition scan', () => {
    const counters = countersOf();
    const knowledge = createMcKnowledgeSource({
      corpus: makeCorpus({ rows: [...visible, ...privateRows], counters }),
      authorizer: makeAuthorizer(),
      witnessSecret: secret,
    });
    const result = knowledge.read({ releaseId, namespace: 'rule', id: 'rule-furnace' });
    expect(result.status).toBe('entry');
    expect(counters.lookups).toBe(1);
    expect(counters.pages).toBe(0);
    expect(counters.entries).toBe(0);
    if (result.status !== 'entry') throw new Error('expected entry');
    expect(result).toMatchObject({ id: 'rule-furnace', version: 'fx-1', source: 'fixture-rules', knowledgeClass: 'rule' });
  });

  it('treats missing, invalid and out-of-scope ids uniformly as not_found; explicit null is readable', () => {
    const knowledge = sourceOf();
    expect(knowledge.read({ releaseId, namespace: 'rule', id: 'missing-value' })).toMatchObject({ status: 'not_found' });
    expect(knowledge.read({ releaseId, namespace: 'rule', id: 'legacy-unscoped' })).toMatchObject({ status: 'not_found' });
    expect(knowledge.read({ releaseId, namespace: 'rule', id: 'rule-furnace:forged' })).toMatchObject({ status: 'not_found' });
    expect(knowledge.read({ releaseId, namespace: 'example', id: 'rule-torch' })).toMatchObject({ status: 'not_found' });
    const nullValue = knowledge.read({ releaseId, namespace: 'rule', id: 'null-value' });
    expect(nullValue.status).toBe('entry');
    if (nullValue.status === 'entry') {
      expect(nullValue.text).toBe('null');
      expect(nullValue.contentType).toBe('application/json');
    }
    expect(() => knowledge.read({ releaseId: 'other-release', namespace: 'rule', id: 'rule-furnace' }))
      .toThrow(/mc-knowledge-index-not-ready/);
    const failed = createMcKnowledgeSource({ corpus: makeCorpus({ rows: visible, integrity: 'failed' }), authorizer: makeAuthorizer(), witnessSecret: secret });
    expect(() => failed.read({ releaseId, namespace: 'rule', id: 'rule-furnace' })).toThrow(/mc-knowledge-release-integrity-failed/);
  });

  it('rejects conflicts inside the visible set', () => {
    const knowledge = sourceOf({ corpus: makeCorpus({ rows: conflicts }) });
    expect(() => knowledge.read({ releaseId, namespace: 'rule', id: 'collide-id' })).toThrow(/mc-knowledge-ambiguous-id/);
    expect(() => knowledge.search({ releaseId, query: 'collision.only' })).toThrow(/mc-knowledge-ambiguous-id/);
  });

  it.each([0, 63, 64])('does not split contradictory visible IDs at scan or internal page edge %i', (prefix) => {
    const rows = Array.from({ length: prefix }, (_, i) => ({
      entry: mkEntry(`a-${String(i).padStart(2, '0')}`, 'irrelevant', undefined, i, rules.sourceId), source: rules,
    }));
    rows.push(...conflicts);
    const source = createMcKnowledgeSource({ corpus: makeCorpus({ rows }), authorizer: makeAuthorizer(), witnessSecret: secret, maxScanEntriesPerPage: Math.max(1, prefix + 1) });
    // Even a query that matches only one candidate must not get a readable-looking identity.
    expect(() => source.search({ releaseId, query: 'alpha', limit: 1 })).toThrow(/mc-knowledge-ambiguous-id/);
    expect(() => source.read({ releaseId, namespace: 'rule', id: 'collide-id' })).toThrow(/mc-knowledge-ambiguous-id/);
  });

  it('consolidates exact duplicates once but advances to the next distinct ID', () => {
    const first = { entry: mkEntry('a-same', 'test.match', undefined, { b: 2, a: 1 }, rules.sourceId), source: rules };
    const equivalent = { entry: { ...first.entry, value: { a: 1, b: 2 } }, source: rules };
    const next = { entry: { ...first.entry, id: 'b-next', value: { b: 3, a: 1 } }, source: rules };
    const decoy = { entry: { ...first.entry, value: 'private', scopeKind: 'server' as const, scope: otherScope }, source: rules };
    const knowledge = createMcKnowledgeSource({ corpus: makeCorpus({ rows: [first, decoy, equivalent, next] }), authorizer: makeAuthorizer(), witnessSecret: secret, maxScanEntriesPerPage: 1 });
    const result = knowledge.search({ releaseId, query: 'test.match', limit: 1 });
    expect(result.items).toMatchObject([{ id: 'a-same', duplicates: 2 }]);
    expect(result.nextCursor).toBeTypeOf('string');
    expect(knowledge.read({ releaseId, namespace: 'rule', id: 'a-same' })).toMatchObject({ status: 'entry', text: '{"a":1,"b":2}' });
    const last = knowledge.search({ releaseId, query: 'test.match', limit: 1, cursor: result.nextCursor });
    expect(last.items).toMatchObject([{ id: 'b-next', duplicates: 1 }]);
    expect(last.nextCursor).toBeUndefined();
    expect(last.completeScan).toBe(true);
  });

  it('never exposes a sole value from a partition-capacity boundary', () => {
    const rows = conflicts;
    const knowledge = createMcKnowledgeSource({ corpus: makeCorpus({ rows, maxEntriesPerPartition: 1 }), authorizer: makeAuthorizer(), witnessSecret: secret, maxScanEntriesPerPage: 1 });
    expect(() => knowledge.read({ releaseId, namespace: 'rule', id: 'collide-id' })).toThrow(/mc-knowledge-ambiguous-id/);
  });

  it('continues a generated read cursor beyond the core query cursor bound', () => {
    const raw = '中文😀'.repeat(1500);
    const row = { entry: mkEntry('large', 'note', undefined, raw, rules.sourceId), source: rules };
    const knowledge = sourceOf({ corpus: makeCorpus({ rows: [row] }), maxReadBytes: 8192 });
    const req = { releaseId, namespace: 'rule' as const, id: 'large' };
    const first = knowledge.read(req);
    if (first.status !== 'entry' || !first.nextCursor) throw new Error('missing first continuation');
    const second = knowledge.read({ ...req, cursor: first.nextCursor, maxBytes: 4096 });
    if (second.status !== 'entry' || !second.nextCursor) throw new Error('missing second continuation');
    expect(second.nextOffset).toBeGreaterThan(10_000);
    const third = knowledge.read({ ...req, cursor: second.nextCursor });
    expect(third).toMatchObject({ status: 'entry', offset: second.nextOffset, done: true, digest: first.digest });
    if (third.status !== 'entry') throw new Error('missing final chunk');
    expect(first.text + second.text + third.text).toBe(raw);
  });

  it('continues chunks through a bound cursor and rejects stale release/scope/namespace/version/digest views', () => {
    const knowledge = sourceOf({ maxReadBytes: 64 });
    const wholeReader = sourceOf({ maxReadBytes: 8192 });
    const whole = wholeReader.read({ releaseId, namespace: 'rule', id: 'huge-value', maxBytes: 8192 });
    if (whole.status !== 'entry') throw new Error('expected entry');
    expect(whole.done).toBe(true);

    let chunk = knowledge.read({ releaseId, namespace: 'rule', id: 'huge-value', maxBytes: 64 });
    if (chunk.status !== 'entry') throw new Error('expected entry');
    const firstCursor = chunk.nextCursor;
    expect(firstCursor).toBeTypeOf('string');
    let assembled = '';
    let guard = 0;
    for (;;) {
      assembled += chunk.text;
      expect(chunk.digest).toBe(whole.digest);
      expect(chunk.text).not.toContain('\uFFFD');
      expect(chunk.byteLength).toBeLessThanOrEqual(64);
      if (chunk.nextCursor === undefined) break;
      chunk = knowledge.read({ releaseId, namespace: 'rule', id: 'huge-value', cursor: chunk.nextCursor });
      if (chunk.status !== 'entry') throw new Error('expected entry');
      if (++guard > 10_000) throw new Error('chunk loop');
    }
    expect(assembled).toBe(whole.text);

    const otherWorld = sourceOf({ maxReadBytes: 64 }, makeAuthorizer({ scopeValue: otherScope }));
    expect(() => otherWorld.read({ releaseId, namespace: 'rule', id: 'huge-value', cursor: firstCursor }))
      .toThrow(/mc-knowledge-read-cursor-mismatch/);
    const newer = createMcKnowledgeSource({ corpus: makeCorpus({ rows: visible, version: 'fx-2' }), authorizer: makeAuthorizer(), witnessSecret: secret, maxReadBytes: 64 });
    expect(() => newer.read({ releaseId, namespace: 'rule', id: 'huge-value', cursor: firstCursor }))
      .toThrow(/mc-knowledge-read-cursor-mismatch/);
    expect(() => knowledge.read({ releaseId, namespace: 'rule', id: 'huge-value', version: 'fx-2' }))
      .toThrow(/mc-knowledge-version-mismatch/);
    expect(() => knowledge.read({ releaseId, namespace: 'rule', id: 'huge-value', digest: '0'.repeat(64) }))
      .toThrow(/mc-knowledge-digest-mismatch/);
    expect(() => knowledge.read({ releaseId, namespace: 'rule', id: 'huge-value', offset: 10_000_000 }))
      .toThrow(/mc-knowledge-invalid-offset/);
    // Namespace is part of the read view: the same id in another namespace cannot continue a chunk.
    const ruleChunk = knowledge.read({ releaseId, namespace: 'rule', id: 'both-scope', maxBytes: 8 });
    if (ruleChunk.status !== 'entry' || ruleChunk.nextCursor === undefined) throw new Error('expected chunk');
    expect(knowledge.read({ releaseId, namespace: 'example', id: 'both-scope' }).status).toBe('entry');
    expect(() => knowledge.read({ releaseId, namespace: 'example', id: 'both-scope', cursor: ruleChunk.nextCursor }))
      .toThrow(/mc-knowledge-read-cursor-mismatch/);
    expect(() => knowledge.read({ releaseId, namespace: 'rule', id: 'huge-value', cursor: firstCursor, offset: 4 }))
      .toThrow(/mc-knowledge-read-cursor-conflict/);
  });
});

describe('MC knowledge source: response budgets and read envelopes', () => {
  it('bounds the complete serialized search envelope, including cursor bytes', () => {
    const knowledge = sourceOf({ maxResponseBytes: 2048, maxHits: 20 }, makeAuthorizer());
    for (const query of ['recipe', '批量', '🔎不存在']) {
      assertEnvelope(knowledge.search({ releaseId, query }));
    }
  });

  it('resumes an unmatched scan at the next namespace without revisiting an exhausted partition', () => {
    const rows = [
      { entry: mkEntry('unmatched-rule', 'recipe', undefined, 'anything', rules.sourceId), source: rules },
      { entry: mkEntry('matched-example', 'only-this', undefined, 'value', examples.sourceId, { namespace: 'example' }), source: examples },
    ];
    const counters = countersOf();
    const knowledge = sourceOf({ corpus: makeCorpus({ rows, counters }), maxScanEntriesPerPage: 1 });
    const req = { releaseId, query: 'only-this', namespaces: ['rule', 'example'] as const };
    const first = knowledge.search(req);
    expect(first).toMatchObject({ status: 'no_matches', completeScan: false });
    expect(first.nextCursor).toBeTypeOf('string');
    const second = knowledge.search({ ...req, cursor: first.nextCursor });
    expect(second.items.map(row => row.id)).toEqual(['matched-example']);
    expect(second.completeScan).toBe(true);
    expect(second.nextCursor).toBeUndefined();
    expect([counters.pages, counters.entries]).toEqual([2, 2]);
  });

  it('resumes exactly at the next visible slot when response packing clips across namespaces', () => {
    const rows = (['rule', 'example'] as const).flatMap(namespace => [0, 1, 2].map(i => {
      const source = namespace === 'rule' ? rules : examples;
      return { entry: mkEntry(`${namespace}-${i}-${'😀'.repeat(110)}`, 'r3.clip', undefined, 'body', source.sourceId, { namespace }), source };
    }));
    const knowledge = sourceOf({ corpus: makeCorpus({ rows }), maxResponseBytes: 2048, maxHits: 6 });
    const req = { releaseId, query: 'r3.clip', namespaces: ['rule', 'example'] as const };
    const first = knowledge.search(req);
    expect(first.completeScan).toBe(true);
    expect(first.nextCursor).toBeTypeOf('string');
    expect(first.items.length).toBeLessThan(rows.length);
    const ids: string[] = [];
    let page = first;
    for (let remaining = rows.length; remaining > 0; remaining--) {
      expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(2048);
      expect(page.items.length).toBeGreaterThan(0);
      ids.push(...page.items.map(hit => hit.id));
      if (!page.nextCursor) break;
      page = knowledge.search({ ...req, cursor: page.nextCursor });
    }
    expect(page.nextCursor).toBeUndefined();
    expect(ids).toEqual(rows.map(row => row.entry.id));
  });

  it('fails closed when even the first projected hit cannot fit the envelope', () => {
    const knowledge = sourceOf({ maxResponseBytes: 2048 });
    expect(() => knowledge.search({ releaseId, query: 'oversized.entry' })).toThrow(/mc-knowledge-response-budget-exceeded/);
  });

  it('keeps read payload and full response caps separate, and never widens the configured chunk cap', () => {
    const knowledge = sourceOf({ maxReadBytes: 64 });
    const wide = knowledge.read({ releaseId, namespace: 'rule', id: 'huge-value', maxBytes: 9000 });
    if (wide.status !== 'entry') throw new Error('expected entry');
    expect(Buffer.byteLength(wide.text, 'utf8')).toBeLessThanOrEqual(wide.limits.maxChunkBytes);
    expect(wide.limits.maxChunkBytes).toBe(64);
    expect(envelope(wide)).toBeLessThanOrEqual(wide.limits.maxResponseBytes);
    expect(() => knowledge.read({ releaseId, namespace: 'rule', id: 'huge-value', maxBytes: 3 }))
      .toThrow(/mc-knowledge-read-budget-too-small/);
    const tight = sourceOf({ maxReadBytes: 2048, maxReadResponseBytes: 1024 });
    expect(() => tight.read({ releaseId, namespace: 'rule', id: 'huge-value', maxBytes: 1024 }))
      .toThrow(/mc-knowledge-response-budget-exceeded/);
  });

  it('also caps the full not_found envelope', () => {
    expect(() => sourceOf({ maxReadResponseBytes: 1024 }).read({ releaseId, namespace: 'rule', id: '缺'.repeat(500) }))
      .toThrow(/^mc-knowledge-response-budget-exceeded$/);
  });

  it('is read-only and independent of returned-object mutation', () => {
    const corpus = makeCorpus({ rows: visible });
    const knowledge = createMcKnowledgeSource({ corpus, authorizer: makeAuthorizer(), witnessSecret: secret });
    for (const method of ['publish', 'activate', 'write', 'delete', 'import'] as const) {
      expect((knowledge as unknown as Record<string, unknown>)[method]).toBeUndefined();
    }
    const first = knowledge.search({ releaseId, query: '熔炉' });
    (first.items[0] as { title: string }).title = 'mutated';
    expect(knowledge.search({ releaseId, query: '熔炉' }).items[0]!.title).not.toBe('mutated');
    expect(knowledge.listReleases()).toEqual([{ releaseId, version: releaseVersion }]);
  });
});
