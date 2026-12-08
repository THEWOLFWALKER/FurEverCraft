import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { importMcmetaDirectory, knowledgeReleaseFromImport, type McmetaImportResult } from '../../../autonomous/mcmeta-import.js';
import { KnowledgeService, type KnowledgeRelease } from '../../../autonomous/knowledge.js';
import {
  MC_KNOWLEDGE_CAPABILITIES,
  createBoundSessionAuthorizer,
  createMcKnowledgeSource,
  witnessForScope,
  type McKnowledgeAuthorizer,
  type McKnowledgeCorpus,
  type McKnowledgeSource,
} from './knowledge-source.js';
import { corpusFromKnowledgeService } from './knowledge-service-corpus.js';
import { stageIdentityPartition } from './scoped-index.js';
import { resolveKnowledgeScope } from '../../../autonomous/knowledge.js';

/**
 * Runnable consumer example for a real consumer (CLI, future harness, bridge, test).
 *
 * It reads the already-vendored, SHA-256-verified research subset of `misode/mcmeta` through the
 * existing importer and knowledge core, then exercises the read-only adapter through a **bound
 * session authorizer**. Nothing is fetched, published to a runtime database, or sent to a model.
 * All returned content is declared knowledge, not a live world observation; lexical search only.
 *
 * Run after build:
 *   node dist/bridge/minecraft/knowledge/example.js [rootDir] [manifestPath]
 */

const installRoot = fileURLToPath(new URL('../../../../', import.meta.url));

/** Synthetic identity used only to resolve global MC facts; it is not a live session or account. */
const EXAMPLE_TRUSTED_SCOPE = Object.freeze({
  serverProfileId: 'offline-example',
  accountId: 'offline-example',
  worldGenerationId: 'offline-example',
  dimensionId: 'minecraft:overworld',
});
const EXAMPLE_WITNESS_SECRET = 'offline-example-witness-secret-0123456789';

export type ImportedKnowledgeInput = {
  rootDir?: string;
  manifestPath?: string;
};

export type ImportedKnowledgeSource = {
  importResult: McmetaImportResult;
  release: KnowledgeRelease;
  service: KnowledgeService;
  corpus: McKnowledgeCorpus;
  source: McKnowledgeSource;
  authorizer: McKnowledgeAuthorizer;
};

export function openImportedKnowledgeSource(input: ImportedKnowledgeInput = {}): ImportedKnowledgeSource {
  const rootDir = input.rootDir ?? join(installRoot, 'docs/knowledge/mcmeta-26.3-subset');
  const manifestPath = input.manifestPath ?? join(installRoot, 'docs/research/26.3-evidence-manifest.json');
  const importResult = importMcmetaDirectory({ rootDir, manifestPath });
  if (importResult.status !== 'imported') {
    throw new Error(`example-import-failed:${importResult.error ?? importResult.diagnostics[0]?.code ?? 'unknown'}`);
  }
  const release = knowledgeReleaseFromImport(importResult);
  const service = new KnowledgeService();
  const host = corpusFromKnowledgeService(service);
  host.prepareIndex({ release, scope: EXAMPLE_TRUSTED_SCOPE, namespaces: ['rule', 'example'] });
  service.activate(release.releaseId);
  const authorizer = createBoundSessionAuthorizer({
    bind: () => ({ state: 'bound', scope: EXAMPLE_TRUSTED_SCOPE }),
    witnessSecret: EXAMPLE_WITNESS_SECRET,
  });
  const source = createMcKnowledgeSource({
    corpus: host.corpus,
    authorizer,
    witnessSecret: EXAMPLE_WITNESS_SECRET,
    maxHits: 5,
    maxResponseBytes: 4096,
    maxReadBytes: 64,
  });
  return { importResult, release, service, source, authorizer, corpus: host.corpus };
}

export type ExampleEvidence = {
  example: 'mc-knowledge-source';
  provenance: {
    source: string;
    version: string;
    commit: string | undefined;
    declaredManifestEntries: number;
    applicableFiles: number;
    note: string;
  };
  release: { releaseId: string; version: string; facts: number; integrity: string };
  search: {
    status: string;
    query: string;
    namespace: string;
    truncated: boolean;
    responseBytes: number;
    responseLimit: number;
    hit: {
      id: string;
      title: string;
      snippet: string;
      version: string;
      source: string;
      namespace: string;
      knowledgeClass: string;
      evidence: string;
    } | undefined;
  };
  read: {
    id: string;
    chunks: number;
    totalBytes: number;
    digest: string;
    done: boolean;
    contentType: string;
    textStartsWith: string;
    cursorContinuation: boolean;
  };
  guards: {
    unboundSessionRejected: boolean;
    scopeUntrustedRejected: boolean;
    forgedWitnessRejected: boolean;
    wrongVersionRejected: boolean;
    forgedNamespaceReturnsNotFound: boolean;
    privateScopeCollisionIgnored: boolean;
  };
  capabilities: typeof MC_KNOWLEDGE_CAPABILITIES;
  authority: 'declared-knowledge';
  note: string;
};

export function runExample(input: ImportedKnowledgeInput = {}): ExampleEvidence {
  const { importResult, release, corpus, source, authorizer } = openImportedKnowledgeSource(input);
  const search = source.search({ releaseId: release.releaseId, query: 'minecraft:chest' });
  const hit = search.items[0];
  if (!hit) throw new Error('example-search-produced-no-hit');
  const description = source.read({ releaseId: release.releaseId, id: hit.id, namespace: hit.namespace, version: hit.version, maxBytes: 64 });
  if (description.status !== 'entry') throw new Error('example-read-not-found');
  let chunk = description;
  let chunks = 0;
  let cursorContinuation = false;
  for (;;) {
    if (chunk.digest !== description.digest) throw new Error('example-digest-drift');
    if (chunk.text.includes('\uFFFD')) throw new Error('example-invalid-utf8');
    if (Buffer.byteLength(chunk.text, 'utf8') > chunk.limits.maxChunkBytes) throw new Error('example-chunk-overflow');
    chunks++;
    if (chunk.nextCursor === undefined) break;
    const next = source.read({ releaseId: release.releaseId, id: hit.id, namespace: hit.namespace, cursor: chunk.nextCursor });
    if (next.status !== 'entry') throw new Error('example-chunk-not-found');
    cursorContinuation = true;
    chunk = next;
    if (chunks > 10_000) throw new Error('example-chunk-loop');
  }
  if (chunk.offset + chunk.byteLength !== description.totalBytes) throw new Error('example-chunk-total');

  const guard = (authorizer: McKnowledgeAuthorizer): boolean => {
    try {
      createMcKnowledgeSource({ corpus, authorizer, witnessSecret: EXAMPLE_WITNESS_SECRET })
        .search({ releaseId: release.releaseId, query: 'chest' });
      return false;
    } catch { return true; }
  };
  const unboundSessionRejected = guard(createBoundSessionAuthorizer({ bind: () => ({ state: 'unbound' }), witnessSecret: EXAMPLE_WITNESS_SECRET }));
  const scopeUntrustedRejected = guard({ authorize: () => ({ status: 'unresolved', missing: ['worldGenerationId'] }) });
  const forgedWitnessRejected = guard({ authorize: () => ({ status: 'authorized', scope: EXAMPLE_TRUSTED_SCOPE, witness: 'forged' }) });
  let wrongVersionRejected = false;
  try {
    source.read({ releaseId: release.releaseId, id: hit.id, namespace: hit.namespace, version: '0.0-wrong' });
  } catch (error) {
    wrongVersionRejected = error instanceof Error && error.message.startsWith('mc-knowledge-version-mismatch');
  }
  const forged = source.read({ releaseId: release.releaseId, id: hit.id, namespace: hit.namespace === 'rule' ? 'example' : 'rule' });

  // Neutral port exercise: the core correctly refuses raw duplicate IDs. Build a bounded
  // synthetic decoy alongside an actual prepared slot, before exposing the read-only port.
  const resolved = resolveKnowledgeScope(EXAMPLE_TRUSTED_SCOPE);
  if (resolved.status !== 'resolved') throw new Error('example-invalid-scope');
  const partition = corpus.openIndex({ releaseId: release.releaseId, namespace: hit.namespace,
    scope: EXAMPLE_TRUSTED_SCOPE, scopeKey: resolved.scopeKey })!;
  const slot = partition.lookup(hit.id);
  if (slot?.state !== 'entry') throw new Error('example-missing-slot');
  const neutral = stageIdentityPartition({ release: corpus.inspectRelease(release.releaseId)!,
    namespace: hit.namespace, scope: resolved.scope, maxEntries: 1, charge: () => {} });
  neutral.add(slot.row);
  neutral.add({ ...slot.row, entry: { ...slot.row.entry, value: 'synthetic private collision',
    scopeKind: 'server', scope: { ...EXAMPLE_TRUSTED_SCOPE, worldGenerationId: 'other-world' } } });
  const collision = neutral.seal();
  const neutralSource = createMcKnowledgeSource({
    corpus: { ...corpus, openIndex: request => request.namespace === hit.namespace ? collision : undefined },
    authorizer, witnessSecret: EXAMPLE_WITNESS_SECRET, maxReadBytes: 64,
  });
  const neutralRead = neutralSource.read({ releaseId: release.releaseId, id: hit.id, namespace: hit.namespace, maxBytes: 64 });

  return {
    example: 'mc-knowledge-source',
    provenance: {
      source: 'misode/mcmeta',
      version: importResult.target.version,
      commit: importResult.sourceCommit,
      declaredManifestEntries: 30,
      applicableFiles: importResult.sources.length,
      note: 'Only the locally present, SHA-256 verified files are imported; the declared 30-file manifest is not claimed as fully imported. Repository/source redistribution rights remain unreviewed.',
    },
    release: { releaseId: release.releaseId, version: release.version, facts: release.rules.length, integrity: release.integrity ?? 'unknown' },
    search: {
      status: search.status,
      query: search.query,
      namespace: hit.namespace,
      truncated: search.truncated,
      responseBytes: Buffer.byteLength(JSON.stringify(search), 'utf8'),
      responseLimit: search.limits.maxBytes,
      hit: {
        id: hit.id, title: hit.title, snippet: hit.snippet, version: hit.version,
        source: hit.source, namespace: hit.namespace, knowledgeClass: hit.knowledgeClass, evidence: hit.evidence,
      },
    },
    read: {
      id: hit.id, chunks, totalBytes: description.totalBytes, digest: description.digest,
      done: chunk.done, contentType: description.contentType, textStartsWith: description.text.slice(0, 48), cursorContinuation,
    },
    guards: {
      unboundSessionRejected,
      scopeUntrustedRejected,
      forgedWitnessRejected,
      wrongVersionRejected,
      forgedNamespaceReturnsNotFound: forged.status === 'not_found',
      privateScopeCollisionIgnored: neutralRead.status === 'entry' && neutralRead.digest === description.digest && neutralRead.text === description.text,
    },
    capabilities: MC_KNOWLEDGE_CAPABILITIES,
    authority: MC_KNOWLEDGE_CAPABILITIES.authority,
    note: 'Declared knowledge only; not a live world observation. Lexical search only; no vector/semantic/harness capability is implemented or claimed.',
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const evidence = runExample({ rootDir: process.argv[2], manifestPath: process.argv[3] });
    process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

// `witnessForScope` is re-exported through the example module so consumers can see how a real
// authorizer mints the witness; the adapter itself never trusts an unwitnessed scope.
export { witnessForScope };
