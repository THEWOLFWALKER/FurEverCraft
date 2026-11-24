import { z } from 'zod';
import type { GeometryPhysicsPort, ProtocolFrame, PacketDecodeResult } from '../../compat/ports.js';
import type { ResolvedBundle } from '../../compat/registry.js';
import type { BodyContext, Clock } from '../../contracts/index.js';
import type { BodyAdapter, MotionPlan, ObserveOptions, ObservedCell, WorldObservation } from '../../motor/contracts.js';
import { worldFromObservation } from '../../motor/route.js';
import { blockKey } from '../../motor/geometry.js';
import type { Pose3D, Vec3 } from '../../motor/types.js';
import type { DecodedFrame } from '../observer/framing.js';
import type { CandidatePlayEvent } from '../observer/candidate-play.js';

const vector = z.object({ x: z.number().finite(), y: z.number().finite(), z: z.number().finite() }).strict();
const rotation = z.object({ yaw: z.number().finite(), pitch: z.number().finite() }).strict();
const position = vector.refine(value => [value.x, value.y, value.z].every(axis => Number.isSafeInteger(Math.floor(axis))), 'position-outside-safe-range');
const teleport = z.object({ teleportId: z.number().int().nonnegative(), position, rotation }).strict();
const correction = teleport.extend({ velocity: vector, relativeFlags: z.number().int().min(0).max(511) });
const motion = z.object({
  position: position.optional(), rotation: rotation.optional(), onGround: z.boolean(), horizontalCollision: z.boolean(),
}).strict();
const delta = z.object({
  cells: z.array(z.object({
    x: z.number().int(), y: z.number().int(), z: z.number().int(), stateId: z.number().int().nonnegative(),
  }).strict()).max(4096),
}).strict();
const chunk = z.object({ x: z.number().int(), z: z.number().int() }).strict();
const column = chunk.extend({
  sections: z.array(z.instanceof(Uint32Array).refine(section => section.length === 4096)).min(1).max(32),
});

const fullCube = [0, 0, 0, 1, 1, 1];
const lowerSlab = [0, 0, 0, 1, 0.5, 1];
const upperSlab = [0, 0.5, 0, 1, 1, 1];

type Options = {
  context: BodyContext;
  sessionId: string;
  registryEpoch: string;
  bundle: ResolvedBundle;
  clock: Clock;
  /** Candidate replay is explicitly marked synthetic and never counts as real-client evidence. */
  synthetic?: boolean;
  syntheticGeometry?: Pick<GeometryPhysicsPort, 'shape'>;
  syntheticBlockName?: (stateId: number) => string | undefined;
  /** Registry-scoped vertical layout supplied by the current dimension adapter. */
  columnLayout?: { minSectionY: number; sectionCount: number };
  /** Allow client reports as short-lived feedback only in a controlled simulation. */
  syntheticContinuousMotion?: boolean;
  maxCells?: number;
  maxPoseAgeMs?: number;
  /** Per-direction sequence of the last frame processed by the session before PLAY. */
  startAfter?: Partial<Record<ProtocolFrame['direction'], string>>;
};
type PoseAnchor = { teleportId: number; pose: Pose3D; velocity: Vec3 };
const unavailable = (reason: string): PacketDecodeResult => ({ status: 'invalid', reason, affectedDomains: ['all'] });

/** Read-only projection for one connection, body and registry scope. Frames have already been
 * unframed and decoded for compression. New connections/dimensions need a new projection. */
export class ProtocolBodyProjection implements BodyAdapter {
  readonly context: BodyContext;
  readonly source: 'synthetic' | 'observed-server';
  readonly capabilities = Object.freeze({
    threeDimensional: true, turn: false, walk: false, stop: false,
    jump: 'none' as const, jumpMaxRise: 0, stepUp: false, controlledDrop: false,
  });
  readonly clock: Clock;
  private readonly maxCells: number;
  private readonly maxPoseAgeMs: number;
  private readonly options: Readonly<Options>;
  private readonly geometry?: Pick<GeometryPhysicsPort, 'shape'>;
  private readonly sequence: Record<ProtocolFrame['direction'], bigint> = { 'client-to-server': 0n, 'server-to-client': 0n };
  private readonly cells = new Map<string, ObservedCell>();
  private readonly playerSlots = new Map<number, number>();
  private pending?: PoseAnchor;
  private anchor?: PoseAnchor & { observedAt: number; evidence: NonNullable<WorldObservation['poseEvidence']> };
  private revision = 0n;
  private retired = false;

  constructor(options: Options) {
    this.options = { ...options };
    this.context = Object.freeze({ ...options.context });
    this.source = options.synthetic ? 'synthetic' : 'observed-server';
    this.clock = options.clock;
    this.maxCells = options.maxCells ?? 8192;
    this.maxPoseAgeMs = options.maxPoseAgeMs ?? 1000;
    this.geometry = options.synthetic ? options.syntheticGeometry
      : options.bundle.assess(['geometry.static']).available ? options.bundle.components.geometryPhysics : undefined;
    if (!options.sessionId || !options.registryEpoch || !Number.isSafeInteger(this.maxCells) || this.maxCells < 1
      || !Number.isFinite(this.maxPoseAgeMs) || this.maxPoseAgeMs <= 0) throw new Error('invalid-body-projection-config');
    if (options.columnLayout && (!Number.isSafeInteger(options.columnLayout.minSectionY)
      || Math.abs(options.columnLayout.minSectionY) > 4096 || !Number.isInteger(options.columnLayout.sectionCount)
      || options.columnLayout.sectionCount < 1 || options.columnLayout.sectionCount > 32)) throw new Error('invalid-column-layout');
    for (const direction of ['client-to-server', 'server-to-client'] as const) {
      const previous = options.startAfter?.[direction] ?? '0';
      if (!/^(0|[1-9]\d{0,19})$/.test(previous)) throw new Error('invalid-body-frame-sequence');
      this.sequence[direction] = BigInt(previous);
    }
  }

  acceptDecoded(frame: DecodedFrame, scope: Omit<ProtocolFrame, 'phase' | 'direction' | 'payload'>): PacketDecodeResult {
    if (scope.sessionId !== this.options.sessionId || scope.connectionEpoch !== this.context.connectionEpoch
      || scope.registryEpoch !== this.options.registryEpoch) return unavailable('outside-body-projection-scope');
    if (frame.compression === 'unknown' || frame.compressionAssumed) {
      this.invalidate();
      return unavailable('body-frame-framing-unconfirmed');
    }
    return this.accept({ ...scope, phase: frame.phase, direction: frame.direction, payload: frame.body }, frame.frameSequence);
  }

  accept(frame: ProtocolFrame, sequence: string): PacketDecodeResult {
    if (frame.sessionId !== this.options.sessionId || frame.connectionEpoch !== this.context.connectionEpoch
      || frame.registryEpoch !== this.options.registryEpoch || frame.phase !== 'PLAY'
      || !Object.hasOwn(this.sequence, frame.direction)) return unavailable('outside-body-projection-scope');
    return this.consume(frame.direction, sequence,
      () => this.options.bundle.decode(frame, this.options.synthetic ? { allowSynthetic: true, allowPartialObservation: true } : {}));
  }

  acceptCandidate(event: Extract<CandidatePlayEvent, { kind: 'play-packet' }>): PacketDecodeResult {
    if (!this.options.synthetic || event.source !== 'synthetic' || event.sessionEpoch !== this.options.sessionId
      || String(event.phaseGeneration) !== this.options.registryEpoch || !Object.hasOwn(this.sequence, event.direction)) {
      return unavailable('outside-body-projection-scope');
    }
    return this.consume(event.direction, event.frameSequence, () => event.result);
  }

  private consume(direction: ProtocolFrame['direction'], sequence: string, decode: () => PacketDecodeResult): PacketDecodeResult {
    if (this.retired) return unavailable('body-projection-retired');
    if (!/^[1-9]\d{0,19}$/.test(sequence)) {
      this.invalidate();
      return unavailable('invalid-body-frame-sequence');
    }
    const received = BigInt(sequence);
    const previous = this.sequence[direction];
    if (received <= previous) return unavailable('body-frame-replayed');
    if (received !== previous + 1n) {
      this.invalidate();
      return unavailable('body-frame-gap');
    }
    this.sequence[direction] = received;
    const result = decode();
    if (result.status !== 'decoded') {
      if (result.status === 'invalid' || result.affectedDomains.includes('lifecycle')) this.invalidate();
      else if (direction === 'server-to-client') {
        if (result.affectedDomains.includes('all') || result.affectedDomains.includes('position')) this.anchor = this.pending = undefined;
        if (result.affectedDomains.includes('all') || result.affectedDomains.includes('blocks')) this.cells.clear();
        if (result.affectedDomains.includes('all') || result.affectedDomains.includes('inventory')) this.playerSlots.clear();
        this.revision++;
      }
      return result;
    }
    try {
      for (const event of result.events) {
        if (this.retired) break;
        const expected = this.source === 'synthetic' ? 'synthetic' : direction === 'server-to-client' ? 'server-observed' : 'client-reported';
        if (event.source !== expected || !event.kind.startsWith(`${event.domain}.`) || !this.project(event.kind, event.payload, direction)) {
          this.invalidate();
          return unavailable('invalid-body-projection-event');
        }
      }
    } catch {
      this.invalidate();
      return unavailable('body-projection-failed');
    }
    return result;
  }

  /** A byte gap or lifecycle boundary requires a new bound scope before projecting again. */
  invalidate(): void {
    this.retired = true;
    this.anchor = this.pending = undefined;
    this.cells.clear();
    this.playerSlots.clear();
  }

  playerSlotCount(slot: number): number | undefined { return this.playerSlots.get(slot); }

  private project(kind: string, payload: Record<string, unknown>, direction: ProtocolFrame['direction']): boolean {
    if (direction === 'client-to-server') {
      if (kind === 'position.client-motion') {
        const movement = motion.safeParse(payload);
        if (!movement.success) return false;
        const anchor = this.anchor;
        const pose = anchor?.pose;
        const changed = { ...movement.data.position, ...movement.data.rotation };
        if (anchor && this.options.synthetic && this.options.syntheticContinuousMotion && Object.keys(changed).length) {
          this.anchor = { ...anchor, pose: { ...anchor.pose, ...changed }, observedAt: this.clock.now(), evidence: 'client-feedback' };
          this.revision++;
        } else if (pose && Object.entries(changed).some(([axis, value]) => pose[axis as keyof Pose3D] !== value)) {
          this.anchor = undefined;
          this.revision++;
        }
        return true;
      }
      if (kind !== 'position.teleport-confirm') return true;
      const ack = teleport.safeParse(payload);
      if (!ack.success) return false;
      const pending = this.pending;
      if (!pending || ack.data.teleportId !== pending.teleportId) return true;
      this.pending = undefined;
      const pose = { ...ack.data.position, ...ack.data.rotation };
      if (Object.keys(pose).every(axis => pose[axis as keyof Pose3D] === pending.pose[axis as keyof Pose3D])) {
        this.anchor = { ...pending, observedAt: this.clock.now(), evidence: 'server-anchor' };
        this.revision++;
      }
      return true;
    }
    switch (kind) {
      case 'inventory.slot': {
        const parsed = z.object({
          slot: z.number().int().min(0).max(127), count: z.number().int().min(0).max(127),
          itemId: z.number().int().nonnegative().optional(),
        }).strict().safeParse(payload);
        if (!parsed.success || (parsed.data.count > 0) !== (parsed.data.itemId !== undefined)) return false;
        this.playerSlots.set(parsed.data.slot, parsed.data.count);
        this.revision++;
        return true;
      }
      case 'lifecycle.start-configuration':
        this.invalidate();
        return true;
      case 'position.correction': {
        const next = correction.safeParse(payload);
        if (!next.success) return false;
        this.anchor = this.pending = undefined;
        if (next.data.relativeFlags === 0) {
          this.pending = { teleportId: next.data.teleportId, pose: { ...next.data.position, ...next.data.rotation }, velocity: next.data.velocity };
        }
        this.revision++;
        return true;
      }
      case 'blocks.delta': {
        const parsed = delta.safeParse(payload);
        if (!parsed.success) return false;
        this.revision++;
        for (const { stateId, ...pos } of parsed.data.cells) this.setCell(stateId, pos);
        return true;
      }
      case 'blocks.unload': {
        const parsed = chunk.safeParse(payload);
        if (!parsed.success) return false;
        this.clearColumn(parsed.data.x, parsed.data.z);
        this.revision++;
        return true;
      }
      case 'blocks.column': {
        const parsed = column.safeParse(payload);
        if (!parsed.success) return false;
        const { x, z, sections } = parsed.data;
        this.clearColumn(x, z);
        this.revision++;
        const layout = this.options.columnLayout;
        const origin = (this.anchor ?? this.pending)?.pose;
        if (!layout || !origin || sections.length !== layout.sectionCount) return true;
        const originX = Math.floor(origin.x);
        const originY = Math.floor(origin.y);
        const originZ = Math.floor(origin.z);
        // Retain only the local collision volume currently consumed by short movement.
        for (let bx = Math.max(x * 16, originX - 7); bx <= Math.min(x * 16 + 15, originX + 7); bx++) {
          for (let bz = Math.max(z * 16, originZ - 7); bz <= Math.min(z * 16 + 15, originZ + 7); bz++) {
            for (let by = originY - 2; by <= originY + 4; by++) {
              const section = sections[Math.floor(by / 16) - layout.minSectionY];
              if (section) this.setCell(section[((by & 15) << 8) | ((bz & 15) << 4) | (bx & 15)]!, { x: bx, y: by, z: bz });
            }
          }
        }
        return true;
      }
      default: return true;
    }
  }

  private clearColumn(x: number, z: number): void {
    for (const [key, { pos }] of this.cells) {
      if (Math.floor(pos.x / 16) === x && Math.floor(pos.z / 16) === z) this.cells.delete(key);
    }
  }

  private setCell(stateId: number, pos: Vec3): void {
    const shape = this.geometry?.shape({ registryEpoch: this.options.registryEpoch, stateId, kind: 'collision' });
    const boxes = shape?.status === 'known' ? shape.boxes : undefined;
    const matches = (sample: number[]) => boxes?.length === 1 && sample.every((value, index) => boxes[0]?.[index] === value);
    const shapeKind = boxes?.length === 0 ? 'air' : matches(fullCube) ? 'full_cube'
      : matches(lowerSlab) ? 'lower_slab' : matches(upperSlab) ? 'upper_slab' : 'unsupported';
    const key = blockKey(pos);
    this.cells.delete(key);
    const block = this.options.synthetic ? this.options.syntheticBlockName?.(stateId) : undefined;
    this.cells.set(key, {
      pos, shape: shapeKind,
      cell: shapeKind === 'air' ? 'free' : shapeKind !== 'unsupported' ? 'blocked'
        : shape?.status === 'unsupported' || boxes !== undefined ? 'unsupported' : 'unknown',
      revision: String(this.revision),
      ...(block ? { block } : {}),
    });
    if (this.cells.size > this.maxCells) this.cells.delete(this.cells.keys().next().value!);
  }

  peek(): WorldObservation {
    const anchor = this.anchor;
    if (!anchor || this.retired) throw new Error('body-pose-unavailable');
    const age = this.clock.now() - anchor.observedAt;
    const observation: WorldObservation = {
      context: this.context, dimension: this.context.dimension, revision: String(this.revision), observedAt: anchor.observedAt,
      poseEvidence: anchor.evidence,
      pose: { ...anchor.pose }, velocity: { ...anchor.velocity }, supported: false, support: 'unknown',
      freshness: age >= 0 && age <= this.maxPoseAgeMs ? 'current' : 'stale', gap: false,
      source: this.source, threeDimensional: true, coordinateMapping: 'world-xyz',
      cells: new Map([...this.cells].map(([key, cell]) => [key, { ...cell, pos: { ...cell.pos } }])),
    };
    const nearFeet = new Map<string, ObservedCell>();
    const { x, y, z } = anchor.pose;
    for (let bx = Math.floor(x - 0.35); bx <= Math.ceil(x + 0.35) - 1; bx++) {
      for (let by = Math.floor(y - 0.08); by <= Math.ceil(y - 0.001) - 1; by++) {
        for (let bz = Math.floor(z - 0.35); bz <= Math.ceil(z + 0.35) - 1; bz++) {
          const key = blockKey({ x: bx, y: by, z: bz });
          const cell = this.cells.get(key);
          if (cell) nearFeet.set(key, cell);
        }
      }
    }
    const support = worldFromObservation({ ...observation, cells: nearFeet }).supportAtFeet(observation.pose).status;
    observation.support = support === 'blocked' ? 'supported' : support === 'clear' ? 'unsupported' : 'unknown';
    observation.supported = observation.support === 'supported';
    return observation;
  }

  async observe(options?: ObserveOptions): Promise<WorldObservation> {
    options?.signal?.throwIfAborted();
    if (options?.deadline !== undefined && this.clock.now() > options.deadline) throw new Error('observation-deadline-exceeded');
    return this.peek();
  }

  async submit(plan: MotionPlan) {
    return { commandId: plan.commandId, accepted: false, reason: 'read-only-body-projection', observedRevision: String(this.revision) };
  }
  async release(): Promise<void> { /* This port never owns inputs. */ }
}
