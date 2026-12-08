/**
 * Neutral embedding contract for optional local semantic retrieval (rev20 R3).
 *
 * The harness does not ship, select, download or call a remote model. An operator explicitly
 * configures a local backend; this module only defines fingerprints, validation and similarity.
 * Without a configured backend the public state remains lexical-only / unavailable.
 */

export const EMBEDDING_ERROR_CODES = [
  'embedding/unavailable',
  'embedding/fingerprint-invalid',
  'embedding/dimension-mismatch',
  'embedding/invalid-vector',
  'embedding/batch-too-large',
] as const;
export type EmbeddingErrorCode = (typeof EMBEDDING_ERROR_CODES)[number];

export class EmbeddingError extends Error {
  constructor(readonly code: EmbeddingErrorCode) {
    super(code);
    this.name = 'EmbeddingError';
  }
}

export type EmbeddingFingerprint = {
  readonly providerId: string;
  readonly modelId: string;
  readonly modelVersion: string;
  readonly dimension: number;
  /** Tokenization/truncation policy version owned by the provider wiring. */
  readonly normalizerVersion: string;
};

export const EMBEDDING_MAX_DIMENSION = 4096;
export const EMBEDDING_MAX_BATCH = 64;
export const EMBEDDING_MAX_TEXT_COUNT = 200;
export const EMBEDDING_MAX_TEXT_BYTES = 8 * 1024;

export function validateEmbeddingFingerprint(fingerprint: EmbeddingFingerprint): void {
  const record = fingerprint as unknown as Record<string, unknown> | undefined;
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new EmbeddingError('embedding/fingerprint-invalid');
  for (const key of ['providerId', 'modelId', 'modelVersion', 'normalizerVersion']) {
    const value = record[key];
    if (typeof value !== 'string' || value.length === 0 || value.length > 128 || Buffer.byteLength(value, 'utf8') > 128) {
      throw new EmbeddingError('embedding/fingerprint-invalid');
    }
  }
  const dimension = record.dimension;
  if (typeof dimension !== 'number' || !Number.isInteger(dimension) || dimension < 1 || dimension > EMBEDDING_MAX_DIMENSION) {
    throw new EmbeddingError('embedding/fingerprint-invalid');
  }
}

export function validateEmbeddingVector(vector: unknown, dimension: number): Float32Array {
  if (!Array.isArray(vector) || vector.length !== dimension) throw new EmbeddingError('embedding/dimension-mismatch');
  const normalized = new Float32Array(dimension);
  for (let index = 0; index < dimension; index++) {
    const value = vector[index];
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new EmbeddingError('embedding/invalid-vector');
    normalized[index] = value;
  }
  return normalized;
}

/** Cosine similarity. Zero-length/zero-norm vectors are handled as 0 (never a fake match). */
export function cosineSimilarity(left: Float32Array, right: Float32Array): number {
  if (left.length !== right.length) throw new EmbeddingError('embedding/dimension-mismatch');
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!;
    const b = right[index]!;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  const similarity = dot / Math.sqrt(leftNorm * rightNorm);
  return Number.isFinite(similarity) ? similarity : 0;
}

export interface EmbeddingProviderPort {
  fingerprint(): EmbeddingFingerprint;
  /** Batch embed. Implementations must fail closed rather than return guessed vectors. */
  embed(texts: readonly string[], options?: { readonly signal?: AbortSignal }): Promise<readonly (readonly number[])[]>;
}
