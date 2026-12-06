import { expect, it, vi } from 'vitest';
import { createWindowsMotionSink } from '../../src/bridge/windows/motion-sink.js';
import type { MotionPlan, WorldObservation } from '../../src/motor/contracts.js';
import { ManualClock } from '../../src/contracts/index.js';

it('checks revision, focus, generation and ownership at the Windows dispatch boundary', async () => {
  const clock = new ManualClock();
  const context = { serverProfileId: 'test', worldGenerationId: 'world', accountId: 'agent',
    dimension: 'overworld', bodyEpoch: '1', connectionEpoch: '1' };
  const sample: WorldObservation = { context, dimension: context.dimension, revision: '1', observedAt: clock.now(),
    pose: { x: 0, y: 64, z: 0, yaw: 90, pitch: 0 }, velocity: { x: 0, y: 0, z: 0 }, supported: true,
    source: 'simulated', gap: false, freshness: 'current', threeDimensional: true, coordinateMapping: 'world-xyz', cells: new Map() };
  const plan: MotionPlan = { commandId: 'walk', ownerToken: 'owner', leaseId: 'lease', context,
    issuedAt: clock.now(), deadline: clock.now() + 100, maxAge: 100, observationRef: '1',
    intent: { kind: 'walk', direction: { x: 0, y: 0, z: 1 }, toward: { x: 0, y: 64, z: 1 } } };
  let focus = true;
  let generation = 1;
  const driver = {
    getWindowState: vi.fn(async () => ({ exists: true, visible: true, focused: focus })),
    moveRelative: vi.fn(async () => ({ accepted: true })),
    setHeldInputs: vi.fn(async () => ({ accepted: true })),
    releaseOwnedInputs: vi.fn(async () => ({ released: true })),
  };
  const sink = createWindowsMotionSink({ driver, clock, peek: () => sample, authority: () => ({ allowed: true, generation }),
    calibration: { forward: '87', backward: '83', left: '65', right: '68', mouseCountsPerDegree: 1, maxTurnCounts: 90 } });

  focus = false;
  expect(await sink.submit(plan)).toMatchObject({ accepted: false, reason: 'motion-window-or-authority-changed' });
  focus = true;
  driver.getWindowState.mockImplementationOnce(async () => { generation++; return { exists: true, visible: true, focused: true }; });
  expect(await sink.submit(plan)).toMatchObject({ accepted: false, reason: 'motion-window-or-authority-changed' });
  const dispatchBoundary = vi.fn();
  expect(await sink.submit({ ...plan, observationRef: '0' }, dispatchBoundary)).toMatchObject({ accepted: false, reason: 'motion-observation-fenced' });
  expect(dispatchBoundary).not.toHaveBeenCalled();
  expect(driver.setHeldInputs).not.toHaveBeenCalled();
  let started!: () => void;
  let releaseWindow!: () => void;
  const viewing = new Promise<void>(resolve => { started = resolve; });
  const windowBarrier = new Promise<void>(resolve => { releaseWindow = resolve; });
  driver.getWindowState.mockImplementationOnce(async () => {
    started(); await windowBarrier;
    return { exists: true, visible: true, focused: true };
  });
  const checking = sink.submit(plan);
  await viewing;
  const queued = sink.submit({ ...plan, commandId: 'queued' });
  generation += 2;
  releaseWindow();
  expect(await checking).toMatchObject({ accepted: false, reason: 'motion-window-or-authority-changed' });
  expect(await queued).toMatchObject({ accepted: false, reason: 'motion-queue-generation-changed' });
  expect(driver.setHeldInputs).not.toHaveBeenCalled();
  expect(await sink.submit(plan)).toMatchObject({ accepted: true, observedRevision: '1' });
  expect(driver.setHeldInputs).toHaveBeenCalledWith({ '87': true }, generation, expect.any(Number));
  await sink.release('other');
  expect(driver.releaseOwnedInputs).not.toHaveBeenCalled();
  driver.setHeldInputs.mockImplementationOnce(async () => { generation++; return { accepted: true }; });
  expect(await sink.submit(plan, dispatchBoundary)).toMatchObject({ accepted: false, reason: 'motion-dispatch-unconfirmed' });
  expect(dispatchBoundary).toHaveBeenCalledOnce();
  expect(driver.setHeldInputs).toHaveBeenCalledTimes(2);
  expect(driver.releaseOwnedInputs).toHaveBeenCalledTimes(1);
  expect(sink.owner).toBeUndefined();
});
