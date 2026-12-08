import {
  EmbeddingError,
  validateEmbeddingFingerprint,
  validateEmbeddingVector,
  type EmbeddingFingerprint,
  type EmbeddingProviderPort,
} from '../core/embeddings.js';

/**
 * Operator-configured local embedding backend (rev20 R3).
 *
 * Only a numeric-loopback HTTP endpoint is accepted; the harness never discovers, downloads,
 * installs or calls a remote model. The operator states the model identity, dimension and the
 * local-only license basis. Contract tests may use a loopback server, but that is a wiring test,
 * not evidence of semantic quality for any particular model.
 */

export type LocalEmbeddingConfig = {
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

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const NUMERIC_LOOPBACK = new Set(['127.0.0.1', '[::1]', '::1']);

export function normalizeLocalEmbeddingEndpoint(baseURL: string): string | undefined {
  try {
    const url = new URL(baseURL);
    if (url.protocol !== 'http:') return undefined;
    if (!NUMERIC_LOOPBACK.has(url.hostname)) return undefined;
    if (url.username || url.password || url.search || url.hash) return undefined;
    return url.toString().replace(/\/+$/, '');
  } catch { return undefined; }
}

export class LocalLoopbackEmbeddingProvider implements EmbeddingProviderPort {
  readonly #config: LocalEmbeddingConfig;
  readonly #endpoint: string;

  constructor(config: LocalEmbeddingConfig) {
    const endpoint = normalizeLocalEmbeddingEndpoint(config.baseURL);
    if (!endpoint) throw new EmbeddingError('embedding/unavailable');
    if (!config.providerId || !config.modelId || !config.modelVersion || !config.normalizerVersion) throw new EmbeddingError('embedding/fingerprint-invalid');
    if (!config.license?.basis || config.license.redistribution !== 'local-only') throw new EmbeddingError('embedding/unavailable');
    this.#config = config;
    this.#endpoint = `${endpoint}/embeddings`;
    validateEmbeddingFingerprint(config);
  }

  fingerprint(): EmbeddingFingerprint {
    return {
      providerId: this.#config.providerId,
      modelId: this.#config.modelId,
      modelVersion: this.#config.modelVersion,
      dimension: this.#config.dimension,
      normalizerVersion: this.#config.normalizerVersion,
    };
  }

  async embed(texts: readonly string[], options: { readonly signal?: AbortSignal } = {}): Promise<readonly number[][]> {
    if (!Array.isArray(texts) || texts.length === 0 || texts.length > 64) throw new EmbeddingError('embedding/batch-too-large');
    if (texts.some(text => typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 8 * 1024)) throw new EmbeddingError('embedding/batch-too-large');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#config.timeoutMs);
    if (options.signal?.aborted) controller.abort();
    else options.signal?.addEventListener('abort', () => controller.abort(), { once: true });
    timer.unref?.();
    try {
      const response = await fetch(this.#endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.#config.modelId, input: [...texts] }),
        redirect: 'error',
        signal: controller.signal,
      });
      if (response.status < 200 || response.status >= 300) throw new EmbeddingError('embedding/unavailable');
      // Bounded response read: cancel as soon as the limit is exceeded.
      const reader = response.body?.getReader();
      const decoder = new TextDecoder();
      let bodyText = '';
      let totalBytes = 0;
      if (reader) {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          totalBytes += next.value.byteLength;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            await reader.cancel().catch(() => undefined);
            throw new EmbeddingError('embedding/unavailable');
          }
          bodyText += decoder.decode(next.value, { stream: true });
        }
        bodyText += decoder.decode();
      }
      let parsed: unknown;
      try { parsed = JSON.parse(bodyText); } catch { throw new EmbeddingError('embedding/unavailable'); }
      const data = (parsed as { data?: unknown } | undefined)?.data;
      if (!Array.isArray(data) || data.length !== texts.length) throw new EmbeddingError('embedding/unavailable');
      return data.map((row, index) => {
        const vector = (row as { embedding?: unknown } | undefined)?.embedding;
        return [...validateEmbeddingVector(vector, this.#config.dimension)];
      });
    } catch (error) {
      if (error instanceof EmbeddingError) throw error;
      throw new EmbeddingError('embedding/unavailable');
    } finally {
      clearTimeout(timer);
    }
  }
}
