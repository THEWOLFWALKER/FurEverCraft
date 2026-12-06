import type { ClientBridgeCapabilities } from '../bridge/capabilities.js';
import { nextId, SystemClock, type Clock } from '../contracts/index.js';
import type { BodyAdapter, ObserveOptions, WorldObservation } from '../motor/contracts.js';
import { getAttachedBodyAdapter, isReal3DObservation, resolveTarget3D } from '../motor/contracts.js';
import type { BlockPos } from '../motor/types.js';
import { MotionController, type ControlBudget, type MotorFactory, type NavigationResult as BodyControllerResult, type TargetRevision } from '../motor/controller.js';
import type { BeginSkillEffect } from './skills.js';
import { observationUsable, poseBlock, poseDistance, worldFromObservation } from '../motor/route.js';

export type NavigationResult = { executionId: string; status: 'succeeded' | 'failed'; path: string[]; reason?: string };

/**
 * Legacy 2D planar navigation. Kept only for the explicitly simulated/legacy
 * profile and the offline demo; production movement goes through
 * `navigateToBody` and the asynchronous 3D body contract. This function must
 * never be used as evidence of 3D control.
 */
export function navigate(bridge: ClientBridgeCapabilities, target: { x: number; y: number }, budget = 3, onDispatch?: () => void): NavigationResult {
  const executionId = nextId('exec');
  const path: string[] = [];
  for (let attempt = 0; attempt <= budget; attempt++) {
    const q = [{ x: bridge.position.x, y: bridge.position.y, path: [] as string[] }];
    const seen = new Set([`${bridge.position.x},${bridge.position.y}`]);
    let found: string[] | undefined;
    while (q.length) {
      const n = q.shift()!;
      if (n.x === target.x && n.y === target.y) { found = n.path; break; }
      for (const [dx, dy] of [[0, 1], [1, 0], [0, -1], [-1, 0]]) {
        const x = n.x + dx, y = n.y + dy, k = `${x},${y}`;
        if (x >= 0 && y >= 0 && x < bridge.size && y < bridge.size && !seen.has(k) && bridge.cell(x, y) === 'free') { seen.add(k); q.push({ x, y, path: [...n.path, k] }); }
      }
    }
    if (!found) return { executionId, status: 'failed', path, reason: 'no-known-path' };
    try {
      for (const k of found) {
        const [x, y] = k.split(',').map(Number) as [number, number];
        const before = `${bridge.position.x},${bridge.position.y}`;
        onDispatch?.();
        bridge.walk(x, y);
        // A silent drop leaves the body in place; the step did not happen, so the route is void.
        if (`${bridge.position.x},${bridge.position.y}` === before) return { executionId, status: 'failed', path, reason: 'walk-dropped' };
        path.push(k);
      }
      // Success means the body actually reached the target, not that the planned steps ran.
      if (bridge.position.x !== target.x || bridge.position.y !== target.y) return { executionId, status: 'failed', path, reason: 'target-not-reached' };
      return { executionId, status: 'succeeded', path };
    } catch {
      if (attempt === budget) return { executionId, status: 'failed', path, reason: 'replan-budget-exhausted' };
    }
  }
  return { executionId, status: 'failed', path, reason: 'unreachable' };
}

export type BodyNavigationOptions = {
  leaseId: string;
  ownerToken: string;
  tolerance?: number;
  /** Local replan budget; defaults to the controller's bounded default. */
  maxReplans?: number;
  budget?: Partial<ControlBudget>;
  /** Injected Motor writer factory for every executed edge. */
  motor?: MotorFactory;
  onDispatch?: () => void;
  signal?: AbortSignal;
  isPaused?: () => boolean;
  watch?: () => string | undefined;
  targetRevision?: TargetRevision;
  onLeaseRevoke?: (reason: string) => void;
  onProgress?: (stage: 'plan' | 'execute' | 'verify', completed: number, total: number, message: string) => void;
};

class BodyOperationInterrupted extends Error {
  constructor(readonly status: 'canceled' | 'failed', message: string) { super(message); }
}

/** Bound adapter calls even if the implementation ignores the supplied signal. */
async function bodyOperation<T>(
  clock: Clock, signal: AbortSignal | undefined, name: string,
  operation: (options: ObserveOptions) => Promise<T>, timeoutMs = 1_000,
): Promise<T> {
  const controller = new AbortController();
  const deadline = clock.now() + timeoutMs;
  let timer: string | undefined;
  let wallTimer: ReturnType<typeof setTimeout> | undefined;
  let cancel: () => void = () => undefined;
  const interrupted = new Promise<never>((_, reject) => {
    const finish = (error: BodyOperationInterrupted) => {
      reject(error);
      controller.abort(error);
    };
    cancel = () => finish(new BodyOperationInterrupted('canceled', 'canceled'));
    const timeout = () => finish(new BodyOperationInterrupted('failed', `${name}-timeout`));
    if (signal?.aborted) { cancel(); return; }
    signal?.addEventListener('abort', cancel, { once: true });
    timer = clock.schedule(deadline, timeout);
    wallTimer = setTimeout(timeout, timeoutMs);
  });
  try {
    const result = await Promise.race([interrupted, Promise.resolve().then(() => {
      if (controller.signal.aborted) throw controller.signal.reason;
      return operation({ signal: controller.signal, deadline });
    })]);
    if (controller.signal.aborted) throw controller.signal.reason;
    return result;
  } finally {
    if (timer !== undefined) clock.cancel(timer);
    if (wallTimer !== undefined) clearTimeout(wallTimer);
    signal?.removeEventListener('abort', cancel);
  }
}

function readFailure(error: unknown): BodyOperationInterrupted {
  return error instanceof BodyOperationInterrupted ? error : new BodyOperationInterrupted('failed', 'body-observation-unavailable');
}

export type ResolvedNavigationTarget = { target: BlockPos; mapping: 'explicit-xyz' | 'planar-xz-current-y' | 'legacy-2d-xz'; derived: boolean; observation: WorldObservation };

/** Resolve a caller target against one observation, recording how any planar legacy input was mapped. */
export async function resolveNavigationTarget(
  body: BodyAdapter,
  target: { x: number; y: number; z?: number },
  options: { signal?: AbortSignal; clock?: Clock; timeoutMs?: number } = {},
): Promise<ResolvedNavigationTarget> {
  const clock = options.clock ?? body.clock ?? new SystemClock();
  const observation = await bodyOperation(clock, options.signal, 'observation', read => body.observe(read), options.timeoutMs);
  const resolved = resolveTarget3D(observation, target);
  return { ...resolved, observation };
}

/**
 * P11/P12: plan and execute a 3D route through the injected body adapter. The
 * controller re-observes, re-validates and locally replans; this helper only
 * maps the outcome and records route evidence.
 */
export async function navigateBody(body: BodyAdapter, clock: Clock, target: BlockPos, options: BodyNavigationOptions): Promise<BodyControllerResult & { executionId: string; path: string[] }> {
  const executionId = nextId('exec');
  const controller = new MotionController(body, clock, {
    ...(options.budget ? { budget: options.budget } : {}),
    ...(options.maxReplans !== undefined ? { budget: { ...(options.budget ?? {}), maxReplans: options.maxReplans } } : {}),
    ...(options.motor ? { motor: options.motor } : {}),
    onDispatch: options.onDispatch,
    ...(options.onLeaseRevoke ? { onLeaseRevoke: options.onLeaseRevoke } : {}),
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
  });
  const result = await controller.run({
    target,
    leaseId: options.leaseId,
    ownerToken: options.ownerToken,
    ...(options.tolerance !== undefined ? { tolerance: options.tolerance } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.isPaused ? { isPaused: options.isPaused } : {}),
    ...(options.watch ? { watch: options.watch } : {}),
    ...(options.targetRevision ? { targetRevision: options.targetRevision } : {}),
  });
  const path = (result.route?.steps ?? []).map(step => `${step.edge.to.x},${step.edge.to.y},${step.edge.to.z}`);
  return { ...result, executionId, path };
}

/**
 * Resolve a caller target and execute it. Explicit `z` is used verbatim; a
 * planar `x/y` is mapped explicitly to world x/z at the current y and the
 * mapping is returned, never silently padded with `z = 0`.
 */
export async function navigateToBody(
  body: BodyAdapter,
  clock: Clock,
  target: { x: number; y: number; z?: number },
  options: BodyNavigationOptions,
): Promise<BodyControllerResult & { executionId: string; path: string[]; targetMapping?: ResolvedNavigationTarget['mapping']; derivedTarget?: boolean; target: BlockPos | null }> {
  let resolved;
  try { resolved = await resolveNavigationTarget(body, target, { clock, signal: options.signal, timeoutMs: options.budget?.observeTimeoutMs }); }
  catch (error) { const failure = readFailure(error); return failedNavigation(failure.message, failure.status); }
  const result = await navigateBody(body, clock, resolved.target, options);
  return { ...result, targetMapping: resolved.mapping, derivedTarget: resolved.derived, target: resolved.target };
}

/** Navigate to a remembered place. Missing capability or place fails closed. */
export async function returnToPlaceBody(
  body: BodyAdapter,
  clock: Clock,
  placeId: string,
  options: BodyNavigationOptions,
): Promise<BodyControllerResult & { executionId: string; path: string[]; placeId: string }> {
  if (!body.findPlace) {
    return { ...failedNavigation('place-navigation-capability-unavailable'), placeId };
  }
  const findPlace = body.findPlace.bind(body);
  let place;
  try { place = await bodyOperation(clock, options.signal, 'place-lookup', () => findPlace(placeId)); }
  catch (error) { const failure = readFailure(error); return { ...failedNavigation(failure.message, failure.status), placeId }; }
  if (!place) return { ...failedNavigation(`unknown-place:${placeId}`), placeId };
  const result = await navigateBody(body, clock, place, options);
  return { ...result, placeId };
}

/** Choose a deterministic reachable frontier cell from the observed local volume. */
export function selectExploreTarget(body: BodyAdapter, observation: WorldObservation, radius: number, now = observation.observedAt): BlockPos | undefined {
  const usable = observationUsable(observation, { maxAgeMs: 500, now, context: body.context });
  if (!usable.ok || !isReal3DObservation(observation)) return undefined;
  const world = worldFromObservation(observation);
  const origin = poseBlock(observation.pose);
  let best: { pos: BlockPos; distance: number } | undefined;
  for (const cell of observation.cells.values()) {
    if (cell.cell !== 'free') continue;
    const dx = Math.abs(cell.pos.x - origin.x), dz = Math.abs(cell.pos.z - origin.z), dy = Math.abs(cell.pos.y - origin.y);
    // Only same-level frontiers are executable with the current walk/jump profile;
    // a cell one block down would need a controlled drop, which is disabled.
    if (dx > radius || dz > radius || dy !== 0) continue;
    if (dx + dz === 0) continue;
    if (world.support(cell.pos).status !== 'blocked') continue;
    if (world.queryAabb({ minX: cell.pos.x + 0.15, minY: cell.pos.y, minZ: cell.pos.z + 0.15, maxX: cell.pos.x + 0.85, maxY: cell.pos.y + 1.8, maxZ: cell.pos.z + 0.85 }).status !== 'clear') continue;
    const distance = dx + dz;
    if (!best || distance > best.distance) best = { pos: { ...cell.pos }, distance };
  }
  return best?.pos;
}

/** Observe, choose a frontier, then drive it through the same motor chain. */
export async function exploreBody(
  body: BodyAdapter,
  clock: Clock,
  radius: number,
  options: BodyNavigationOptions,
): Promise<BodyControllerResult & { executionId: string; path: string[]; exploreTarget?: BlockPos }> {
  let observation;
  try { observation = await bodyOperation(clock, options.signal, 'observation', read => body.observe(read), options.budget?.observeTimeoutMs); }
  catch (error) { const failure = readFailure(error); return failedNavigation(failure.message, failure.status); }
  const usable = observationUsable(observation, { maxAgeMs: 500, now: clock.now(), context: body.context });
  if (!isReal3DObservation(observation) || !usable.ok) {
    return { ...failedNavigation(usable.reason ?? 'legacy-observation-not-3d') };
  }
  const target = selectExploreTarget(body, observation, radius, clock.now());
  if (!target) {
    return { ...failedNavigation('no-executable-frontier') };
  }
  const result = await navigateBody(body, clock, target, options);
  return { ...result, exploreTarget: target };
}

export type GatherBodyResult = {
  executionId: string;
  status: 'confirmed' | 'partial' | 'ambiguous' | 'failed' | 'canceled';
  reason?: string;
  target?: BlockPos;
  navigation?: { executionId: string; status: string; path: string[]; reason?: string };
  collected: number;
  items: string[];
  observedFree: boolean;
};

export type GatherBodyOptions = BodyNavigationOptions & {
  /** Called after navigation and immediately before the durable-effect dispatch boundary. */
  onBeforeDig?: (target: BlockPos) => void;
  beginEffect?: BeginSkillEffect;
};

/**
 * P11 gather path: find an observed block, navigate to a supported standing
 * cell next to it through the motor chain, then dig. Success requires an
 * observation showing the target free; an accepted dig receipt alone is not
 * evidence.
 */
export async function gatherBody(body: BodyAdapter, clock: Clock, block: string, options: GatherBodyOptions): Promise<GatherBodyResult> {
  const executionId = nextId('exec');
  let target: BlockPos | undefined;
  let navigation: GatherBodyResult['navigation'];
  const result = (
    status: GatherBodyResult['status'], reason?: string,
    collected = 0, items: string[] = [], observedFree = false,
  ): GatherBodyResult => ({ executionId, status, reason, target, navigation, collected, items, observedFree });
  const look = () => bodyOperation(clock, options.signal, 'observation', read => body.observe(read), options.budget?.observeTimeoutMs);
  if (!body.findBlock || !body.digBlock) return result('failed', 'gather-capability-unavailable');
  const findBlock = body.findBlock.bind(body);
  const digBlock = body.digBlock.bind(body);
  const context = { ...body.context };
  const usable = (observation: WorldObservation) => observationUsable(observation, { maxAgeMs: 500, now: clock.now(), context });
  let observation: WorldObservation;
  try {
    target = await bodyOperation(clock, options.signal, 'block-lookup', () => findBlock(block));
    if (!target) return result('failed', `no-observed-block:${block}`);
    observation = await look();
  } catch (error) {
    const failure = readFailure(error);
    return result(failure.status, failure.message);
  }
  const initial = usable(observation);
  if (!isReal3DObservation(observation) || !initial.ok) return result('failed', initial.reason ?? 'legacy-observation-not-3d');

  const stand = standingPosition(observation, target);
  if (!stand) return result('failed', 'no-supported-standing-cell');
  const current = poseBlock(observation.pose);
  if (stand.x !== current.x || stand.y !== current.y || stand.z !== current.z) {
    const moved = await navigateBody(body, clock, stand, options);
    navigation = { executionId: moved.executionId, status: moved.status, path: moved.path, reason: moved.reason };
    if (moved.status !== 'confirmed') return result(moved.status === 'canceled' ? 'canceled' : 'failed', moved.reason ?? 'navigation-failed');
  }
  let beforeDig: WorldObservation;
  try { beforeDig = await look(); }
  catch (error) { const failure = readFailure(error); return result(failure.status, failure.message); }
  const fresh = usable(beforeDig);
  if (!isReal3DObservation(beforeDig) || !fresh.ok) return result('failed', fresh.reason ?? 'legacy-observation-not-3d');
  const standing = poseBlock(beforeDig.pose);
  if (standing.x !== stand.x || standing.y !== stand.y || standing.z !== stand.z) return result('failed', 'standing-position-changed');
  const spot = target;
  const key = `${spot.x},${spot.y},${spot.z}`;
  const targetCell = beforeDig.cells.get(key);
  if (targetCell?.cell !== 'blocked' || (targetCell.block !== undefined && targetCell.block !== block)) {
    return result('failed', 'target-not-observed-blocked');
  }
  const inventoryBefore = body.inventory;
  options.onBeforeDig?.(spot);
  let settle: ReturnType<BeginSkillEffect> | undefined;
  let dispatched = false;
  let outcome: GatherBodyResult;
  let evidence: Record<string, unknown> = {};
  try {
    const receipt = await bodyOperation(clock, options.signal, 'dig-dispatch', request => {
      settle = options.beginEffect?.(spot);
      dispatched = true;
      return digBlock(spot, block, request);
    });
    evidence = { commandId: receipt.commandId };
    if (receipt.ambiguous || (receipt.accepted && !receipt.commandId)) {
      outcome = result('ambiguous', 'dig-receipt-indeterminate');
    } else if (!receipt.accepted) {
      outcome = result('failed', 'dig-rejected');
    } else {
      const after = await look();
      const currentEvidence = usable(after);
      if (!currentEvidence.ok || !isReal3DObservation(after) || after.revision === beforeDig.revision) {
        outcome = result('ambiguous', currentEvidence.reason ?? 'dig-verification-not-current');
      } else {
        const observedFree = after.cells.get(key)?.cell === 'free';
        const collected = Number.isInteger(receipt.collected) && receipt.collected > 0 ? receipt.collected : 0;
        const items = Array.isArray(receipt.items) ? receipt.items : [];
        const inventoryAfter = body.inventory;
        const inventoryDelta = Number.isSafeInteger(inventoryAfter) && Number.isSafeInteger(inventoryBefore)
          ? inventoryAfter! - inventoryBefore! : undefined;
        evidence = { ...evidence, observedFree, inventoryDelta, beforeRevision: beforeDig.revision, afterRevision: after.revision };
        if (!observedFree) outcome = result('partial', 'target-not-observed-free', collected, items);
        else if (collected === 0 || items.length < collected) outcome = result('partial', 'collection-not-observed', collected, items, true);
        else if (inventoryDelta === undefined || inventoryDelta < collected) outcome = result('partial', 'inventory-delta-unconfirmed', collected, items, true);
        else outcome = result('confirmed', undefined, collected, items, true);
      }
    }
  } catch (error) {
    if (!dispatched) {
      if (!(error instanceof BodyOperationInterrupted)) throw error;
      return result(error.status, error.message);
    }
    outcome = result('ambiguous', error instanceof BodyOperationInterrupted ? error.message : 'dig-dispatch-or-verification-failed');
  }
  settle?.(outcome.status, { ...evidence, reason: outcome.reason });
  return outcome;
}

function standingPosition(observation: WorldObservation, target: BlockPos): BlockPos | undefined {
  const world = worldFromObservation(observation);
  const origin = poseBlock(observation.pose);
  let best: { pos: BlockPos; distance: number } | undefined;
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]] as const) {
    const pos = { x: target.x + dx, y: target.y + dy, z: target.z + dz };
    if (world.get(pos).cell !== 'free' && !(pos.x === origin.x && pos.y === origin.y && pos.z === origin.z)) continue;
    if (world.support(pos).status !== 'blocked') continue;
    const clearance = world.queryAabb({ minX: pos.x + 0.15, minY: pos.y, minZ: pos.z + 0.15, maxX: pos.x + 0.85, maxY: pos.y + 1.8, maxZ: pos.z + 0.85 });
    if (clearance.status !== 'clear') continue;
    const distance = Math.abs(pos.x - origin.x) + Math.abs(pos.y - origin.y) + Math.abs(pos.z - origin.z);
    if (!best || distance < best.distance) best = { pos, distance };
  }
  return best?.pos;
}

/** Map a controller result onto the skill contract shape used by `skills.ts`. */
export function toSkillResult(result: BodyControllerResult & { path?: string[]; reason?: string }): { ok: boolean; outcome: 'confirmed' | 'partial' | 'ambiguous' | 'failed' | 'canceled'; value?: unknown; reason?: string } {
  const outcome = result.status === 'confirmed' ? 'confirmed' : result.status === 'partial' ? 'partial' : result.status === 'canceled' ? 'canceled' : 'failed';
  return outcome === 'confirmed'
    ? { ok: true, outcome, value: result }
    : { ok: false, outcome, value: result, ...(result.reason ? { reason: result.reason } : {}) };
}

export type BodySkillResult = { ok: boolean; outcome: 'confirmed' | 'partial' | 'ambiguous' | 'failed' | 'canceled'; value?: unknown; reason?: string };
export type BodySkillContext = {
  bridge: object;
  lease: { leaseId: string; owner: string };
  report: (progress: { stage: 'prepare' | 'dispatch' | 'verify' | 'complete'; completed: number; total?: number; message?: string }) => void;
  beginEffect?: BeginSkillEffect;
  watch?: () => string | undefined;
  isCanceled?: () => boolean;
  isPaused?: () => boolean;
  /** Executor/lifecycle abort signal; forwarded to every 3D observe and controller run. */
  signal?: AbortSignal;
  clock?: Clock;
  motor?: MotorFactory;
  onDispatch?: () => void;
};

/**
 * Production skill adapter. `skills.ts` only needs to call this when an
 * attached BodyAdapter exists:
 *
 *   const body = getAttachedBodyAdapter(ctx.bridge);
 *   if (body) return navigateToSkill(ctx, target);
 *
 * It fails closed when a 3D body is attached but no clock is supplied.
 */
export async function navigateToSkill(ctx: BodySkillContext, target: { x: number; y: number; z?: number }, budget = 3): Promise<BodySkillResult> {
  const body = getAttachedBodyAdapter(ctx.bridge);
  if (!body) return { ok: false, outcome: 'failed', reason: 'body-adapter-unavailable' };
  const clock = body.clock ?? ctx.clock;
  if (!clock) return { ok: false, outcome: 'failed', reason: 'clock-required' };
  const result = await navigateToBody(body, clock, target, {
    leaseId: ctx.lease.leaseId,
    ownerToken: ctx.lease.owner,
    maxReplans: budget,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.motor ? { motor: ctx.motor } : {}), onDispatch: ctx.onDispatch,
    watch: ctx.watch,
    ...(ctx.isPaused ?? ctx.isCanceled ? { isPaused: ctx.isPaused ?? ctx.isCanceled } : {}),
    onProgress: (stage, completed, total, message) => ctx.report({ stage: stage === 'plan' ? 'dispatch' : 'verify', completed, total, message }),
  });
  return toSkillResult(result);
}

export async function returnToPlaceSkill(ctx: BodySkillContext, placeId: string, budget = 3): Promise<BodySkillResult> {
  const body = getAttachedBodyAdapter(ctx.bridge);
  if (!body) return { ok: false, outcome: 'failed', reason: 'body-adapter-unavailable' };
  const clock = body.clock ?? ctx.clock;
  if (!clock) return { ok: false, outcome: 'failed', reason: 'clock-required' };
  const result = await returnToPlaceBody(body, clock, placeId, { leaseId: ctx.lease.leaseId, ownerToken: ctx.lease.owner, maxReplans: budget, watch: ctx.watch, ...(ctx.signal ? { signal: ctx.signal } : {}), ...(ctx.motor ? { motor: ctx.motor } : {}), onDispatch: ctx.onDispatch, ...(ctx.isPaused ?? ctx.isCanceled ? { isPaused: ctx.isPaused ?? ctx.isCanceled } : {}) });
  return toSkillResult(result);
}

export async function exploreAreaSkill(ctx: BodySkillContext, radius: number, budget = 3): Promise<BodySkillResult> {
  const body = getAttachedBodyAdapter(ctx.bridge);
  if (!body) return { ok: false, outcome: 'failed', reason: 'body-adapter-unavailable' };
  const clock = body.clock ?? ctx.clock;
  if (!clock) return { ok: false, outcome: 'failed', reason: 'clock-required' };
  const result = await exploreBody(body, clock, radius, { leaseId: ctx.lease.leaseId, ownerToken: ctx.lease.owner, maxReplans: budget, watch: ctx.watch, ...(ctx.signal ? { signal: ctx.signal } : {}), ...(ctx.motor ? { motor: ctx.motor } : {}), onDispatch: ctx.onDispatch, ...(ctx.isPaused ?? ctx.isCanceled ? { isPaused: ctx.isPaused ?? ctx.isCanceled } : {}) });
  return toSkillResult(result);
}

export async function gatherBlocksSkill(ctx: BodySkillContext, block: string, budget = 3): Promise<BodySkillResult> {
  const body = getAttachedBodyAdapter(ctx.bridge);
  if (!body) return { ok: false, outcome: 'failed', reason: 'body-adapter-unavailable' };
  const clock = body.clock ?? ctx.clock;
  if (!clock) return { ok: false, outcome: 'failed', reason: 'clock-required' };
  const result = await gatherBody(body, clock, block, { leaseId: ctx.lease.leaseId, ownerToken: ctx.lease.owner, maxReplans: budget, watch: ctx.watch, ...(ctx.signal ? { signal: ctx.signal } : {}), ...(ctx.motor ? { motor: ctx.motor } : {}), onDispatch: ctx.onDispatch, ...(ctx.isPaused ?? ctx.isCanceled ? { isPaused: ctx.isPaused ?? ctx.isCanceled } : {}), beginEffect: ctx.beginEffect, onBeforeDig: () => ctx.report({ stage: 'dispatch', completed: 0, total: 1, message: 'dig' }) });
  const outcome = result.status;
  return outcome === 'confirmed'
    ? { ok: true, outcome, value: result }
    : { ok: false, outcome, value: result, ...(result.reason ? { reason: result.reason } : {}) };
}

/** Distance from the body to the target block center; helper for diagnostics/tests. */
export function targetDistance(observation: WorldObservation, target: BlockPos): number {
  return poseDistance(observation.pose, { x: target.x + 0.5, y: target.y, z: target.z + 0.5, yaw: 0, pitch: 0 });
}

function failedNavigation(reason: string, status: 'failed' | 'canceled' = 'failed'): BodyControllerResult & { executionId: string; path: string[] } {
  return {
    executionId: nextId('exec'), status, outcome: status, reason, reasonCode: reason,
    pose: null, ticks: 0, replans: 0, released: true,
    target: null,
    evidence: 'simulated-control-loop', temporaryFailures: [], path: [],
  };
}
