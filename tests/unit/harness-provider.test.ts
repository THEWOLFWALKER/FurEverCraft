import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CompatibleProvider, grantSemanticHash, loadProviderConfig, type GrantBudget, type LoadedProviderConfig, type ProviderTransport, type TransportResponse } from '../../src/harness/providers/compatible.js';
import type { ModelMessage } from '../../src/providers/scripted/index.js';
import { tempDir } from '../harness/helpers.js';

const future = new Date(Date.now() + 60_000).toISOString();
const makeConfig = (overrides: Partial<LoadedProviderConfig> = {}, grant: Record<string, unknown> = {}): LoadedProviderConfig => {
  const disclosureGrant = {
    grantId: 'grant_unit_1',
    workspaceId: 'ws_unit', sessionId: 'sess_unit', endpoint: 'http://127.0.0.1:9/v1', model: 'fixture-model',
    dataCategories: ['goal', 'message', 'history', 'status'], maxRequests: 1, expiresAt: future, ...grant,
  } as LoadedProviderConfig['disclosureGrant'];
  return {
    baseURL: 'http://127.0.0.1:9/v1',
    model: 'fixture-model',
    allowModelNetwork: true,
    apiKey: 'sk-unit-sentinel',
    disclosureGrant,
    grantSemanticHash: grantSemanticHash(disclosureGrant),
    ...overrides,
  };
};
const config = makeConfig;

function memoryBudget(max: number): GrantBudget {
  let used = 0;
  return {
    reserveGrant: ({ semanticHash }) => {
      void semanticHash;
      if (used >= max) return { ok: false, code: 'model-grant-budget' };
      used += 1;
      return { ok: true, used, remaining: max - used };
    },
    grantUsage: () => ({ used, maxRequests: max }),
  };
}

type ProviderOptions = { transport?: ProviderTransport; now?: () => number; deadlineMs?: number };
const providerFor = (loaded: LoadedProviderConfig, options: ProviderOptions = {}) =>
  new CompatibleProvider(loaded, { budget: memoryBudget(loaded.disclosureGrant.maxRequests), bootId: 'boot_unit', ...options });

const request = (messages: ModelMessage[] = [{ role: 'user', content: 'hello' }], dataCategories: Array<'goal' | 'message' | 'history' | 'status'> = ['goal', 'message']) => ({
  workspaceId: 'ws_unit', sessionId: 'sess_unit', messages, tools: [], dataCategories,
});

const ok: TransportResponse = {
  status: 200,
  bodyText: JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }),
};

describe('compatible provider grant and budget gates', () => {
  it('fails before transport for expired, out-of-scope, category and network grants', async () => {
    const calls = vi.fn(async () => ok);
    const cases = [
      { config: config({ allowModelNetwork: false }), code: 'model-network-disabled' },
      { config: config({}, { expiresAt: new Date(Date.now() - 1_000).toISOString() }), code: 'model-grant-expired' },
      { config: config({}, { workspaceId: 'ws_other' }), code: 'model-grant-scope' },
      { config: config({}, { sessionId: 'sess_other' }), code: 'model-grant-scope' },
      { config: config({}, { dataCategories: ['goal'] }), code: 'model-grant-categories' },
    ];
    for (const entry of cases) {
      const provider = providerFor(entry.config, { transport: calls });
      await expect(provider.complete(request())).rejects.toMatchObject({ code: entry.code });
    }
    expect(calls).not.toHaveBeenCalled();
  });

  it('rejects an oversized history before transport and enforces the request budget on each attempt', async () => {
    const calls = vi.fn(async () => ok);
    const provider = providerFor(config(), { transport: calls });
    await expect(provider.complete(request([{ role: 'user', content: 'x'.repeat(300 * 1024) }])))
      .rejects.toMatchObject({ code: 'model-request-budget' });
    expect(calls).not.toHaveBeenCalled();

    await expect(provider.complete(request())).resolves.toMatchObject({ text: 'ok', stopReason: 'stop' });
    expect(calls).toHaveBeenCalledTimes(1);
    await expect(provider.complete(request())).rejects.toMatchObject({ code: 'model-grant-budget' });
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it('keeps the key out of the body and URL and never echoes a provider error body', async () => {
    const seen: Array<{ url: string; body: string; authorization: string | undefined }> = [];
    const provider = providerFor(config({}, { maxRequests: 10 }), {
      transport: async ({ url, body, headers }) => {
        seen.push({ url, body: JSON.stringify(body), authorization: headers.authorization });
        return { status: 500, bodyText: 'PROVIDER_RAW_SENTINEL' };
      },
    });
    await expect(provider.complete(request())).rejects.toMatchObject({ code: 'model-http-error' });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('http://127.0.0.1:9/v1/chat/completions');
    expect(seen[0]!.authorization).toBe('Bearer sk-unit-sentinel');
    expect(seen[0]!.body).not.toContain('sk-unit-sentinel');
    expect(seen[0]!.url).not.toContain('sk-unit-sentinel');
    try { await provider.complete(request()); } catch (error) {
      expect(String(error)).not.toContain('PROVIDER_RAW_SENTINEL');
      expect(JSON.stringify(error)).not.toContain('PROVIDER_RAW_SENTINEL');
    }
  });

  it('does not refund a reserved request when transport fails or is ambiguous', async () => {
    const calls = vi.fn(async () => ({ status: 500, bodyText: 'failed' }));
    const provider = providerFor(config({}, { maxRequests: 1 }), { transport: calls });
    await expect(provider.complete(request())).rejects.toMatchObject({ code: 'model-http-error' });
    expect(calls).toHaveBeenCalledTimes(1);
    await expect(provider.complete(request())).rejects.toMatchObject({ code: 'model-grant-budget' });
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it('loads only TLS production endpoints or explicit numeric loopback HTTP', () => {
    const dir = tempDir('harness-provider-config-');
    writeFileSync(join(dir, 'key.txt'), 'sk-config\n', { mode: 0o600 });
    const write = (endpoint: string) => {
      const file = join(dir, `${Buffer.from(endpoint).toString('hex').slice(0, 12)}.json`);
      writeFileSync(file, JSON.stringify({
        baseURL: endpoint, model: 'm', keyRef: 'key.txt', allowModelNetwork: true,
        disclosureGrant: { grantId: 'grant_config_1', workspaceId: 'ws_x', sessionId: 'sess_x', endpoint, model: 'm', dataCategories: ['goal', 'message'], maxRequests: 1, expiresAt: future },
      }), { mode: 0o600 });
      return file;
    };
    expect(() => loadProviderConfig(write('http://example.com/v1'))).toThrowError(expect.objectContaining({ code: 'provider-config-invalid' }));
    expect(() => loadProviderConfig(write('http://localhost:1234/v1'))).toThrowError(expect.objectContaining({ code: 'provider-config-invalid' }));
    expect(loadProviderConfig(write('http://127.0.0.1:1234/v1')).baseURL).toBe('http://127.0.0.1:1234/v1');
    expect(loadProviderConfig(write('https://models.example.com/v1')).baseURL).toBe('https://models.example.com/v1');
  });

  it('enforces a request deadline as a fixed code', async () => {
    const provider = providerFor(config({}, { maxRequests: 5 }), {
      deadlineMs: 25,
      transport: async ({ signal }) => new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      }),
    });
    await expect(provider.complete(request())).rejects.toMatchObject({ code: 'model-deadline' });
  });
});
