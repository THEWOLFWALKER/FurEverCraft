import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { client, createWorkspace, pair, serve, tempDir, trustedTempDir } from '../harness/helpers.js';
import { knowledgePartitionDigest, KnowledgeSource, type KnowledgeBinding, type KnowledgeEntry } from '../../src/harness/core/knowledge-source.js';
import { loadLocalKnowledgeIndex } from '../../src/harness/knowledge/local-corpus.js';
import { buildVectorIndex } from '../../src/harness/knowledge/vector-index.js';
import { HarnessRuntime, type HarnessProviderPort } from '../../src/harness/core/runtime.js';
import { HarnessStore } from '../../src/harness/storage/operations.js';

// Fixed, reproducible corpus and a deterministic loopback embedding server. This proves the
// optional local-backend contract, ranking fusion, scope filtering and fallbacks. It does NOT
// claim semantic quality for any real model.
const WORKSPACE_INDEX_VERSION = '2026.12';
const PARAPHRASE_ID = 'note-paraphrase';
const PRIVATE_SECRET = 'PRIVATE_SCOPE_SENTINEL_88f2';

type ChatRecorded = { body: Record<string, unknown> };
type ChatFixture = { url: string; requests: ChatRecorded[]; close: () => Promise<void>; server: Server };

function startChat(behaviour: (index: number, respond: (body: unknown) => void) => void): Promise<ChatFixture> {
  const requests: ChatRecorded[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let raw = '';
    request.on('data', chunk => { raw += String(chunk); });
    request.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>;
      requests.push({ body });
      behaviour(requests.length - 1, payload => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
      });
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ url: `http://127.0.0.1:${port}/v1`, requests, server, close: () => new Promise<void>(done => server.close(() => done())) });
    });
  });
}

type EmbeddingRecorded = { raw: string; input: string[] };
type EmbeddingFixture = {
  url: string;
  requests: EmbeddingRecorded[];
  failing: boolean;
  close: () => Promise<void>;
};

function embeddingVector(text: string): number[] {
  if (text === 'quota allowance') return [1, 0, 0, 0];
  if (text.includes('Compensation')) return [1, 0, 0, 0];
  if (text.includes('quota')) return [0.3, 0.9, 0, 0];
  return [0, 0, 1, 0];
}

function startEmbedding(): Promise<EmbeddingFixture> {
  const fixture: Partial<EmbeddingFixture> & { requests: EmbeddingRecorded[]; failing: boolean } = { requests: [], failing: false };
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let raw = '';
    request.on('data', chunk => { raw += String(chunk); });
    request.on('end', () => {
      const body = JSON.parse(raw || '{}') as { input?: unknown };
      const input = Array.isArray(body.input) ? body.input.map(String) : [];
      fixture.requests.push({ raw, input });
      if (fixture.failing) {
        response.writeHead(503, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'fixture embedding backend unavailable' }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: input.map(text => ({ embedding: embeddingVector(text) })) }));
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests: fixture.requests,
        get failing() { return fixture.failing; },
        set failing(value: boolean) { fixture.failing = value; },
        close: () => new Promise<void>(done => server.close(() => done())),
      } as EmbeddingFixture & { set failing(value: boolean) });
    });
  });
}

const completion = (message: Record<string, unknown>) => ({
  id: 'cmpl-semantic', choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
});
const searchCall = (query: string) => ({
  role: 'assistant', content: null,
  tool_calls: [{ id: 'c1', type: 'function', function: { name: 'knowledge_search', arguments: JSON.stringify({ query }) } }],
});
const finalAnswer = (text: string) => ({ role: 'assistant', content: text });
function toolResult(request: ChatRecorded): Record<string, unknown> {
  const messages = request.body.messages as Array<Record<string, unknown>>;
  const tool = [...messages].reverse().find(message => message.role === 'tool');
  return JSON.parse(String(tool?.content ?? '{}')) as Record<string, unknown>;
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function writeCorpus(workspaceId: string, expiresAt = '2099-01-01T00:00:00.000Z'): string {
  const dir = trustedTempDir('semantic-corpus-');
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'knowledge.json');
  writeFileSync(file, JSON.stringify({
    indexVersion: 1,
    corpusId: 'semantic-fixture-corpus',
    workspaceId,
    version: WORKSPACE_INDEX_VERSION,
    namespace: 'notes',
    expiresAt,
    permission: { basis: 'operator-provided synthetic fixture; not third-party content', redistribution: 'local-only' },
    entries: [
      { id: 'note-exact', title: 'Quota policy', text: 'The quota is capped.', source: 'fixture://exact' },
      { id: PARAPHRASE_ID, title: 'Reimbursement note', text: 'Compensation for leftover balance is prorated.', source: 'fixture://paraphrase' },
      { id: 'note-unrelated', title: 'Foliage', text: 'Leaves are green.', source: 'fixture://unrelated' },
      { id: 'note-private', title: 'Private quota', text: `Other workspace ${PRIVATE_SECRET}`, source: 'fixture://private', workspaceId: 'ws_fedcba9876543210fedcba98' },
    ],
  }));
  return file;
}

function corpusEntries(workspaceId: string): KnowledgeEntry[] {
  return [
    { id: 'note-exact', title: 'Quota policy', text: 'The quota is capped.', source: 'fixture://exact', version: WORKSPACE_INDEX_VERSION, namespace: 'notes', workspaceId },
    { id: PARAPHRASE_ID, title: 'Reimbursement note', text: 'Compensation for leftover balance is prorated.', source: 'fixture://paraphrase', version: WORKSPACE_INDEX_VERSION, namespace: 'notes', workspaceId },
    { id: 'note-unrelated', title: 'Foliage', text: 'Leaves are green.', source: 'fixture://unrelated', version: WORKSPACE_INDEX_VERSION, namespace: 'notes', workspaceId },
  ];
}

function writeVectors(dirName: string, overrides: Record<string, unknown> = {}): string {
  const dir = trustedTempDir('semantic-vectors-');
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'vectors.json');
  const workspaceId = String(overrides.workspaceId);
  const binding: KnowledgeBinding = {
    corpusId: 'semantic-fixture-corpus', workspaceId, version: WORKSPACE_INDEX_VERSION, namespace: 'notes',
    expiresAt: '2099-01-01T00:00:00.000Z', maxEntries: 5000,
  };
  writeFileSync(file, JSON.stringify({
    indexVersion: 1,
    corpusId: 'semantic-fixture-corpus',
    workspaceId,
    version: WORKSPACE_INDEX_VERSION,
    namespace: 'notes',
    permission: { basis: 'operator synthetic fixture', redistribution: 'local-only' },
    partitionDigest: knowledgePartitionDigest(binding, corpusEntries(workspaceId)),
    fingerprint: { providerId: 'loopback-fixture', modelId: 'fixture-embed', modelVersion: '1.0.0', dimension: 4, normalizerVersion: 'v1' },
    entries: [
      { id: 'note-exact', vector: [0.3, 0.9, 0, 0] },
      { id: PARAPHRASE_ID, vector: [1, 0, 0, 0] },
      { id: 'note-unrelated', vector: [0, 0, 1, 0] },
    ],
    ...overrides,
  }));
  return file;
}

function writeConfig(input: {
  dir: string;
  endpoint: string;
  workspaceId: string;
  corpusPath: string;
  embeddingURL?: string;
  vectorsPath?: string;
  retrieval?: 'lexical' | 'hybrid' | 'vector';
  fallback?: 'none' | 'lexical';
  modelVersion?: string;
  autoInject?: boolean;
  minScore?: number;
}): string {
  const keyFile = join(input.dir, 'key.txt');
  writeFileSync(keyFile, 'sk-semantic-test-0123456789\n', { mode: 0o600 });
  const configFile = join(input.dir, 'provider.json');
  const retention = input.retrieval ?? 'lexical';
  writeFileSync(configFile, JSON.stringify({
    baseURL: input.endpoint,
    model: 'fixture-model-1',
    keyRef: 'key.txt',
    allowModelNetwork: true,
    disclosureGrant: {
      grantId: `grant_semantic_${retention}_${input.fallback ?? 'none'}`,
      workspaceId: input.workspaceId, sessionId: 'sess_semantic', endpoint: input.endpoint, model: 'fixture-model-1',
      dataCategories: ['goal', 'message', 'history', 'status', 'knowledge'],
      maxRequests: 16, expiresAt: '2099-01-01T00:00:00.000Z',
    },
    knowledge: {
      enabled: true,
      autoInject: input.autoInject ?? false,
      indexRef: input.corpusPath,
      version: WORKSPACE_INDEX_VERSION,
      namespace: 'notes',
      maxResults: 5,
      ...(input.minScore !== undefined ? { minScore: input.minScore } : {}),
      retrieval: retention,
      fallback: input.fallback ?? 'none',
      ...(retention !== 'lexical' ? {
        embedding: {
          kind: 'loopback-http',
          baseURL: input.embeddingURL,
          providerId: 'loopback-fixture',
          modelId: 'fixture-embed',
          modelVersion: input.modelVersion ?? '1.0.0',
          dimension: 4,
          normalizerVersion: 'v1',
          timeoutMs: 5000,
          license: { basis: 'operator local fixture backend', redistribution: 'local-only' },
        },
        vectorIndexRef: input.vectorsPath,
      } : {}),
    },
  }), { mode: 0o600 });
  return configFile;
}

async function runSearchFlow(input: {
  stateDir: string; workspaceId: string; configFile: string; chat: ChatFixture; query: string;
}): Promise<{ toolResult: Record<string, unknown>; requests: ChatRecorded[]; capabilities: Record<string, unknown> }> {
  const server = await serve(input.stateDir, input.workspaceId, 'pair-code-semantic', ['--provider-config', input.configFile]);
  cleanup.push(server.stop);
  const api = client(server.url, await pair(server.url, 'pair-code-semantic'));
  const capabilities = (await api.get('/api/agent/v1/capabilities')).body.capabilities as Record<string, unknown>;
  await api.command({ requestId: 's0', command: 'session.open', payload: { sessionId: 'sess_semantic' } });
  await api.command({ requestId: 'g0', command: 'goal.set', payload: { sessionId: 'sess_semantic', goalId: 'goal_semantic', text: 'Explain the quota allowance' } });
  const message = await api.command({ requestId: 'm0', command: 'message', payload: { sessionId: 'sess_semantic', goalId: 'goal_semantic', text: input.query } });
  expect(message.body.receipt).toMatchObject({ status: 'completed' });
  expect(input.chat.requests).toHaveLength(2);
  return { toolResult: toolResult(input.chat.requests[1]!), requests: input.chat.requests, capabilities };
}

function injectionEntries(workspaceId: string): KnowledgeEntry[] {
  return [
    { id: 'note-high', title: 'Quota policy', text: 'Quota policy applies to every request.', source: 'fixture://high', version: WORKSPACE_INDEX_VERSION, namespace: 'notes', workspaceId },
    { id: 'note-low', title: 'Logging note', text: 'A single quota mention in the logs.', source: 'fixture://low', version: WORKSPACE_INDEX_VERSION, namespace: 'notes', workspaceId },
    { id: 'note-unrelated', title: 'Weather', text: 'The forecast is unrelated.', source: 'fixture://weather', version: WORKSPACE_INDEX_VERSION, namespace: 'notes', workspaceId },
  ];
}

function writeInjectionVectors(workspaceId: string): string {
  const dir = trustedTempDir('semantic-injection-vectors-');
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'vectors.json');
  const binding: KnowledgeBinding = {
    corpusId: 'semantic-injection-corpus', workspaceId, version: WORKSPACE_INDEX_VERSION, namespace: 'notes',
    expiresAt: '2099-01-01T00:00:00.000Z', maxEntries: 5000,
  };
  writeFileSync(file, JSON.stringify({
    indexVersion: 1,
    corpusId: 'semantic-injection-corpus',
    workspaceId,
    version: WORKSPACE_INDEX_VERSION,
    namespace: 'notes',
    permission: { basis: 'operator synthetic fixture', redistribution: 'local-only' },
    partitionDigest: knowledgePartitionDigest(binding, injectionEntries(workspaceId)),
    fingerprint: { providerId: 'loopback-fixture', modelId: 'fixture-embed', modelVersion: '1.0.0', dimension: 4, normalizerVersion: 'v1' },
    entries: [
      { id: 'note-high', vector: [1, 0, 0, 0] },
      { id: 'note-low', vector: [0, 1, 0, 0] },
      { id: 'note-unrelated', vector: [0, 0, 1, 0] },
    ],
  }));
  return file;
}

function writeInjectionCorpus(workspaceId: string): string {
  const dir = trustedTempDir('semantic-injection-');
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'knowledge.json');
  writeFileSync(file, JSON.stringify({
    indexVersion: 1,
    corpusId: 'semantic-injection-corpus',
    workspaceId,
    version: WORKSPACE_INDEX_VERSION,
    namespace: 'notes',
    expiresAt: '2099-01-01T00:00:00.000Z',
    permission: { basis: 'operator-provided synthetic fixture; not third-party content', redistribution: 'local-only' },
    entries: [
      { id: 'note-high', title: 'Quota policy', text: 'Quota policy applies to every request.', source: 'fixture://high' },
      { id: 'note-low', title: 'Logging note', text: 'A single quota mention in the logs.', source: 'fixture://low' },
      { id: 'note-unrelated', title: 'Weather', text: 'The forecast is unrelated.', source: 'fixture://weather' },
    ],
  }));
  return file;
}

describe('R3 optional local hybrid retrieval over the real CLI and loopback endpoints', () => {
  it('uses an explicitly configured local embedding backend for hybrid ranking, not lexical default', async () => {
    const chat = await startChat((index, respond) => {
      if (index === 0) respond(completion(searchCall('quota allowance')));
      else respond(completion(finalAnswer('Found the allowance note.')));
    });
    cleanup.push(chat.close);
    const embedding = await startEmbedding();
    cleanup.push(embedding.close);
    const stateDir = tempDir('semantic-state-');
    const workspaceId = await createWorkspace(stateDir);
    const dir = tempDir('semantic-config-');
    const corpusPath = writeCorpus(workspaceId);
    const vectorsPath = writeVectors('semantic-vectors-', { workspaceId });
    const configFile = writeConfig({
      dir, endpoint: chat.url, workspaceId, corpusPath, vectorsPath,
      embeddingURL: embedding.url, retrieval: 'hybrid', fallback: 'none',
    });
    const { toolResult: result, capabilities } = await runSearchFlow({ stateDir, workspaceId, configFile, chat, query: 'quota allowance' });
    expect(capabilities).toMatchObject({ knowledge: { retrieval: 'hybrid', semantic: { configured: true, mode: 'hybrid' } } });
    expect(result).toMatchObject({ status: 'ok', retrieval: 'hybrid' });
    const items = result.items as Array<{ id: string; citationId: string; score: number }>;
    expect(items.map(item => item.id)).toContain(PARAPHRASE_ID);
    expect(items.map(item => item.id)).toContain('note-exact');
    for (let index = 1; index < items.length; index++) expect(items[index - 1]!.score).toBeGreaterThanOrEqual(items[index]!.score);
    expect(items.map(item => item.id)).not.toContain('note-unrelated');
    expect(JSON.stringify(result)).not.toContain(PRIVATE_SECRET);
    expect(embedding.requests).toHaveLength(1);
    expect(embedding.requests[0]!.input).toEqual(['quota allowance']);
    expect(embedding.requests[0]!.raw).toContain('fixture-embed');
  }, 90_000);

  it('keeps lexical-only as the default and makes zero embedding requests', async () => {
    const chat = await startChat((index, respond) => {
      if (index === 0) respond(completion(searchCall('quota allowance')));
      else respond(completion(finalAnswer('Lexical answer.')));
    });
    cleanup.push(chat.close);
    const embedding = await startEmbedding();
    cleanup.push(embedding.close);
    const stateDir = tempDir('semantic-state-');
    const workspaceId = await createWorkspace(stateDir);
    const dir = tempDir('semantic-config-');
    const corpusPath = writeCorpus(workspaceId);
    const configFile = writeConfig({ dir, endpoint: chat.url, workspaceId, corpusPath, retrieval: 'lexical' });
    const { toolResult: result, capabilities } = await runSearchFlow({ stateDir, workspaceId, configFile, chat, query: 'quota allowance' });
    expect(capabilities).toMatchObject({ knowledge: { retrieval: 'lexical', semantic: { configured: false } } });
    expect(result).toMatchObject({ status: 'ok' });
    expect(result.retrieval).toBeUndefined();
    const items = result.items as Array<{ id: string }>;
    expect(items.map(item => item.id)).not.toContain(PARAPHRASE_ID);
    expect(items.map(item => item.id)).toContain('note-exact');
    expect(embedding.requests).toHaveLength(0);
  }, 90_000);

  it('reports explicit lexical fallback or unavailable when the local embedding backend fails', async () => {
    for (const [fallback, expected] of [['lexical', 'lexical-fallback'], ['none', 'unavailable']] as const) {
      const chat = await startChat((index, respond) => {
        if (index === 0) respond(completion(searchCall('quota allowance')));
        else respond(completion(finalAnswer(`Fallback ${fallback}.`)));
      });
      cleanup.push(chat.close);
      const embedding = await startEmbedding();
      cleanup.push(embedding.close);
      (embedding as unknown as { failing: boolean }).failing = true;
      const stateDir = tempDir('semantic-state-');
      const workspaceId = await createWorkspace(stateDir);
      const dir = tempDir('semantic-config-');
      const corpusPath = writeCorpus(workspaceId);
      const vectorsPath = writeVectors('semantic-vectors-', { workspaceId });
      const configFile = writeConfig({
        dir, endpoint: chat.url, workspaceId, corpusPath, vectorsPath,
        embeddingURL: embedding.url, retrieval: 'hybrid', fallback,
      });
      const { toolResult: result } = await runSearchFlow({ stateDir, workspaceId, configFile, chat, query: 'quota allowance' });
      if (fallback === 'lexical') {
        expect(result).toMatchObject({ status: 'ok', degraded: 'lexical-fallback', reason: 'embedding-unavailable' });
        expect((result.items as Array<{ id: string }>).map(item => item.id)).toContain('note-exact');
      } else {
        expect(result).toMatchObject({ status: 'unavailable', reason: 'embedding-unavailable', items: [] });
      }
      expect(embedding.requests.length).toBeGreaterThan(0);
    }
  }, 120_000);

  it('invalidates a vector index whose model version no longer matches the configured backend', async () => {
    const chat = await startChat((index, respond) => {
      if (index === 0) respond(completion(searchCall('quota allowance')));
      else respond(completion(finalAnswer('Stale index fallback.')));
    });
    cleanup.push(chat.close);
    const embedding = await startEmbedding();
    cleanup.push(embedding.close);
    const stateDir = tempDir('semantic-state-');
    const workspaceId = await createWorkspace(stateDir);
    const dir = tempDir('semantic-config-');
    const corpusPath = writeCorpus(workspaceId);
    const vectorsPath = writeVectors('semantic-vectors-', { workspaceId, fingerprint: { providerId: 'loopback-fixture', modelId: 'fixture-embed', modelVersion: '0.9.0', dimension: 4, normalizerVersion: 'v1' } });
    const configFile = writeConfig({
      dir, endpoint: chat.url, workspaceId, corpusPath, vectorsPath,
      embeddingURL: embedding.url, retrieval: 'hybrid', fallback: 'lexical', modelVersion: '1.0.0',
    });
    const { toolResult: result } = await runSearchFlow({ stateDir, workspaceId, configFile, chat, query: 'quota allowance' });
    expect(result).toMatchObject({ status: 'ok', degraded: 'lexical-fallback', reason: 'vector-index-invalidated' });
  }, 90_000);
  it('sends zero embedding requests and returns an explicit state for expired or wrong-session knowledge', async () => {
    // Expired corpus: search short-circuits before any embedding dispatch.
    const expiredChat = await startChat((index, respond) => {
      if (index === 0) respond(completion(searchCall('quota allowance')));
      else respond(completion(finalAnswer('Expired knowledge.')));
    });
    cleanup.push(expiredChat.close);
    const expiredEmbedding = await startEmbedding();
    cleanup.push(expiredEmbedding.close);
    const expiredState = tempDir('semantic-state-');
    const expiredWorkspace = await createWorkspace(expiredState);
    const expiredDir = tempDir('semantic-config-');
    const expiredCorpus = writeCorpus(expiredWorkspace, '2000-01-01T00:00:00.000Z');
    const expiredVectors = writeVectors('semantic-vectors-', { workspaceId: expiredWorkspace });
    const expiredConfig = writeConfig({
      dir: expiredDir, endpoint: expiredChat.url, workspaceId: expiredWorkspace, corpusPath: expiredCorpus,
      vectorsPath: expiredVectors, embeddingURL: expiredEmbedding.url, retrieval: 'hybrid', fallback: 'none',
    });
    const expiredResult = await runSearchFlow({ stateDir: expiredState, workspaceId: expiredWorkspace, configFile: expiredConfig, chat: expiredChat, query: 'quota allowance' });
    expect(expiredResult.toolResult).toMatchObject({ status: 'unavailable', reason: 'knowledge-expired' });
    expect(expiredEmbedding.requests).toHaveLength(0);

    // Wrong session grant: the provider refuses before transport, so neither chat nor embedding bytes move.
    const sessionChat = await startChat((_index, respond) => respond(completion(finalAnswer('unexpected'))));
    cleanup.push(sessionChat.close);
    const sessionEmbedding = await startEmbedding();
    cleanup.push(sessionEmbedding.close);
    const sessionState = tempDir('semantic-state-');
    const sessionWorkspace = await createWorkspace(sessionState);
    const sessionDir = tempDir('semantic-config-');
    const sessionCorpus = writeCorpus(sessionWorkspace);
    const sessionVectors = writeVectors('semantic-vectors-', { workspaceId: sessionWorkspace });
    const sessionConfig = writeConfig({
      dir: sessionDir, endpoint: sessionChat.url, workspaceId: sessionWorkspace, corpusPath: sessionCorpus,
      vectorsPath: sessionVectors, embeddingURL: sessionEmbedding.url, retrieval: 'hybrid', fallback: 'none',
    });
    const server = await serve(sessionState, sessionWorkspace, 'pair-code-semantic', ['--provider-config', sessionConfig]);
    cleanup.push(server.stop);
    const api = client(server.url, await pair(server.url, 'pair-code-semantic'));
    await api.command({ requestId: 'ws0', command: 'session.open', payload: { sessionId: 'sess_wrong' } });
    await api.command({ requestId: 'wg0', command: 'goal.set', payload: { sessionId: 'sess_wrong', goalId: 'goal_wrong', text: 'Explain' } });
    const rejected = await api.command({ requestId: 'wm0', command: 'message', payload: { sessionId: 'sess_wrong', goalId: 'goal_wrong', text: 'quota allowance' } });
    expect(rejected.body.receipt).toMatchObject({ status: 'rejected', code: 'model-grant-scope' });
    expect(sessionChat.requests).toHaveLength(0);
    expect(sessionEmbedding.requests).toHaveLength(0);
  }, 120_000);

  it('cancels in-flight local embedding and never sends a late result to the model', async () => {
    // A holding embedding server and a direct runtime exercise the cancellation/abort boundary.
    let releaseEmbedding: (() => void) | undefined;
    let startedEmbedding: (() => void) | undefined;
    const embeddingStarted = new Promise<void>(resolve => { startedEmbedding = resolve; });
    const embeddingServer = createServer((request, response) => {
      let raw = '';
      request.on('data', chunk => { raw += String(chunk); });
      request.on('end', () => {
        void raw;
        startedEmbedding?.();
        releaseEmbedding = () => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ data: [{ embedding: [1, 0, 0, 0] }] }));
        };
      });
    });
    await new Promise<void>(resolve => embeddingServer.listen(0, '127.0.0.1', () => resolve()));
    cleanup.push(async () => { await new Promise<void>(resolve => embeddingServer.close(() => resolve())); });
    const address = embeddingServer.address();
    const embeddingPort = typeof address === 'object' && address ? address.port : 0;

    const stateDir = tempDir('semantic-runtime-');
    const workspaceId = `ws_${'e'.repeat(24)}`;
    const store = new HarnessStore(join(stateDir, 'harness.sqlite'));
    store.createWorkspace(workspaceId, join(stateDir, 'volume'));
    store.acquireOwner(workspaceId, 'op_semantic', 'boot_semantic');
    const corpusFile = writeCorpus(workspaceId);
    const partition = loadLocalKnowledgeIndex({ file: corpusFile, workspaceId });
    const embeddingEndpoint = `http://127.0.0.1:${embeddingPort}`;
    // Build index once through the real provider contract (bounded, explicit).
    const { LocalLoopbackEmbeddingProvider } = await import('../../src/harness/knowledge/local-embedding-provider.js');
    const embedder = new LocalLoopbackEmbeddingProvider({
      kind: 'loopback-http', baseURL: embeddingEndpoint, providerId: 'loopback-fixture', modelId: 'fixture-embed',
      modelVersion: '1.0.0', dimension: 4, normalizerVersion: 'v1', timeoutMs: 5000,
      license: { basis: 'operator local fixture', redistribution: 'local-only' },
    });
    // The holding server cannot serve the build, so use a tiny fake index generation closure
    // (vectors are still validated by the loader contract) instead of building over HTTP.
    const indexes = new Map([['note-exact', [0.3, 0.9, 0, 0]], ['note-paraphrase', [1, 0, 0, 0]], ['note-unrelated', [0, 0, 1, 0]]]);
    const source = new KnowledgeSource({
      partition,
      semantic: {
        mode: 'hybrid', fallback: 'none', embedder,
        index: () => Promise.resolve({
          ok: true,
          fingerprint: embedder.fingerprint(),
          vectors: new Map([...indexes].map(([id, vector]) => [id, Float32Array.from(vector)])),
          generation: 'runtime-generation',
        }),
      },
    });
    let chatCalls = 0;
    const provider: HarnessProviderPort = {
      model: 'fixture-model-1', endpoint: 'http://127.0.0.1:1/v1',
      get categories() { return ['goal', 'message', 'history', 'status', 'knowledge']; },
      async complete() {
        chatCalls++;
        if (chatCalls === 1) {
          return { toolCalls: [{ id: 's1', name: 'knowledge_search', arguments: JSON.stringify({ query: 'quota allowance' }) }], stopReason: 'tool_calls' };
        }
        return { text: 'late result must not be used', stopReason: 'stop' };
      },
    };
    const runtime = new HarnessRuntime({
      store, workspaceId, operatorId: 'op_semantic', bootId: 'boot_semantic', provider,
      knowledge: { source, autoInject: false, maxResults: 5, injectMaxBytes: 2048, injectMaxTokens: 512, minScore: 1, maxReadBytes: 1024 },
    });
    runtime.start();
    cleanup.push(async () => { await runtime.close(); });
    await runtime.executeCommand({ requestId: 'rs', command: 'session.open', payload: { sessionId: 'sess_rt' } });
    await runtime.executeCommand({ requestId: 'rg', command: 'goal.set', payload: { sessionId: 'sess_rt', goalId: 'goal_rt', text: 'Explain quota' } });
    const messagePromise = runtime.executeCommand({ requestId: 'rm', command: 'message', payload: { sessionId: 'sess_rt', goalId: 'goal_rt', text: 'quota allowance' } });
    await embeddingStarted;
    expect(releaseEmbedding).toBeTypeOf('function');
    // Pause while the embedding request is in flight; this aborts the model turn.
    const paused = await runtime.executeCommand({ requestId: 'rp', command: 'pause', payload: { sessionId: 'sess_rt', goalId: 'goal_rt' } });
    expect(paused).toMatchObject({ status: 'completed' });
    releaseEmbedding!();
    const receipt = await messagePromise;
    expect(receipt.status).toBe('rejected');
    expect(chatCalls).toBe(1); // no second chat transport after the late embedding response
  }, 120_000);

  it('applies the configured lexical minScore to automatic injection when hybrid falls back', async () => {
    const chat = await startChat((_index, respond) => respond(completion(finalAnswer('ok'))));
    cleanup.push(chat.close);
    const embedding = await startEmbedding();
    cleanup.push(embedding.close);
    (embedding as unknown as { failing: boolean }).failing = true;
    const stateDir = tempDir('semantic-state-');
    const workspaceId = await createWorkspace(stateDir);
    const dir = tempDir('semantic-config-');
    const corpusPath = writeInjectionCorpus(workspaceId);
    const vectorsPath = writeInjectionVectors(workspaceId);
    const configFile = writeConfig({
      dir, endpoint: chat.url, workspaceId, corpusPath, vectorsPath,
      embeddingURL: embedding.url, retrieval: 'hybrid', fallback: 'lexical',
      autoInject: true, minScore: 9,
    });
    const server = await serve(stateDir, workspaceId, 'pair-code-semantic', ['--provider-config', configFile]);
    cleanup.push(server.stop);
    const api = client(server.url, await pair(server.url, 'pair-code-semantic'));
    await api.command({ requestId: 'i0', command: 'session.open', payload: { sessionId: 'sess_semantic' } });
    await api.command({ requestId: 'i1', command: 'goal.set', payload: { sessionId: 'sess_semantic', goalId: 'goal_semantic', text: 'Answer the request' } });
    expect((await api.command({ requestId: 'i2', command: 'message', payload: { sessionId: 'sess_semantic', goalId: 'goal_semantic', text: 'quota policy' } })).body.receipt).toMatchObject({ status: 'completed' });
    const relevant = JSON.stringify(chat.requests[0]!.body.messages);
    expect(relevant).toContain('Declared local knowledge');
    expect(relevant).toContain('Quota policy applies to every request.');
    expect(relevant).not.toContain('A single quota mention in the logs.');
    expect(relevant).not.toContain('The forecast is unrelated.');
    const tools = (chat.requests[0]!.body.tools as Array<{ function: { name: string } }>).map(tool => tool.function.name);
    expect(tools).toContain('knowledge_search');

    expect((await api.command({ requestId: 'i3', command: 'message', payload: { sessionId: 'sess_semantic', goalId: 'goal_semantic', text: 'weather forecast' } })).body.receipt).toMatchObject({ status: 'completed' });
    const irrelevant = JSON.stringify(chat.requests[1]!.body.messages);
    expect(irrelevant).not.toContain('Declared local knowledge');
    expect(irrelevant).not.toContain('Quota policy applies to every request.');
    expect(irrelevant).not.toContain('A single quota mention in the logs.');
    expect(embedding.requests.length).toBeGreaterThan(0);
  }, 90_000);

});
