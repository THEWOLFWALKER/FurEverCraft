/**
 * Neutral registry for read-only harness tools (independent Agent line, not Minecraft).
 *
 * One immutable descriptor per tool is the single source for two consumers:
 *   - the model-facing definition (`definitions()` -> `{ name, description, parameters }`)
 *   - execution (`dispatch(wireName, args, { signal })` -> bounded outcome)
 *
 * A-stage (read-only) scope is deliberately narrow. Supported input schemas are strict Zod
 * objects whose properties are a finite set of bounded strings, bounded integers/numbers,
 * booleans or string enums (optionally optional). Arrays, nested objects, unions, records,
 * defaults, transforms and refinements are rejected rather than interpreted. The model schema is
 * projected from the same zod schema the validator uses, so the two cannot drift apart.
 *
 * What this registry deliberately does NOT do (those belong to layers above it):
 *   - no authorization, admission or grant checks; callers must not treat a successful
 *     registration or dispatch as proof that a capability was authorized;
 *   - no durable receipts, journals or evidence that an effect happened;
 *   - no effect execution, retries, cross-process fencing or idempotency.
 *
 * Dependencies are opaque handlers only: no game, provider, filesystem, shell or network code.
 */
import { z } from 'zod';

/** Wire names must be ASCII identifiers compatible with model tool-name grammars. */
export const READ_ONLY_WIRE_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export const TOOL_REGISTRY_ERROR_CODES = [
  'registry/invalid-descriptor',
  'registry/invalid-internal-id',
  'registry/invalid-wire-name',
  'registry/unsupported-input-schema',
  'registry/duplicate-internal-id',
  'registry/duplicate-wire-name',
  'dispatch/unknown-tool',
  'dispatch/invalid-arguments',
  'dispatch/aborted',
  'dispatch/handler-failed',
] as const;

export type ToolRegistryErrorCode = (typeof TOOL_REGISTRY_ERROR_CODES)[number];

/**
 * Handle passed to a handler. `signal` is aborted as soon as the caller cancels; a handler may
 * observe it, but a late success is discarded by the registry regardless.
 */
export type ReadOnlyToolContext = { readonly signal: AbortSignal };

export type ReadOnlyToolHandler = (
  input: Readonly<Record<string, unknown>>,
  context: ReadOnlyToolContext,
) => unknown;

export type ReadOnlyToolDescriptor = {
  /** Immutable unique internal identity, e.g. `agent.get_status`. Never sent to a model. */
  readonly internalId: string;
  /** Canonical dispatch name and model-visible function name, e.g. `agent_get_status`. */
  readonly wireName: string;
  readonly description: string;
  /** A strict `z.object(...)` with only finite, bounded primitive properties. */
  readonly inputSchema: z.ZodObject<z.ZodRawShape, 'strict'>;
  readonly handler: ReadOnlyToolHandler;
};

export type ToolParameterProperty =
  | { readonly type: 'string'; readonly minLength?: number; readonly maxLength?: number; readonly enum?: readonly string[] }
  | { readonly type: 'integer' | 'number'; readonly minimum?: number; readonly maximum?: number }
  | { readonly type: 'boolean'; readonly enum?: readonly boolean[] };

/** Model-facing tool definition. Frozen; contains no internal identity or effect claims. */
export type ToolDefinition = {
  readonly name: string;
  readonly description: string;
  readonly parameters: {
    readonly type: 'object';
    readonly properties: Readonly<Record<string, ToolParameterProperty>>;
    readonly required?: readonly string[];
    readonly additionalProperties: false;
  };
};

export type ToolRegistration =
  | { readonly ok: true; readonly wireName?: string }
  | { readonly ok: false; readonly code: ToolRegistryErrorCode };

export type ToolDispatchResult =
  | { ok: true; tool: string; result: unknown }
  | { ok: false; code: ToolRegistryErrorCode };

export type DispatchOptions = { readonly signal?: AbortSignal };

/** The empty schema remains supported for no-argument tools. */
export function createEmptyInputSchema() {
  return z.object({}).strict();
}

/** A deliberately finite schema helper for the reviewed non-empty extension. */
export function createFiniteInputSchema<T extends z.ZodRawShape>(shape: T) {
  return z.object(shape).strict();
}

function unsupported(): never {
  throw Object.assign(new Error('unsupported-input-schema'), { code: 'registry/unsupported-input-schema' });
}

const MAX_FINITE_PROPERTIES = 16;

type Projection = {
  readonly parameters: ToolDefinition['parameters'];
  readonly required: readonly string[];
};

type Check = { kind?: unknown; value?: unknown };

function checksOf(schema: unknown): Check[] {
  const checks = (schema as { _def?: { checks?: unknown } })._def?.checks;
  return Array.isArray(checks) ? checks as Check[] : [];
}

function numberBound(checks: readonly Check[], kind: 'min' | 'max'): number | undefined {
  for (const check of checks) if (check.kind === kind && typeof check.value === 'number') return check.value;
  return undefined;
}

function isIntegerNumber(schema: unknown): boolean {
  return checksOf(schema).some(check => check.kind === 'int');
}

function projectProperty(schema: unknown): ToolParameterProperty | undefined {
  let inner = schema;
  if (inner instanceof z.ZodOptional) inner = inner.unwrap();
  if (inner instanceof z.ZodString) {
    const checks = checksOf(inner);
    const minLength = numberBound(checks, 'min');
    const maxLength = numberBound(checks, 'max');
    return {
      type: 'string',
      ...(minLength !== undefined ? { minLength: Math.max(0, Math.trunc(minLength)) } : {}),
      ...(maxLength !== undefined ? { maxLength: Math.max(0, Math.trunc(maxLength)) } : {}),
    };
  }
  if (inner instanceof z.ZodNumber) {
    const checks = checksOf(inner);
    const minimum = numberBound(checks, 'min');
    const maximum = numberBound(checks, 'max');
    return {
      type: isIntegerNumber(inner) ? 'integer' : 'number',
      ...(minimum !== undefined ? { minimum } : {}),
      ...(maximum !== undefined ? { maximum } : {}),
    };
  }
  if (inner instanceof z.ZodBoolean) return { type: 'boolean' };
  if (inner instanceof z.ZodEnum) {
    const options = (inner as unknown as { options?: unknown }).options;
    if (!Array.isArray(options) || options.length === 0 || options.length > 32) return undefined;
    if (!options.every(option => typeof option === 'string' && option.length > 0 && option.length <= 64)) return undefined;
    return { type: 'string', enum: [...options as string[]] };
  }
  return undefined;
}

/**
 * Validate and project a finite strict-object schema. Throws `unsupported` for anything the
 * model definition could not faithfully and finitely describe.
 */
function projectInputSchema(schema: unknown): Projection {
  if (!(schema instanceof z.ZodObject)) unsupported();
  const definition = (schema as unknown as { _def?: { unknownKeys?: unknown } })._def;
  if (!definition || definition.unknownKeys !== 'strict') unsupported();
  const shape = schema.shape;
  const keys = Object.keys(shape);
  if (keys.length > MAX_FINITE_PROPERTIES) unsupported();
  const properties: Record<string, ToolParameterProperty> = {};
  const required: string[] = [];
  for (const key of keys) {
    if (key.length === 0 || key.length > 64) unsupported();
    const raw = shape[key];
    const projection = projectProperty(raw);
    if (!projection) unsupported();
    properties[key] = projection;
    if (!(raw instanceof z.ZodOptional)) required.push(key);
  }
  // Runtime cross-check against the exact schema used for validation.
  const acceptsEmpty = schema.safeParse({}).success;
  if (required.length > 0 ? acceptsEmpty : !acceptsEmpty) unsupported();
  const rejectsUnknown = !schema.safeParse({ __probe: true }).success;
  if (!rejectsUnknown) unsupported();
  const rejectsArray = !schema.safeParse([]).success;
  const rejectsNull = !schema.safeParse(null).success;
  if (!rejectsArray || !rejectsNull) unsupported();
  // Every projected required property must be rejected when omitted, and each declared optional
  // property must accept its absence (already covered by acceptsEmpty for all-optional shapes).
  for (const key of required) {
    const probe: Record<string, unknown> = {};
    for (const other of keys) if (other !== key) probe[other] = sampleFor(properties[other]!);
    if (schema.safeParse(probe).success) unsupported();
  }
  return {
    parameters: Object.freeze({
      type: 'object' as const,
      properties: Object.freeze(properties),
      ...(required.length > 0 ? { required: Object.freeze(required) as readonly string[] } : {}),
      additionalProperties: false as const,
    }),
    required,
  };
}

function sampleFor(property: ToolParameterProperty): unknown {
  switch (property.type) {
    case 'string': return property.enum?.[0] ?? 'x';
    case 'integer': return Math.ceil(property.minimum ?? 0);
    case 'number': return property.minimum ?? 0;
    case 'boolean': return false;
  }
}

function frozenDefinition(wireName: string, description: string, parameters: ToolDefinition['parameters']): ToolDefinition {
  return Object.freeze({ name: wireName, description, parameters });
}

type Entry = {
  readonly internalId: string;
  readonly wireName: string;
  readonly definition: ToolDefinition;
  readonly schema: z.ZodObject<z.ZodRawShape, 'strict'>;
  readonly handler: ReadOnlyToolHandler;
};

function failure(code: ToolRegistryErrorCode): { ok: false; code: ToolRegistryErrorCode } {
  return Object.freeze({ ok: false, code });
}

type Settled<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'error' }
  | { readonly kind: 'aborted' };

/** Wait for a handler, but settle as aborted as soon as the signal fires. */
async function settleAbortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<Settled<T>> {
  if (signal.aborted) return { kind: 'aborted' };
  let listen: (() => void) | undefined;
  const aborted = new Promise<Settled<T>>(resolve => {
    listen = () => resolve({ kind: 'aborted' });
    signal.addEventListener('abort', listen, { once: true });
  });
  try {
    return await Promise.race([
      pending.then(
        value => ({ kind: 'value' as const, value }),
        () => ({ kind: 'error' as const }),
      ),
      aborted,
    ]);
  } finally {
    if (listen) signal.removeEventListener('abort', listen);
  }
}

/**
 * Registry of read-only tools. Registration is atomic: a batch either commits every descriptor
 * or commits none. Dispatch addresses tools only by canonical wire name.
 */
export class ToolRegistry {
  readonly #byWireName = new Map<string, Entry>();
  readonly #byInternalId = new Map<string, Entry>();

  register(descriptor: ReadOnlyToolDescriptor): ToolRegistration {
    const outcome = this.registerAll([descriptor]);
    if (!outcome.ok) return outcome;
    return { ok: true, wireName: descriptor.wireName };
  }

  /** All-or-nothing batch registration; duplicate conflicts are checked before any commit. */
  registerAll(descriptors: readonly ReadOnlyToolDescriptor[]): ToolRegistration {
    if (!Array.isArray(descriptors)) return failure('registry/invalid-descriptor');
    const prepared: Entry[] = [];
    const seenInternal = new Map<string, true>();
    const seenWire = new Map<string, true>();
    for (const descriptor of descriptors) {
      const preparedEntry = this.#prepare(descriptor);
      if (!preparedEntry.ok) return failure(preparedEntry.code);
      const entry = preparedEntry.entry;
      if (this.#byInternalId.has(entry.internalId) || seenInternal.has(entry.internalId)) {
        return failure('registry/duplicate-internal-id');
      }
      if (this.#byWireName.has(entry.wireName) || seenWire.has(entry.wireName)) {
        return failure('registry/duplicate-wire-name');
      }
      seenInternal.set(entry.internalId, true);
      seenWire.set(entry.wireName, true);
      prepared.push(entry);
    }
    for (const entry of prepared) {
      this.#byInternalId.set(entry.internalId, entry);
      this.#byWireName.set(entry.wireName, entry);
    }
    return { ok: true };
  }

  /** Frozen model-facing definitions in registration order. A fresh array per call. */
  definitions(): readonly ToolDefinition[] {
    return Object.freeze([...this.#byWireName.values()].map(entry => entry.definition));
  }

  has(wireName: string): boolean {
    return this.#byWireName.has(wireName);
  }

  /** Validate arguments against the descriptor schema without running a handler. */
  validate(wireName: string, args: unknown): { ok: true; input: Record<string, unknown> } | { ok: false; code: ToolRegistryErrorCode } {
    const entry = this.#byWireName.get(wireName);
    if (!entry) return failure('dispatch/unknown-tool');
    const parsed = entry.schema.safeParse(args);
    if (!parsed.success) return failure('dispatch/invalid-arguments');
    return { ok: true, input: parsed.data as Record<string, unknown> };
  }

  /**
   * Dispatch by canonical wire name only. Arguments are validated against the same schema that
   * produced the model definition before the handler runs; cancellation before the handler, or
   * after it started but before it settled, yields `dispatch/aborted` and never a late success.
   */
  async dispatch(wireName: string, args: unknown, options: DispatchOptions = {}): Promise<ToolDispatchResult> {
    const signal = options?.signal ?? new AbortController().signal;
    if (signal.aborted) return failure('dispatch/aborted');
    const entry = this.#byWireName.get(wireName);
    if (!entry) return failure('dispatch/unknown-tool');
    const parsed = entry.schema.safeParse(args);
    if (!parsed.success) return failure('dispatch/invalid-arguments');
    if (signal.aborted) return failure('dispatch/aborted');
    return this.#settle(entry, Object.freeze({ signal }), parsed.data as Record<string, unknown>);
  }

  async #settle(entry: Entry, context: ReadOnlyToolContext, input: Record<string, unknown>): Promise<ToolDispatchResult> {
    const pending = (async (): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false }> => {
      try {
        return { ok: true, value: await entry.handler(input, context) };
      } catch {
        // Raw handler exceptions (messages, codes, foreign objects) never leave the registry.
        return { ok: false };
      }
    })();
    const settled = await settleAbortable(pending, context.signal);
    if (settled.kind === 'aborted' || context.signal.aborted) return failure('dispatch/aborted');
    if (settled.kind === 'error' || !settled.value.ok) return failure('dispatch/handler-failed');
    return Object.freeze({ ok: true as const, tool: entry.wireName, result: settled.value.value });
  }

  #prepare(descriptor: ReadOnlyToolDescriptor): { ok: true; entry: Entry } | { ok: false; code: ToolRegistryErrorCode } {
    if (typeof descriptor !== 'object' || descriptor === null || Array.isArray(descriptor)) {
      return { ok: false, code: 'registry/invalid-descriptor' };
    }
    const { internalId, wireName, description, inputSchema, handler } = descriptor;
    if (typeof internalId !== 'string' || internalId.trim() !== internalId || internalId.length === 0
      || internalId.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(internalId)) {
      return { ok: false, code: 'registry/invalid-internal-id' };
    }
    if (typeof wireName !== 'string' || !READ_ONLY_WIRE_NAME_PATTERN.test(wireName)) {
      return { ok: false, code: 'registry/invalid-wire-name' };
    }
    if (typeof description !== 'string' || typeof handler !== 'function') {
      return { ok: false, code: 'registry/invalid-descriptor' };
    }
    let projection: Projection;
    try {
      projection = projectInputSchema(inputSchema);
    } catch {
      return { ok: false, code: 'registry/unsupported-input-schema' };
    }
    // Capture immutable copies; later mutation of the caller's descriptor cannot rebind the tool.
    return {
      ok: true,
      entry: Object.freeze({
        internalId,
        wireName,
        description,
        schema: inputSchema,
        handler,
        definition: frozenDefinition(wireName, description, projection.parameters),
      }),
    };
  }
}
