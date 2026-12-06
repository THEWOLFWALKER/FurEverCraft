import type { ClientBridgeCapabilities } from '../bridge/capabilities.js';
import type { Lease, Progress } from '../execution/runtime.js';
import { getAttachedBodyAdapter } from '../motor/contracts.js';
import { navigate, navigateToSkill, returnToPlaceSkill, exploreAreaSkill, gatherBlocksSkill } from './navigation.js';
import type { MotorFactory } from '../motor/controller.js';

export type PlaceResolution = { ok: true; target: { x: number; y: number; z?: number } } | { ok: false; reason: string };
export type BeginSkillEffect = (target?: { x: number; y: number; z?: number }) =>
  (outcome: SkillResult['outcome'], evidence?: Record<string, unknown>) => void;
export type SkillContext = {
  bridge: ClientBridgeCapabilities;
  lease: Lease;
  report: (progress: Omit<Progress, 'at'>) => void;
  beginEffect?: BeginSkillEffect;
  isCanceled?: () => boolean;
  watch?: () => string | undefined;
  /** Abort signal covering executor cancel/watchdog and lifecycle pause/stop, when available. */
  signal?: AbortSignal;
  clock?: import('../contracts/index.js').Clock;
  /** Extra operator/human-control signal consulted by the 3D adapters. */
  isPaused?: () => boolean;
  /**
   * Scoped, freshness-checked place resolution supplied by the router. When a
   * resolver exists it is authoritative: a missing/stale/foreign place fails
   * closed instead of falling back to `bridge.findPlace`.
   */
  resolvePlace?: (placeId: string) => PlaceResolution | Promise<PlaceResolution>;
  /** Injected legacy navigation implementation; only the explicit planar path consults it. */
  nav?: { navigate: typeof navigate };
  /** Injected Motor writer factory for the 3D control loop. */
  motor?: MotorFactory;
  onDispatch?: () => void;
};
export type SkillResult = { ok: boolean; outcome: 'confirmed' | 'partial' | 'ambiguous' | 'failed' | 'canceled'; value?: unknown; reason?: string };
const canceled = (ctx: SkillContext) => { if (ctx.isCanceled?.()) return true; return false; };
/** A receipt is evidence only when it is accepted, non-ambiguous, and carries a command id. */
const acceptedReceipt = (receipt: unknown): boolean => {
  if (!receipt || typeof receipt !== 'object') return false;
  const value = receipt as { accepted?: unknown; ambiguous?: unknown; commandId?: unknown };
  return value.accepted === true && value.ambiguous !== true && typeof value.commandId === 'string' && value.commandId.length > 0;
};
/**
 * An indeterminate receipt: the body may or may not have performed the dig. Either the
 * receipt explicitly flags ambiguity, or it is an accepted receipt that carries no usable
 * command id. `undefined`/`null`/non-object receipts are indeterminate too (nothing proves
 * the dig did not happen). This is the signal that legacy gather must halt on (FEC-34).
 */
const indeterminateReceipt = (receipt: unknown): boolean => {
  if (!receipt || typeof receipt !== 'object') return true;
  const value = receipt as { accepted?: unknown; ambiguous?: unknown; commandId?: unknown };
  if (value.ambiguous === true) return true;
  if (value.accepted === true && !(typeof value.commandId === 'string' && value.commandId.length > 0)) return true;
  return false;
};

export function navigateTo(ctx: SkillContext, target: { x: number; y: number; z?: number }, budget = 3): SkillResult | Promise<SkillResult> {
  if (canceled(ctx)) return { ok: false, outcome: 'canceled' };
  // An attached BodyAdapter is the production path. The planar bridge walk below is the
  // explicitly legacy path and must never run when a 3D body is attached.
  if (getAttachedBodyAdapter(ctx.bridge)) {
    return navigateToSkill({ ...ctx, isPaused: ctx.isPaused ?? ctx.isCanceled }, target, budget);
  }
  if (target.z !== undefined) {
    // A 3D target cannot be executed by the legacy planar bridge; report the exact boundary.
    return { ok: false, outcome: 'failed', reason: 'body-adapter-unavailable' };
  }
  ctx.report({ stage: 'dispatch', completed: 0, message: 'planning' });
  const navigatePort = ctx.nav?.navigate ?? navigate;
  // Legacy injected ports may drive the bridge without implementing the optional hook.
  if (navigatePort !== navigate) ctx.onDispatch?.();
  const result = ctx.nav
    ? ctx.nav.navigate(ctx.bridge, { x: target.x, y: target.y }, budget, ctx.onDispatch)
    : navigate(ctx.bridge, { x: target.x, y: target.y }, budget, ctx.onDispatch);
  ctx.report({ stage: 'dispatch', completed: result.path.length, total: result.path.length, message: result.status });
  return result.status === 'succeeded' ? { ok: true, outcome: 'confirmed', value: result } : { ok: false, outcome: 'failed', reason: result.reason, value: result };
}

export function observeUi(ctx: SkillContext): SkillResult {
  if (canceled(ctx)) return { ok: false, outcome: 'canceled' };
  ctx.report({ stage: 'dispatch', completed: 0, total: 1 });
  const snapshot = ctx.bridge.snapshot();
  ctx.report({ stage: 'verify', completed: 1, total: 1 });
  return { ok: true, outcome: 'confirmed', value: snapshot };
}

export function sendChat(ctx: SkillContext, text: string): SkillResult {
  if (!text) return { ok: false, outcome: 'failed', reason: 'text-required' };
  if (canceled(ctx)) return { ok: false, outcome: 'canceled' };
  // Remember the mode the player was in so the UI is restored, not forced to gameplay.
  if (!ctx.bridge.dispatchChat) return { ok: false, outcome: 'failed', reason: 'chat-dispatch-unavailable' };
  const previousUi = ctx.bridge.snapshot().ui;
  ctx.report({ stage: 'dispatch', completed: 0, total: 1 });
  ctx.beginEffect?.();
  let enteredChat = false;
  try {
    // Without a real dispatch path the text is never sent; switching the UI alone is not a send.
    const receipt: { accepted: boolean; ambiguous?: boolean; commandId: string; seq: number; text?: string } = ctx.bridge.dispatchChat(text);
    enteredChat = true;
    ctx.report({ stage: 'verify', completed: 1, total: 1 });
    // Delivery acceptance is not world confirmation: only an explicit non-ambiguous receipt is confirmed.
    if (!acceptedReceipt(receipt)) return { ok: false, outcome: 'ambiguous', reason: 'chat-delivery-unconfirmed', value: receipt };
    return { ok: true, outcome: 'confirmed', value: receipt };
  } catch (error) { return { ok: false, outcome: 'ambiguous', reason: error instanceof Error ? error.message : String(error) }; }
  finally { if (enteredChat) { try { ctx.bridge.setUi(previousUi); } catch { /* preserve ambiguous result */ } } }
}

async function sendChatThroughBody(ctx: SkillContext, text: string): Promise<SkillResult> {
  if (!ctx.bridge.dispatchChatAsync) return sendChat(ctx, text);
  if (!text) return { ok: false, outcome: 'failed', reason: 'text-required' };
  if (canceled(ctx) || ctx.signal?.aborted) return { ok: false, outcome: 'canceled' };
  ctx.report({ stage: 'dispatch', completed: 0, total: 1 });
  ctx.beginEffect?.();
  try {
    const receipt = await ctx.bridge.dispatchChatAsync(text, ctx.signal);
    ctx.report({ stage: 'verify', completed: 1, total: 1 });
    if (canceled(ctx) || ctx.signal?.aborted || !acceptedReceipt(receipt)) {
      return { ok: false, outcome: 'ambiguous', reason: 'chat-delivery-unconfirmed', value: receipt };
    }
    return { ok: true, outcome: 'confirmed', value: receipt };
  } catch {
    return { ok: false, outcome: 'ambiguous', reason: 'chat-delivery-unconfirmed' };
  }
}

export function placeOne(ctx: SkillContext, target: { x: number; y: number }): SkillResult {
  if (canceled(ctx)) return { ok: false, outcome: 'canceled' };
  if (ctx.bridge.inventory < 1) return { ok: false, outcome: 'failed', reason: 'empty-inventory' };
  if (ctx.bridge.cell(target.x, target.y) !== 'free') return { ok: false, outcome: 'failed', reason: 'target-not-free' };
  ctx.report({ stage: 'dispatch', completed: 0, total: 1 });
  ctx.beginEffect?.();
  try {
    const receipt = ctx.bridge.place(target.x, target.y);
    ctx.report({ stage: 'verify', completed: 1, total: 1 });
    // The bridge receipt only proves acceptance/injection; the world effect is verified by the
    // target cell changing, otherwise the outcome stays ambiguous.
    if (!acceptedReceipt(receipt)) return { ok: false, outcome: 'ambiguous', reason: 'place-delivery-unconfirmed', value: receipt };
    const placed = ctx.bridge.cell(target.x, target.y) === 'blocked';
    return placed ? { ok: true, outcome: 'confirmed', value: receipt } : { ok: false, outcome: 'ambiguous', reason: 'target-not-observed-blocked', value: receipt };
  } catch (error) { return { ok: false, outcome: 'ambiguous', reason: error instanceof Error ? error.message : String(error) }; }
}

export function waitForCondition(ctx: SkillContext, ms: number, wait?: (ms: number) => boolean | Promise<boolean>): SkillResult | Promise<SkillResult> {
  if (!Number.isFinite(ms) || ms < 0) return { ok: false, outcome: 'failed', reason: 'invalid-wait' };
  if (canceled(ctx)) return { ok: false, outcome: 'canceled' };
  ctx.report({ stage: 'dispatch', completed: 0, total: ms });
  // With an injected clock the wait must span the requested deadline; resolve it asynchronously
  // instead of pretending the condition was met immediately. The wait is abort-aware: pause,
  // stop, cancel and watchdog must not leave a scheduled timer (and a live execution) behind.
  if (!wait && ctx.clock) {
    const clock = ctx.clock;
    return new Promise<SkillResult>(resolve => {
      let settled = false;
      let timer: string | undefined;
      const finish = (result: SkillResult) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clock.cancel(timer);
        ctx.signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const onAbort = () => finish({ ok: false, outcome: 'canceled', reason: 'canceled' });
      if (ctx.signal?.aborted) { onAbort(); return; }
      ctx.signal?.addEventListener('abort', onAbort, { once: true });
      timer = clock.schedule(clock.now() + ms, () => {
        if (settled) return;
        if (canceled(ctx)) { finish({ ok: false, outcome: 'canceled' }); return; }
        ctx.report({ stage: 'verify', completed: ms, total: ms });
        finish({ ok: true, outcome: 'confirmed', value: { waitedMs: ms } });
      });
    });
  }
  const met = wait ? wait(ms) : true;
  if (met instanceof Promise) {
    return met.then(result => result
      ? finishWait(ctx, ms)
      : ({ ok: false, outcome: 'failed', reason: 'condition-not-met' } as SkillResult));
  }
  if (!met) return { ok: false, outcome: 'failed', reason: 'condition-not-met' };
  return finishWait(ctx, ms);
}
function finishWait(ctx: SkillContext, ms: number): SkillResult {
  if (canceled(ctx)) return { ok: false, outcome: 'canceled' };
  ctx.report({ stage: 'verify', completed: ms, total: ms });
  return { ok: true, outcome: 'confirmed', value: { waitedMs: ms } };
}

export function lookAt(ctx: SkillContext, target: { x: number; y: number }): SkillResult {
  if (canceled(ctx)) return { ok: false, outcome: 'canceled' };
  if (!ctx.bridge.lookAt) return { ok: false, outcome: 'failed', reason: `orientation-unavailable:${target.x},${target.y}` };
  ctx.report({ stage: 'dispatch', completed: 0, total: 1 });
  try {
    ctx.onDispatch?.();
    const result = ctx.bridge.lookAt(target.x, target.y);
    ctx.report({ stage: 'verify', completed: 1, total: 1 });
    return { ok: result.accepted, outcome: result.accepted ? 'confirmed' : 'ambiguous', value: result };
  } catch (error) { return { ok: false, outcome: 'failed', reason: error instanceof Error ? error.message : String(error) }; }
}
export function exploreArea(ctx: SkillContext, radius: number): SkillResult | Promise<SkillResult> {
  if (!Number.isInteger(radius) || radius < 0 || radius > 32) return { ok: false, outcome: 'failed', reason: 'invalid-radius' };
  if (canceled(ctx)) return { ok: false, outcome: 'canceled' };
  if (getAttachedBodyAdapter(ctx.bridge)) {
    return exploreAreaSkill({ ...ctx, isPaused: ctx.isPaused ?? ctx.isCanceled }, radius);
  }
  const snapshot = ctx.bridge.snapshot();
  ctx.report({ stage: 'dispatch', completed: 1, total: 1, message: 'observed-local-area' });
  return { ok: true, outcome: 'confirmed', value: { radius, position: snapshot.position, observed: Object.keys(snapshot.cells).length, source: snapshot.source, legacy2d: true } };
}
export function digOne(ctx: SkillContext, target: { x: number; y: number }): SkillResult {
  if (canceled(ctx)) return { ok: false, outcome: 'canceled' };
  if (ctx.bridge.cell(target.x, target.y) !== 'blocked') return { ok: false, outcome: 'failed', reason: 'target-not-observed-blocked' };
  if (!ctx.bridge.dig) return { ok: false, outcome: 'failed', reason: 'dig-capability-unavailable' };
  ctx.report({ stage: 'dispatch', completed: 0, total: 1 });
  ctx.beginEffect?.();
  try {
    const result = ctx.bridge.dig(target.x, target.y);
    ctx.report({ stage: 'verify', completed: 1, total: 1 });
    if (!acceptedReceipt(result)) return { ok: false, outcome: 'ambiguous', value: result, reason: 'dig-delivery-unconfirmed' };
    // Only an observed free cell proves the dig; unknown is not cleared.
    const cleared = ctx.bridge.cell(target.x, target.y) === 'free';
    return cleared ? { ok: true, outcome: 'confirmed', value: result } : { ok: false, outcome: 'ambiguous', value: result, reason: 'target-not-observed-free' };
  } catch (error) { return { ok: false, outcome: 'ambiguous', reason: error instanceof Error ? error.message : String(error) }; }
}
export function collectNearby(ctx: SkillContext): SkillResult {
  if (canceled(ctx)) return { ok: false, outcome: 'canceled' };
  if (!ctx.bridge.collectNearby) return { ok: false, outcome: 'failed', reason: 'collection-capability-unavailable' };
  const inventoryBefore = ctx.bridge.inventory;
  ctx.report({ stage: 'dispatch', completed: 0, total: 1 });
  ctx.beginEffect?.();
  try {
    const result = ctx.bridge.collectNearby();
    const inventoryAfter = ctx.bridge.inventory;
    ctx.report({ stage: 'verify', completed: 1, total: 1 });
    if (!acceptedReceipt(result)) return { ok: false, outcome: 'ambiguous', reason: 'collection-delivery-unconfirmed', value: result };
    // A disappeared entity is not proof that this body picked it up. Require a positive
    // collected count, per-item evidence, and an inventory delta that accounts for it.
    const collected = Number(result.collected);
    if (!Number.isInteger(collected) || collected <= 0) return { ok: false, outcome: 'partial', reason: 'no-entities-observed', value: result };
    if (!Array.isArray(result.items) || result.items.length !== collected) return { ok: false, outcome: 'ambiguous', reason: 'collection-items-unverified', value: result };
    if (inventoryAfter - inventoryBefore < collected) return { ok: false, outcome: 'ambiguous', reason: 'inventory-delta-unconfirmed', value: result };
    return { ok: true, outcome: 'confirmed', value: result };
  } catch (error) { return { ok: false, outcome: 'failed', reason: error instanceof Error ? error.message : String(error) }; }
}
export function gatherBlocks(ctx: SkillContext, blockOrArgs: string | { block: string; count?: number }, count = 1): SkillResult | Promise<SkillResult> {
  const requested = typeof blockOrArgs === 'string' ? count : blockOrArgs.count ?? 1;
  const block = typeof blockOrArgs === 'string' ? blockOrArgs : blockOrArgs.block;
  if (!block) return { ok: false, outcome: 'failed', reason: 'block-required' };
  if (!Number.isInteger(requested) || requested < 1 || requested > 16) return { ok: false, outcome: 'failed', reason: 'invalid-gather-count' };
  if (canceled(ctx)) return { ok: false, outcome: 'canceled' };
  if (getAttachedBodyAdapter(ctx.bridge)) {
    return gatherBlocks3D({ ...ctx, isPaused: ctx.isPaused ?? ctx.isCanceled }, block, requested);
  }
  return gatherBlocksLegacy(ctx, block, requested);
}

/** 3D gather delegates each dig to the production gather adapter, which navigates through Motor. */
async function gatherBlocks3D(ctx: SkillContext, block: string, requested: number): Promise<SkillResult> {
  let gathered = 0;
  const items: string[] = [];
  for (let index = 0; index < requested; index++) {
    if (canceled(ctx)) return { ok: false, outcome: 'canceled', value: { gathered, requested } };
    const result = await gatherBlocksSkill(ctx, block);
    const value = result.value as { collected?: unknown; items?: unknown } | undefined;
    if (result.outcome !== 'confirmed') {
      return {
        ok: false,
        // A partial 3D dig means the block may have been removed without proof of
        // pickup; preserve that partial effect even when zero items were gathered.
        outcome: result.outcome === 'ambiguous' || result.outcome === 'canceled' ? result.outcome
          : gathered > 0 || result.outcome === 'partial' ? 'partial' : 'failed',
        reason: result.reason ?? 'gather-not-confirmed',
        value: { gathered, requested, items, ...(value?.collected === undefined ? {} : { collected: value.collected }) },
      };
    }
    // One confirmed block per loop iteration. A confirmed 3D gather must carry
    // positive collection evidence; a free cell alone is not proof this body
    // received the block (enforced in gatherBody).
    gathered += 1;
    if (Array.isArray(value?.items)) items.push(...value.items.map(String));
  }
  return { ok: true, outcome: 'confirmed', value: { gathered, requested, items } };
}

/** Explicitly legacy planar gather; only runs when no BodyAdapter is attached. */
function gatherBlocksLegacy(ctx: SkillContext, block: string, count: number): SkillResult {
  if (!ctx.bridge.digBlock || !ctx.bridge.adjacentBlock) return { ok: false, outcome: 'failed', reason: 'gather-capability-unavailable' };
  ctx.report({ stage: 'dispatch', completed: 0, total: count });
  let gathered = 0;
  for (let index = 0; index < count; index++) {
    if (canceled(ctx)) return { ok: false, outcome: 'canceled', value: { gathered, requested: count } };
    const target = ctx.bridge.adjacentBlock(block);
    if (!target) {
      if (gathered > 0) break;
      return { ok: false, outcome: 'failed', reason: `no-adjacent-block:${block}` };
    }
    if (ctx.bridge.cell(target.x, target.y) !== 'blocked') break;
    const before = ctx.bridge.inventory;
    const settle = ctx.beginEffect?.(target);
    let evidence: Record<string, unknown>;
    let outcome: SkillResult['outcome'];
    let reason: string | undefined;
    try {
      const result = ctx.bridge.digBlock(target.x, target.y, block);
      const observedFree = ctx.bridge.cell(target.x, target.y) === 'free';
      const inventoryDelta = ctx.bridge.inventory - before;
      evidence = { commandId: result?.commandId, observedFree, inventoryDelta };
      if (indeterminateReceipt(result)) {
        outcome = 'ambiguous'; reason = 'dig-receipt-indeterminate';
      } else if (!acceptedReceipt(result)) {
        outcome = 'failed'; reason = 'dig-rejected';
      } else if (!observedFree || inventoryDelta < 1) {
        outcome = 'partial'; reason = !observedFree ? 'target-not-observed-free' : 'inventory-delta-unconfirmed';
      } else {
        outcome = 'confirmed';
      }
    } catch {
      evidence = {};
      outcome = 'ambiguous'; reason = 'dig-dispatch-or-verification-failed';
    }
    settle?.(outcome, { ...evidence, reason });
    if (outcome !== 'confirmed') return { ok: false, outcome: outcome === 'failed' && gathered ? 'partial' : outcome, reason, value: { gathered, requested: count, target } };
    gathered++;
    ctx.report({ stage: 'verify', completed: gathered, total: count });
  }
  if (gathered === count) return { ok: true, outcome: 'confirmed', value: { gathered, requested: count } };
  if (gathered > 0) return { ok: false, outcome: 'partial', reason: 'gather-count-incomplete', value: { gathered, requested: count } };
  return { ok: false, outcome: 'failed', reason: 'gather-count-unmet', value: { gathered, requested: count } };
}
export function returnToPlace(ctx: SkillContext, placeId: string, budget = 3): SkillResult | Promise<SkillResult> {
  if (!placeId) return { ok: false, outcome: 'failed', reason: 'place-required' };
  if (canceled(ctx)) return { ok: false, outcome: 'canceled' };
  const body = getAttachedBodyAdapter(ctx.bridge);
  if (ctx.resolvePlace) {
    // Scoped memory is authoritative. A missing/stale/foreign place fails closed and must not
    // fall back to a legacy bridge lookup that knows nothing about scope or freshness.
    const resolved = ctx.resolvePlace(placeId);
    if (resolved instanceof Promise) return resolved.then(value => finishReturn(ctx, body, value, budget));
    return finishReturn(ctx, body, resolved, budget);
  }
  if (body && body.findPlace) {
    // Direct skill use (tests/embedding) without a memory resolver may use the adapter's
    // own place store; this is not the production router path.
    return returnToPlaceSkill({ ...ctx, isPaused: ctx.isPaused ?? ctx.isCanceled }, placeId, budget);
  }
  if (!ctx.bridge.findPlace) return { ok: false, outcome: 'failed', reason: 'place-navigation-capability-unavailable' };
  const target = ctx.bridge.findPlace(placeId);
  if (!target) return { ok: false, outcome: 'failed', reason: `unknown-place:${placeId}` };
  return navigateTo(ctx, { x: target.x, y: target.y }, budget);
}

function finishReturn(
  ctx: SkillContext,
  body: ReturnType<typeof getAttachedBodyAdapter>,
  resolved: PlaceResolution,
  budget: number,
): SkillResult | Promise<SkillResult> {
  if (!resolved.ok) return { ok: false, outcome: 'failed', reason: resolved.reason };
  if (body) return navigateToSkill({ ...ctx, isPaused: ctx.isPaused ?? ctx.isCanceled }, resolved.target, budget);
  return navigateTo(ctx, { x: resolved.target.x, y: resolved.target.y }, budget);
}

export const skillImplementations = { navigate_to: navigateTo, observe_ui: observeUi, send_chat: sendChatThroughBody, place_one: placeOne, wait_for_condition: waitForCondition, look_at: lookAt, explore_area: exploreArea, dig_one: digOne, collect_nearby: collectNearby, gather_blocks: gatherBlocks, return_to_place: returnToPlace } as const;
