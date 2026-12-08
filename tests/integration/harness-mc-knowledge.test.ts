import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { client, createWorkspace, pair, runCli, serve, tempDir, trustedTempDir } from '../harness/helpers.js';

const PRIVATE_SENTINEL = 'MC_PRIVATE_SCOPE_SENTINEL_5a2f';
const AUTHORIZED_SCOPE = { serverProfileId: 'server-a', accountId: 'account-a', worldGenerationId: 'world-1', dimensionId: 'minecraft:overworld' };
const OTHER_SCOPE = { ...AUTHORIZED_SCOPE, worldGenerationId: 'world-2' };

type ChatRequest = { body: Record<string, unknown> };
type ChatFixture = { url: string; requests: ChatRequest[]; close: () => Promise<void>; server: Server };

function startChat(behaviour: (index: number, request: ChatRequest, respond: (body: unknown) => void) => void): Promise<ChatFixture> {
  const requests: ChatRequest[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let raw = '';
    request.on('data', chunk => { raw += String(chunk); });
    request.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>;
      const recorded = { body };
      requests.push(recorded);
      behaviour(requests.length - 1, recorded, payload => {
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

const completion = (message: Record<string, unknown>) => ({
  id: 'cmpl-mc', choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
});
const toolResult = (request: ChatRequest): Record<string, unknown> => {
  const messages = request.body.messages as Array<Record<string, unknown>>;
  const tool = [...messages].reverse().find(message => message.role === 'tool');
  return JSON.parse(String(tool?.content ?? '{}')) as Record<string, unknown>;
};

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function mcRelease(): Record<string, unknown> {
  const source = (sourceId: string, verified: boolean, extra: Record<string, unknown> = {}) => ({
    sourceId, version: '26.3', kind: verified ? 'verified-rules' : 'examples', origin: `fixture://${sourceId}`,
    verified, covers: ['recipe'], registeredAt: '2026-12-08T00:00:00.000Z', ...extra,
  });
  return {
    releaseId: 'release-1', version: '26.3', integrity: 'verified', createdAt: '2026-12-08T00:00:00.000Z',
    manifest: {
      manifestVersion: 'fixture-1', createdAt: '2026-12-08T00:00:00.000Z',
      sources: [source('verified-rules', true), source('candidate-rules', true, { inherited: true, evidence: 'candidate-inherited-unverified' }), source('example-source', false), source('reference-source', true, { kind: 'reference', covers: ['guide'] }), source('reference-file', true, { kind: 'reference', covers: ['guide'], evidence: 'file-verified' })],
    },
    rules: [
      { id: 'mc:recipe:stone', namespace: 'rule', predicate: 'recipe', subject: 'minecraft:stone', value: { result: 'stone', note: 'declared recipe knowledge' }, sourceId: 'verified-rules', sourceVersion: '26.3', scopeKind: 'global' },
      { id: 'mc:reference:guide', namespace: 'rule', predicate: 'recipe guide', subject: 'reference', value: { n: 3 }, sourceId: 'reference-source', sourceVersion: '26.3', scopeKind: 'global' },
      { id: 'mc:reference:file', namespace: 'rule', predicate: 'recipe guide', subject: 'file proof', value: { n: 4 }, sourceId: 'reference-file', sourceVersion: '26.3', scopeKind: 'global' },
      { id: 'mc:example:torch', namespace: 'example', predicate: 'recipe', subject: 'minecraft:torch', value: { note: 'an example, not a verified rule' }, sourceId: 'example-source', sourceVersion: '26.3', scopeKind: 'global' },
      { id: 'mc:candidate:plank', namespace: 'rule', predicate: 'recipe', subject: 'minecraft:plank', value: { n: 2 }, sourceId: 'candidate-rules', sourceVersion: '26.3', scopeKind: 'global' },
      { id: 'mc:server:chest', namespace: 'rule', predicate: 'server.chest', subject: 'chest', value: { x: 1, y: 2, z: 3 }, sourceId: 'verified-rules', sourceVersion: '26.3', scopeKind: 'server', scope: AUTHORIZED_SCOPE },
      { id: 'mc:server:other', namespace: 'rule', predicate: 'server.chest', subject: 'other', value: { note: PRIVATE_SENTINEL }, sourceId: 'verified-rules', sourceVersion: '26.3', scopeKind: 'server', scope: OTHER_SCOPE },
      { id: 'mc:legacy:old', namespace: 'rule', predicate: 'recipe', subject: 'legacy', value: { note: PRIVATE_SENTINEL }, sourceId: 'verified-rules', sourceVersion: '26.3', scopeKind: undefined },
    ],
  };
}

function writeMcFixture(workspaceId: string, overrides: Record<string, unknown> = {}): { configFile: string } {
  const dir = trustedTempDir('mc-knowledge-');
  cleanup.push(() => import('node:fs').then(fs => fs.rmSync(dir, { recursive: true, force: true })));
  writeFileSync(join(dir, 'release.json'), JSON.stringify(mcRelease()));
  const configFile = join(dir, 'mc-config.json');
  writeFileSync(configFile, JSON.stringify({
    schemaVersion: 1, enabled: true,
    permission: { basis: 'operator-provided synthetic fixture; not third-party content', redistribution: 'local-only' },
    releaseRef: 'release.json', workspaceId, releaseId: 'release-1', releaseVersion: '26.3', namespace: 'rule',
    scope: AUTHORIZED_SCOPE, maxResults: 5, maxReadBytes: 1024,
    ...overrides,
  }));
  return { configFile };
}

function writeProviderConfig(dir: string, workspaceId: string, endpoint: string): string {
  const keyFile = join(dir, 'key.txt');
  writeFileSync(keyFile, 'sk-mc-knowledge-0123456789\n', { mode: 0o600 });
  const configFile = join(dir, 'provider.json');
  writeFileSync(configFile, JSON.stringify({
    baseURL: endpoint, model: 'fixture-model-1', keyRef: 'key.txt', allowModelNetwork: true,
    disclosureGrant: {
      grantId: `grant_mc_${endpoint.replace(/\D/g, '').slice(-12)}`, workspaceId, sessionId: 'sess_mc', endpoint, model: 'fixture-model-1',
      dataCategories: ['goal', 'message', 'history', 'status', 'knowledge'],
      maxRequests: 16, expiresAt: '2099-01-01T00:00:00.000Z',
    },
  }), { mode: 0o600 });
  return configFile;
}

describe('optional Minecraft knowledge through the merged harness CLI', () => {
  it('runs search -> summary -> chunk read -> citation over the real CLI and loopback model', async () => {
    const chat = await startChat((index, request, respond) => {
      if (index === 0) {
        respond(completion({
          role: 'assistant', content: null,
          tool_calls: [{ id: 's1', type: 'function', function: { name: 'knowledge_search', arguments: JSON.stringify({ query: 'plank' }) } }],
        }));
      } else if (index === 1) {
        const search = toolResult(request);
        const id = (search.items as Array<{ id: string }>)[0]!.id;
        respond(completion({
          role: 'assistant', content: null,
          tool_calls: [
            { id: 'r1', type: 'function', function: { name: 'knowledge_read', arguments: JSON.stringify({ id, maxBytes: 1024 }) } },
            { id: 'r2', type: 'function', function: { name: 'knowledge_read', arguments: JSON.stringify({ id: 'mc:server:other' }) } },
          ],
        }));
      } else {
        respond(completion({ role: 'assistant', content: 'Found declared MC knowledge.' }));
      }
    });
    cleanup.push(chat.close);
    const stateDir = tempDir('mc-knowledge-state-');
    const workspaceId = await createWorkspace(stateDir);
    const dir = tempDir('mc-knowledge-cfg-');
    const providerConfig = writeProviderConfig(dir, workspaceId, chat.url);
    const { configFile } = writeMcFixture(workspaceId);
    const server = await serve(stateDir, workspaceId, 'pair-code-mc', ['--provider-config', providerConfig, '--minecraft-knowledge-config', configFile]);
    cleanup.push(server.stop);
    const api = client(server.url, await pair(server.url, 'pair-code-mc'));
    const capabilities = (await api.get('/api/agent/v1/capabilities')).body.capabilities as Record<string, unknown>;
    expect(capabilities).toMatchObject({
      knowledge: {
        retrieval: 'lexical',
        source: {
          kind: 'minecraft-declared-knowledge', authority: 'declared-knowledge',
          liveObservation: false, hybrid: 'not-supported', permission: 'local-only', releaseVersion: '26.3',
        },
      },
    });
    await api.command({ requestId: 'm0', command: 'session.open', payload: { sessionId: 'sess_mc' } });
    await api.command({ requestId: 'm1', command: 'goal.set', payload: { sessionId: 'sess_mc', goalId: 'goal_mc', text: 'Find declared chest knowledge' } });
    const message = await api.command({ requestId: 'm2', command: 'message', payload: { sessionId: 'sess_mc', goalId: 'goal_mc', text: 'plank' } });
    expect(message.body.receipt).toMatchObject({ status: 'completed' });
    expect(chat.requests).toHaveLength(3);
    const tools = (chat.requests[0]!.body.tools as Array<{ function: { name: string; parameters: { properties: Record<string, unknown> } } }>);
    expect(tools.map(tool => tool.function.name)).toEqual(expect.arrayContaining(['agent_get_status', 'knowledge_search', 'knowledge_read']));
    for (const name of ['knowledge_search', 'knowledge_read']) {
      const tool = tools.find(item => item.function.name === name)!;
      expect(Object.keys(tool.function.parameters.properties).length).toBeGreaterThan(0);
    }
    const search = toolResult(chat.requests[1]!);
    expect(search.status).toBe('ok');
    expect((search.items as Array<{ id: string }>).map(item => item.id)).toContain('mc:candidate:plank');
    expect((search.items as Array<Record<string, unknown>>).find(item => item.id === 'mc:candidate:plank')).toMatchObject({ evidence: 'candidate-inherited-unverified', knowledgeClass: 'rule' });
    expect(JSON.stringify(search)).not.toContain(PRIVATE_SENTINEL);
    const readMessages = (chat.requests[2]!.body.messages as Array<Record<string, unknown>>).filter(message => message.role === 'tool');
    expect(readMessages.length).toBeGreaterThanOrEqual(2);
    const results = readMessages.map(message => JSON.parse(String(message.content)) as Record<string, unknown>);
    const authorized = results.find(result => result.id === 'mc:candidate:plank');
    const hidden = results.find(result => result.id === 'mc:server:other');
    expect(authorized).toMatchObject({ status: 'ok', evidence: 'candidate-inherited-unverified', knowledgeClass: 'rule' });
    expect(String(authorized!.text)).toBe('{"n":2}');
    expect(String(authorized!.citationId)).toMatch(/^k1_[a-f0-9]{16}$/);
    expect(hidden).toMatchObject({ status: 'not_found' });
    for (const request of chat.requests) expect(JSON.stringify(request.body)).not.toContain(PRIVATE_SENTINEL);
  }, 90_000);

  it('loads no knowledge tools by default when the MC flag is absent', async () => {
    const chat = await startChat((_index, _request, respond) => respond(completion({ role: 'assistant', content: 'no knowledge' })));
    cleanup.push(chat.close);
    const stateDir = tempDir('mc-knowledge-state-');
    const workspaceId = await createWorkspace(stateDir);
    const dir = tempDir('mc-knowledge-cfg-');
    const providerConfig = writeProviderConfig(dir, workspaceId, chat.url);
    const server = await serve(stateDir, workspaceId, 'pair-code-mc', ['--provider-config', providerConfig]);
    cleanup.push(server.stop);
    const api = client(server.url, await pair(server.url, 'pair-code-mc'));
    const capabilities = (await api.get('/api/agent/v1/capabilities')).body.capabilities as Record<string, unknown>;
    expect(capabilities).toMatchObject({ knowledge: { enabled: false, reason: 'knowledge-not-configured' } });
    await api.command({ requestId: 'n0', command: 'session.open', payload: { sessionId: 'sess_mc' } });
    await api.command({ requestId: 'n1', command: 'goal.set', payload: { sessionId: 'sess_mc', goalId: 'goal_mc', text: 'Ask' } });
    await api.command({ requestId: 'n2', command: 'message', payload: { sessionId: 'sess_mc', goalId: 'goal_mc', text: 'hello' } });
    const tools = (chat.requests[0]!.body.tools as Array<{ function: { name: string } }>).map(tool => tool.function.name);
    expect(tools).toEqual(['agent_get_status']);
  }, 60_000);

  it('fails closed with a stable public code for an unavailable MC source', async () => {
    const stateDir = tempDir('mc-knowledge-state-');
    const workspaceId = await createWorkspace(stateDir);
    const dir = tempDir('mc-knowledge-cfg-');
    const providerConfig = writeProviderConfig(dir, workspaceId, 'http://127.0.0.1:1/v1');
    const pairFile = join(dir, 'pair.txt');
    writeFileSync(pairFile, 'pair-code-mc\n', { mode: 0o600 });
    const missingConfig = join(dir, 'missing-mc-config.json');
    const result = await runCli(['serve', '--profile', 'standalone', '--workspace', workspaceId, '--state-dir', stateDir,
      '--host', '127.0.0.1', '--port', '0', '--pair-code-file', pairFile,
      '--provider-config', providerConfig, '--minecraft-knowledge-config', missingConfig], {}, 30_000);
    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).toContain('mc-knowledge-unavailable');
    expect(result.stdout + result.stderr).not.toContain(missingConfig);
  }, 60_000);
  it('counts only visible sources and keeps private additions out of capabilities, results and cursors', async () => {
    const baseRelease = mcRelease();
    const heavyRelease = mcRelease();
    const manifest = heavyRelease.manifest as { sources: unknown[] };
    manifest.sources.push({
      sourceId: 'private-example', version: '26.3', kind: 'examples', origin: 'fixture://private',
      verified: false, covers: [], registeredAt: '2026-12-08T00:00:00.000Z',
    });
    (heavyRelease.rules as unknown[]).push(
      { id: 'mc:private:other', namespace: 'rule', predicate: 'server.chest', subject: 'private', value: { note: PRIVATE_SENTINEL }, sourceId: 'verified-rules', sourceVersion: '26.3', scopeKind: 'server', scope: OTHER_SCOPE },
      { id: 'mc:private:example', namespace: 'example', predicate: 'recipe', subject: 'private', value: { note: PRIVATE_SENTINEL }, sourceId: 'private-example', sourceVersion: '26.3', scopeKind: 'global' },
    );
    const sharedState = tempDir('mc-knowledge-state-');
    const sharedWorkspace = await createWorkspace(sharedState);
    async function run(releaseValue: Record<string, unknown>, suffix: string) {
      const chat = await startChat((index, request, respond) => {
        if (index === 0) respond(completion({
          role: 'assistant', content: null,
          tool_calls: [{ id: 's1', type: 'function', function: { name: 'knowledge_search', arguments: JSON.stringify({ query: 'recipe', limit: 1 }) } }],
        }));
        else respond(completion({ role: 'assistant', content: 'done' }));
      });
      cleanup.push(chat.close);
      const stateDir = sharedState;
      const workspaceId = sharedWorkspace;
      const dir = tempDir('mc-knowledge-cfg-');
      const providerConfig = writeProviderConfig(dir, workspaceId, chat.url);
      const mcDir = trustedTempDir('mc-knowledge-');
      cleanup.push(() => import('node:fs').then(fs => fs.rmSync(mcDir, { recursive: true, force: true })));
      writeFileSync(join(mcDir, 'release.json'), JSON.stringify(releaseValue));
      const configFile = join(mcDir, 'mc-config.json');
      writeFileSync(configFile, JSON.stringify({
        schemaVersion: 1, enabled: true,
        permission: { basis: 'operator synthetic fixture', redistribution: 'local-only' },
        releaseRef: 'release.json', workspaceId, releaseId: 'release-1', releaseVersion: '26.3', namespace: 'rule',
        scope: AUTHORIZED_SCOPE, maxResults: 5, maxReadBytes: 1024,
      }));
      const server = await serve(stateDir, workspaceId, 'pair-code-mc', ['--provider-config', providerConfig, '--minecraft-knowledge-config', configFile]);
      const api = client(server.url, await pair(server.url, 'pair-code-mc'));
      const caps = (await api.get('/api/agent/v1/capabilities')).body.capabilities as Record<string, any>;
      await api.command({ requestId: `p0-${suffix}`, command: 'session.open', payload: { sessionId: 'sess_mc' } });
      await api.command({ requestId: `p1-${suffix}`, command: 'goal.set', payload: { sessionId: 'sess_mc', goalId: 'goal_mc', text: 'Find recipe knowledge' } });
      const receipt = await api.command({ requestId: `p2-${suffix}`, command: 'message', payload: { sessionId: 'sess_mc', goalId: 'goal_mc', text: 'recipe' } });
      await server.stop();
      return { source: caps.knowledge.source, tool: toolResult(chat.requests[1]!), raw: JSON.stringify(chat.requests[1]!.body) };
    }
    const base = await run(baseRelease, 'base');
    const heavy = await run(heavyRelease, 'heavy');
    expect(JSON.stringify(heavy.source)).toBe(JSON.stringify(base.source));
    expect(JSON.stringify(heavy.tool)).toBe(JSON.stringify(base.tool));
    expect(base.tool.nextCursor).toBeTypeOf('string');
    expect(heavy.raw).not.toContain(PRIVATE_SENTINEL);
  }, 120_000);

  it('sends zero MC knowledge bytes without a knowledge grant, for both auto-injection and proactive tools', async () => {
    const chat = await startChat((_index, _request, respond) => respond(completion({ role: 'assistant', content: 'no knowledge granted' })));
    cleanup.push(chat.close);
    const stateDir = tempDir('mc-knowledge-state-');
    const workspaceId = await createWorkspace(stateDir);
    const dir = tempDir('mc-knowledge-cfg-');
    const keyFile = join(dir, 'key.txt');
    writeFileSync(keyFile, 'sk-no-grant-0123456789\n', { mode: 0o600 });
    const providerConfig = join(dir, 'provider.json');
    writeFileSync(providerConfig, JSON.stringify({
      baseURL: chat.url, model: 'fixture-model-1', keyRef: 'key.txt', allowModelNetwork: true,
      disclosureGrant: {
        grantId: 'grant_mc_no_knowledge', workspaceId, sessionId: 'sess_mc', endpoint: chat.url, model: 'fixture-model-1',
        dataCategories: ['goal', 'message', 'history', 'status'], maxRequests: 8, expiresAt: '2099-01-01T00:00:00.000Z',
      },
    }), { mode: 0o600 });
    const { configFile } = writeMcFixture(workspaceId, { autoInject: true });
    const server = await serve(stateDir, workspaceId, 'pair-code-mc', ['--provider-config', providerConfig, '--minecraft-knowledge-config', configFile]);
    cleanup.push(server.stop);
    const api = client(server.url, await pair(server.url, 'pair-code-mc'));
    await api.command({ requestId: 'z0', command: 'session.open', payload: { sessionId: 'sess_mc' } });
    await api.command({ requestId: 'z1', command: 'goal.set', payload: { sessionId: 'sess_mc', goalId: 'goal_mc', text: 'Ask about plank' } });
    const message = await api.command({ requestId: 'z2', command: 'message', payload: { sessionId: 'sess_mc', goalId: 'goal_mc', text: 'plank' } });
    expect(message.body.receipt).toMatchObject({ status: 'completed' });
    expect(chat.requests).toHaveLength(1);
    const payload = JSON.stringify(chat.requests[0]!.body);
    expect(payload).not.toContain('declared recipe knowledge');
    expect(payload).not.toContain('candidate-inherited-unverified');
    expect(payload).not.toContain(PRIVATE_SENTINEL);
    const tools = (chat.requests[0]!.body.tools as Array<{ function: { name: string } }>).map(tool => tool.function.name);
    expect(tools).toEqual(['agent_get_status']);
  }, 60_000);

  it('keeps an authorized example unverified in search, read and citation', async () => {
    const chat = await startChat((index, request, respond) => {
      if (index === 0) {
        respond(completion({
          role: 'assistant', content: null,
          tool_calls: [{ id: 'x1', type: 'function', function: { name: 'knowledge_search', arguments: JSON.stringify({ query: 'torch' }) } }],
        }));
      } else if (index === 1) {
        const search = toolResult(request);
        const ids = (search.items as Array<{ id: string }>).map(item => item.id);
        expect(ids).toContain('mc:example:torch');
        respond(completion({
          role: 'assistant', content: null,
          tool_calls: [{ id: 'x2', type: 'function', function: { name: 'knowledge_read', arguments: JSON.stringify({ id: 'mc:example:torch', maxBytes: 1024 }) } }],
        }));
      } else {
        respond(completion({ role: 'assistant', content: 'Answered from declared knowledge.' }));
      }
    });
    cleanup.push(chat.close);
    const stateDir = tempDir('mc-knowledge-state-');
    const workspaceId = await createWorkspace(stateDir);
    const dir = tempDir('mc-knowledge-cfg-');
    const providerConfig = writeProviderConfig(dir, workspaceId, chat.url);
    const { configFile } = writeMcFixture(workspaceId, { namespace: 'example' });
    const server = await serve(stateDir, workspaceId, 'pair-code-mc', ['--provider-config', providerConfig, '--minecraft-knowledge-config', configFile]);
    cleanup.push(server.stop);
    const api = client(server.url, await pair(server.url, 'pair-code-mc'));
    const caps = (await api.get('/api/agent/v1/capabilities')).body.capabilities as Record<string, any>;
    // Counts cover exactly the visible authorized source: the unverified example source.
    expect(caps.knowledge.source).toMatchObject({ sourceCount: 1, unverifiedSourceCount: 1, namespace: 'example' });
    await api.command({ requestId: 'a0', command: 'session.open', payload: { sessionId: 'sess_mc' } });
    await api.command({ requestId: 'a1', command: 'goal.set', payload: { sessionId: 'sess_mc', goalId: 'goal_mc', text: 'Explain the torch example' } });
    const receipt = await api.command({ requestId: 'a2', command: 'message', payload: { sessionId: 'sess_mc', goalId: 'goal_mc', text: 'torch' } });
    expect(receipt.body.receipt).toMatchObject({ status: 'completed' });
    // Blob of everything the model actually received for this turn.
    const modelBytes = JSON.stringify(chat.requests.map(request => request.body));
    expect(modelBytes).toContain('mc:example:torch');
    expect(modelBytes).not.toMatch(/mc:example:torch"[^}]*"evidence":"verified"/);
    const search = toolResult(chat.requests[1]!);
    const items = search.items as Array<Record<string, unknown>>;
    const example = items.find(item => item.id === 'mc:example:torch')!;
    expect(example).toMatchObject({ evidence: 'unverified', knowledgeClass: 'example' });
    const readResults = (chat.requests[2]!.body.messages as Array<Record<string, unknown>>)
      .filter(message => message.role === 'tool')
      .map(message => JSON.parse(String(message.content)) as Record<string, unknown>);
    const exampleRead = readResults.filter(result => result.id === 'mc:example:torch').pop()!;
    expect(exampleRead).toMatchObject({ status: 'ok', evidence: 'unverified', knowledgeClass: 'example' });
    expect(String(exampleRead.citationId)).toMatch(/^k1_[a-f0-9]{16}$/);
    expect(String(example.citationId)).toMatch(/^k1_[a-f0-9]{16}$/);
    expect(example.evidence).not.toBe('verified');
  }, 90_000);

  it('keeps verified rule and candidate rule labels in production auto-injection', async () => {
    const chat = await startChat((_index, _request, respond) => respond(completion({ role: 'assistant', content: 'ok' })));
    cleanup.push(chat.close);
    const stateDir = tempDir('mc-knowledge-state-');
    const workspaceId = await createWorkspace(stateDir);
    const dir = tempDir('mc-knowledge-cfg-');
    const providerConfig = writeProviderConfig(dir, workspaceId, chat.url);
    const { configFile } = writeMcFixture(workspaceId, { autoInject: true, minScore: 1, injectMaxBytes: 4096 });
    const server = await serve(stateDir, workspaceId, 'pair-code-mc', ['--provider-config', providerConfig, '--minecraft-knowledge-config', configFile]);
    cleanup.push(server.stop);
    const api = client(server.url, await pair(server.url, 'pair-code-mc'));
    const caps = (await api.get('/api/agent/v1/capabilities')).body.capabilities as Record<string, any>;
    expect(caps.knowledge.source).toMatchObject({ sourceCount: 4, unverifiedSourceCount: 2 });
    await api.command({ requestId: 'j0', command: 'session.open', payload: { sessionId: 'sess_mc' } });
    await api.command({ requestId: 'j1', command: 'goal.set', payload: { sessionId: 'sess_mc', goalId: 'goal_mc', text: 'Summarize declared recipe knowledge' } });
    const receipt = await api.command({ requestId: 'j2', command: 'message', payload: { sessionId: 'sess_mc', goalId: 'goal_mc', text: 'recipe torch stone plank' } });
    expect(receipt.body.receipt).toMatchObject({ status: 'completed' });
    const payload = JSON.stringify(chat.requests[0]!.body);
    expect(payload).toContain('Declared local knowledge');
    expect(payload).toContain('class=rule; evidence=verified');
    expect(payload).toContain('class=rule; evidence=candidate-inherited-unverified');
    expect(payload).toContain('class=reference; evidence=unverified');
    expect(payload).toContain('class=reference; evidence=verified');
    expect(payload).not.toContain('class=reference; evidence=unverified; source=reference-file');
  }, 90_000);

  it('keeps an authorized example unverified in the production auto-injection text and citation', async () => {
    const chat = await startChat((_index, _request, respond) => respond(completion({ role: 'assistant', content: 'ok' })));
    cleanup.push(chat.close);
    const stateDir = tempDir('mc-knowledge-state-');
    const workspaceId = await createWorkspace(stateDir);
    const dir = tempDir('mc-knowledge-cfg-');
    const providerConfig = writeProviderConfig(dir, workspaceId, chat.url);
    const { configFile } = writeMcFixture(workspaceId, { namespace: 'example', autoInject: true, minScore: 1, injectMaxBytes: 4096 });
    const server = await serve(stateDir, workspaceId, 'pair-code-mc', ['--provider-config', providerConfig, '--minecraft-knowledge-config', configFile]);
    cleanup.push(server.stop);
    const api = client(server.url, await pair(server.url, 'pair-code-mc'));
    await api.command({ requestId: 'e0', command: 'session.open', payload: { sessionId: 'sess_mc' } });
    await api.command({ requestId: 'e1', command: 'goal.set', payload: { sessionId: 'sess_mc', goalId: 'goal_mc', text: 'Summarize the torch example' } });
    const receipt = await api.command({ requestId: 'e2', command: 'message', payload: { sessionId: 'sess_mc', goalId: 'goal_mc', text: 'torch example' } });
    expect(receipt.body.receipt).toMatchObject({ status: 'completed' });
    const payload = JSON.stringify(chat.requests[0]!.body);
    expect(payload).toContain('Declared local knowledge');
    expect(payload).toContain('class=example; evidence=unverified');
    expect(payload).not.toContain('class=example; evidence=verified');
    expect(payload).not.toMatch(/minecraft:torch[^]*?evidence=verified/);
  }, 90_000);

  it('keeps reference content unverified in search/read/citation and preserves the file-verified control', async () => {
    const chat = await startChat((index, request, respond) => {
      if (index === 0) {
        respond(completion({
          role: 'assistant', content: null,
          tool_calls: [{ id: 'g1', type: 'function', function: { name: 'knowledge_search', arguments: JSON.stringify({ query: 'guide' }) } }],
        }));
      } else if (index === 1) {
        expect(toolResult(request).items).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: 'mc:reference:guide', evidence: 'unverified', knowledgeClass: 'reference' }),
          expect.objectContaining({ id: 'mc:reference:file', evidence: 'verified', knowledgeClass: 'reference' }),
        ]));
        respond(completion({
          role: 'assistant', content: null,
          tool_calls: [
            { id: 'g2', type: 'function', function: { name: 'knowledge_read', arguments: JSON.stringify({ id: 'mc:reference:guide', maxBytes: 1024 }) } },
            { id: 'g3', type: 'function', function: { name: 'knowledge_read', arguments: JSON.stringify({ id: 'mc:reference:file', maxBytes: 1024 }) } },
          ],
        }));
      } else {
        respond(completion({ role: 'assistant', content: 'reference answer' }));
      }
    });
    cleanup.push(chat.close);
    const stateDir = tempDir('mc-knowledge-state-');
    const workspaceId = await createWorkspace(stateDir);
    const dir = tempDir('mc-knowledge-cfg-');
    const providerConfig = writeProviderConfig(dir, workspaceId, chat.url);
    const { configFile } = writeMcFixture(workspaceId);
    const server = await serve(stateDir, workspaceId, 'pair-code-mc', ['--provider-config', providerConfig, '--minecraft-knowledge-config', configFile]);
    cleanup.push(server.stop);
    const api = client(server.url, await pair(server.url, 'pair-code-mc'));
    await api.command({ requestId: 'g0', command: 'session.open', payload: { sessionId: 'sess_mc' } });
    await api.command({ requestId: 'q1', command: 'goal.set', payload: { sessionId: 'sess_mc', goalId: 'goal_mc', text: 'Explain reference guidance' } });
    const receipt = await api.command({ requestId: 'q2', command: 'message', payload: { sessionId: 'sess_mc', goalId: 'goal_mc', text: 'guide' } });
    expect(receipt.body.receipt).toMatchObject({ status: 'completed' });
    const reads = (chat.requests[2]!.body.messages as Array<Record<string, unknown>>)
      .filter(message => message.role === 'tool')
      .map(message => JSON.parse(String(message.content)) as Record<string, unknown>);
    const unverified = reads.find(result => result.id === 'mc:reference:guide')!;
    expect(unverified).toMatchObject({ status: 'ok', evidence: 'unverified', knowledgeClass: 'reference' });
    expect(String(unverified.citationId)).toMatch(/^k1_[a-f0-9]{16}$/);
    const verified = reads.find(result => result.id === 'mc:reference:file')!;
    expect(verified).toMatchObject({ status: 'ok', evidence: 'verified', knowledgeClass: 'reference' });
    const receivedTools = chat.requests.flatMap(request =>
      (request.body.messages as Array<Record<string, unknown>>)
        .filter(message => message.role === 'tool')
        .map(message => JSON.parse(String(message.content)) as Record<string, unknown>));
    const searchItems = receivedTools.flatMap(result => Array.isArray(result.items) ? result.items as Array<Record<string, unknown>> : []);
    const guidePayloads = [...receivedTools, ...searchItems].filter(result => result.id === 'mc:reference:guide');
    expect(guidePayloads.length).toBeGreaterThanOrEqual(2);
    for (const result of guidePayloads) {
      expect(result.evidence).toBe('unverified');
      expect(result.knowledgeClass).toBe('reference');
    }
  }, 90_000);

});
