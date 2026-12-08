import { randomBytes } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { HarnessStore } from './storage/operations.js';
import { CompatibleProvider, loadProviderConfig } from './providers/compatible.js';
import { HarnessRuntime } from './core/runtime.js';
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
    }
  } catch (error) {
    try { store.releaseOwner(options.workspaceId, bootId); } finally { store.close(); }
    throw error;
  }
  const runtime = new HarnessRuntime({
    store, workspaceId: options.workspaceId, operatorId: options.operatorId, bootId,
    ...(provider ? { provider } : {}),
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
