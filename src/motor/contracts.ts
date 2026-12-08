import { z } from 'zod';
import type { BodyContext, WorldSnapshot } from '../contracts/index.js';
import { bodyContextKey } from '../contracts/context.js';
import { observationAgeIssue, observationBinding, observationTime } from './observation-authority.js';
import type { BlockPos, CellKnowledge, InputReceipt, Pose3D, ShapeKind, Vec3 } from './types.js';

/**
 * P10: the asynchronous 3D body contract.
 *
 * Every field that is inherently three-dimensional is expressed in world
 * coordinates (x/y/z with y up). The legacy 2D bridge coordinates are never
 * reused as if they were these fields: an adapter declares the coordinate
 * mapping explicitly and reports `threeDimensional: false`, so consumers fail
 * closed instead of silently inventing a `z = 0` volume.
 */
export type BodySource = 'simulated' | 'observed-server' | 'legacy-simulated' | 'synthetic';
export type CoordinateMapping = 'world-xyz' | 'legacy-2d-xz';
export type JumpCapability = 'none' | 'short';
export type BodyCapabilities = {
  threeDimensional: boolean;
  turn: boolean;
  walk: boolean;
  stop: boolean;
  jump: JumpCapability;
  /** Maximum rise supported by the validated jump profile, in blocks. */
  jumpMaxRise: number;
  stepUp: boolean;
  controlledDrop: boolean;
};
/** Capabilities that are actually implemented and may be planned against today. */
export const SIMULATED_BODY_CAPABILITIES: BodyCapabilities = { threeDimensional: true, turn: true, walk: true, stop: true, jump: 'short', jumpMaxRise: 1, stepUp: false, controlledDrop: false };
export const LEGACY_2D_CAPABILITIES: BodyCapabilities = { threeDimensional: false, turn: true, walk: true, stop: true, jump: 'none', jumpMaxRise: 0, stepUp: false, controlledDrop: false };

export type ObservedCell = { pos: BlockPos; cell: CellKnowledge; shape: ShapeKind; block?: string; revision: string };

/**
 * Support is tri-state. `unknown` (for example because the supporting cell was
 * not in the observed volume) is never collapsed to `unsupported`: airborne and
 * not-observed are different facts and only `supported` may confirm arrival.
 */
export type SupportState = 'supported' | 'unsupported' | 'unknown';

/**
 * Inventory as copied out of the same synchronous sampling boundary as the
 * pose/cells of one observation.
 *
 * `complete` is the only value that may stand for "this body's inventory at
 * observation revision R": it carries a non-negative item count. `missing`
 * says the adapter has no inventory evidence for this sample. `unknown` says
 * the source exists but could not be trusted at the boundary (for example a
 * read between two different connection epochs). Missing/unknown are never
 * collapsed to `0` (an empty inventory) or to a grown count.
 */
export type InventoryObservation =
  | { evidence: 'complete'; count: number }
  | { evidence: 'missing' | 'unknown'; reason?: string };

export type WorldObservation = {
  context: BodyContext;
  /** Dimension is explicit and never derived from a 2D coordinate. */
  dimension: string;
  revision: string;
  observedAt: number;
  poseEvidence?: 'server-anchor' | 'client-feedback';
  pose: Pose3D;
  velocity: Vec3;
  /** Backwards-compatible boolean. Consumers that need the third state use `support`. */
  supported: boolean;
  /** Optional tri-state support. When absent it is derived from `supported`. */
  support?: SupportState;
  freshness: 'current' | 'stale' | 'unknown';
  gap: boolean;
  source: BodySource;
  threeDimensional: boolean;
  coordinateMapping: CoordinateMapping;
  cells: ReadonlyMap<string, ObservedCell>;
  worldRevision?: string;
  /**
   * Inventory sampled inside the same synchronization boundary as `pose`,
   * `cells`, `context`, `revision` and `observedAt`. Absent means the adapter
   * supplies no inventory evidence for this frame; consumers then report
   * inventory as unavailable, never as zero.
   */
  inventoryEvidence?: InventoryObservation;
  /**
   * Which binding generation produced this frame (a reconnect or a new
   * simulated body produces a new value). Two frames with different
   * generations are never compared as before/after evidence for one effect.
   */
  bindingGeneration?: string;
};

/** Resolve the inventory evidence of one observation, or report why none is usable. */
export function observationInventory(observation: WorldObservation): { status: 'complete'; count: number } | { status: 'missing' | 'unknown'; reason: string } {
  // A frozen sample only means something on a frame that is itself current and ungapped.
  if (observation.freshness !== 'current') return { status: 'unknown', reason: `observation-${observation.freshness}` };
  if (observation.gap) return { status: 'unknown', reason: 'observation-gap' };
  if (!observationBinding(observation) || observationAgeIssue(observation, observationTime(observation))) {
    return { status: 'unknown', reason: 'inventory-observation-untrusted' };
  }
  const evidence = observation.inventoryEvidence;
  if (!evidence) return { status: 'missing', reason: 'inventory-evidence-absent' };
  if (evidence.evidence !== 'complete') return { status: evidence.evidence === 'unknown' ? 'unknown' : 'missing', reason: evidence.reason ?? `inventory-evidence-${evidence.evidence}` };
  if (!Number.isSafeInteger(evidence.count) || evidence.count < 0) return { status: 'unknown', reason: 'inventory-count-invalid' };
  return { status: 'complete', count: evidence.count };
}

/** Resolve the tri-state support without upgrading `unknown` to a boolean guess. */
export function observationSupport(observation: Pick<WorldObservation, 'supported' | 'support'>): SupportState {
  return observation.support ?? (observation.supported ? 'supported' : 'unsupported');
}

/**
 * Per-call observation budget. An adapter must abort its underlying work when
 * `signal` fires or the clock reaches `deadline`; the controller additionally
 * races the promise so a non-cooperative adapter cannot stall the control loop.
 */
export type ObserveOptions = { signal?: AbortSignal; deadline?: number };
export type DigOptions = ObserveOptions & { beforeDispatch?: () => void };

export type MotionDirection = { x: number; y: number; z: number };
/**
 * Only turn, walk, short jump and stop are emitted by the controller. The list
 * is closed so a caller cannot smuggle an unimplemented action into the sink.
 */
export type MotionIntent =
  | { kind: 'turn'; targetYaw: number; toleranceDegrees: number }
  | { kind: 'walk'; direction: MotionDirection; toward: BlockPos }
  | { kind: 'jump'; direction: MotionDirection; toward: BlockPos; short: true }
  | { kind: 'stop' };

export type MotionPlan = {
  commandId: string;
  ownerToken: string;
  leaseId: string;
  issuedAt: number;
  deadline: number;
  maxAge: number;
  context: BodyContext;
  observationRef: string;
  worldRevision?: string;
  intent: MotionIntent;
};

/** The only injected input boundary. No controller writes a body/world directly. */
export interface InputSink {
  /** Instrumented sinks call onDispatch after preflight, at the first possible input. */
  readonly reportsMotionDispatch?: boolean;
  submit(plan: MotionPlan, onDispatch?: () => void): Promise<InputReceipt>;
  /** Release held input for this owner immediately. Never touches another owner's input. */
  release(ownerToken: string): Promise<void>;
}

export type GatherResult = { accepted: boolean; ambiguous?: boolean; collected: number; items: string[]; commandId?: string };

/**
 * Read-only body port. Controllers, skills and diagnostics that only need to
 * observe the body depend on this surface, not on the ability to push input.
 * A write-capable body is a `BodyAdapter` (below), which adds `InputSink`.
 */
export interface BodyPort {
  readonly context: BodyContext;
  readonly capabilities: BodyCapabilities;
  readonly source: BodySource;
  /**
   * Legacy unversioned inventory count. It is NOT frame evidence: it can move
   * between two reads of the same frozen observation, so effect confirmation
   * must use `WorldObservation.inventoryEvidence` instead. Read-only tools may
   * still surface it while labelling it as unversioned.
   */
  readonly inventory?: number;
  /**
   * Clock domain used by this body's observations. When present, controllers
   * and skills must use it rather than an unrelated wall clock, otherwise
   * observation age is meaningless. Real adapters may share the Runtime clock.
   */
  readonly clock?: import('../contracts/index.js').Clock;
  observe(options?: ObserveOptions): Promise<WorldObservation>;
  /**
   * Optional synchronous view of the same observation `observe()` returns.
   * Control/status reads are synchronous; an adapter that can provide this
   * lets them surface a real 3D pose instead of waiting or inventing one.
   */
  peek?(): WorldObservation;
  /** Simulated bodies advance virtual time explicitly; real adapters leave this absent. */
  advance?(ticks: number): void;
  findPlace?(placeId: string): Promise<BlockPos | undefined>;
  findBlock?(block: string): Promise<BlockPos | undefined>;
}

/**
 * The write side of a body: input submission/release plus the optional
 * higher-level action primitives. Kept separate from `BodyPort` so read-only
 * consumers can be type-checked without a write capability.
 */
export interface BodyWritePort extends InputSink {
  digBlock?(pos: BlockPos, block: string, options?: DigOptions): Promise<GatherResult>;
  collectNearby?(): Promise<{ accepted: boolean; collected: number; items: string[] }>;
}

export interface BodyAdapter extends BodyPort, BodyWritePort {}

const BODY_ADAPTER = Symbol.for('furevercraft.body-adapter');
export function attachBodyAdapter(bridge: object, adapter: BodyAdapter): void {
  Object.defineProperty(bridge, BODY_ADAPTER, { value: adapter, enumerable: false, configurable: true, writable: false });
}
export function getAttachedBodyAdapter(bridge: object): BodyAdapter | undefined {
  return (bridge as Record<symbol, BodyAdapter | undefined>)[BODY_ADAPTER];
}
export function isBodyAdapter(value: unknown): value is BodyAdapter {
  const candidate = value as Partial<BodyAdapter> | undefined;
  return Boolean(candidate && typeof candidate.observe === 'function' && typeof candidate.submit === 'function' && typeof candidate.release === 'function' && candidate.capabilities && candidate.context);
}

/** True only when a contract consumer may treat the observation as a real 3D volume. */
export function isReal3DObservation(observation: WorldObservation): boolean {
  return observation.threeDimensional === true && observation.coordinateMapping === 'world-xyz';
}

export function matchesBodyObservation(observation: WorldObservation, body: BodyPort, context: BodyContext): boolean {
  return Boolean(observationBinding(observation, body, context, true));
}

/** Bound and current; a synthetic publisher is display-only, never inventory or model evidence. */
export function currentBodyObservation(observation: WorldObservation, body: BodyPort, context: BodyContext, diagnostic = false): boolean {
  return observation.freshness === 'current' && !observation.gap && isReal3DObservation(observation)
    && Boolean(observationBinding(observation, body, context, diagnostic))
    && !observationAgeIssue(observation, observationTime(observation));
}

/** Preserve the existing planar wire shape, but require current, available field evidence. */
export function planarInventory(snapshot: WorldSnapshot, context: BodyContext): number | undefined {
  const field = snapshot.fields.inventory;
  return snapshot.source === 'simulated' && snapshot.freshness === 'current' && !snapshot.gap
    && bodyContextKey(snapshot.context) === bodyContextKey(context)
    && field?.available === true && field.freshness === 'current' && field.source === 'simulated'
    && Number.isSafeInteger(snapshot.inventory) && snapshot.inventory >= 0 ? snapshot.inventory : undefined;
}

/**
 * Public state surface for tools/control/web. A 3D adapter contributes a real
 * world pose including non-zero z; a legacy body never gets a fabricated z.
 */
export type BodyStateView = {
  mode: '3d' | 'legacy-2d';
  threeDimensional: boolean;
  legacy2d: boolean;
  x?: number;
  y?: number;
  z?: number;
  yaw?: number;
  pitch?: number;
  pose?: Pose3D;
  dimension: string;
  revision: string;
  freshness: 'current' | 'stale' | 'unknown';
  source: BodySource | 'legacy-2d';
  gap: boolean;
  supported?: boolean;
  support?: SupportState;
  observedAt?: number;
  poseEvidence?: WorldObservation['poseEvidence'];
  context: BodyContext;
};

/** Derive the public state shape from one observation without inventing fields. */
export function bodyStateFromObservation(observation: WorldObservation): BodyStateView {
  const threeDimensional = isReal3DObservation(observation);
  const base = {
    mode: threeDimensional ? '3d' as const : 'legacy-2d' as const,
    threeDimensional,
    legacy2d: !threeDimensional,
    dimension: observation.dimension,
    revision: observation.revision,
    freshness: observation.freshness,
    source: observation.source,
    gap: observation.gap,
    supported: observation.supported,
    support: observationSupport(observation),
    observedAt: observation.observedAt,
    ...(observation.poseEvidence ? { poseEvidence: observation.poseEvidence } : {}),
    context: { ...observation.context },
  };
  if (!threeDimensional) return base;
  return {
    ...base,
    x: observation.pose.x,
    y: observation.pose.y,
    z: observation.pose.z,
    yaw: observation.pose.yaw,
    pitch: observation.pose.pitch,
    pose: { ...observation.pose },
  };
}

/** Synchronous state when the adapter exposes `peek`; never blocks or guesses. */
export function bodyStateView(adapter: BodyAdapter | undefined, context?: BodyContext): BodyStateView | undefined {
  const observation = adapter?.peek?.();
  return adapter && observation && currentBodyObservation(observation, adapter, context ?? adapter.context, true)
    ? bodyStateFromObservation(observation) : undefined;
}

/** A legacy snapshot is explicitly 2D; planar x/y is never promoted to a 3D pose. */
export function legacyBodyStateView(snapshot: {
  context: BodyContext; revision: string; freshness: 'current' | 'stale' | 'unknown'; source: string; gap: boolean;
}): BodyStateView {
  return {
    mode: 'legacy-2d', threeDimensional: false, legacy2d: true,
    dimension: snapshot.context.dimension, revision: snapshot.revision,
    freshness: snapshot.freshness, source: 'legacy-2d', gap: snapshot.gap,
    context: { ...snapshot.context },
  };
}

/**
 * P10 persisted/telemetry schema. Any stored or logged body position must carry
 * all three world axes plus yaw/pitch; a bare `{x,y}` is a legacy bridge shape
 * and must not be written as if it were a 3D pose.
 */
export const Pose3DSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  z: z.number().finite(),
  yaw: z.number().finite(),
  pitch: z.number().finite(),
}).strict();

/**
 * P10 tool/skill schema. The canonical navigation target is a world-space
 * x/y/z integer block position. `z` is required for the 3D tools so a caller
 * cannot omit it and have a vertical coordinate invented.
 */
export const NavigationTarget3DSchema = z.object({
  x: z.number().int().finite(),
  y: z.number().int().finite(),
  z: z.number().int().finite(),
}).strict();
export type NavigationTarget3D = z.infer<typeof NavigationTarget3DSchema>;

/**
 * Migration helper for legacy callers that still send only planar x/y.
 *
 * The translation is explicit and recorded in the result:
 * - a 3D target supplied by the caller is used verbatim;
 * - planar x/y on a 3D body are mapped to world x/z, with vertical y taken
 *   from the current pose (never silently padded with `z = 0`);
 * - legacy 2D bodies map planar x/y onto their x/z plane and y is reported as
 *   0 together with `threeDimensional: false`.
 */
export function resolveTarget3D(
  observation: WorldObservation,
  target: { x: number; y: number; z?: number },
): { target: BlockPos; mapping: 'explicit-xyz' | 'planar-xz-current-y' | 'legacy-2d-xz'; derived: boolean } {
  if (target.z !== undefined) return { target: { x: target.x, y: target.y, z: target.z }, mapping: 'explicit-xyz', derived: false };
  if (!isReal3DObservation(observation)) {
    return { target: { x: target.x, y: 0, z: target.y }, mapping: 'legacy-2d-xz', derived: true };
  }
  return { target: { x: target.x, y: Math.floor(observation.pose.y), z: target.y }, mapping: 'planar-xz-current-y', derived: true };
}

export const FULL_BODY_HEIGHT = 1.8;
export const BODY_HALF_WIDTH = 0.35;
