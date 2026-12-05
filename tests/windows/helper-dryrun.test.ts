import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, expect, it, vi } from 'vitest';
import { createWindowsDryRunMonitor } from '../../src/bridge/windows/dry-run-monitor.js';

/**
 * Dry-run C# subprocess contracts shared by Windows PowerShell and an opted-in Linux Mono fixture.
 * The PowerShell host itself is only tested on Windows. Both entry points force dry-run;
 * the helper never calls SendInput or captures the desktop in these tests.
 */
const isWindows = process.platform === 'win32';
// Optional, explicitly configured Linux Mono entry compiled from MonoDryRunEntry.cs.
const monoRunner = process.platform === 'linux' ? process.env.FEC_TEST_MONO_RUNNER : undefined;
const monoFixture = process.platform === 'linux' ? process.env.FEC_TEST_MONO_DRYRUN_EXE : undefined;
if (Boolean(monoRunner) !== Boolean(monoFixture)) throw new Error('Both FEC_TEST_MONO_RUNNER and FEC_TEST_MONO_DRYRUN_EXE are required');
const hasMonoFixture = Boolean(monoRunner && monoFixture);

type HelperResponse = {
  requestId: string | null;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
  errorCode?: string;
};

class HelperProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines;
  private readonly pending = new Map<string, { resolve: (value: HelperResponse) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private sequence = 0;
  private stderr = '';
  private readonly exited: Promise<void>;

  constructor() {
    const script = resolve('native/windows/FurEverCraft.Helper.ps1');
    const [executable, args] = hasMonoFixture
      ? [monoRunner!, [monoFixture!]] as const
      : ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-DryRun']] as const;
    this.child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }) as ChildProcessWithoutNullStreams;
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', line => {
      let response: HelperResponse;
      try { response = JSON.parse(line) as HelperResponse; } catch { return; }
      if (!response || typeof response.requestId !== 'string') return;
      const waiter = this.pending.get(response.requestId);
      if (!waiter) return;
      this.pending.delete(response.requestId);
      clearTimeout(waiter.timer);
      waiter.resolve(response);
    });
    this.child.stderr.on('data', (chunk: Buffer | string) => { this.stderr += String(chunk); });
    const rejectPending = (error: Error) => {
      for (const waiter of this.pending.values()) { clearTimeout(waiter.timer); waiter.reject(error); }
      this.pending.clear();
    };
    this.child.on('error', rejectPending);
    this.child.stdin.on('error', rejectPending);
    this.exited = new Promise(resolvePromise => {
      this.child.once('close', (code, signal) => {
        rejectPending(new Error(`helper-test-exited:${code ?? signal}:${this.stderr.slice(-400)}`));
        resolvePromise();
      });
    });
  }

  request(command: string, fields: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<HelperResponse> {
    const requestId = `test_${++this.sequence}`;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`helper-test-timeout:${command}:${this.stderr.slice(-400)}`));
      }, timeoutMs);
      this.pending.set(requestId, { resolve: resolvePromise, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ requestId, command, ...fields })}\n`);
    });
  }

  async close(): Promise<void> {
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('helper-test-closed'));
    }
    this.pending.clear();
    this.lines.close();
    this.child.stdin.end();
    const killTimer = setTimeout(() => this.child.kill(), 300);
    try { await this.exited; } finally { clearTimeout(killTimer); }
  }
}

async function withHelper<T>(run: (helper: HelperProcess) => Promise<T>): Promise<T> {
  const helper = new HelperProcess();
  try { return await run(helper); } finally { await helper.close(); }
}

async function bind(helper: HelperProcess, epoch = 'test-epoch', pid = 4242) {
  const response = await helper.request('bindWindow', { pid, hwnd: String(pid), epoch });
  expect(response.ok, response.error).toBe(true);
  expect(response.result?.bound).toBe(true);
}

const futureLease = () => Date.now() + 5_000;

describe.skipIf(!isWindows && !hasMonoFixture)(`Helper dry-run subprocess (${isWindows ? 'Windows PowerShell' : 'Linux Mono'})`, () => {
  it.skipIf(!isWindows)('starts and releases the pinned diagnostic helper through the Windows runtime monitor', async () => {
    const monitor = createWindowsDryRunMonitor({ scriptPath: 'native/windows/FurEverCraft.Helper.ps1', heartbeatIntervalMs: 250, dryRun: true });
    try {
      await monitor.start?.();
      expect(monitor.state?.()).toEqual({ state: 'running', mode: 'dry-run', controlEligible: false });
      expect(await monitor.releaseOwnedInputs?.()).toMatchObject({ released: true, heldCount: 0, sendInputCalls: 0 });
    } finally { await monitor.shutdown(); }
    expect(monitor.state?.()).toMatchObject({ state: 'stopped' });
  }, 20_000);

  it('probes without touching SendInput', async () => {
    await withHelper(async helper => {
      const response = await helper.request('probe');
      expect(response.ok).toBe(true);
      expect(response.result).toMatchObject({ supported: true, dryRun: true, sendInputCalls: 0, platform: 'windows', inputBackend: 'dry-run' });
    });
  });

  it('replaces the held set and releases all on an empty set (FEC-17)', async () => {
    await withHelper(async helper => {
      await bind(helper);
      const leaseUntil = futureLease();
      const first = await helper.request('setHeldInputs', { epoch: 'test-epoch', generation: 1, commandSeq: 1, leaseUntil, pulseTtlMs: 150, inputs: { '87': true, '65': true } });
      expect(first.ok, first.error).toBe(true);
      expect(first.result?.heldCount).toBe(2);
      const second = await helper.request('setHeldInputs', { epoch: 'test-epoch', generation: 1, commandSeq: 2, leaseUntil, pulseTtlMs: 150, inputs: { '65': true } });
      expect(second.result?.heldCount).toBe(1);
      const third = await helper.request('setHeldInputs', { epoch: 'test-epoch', generation: 1, commandSeq: 3, leaseUntil, pulseTtlMs: 150, inputs: {} });
      expect(third.result?.heldCount).toBe(0);
      expect(Number(third.result?.releasedCount)).toBeGreaterThanOrEqual(2);
      const state = await helper.request('getState');
      expect(state.result?.sendInputCalls).toBe(0);
    });
  });

  it('lets the watchdog release held input while stdin stays open (FEC-15)', async () => {
    await withHelper(async helper => {
      await bind(helper);
      const held = await helper.request('setHeldInputs', { epoch: 'test-epoch', generation: 1, commandSeq: 1, leaseUntil: futureLease(), pulseTtlMs: 100, inputs: { '87': true } });
      expect(held.result?.heldCount).toBe(1);
      // Do not send another line. stdin remains open; only the watchdog can release.
      await new Promise(resolvePromise => setTimeout(resolvePromise, 350));
      const state = await helper.request('getState');
      expect(state.ok).toBe(true);
      expect(state.result?.heldCount).toBe(0);
      expect(Number(state.result?.releasedCount)).toBeGreaterThanOrEqual(1);
    });
  });

  it('stops text at a focus flip and returns a structured partial/ambiguous receipt (FEC-18)', async () => {
    await withHelper(async helper => {
      await bind(helper);
      const fields = {
        epoch: 'test-epoch',
        generation: 1,
        commandSeq: 1,
        leaseUntil: futureLease(),
        text: 'A'.repeat(40),
        commandId: 'text-focus-flip',
        focusFlipAfterChars: 16,
      };
      const response = await helper.request('typeText', fields);
      expect(response.ok, response.error).toBe(true);
      expect(response.result).toMatchObject({ accepted: false, partial: true, ambiguous: true, status: 'partial', sentUnits: 16, remainingUnits: 24 });
      // Replaying the same command id returns the original receipt; the remaining text is
      // never sent a second time.
      const replay = await helper.request('typeText', fields);
      expect(replay.ok).toBe(true);
      expect(replay.result?.duplicate).toBe(true);
      expect(replay.result?.sentUnits).toBe(16);
      const state = await helper.request('getState');
      expect(state.result?.sendInputCalls).toBe(0);
    });
  });

  it('rejects foreign and missing ordinary epochs without changing the current binding or action ledger', async () => {
    await withHelper(async helper => {
      await bind(helper, 'A', 1001);
      await bind(helper, 'B', 1002);
      const action = { generation: 3, leaseUntil: futureLease() };
      const held = await helper.request('setHeldInputs', { ...action, epoch: 'B', commandSeq: 1, inputs: { '65': true } });
      expect(held.ok, held.error).toBe(true);
      const move = { ...action, commandSeq: 2, dx: 1, dy: 0, commandId: 'current' };
      expect((await helper.request('moveRelative', { ...move, epoch: 'B' })).ok).toBe(true);
      const before = await helper.request('getState');
      expect(before.result).toMatchObject({ epoch: 'B', pid: 1002, generation: 3, heldCount: 1, dedupCount: 1, commandSequenceHighWater: 2 });
      for (const epoch of ['A', undefined]) {
        const stale = await helper.request('moveRelative', { ...move, epoch, commandSeq: 99, commandId: 'foreign' });
        expect(stale).toMatchObject({ ok: false, errorCode: epoch ? 'stale-epoch' : 'epoch-required' });
      }
      expect(await helper.request('moveRelative', { ...move, epoch: 'B', generation: 4, commandId: 'stale-seq' })).toMatchObject({ ok: false, errorCode: 'stale-command-sequence' });
      const missingBind = await helper.request('bindWindow', { pid: 1003, hwnd: '1003' });
      expect(missingBind).toMatchObject({ ok: false, errorCode: 'epoch-required' });
      const after = await helper.request('getState');
      expect(after.result).toMatchObject({ epoch: 'B', pid: 1002, generation: 3, heldCount: 1, dedupCount: 1, commandSequenceHighWater: 2, dryRunMouseMoves: 1, sendInputCalls: 0 });
    });
  });

  it('keeps same-epoch rebind idempotent and refuses identity replacement or a retired epoch', async () => {
    await withHelper(async helper => {
      await bind(helper, 'A', 1001);
      const click = { epoch: 'A', generation: 2, commandSeq: 1, leaseUntil: futureLease(), button: 'left', commandId: 'once' };
      expect((await helper.request('click', click)).ok).toBe(true);
      await bind(helper, 'A', 1001);
      expect(await helper.request('click', click)).toMatchObject({ ok: true, result: { duplicate: true } });
      const held = { ...click, commandSeq: 2, inputs: { '65': true } };
      expect((await helper.request('setHeldInputs', held)).ok).toBe(true);
      expect(await helper.request('bindWindow', { epoch: 'A', pid: 1003, hwnd: '1003' })).toMatchObject({ ok: false, errorCode: 'epoch-identity-mismatch' });
      expect((await helper.request('getState')).result).toMatchObject({ epoch: 'A', pid: 1001, generation: 2, heldCount: 1, commandSequenceHighWater: 2, dryRunMouseDowns: 1 });
      await bind(helper, 'B', 1002);
      const current = { ...held, epoch: 'B', commandSeq: 1 };
      expect((await helper.request('setHeldInputs', current)).ok).toBe(true);
      expect(await helper.request('bindWindow', { epoch: 'A', pid: 1001, hwnd: '1001' })).toMatchObject({ ok: false, errorCode: 'stale-epoch' });
      expect(await helper.request('click', click)).toMatchObject({ ok: false, errorCode: 'stale-epoch' });
      expect((await helper.request('getState')).result).toMatchObject({ epoch: 'B', pid: 1002, generation: 2, heldCount: 1, commandSequenceHighWater: 1, dryRunMouseDowns: 1, dryRunKeyUps: 1 });
      expect(await helper.request('releaseOwnedInputs')).toMatchObject({ ok: true, result: { released: true, heldCount: 0, dryRunKeyUps: 2, sendInputCalls: 0 } });
    });
  });

  it('fails closed when retired epoch history fills without reviving the oldest epoch', async () => {
    await withHelper(async helper => {
      for (let index = 0; index <= 1024; index += 1) await bind(helper, `history-${index}`);
      const action = { epoch: 'history-1024', generation: 2, commandSeq: 4, leaseUntil: futureLease() };
      expect((await helper.request('setHeldInputs', { ...action, inputs: { '65': true } })).ok).toBe(true);
      expect(await helper.request('bindWindow', { epoch: 'history-overflow', pid: 4242, hwnd: '4242' })).toMatchObject({ ok: false, errorCode: 'epoch-history-full' });
      expect(await helper.request('bindWindow', { epoch: 'history-0', pid: 4242, hwnd: '4242' })).toMatchObject({ ok: false, errorCode: 'stale-epoch' });
      await bind(helper, 'history-1024');
      expect((await helper.request('getState')).result).toMatchObject({ epoch: 'history-1024', generation: 2, heldCount: 1, commandSequenceHighWater: 4, dryRunKeyUps: 0 });
      expect(await helper.request('releaseOwnedInputs')).toMatchObject({ ok: true, result: { released: true, heldCount: 0, dryRunKeyUps: 1 } });
    });
  }, 15_000);

  it('does not use an idempotent bind to rearm an expired heartbeat', async () => {
    await withHelper(async helper => {
      await bind(helper);
      await vi.waitFor(async () => {
        expect((await helper.request('getState')).result?.heartbeatExpired).toBe(true);
      }, { timeout: 1_500 });
      await bind(helper);
      expect((await helper.request('getState')).result?.heartbeatExpired).toBe(true);
      expect(await helper.request('click', { epoch: 'test-epoch', generation: 1, commandSeq: 1, leaseUntil: futureLease(), button: 'left', commandId: 'expired' })).toMatchObject({ ok: false, errorCode: 'heartbeat-expired' });
      expect((await helper.request('getState')).result).toMatchObject({ commandSequenceHighWater: 0, dryRunMouseDowns: 0, sendInputCalls: 0 });
    });
  });

  it('fences empty owner replacements by generation and sequence without disabling emergency release', async () => {
    await withHelper(async helper => {
      await bind(helper);
      const action = { epoch: 'test-epoch', generation: 2, commandSeq: 4, leaseUntil: futureLease() };
      expect((await helper.request('setHeldInputs', { ...action, inputs: { '65': true } })).ok).toBe(true);
      expect(await helper.request('setHeldInputs', { ...action, generation: 1, commandSeq: 99, inputs: {} })).toMatchObject({ ok: false, errorCode: 'stale-generation' });
      expect(await helper.request('setHeldInputs', { ...action, inputs: {} })).toMatchObject({ ok: false, errorCode: 'stale-command-sequence' });
      expect(await helper.request('setHeldInputs', { ...action, generation: 3, commandSeq: 5, leaseUntil: Date.now() - 1, inputs: {} })).toMatchObject({ ok: false, errorCode: 'input-expired' });
      expect((await helper.request('getState')).result).toMatchObject({ generation: 2, heldCount: 1, commandSequenceHighWater: 4, dryRunKeyUps: 0 });
      expect(await helper.request('setHeldInputs', { ...action, generation: 3, commandSeq: 5, inputs: {} })).toMatchObject({ ok: true, result: { generation: 3, released: true, heldCount: 0, dryRunKeyUps: 1 } });
      expect((await helper.request('setHeldInputs', { ...action, generation: 3, commandSeq: 6, inputs: { '65': true } })).ok).toBe(true);
      expect(await helper.request('releaseOwnedInputs')).toMatchObject({ ok: true, result: { released: true, heldCount: 0, dryRunKeyUps: 2, sendInputCalls: 0 } });
      expect((await helper.request('getState')).result).toMatchObject({ commandSequenceHighWater: 6 });
    });
  });

  it('tracks a failed mouse-up and never repeats the same click, even after release', async () => {
    await withHelper(async helper => {
      await bind(helper);
      expect((await helper.request('configure', { dryRunFailReleaseKey: 'mouse:left' })).ok).toBe(true);
      const click = { epoch: 'test-epoch', generation: 1, commandSeq: 1, leaseUntil: futureLease(), button: 'left', commandId: 'half-click' };
      const failed = await helper.request('click', click);
      expect(failed).toMatchObject({ ok: false, errorCode: 'click-release-uncertain', result: { releaseUncertain: true, pendingReleaseKeys: ['mouse:left'], heldCount: 1, dryRunMouseDowns: 1, dryRunMouseUps: 0, sendInputCalls: 0 } });
      expect(await helper.request('click', click)).toMatchObject({ ok: false, errorCode: 'click-release-uncertain', result: { duplicate: true } });
      expect(await helper.request('configure', { dryRunFailReleaseKey: '' })).toMatchObject({ ok: true });
      expect(await helper.request('releaseOwnedInputs')).toMatchObject({ ok: true, result: { released: true, heldCount: 0 } });
      expect(await helper.request('click', click)).toMatchObject({ ok: false, errorCode: 'click-release-uncertain', result: { duplicate: true } });
      expect(await helper.request('click', { ...click, commandSeq: 3 })).toMatchObject({ ok: false, errorCode: 'duplicate-command-payload-mismatch' });
      expect((await helper.request('getState')).result).toMatchObject({ heldCount: 0, dryRunMouseDowns: 1, dryRunMouseUps: 1, sendInputCalls: 0 });
    });
  });

  it('preserves only the failed key across release and watchdog; then permits a clean rebind', async () => {
    await withHelper(async helper => {
      await bind(helper, 'A', 1001);
      expect((await helper.request('configure', { dryRunFailReleaseKey: '87' })).ok).toBe(true);
      const held = await helper.request('setHeldInputs', { epoch: 'A', generation: 1, commandSeq: 1, leaseUntil: futureLease(), inputs: { '87': true, '65': true } });
      expect(held.result?.heldCount).toBe(2);
      expect(await helper.request('releaseOwnedInputs')).toMatchObject({ ok: false, errorCode: 'release-uncertain', result: { released: false, releaseUncertain: true, pendingReleaseKeys: ['87'], heldCount: 1, dryRunKeyUps: 1 } });
      expect(await helper.request('bindWindow', { epoch: 'B', pid: 1002, hwnd: '1002' })).toMatchObject({ ok: false, errorCode: 'release-uncertain' });
      const forbidden = { epoch: 'A', generation: 2, commandSeq: 2, leaseUntil: futureLease(), dx: 1, dy: 0, commandId: 'not-admitted' };
      expect(await helper.request('moveRelative', forbidden)).toMatchObject({ ok: false, errorCode: 'release-uncertain' });
      const before = await helper.request('getState');
      expect(before.result).toMatchObject({ epoch: 'A', pid: 1001, generation: 1, heldCount: 1, releasedCount: 1, dryRunKeyUps: 1, dryRunMouseMoves: 0, commandSequenceHighWater: 1 });
      await vi.waitFor(async () => {
        const state = (await helper.request('getState')).result;
        expect(state).toMatchObject({ heldCount: 1, dryRunKeyUps: 1, sendInputCalls: 0 });
        expect(Number(state?.dryRunKeyUpAttempts)).toBeGreaterThan(Number(before.result?.dryRunKeyUpAttempts));
      }, { timeout: 1_000 });
      expect((await helper.request('configure', { dryRunFailReleaseKey: '' })).ok).toBe(true);
      await vi.waitFor(async () => {
        expect((await helper.request('getState')).result).toMatchObject({ heldCount: 0, releaseUncertain: false, releasedCount: 2, dryRunKeyUps: 2 });
      }, { timeout: 1_000 });
      await bind(helper, 'B', 1002);
      expect(await helper.request('shutdown')).toMatchObject({ ok: true, result: { stopped: true, released: true, heldCount: 0, dryRunKeyUps: 2, sendInputCalls: 0 } });
    });
  });

  it('does not report shutdown or admit a rebind while shutdown release is uncertain', async () => {
    await withHelper(async helper => {
      await bind(helper);
      expect((await helper.request('configure', { dryRunFailReleaseKey: '87' })).ok).toBe(true);
      const action = { epoch: 'test-epoch', generation: 1, commandSeq: 1, leaseUntil: futureLease() };
      expect((await helper.request('setHeldInputs', { ...action, inputs: { '65': true, '87': true } })).ok).toBe(true);
      expect(await helper.request('shutdown')).toMatchObject({ ok: false, errorCode: 'release-uncertain', result: { stopped: false, released: false, heldCount: 1, dryRunKeyUps: 1 } });
      expect(await helper.request('bindWindow', { epoch: 'next', pid: 1002, hwnd: '1002' })).toMatchObject({ ok: false, errorCode: 'helper-stopping' });
      expect((await helper.request('configure', { dryRunFailReleaseKey: '' })).ok).toBe(true);
      expect(await helper.request('shutdown')).toMatchObject({ ok: true, result: { stopped: true, released: true, heldCount: 0, dryRunKeyUps: 2, sendInputCalls: 0 } });
    });
  });

  it('bounds dedup and rejects an evicted sequence at the high-water mark (FEC-19)', async () => {
    await withHelper(async helper => {
      const configured = await helper.request('configure', { dedupCapacity: 4, dedupTtlMs: 600_000 });
      expect(configured.ok, configured.error).toBe(true);
      await bind(helper, 'dedup-epoch');
      const leaseUntil = futureLease();
      for (let index = 1; index <= 6; index += 1) {
        const heartbeat = await helper.request('heartbeat');
        expect(heartbeat.ok).toBe(true);
        const clicked = await helper.request('click', { epoch: 'dedup-epoch', generation: 1, commandSeq: index, leaseUntil, button: 'left', commandId: `click-${index}` });
        expect(clicked.ok, clicked.error).toBe(true);
      }
      const state = await helper.request('getState');
      expect(state.result?.dedupCount).toBe(4);
      expect(state.result?.commandSequenceHighWater).toBe(6);
      const duplicate = await helper.request('click', { epoch: 'dedup-epoch', generation: 1, commandSeq: 6, leaseUntil, button: 'left', commandId: 'click-6' });
      expect(duplicate.ok).toBe(true);
      expect(duplicate.result?.duplicate).toBe(true);
      const heartbeat = await helper.request('heartbeat');
      expect(heartbeat.ok).toBe(true);
      const stale = await helper.request('click', { epoch: 'dedup-epoch', generation: 1, commandSeq: 1, leaseUntil, button: 'left', commandId: 'click-1' });
      expect(stale.ok).toBe(false);
      expect(stale.errorCode).toBe('stale-command-sequence');
      const probe = await helper.request('probe');
      expect(probe.result?.sendInputCalls).toBe(0);
    });
  });
});

if (!isWindows && !hasMonoFixture) {
  describe('Helper dry-run platform note', () => {
    it('requires the explicit Mono fixture opt-in on non-Windows hosts', () => {
      expect(process.platform).not.toBe('win32');
      expect(hasMonoFixture).toBe(false);
    });
  });
}
