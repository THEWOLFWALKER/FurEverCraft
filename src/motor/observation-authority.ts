import { bodyContextKey } from '../contracts/context.js';
import type { BodyContext, Clock } from '../contracts/index.js';
import type { BodyPort, ObservedCell, WorldObservation } from './contracts.js';

export const OBSERVATION_MAX_AGE_MS = 500;

/** Canonical, bounded sequence values; no lexical/opaque/variable-length fallbacks. */
export function observationSequence(value: string | undefined): bigint | undefined {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value) ? BigInt(value) : undefined;
}

// No wire field or object property carries the grant. Only the producer can mint
// samples, and a sample from a different adapter or retired binding can't be moved
// to the currently attached port. The synthetic projector is diagnostic-only.
type Source = 'simulated' | 'synthetic';
type Producer = { body: BodyPort; clock: Clock; source: Source; generation?: Binding; retiredKeys: Set<string> };
export type Binding = Readonly<{ context: string; observer: object; id: string }>;
const producers = new WeakMap<BodyPort, Producer>();
const samples = new WeakMap<WorldObservation, { producer: Producer; binding: Binding }>();
let bindingId = 0;

/** Internal composition port used by the simulator and explicit in-process test producers.
 * Deliberately no observed-server registration until a real verified producer exists. */
export function registerObservationProducer(body: BodyPort, clock: Clock, source: Source) {
  if (producers.has(body)) throw new Error('observation-producer-already-registered');
  const producer: Producer = { body, clock, source, retiredKeys: new Set() };
  producers.set(body, producer);
  function bind(observer: object): Binding {
    const key = bodyContextKey(body.context);
    if (producer.generation?.context === key && producer.generation.observer === observer) return producer.generation;
    if (producer.generation && producer.generation.context !== key) producer.retiredKeys.add(producer.generation.context);
    if (producer.retiredKeys.has(key)) throw new Error('observation-context-retired');
    return producer.generation = Object.freeze({ context: key, observer, id: `body-binding-${++bindingId}` });
  }
  return {
    bind,
    retire() {
      if (producer.generation) producer.retiredKeys.add(producer.generation.context);
      producer.generation = undefined;
    },
    sample(binding: Binding, frame: Omit<WorldObservation, 'bindingGeneration'>): WorldObservation {
      const value = Object.freeze({ ...frame, bindingGeneration: binding.id,
        context: Object.freeze({ ...frame.context }), pose: Object.freeze({ ...frame.pose }), velocity: Object.freeze({ ...frame.velocity }),
        inventoryEvidence: frame.inventoryEvidence && Object.freeze({ ...frame.inventoryEvidence }), cells: immutableCells(frame.cells),
      });
      if (producer.generation === binding && binding.context === bodyContextKey(body.context)) samples.set(value, { producer, binding });
      return value;
    },
  };
}

function immutableCells(source: WorldObservation['cells']): WorldObservation['cells'] {
  const map = new Map([...source].map(([key, cell]) => [key, Object.freeze({ ...cell, pos: Object.freeze({ ...cell.pos }) })]));
  const view: ReadonlyMap<string, ObservedCell> = Object.freeze({
    get size() { return map.size; }, get: map.get.bind(map), has: map.has.bind(map),
    entries: map.entries.bind(map), keys: map.keys.bind(map), values: map.values.bind(map),
    [Symbol.iterator]: map[Symbol.iterator].bind(map),
    forEach(callback: Parameters<ReadonlyMap<string, ObservedCell>['forEach']>[0], thisArg?: unknown) { for (const [key, value] of map) callback.call(thisArg, value, key, view); },
  });
  return view;
}

export function registeredObservationProducer(body: BodyPort, source: Source): boolean {
  return producers.get(body)?.source === source;
}

export function observationBinding(frame: WorldObservation, body?: BodyPort, context?: BodyContext, diagnostic = false): Binding | undefined {
  const stamp = samples.get(frame);
  if (!stamp) return undefined;
  const { producer, binding } = stamp;
  const live = producer.body.context;
  // Account can be unavailable in the existing local simulation; that is distinct
  // from resolving a durable scope, and its presence/absence still participates in the key.
  if (body && producer.body !== body || producer.generation !== binding || !live.connectionEpoch || !live.bodyEpoch
    || !live.serverProfileId || !live.worldGenerationId || !live.dimension
    || binding.context !== bodyContextKey(live) || binding.context !== bodyContextKey(frame.context)
    || context && binding.context !== bodyContextKey(context) || frame.dimension !== live.dimension
    || frame.source !== producer.source || producer.body.source !== producer.source
    || producer.source !== 'simulated' && !diagnostic || frame.bindingGeneration !== binding.id) return undefined;
  return binding;
}

export function observationAgeIssue(frame: WorldObservation, now: number, maxAgeMs = OBSERVATION_MAX_AGE_MS): string | undefined {
  if (!Number.isFinite(now) || !Number.isFinite(frame.observedAt) || frame.observedAt < 0 || now < frame.observedAt) return 'observation-clock-invalid';
  if (now - frame.observedAt > maxAgeMs) return 'observation-stale';
  return undefined;
}

export function observationTime(frame: WorldObservation): number {
  return samples.get(frame)?.producer.clock.now() ?? Number.NaN;
}
