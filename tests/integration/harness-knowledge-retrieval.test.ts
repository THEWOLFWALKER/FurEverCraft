import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { client, createWorkspace, pair, runCli, serve, tempDir, trustedTempDir } from '../harness/helpers.js';
import { HarnessRuntime, type HarnessProviderPort } from '../../src/harness/core/runtime.js';
import { KnowledgeSource } from '../../src/harness/core/knowledge-source.js';
import { loadLocalKnowledgeIndex } from '../../src/harness/knowledge/local-corpus.js';
import { HarnessError } from '../../src/harness/ports.js';
import { HarnessStore } from '../../src/harness/storage/operations.js';
import type { ModelMessage, ToolCall } from '../../src/providers/scripted/index.js';

// Local synthetic knowledge only. No Minecraft, network model or game data is involved.
const SECRET = 'KNOWLEDGE_BODY_SENTINEL_7c31';
const OTHER_SCOPE_SECRET = 'OTHER_SCOPE_SENTINEL_4a90';
const LONG_BODY = `Requests are capped per window. Operators review quota changes locally. ${'Filler sentence for budget. '.repeat(12)}${SECRET}`;
const LONG_TITLE = 'Quota policy';

type Recorded = { body: Record<string, unknown>; url: string; raw: string };
type Fixture = { url: string; requests: Recorded[]; close: () => Promise<void>; server: Server };

function startFixture(behaviour: (request: Recorded, index: number, respond: (body: unknown) => void) => void): Promise<Fixture> {
  const requests: Recorded[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let raw = '';
    request.on('data', chunk => { raw += String(chunk); });
    request.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>;
      const recorded = { body, url: request.url ?? '', raw };
      requests.push(recorded);
      behaviour(recorded, requests.length - 1, payload => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
      });
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        requests,
        server,
        close: () => new Promise<void>(done => server.close(() => done())),
      });
    });
  });
}

const completion = (message: Record<string, unknown>) => ({
  id: 'cmpl-knowledge', choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
});
const toolCall = (id: string, name: string, args: unknown) => ({
  role: 'assistant', content: null,
  tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});

function messagesOf(request: Recorded): Array<Record<string, unknown>> {
  return request.body.messages as Array<Record<string, unknown>>;
}
function lastToolBody(request: Recorded): Record<string, unknown> {
  const messages = messagesOf(request);
  const tool = [...messages].reverse().find(message => message.role === 'tool');
  return JSON.parse(String(tool?.content ?? '{}')) as Record<string, unknown>;
}
function knowledgeTools(request: Recorded): Array<{ function: { name: string; parameters: Record<string, unknown> } }> {
  return (request.body.tools as Array<{ function: { name: string; parameters: Record<string, unknown> } }>).filter(
    tool => tool.function.name === 'knowledge_search' || tool.function.name === 'knowledge_read',
  );
}

function writeKnowledgeIndex(workspaceId: string): string {
  // The trusted corpus loader requires non-writable trusted ancestors, so fixture data lives
  // under the repo (like B0 fixtures), not under a world-writable OS temp root.
  const dir = trustedTempDir('knowledge-index-');
  dataDirs.push(dir);
  const file = join(dir, 'knowledge.json');
  writeFileSync(file, JSON.stringify({
    indexVersion: 1,
    corpusId: 'local-quota-fixture',
    workspaceId,
    version: '2026.12',
    namespace: 'notes',
    expiresAt: '2099-01-01T00:00:00.000Z',
    permission: { basis: 'operator-provided synthetic fixture; not third-party content', redistribution: 'local-only' },
    entries: [
      { id: 'note-quota', title: LONG_TITLE, text: LONG_BODY, source: 'fixture://quota' },
      { id: 'note-billing', title: 'Billing quota', text: 'Billing stays local and is reviewed by the operator.', source: 'fixture://billing' },
      { id: 'note-zh', title: '配额说明', text: '本地知识配额说明，包含中文与表情 😀。', source: 'fixture://zh' },
      { id: 'note-private', title: 'Quota private', text: `Other workspace quota ${OTHER_SCOPE_SECRET}`, source: 'fixture://private', workspaceId: 'ws_fedcba9876543210fedcba98' },
      { id: 'note-private-version', title: 'Quota other version', text: `Other version quota ${OTHER_SCOPE_SECRET}`, source: 'fixture://private-version', version: '2027.01' },
    ],
  }));
  return file;
}

function writeProviderConfig(input: {
  dir: string;
  endpoint: string;
  workspaceId: string;
  indexPath: string;
  autoInject: boolean;
  categories?: string[];
}): string {
  const keyFile = join(input.dir, 'key.txt');
  writeFileSync(keyFile, 'sk-knowledge-test-0123456789\n', { mode: 0o600 });
  const configFile = join(input.dir, 'provider.json');
  writeFileSync(configFile, JSON.stringify({
    baseURL: input.endpoint,
    model: 'fixture-model-1',
    keyRef: 'key.txt',
    allowModelNetwork: true,
    disclosureGrant: {
      grantId: `grant_knowledge_${input.autoInject ? 'on' : 'off'}_${(input.categories ?? []).join('_') || 'default'}`,
      workspaceId: input.workspaceId,
      sessionId: 'sess_knowledge',
      endpoint: input.endpoint,
      model: 'fixture-model-1',
      dataCategories: input.categories ?? ['goal', 'message', 'history', 'status', 'knowledge'],
      maxRequests: 32,
      expiresAt: '2099-01-01T00:00:00.000Z',
    },
    knowledge: {
      enabled: true,
      autoInject: input.autoInject,
      indexRef: input.indexPath,
      version: '2026.12',
      namespace: 'notes',
      maxResults: 5,
      maxInjectBytes: 2048,
      maxInjectTokens: 512,
      minScore: 1,
      maxReadBytes: 1024,
    },
  }), { mode: 0o600 });
  return configFile;
}

const cleanup: Array<() => Promise<void>> = [];
const dataDirs: string[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  while (dataDirs.length) rmSync(dataDirs.pop()!, { recursive: true, force: true });
});

describe('independent harness R1/R2 knowledge retrieval over the real CLI and loopback model', () => {
  it('fails the formal entry with a fixed public code for an invalid corpus, without exposing the path', async () => {
    const stateDir = tempDir('harness-knowledge-');
    const workspaceId = await createWorkspace(stateDir);
    const dir = tempDir('harness-knowledge-cfg-');
    const indexDir = trustedTempDir('knowledge-index-');
    dataDirs.push(indexDir);
    const indexPath = join(indexDir, 'knowledge.json');
    writeFileSync(indexPath, JSON.stringify({
      indexVersion: 1, corpusId: 'wrong-workspace', workspaceId: `ws_${'d'.repeat(24)}`,
      version: '2026.12', namespace: 'notes',
      permission: { basis: 'synthetic', redistribution: 'local-only' },
      entries: [{ id: 'note-x', title: 'Wrong', text: 'This corpus belongs elsewhere.', source: 'fixture://x' }],
    }));
    const configFile = writeProviderConfig({ dir, endpoint: 'http://127.0.0.1:1/v1', workspaceId, indexPath, autoInject: true });
    const pairFile = join(dir, 'pair.txt');
    writeFileSync(pairFile, 'pair-code-knowledge\n', { mode: 0o600 });
    const result = await runCli(['serve', '--profile', 'standalone', '--workspace', workspaceId, '--state-dir', stateDir,
      '--host', '127.0.0.1', '--port', '0', '--pair-code-file', pairFile, '--provider-config', configFile], {}, 30_000);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('provider-config-invalid');
    expect(result.stderr).not.toContain(indexPath);
    expect(result.stderr).not.toContain('wrong-workspace');
    expect(result.stderr).not.toContain('This corpus belongs elsewhere.');
  }, 60_000);

  it('explicit retrieval: summary first, then chunk read, with citations and finite tool schemas', async () => {
    const fixture = await startFixture((_request, index, respond) => {
      if (index === 0) respond(completion(toolCall('call_search', 'knowledge_search', { query: 'quota' })));
      else if (index === 1) {
        const search = lastToolBody(fixtureRequest(fixture, 1));
        const first = (search.items as Array<{ id: string }>)[0]!;
        respond(completion(toolCall('call_read', 'knowledge_read', { id: first.id, maxBytes: 1024 })));
      } else {
        const read = lastToolBody(fixtureRequest(fixture, index));
        respond(completion({ role: 'assistant', content: `The quota is documented in [${String(read.citationId)}].` }));
      }
    });
    cleanup.push(fixture.close);
    const stateDir = tempDir('harness-knowledge-');
    const workspaceId = await createWorkspace(stateDir);
    const dir = tempDir('harness-knowledge-cfg-');
    const indexPath = writeKnowledgeIndex(workspaceId);
    const configFile = writeProviderConfig({ dir, endpoint: fixture.url, workspaceId, indexPath, autoInject: true });
    const server = await serve(stateDir, workspaceId, 'pair-code-knowledge', ['--provider-config', configFile]);
    cleanup.push(server.stop);
    const pairFile = join(dir, 'pair.txt');
    writeFileSync(pairFile, 'pair-code-knowledge\n', { mode: 0o600 });

    const attached = await runCli(['attach', '--url', server.url, '--pair-code-file', pairFile,
      '--session', 'sess_knowledge', '--goal', 'Explain the local quota policy', '--message', 'What is the quota limit?', '--exit'], {}, 30_000);
    expect(attached.code).toBe(0);
    expect(fixture.requests).toHaveLength(3);

    // Request 0: injected summary context (auto-inject on), non-empty finite schemas, no full body.
    const first = fixture.requests[0]!;
    const tools = knowledgeTools(first);
    expect(tools.map(tool => tool.function.name).sort()).toEqual(['knowledge_read', 'knowledge_search']);
    for (const tool of tools) {
      const parameters = tool.function.parameters as { type: string; properties: Record<string, unknown>; additionalProperties: boolean; required?: string[] };
      expect(parameters.type).toBe('object');
      expect(Object.keys(parameters.properties).length).toBeGreaterThan(0);
      expect(parameters.additionalProperties).toBe(false);
    }
    const searchParameters = tools.find(tool => tool.function.name === 'knowledge_search')!.function.parameters as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(searchParameters.properties).sort()).toEqual(['cursor', 'limit', 'query']);
    expect(searchParameters.required).toEqual(['query']);
    const firstPayload = JSON.stringify(first.body);
    expect(firstPayload).toContain('Operators review quota changes locally.');
    expect(firstPayload).not.toContain(SECRET);
    expect(firstPayload).not.toContain(OTHER_SCOPE_SECRET);
    expect(firstPayload).not.toContain('knowledge.search');

    // Request 1: the tool result is a bounded summary with a citation id, not the full body.
    const searchResult = lastToolBody(fixture.requests[1]!);
    expect(searchResult).toMatchObject({ status: 'ok', version: '2026.12' });
    const hits = searchResult.items as Array<{ id: string; citationId: string; snippet: string }>;
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.citationId).toMatch(/^k1_[a-f0-9]{16}$/);
    expect(hits[0]!.snippet.length).toBeLessThanOrEqual(161);
    expect(JSON.stringify(searchResult)).not.toContain(SECRET);
    expect(JSON.stringify(searchResult)).not.toContain(OTHER_SCOPE_SECRET);

    // Request 2: the chunk read contains the body and a stable citation; the final answer cites it.
    const readResult = lastToolBody(fixture.requests[2]!);
    expect(readResult).toMatchObject({ status: 'ok', id: hits[0]!.id, citationId: hits[0]!.citationId });
    expect(String(readResult.text)).toContain(SECRET);
    expect(JSON.stringify(fixture.requests[2]!.body)).not.toContain(OTHER_SCOPE_SECRET);
    expect(attached.stdout).toContain('completed');
  }, 60_000);

  it('auto-injection off: no prefill, but proactive search/read tools still work', async () => {
    const fixture = await startFixture((_request, index, respond) => {
      if (index === 0) respond(completion(toolCall('call_search', 'knowledge_search', { query: 'quota' })));
      else if (index === 1) {
        const search = lastToolBody(fixtureRequest(fixture, 1));
        respond(completion(toolCall('call_read', 'knowledge_read', { id: (search.items as Array<{ id: string }>)[0]!.id })));
      } else {
        const read = lastToolBody(fixtureRequest(fixture, index));
        respond(completion({ role: 'assistant', content: `Answered from [${String(read.citationId)}].` }));
      }
    });
    cleanup.push(fixture.close);
    const stateDir = tempDir('harness-knowledge-');
    const workspaceId = await createWorkspace(stateDir);
    const dir = tempDir('harness-knowledge-cfg-');
    const indexPath = writeKnowledgeIndex(workspaceId);
    const configFile = writeProviderConfig({ dir, endpoint: fixture.url, workspaceId, indexPath, autoInject: false });
    const server = await serve(stateDir, workspaceId, 'pair-code-knowledge', ['--provider-config', configFile]);
    cleanup.push(server.stop);
    const api = client(server.url, await pair(server.url, 'pair-code-knowledge'));
    await api.command({ requestId: 'k0', command: 'session.open', payload: { sessionId: 'sess_knowledge' } });
    await api.command({ requestId: 'k1', command: 'goal.set', payload: { sessionId: 'sess_knowledge', goalId: 'goal_knowledge', text: 'Explain the local quota policy' } });
    const message = await api.command({ requestId: 'k2', command: 'message', payload: { sessionId: 'sess_knowledge', goalId: 'goal_knowledge', text: 'What is the quota limit?' } });
    expect(message.body.receipt).toMatchObject({ status: 'completed' });
    expect(fixture.requests).toHaveLength(3);
    // No prefill: the first request has tools but no knowledge body/snippet.
    const firstPayload = JSON.stringify(fixture.requests[0]!.body);
    expect(knowledgeTools(fixture.requests[0]!)).toHaveLength(2);
    expect(firstPayload).not.toContain('Operators review quota changes locally.');
    expect(firstPayload).not.toContain(SECRET);
    expect(firstPayload).not.toContain('k1_');
    // The proactive tool results still arrive.
    expect(lastToolBody(fixture.requests[1]!)).toMatchObject({ status: 'ok' });
    expect(String(lastToolBody(fixture.requests[2]!).text)).toContain(SECRET);
  }, 60_000);

  it('message/history authorization without knowledge: zero knowledge content and no knowledge tools', async () => {
    const fixture = await startFixture((_request, _index, respond) => {
      respond(completion({ role: 'assistant', content: 'No knowledge available.' }));
    });
    cleanup.push(fixture.close);
    const stateDir = tempDir('harness-knowledge-');
    const workspaceId = await createWorkspace(stateDir);
    const dir = tempDir('harness-knowledge-cfg-');
    const indexPath = writeKnowledgeIndex(workspaceId);
    // message/history/status are granted, knowledge is not.
    const configFile = writeProviderConfig({
      dir, endpoint: fixture.url, workspaceId, indexPath, autoInject: true,
      categories: ['goal', 'message', 'history', 'status'],
    });
    const server = await serve(stateDir, workspaceId, 'pair-code-knowledge', ['--provider-config', configFile]);
    cleanup.push(server.stop);
    const api = client(server.url, await pair(server.url, 'pair-code-knowledge'));
    await api.command({ requestId: 'n0', command: 'session.open', payload: { sessionId: 'sess_knowledge' } });
    await api.command({ requestId: 'n1', command: 'goal.set', payload: { sessionId: 'sess_knowledge', goalId: 'goal_knowledge', text: 'Explain the local quota policy' } });
    const message = await api.command({ requestId: 'n2', command: 'message', payload: { sessionId: 'sess_knowledge', goalId: 'goal_knowledge', text: 'What is the quota limit?' } });
    expect(message.body.receipt).toMatchObject({ status: 'completed' });
    expect(fixture.requests).toHaveLength(1);
    const payload = JSON.stringify(fixture.requests[0]!.body);
    expect(payload).not.toContain(SECRET);
    expect(payload).not.toContain('Requests are capped per window.');
    expect(payload).not.toContain(OTHER_SCOPE_SECRET);
    expect(knowledgeTools(fixture.requests[0]!)).toHaveLength(0);
    expect(payload).not.toContain('k1_');
  }, 60_000);

  it('replays derived history only as an authorized control when the static grant still has knowledge', async () => {
    const fixture = await startFixture((_request, index, respond) => {
      if (index === 0) respond(completion(toolCall('call_search', 'knowledge_search', { query: 'quota' })));
      else if (index === 1) {
        const search = lastToolBody(fixtureRequest(fixture, 1));
        respond(completion(toolCall('call_read', 'knowledge_read', { id: (search.items as Array<{ id: string }>)[0]!.id })));
      } else if (index === 2) {
        respond(completion({ role: 'assistant', content: 'First answer used knowledge.' }));
      } else {
        respond(completion({ role: 'assistant', content: 'Second answer without knowledge.' }));
      }
    });
    cleanup.push(fixture.close);
    const stateDir = tempDir('harness-knowledge-');
    const workspaceId = await createWorkspace(stateDir);
    const dir = tempDir('harness-knowledge-cfg-');
    const indexPath = writeKnowledgeIndex(workspaceId);
    const configFile = writeProviderConfig({ dir, endpoint: fixture.url, workspaceId, indexPath, autoInject: false });
    const server = await serve(stateDir, workspaceId, 'pair-code-knowledge', ['--provider-config', configFile]);
    cleanup.push(server.stop);
    const api = client(server.url, await pair(server.url, 'pair-code-knowledge'));
    await api.command({ requestId: 'h0', command: 'session.open', payload: { sessionId: 'sess_knowledge' } });
    await api.command({ requestId: 'h1', command: 'goal.set', payload: { sessionId: 'sess_knowledge', goalId: 'goal_knowledge', text: 'Explain the local quota policy' } });
    expect((await api.command({ requestId: 'h2', command: 'message', payload: { sessionId: 'sess_knowledge', goalId: 'goal_knowledge', text: 'What is the quota limit?' } })).body.receipt).toMatchObject({ status: 'completed' });
    expect(fixture.requests).toHaveLength(3);
    expect((await api.command({ requestId: 'h3', command: 'message', payload: { sessionId: 'sess_knowledge', goalId: 'goal_knowledge', text: 'Anything else?' } })).body.receipt).toMatchObject({ status: 'completed' });
    expect(fixture.requests).toHaveLength(4);
    // The static grant still authorizes knowledge, so the derived unit may be replayed: this is
    // the authorized control case. Removal is covered by the mutable-grant runtime test below.
    const secondPayload = JSON.stringify(fixture.requests[3]!.body.messages);
    expect(secondPayload).toContain(SECRET);
    expect(secondPayload).toContain('knowledge_search');
    expect(secondPayload).not.toContain(OTHER_SCOPE_SECRET);
  }, 90_000);

  it('drops the whole derived round when knowledge is revoked mid-runtime (active search/read path)', async () => {
    const responses = [
      { role: 'assistant', content: null, tool_calls: [{ id: 'm1s', type: 'function', function: { name: 'knowledge_search', arguments: JSON.stringify({ query: 'quota QUOTA_CANARY_456' }) } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'm1r', type: 'function', function: { name: 'knowledge_read', arguments: JSON.stringify({ id: 'note-canary', maxBytes: 1024 }) } }] },
      { role: 'assistant', content: 'Echo QUOTA_CANARY_456' },
      { role: 'assistant', content: 'No knowledge here.' },
      { role: 'assistant', content: 'Authorized replay observed.' },
    ];
    const fixture = await startFixture((_request, index, respond) => respond(completion(responses[index]!)));
    cleanup.push(fixture.close);
    const workspaceId = `ws_${'b'.repeat(24)}`;
    const indexPath = writeMutableIndex(workspaceId);
    const grant = new Set(['goal', 'message', 'history', 'status', 'knowledge']);
    const sent: SentRequest[] = [];
    const stateDir = tempDir('harness-knowledge-runtime-');
    const store = new HarnessStore(join(stateDir, 'harness.sqlite'));
    mkdirSync(join(stateDir, 'volume'), { recursive: true });
    store.createWorkspace(workspaceId, join(stateDir, 'volume'));
    store.acquireOwner(workspaceId, 'op_mutable', 'boot_mutable');
    const partition = loadLocalKnowledgeIndex({ file: indexPath, workspaceId });
    const source = new KnowledgeSource({ partition });
    const runtime = new HarnessRuntime({
      store, workspaceId, operatorId: 'op_mutable', bootId: 'boot_mutable',
      provider: mutableProvider(fixture.url, grant, sent), maxModelRounds: 3,
      knowledge: { source, autoInject: false, maxResults: 5, injectMaxBytes: 2048, injectMaxTokens: 512, minScore: 1, maxReadBytes: 1024 },
    });
    runtime.start();
    cleanup.push(async () => { await runtime.close(); });
    await runtime.executeCommand({ requestId: 's-open', command: 'session.open', payload: { sessionId: 'sess_mutable' } });
    await runtime.executeCommand({ requestId: 'g-set', command: 'goal.set', payload: { sessionId: 'sess_mutable', goalId: 'goal_mutable', text: 'Explain the local quota policy' } });
    expect(await runtime.executeCommand({ requestId: 'msg-1', command: 'message', payload: { sessionId: 'sess_mutable', goalId: 'goal_mutable', text: 'What is the quota limit?' } })).toMatchObject({ status: 'completed' });
    expect(fixture.requests).toHaveLength(3);
    // The endpoint really received canary bytes in the tool result, the read result and the answer.
    expect(fixture.requests[0]!.raw).not.toContain('QUOTA_CANARY_456');
    expect(fixture.requests[1]!.raw).toContain('QUOTA_CANARY_456');
    expect(fixture.requests[2]!.raw).toContain('QUOTA_CANARY_456');
    expect(sent[0]!.categories).not.toContain('knowledge');
    expect(sent[1]!.categories).toContain('knowledge');
    expect(sent[2]!.categories).toContain('knowledge');

    grant.delete('knowledge');
    expect(await runtime.executeCommand({ requestId: 'msg-2', command: 'message', payload: { sessionId: 'sess_mutable', goalId: 'goal_mutable', text: 'Anything else?' } })).toMatchObject({ status: 'completed' });
    expect(fixture.requests).toHaveLength(4);
    expect(fixture.requests[3]!.raw).not.toContain('QUOTA_CANARY_456');
    expect(fixture.requests[3]!.raw).not.toContain('knowledge_search');
    expect(fixture.requests[3]!.raw).not.toContain('knowledge_read');
    expect(sent[3]!.categories).not.toContain('knowledge');
    expect(sent[3]!.categories).not.toContain('knowledge');

    grant.add('knowledge');
    expect(await runtime.executeCommand({ requestId: 'msg-3', command: 'message', payload: { sessionId: 'sess_mutable', goalId: 'goal_mutable', text: 'Summarize again?' } })).toMatchObject({ status: 'completed' });
    expect(fixture.requests).toHaveLength(5);
    expect(fixture.requests[4]!.raw).toContain('QUOTA_CANARY_456');
    expect(sent[4]!.categories).toContain('knowledge');
    // Every transport was re-authorized against the grant state at send time.
    for (let index = 0; index < sent.length; index++) {
      expect(fixture.requests[index]!.raw).toBe(sent[index]!.raw);
      for (const category of sent[index]!.categories) expect(sent[index]!.allowed).toContain(category);
    }
  }, 90_000);

  it('drops auto-injected derived history when knowledge is revoked (injection path)', async () => {
    const responses = [
      { role: 'assistant', content: 'Injected QUOTA_CANARY_456' },
      { role: 'assistant', content: 'No knowledge here.' },
      { role: 'assistant', content: 'Authorized injection replay.' },
    ];
    const fixture = await startFixture((_request, index, respond) => respond(completion(responses[index]!)));
    cleanup.push(fixture.close);
    const workspaceId = `ws_${'c'.repeat(24)}`;
    const indexPath = writeMutableIndex(workspaceId);
    const grant = new Set(['goal', 'message', 'history', 'status', 'knowledge']);
    const sent: SentRequest[] = [];
    const stateDir = tempDir('harness-knowledge-runtime-');
    const store = new HarnessStore(join(stateDir, 'harness.sqlite'));
    mkdirSync(join(stateDir, 'volume'), { recursive: true });
    store.createWorkspace(workspaceId, join(stateDir, 'volume'));
    store.acquireOwner(workspaceId, 'op_mutable', 'boot_mutable');
    const partition = loadLocalKnowledgeIndex({ file: indexPath, workspaceId });
    const source = new KnowledgeSource({ partition });
    const runtime = new HarnessRuntime({
      store, workspaceId, operatorId: 'op_mutable', bootId: 'boot_mutable',
      provider: mutableProvider(fixture.url, grant, sent),
      knowledge: { source, autoInject: true, maxResults: 5, injectMaxBytes: 2048, injectMaxTokens: 512, minScore: 1, maxReadBytes: 1024 },
    });
    runtime.start();
    cleanup.push(async () => { await runtime.close(); });
    await runtime.executeCommand({ requestId: 's-open', command: 'session.open', payload: { sessionId: 'sess_mutable' } });
    await runtime.executeCommand({ requestId: 'g-set', command: 'goal.set', payload: { sessionId: 'sess_mutable', goalId: 'goal_mutable', text: 'Explain the local quota policy' } });
    expect(await runtime.executeCommand({ requestId: 'msg-1', command: 'message', payload: { sessionId: 'sess_mutable', goalId: 'goal_mutable', text: 'What is the quota canary?' } })).toMatchObject({ status: 'completed' });
    expect(fixture.requests[0]!.raw).toContain('QUOTA_CANARY_456');
    expect(sent[0]!.categories).toContain('knowledge');

    grant.delete('knowledge');
    expect(await runtime.executeCommand({ requestId: 'msg-2', command: 'message', payload: { sessionId: 'sess_mutable', goalId: 'goal_mutable', text: 'Anything else?' } })).toMatchObject({ status: 'completed' });
    expect(fixture.requests[1]!.raw).not.toContain('QUOTA_CANARY_456');
    expect(sent[1]!.categories).not.toContain('knowledge');

    grant.add('knowledge');
    expect(await runtime.executeCommand({ requestId: 'msg-3', command: 'message', payload: { sessionId: 'sess_mutable', goalId: 'goal_mutable', text: 'Again?' } })).toMatchObject({ status: 'completed' });
    expect(fixture.requests[2]!.raw).toContain('QUOTA_CANARY_456');
    expect(sent[2]!.categories).toContain('knowledge');
    for (let index = 0; index < sent.length; index++) {
      expect(fixture.requests[index]!.raw).toBe(sent[index]!.raw);
      for (const category of sent[index]!.categories) expect(sent[index]!.allowed).toContain(category);
    }
  }, 90_000);

});

/** Read a recorded request by index; the fixture closure captured requests internally. */
function fixtureRequest(fixture: Fixture, index: number): Recorded {
  const request = fixture.requests[index];
  if (!request) throw new Error(`missing fixture request ${index}`);
  return request;
}

type SentRequest = { raw: string; categories: string[]; allowed: string[] };

/** Test-only mutable-grant provider: real loopback HTTP bytes, re-authorized per request. */
function mutableProvider(endpoint: string, grant: Set<string>, sent: SentRequest[]): HarnessProviderPort {
  return {
    model: 'fixture-model-1',
    endpoint,
    get categories() { return [...grant]; },
    async complete(request) {
      const allowed = [...grant];
      for (const category of request.dataCategories) {
        if (!grant.has(category)) throw new HarnessError('model-grant-categories', 403);
      }
      const body = { model: 'fixture-model-1', messages: request.messages, tools: request.tools };
      const raw = JSON.stringify(body);
      sent.push({ raw, categories: [...request.dataCategories], allowed });
      const response = await fetch(`${endpoint}/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: raw,
      });
      const parsed = await response.json() as { choices?: Array<{ message?: { content?: unknown; tool_calls?: unknown } }> };
      const message = parsed.choices?.[0]?.message;
      if (!message) throw new HarnessError('model-invalid-response', 502);
      const toolCalls = Array.isArray(message.tool_calls)
        ? (message.tool_calls as Array<{ id: string; function: { name: string; arguments: string } }>).map(call => ({
          id: call.id, name: call.function.name, arguments: call.function.arguments,
        })) as ToolCall[]
        : undefined;
      return toolCalls
        ? { text: typeof message.content === 'string' ? message.content : undefined, toolCalls, stopReason: 'tool_calls' }
        : { text: typeof message.content === 'string' ? message.content : '', stopReason: 'stop' };
    },
  };
}

/** Index used by the mutable-grant tests; includes a synthetic canary only in the body. */
function writeMutableIndex(workspaceId: string): string {
  const dir = trustedTempDir('knowledge-index-');
  dataDirs.push(dir);
  const file = join(dir, 'knowledge.json');
  writeFileSync(file, JSON.stringify({
    indexVersion: 1,
    corpusId: 'mutable-grant-fixture',
    workspaceId,
    version: '2026.12',
    namespace: 'notes',
    expiresAt: '2099-01-01T00:00:00.000Z',
    permission: { basis: 'operator-provided synthetic fixture; not third-party content', redistribution: 'local-only' },
    entries: [
      { id: 'note-canary', title: 'Quota canary', text: 'The quota canary is QUOTA_CANARY_456.', source: 'fixture://canary' },
      { id: 'note-quota', title: 'Quota policy', text: 'Requests are capped per window.', source: 'fixture://quota' },
    ],
  }));
  return file;
}
