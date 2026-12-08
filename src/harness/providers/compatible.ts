import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { openAIMessages } from '../../providers/canonical.js';
import type { ModelMessage, ModelResponse, ToolCall } from '../../providers/scripted/index.js';
import { utf8Bytes } from '../../providers/shared.js';
import { HarnessError, type HarnessErrorCode } from '../ports.js';
import { canonicalJson } from '../storage/operations.js';

export const PROVIDER_CATEGORIES = ['goal', 'message', 'history', 'status', 'knowledge'] as const;

const GrantSchema = z.object({
  grantId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
  workspaceId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128),
  endpoint: z.string().min(1),
  model: z.string().min(1).max(256),
  dataCategories: z.array(z.enum(PROVIDER_CATEGORIES)).min(1),
  maxRequests: z.number().int().min(1).max(1_000_000),
  expiresAt: z.string().min(1),
}).strict();

const KnowledgeEmbeddingSchema = z.object({
  kind: z.literal('loopback-http'),
  baseURL: z.string().min(1).max(512),
  providerId: z.string().min(1).max(128).optional(),
  modelId: z.string().min(1).max(128),
  modelVersion: z.string().min(1).max(128),
  dimension: z.number().int().min(1).max(4096),
  normalizerVersion: z.string().min(1).max(128).optional(),
  timeoutMs: z.number().int().min(100).max(30_000).optional(),
  license: z.object({
    basis: z.string().min(1).max(200),
    redistribution: z.literal('local-only'),
  }).strict(),
}).strict();

const KnowledgeSchema = z.object({
  enabled: z.boolean(),
  autoInject: z.boolean(),
  indexRef: z.string().min(1).max(1024),
  version: z.string().min(1).max(64),
  namespace: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/),
  maxResults: z.number().int().min(1).max(10).optional(),
  maxInjectBytes: z.number().int().min(0).max(16 * 1024).optional(),
  maxInjectTokens: z.number().int().min(0).max(4096).optional(),
  minScore: z.number().min(0).max(1000).optional(),
  maxReadBytes: z.number().int().min(4).max(8192).optional(),
  /** Defaults to lexical-only; semantic modes are an explicit independent opt-in. */
  retrieval: z.enum(['lexical', 'hybrid', 'vector']).optional(),
  fallback: z.enum(['none', 'lexical']).optional(),
  embedding: KnowledgeEmbeddingSchema.optional(),
  vectorIndexRef: z.string().min(1).max(1024).optional(),
  buildVectorIndex: z.boolean().optional(),
  minSemanticScore: z.number().min(0).max(1).optional(),
}).strict();

const ConfigSchema = z.object({
  baseURL: z.string().min(1),
  model: z.string().min(1).max(256),
  keyRef: z.string().min(1),
  allowModelNetwork: z.boolean(),
  disclosureGrant: GrantSchema,
  knowledge: KnowledgeSchema.optional(),
}).strict();

export type DisclosureGrant = z.infer<typeof GrantSchema>;
export type ProviderFileConfig = z.infer<typeof ConfigSchema>;
export type ProviderKnowledgeConfig = z.infer<typeof KnowledgeSchema>;

/** Trusted-host knowledge wiring resolved from the local config file (never from HTTP/model). */
export type LoadedKnowledgeConfig = {
  readonly enabled: boolean;
  readonly autoInject: boolean;
  readonly indexPath: string;
  readonly version: string;
  readonly namespace: string;
  readonly maxResults?: number;
  readonly maxInjectBytes?: number;
  readonly maxInjectTokens?: number;
  readonly minScore?: number;
  readonly maxReadBytes?: number;
  readonly retrieval: 'lexical' | 'hybrid' | 'vector';
  readonly fallback: 'none' | 'lexical';
  readonly embedding?: {
    readonly kind: 'loopback-http';
    readonly baseURL: string;
    readonly providerId: string;
    readonly modelId: string;
    readonly modelVersion: string;
    readonly dimension: number;
    readonly normalizerVersion: string;
    readonly timeoutMs: number;
    readonly license: { readonly basis: string; readonly redistribution: 'local-only' };
  };
  readonly vectorIndexPath?: string;
  readonly buildVectorIndex: boolean;
  readonly minSemanticScore?: number;
};

export type LoadedProviderConfig = {
  readonly baseURL: string;
  readonly model: string;
  readonly allowModelNetwork: boolean;
  readonly disclosureGrant: DisclosureGrant;
  readonly grantSemanticHash: string;
  readonly apiKey: string;
  readonly knowledge?: LoadedKnowledgeConfig;
};

/** Durable, owner-conditioned dispatch budget. Production wires this to HarnessStore. */
export type GrantBudget = {
  reserveGrant(input: {
    grantId: string; semanticHash: string; workspaceId: string; sessionId: string; bootId: string;
  }): { ok: true; used: number; remaining: number } | { ok: false; code: HarnessErrorCode };
  grantUsage(grantId: string, semanticHash: string): { used: number; maxRequests: number } | undefined;
};

/** Stable identity of the signed grant semantics; key material and JSON order are excluded. */
export function grantSemanticHash(grant: DisclosureGrant): string {
  return createHash('sha256').update(canonicalJson({
    workspaceId: grant.workspaceId,
    sessionId: grant.sessionId,
    endpoint: grant.endpoint,
    model: grant.model,
    dataCategories: [...grant.dataCategories].sort(),
    maxRequests: grant.maxRequests,
    expiresAt: grant.expiresAt,
  })).digest('hex');
}

/** Trusted local file only: no HTTP/model input can set endpoint, key or grant. */
export function loadProviderConfig(file: string): LoadedProviderConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new HarnessError('provider-config-invalid');
  }
  const result = ConfigSchema.safeParse(parsed);
  if (!result.success) throw new HarnessError('provider-config-invalid');
  const config = result.data;
  const normalized = normalizeEndpoint(config.baseURL);
  if (!normalized) throw new HarnessError('provider-config-invalid');
  if (normalizeEndpoint(config.disclosureGrant.endpoint) !== normalized) throw new HarnessError('provider-config-invalid');
  if (config.disclosureGrant.model !== config.model) throw new HarnessError('provider-config-invalid');
  let key: string;
  try {
    const keyPath = isAbsolute(config.keyRef) ? config.keyRef : resolve(dirname(file), config.keyRef);
    key = readFileSync(keyPath, 'utf8').trim();
  } catch {
    throw new HarnessError('provider-config-invalid');
  }
  if (!key || /[\r\n\u0000]/.test(key)) throw new HarnessError('provider-config-invalid');
  const disclosureGrant = { ...config.disclosureGrant, endpoint: normalized };
  const knowledge = config.knowledge === undefined ? undefined : {
    enabled: config.knowledge.enabled,
    autoInject: config.knowledge.autoInject,
    indexPath: isAbsolute(config.knowledge.indexRef)
      ? config.knowledge.indexRef
      : resolve(dirname(file), config.knowledge.indexRef),
    version: config.knowledge.version,
    namespace: config.knowledge.namespace,
    ...(config.knowledge.maxResults !== undefined ? { maxResults: config.knowledge.maxResults } : {}),
    ...(config.knowledge.maxInjectBytes !== undefined ? { maxInjectBytes: config.knowledge.maxInjectBytes } : {}),
    ...(config.knowledge.maxInjectTokens !== undefined ? { maxInjectTokens: config.knowledge.maxInjectTokens } : {}),
    ...(config.knowledge.minScore !== undefined ? { minScore: config.knowledge.minScore } : {}),
    ...(config.knowledge.maxReadBytes !== undefined ? { maxReadBytes: config.knowledge.maxReadBytes } : {}),
    retrieval: config.knowledge.retrieval ?? 'lexical',
    fallback: config.knowledge.fallback ?? 'none',
    ...(config.knowledge.embedding !== undefined ? {
      embedding: {
        kind: 'loopback-http' as const,
        baseURL: config.knowledge.embedding.baseURL.replace(/\/+$/, ''),
        providerId: config.knowledge.embedding.providerId ?? 'loopback-http',
        modelId: config.knowledge.embedding.modelId,
        modelVersion: config.knowledge.embedding.modelVersion,
        dimension: config.knowledge.embedding.dimension,
        normalizerVersion: config.knowledge.embedding.normalizerVersion ?? 'v1',
        timeoutMs: config.knowledge.embedding.timeoutMs ?? 5000,
        license: config.knowledge.embedding.license,
      },
    } : {}),
    ...(config.knowledge.vectorIndexRef !== undefined ? {
      vectorIndexPath: isAbsolute(config.knowledge.vectorIndexRef) ? config.knowledge.vectorIndexRef : resolve(dirname(file), config.knowledge.vectorIndexRef),
    } : {}),
    buildVectorIndex: config.knowledge.buildVectorIndex === true,
    ...(config.knowledge.minSemanticScore !== undefined ? { minSemanticScore: config.knowledge.minSemanticScore } : {}),
  };
  if (knowledge) {
    if (knowledge.retrieval !== 'lexical') {
      if (!knowledge.embedding) throw new HarnessError('provider-config-invalid');
      if (!knowledge.vectorIndexPath && !knowledge.buildVectorIndex) throw new HarnessError('provider-config-invalid');
    }
    if (knowledge.vectorIndexPath !== undefined && knowledge.buildVectorIndex) throw new HarnessError('provider-config-invalid');
  }
  return {
    baseURL: normalized,
    model: config.model,
    allowModelNetwork: config.allowModelNetwork,
    disclosureGrant,
    grantSemanticHash: grantSemanticHash(disclosureGrant),
    apiKey: key,
    ...(knowledge !== undefined ? { knowledge } : {}),
  };
}

const NUMERIC_LOOPBACK = new Set(['127.0.0.1', '[::1]', '::1']);

function normalizeEndpoint(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    // Production endpoints must be TLS; plaintext is only an explicit numeric-loopback test path.
    if (url.protocol === 'http:' && !NUMERIC_LOOPBACK.has(url.hostname)) return undefined;
    if (url.username || url.password || url.search || url.hash) return undefined;
    url.pathname = url.pathname.replace(/\/+$/, '');
    return url.toString().replace(/\/$/, '');
  } catch { return undefined; }
}

export type TransportRequest = {
  url: string;
  body: unknown;
  headers: Record<string, string>;
  signal?: AbortSignal;
};
export type TransportResponse = { status: number; bodyText: string; url?: string };
export type ProviderTransport = (request: TransportRequest) => Promise<TransportResponse>;

const MAX_RESPONSE_BYTES = 1024 * 1024;

const defaultTransport: ProviderTransport = async ({ url, body, headers, signal }) => {
  const response = await fetch(url, {
    method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual', signal,
  });
  if (response.type === 'opaqueredirect' || response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new HarnessError('model-redirect-refused', 403);
  }
  if (!response.body) return { status: response.status, bodyText: '', url: response.url };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    bytes += next.value.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new HarnessError('model-invalid-response', 502);
    }
    text += decoder.decode(next.value, { stream: true });
  }
  text += decoder.decode();
  return { status: response.status, bodyText: text, url: response.url };
};

export type CompletionRequest = {
  workspaceId: string;
  sessionId: string;
  messages: ModelMessage[];
  tools: readonly unknown[];
  /** Categories of data actually assembled into this request. */
  dataCategories: readonly (typeof PROVIDER_CATEGORIES)[number][];
  signal?: AbortSignal;
};

/**
 * OpenAI-compatible Chat Completions client for the independent harness.
 *
 * The grant is re-checked before *every* attempt, including retries. Authorization is
 * enforced before any transport call, so a missing/expired/out-of-scope grant produces zero
 * network requests. The key is only placed in the authorization header of the one configured
 * URL; redirects are never followed and provider error bodies are never surfaced.
 */
export class CompatibleProvider {
  readonly #transport: ProviderTransport;
  readonly #now: () => number;
  readonly #deadlineMs: number;
  readonly #budget: GrantBudget;
  readonly #bootId: string;

  constructor(
    private readonly config: LoadedProviderConfig,
    options: { budget: GrantBudget; bootId: string; transport?: ProviderTransport; now?: () => number; deadlineMs?: number },
  ) {
    this.#transport = options.transport ?? defaultTransport;
    this.#now = options.now ?? Date.now;
    this.#deadlineMs = options.deadlineMs ?? 30_000;
    this.#budget = options.budget;
    this.#bootId = options.bootId;
  }

  get model() { return this.config.model; }
  get endpoint() { return this.config.baseURL; }
  /** Categories actually authorized by the trusted grant; disclosure is re-checked per attempt. */
  get categories(): readonly (typeof PROVIDER_CATEGORIES)[number][] { return this.config.disclosureGrant.dataCategories; }
  get requestsUsed() { return this.#budget.grantUsage(this.config.disclosureGrant.grantId, this.config.grantSemanticHash)?.used ?? 0; }
  get grantsRemaining() {
    const usage = this.#budget.grantUsage(this.config.disclosureGrant.grantId, this.config.grantSemanticHash);
    return usage ? Math.max(0, usage.maxRequests - usage.used) : 0;
  }

  /** Metadata-only identity used to bind the durable budget; no key/prompt. */
  grantRecord() {
    const grant = this.config.disclosureGrant;
    return {
      grantId: grant.grantId, workspaceId: grant.workspaceId, sessionId: grant.sessionId,
      endpoint: grant.endpoint, model: grant.model,
      categories: [...grant.dataCategories].sort(), maxRequests: grant.maxRequests,
      expiresAt: grant.expiresAt, semanticHash: this.config.grantSemanticHash,
    };
  }

  capabilities(workspaceId: string, sessionId: string) {
    return {
      configured: true,
      model: this.config.model,
      endpointHost: safeHost(this.config.baseURL),
      networkAllowed: this.config.allowModelNetwork,
      grant: {
        workspaceBound: this.config.disclosureGrant.workspaceId === workspaceId,
        sessionBound: this.config.disclosureGrant.sessionId === sessionId,
        expiresAt: this.config.disclosureGrant.expiresAt,
        remainingRequests: this.grantsRemaining,
        grantId: this.config.disclosureGrant.grantId,
      },
    };
  }

  async complete(request: CompletionRequest): Promise<ModelResponse> {
    const body = {
      model: this.config.model,
      messages: openAIMessages(request.messages),
      tools: request.tools.map((tool: unknown) => {
        const record = tool as { name?: unknown; description?: unknown; parameters?: unknown };
        return {
          type: 'function',
          function: {
            name: String(record.name ?? ''),
            description: String(record.description ?? ''),
            parameters: record.parameters ?? { type: 'object', properties: {}, additionalProperties: false },
          },
        };
      }),
    };
    if (utf8Bytes(JSON.stringify(body)) > 256 * 1024) throw new HarnessError('model-request-budget');
    this.#authorize(request.workspaceId, request.sessionId, request.dataCategories);
    const reserved = this.#budget.reserveGrant({
      grantId: this.config.disclosureGrant.grantId, semanticHash: this.config.grantSemanticHash,
      workspaceId: request.workspaceId, sessionId: request.sessionId, bootId: this.#bootId,
    });
    if (!reserved.ok) throw new HarnessError(reserved.code, reserved.code === 'workspace-owned' ? 409 : 403);

    const url = `${this.config.baseURL}/chat/completions`;
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${this.config.apiKey}`,
    };
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    if (request.signal?.aborted) controller.abort();
    else request.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.#deadlineMs);
    timer.unref?.();
    let response: TransportResponse;
    try {
      response = await this.#transport({ url, body, headers, signal: controller.signal });
    } catch (error) {
      if (timedOut) throw new HarnessError('model-deadline', 504);
      if (error instanceof HarnessError) throw error;
      throw new HarnessError(error instanceof Error && error.name === 'AbortError' ? 'model-deadline' : 'model-http-error', 502);
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
    }
    if (response.url) {
      try {
        const actual = new URL(response.url);
        if (actual.origin !== new URL(url).origin || actual.pathname !== new URL(url).pathname) {
          throw new HarnessError('model-redirect-refused', 403);
        }
      } catch (error) {
        if (error instanceof HarnessError) throw error;
        throw new HarnessError('model-invalid-response', 502);
      }
    }
    if (response.status < 200 || response.status >= 300) throw new HarnessError('model-http-error', 502);
    return parseCompletion(response.bodyText);
  }

  #authorize(workspaceId: string, sessionId: string, categories: readonly string[]): void {
    const grant = this.config.disclosureGrant;
    if (!this.config.allowModelNetwork) throw new HarnessError('model-network-disabled', 403);
    if (!grant) throw new HarnessError('model-grant-missing', 403);
    if (grant.workspaceId !== workspaceId || grant.sessionId !== sessionId) throw new HarnessError('model-grant-scope', 403);
    const expires = Date.parse(grant.expiresAt);
    if (!Number.isFinite(expires) || expires <= this.#now()) throw new HarnessError('model-grant-expired', 403);
    for (const category of categories) {
      if (!grant.dataCategories.includes(category as typeof PROVIDER_CATEGORIES[number])) throw new HarnessError('model-grant-categories', 403);
    }
  }
}

function safeHost(endpoint: string): string {
  try { return new URL(endpoint).host; } catch { return 'invalid'; }
}

function parseCompletion(bodyText: string): ModelResponse {
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch { throw new HarnessError('model-invalid-response', 502); }
  if (!parsed || typeof parsed !== 'object') throw new HarnessError('model-invalid-response', 502);
  const record = parsed as { choices?: unknown };
  if (!Array.isArray(record.choices) || !record.choices.length) throw new HarnessError('model-invalid-response', 502);
  const choice = record.choices[0] as { message?: unknown; finish_reason?: unknown };
  if (!choice || typeof choice !== 'object' || !choice.message || typeof choice.message !== 'object') {
    throw new HarnessError('model-invalid-response', 502);
  }
  const message = choice.message as { content?: unknown; tool_calls?: unknown };
  const calls: ToolCall[] = [];
  if (message.tool_calls !== undefined) {
    if (!Array.isArray(message.tool_calls)) throw new HarnessError('model-invalid-response', 502);
    for (const entry of message.tool_calls) {
      if (!entry || typeof entry !== 'object') throw new HarnessError('model-invalid-response', 502);
      const call = entry as { id?: unknown; function?: unknown };
      if (typeof call.id !== 'string' || !call.id || typeof call.function !== 'object' || call.function === null) {
        throw new HarnessError('model-invalid-response', 502);
      }
      const fn = call.function as { name?: unknown; arguments?: unknown };
      if (typeof fn.name !== 'string' || !fn.name) throw new HarnessError('model-invalid-response', 502);
      const args = typeof fn.arguments === 'string' ? fn.arguments : '{}';
      let parsedArgs: unknown;
      try { parsedArgs = JSON.parse(args || '{}'); } catch { throw new HarnessError('model-invalid-response', 502); }
      if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) throw new HarnessError('model-invalid-response', 502);
      calls.push({ id: call.id, name: fn.name, arguments: args });
    }
  }
  if (choice.finish_reason === 'length') throw new HarnessError('model-response-truncated', 502);
  if (calls.length === 0 && message.content !== null && message.content !== undefined && typeof message.content !== 'string') {
    throw new HarnessError('model-invalid-response', 502);
  }
  const text = typeof message.content === 'string' ? message.content : '';
  if (!calls.length) return { text, stopReason: 'stop' };
  return { text: text || undefined, toolCalls: calls, stopReason: 'tool_calls' };
}
