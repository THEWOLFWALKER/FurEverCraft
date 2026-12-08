import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareMinecraftKnowledgeSource, MinecraftKnowledgeUnavailable } from '../../src/adapters/minecraft/knowledge-adapter.js';

const WORKSPACE = 'ws_0123456789abcdef01234567';
const PRIVATE_SENTINEL = 'MC_PRIVATE_SCOPE_SENTINEL_5a2f';
const AUTHORIZED_SCOPE = { serverProfileId: 'server-a', accountId: 'account-a', worldGenerationId: 'world-1', dimensionId: 'minecraft:overworld' };
const OTHER_SCOPE = { ...AUTHORIZED_SCOPE, worldGenerationId: 'world-2' };
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function source(sourceId: string, verified: boolean, extra: Record<string, unknown> = {}) {
  return {
    sourceId, version: '26.3', kind: verified ? 'verified-rules' : 'examples', origin: `fixture://${sourceId}`,
    verified, covers: ['recipe'], registeredAt: '2026-12-08T00:00:00.000Z', ...extra,
  };
}
function fact(id: string, predicate: string, subject: string | undefined, value: unknown, sourceId: string, extra: Record<string, unknown> = {}) {
  return { id, namespace: 'rule', predicate, ...(subject ? { subject } : {}), value, sourceId, sourceVersion: '26.3', scopeKind: 'global', ...extra };
}

function release(): Record<string, unknown> {
  return {
    releaseId: 'release-1', version: '26.3', integrity: 'verified', createdAt: '2026-12-08T00:00:00.000Z',
    manifest: {
      manifestVersion: 'fixture-1', createdAt: '2026-12-08T00:00:00.000Z',
      sources: [
        source('verified-rules', true),
        source('candidate-rules', true, { inherited: true, evidence: 'candidate-inherited-unverified' }),
        source('example-source', false),
      ],
    },
    rules: [
      fact('mc:recipe:stone', 'recipe', 'minecraft:stone', { result: 'stone' }, 'verified-rules'),
      fact('mc:candidate:plank', 'recipe', 'minecraft:plank', { n: 2 }, 'candidate-rules'),
      fact('mc:server:chest', 'server.chest', 'chest', { x: 1, y: 2, z: 3 }, 'verified-rules', { scopeKind: 'server', scope: AUTHORIZED_SCOPE }),
      fact('mc:server:other', 'server.chest', 'other', { note: PRIVATE_SENTINEL }, 'verified-rules', { scopeKind: 'server', scope: OTHER_SCOPE }),
      fact('mc:legacy:old', 'recipe', 'legacy', { note: PRIVATE_SENTINEL }, 'verified-rules', { scopeKind: undefined }),
      { id: 'mc:example', namespace: 'example', predicate: 'recipe', subject: 'example', value: { note: PRIVATE_SENTINEL }, sourceId: 'example-source', sourceVersion: '26.3', scopeKind: 'global' },
    ],
  };
}

function fixture(overrides: Record<string, unknown> = {}, releaseOverride?: Record<string, unknown>): { configFile: string; releaseFile: string } {
  const dir = mkdtempSync(join(process.cwd(), '.mc-knowledge-'));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  const releaseFile = join(dir, 'release.json');
  writeFileSync(releaseFile, JSON.stringify(releaseOverride ?? release()));
  const configFile = join(dir, 'mc-config.json');
  writeFileSync(configFile, JSON.stringify({
    schemaVersion: 1,
    enabled: true,
    permission: { basis: 'operator-provided synthetic fixture; not third-party content', redistribution: 'local-only' },
    releaseRef: 'release.json',
    workspaceId: WORKSPACE,
    releaseId: 'release-1',
    releaseVersion: '26.3',
    namespace: 'rule',
    scope: AUTHORIZED_SCOPE,
    maxResults: 5,
    maxReadBytes: 1024,
    ...overrides,
  }));
  return { configFile, releaseFile };
}

describe('optional Minecraft declared-knowledge adapter', () => {
  it('prepares a bounded declared-knowledge partition and keeps private scopes out', async () => {
    const { configFile } = fixture();
    const prepared = await prepareMinecraftKnowledgeSource({ configFile, workspaceId: WORKSPACE });
    expect(prepared.provenance).toMatchObject({
      kind: 'minecraft-declared-knowledge', authority: 'declared-knowledge',
      liveObservation: false, hybrid: 'not-supported', releaseId: 'release-1', releaseVersion: '26.3', namespace: 'rule',
    });
    expect(prepared.knowledge.source.semanticSummary()).toMatchObject({ configured: false });
    const search = prepared.knowledge.source.search({ query: 'chest' });
    expect(search.status).toBe('ok');
    const ids = search.items.map(item => item.id);
    expect(ids).toContain('mc:server:chest');
    const candidateSearch = prepared.knowledge.source.search({ query: 'plank' });
    const candidateHit = candidateSearch.items.find(item => item.id === 'mc:candidate:plank');
    expect(candidateHit).toMatchObject({ evidence: 'candidate-inherited-unverified', knowledgeClass: 'rule' });
    expect(JSON.stringify(candidateSearch)).not.toContain('candidate-inherited-unverified\"?');
    expect(ids).not.toContain('mc:server:other');
    expect(ids).not.toContain('mc:legacy:old');
    expect(JSON.stringify(search)).not.toContain(PRIVATE_SENTINEL);
    expect(prepared.knowledge.source.read({ id: 'mc:server:other' })).toMatchObject({ status: 'not_found' });
    const readable = prepared.knowledge.source.read({ id: 'mc:recipe:stone', maxBytes: 1024 });
    expect(readable.status).toBe('ok');
    if (readable.status === 'ok') expect(readable.text).toContain('stone');
    const candidateRead = prepared.knowledge.source.read({ id: 'mc:candidate:plank' });
    expect(candidateRead).toMatchObject({ status: 'ok', evidence: 'candidate-inherited-unverified', knowledgeClass: 'rule' });
  });

  it('fails closed for unconfigured/invalid/unauthorized material and version mismatch', async () => {
    const { configFile } = fixture();
    await expect(prepareMinecraftKnowledgeSource({ configFile, workspaceId: 'ws_fedcba9876543210fedcba98' }))
      .rejects.toBeInstanceOf(MinecraftKnowledgeUnavailable);
    await expect(prepareMinecraftKnowledgeSource({ configFile: join(process.cwd(), 'missing.json'), workspaceId: WORKSPACE }))
      .rejects.toBeInstanceOf(MinecraftKnowledgeUnavailable);
    const badVersion = fixture({ releaseVersion: '26.2' });
    await expect(prepareMinecraftKnowledgeSource({ configFile: badVersion.configFile, workspaceId: WORKSPACE }))
      .rejects.toBeInstanceOf(MinecraftKnowledgeUnavailable);
    const noPermission = fixture({ permission: { basis: '', redistribution: 'local-only' } });
    await expect(prepareMinecraftKnowledgeSource({ configFile: noPermission.configFile, workspaceId: WORKSPACE }))
      .rejects.toBeInstanceOf(MinecraftKnowledgeUnavailable);
    const publicPermission = fixture({ permission: { basis: 'fixture', redistribution: 'public' } });
    await expect(prepareMinecraftKnowledgeSource({ configFile: publicPermission.configFile, workspaceId: WORKSPACE }))
      .rejects.toBeInstanceOf(MinecraftKnowledgeUnavailable);
    // Failed release integrity is rejected without exposing content.
    const dir = mkdtempSync(join(process.cwd(), '.mc-knowledge-'));
    chmodSync(dir, 0o700); dirs.push(dir);
    const brokenRelease = release();
    brokenRelease.integrity = 'failed';
    const releaseFile = join(dir, 'release.json');
    writeFileSync(releaseFile, JSON.stringify(brokenRelease));
    const configFile2 = join(dir, 'config.json');
    writeFileSync(configFile2, JSON.stringify({
      schemaVersion: 1, enabled: true,
      permission: { basis: 'fixture', redistribution: 'local-only' },
      releaseRef: 'release.json', workspaceId: WORKSPACE, releaseVersion: '26.3', namespace: 'rule', scope: AUTHORIZED_SCOPE,
    }));
    await expect(prepareMinecraftKnowledgeSource({ configFile: configFile2, workspaceId: WORKSPACE }))
      .rejects.toBeInstanceOf(MinecraftKnowledgeUnavailable);
  });

  it('counts only visible authorized sources and keeps private additions out of capabilities/results/cursors', async () => {
    const base = fixture();
    const privateHeavy = (() => {
      const releaseValue = release();
      const manifest = releaseValue.manifest as { sources: unknown[] };
      manifest.sources.push(source('private-example', false, { covers: [] }));
      (releaseValue.rules as unknown[]).push(
        { id: 'mc:private:other-world', namespace: 'rule', predicate: 'server.chest', subject: 'private', value: { note: PRIVATE_SENTINEL }, sourceId: 'verified-rules', sourceVersion: '26.3', scopeKind: 'server', scope: OTHER_SCOPE },
        { id: 'mc:private:example', namespace: 'example', predicate: 'recipe', subject: 'private', value: { note: PRIVATE_SENTINEL }, sourceId: 'private-example', sourceVersion: '26.3', scopeKind: 'global' },
      );
      return fixture({}, releaseValue);
    })();
    const a = await prepareMinecraftKnowledgeSource({ configFile: base.configFile, workspaceId: WORKSPACE });
    const b = await prepareMinecraftKnowledgeSource({ configFile: privateHeavy.configFile, workspaceId: WORKSPACE });
    expect(JSON.stringify(b.provenance)).toBe(JSON.stringify(a.provenance));
    const pageA = a.knowledge.source.search({ query: 'recipe', limit: 1 });
    const pageB = b.knowledge.source.search({ query: 'recipe', limit: 1 });
    expect(JSON.stringify(pageB)).toBe(JSON.stringify(pageA));
    expect(pageA.nextCursor).toBeTypeOf('string');
    expect(JSON.stringify(b.knowledge.source.search({ query: 'recipe', limit: 1, cursor: pageA.nextCursor })))
      .toBe(JSON.stringify(a.knowledge.source.search({ query: 'recipe', limit: 1, cursor: pageA.nextCursor })));
    expect(JSON.stringify(b.knowledge.source.read({ id: 'mc:candidate:plank' })))
      .toBe(JSON.stringify(a.knowledge.source.read({ id: 'mc:candidate:plank' })));
    expect(JSON.stringify(b.provenance)).not.toContain(PRIVATE_SENTINEL);
  });

  it('pins the release identity and rejects missing or mismatched releaseId at the same version', async () => {
    const missing = fixture({ releaseId: undefined });
    await expect(prepareMinecraftKnowledgeSource({ configFile: missing.configFile, workspaceId: WORKSPACE }))
      .rejects.toBeInstanceOf(MinecraftKnowledgeUnavailable);
    const wrong = fixture({ releaseId: 'release-replaced' });
    await expect(prepareMinecraftKnowledgeSource({ configFile: wrong.configFile, workspaceId: WORKSPACE }))
      .rejects.toBeInstanceOf(MinecraftKnowledgeUnavailable);
  });

  it('labels unverified sources unverified and never upgrades them to verified', async () => {
    const unverifiedForms = [
      { sourceId: 'example-source', verified: false, kind: 'examples' },
      { sourceId: 'example-source', kind: 'examples' },
      { sourceId: 'example-source', verified: false, kind: 'reference', evidence: 'none' },
      { sourceId: 'example-source', kind: 'reference' },
    ];
    for (const form of unverifiedForms) {
      const releaseValue = release();
      const manifest = releaseValue.manifest as { sources: unknown[] };
      manifest.sources = manifest.sources.map(item => (item as { sourceId: string }).sourceId === 'example-source'
        ? { ...(item as Record<string, unknown>), ...form, verified: 'verified' in form ? form.verified : (item as { verified: boolean }).verified }
        : item);
      (releaseValue.rules as unknown[]).push({
        id: 'mc:example:torch', namespace: 'example', predicate: 'recipe', subject: 'minecraft:torch',
        value: { n: 1 }, sourceId: 'example-source', sourceVersion: '26.3', scopeKind: 'global',
      });
      const custom = fixture({ namespace: 'example' }, releaseValue);
      const prepared = await prepareMinecraftKnowledgeSource({ configFile: custom.configFile, workspaceId: WORKSPACE });
      const search = prepared.knowledge.source.search({ query: 'torch' });
      const hit = search.items.find(item => item.id === 'mc:example:torch');
      const expectedClass = form.kind === 'reference' ? 'reference' : 'example';
      expect(hit, JSON.stringify(form)).toMatchObject({ knowledgeClass: expectedClass, evidence: 'unverified' });
      const read = prepared.knowledge.source.read({ id: 'mc:example:torch' });
      expect(read, JSON.stringify(form)).toMatchObject({ status: 'ok', knowledgeClass: expectedClass, evidence: 'unverified' });
      expect(JSON.stringify(read)).not.toContain('"evidence":"verified"');
      expect(prepared.provenance.unverifiedSourceCount).toBe(1);
      if (form.sourceId === 'example-source' && form.verified === false) expect(prepared.provenance.sourceCount).toBe(1);
    }
  });

  it('treats reference content as unverified unless the source itself supplies verified proof', async () => {
    const forms = [
      { label: 'missing evidence', evidence: undefined, expected: 'unverified' },
      { label: 'explicit none', evidence: 'none', expected: 'unverified' },
      { label: 'file-verified', evidence: 'file-verified', expected: 'verified' },
    ] as const;
    for (const form of forms) {
      const releaseValue = release();
      const manifest = releaseValue.manifest as { sources: unknown[] };
      const referenceSource: Record<string, unknown> = {
        sourceId: 'reference-source', version: '26.3', kind: 'reference', origin: 'fixture://reference',
        verified: true, covers: ['guide'], registeredAt: '2026-12-08T00:00:00.000Z',
      };
      if (form.evidence !== undefined) referenceSource.evidence = form.evidence;
      manifest.sources.push(referenceSource);
      (releaseValue.rules as unknown[]).push({
        id: 'mc:reference:guide', namespace: 'rule', predicate: 'guide', subject: 'reference',
        value: { n: 3 }, sourceId: 'reference-source', sourceVersion: '26.3', scopeKind: 'global',
      });
      const custom = fixture({}, releaseValue);
      const prepared = await prepareMinecraftKnowledgeSource({ configFile: custom.configFile, workspaceId: WORKSPACE });
      const hit = prepared.knowledge.source.search({ query: 'guide' }).items.find(item => item.id === 'mc:reference:guide');
      expect(hit, form.label).toMatchObject({ knowledgeClass: 'reference', evidence: form.expected });
      const read = prepared.knowledge.source.read({ id: 'mc:reference:guide' });
      expect(read, form.label).toMatchObject({ status: 'ok', knowledgeClass: 'reference', evidence: form.expected });
      if (form.expected === 'unverified') {
        expect(JSON.stringify(read), form.label).not.toContain('"evidence":"verified"');
      } else {
        expect(JSON.stringify(read), form.label).toContain('"evidence":"verified"');
      }
      // Visible sources: verified rule, candidate rule, this reference source. The example source
      // has no visible rule-namespace entry and must not count.
      expect(prepared.provenance.sourceCount, form.label).toBe(3);
      expect(prepared.provenance.unverifiedSourceCount, form.label).toBe(form.expected === 'verified' ? 1 : 2);
    }
  });

  it('keeps a verified rule source verified with class rule', async () => {
    const { configFile } = fixture();
    const prepared = await prepareMinecraftKnowledgeSource({ configFile, workspaceId: WORKSPACE });
    const hit = prepared.knowledge.source.search({ query: 'stone' }).items.find(item => item.id === 'mc:recipe:stone');
    expect(hit).toMatchObject({ evidence: 'verified', knowledgeClass: 'rule' });
    const candidate = prepared.knowledge.source.search({ query: 'plank' }).items.find(item => item.id === 'mc:candidate:plank');
    expect(candidate).toMatchObject({ evidence: 'candidate-inherited-unverified', knowledgeClass: 'rule' });
  });

  it('has no static MC/autonomous import edge; MC modules are loaded only for explicit preparation', () => {
    const sourceText = readFileSync(join(process.cwd(), 'src', 'adapters', 'minecraft', 'knowledge-adapter.ts'), 'utf8');
    expect(sourceText).not.toMatch(/from\s+['"][^'"]*bridge\//);
    expect(sourceText).not.toMatch(/from\s+['"][^'"]*autonomous\//);
    expect(sourceText).not.toMatch(/import\s*\(\s*['"]/);
  });
});
