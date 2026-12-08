import type { BodyContext } from '../contracts/index.js';
import { bodyContextKey } from '../contracts/context.js';
import type { BodyPort, BodySource, WorldObservation } from './contracts.js';
import { FULL_BODY_HEIGHT, isReal3DObservation } from './contracts.js';
import { SparseVoxelWorld, blockKey } from './geometry.js';
import type { BlockPos, NavRoute, Pose3D, RouteStep, ShapeKind } from './types.js';

import { observationAgeIssue, observationBinding, observationTime } from './observation-authority.js';

export type ObservationConversionIssue = 'not-3d' | 'source-not-authoritative' | 'not-current' | 'observation-gap' | 'stale-or-invalid-clock';

/**
 * Whether one observation may become a planner world. Planning may only
 * consume complete, same-source 3D observations: a planar/legacy sample, a
 * candidate projection, a stale frame or a gapped frame are refused rather
 * than converted with invented cells.
 */
export function observationConversionIssue(observation: WorldObservation): ObservationConversionIssue | undefined {
  if (!isReal3DObservation(observation)) return 'not-3d';
  if (observation.freshness !== 'current') return 'not-current';
  if (observation.gap) return 'observation-gap';
  if (!observationBinding(observation)) return 'source-not-authoritative';
  if (observationAgeIssue(observation, observationTime(observation))) return 'stale-or-invalid-clock';
  return undefined;
}

/**
 * Copy the cells of one observation into a planner world without asserting
 * anything about freshness. Callers that make control decisions must use
 * `worldFromObservation`, which refuses an unusable frame.
 */
export function worldFromObservationCells(observation: WorldObservation, now: () => number = () => observation.observedAt): SparseVoxelWorld {
  const source = observation.source === 'legacy-simulated' || observation.source === 'synthetic' ? 'fixture' : observation.source;
  const world = new SparseVoxelWorld(observation.context, {
    id: `body-observation:${observation.source}`,
    registryVersion: observation.revision,
    source,
    approximate: observation.source !== 'observed-server',
  }, now);
  for (const cell of observation.cells.values()) {
    if (cell.cell === 'free') world.setAir(cell.pos);
    else if (cell.cell === 'blocked') world.setBlock(cell.pos, cell.shape === 'lower_slab' || cell.shape === 'upper_slab' ? cell.shape : 'full_cube', cell.block);
    else if (cell.cell === 'unknown') world.setUnknown(cell.pos);
    else world.setUnsupported(cell.pos);
  }
  return world;
}

/**
 * Build a planner world strictly from one complete, same-source 3D
 * observation. Cells missing from the observation stay unknown; they are never
 * promoted to air, and a frame that cannot stand for the body is refused with
 * `observation-<issue>` instead of being converted.
 */
export function worldFromObservation(observation: WorldObservation, now: () => number = () => observation.observedAt): SparseVoxelWorld {
  const issue = observationConversionIssue(observation);
  if (issue) throw new Error(`observation-${issue}`);
  return worldFromObservationCells(observation, now);
}

export function observationUsable(observation: WorldObservation, options: { maxAgeMs: number; now: number; context?: BodyContext; body?: BodyPort }): { ok: boolean; reason?: string } {
  if (observation.freshness !== 'current') return { ok: false, reason: `observation-${observation.freshness}` };
  if (observation.gap) return { ok: false, reason: 'observation-gap' };
  if (options.context && bodyContextKey(observation.context) !== bodyContextKey(options.context)) return { ok: false, reason: 'observation-context-mismatch' };
  const age = observationAgeIssue(observation, options.now, options.maxAgeMs);
  if (age) return { ok: false, reason: age };
  if (!observationBinding(observation, options.body, options.context)) return { ok: false, reason: 'observation-binding-unavailable' };
  return { ok: true };
}

export { bodyContextKey };

/**
 * Final arrival is a continuous Vec3 check around the block centre, not merely
 * "the same discrete block". 0.25 block is the default engineering tolerance.
 * The planner's block nodes remain planning anchors only.
 */
export const DEFAULT_ARRIVAL_TOLERANCE = 0.25;

export function targetCenter(target: BlockPos): Pose3D {
  return centerOf(target);
}

/** True only when the observed pose is within `tolerance` of the target centre. */
export function withinArrivalTolerance(pose: Pose3D, target: BlockPos, tolerance = DEFAULT_ARRIVAL_TOLERANCE): boolean {
  const center = centerOf(target);
  return poseDistance(pose, center) <= tolerance;
}

/** Horizontal distance from the pose to the target block centre. */
export function horizontalTargetDistance(pose: Pose3D, target: BlockPos): number {
  const center = centerOf(target);
  return horizontalDistance(pose, center);
}

export function poseBlock(pose: Pose3D): BlockPos {
  return { x: Math.floor(pose.x), y: Math.floor(pose.y + 0.001), z: Math.floor(pose.z) };
}

export function centerOf(pos: BlockPos): Pose3D {
  return { x: pos.x + 0.5, y: pos.y, z: pos.z + 0.5, yaw: 0, pitch: 0 };
}

export function horizontalDistance(a: { x: number; z: number }, b: { x: number; z: number }): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

export function poseDistance(a: Pose3D, b: Pose3D): number {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2);
}

export function stepTarget(step: RouteStep): Pose3D {
  return centerOf(step.edge.to);
}

export function stepMatchesPose(step: RouteStep, pose: Pose3D): boolean {
  const block = poseBlock(pose);
  return block.x === step.edge.to.x && block.y === step.edge.to.y && block.z === step.edge.to.z;
}

/**
 * Landing check for one grid edge. The body must be inside the destination
 * cell, supported vertically, and within tolerance along the travel axis. The
 * perpendicular offset is not required to be near the centre: a body that
 * starts off-centre in that axis cannot correct it with a cardinal walk, and
 * demanding a radial centre would make ordinary starts fail and overshoot.
 */
export function stepLanded(step: RouteStep, pose: Pose3D): boolean {
  const block = poseBlock(pose);
  if (block.x !== step.edge.to.x || block.y !== step.edge.to.y || block.z !== step.edge.to.z) return false;
  if (Math.abs(pose.y - step.edge.to.y) > 0.2) return false;
  const from = centerOf(step.edge.from);
  const to = centerOf(step.edge.to);
  if (to.x !== from.x) return step.edge.to.x > step.edge.from.x ? pose.x >= to.x - step.landingTolerance : pose.x <= to.x + step.landingTolerance;
  if (to.z !== from.z) return step.edge.to.z > step.edge.from.z ? pose.z >= to.z - step.landingTolerance : pose.z <= to.z + step.landingTolerance;
  return horizontalDistance(pose, to) <= step.landingTolerance;
}

/** World-space direction of an edge, used for turning and body-relative input. */
export function stepDirection(step: RouteStep): { x: number; y: number; z: number } {
  return { x: step.edge.to.x - step.edge.from.x, y: step.edge.to.y - step.edge.from.y, z: step.edge.to.z - step.edge.from.z };
}

/** Body-relative yaw convention used by the simulated adapter: yaw 0 faces +X, yaw 90 faces +Z. */
export function expectedYaw(direction: { x: number; z: number }): number {
  return (Math.atan2(direction.z, direction.x) * 180) / Math.PI;
}

export function yawDelta(from: number, to: number): number {
  let delta = ((to - from + 540) % 360) - 180;
  if (Object.is(delta, -180)) delta = 180;
  return delta;
}

export function normalizeYaw(yaw: number): number {
  return ((yaw % 360) + 360) % 360;
}

/** Zero-based edge-relative progress, clamped to [0,1]; used for stall detection. */
export function edgeProgress(step: RouteStep, pose: Pose3D): number {
  const from = centerOf(step.edge.from);
  const to = centerOf(step.edge.to);
  const total = horizontalDistance(from, to);
  if (total === 0) return 1;
  const travelled = total - horizontalDistance(pose, to);
  return Math.max(0, Math.min(1, travelled / total));
}

export function routeSummary(route: NavRoute) {
  return {
    status: route.status,
    steps: route.steps.length,
    observationRevision: route.observationRevision,
    snapshotRevision: route.snapshotRevision,
    supportedActions: route.supportedActions,
    dependencies: route.dependencies.length,
    landingTolerance: route.steps[0]?.landingTolerance,
    reason: route.reason,
  };
}

export type TemporaryFailure = { edgeId: string; reason: string; until: number; signature: string; attempts: number; avoid: boolean };

export function blockedEdgeKey(step: RouteStep): string {
  return step.edge.edgeId;
}

export function preconditionKeys(step: RouteStep): string[] {
  return [blockKey(step.edge.to), step.expected.support, ...step.expected.clearance, ...(step.expected.takeoffHeadroom ?? [])];
}

export type { BodySource, ShapeKind };
export { FULL_BODY_HEIGHT };
