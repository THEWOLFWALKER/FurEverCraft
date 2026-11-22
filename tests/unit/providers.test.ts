import { describe, expect, it, vi } from 'vitest';
import { FetchTransport, OpenAIProvider, openAIMessages, parseSSE, type HttpTransport, ProviderError, MAX_SSE_RECORD_BYTES, MAX_SSE_RESPONSE_BYTES } from '../../src/providers/openai/index.js';
import { AnthropicProvider, anthropicMessages } from '../../src/providers/anthropic/index.js';
import type { ModelMessage } from '../../src/providers/scripted/index.js';

async function collect(source: AsyncIterable<string | Uint8Array>) { const out: unknown[] = []; for await (const item of parseSSE(source)) out.push(item); return out; }
async function* chunks(values: Array<string | Uint8Array>) { for (const value of values) yield value; }
const transportResponse = { choices: [{ message: { content: 'ok', tool_calls: [] }, finish_reason: 'stop' }] };

describe('providers', () => {
  it('parses UTF-8 SSE records split across byte chunks', async () => {
    const bytes = new TextEncoder().encode('data: {"text":"雪"}\n\n');
    expect(await collect(chunks([bytes.slice(0, 10), bytes.slice(10, 12), bytes.slice(12)]))).toEqual([{ text: '雪' }]);
  });
  it('preserves SSE line boundaries when a CRLF is split across chunks', async () => {
    expect(await collect(chunks(['data: {"n":\r', '\ndata: 1}\r', '\n\r', '\n']))).toEqual([{ n: 1 }]);
  });
  it('maps generic tools to native OpenAI and Anthropic schemas', async () => {
    const calls: unknown[] = []; const transport: HttpTransport = { async post(url, body) { calls.push(body); return url.endsWith('/messages') ? { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' } : transportResponse; } };
    await new OpenAIProvider(transport, 'http://offline', 'model').complete([], [{ name: 'lookup', description: 'look up', parameters: { type: 'object', properties: { q: { type: 'string' } } } }]);
    await new AnthropicProvider(transport, 'http://offline', 'model').complete([{ role: 'system', content: 'rules' }, { role: 'user', content: 'hi' }], [{ name: 'lookup', description: 'look up', parameters: { type: 'object', properties: {} } }]);
    expect((calls[0] as any).tools[0]).toEqual({ type: 'function', function: { name: 'lookup', description: 'look up', parameters: { type: 'object', properties: { q: { type: 'string' } } } } });
    expect((calls[1] as any).tools[0]).toEqual({ name: 'lookup', description: 'look up', input_schema: { type: 'object', properties: {} } });
    expect((calls[1] as any).system).toBe('rules');
  });
  it('rejects real fetch unless the model network gate is explicitly enabled', async () => {
    const { FetchTransport } = await import('../../src/providers/openai/index.js');
    await expect(new FetchTransport().post('https://example.invalid', {}, {})).rejects.toThrow('model-network-disabled');
  });
  it('serializes canonical assistant calls and paired tool results', async () => {
    const calls: unknown[] = []; const transport: HttpTransport = { async post(_url, body) { calls.push(body); return { choices: [{ message: { content: null, tool_calls: [] }, finish_reason: 'stop' }] }; } };
    await new OpenAIProvider(transport, 'http://offline', 'model').complete([{ role: 'user', content: 'lookup' }, { role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'lookup', arguments: '{"q":"x"}' }] }, { role: 'tool', toolCallId: 'call-1', content: '{"ok":true}' }], []);
    expect((calls[0] as any).messages).toEqual([{ role: 'user', content: 'lookup' }, { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] }, { role: 'tool', tool_call_id: 'call-1', content: '{"ok":true}' }]);
  });
  it('serializes image references in provider-native formats and keeps system loss out of Anthropic messages', () => {
    const history: ModelMessage[] = [{ role: 'system', content: 'policy' }, { role: 'user', content: 'inspect', images: [{ type: 'image', ref: 'data:image/png;base64,iVBORw0KGgo=', mediaType: 'image/png' }] }];
    expect(anthropicMessages(history)).toEqual({ system: 'policy', messages: [{ role: 'user', content: [{ type: 'text', text: 'inspect' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }] }] });
    expect(openAIMessages(history)).toEqual([
      { role: 'system', content: 'policy' },
      { role: 'user', content: [{ type: 'text', text: 'inspect' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }] },
    ]);
  });
  it('rejects incomplete streams and half JSON tool arguments', async () => {
    const noDone: HttpTransport = { async post() { return {}; }, async postStream() { return chunks(['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n']); } };
    await expect(new OpenAIProvider(noDone, 'http://offline', 'model').stream([], [])).rejects.toThrow('provider-stream-truncated');
    const halfJson: HttpTransport = { async post() { return {}; }, async postStream() { return chunks(['data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c","function":{"name":"x","arguments":"{\\"a\\":"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n']); } };
    await expect(new OpenAIProvider(halfJson, 'http://offline', 'model').stream([], [])).rejects.toThrow('provider-incomplete-tool-json');
  });
  it('enforces SSE byte budgets', async () => {
    await expect(collect(chunks([`data: ${'x'.repeat(MAX_SSE_RECORD_BYTES)}\n\n`]))).rejects.toThrow('provider-sse-record-limit');
    await expect(collect(chunks(['x'.repeat(MAX_SSE_RESPONSE_BYTES + 1)]))).rejects.toThrow('provider-sse-response-limit');
    await expect(collect(chunks(['data: {"partial":true}']))).rejects.toThrow('provider-stream-truncated');
  });
  it('honors Retry-After and caps transient retries at two extra attempts', async () => {
    let attempts = 0; const waits: number[] = []; const transport: HttpTransport = { async post() { attempts++; const e = new ProviderError('busy', 429, 'test', true); (e as any).retryAfterMs = 1200; if (attempts < 4) throw e; return transportResponse; } };
    const provider = new OpenAIProvider(transport, 'http://offline', 'model', undefined, { sleep: async ms => { waits.push(ms); } });
    await expect(provider.complete([], [])).rejects.toThrow('busy'); expect(attempts).toBe(3); expect(waits).toEqual([1200, 1200]);
  });
  it('retries transient HTTP errors at most twice without SDK retry behavior', async () => {
    let attempts = 0; const transport: HttpTransport = { async post() { attempts++; if (attempts < 3) throw new ProviderError('busy', 503, 'test', true); return transportResponse; } };
    const provider = new OpenAIProvider(transport, 'http://offline', 'model', undefined, { sleep: async () => {} });
    await provider.complete([], []); expect(attempts).toBe(3);
  });
  it('includes queue wait in the deadline without canceling another provider', async () => {
    const { ProviderRequestRunner, SharedProviderRuntime } = await import('../../src/providers/shared.js');
    const shared = new SharedProviderRuntime({ maxConcurrent: 1 });
    const first = new ProviderRequestRunner({ shared });
    const waiting = new ProviderRequestRunner({ shared, timeoutMs: 15 });
    let finish!: (value: number) => void;
    const active = first.run(() => new Promise<number>(resolve => { finish = resolve; }));
    let invoked = false;
    await expect(waiting.run(async () => { invoked = true; })).rejects.toThrow('provider-request-deadline');
    expect(invoked).toBe(false);
    expect(shared.queued).toBe(0);
    finish(42);
    await expect(active).resolves.toBe(42);
  });
  it('cancellation fences an in-flight completion', async () => {
    let finish!: (value: unknown) => void; const transport: HttpTransport = { post() { return new Promise(resolve => { finish = resolve; }); } };
    const provider = new OpenAIProvider(transport, 'http://offline', 'model'); const request = provider.complete([], []); provider.cancel(); finish(transportResponse);
    await expect(request).rejects.toThrow();
  });
  it('pairs interleaved streamed tool fragments and reports provider stream errors', async () => {
    const transport: HttpTransport = { async post() { return {}; }, async postStream() { return chunks(['data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"one","arguments":"{\\"x\\":"}}]}}]}\n\n','data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"b","function":{"name":"two","arguments":"{}"}}]}}]}\n\n','data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]},"finish_reason":"tool_calls"}]}\n\n','data: [DONE]\n\n']); } };
    const result = await new OpenAIProvider(transport, 'http://offline', 'model').stream([], []); expect(result.toolCalls).toEqual([{ id: 'a', name: 'one', arguments: '{"x":1}' }, { id: 'b', name: 'two', arguments: '{}' }]);
    const failing: HttpTransport = { async post() { return {}; }, async postStream() { return chunks(['data: {"type":"error","error":{"message":"bad"}}\n\n','event: message_stop\ndata: {"type":"message_stop"}\n\n']); } };
    await expect(new AnthropicProvider(failing, 'http://offline', 'model').stream([], [])).rejects.toThrow('bad');
  });
});

it('rejects a user message inserted between a tool call and its results', async () => {
  const { openAIMessages } = await import('../../src/providers/canonical.js');
  const assistant: ModelMessage = { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'lookup', arguments: '{}' }] };
  const result: ModelMessage = { role: 'tool', toolCallId: 't1', content: '{}' };
  expect(() => anthropicMessages([assistant, { role: 'user', content: 'interrupt' }, result])).toThrow('provider-tool-results-must-follow-call');
  expect(() => openAIMessages([assistant])).toThrow('provider-incomplete-tool-history');
});

describe('documented streaming response contracts', () => {
  const sse = (...events: unknown[]) => chunks(events.map(event => `data: ${event === '[DONE]' ? event : JSON.stringify(event)}\n\n`));

  it('accepts OpenAI null usage on ordinary chunks and reads the final empty-choices usage chunk', async () => {
    const transport: HttpTransport = {
      async post() { throw new Error('unexpected non-streaming request'); },
      async postStream(url, body) {
        expect(url).toBe('https://api.openai.com/v1/chat/completions');
        expect(body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
        return sse(
          { choices: [{ index: 0, delta: { role: 'assistant', content: 'ready' }, finish_reason: null }], usage: null },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: null },
          { choices: [], usage: { prompt_tokens: 12, completion_tokens: 3 } },
          '[DONE]',
        );
      },
    };
    await expect(new OpenAIProvider(transport, 'https://api.openai.com/v1', 'fixture-model').stream([], []))
      .resolves.toMatchObject({ text: 'ready', usage: { inputTokens: 12, outputTokens: 3 } });
  });

  it.each([true, false])('requires Anthropic to close each tool block (closed=%s)', async (closed) => {
    const transport: HttpTransport = {
      async post() { throw new Error('unexpected non-streaming request'); },
      async postStream(url, body, headers) {
        expect(url).toBe('https://api.anthropic.com/v1/messages');
        expect(body).toMatchObject({ stream: true, max_tokens: 4096 });
        expect(headers['anthropic-version']).toBe('2023-06-01');
        return sse(
          { type: 'message_start', message: { usage: { input_tokens: 17, output_tokens: 0 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_fixture', name: 'lookup', input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"target":"stone"}' } },
          ...(closed ? [{ type: 'content_block_stop', index: 0 }] : []),
          { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 6 } },
          { type: 'message_stop' },
        );
      },
    };
    const response = new AnthropicProvider(transport, 'https://api.anthropic.com/v1', 'fixture-model').stream([{ role: 'user', content: 'inspect' }], []);
    if (closed) {
      await expect(response).resolves.toMatchObject({
        toolCalls: [{ id: 'toolu_fixture', name: 'lookup', arguments: '{"target":"stone"}' }],
        usage: { inputTokens: 17, outputTokens: 6 },
      });
    } else {
      await expect(response).rejects.toThrow('provider-stream-truncated');
    }
  });
});

it('retries an Undici socket error once within the runner budget but does not retry TLS failures', async () => {
  const socketError = new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } });
  const certificateError = new TypeError('fetch failed', { cause: { code: 'CERT_HAS_EXPIRED' } });
  const fetchMock = vi.fn<typeof fetch>()
    .mockRejectedValueOnce(socketError)
    .mockImplementationOnce(async () => Response.json(transportResponse))
    .mockRejectedValueOnce(certificateError);
  vi.stubGlobal('fetch', fetchMock);
  try {
    const provider = new OpenAIProvider(new FetchTransport({ allowModelNetwork: true }), 'https://api.openai.com/v1', 'fixture-model', undefined, {
      maxRetriesPerRequest: 1,
      sleep: async () => undefined,
    });
    await expect(provider.complete([], [])).resolves.toMatchObject({ text: 'ok' });
    await expect(provider.complete([], [])).rejects.toBe(certificateError);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.every(([, init]) => init?.redirect === 'error')).toBe(true);
  } finally { vi.unstubAllGlobals(); }
});
