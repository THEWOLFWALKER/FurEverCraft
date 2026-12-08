import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KnowledgeSource,
  KnowledgeSourceError,
  knowledgeCitationId,
  type KnowledgeEntry,
  type KnowledgePartitionPort,
} from '../../src/harness/core/knowledge-source.js';
import { loadLocalKnowledgeIndex } from '../../src/harness/knowledge/local-corpus.js';

// Synthetic local knowledge only. No Minecraft, network or game data is involved.
const WORKSPACE = 'ws_0123456789abcdef01234567';
const OTHER_WORKSPACE = 'ws_fedcba9876543210fedcba98';
const VERSION = '2026.12';
const NS = 'notes';
const SECRET = 'SECRET_BODY_SENTINEL_4d2a';
const OTHER_SCOPE_SECRET = 'OTHER_SCOPE_SENTINEL_9f81';

const longChinese = '本地知识条目用于测试多字节边界，包含中文、标点与表情 😀，分块读取不能截断半个字符。'.repeat(6);
const dataDirs: string[] = [];
afterEach(() => { while (dataDirs.length) rmSync(dataDirs.pop()!, { recursive: true, force: true }); });

function entry(id: string, title: string, text: string, extra: Partial<KnowledgeEntry> = {}): Record<string, unknown> {
  return { id, title, text, source: `fixture://${id}`, ...extra };
}

const visibleEntries = [
  entry('note-quota-a', 'Quota policy', `Requests are capped per window. ${SECRET}`),
  entry('note-quota-b', 'Billing quota', 'Quota changes are reviewed by the operator. Billing stays local.'),
  entry('note-zh', '配额说明', '本地知识配额说明，包含中文与表情 😀。'),
  entry('note-long', 'Long chunk entry', longChinese),
  entry('note-unrelated', 'Foliage', 'Leaves turn color in autumn; nothing about quotas.'),
];

function writeIndex(overrides: Record<string, unknown> = {}): { file: string; corpusId: string } {
  // Trusted fixture directory: the corpus loader rejects world-writable OS temp ancestors.
  const dir = mkdtempSync(join(process.cwd(), '.harness-knowledge-'));
  chmodSync(dir, 0o700);
  dataDirs.push(dir);
  const file = join(dir, 'index.json');
  const corpusId = String(overrides.corpusId ?? 'local-fixture-v1');
  writeFileSync(file, JSON.stringify({
    indexVersion: 1,
    corpusId,
    workspaceId: WORKSPACE,
    version: VERSION,
    namespace: NS,
    expiresAt: '2099-01-01T00:00:00.000Z',
    permission: { basis: 'operator-provided synthetic fixture; not third-party content', redistribution: 'local-only' },
    entries: visibleEntries,
    ...overrides,
  }));
  return { file, corpusId };
}

function sourceFrom(file: string, options: Record<string, unknown> = {}) {
  return new KnowledgeSource({ partition: loadLocalKnowledgeIndex({ file, workspaceId: WORKSPACE, expectedVersion: VERSION, expectedNamespace: NS }), ...options });
}

function privateHeavyIndex(): { file: string; corpusId: string } {
  return writeIndex({
    entries: [
      ...visibleEntries,
      entry('note-private-workspace', 'Quota other workspace', `Other workspace quota. ${OTHER_SCOPE_SECRET}`, { workspaceId: OTHER_WORKSPACE }),
      entry('note-private-version', 'Quota other version', `Other version quota. ${OTHER_SCOPE_SECRET}`, { version: '2027.01' }),
      entry('note-private-namespace', 'Quota other namespace', `Other namespace quota. ${OTHER_SCOPE_SECRET}`, { namespace: 'private' }),
      entry('aaa-private-secret', 'Quota private sentinel', `SENTINEL quota ${OTHER_SCOPE_SECRET}`, { workspaceId: OTHER_WORKSPACE }),
    ],
  });
}

describe('neutral knowledge source R1: scoped, bounded search/read', () => {
  it('returns bounded citations without scope leakage and never the full body', () => {
    const { file, corpusId } = writeIndex();
    const source = sourceFrom(file);
    const result = source.search({ query: 'quota', limit: 5 });
    expect(result.status).toBe('ok');
    expect(result.corpusId).toBe(corpusId);
    expect(result.version).toBe(VERSION);
    expect(result.items.length).toBeGreaterThan(0);
    for (const hit of result.items) {
      expect(hit.citationId).toMatch(/^k1_[a-f0-9]{16}$/);
      expect(hit.citationId).toBe(knowledgeCitationId(source.binding(), hit.id));
      expect(hit.version).toBe(VERSION);
      expect(hit.namespace).toBe(NS);
      expect(hit.snippet.length).toBeLessThanOrEqual(161);
    }
    const serialized = JSON.stringify(result);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(result.limits.maxBytes);
    for (const forbidden of ['workspaceId', 'workspace', 'scopeKey', 'OTHER_SCOPE_SENTINEL_9f81']) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(serialized).not.toContain(longChinese);
  });

  it('keeps public results, paging and reads identical when private rows are present', () => {
    const clean = sourceFrom(writeIndex().file);
    const heavy = sourceFrom(privateHeavyIndex().file);
    for (const query of ['quota', '配额', 'nonexistent-term']) {
      expect(JSON.stringify(heavy.search({ query, limit: 2 }))).toBe(JSON.stringify(clean.search({ query, limit: 2 })));
    }
    const page1 = clean.search({ query: 'quota', limit: 1 });
    const page2 = clean.search({ query: 'quota', limit: 1, cursor: page1.nextCursor });
    expect(JSON.stringify(heavy.search({ query: 'quota', limit: 1 }))).toBe(JSON.stringify(page1));
    expect(JSON.stringify(heavy.search({ query: 'quota', limit: 1, cursor: page1.nextCursor }))).toBe(JSON.stringify(page2));
    const read = clean.read({ id: 'note-quota-a' });
    expect(JSON.stringify(heavy.read({ id: 'note-quota-a' }))).toBe(JSON.stringify(read));
    // The private sentinel is not readable by id either.
    expect(heavy.read({ id: 'aaa-private-secret' })).toMatchObject({ status: 'not_found' });
    expect(JSON.stringify(heavy.read({ id: 'aaa-private-secret' }))).not.toContain(OTHER_SCOPE_SECRET);
  });

  it('rejects cursors from another query, corpus/version and oversized tokens', () => {
    const first = sourceFrom(writeIndex().file).search({ query: 'quota', limit: 1 });
    expect(first.nextCursor).toBeTypeOf('string');
    const source = sourceFrom(writeIndex().file);
    expect(() => source.search({ query: 'billing', cursor: first.nextCursor })).toThrow(KnowledgeSourceError);
    expect(() => source.search({ query: 'quota', cursor: 'k1.not-json' })).toThrow(KnowledgeSourceError);
    expect(() => source.search({ query: 'quota', cursor: `k1.${'A'.repeat(5000)}` })).toThrow(KnowledgeSourceError);
    const otherCorpus = sourceFrom(writeIndex({ corpusId: 'other-corpus' }).file);
    expect(() => otherCorpus.search({ query: 'quota', cursor: first.nextCursor })).toThrow(KnowledgeSourceError);
  });

  it('returns no data for an expired corpus', () => {
    const { file } = writeIndex({ expiresAt: '2000-01-01T00:00:00.000Z' });
    const source = sourceFrom(file);
    expect(source.available()).toEqual({ ok: false, reason: 'knowledge-expired' });
    expect(source.search({ query: 'quota' })).toMatchObject({ status: 'unavailable', items: [], reason: 'knowledge-expired' });
    const read = source.read({ id: 'note-quota-a' });
    expect(read).toMatchObject({ status: 'unavailable', reason: 'knowledge-expired' });
    expect(JSON.stringify(read)).not.toContain(SECRET);
  });

  it('reads by point lookup in UTF-8-safe chunks with a stable digest and bound continuation', () => {
    const source = sourceFrom(writeIndex().file);
    const whole = source.read({ id: 'note-long', maxBytes: 8192 });
    if (whole.status !== 'ok') throw new Error('expected ok');
    expect(whole.done).toBe(true);
    let chunk = source.read({ id: 'note-long', maxBytes: 7 });
    if (chunk.status !== 'ok') throw new Error('expected ok');
    const firstCursor = chunk.nextCursor;
    expect(firstCursor).toBeTypeOf('string');
    let assembled = '';
    let guard = 0;
    for (;;) {
      assembled += chunk.text;
      expect(chunk.text).not.toContain('\uFFFD');
      expect(chunk.byteLength).toBeLessThanOrEqual(7);
      expect(chunk.digest).toBe(whole.digest);
      if (chunk.nextCursor === undefined) break;
      chunk = source.read({ id: 'note-long', cursor: chunk.nextCursor, maxBytes: 7 });
      if (chunk.status !== 'ok') throw new Error('expected ok');
      if (++guard > 10_000) throw new Error('chunk loop');
    }
    expect(assembled).toBe(whole.text);
    expect(() => source.read({ id: 'note-quota-a', cursor: firstCursor })).toThrow(/knowledge\/read-cursor-mismatch/);
    expect(() => source.read({ id: 'note-long', offset: 1_000_000 })).toThrow(/knowledge\/invalid-offset/);
    expect(() => source.read({ id: 'note-long', maxBytes: 3 })).toThrow(/knowledge\/read-budget-too-small/);
    expect(source.read({ id: 'note-long', version: '2027.01' })).toMatchObject({ status: 'version-mismatch' });
    expect(source.read({ id: 'note-long', digest: '0'.repeat(64) })).toMatchObject({ status: 'digest-mismatch' });
    expect(() => source.read({ id: 'note-long', cursor: firstCursor, offset: 4 })).toThrow(/knowledge\/invalid-cursor/);
  });

  it('searches and looks up within one bounded scan/lookup, not a full re-materialisation', () => {
    const { file } = writeIndex();
    const inner = loadLocalKnowledgeIndex({ file, workspaceId: WORKSPACE });
    let entriesCalls = 0;
    let lookupCalls = 0;
    const counted: KnowledgePartitionPort = {
      binding: () => inner.binding(),
      entries: () => { entriesCalls++; return inner.entries(); },
      lookup: (id: string) => { lookupCalls++; return inner.lookup(id); },
    };
    const source = new KnowledgeSource({ partition: counted });
    source.search({ query: 'quota' });
    expect(entriesCalls).toBe(1);
    source.read({ id: 'note-quota-a' });
    expect(lookupCalls).toBe(1);
    expect(entriesCalls).toBe(1);
  });

  it('fails closed on an index without an explicit permission basis or for the wrong workspace', () => {
    const noPermission = writeIndex({ permission: { basis: '', redistribution: 'local-only' } });
    expect(() => loadLocalKnowledgeIndex({ file: noPermission.file, workspaceId: WORKSPACE })).toThrow(/knowledge\/index-invalid/);
    const redistribution = writeIndex({ permission: { basis: 'fixture', redistribution: 'public' } });
    expect(() => loadLocalKnowledgeIndex({ file: redistribution.file, workspaceId: WORKSPACE })).toThrow(/knowledge\/index-invalid/);
    const clean = writeIndex();
    expect(() => loadLocalKnowledgeIndex({ file: clean.file, workspaceId: OTHER_WORKSPACE })).toThrow(/knowledge\/index-invalid/);
  });
});
