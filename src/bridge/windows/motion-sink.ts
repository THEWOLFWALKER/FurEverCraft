import { bodyContextKey } from '../../contracts/context.js';
import type { Clock } from '../../contracts/index.js';
import type { MotionPlan, WorldObservation } from '../../motor/contracts.js';
import { yawDelta } from '../../motor/route.js';
import type { InputReceipt } from '../../motor/types.js';
import type { WindowsHelperDriver } from './driver.js';

type Calibration = { forward: string; backward: string; left: string; right: string; mouseCountsPerDegree: number; maxTurnCounts: number };
type Options = {
  driver: Pick<WindowsHelperDriver, 'getWindowState' | 'setHeldInputs' | 'moveRelative' | 'releaseOwnedInputs'>;
  clock: Clock;
  peek(): WorldObservation;
  authority(): { allowed: boolean; generation: number };
  calibration: Calibration;
};

/** Windows input mapping for bounded Motor pulses. A receipt only confirms dispatch. */
export function createWindowsMotionSink({ driver, clock, peek, authority, calibration }: Options) {
  const { forward, backward, left, right, mouseCountsPerDegree, maxTurnCounts } = calibration;
  const keys = [forward, backward, left, right];
  if (new Set(keys).size !== keys.length || keys.some(key => !/^[1-9]\d{0,2}$/.test(key) || Number(key) > 254)
    || !Number.isFinite(mouseCountsPerDegree) || mouseCountsPerDegree <= 0 || !Number.isInteger(maxTurnCounts) || maxTurnCounts < 1 || maxTurnCounts > 1024) {
    throw new Error('invalid-windows-motion-calibration');
  }
  let owner: string | undefined;
  let operations = Promise.resolve();
  function serial<T>(work: () => Promise<T>): Promise<T> {
    const job = operations.then(work);
    operations = job.then(() => undefined, () => undefined);
    return job;
  }
  async function releaseCurrent() {
    const receipt = await driver.releaseOwnedInputs() as { released?: boolean } | undefined;
    if (receipt?.released !== true) throw new Error('motion-release-unverified');
    owner = undefined;
  }
  async function dispatchOwned(send: () => Promise<unknown>): Promise<unknown> {
    try {
      return await send();
    } catch (error) {
      // A failed dispatch leaves OS input state unknown: release before surfacing the error.
      // If release also fails, owner stays set so a later release()/releaseAll() can retry.
      try { await releaseCurrent(); } catch { /* keep owner for retry */ }
      throw error;
    }
  }
  return {
    get owner() { return owner; },
    release(ownerToken: string) {
      return serial(async () => { if (owner === ownerToken) await releaseCurrent(); });
    },
    releaseAll() { return serial(releaseCurrent); },
    submit(plan: MotionPlan, onDispatch?: () => void): Promise<InputReceipt & { dispatchedUntil?: number }> {
      const enqueued = plan.intent.kind === 'stop' ? undefined : authority();
      return serial(async () => {
        const reply = (accepted: boolean, observedRevision: string, reason?: string) => ({ accepted, commandId: plan.commandId, observedRevision, reason });
        if (owner !== undefined && owner !== plan.ownerToken) return reply(false, 'unknown', 'motion-owner-mismatch');
        if (plan.intent.kind === 'stop') {
          if (owner) await releaseCurrent();
          return reply(true, 'unknown');
        }
        if (plan.intent.kind === 'jump') return reply(false, 'unknown', 'motion-jump-unavailable');
        const admitted = authority();
        if (!enqueued?.allowed || !admitted.allowed) return reply(false, 'unknown', 'motion-control-unavailable');
        if (enqueued.generation !== admitted.generation) return reply(false, 'unknown', 'motion-queue-generation-changed');
        const window = await driver.getWindowState();
        const current = authority();
        if (!window.exists || !window.visible || !window.focused || !current.allowed || current.generation !== admitted.generation) {
          return reply(false, 'unknown', 'motion-window-or-authority-changed');
        }
        let sample: WorldObservation;
        try { sample = peek(); } catch { return reply(false, 'unknown', 'motion-observation-unavailable'); }
        const now = clock.now();
        if (!Number.isFinite(plan.issuedAt) || !Number.isFinite(plan.maxAge) || plan.maxAge < 0 || sample.gap
          || sample.freshness !== 'current' || sample.revision !== plan.observationRef
          || (plan.worldRevision !== undefined && plan.worldRevision !== sample.worldRevision)
          || bodyContextKey(sample.context) !== bodyContextKey(plan.context) || now < plan.issuedAt || now - plan.issuedAt > plan.maxAge) {
          return reply(false, sample.revision, 'motion-observation-fenced');
        }
        const ttl = Math.floor(Math.min(plan.deadline - now, 100));
        if (!Number.isFinite(ttl) || ttl < 1) return reply(false, sample.revision, 'motion-expired');
        const dispatchedUntil = Date.now() + ttl;
        const { intent } = plan;
        let dispatched: unknown;
        if (intent.kind === 'turn') {
          const counts = Math.round(yawDelta(sample.pose.yaw, intent.targetYaw) * mouseCountsPerDegree);
          if (!Number.isFinite(counts)) return reply(false, sample.revision, 'motion-turn-invalid');
          const dx = Math.max(-maxTurnCounts, Math.min(maxTurnCounts, counts));
          if (dx === 0) return reply(false, sample.revision, 'motion-below-calibration-resolution');
          owner = plan.ownerToken;
          onDispatch?.();
          dispatched = await dispatchOwned(() => driver.moveRelative(dx, 0, plan.commandId, dispatchedUntil, current.generation));
        } else {
          const yaw = sample.pose.yaw * Math.PI / 180;
          // WorldObservation uses the Motor convention (+X is 0°, +Z is 90°).
          const x = Math.cos(yaw), z = Math.sin(yaw);
          const along = intent.direction.x * x + intent.direction.z * z;
          const across = intent.direction.z * x - intent.direction.x * z;
          if (!Number.isFinite(along) || !Number.isFinite(across)) return reply(false, sample.revision, 'motion-direction-invalid');
          const threshold = Math.max(Math.abs(along), Math.abs(across)) * 0.35;
          const held: Record<string, boolean> = {};
          if (Math.abs(along) > threshold) held[along > 0 ? forward : backward] = true;
          if (Math.abs(across) > threshold) held[across > 0 ? right : left] = true;
          if (!Object.keys(held).length) return reply(false, sample.revision, 'motion-zero-direction');
          owner = plan.ownerToken;
          onDispatch?.();
          dispatched = await dispatchOwned(() => driver.setHeldInputs(held, current.generation, dispatchedUntil));
        }
        const receipt = dispatched as { accepted?: boolean; ambiguous?: boolean; partial?: boolean } | undefined;
        const after = authority();
        if (!after.allowed || after.generation !== current.generation || receipt?.accepted !== true || receipt.ambiguous || receipt.partial) {
          await releaseCurrent();
          return reply(false, sample.revision, 'motion-dispatch-unconfirmed');
        }
        return { ...reply(true, sample.revision), dispatchedUntil };
      });
    },
  };
}
