import { randomBytes } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { HarnessStore } from './storage/operations.js';
import { CompatibleProvider, loadProviderConfig } from './providers/compatible.js';
import { HarnessRuntime, type RuntimeKnowledgeOptions } from './core/runtime.js';
import { KnowledgeSource, KnowledgeSourceError, type KnowledgeVectorIndexResult } from './core/knowledge-source.js';
import { loadLocalKnowledgeIndex } from './knowledge/local-corpus.js';
import { LocalLoopbackEmbeddingProvider } from './knowledge/local-embedding-provider.js';
import { buildVectorIndex, loadVectorIndex, type KnowledgeVectorIndexResult as LoadedVectorIndexResult } from './knowledge/vector-index.js';
import { HarnessError } from './ports.js';

export const WORKSPACE_ID_PATTERN = /^ws_[a-f0-9]{24}$/;

export function defaultStatePaths(stateDir: string) {
  const root = resolve(stateDir);
  return {
    root,
    database: join(root, 'harness.sqlite'),
    volumes: join(root, 'volumes'),
  };
}

export function workspaceVolume(stateDir: string, workspaceId: string): string {
  if (!WORKSPACE_ID_PATTERN.test(workspaceId)) throw new Error('invalid-workspace-id');
  return join(defaultStatePaths(stateDir).volumes, workspaceId);
}

export function createWorkspace(stateDir: string): { workspaceId: string; stateDir: string } {
  const paths = defaultStatePaths(stateDir);
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  try { chmodSync(paths.root, 0o700); } catch { /* best effort on non-POSIX */ }
  mkdirSync(paths.volumes, { recursive: true, mode: 0o700 });
  const workspaceId = `ws_${randomBytes(12).toString('hex')}`;
  mkdirSync(workspaceVolume(stateDir, workspaceId), { recursive: true, mode: 0o700 });
  const store = new HarnessStore(paths.database);
  try { store.createWorkspace(workspaceId, workspaceVolume(stateDir, workspaceId)); }
  finally { store.close(); }
  return { workspaceId, stateDir: paths.root };
}

export type OpenHarnessOptions = {
  stateDir: string;
  workspaceId: string;
  operatorId: string;
  providerConfigPath?: string;
  ownerStaleMs?: number;
  /** Optional prepared knowledge source (for example the explicit Minecraft adapter). */
  knowledge?: import('./core/runtime.js').RuntimeKnowledgeOptions;
};

/** Composition is the only place allowed to choose concrete provider/storage. */
export function openHarness(options: OpenHarnessOptions): {
  runtime: HarnessRuntime;
  store: HarnessStore;
  bootId: string;
  close: () => Promise<void>;
} {
  const paths = defaultStatePaths(options.stateDir);
  const store = new HarnessStore(paths.database);
  const workspace = store.getWorkspace(options.workspaceId);
  if (!workspace) {
    store.close();
    throw new Error('workspace-not-found');
  }
  const bootId = `boot_${randomBytes(12).toString('hex')}`;
  try {
    store.acquireOwner(options.workspaceId, options.operatorId, bootId, options.ownerStaleMs);
  } catch (error) {
    store.close();
    throw error;
  }
  let provider: CompatibleProvider | undefined;
  let knowledge: RuntimeKnowledgeOptions | undefined = options.knowledge;
  try {
    if (options.providerConfigPath) {
      const loaded = loadProviderConfig(options.providerConfigPath);
      try {
        store.ensureGrant({
          grantId: loaded.disclosureGrant.grantId,
          workspaceId: loaded.disclosureGrant.workspaceId,
          sessionId: loaded.disclosureGrant.sessionId,
          endpoint: loaded.disclosureGrant.endpoint,
          model: loaded.disclosureGrant.model,
          categories: [...loaded.disclosureGrant.dataCategories].sort(),
          maxRequests: loaded.disclosureGrant.maxRequests,
          expiresAt: loaded.disclosureGrant.expiresAt,
          semanticHash: loaded.grantSemanticHash,
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'model-grant-identity-mismatch') {
          throw new HarnessError('model-grant-identity-mismatch', 403);
        }
        throw error;
      }
      provider = new CompatibleProvider(loaded, { budget: store, bootId });
      if (options.knowledge && loaded.knowledge?.enabled) {
        throw new HarnessError('invalid-request');
      }
      if (!options.knowledge && loaded.knowledge?.enabled) {
        try {
          const partition = loadLocalKnowledgeIndex({
            file: loaded.knowledge.indexPath,
            workspaceId: options.workspaceId,
            expectedVersion: loaded.knowledge.version,
            expectedNamespace: loaded.knowledge.namespace,
          });
          const semantic = loaded.knowledge.retrieval === 'lexical' || !loaded.knowledge.embedding
            ? undefined
            : (() => {
              const embedder = new LocalLoopbackEmbeddingProvider(loaded.knowledge.embedding);
              const adapt = (result: LoadedVectorIndexResult): KnowledgeVectorIndexResult => result.ok
                ? { ok: true, fingerprint: result.index.fingerprint, vectors: result.index.vectors, generation: result.index.generation }
                : { ok: false, reason: result.reason };
              const index = loaded.knowledge.vectorIndexPath
                ? (dispatch: { authorize?: () => boolean; signal?: AbortSignal }) => {
                  if (dispatch.signal?.aborted || (dispatch.authorize && !dispatch.authorize())) {
                    return Promise.resolve({ ok: false as const, reason: 'vector-index-unavailable' as const });
                  }
                  const result = adapt(loadVectorIndex({
                    file: loaded.knowledge!.vectorIndexPath!,
                    binding: partition.binding(),
                    entries: partition.entries(),
                    expectedFingerprint: embedder.fingerprint(),
                  }));
                  if (dispatch.signal?.aborted || (dispatch.authorize && !dispatch.authorize())) {
                    return Promise.resolve({ ok: false as const, reason: 'vector-index-unavailable' as const });
                  }
                  return Promise.resolve(result);
                }
                : loaded.knowledge.buildVectorIndex
                  ? (dispatch: { authorize?: () => boolean; signal?: AbortSignal }) => buildVectorIndex({
                    entries: partition.entries(), binding: partition.binding(), provider: embedder,
                    ...(dispatch.signal ? { signal: dispatch.signal } : {}),
                    ...(dispatch.authorize ? { checkAuthorized: dispatch.authorize } : {}),
                  }).then(adapt)
                  : () => Promise.resolve({ ok: false as const, reason: 'vector-index-unavailable' as const });
              return {
                mode: loaded.knowledge.retrieval as 'hybrid' | 'vector',
                fallback: loaded.knowledge.fallback,
                embedder,
                index,
                ...(loaded.knowledge.minSemanticScore !== undefined ? { minSemanticScore: loaded.knowledge.minSemanticScore } : {}),
              };
            })();
          const source = new KnowledgeSource({
            partition,
            maxResults: loaded.knowledge.maxResults ?? 5,
            maxReadBytes: loaded.knowledge.maxReadBytes ?? 2048,
            ...(semantic ? { semantic } : {}),
          });
          knowledge = {
            source,
            autoInject: loaded.knowledge.autoInject,
            maxResults: loaded.knowledge.maxResults ?? 5,
            injectMaxBytes: loaded.knowledge.maxInjectBytes ?? 2048,
            injectMaxTokens: loaded.knowledge.maxInjectTokens ?? 512,
            minScore: loaded.knowledge.minScore ?? 1,
            maxReadBytes: loaded.knowledge.maxReadBytes ?? 2048,
          };
        } catch (error) {
          if (error instanceof KnowledgeSourceError) throw new HarnessError('provider-config-invalid');
          throw error;
        }
      }
    }
  } catch (error) {
    try { store.releaseOwner(options.workspaceId, bootId); } finally { store.close(); }
    throw error;
  }
  const runtime = new HarnessRuntime({
    store, workspaceId: options.workspaceId, operatorId: options.operatorId, bootId,
    ...(provider ? { provider } : {}),
    ...(knowledge ? { knowledge } : {}),
  });
  runtime.start();
  let closing: Promise<void> | undefined;
  return {
    runtime, store, bootId,
    close: () => closing ??= (async () => {
      let failure: unknown;
      try { await runtime.close(); } catch (error) { failure = error; }
      try { store.close(); } catch (error) { failure ??= error; }
      if (failure !== undefined) throw failure;
    })(),
  };
}
