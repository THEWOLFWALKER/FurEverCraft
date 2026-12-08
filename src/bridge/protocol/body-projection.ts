import { z } from 'zod';
import type { GeometryPhysicsPort, ProtocolFrame, PacketDecodeResult } from '../../compat/ports.js';
import type { ResolvedBundle } from '../../compat/registry.js';
import type { BodyContext, Clock } from '../../contracts/index.js';
import type { BodyAdapter, MotionPlan, ObserveOptions, ObservedCell, WorldObservation } from '../../motor/contracts.js';
import { normalizeYaw, worldFromObservationCells } from '../../motor/route.js';
import { registerObservationProducer } from '../../motor/observation-authority.js';
import { blockKey } from '../../motor/geometry.js';
import type { Pose3D, Vec3 } from '../../motor/types.js';
import type { DecodedFrame } from '../observer/framing.js';
import type { CandidatePlayEvent } from '../observer/candidate-play.js';
import type { DimensionLayout } from '../../compat/target-registry-data.js';

const vector = z.object({ x: z.number().finite(), y: z.number().finite(), z: z.number().finite() }).strict();
const rotation = z.object({ yaw: z.number().finite(), pitch: z.number().finite() }).strict();
const position = vector.refine(value => [value.x, value.y, value.z].every(axis => Math.abs(axis) <= 32_000_000), 'position-outside-safe-range');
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
const spawn = z.object({ dimension: z.string().min(1), dimensionType: z.number().int().nonnegative() }).strict();
const health = z.object({ dead: z.boolean() }).strict();

const fullCube = [0, 0, 0, 1, 1, 1];
const lowerSlab = [0, 0, 0, 1, 0.5, 1];
const upperSlab = [0, 0.5, 0, 1, 1, 1];
const MAX_FEEDBACK_SILENCE_MS = 5_000;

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
  columnLayout?: DimensionLayout;
  /** Parsed from this connection's CONFIGURATION baseline. */
  dimensionLayouts?: readonly (DimensionLayout | null)[];
  /** Allow client reports as short-lived feedback only in a controlled simulation. */
  syntheticContinuousMotion?: boolean;
  /** Live feedback requires explicit opt-in and a verified complete protocol capability. */
  continuousClientFeedback?: boolean;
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
  private readonly columns = new Map<string, Uint32Array[]>();
  private readonly playerSlots = new Map<number, number>();
  private pending?: PoseAnchor;
  private anchor?: PoseAnchor & { observedAt: number; evidence: NonNullable<WorldObservation['poseEvidence']> };
  private revision = 0n;
  private worldRevision = 0n;
  readonly #diagnosticProducer?: ReturnType<typeof registerObservationProducer>;
  private retired = false;
  private dead = false;
  private dimensionLayout?: DimensionLayout;
  private volumeOrigin?: string;
  private readonly continuousClientFeedback: boolean;

  constructor(options: Options) {
    this.options = { ...options };
    this.context = Object.freeze({ ...options.context });
    this.source = options.synthetic ? 'synthetic' : 'observed-server';
    this.clock = options.clock;
    if (options.synthetic) this.#diagnosticProducer = registerObservationProducer(this, this.clock, 'synthetic');
    this.maxCells = options.maxCells ?? 8192;
    this.maxPoseAgeMs = options.maxPoseAgeMs ?? 1000;
    this.continuousClientFeedback = options.synthetic ? options.syntheticContinuousMotion === true
      : options.continuousClientFeedback === true && options.bundle.assess(['protocol.decode']).available;
    this.dimensionLayout = options.columnLayout && { ...options.columnLayout };
    this.geometry = options.synthetic ? options.syntheticGeometry
      : options.bundle.assess(['geometry.static']).available ? options.bundle.components.geometryPhysics : undefined;
    if (!options.sessionId || !options.registryEpoch || !Number.isSafeInteger(this.maxCells) || this.maxCells < 1
      || !Number.isFinite(this.maxPoseAgeMs) || this.maxPoseAgeMs <= 0) throw new Error('invalid-body-projection-config');
    const layouts = [options.columnLayout, ...(options.dimensionLayouts ?? [])];
    if (layouts.length > 129 || layouts.some(layout => layout && (!Number.isSafeInteger(layout.minSectionY)
      || Math.abs(layout.minSectionY) > 4096 || !Number.isInteger(layout.sectionCount)
      || layout.sectionCount < 1 || layout.sectionCount > 32))) throw new Error('invalid-column-layout');
    this.options = { ...this.options, dimensionLayouts: options.dimensionLayouts?.map(layout => layout && { ...layout }) };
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
        if (result.affectedDomains.includes('all') || result.affectedDomains.includes('blocks')) {
          this.cells.clear(); this.columns.clear(); this.volumeOrigin = undefined;
        }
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
    this.#diagnosticProducer?.retire();
    this.clearWorld();
  }

  private clearWorld(): void {
    this.anchor = this.pending = undefined;
    this.cells.clear();
    this.columns.clear();
    this.volumeOrigin = undefined;
    this.playerSlots.clear();
    this.revision++;
    this.worldRevision++;
  }

  playerSlotCount(slot: number): number | undefined { return this.playerSlots.get(slot); }

  private bodyRotation(value?: { yaw: number; pitch: number }) {
    if (!value || this.options.synthetic) return value;
    // Java wire yaw zero faces south (+Z); Motor yaw zero faces east (+X).
    return { ...value, yaw: normalizeYaw(value.yaw + 90) };
  }

  private project(kind: string, payload: Record<string, unknown>, direction: ProtocolFrame['direction']): boolean {
    if (this.dead && !kind.startsWith('lifecycle.')) return true;
    if (direction === 'client-to-server') {
      if (kind === 'position.client-motion') {
        const movement = motion.safeParse(payload);
        if (!movement.success) return false;
        const anchor = this.anchor;
        const pose = anchor?.pose;
        const changed = { ...movement.data.position, ...this.bodyRotation(movement.data.rotation) };
        const now = this.clock.now();
        const elapsed = anchor === undefined ? undefined : now - anchor.observedAt;
        const point = movement.data.position;
        // A brief silence ages the published sample. Contiguous bounded feedback can
        // resume within this longer window, but a lost frame or prolonged silence cannot.
        const continuous = elapsed !== undefined && elapsed >= 0 && elapsed <= Math.max(this.maxPoseAgeMs, MAX_FEEDBACK_SILENCE_MS);
        const bounded = !point || !anchor || Math.hypot(point.x - anchor.pose.x, point.y - anchor.pose.y, point.z - anchor.pose.z) <= 8;
        if (anchor && this.continuousClientFeedback && continuous && bounded && Object.keys(changed).length) {
          this.anchor = { ...anchor, pose: { ...anchor.pose, ...changed },
            observedAt: point ? now : anchor.observedAt, evidence: point ? 'client-feedback' : anchor.evidence };
          this.revision++;
          this.refreshVolume(this.anchor.pose);
        } else if (pose && (!bounded || Object.entries(changed).some(([axis, value]) => pose[axis as keyof Pose3D] !== value))) {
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
      const pose = { ...ack.data.position, ...this.bodyRotation(ack.data.rotation)! };
      if (Object.keys(pose).every(axis => pose[axis as keyof Pose3D] === pending.pose[axis as keyof Pose3D])) {
        this.anchor = { ...pending, observedAt: this.clock.now(), evidence: 'server-anchor' };
        this.revision++;
        this.refreshVolume(this.anchor.pose);
      }
      return true;
    }
    switch (kind) {
      case 'lifecycle.join-world':
      case 'lifecycle.respawn': {
        const parsed = spawn.safeParse(payload);
        if (!parsed.success) return false;
        if (!this.options.synthetic && (kind === 'lifecycle.respawn' || parsed.data.dimension !== this.context.dimension)) {
          this.invalidate(); // Verified composition must bind a new body scope before proceeding.
          return true;
        }
        this.dead = false;
        this.clearWorld();
        if (this.options.dimensionLayouts) this.dimensionLayout = this.options.dimensionLayouts[parsed.data.dimensionType] ?? undefined;
        return true;
      }
      case 'lifecycle.health': {
        const parsed = health.safeParse(payload);
        if (!parsed.success) return false;
        if (parsed.data.dead && !this.dead) {
          this.dead = true;
          if (this.options.synthetic) this.clearWorld(); else this.invalidate();
        }
        return true;
      }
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
          this.pending = { teleportId: next.data.teleportId, pose: { ...next.data.position, ...this.bodyRotation(next.data.rotation)! }, velocity: next.data.velocity };
        }
        this.revision++;
        return true;
      }
      case 'blocks.delta': {
        const parsed = delta.safeParse(payload);
        if (!parsed.success) return false;
        this.revision++;
        this.worldRevision++;
        for (const { stateId, ...pos } of parsed.data.cells) {
          const layout = this.dimensionLayout;
          const key = `${Math.floor(pos.x / 16)},${Math.floor(pos.z / 16)}`;
          const section = layout && this.columns.get(key)?.[Math.floor(pos.y / 16) - layout.minSectionY];
          if (section) section[this.sectionIndex(pos.x, pos.y, pos.z)] = stateId;
          this.setCell(stateId, pos);
        }
        return true;
      }
      case 'blocks.unload': {
        const parsed = chunk.safeParse(payload);
        if (!parsed.success) return false;
        this.worldRevision++;
        this.clearColumn(parsed.data.x, parsed.data.z);
        this.columns.delete(`${parsed.data.x},${parsed.data.z}`);
        this.revision++;
        return true;
      }
      case 'blocks.column': {
        const parsed = column.safeParse(payload);
        if (!parsed.success) return false;
        const { x, z, sections } = parsed.data;
        this.clearColumn(x, z);
        const key = `${x},${z}`;
        this.columns.delete(key);
        this.revision++;
        this.worldRevision++;
        const layout = this.dimensionLayout;
        const origin = (this.anchor ?? this.pending)?.pose;
        if (!layout || sections.length !== layout.sectionCount) return true;
        this.columns.set(key, sections.map(section => section.slice()));
        if (this.columns.size > 16) {
          // Prefer keeping columns closest to the current anchor. Never infer the
          // contents of an evicted column from a neighbor.
          let evict = this.columns.keys().next().value!;
          if (origin) {
            const cx = Math.floor(origin.x / 16), cz = Math.floor(origin.z / 16);
            let distance = -1;
            for (const id of this.columns.keys()) {
              const [bx, bz] = id.split(',').map(Number) as [number, number];
              const candidate = Math.abs(bx - cx) + Math.abs(bz - cz);
              if (candidate > distance) { distance = candidate; evict = id; }
            }
          }
          this.columns.delete(evict);
          const [bx, bz] = evict.split(',').map(Number) as [number, number];
          this.clearColumn(bx, bz);
        }
        if (origin) this.refreshVolume(origin, true);
        return true;
      }
      default: return true;
    }
  }

  private sectionIndex(x: number, y: number, z: number): number { return ((y & 15) << 8) | ((z & 15) << 4) | (x & 15); }

  private refreshVolume(origin: Vec3, force = false): void {
    const layout = this.dimensionLayout;
    if (!layout || !this.columns.size) return;
    const x = Math.floor(origin.x), y = Math.floor(origin.y), z = Math.floor(origin.z);
    const center = `${x},${y},${z}`;
    if (!force && center === this.volumeOrigin) return;
    this.volumeOrigin = center;
    for (let bx = x - 7; bx <= x + 7; bx++) {
      for (let bz = z - 7; bz <= z + 7; bz++) {
        const sections = this.columns.get(`${Math.floor(bx / 16)},${Math.floor(bz / 16)}`);
        if (!sections) continue;
        for (let by = y - 2; by <= y + 4; by++) {
          const section = sections[Math.floor(by / 16) - layout.minSectionY];
          const pos = { x: bx, y: by, z: bz };
          if (section && !this.cells.has(blockKey(pos))) this.setCell(section[this.sectionIndex(bx, by, bz)]!, pos);
        }
      }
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
      context: { ...this.context }, bindingGeneration: this.context.connectionEpoch,
      dimension: this.context.dimension, revision: String(this.revision), observedAt: anchor.observedAt,
      poseEvidence: anchor.evidence,
      pose: { ...anchor.pose }, velocity: { ...anchor.velocity }, supported: false, support: 'unknown',
      freshness: age >= 0 && age <= this.maxPoseAgeMs ? 'current' : 'stale', gap: false,
      source: this.source, threeDimensional: true, coordinateMapping: 'world-xyz',
      cells: new Map([...this.cells].map(([key, cell]) => [key, { ...cell, pos: { ...cell.pos } }])),
      worldRevision: String(this.worldRevision),
      inventoryEvidence: { evidence: 'missing', reason: 'inventory-complete-baseline-unavailable' },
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
    // Geometry only: this projection may be the explicitly synthetic candidate replay, which is
    // never a planner authority. The strict conversion stays in the control path.
    const support = worldFromObservationCells({ ...observation, cells: nearFeet }).supportAtFeet(observation.pose).status;
    observation.support = support === 'blocked' ? 'supported' : support === 'clear' ? 'unsupported' : 'unknown';
    observation.supported = observation.support === 'supported';
    return this.#diagnosticProducer?.sample(this.#diagnosticProducer.bind(this), observation) ?? observation;
  }

  async observe(options?: ObserveOptions): Promise<WorldObservation> {
    options?.signal?.throwIfAborted();
    if (options?.deadline !== undefined && this.clock.now() > options.deadline) throw new Error('observation-deadline-exceeded');
    return this.peek();
  }

  readonly reportsMotionDispatch = true;
  async submit(plan: MotionPlan) {
    return { commandId: plan.commandId, accepted: false, reason: 'read-only-body-projection', observedRevision: String(this.revision) };
  }
  async release(): Promise<void> { /* This port never owns inputs. */ }
}
