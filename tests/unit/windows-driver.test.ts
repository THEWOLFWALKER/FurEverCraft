import { describe, expect, it } from 'vitest';
import { FakeHelperTransport, WindowsHelperDriver, type HelperResponse } from '../../src/bridge/windows/driver.js';

describe('Windows helper driver offline contract', () => {
  it('enforces profile gates, bound identity, focus and visible state', async () => {
    const transport = new FakeHelperTransport(request => ({ requestId: request.requestId, ok: true, result: { exists: true, focused: false, visible: true, pid: 42, hwnd: '0x2a' } }));
    const driver = new WindowsHelperDriver(transport, true, () => 100);
    expect(() => driver.moveRelative(1, 2, 'm1', 200)).toThrow('window-not-actionable');
    await expect(driver.bindWindow(0, '0x2a')).rejects.toThrow('window-identity-required');
    const boundTransport = new FakeHelperTransport(request => ({ requestId: request.requestId, ok: true, result: request.command === 'getWindowState' ? { exists: true, focused: false, visible: true, pid: 42, hwnd: '0x2a' } : request.command === 'bindWindow' ? { bound: true, pid: request.pid, hwnd: request.hwnd } : request.command === 'releaseOwnedInputs' ? { released: true } : request.command === 'shutdown' ? { stopped: true } : undefined }));
    const bound = new WindowsHelperDriver(boundTransport, true, () => 100);
    await bound.bindWindow(42, '0x2a');
    expect(bound.state()).toMatchObject({ bound: true, window: null });
    expect(() => bound.moveRelative(1, 2, 'm1', 200)).toThrow('window-state-required');
    await bound.getWindowState();
    expect(() => bound.moveRelative(1, 2, 'm1', 200)).toThrow('window-not-actionable');
    await bound.shutdown();
    const disabled = new WindowsHelperDriver(new FakeHelperTransport());
    expect(() => disabled.captureWindow()).toThrow('os-input-disabled');
  });

  it('rejects expired leases and NUL text, deduplicates effects and validates response IDs', async () => {
    let now = 1_000;
    const transport = new FakeHelperTransport(request => ({ requestId: request.requestId, ok: true, result: request.command === 'getWindowState' ? { exists: true, focused: true, visible: true, pid: 12, hwnd: '0xc' } : request.command === 'bindWindow' ? { bound: true, pid: request.pid, hwnd: request.hwnd } : request.command === 'releaseOwnedInputs' ? { released: true } : request.command === 'shutdown' ? { stopped: true } : { command: request.command, dryRun: true } }));
    const driver = new WindowsHelperDriver(transport, true, () => now);
    await driver.bindWindow(12, '0xc');
    await driver.getWindowState();
    expect(() => driver.click('left', 'click-1', 1_000)).toThrow('input-expired');
    await expect(driver.typeText('a\0b', 'text-1', 2_000)).rejects.toThrow('invalid-text');
    const firstText = await driver.typeText('hello', 'text-id', 2_000);
    const secondText = await driver.typeText('hello', 'text-id', 2_000);
    expect(firstText).toEqual({ command: 'typeText', dryRun: true });
    expect(secondText).toEqual({ duplicate: true });
    expect(transport.requests.filter(request => request.command === 'typeText')).toHaveLength(1);
    now = 2_000;
    expect(() => driver.setHeldInputs({}, 3, 2_000)).toThrow('input-expired');
    await driver.shutdown();

    const bad = new FakeHelperTransport(request => ({ requestId: 'wrong', ok: true }));
    await expect(new WindowsHelperDriver(bad, false).probe()).rejects.toThrow('helper-response-id-mismatch');
    const failed = new FakeHelperTransport(request => ({ requestId: request.requestId, ok: false, error: 'stale-generation' }));
    await expect(new WindowsHelperDriver(failed, false).probe()).rejects.toThrow('stale-generation');
  });

  it('releases owned inputs after focus loss and shutdown', async () => {
    let focused = true;
    const transport = new FakeHelperTransport(request => ({ requestId: request.requestId, ok: true, result: request.command === 'getWindowState' ? { exists: true, focused, visible: true, pid: 12, hwnd: '0xc' } : request.command === 'bindWindow' ? { bound: true, pid: request.pid, hwnd: request.hwnd } : request.command === 'releaseOwnedInputs' ? { released: true } : request.command === 'shutdown' ? { stopped: true } : undefined }));
    const driver = new WindowsHelperDriver(transport, true);
    await driver.bindWindow(12, '0xc');
    focused = false;
    await driver.getWindowState();
    expect(transport.requests.some(request => request.command === 'releaseOwnedInputs')).toBe(true);
    focused = true;
    await driver.getWindowState();
    await driver.shutdown();
    expect(transport.requests.at(-2)?.command).toBe('releaseOwnedInputs');
    expect(transport.requests.at(-1)?.command).toBe('shutdown');
  });

  it('surfaces helper process death to orchestration and clears the binding', async () => {
    const transport = new FakeHelperTransport(request => ({ requestId: request.requestId, ok: true, result: request.command === 'bindWindow' ? { bound: true, pid: request.pid, hwnd: request.hwnd } : request.command === 'releaseOwnedInputs' ? { released: true } : request.command === 'shutdown' ? { stopped: true } : undefined }));
    const driver = new WindowsHelperDriver(transport, true);
    const reasons: string[] = [];
    driver.onExit(reason => reasons.push(reason));
    await driver.bindWindow(12, '0xc');
    expect(driver.helperState()).toMatchObject({ bound: true });
    transport.emitExit('helper-process-exit');
    expect(reasons).toEqual(['helper-process-exit']);
    expect(driver.helperState()).toMatchObject({ bound: false, window: null });
  });

  it('drops prior focus evidence when a fresh query fails or a new bind lacks identity', async () => {
    let failQuery = false;
    const transport = new FakeHelperTransport(request => {
      if (request.command === 'bindWindow') return { requestId: request.requestId, ok: true, result: request.pid === 12
        ? { bound: true, pid: request.pid, hwnd: request.hwnd }
        : { bound: true } };
      if (request.command === 'getWindowState') return failQuery
        ? { requestId: request.requestId, ok: false, error: 'query-failed' }
        : { requestId: request.requestId, ok: true, result: { exists: true, focused: true, visible: true, pid: 12, hwnd: '0xc' } };
      if (request.command === 'releaseOwnedInputs') return { requestId: request.requestId, ok: true, result: { released: true } };
      if (request.command === 'shutdown') return { requestId: request.requestId, ok: true, result: { stopped: true } };
      return { requestId: request.requestId, ok: true };
    });
    const driver = new WindowsHelperDriver(transport, true, () => 100);
    try {
      await driver.bindWindow(12, '0xc');
      await driver.getWindowState();
      failQuery = true;
      await expect(driver.getWindowState()).rejects.toThrow('query-failed');
      expect(() => driver.click('left', 'no-focus', 200)).toThrow('window-state-required');
      expect(transport.requests.at(-1)?.command).toBe('releaseOwnedInputs');
      await expect(driver.bindWindow(13, '0xd')).rejects.toThrow('window-pid-mismatch');
      expect(driver.state()).toMatchObject({ bound: false, window: null });
    } finally {
      await driver.shutdown();
    }
  });

  it('keeps same-epoch dedup and sequences across a rebind, but resets for confirmed new authority', async () => {
    let now = 100;
    let movedToB = false;
    const transport = new FakeHelperTransport(request => {
      if (request.command === 'bindWindow') {
        if (request.epoch === 'A' && movedToB) return { requestId: request.requestId, ok: false, errorCode: 'stale-epoch' };
        if (request.epoch === 'A' && request.pid !== 12) return { requestId: request.requestId, ok: false, errorCode: 'epoch-identity-mismatch' };
        if (request.epoch === 'B') movedToB = true;
        return { requestId: request.requestId, ok: true, result: { bound: true, pid: request.pid, hwnd: request.hwnd, epoch: request.epoch } };
      }
      if (request.command === 'getWindowState') return { requestId: request.requestId, ok: true, result: { exists: true, focused: true, visible: true, pid: 12, hwnd: '0xc' } };
      if (request.command === 'releaseOwnedInputs') return { requestId: request.requestId, ok: true, result: { released: true } };
      if (request.command === 'shutdown') return { requestId: request.requestId, ok: true, result: { stopped: true } };
      return { requestId: request.requestId, ok: true };
    });
    const driver = new WindowsHelperDriver(transport, true, () => now);
    try {
      await driver.bindWindow(12, '0xc', 'A');
      await driver.getWindowState();
      await driver.click('left', 'once', 5_000, 2);
      await expect(driver.bindWindow(13, '0xd', 'A')).rejects.toThrow('epoch-identity-mismatch');
      expect(driver.state()).toMatchObject({ bound: false, dedup: { size: 1, highWater: 1, commandSequence: 1 } });
      now = 2_000;
      await driver.bindWindow(12, '0xc', 'A');
      expect(driver.state()).toMatchObject({ heartbeat: { stale: true }, dedup: { size: 1, highWater: 1, commandSequence: 1 }, generation: 2 });
      await driver.heartbeat();
      await driver.getWindowState();
      expect(await driver.click('left', 'once', 5_000, 2)).toEqual({ duplicate: true });
      await driver.click('left', 'next', 5_000, 2);
      await driver.bindWindow(12, '0xc', 'B');
      await driver.getWindowState();
      await driver.click('left', 'once', 5_000, 2);
      await expect(driver.bindWindow(12, '0xc', 'A')).rejects.toThrow('stale-epoch');
      expect(driver.state()).toMatchObject({ bound: false, dedup: { size: 1, highWater: 1, commandSequence: 1 } });
      await driver.bindWindow(12, '0xc', 'B');
      await driver.getWindowState();
      expect(await driver.click('left', 'once', 5_000, 2)).toEqual({ duplicate: true });
      expect(transport.requests.filter(request => request.command === 'click').map(request => [request.epoch, request.commandSeq])).toEqual([['A', 1], ['A', 2], ['B', 1]]);
    } finally { await driver.shutdown(); }
  });

  it('requires confirmed release, shares same-epoch release, and blocks ordinary dispatch after failure', async () => {
    let releaseCalls = 0;
    let resolveRelease: ((value: HelperResponse) => void) | undefined;
    const transport = new FakeHelperTransport(request => {
      if (request.command === 'bindWindow') return { requestId: request.requestId, ok: true, result: { bound: true, pid: request.pid, hwnd: request.hwnd, epoch: request.epoch } };
      if (request.command === 'getWindowState') return { requestId: request.requestId, ok: true, result: { exists: true, focused: true, visible: true, pid: 12, hwnd: '0xc' } };
      if (request.command === 'releaseOwnedInputs') {
        releaseCalls += 1;
        if (releaseCalls === 1) return new Promise<HelperResponse>(resolve => { resolveRelease = resolve; });
        return { requestId: request.requestId, ok: true, result: { released: true } };
      }
      return { requestId: request.requestId, ok: true, result: {} };
    });
    const driver = new WindowsHelperDriver(transport, true, () => 100, 250, { releaseTimeoutMs: 20, inFlightLimit: 1 });
    await driver.bindWindow(12, '0xc', 'A'); await driver.getWindowState();
    const first = driver.releaseOwnedInputs(); const second = driver.releaseOwnedInputs(); expect(first).toBe(second); await expect(first).rejects.toThrow('helper-release-timeout');
    await expect(driver.click('left', 'blocked', 5_000)).rejects.toThrow('release-uncertain');
    resolveRelease?.({ requestId: 'late', ok: true, result: { released: true } });
    expect(releaseCalls).toBe(1);
    await expect(driver.releaseOwnedInputs()).resolves.toMatchObject({ released: true });
    expect(releaseCalls).toBe(2);
  });

  it('does not coalesce releases across generations in the same epoch', async () => {
    const finish: Array<() => void> = [];
    const transport = new FakeHelperTransport(request => {
      if (request.command === 'bindWindow') return { requestId: request.requestId, ok: true, result: { bound: true, pid: 12, hwnd: '0xc', epoch: 'A' } };
      if (request.command === 'getWindowState') return { requestId: request.requestId, ok: true, result: { exists: true, focused: true, visible: true, pid: 12, hwnd: '0xc' } };
      if (request.command === 'releaseOwnedInputs') return new Promise<HelperResponse>(resolve => {
        finish.push(() => resolve({ requestId: request.requestId, ok: true, result: { released: true } }));
      });
      return { requestId: request.requestId, ok: true };
    });
    const driver = new WindowsHelperDriver(transport, true, () => 100);
    await driver.bindWindow(12, '0xc', 'A');
    await driver.getWindowState();
    await driver.click('left', 'generation-1', 5_000, 1);
    const first = driver.releaseOwnedInputs();
    expect(driver.releaseOwnedInputs()).toBe(first);
    await driver.click('left', 'generation-2', 5_000, 2);
    const second = driver.releaseOwnedInputs();
    try {
      expect(second).not.toBe(first);
      expect(driver.releaseOwnedInputs()).toBe(second);
      expect(finish).toHaveLength(2);
    } finally {
      finish.forEach(reply => reply());
      await Promise.all([first, second]);
    }
  });

  it('does not let a late prior-epoch release clear the current release latch', async () => {
    let releaseCalls = 0;
    const pending: Array<(value: HelperResponse) => void> = [];
    const transport = new FakeHelperTransport(request => {
      if (request.command === 'bindWindow') return { requestId: request.requestId, ok: true, result: { bound: true, pid: request.pid, hwnd: request.hwnd, epoch: request.epoch } };
      if (request.command === 'getWindowState') return { requestId: request.requestId, ok: true, result: { exists: true, focused: true, visible: true, pid: request.pid ?? 12, hwnd: request.hwnd ?? '0xc' } };
      if (request.command === 'releaseOwnedInputs') {
        releaseCalls += 1;
        if (releaseCalls === 1) return new Promise<HelperResponse>(resolve => pending.push(resolve));
        return { requestId: request.requestId, ok: false, errorCode: 'release-failed' };
      }
      return { requestId: request.requestId, ok: true, result: { released: true } };
    });
    const driver = new WindowsHelperDriver(transport, true, () => 100, 250, { releaseTimeoutMs: 50 });
    await driver.bindWindow(12, '0xc', 'A');
    const releaseA = driver.releaseOwnedInputs();
    driver.setEpoch('B');
    await driver.bindWindow(12, '0xc', 'B');
    await driver.getWindowState();
    const releaseB = driver.releaseOwnedInputs();
    pending[0]({ requestId: transport.requests.find(request => request.command === 'releaseOwnedInputs')?.requestId ?? '', ok: true, result: { released: true } });
    await expect(releaseA).resolves.toMatchObject({ released: true });
    await expect(releaseB).rejects.toThrow('release-failed');
    await expect(driver.click('left', 'blocked-by-B', 5_000)).rejects.toThrow('release-uncertain');
    expect(driver.state().epoch).toBe('B');
    expect(releaseCalls).toBe(3);
  });

  it('keeps safety release available when ordinary slots are full', async () => {
    let releaseCalls = 0;
    const transport = new FakeHelperTransport(request => request.command === 'bindWindow'
      ? { requestId: request.requestId, ok: true, result: { bound: true, pid: request.pid, hwnd: request.hwnd } }
      : request.command === 'getWindowState'
      ? { requestId: request.requestId, ok: true, result: { exists: true, focused: true, visible: true, pid: 12, hwnd: '0xc' } }
      : request.command === 'releaseOwnedInputs'
      ? (++releaseCalls, { requestId: request.requestId, ok: true, result: { released: true } })
      : new Promise<HelperResponse>(() => undefined));
    const driver = new WindowsHelperDriver(transport, true, () => 100, 250, { inFlightLimit: 1, releaseTimeoutMs: 20 });
    await driver.bindWindow(12, '0xc', 'A');
    await driver.getWindowState();
    const ordinary = driver.moveRelative(1, 1, 'busy', 5_000);
    await expect(driver.releaseOwnedInputs()).resolves.toMatchObject({ released: true });
    expect(releaseCalls).toBe(1); void ordinary.catch(() => undefined);
  });

  it('does not let delayed focus evidence reopen a more recent window query', async () => {
    let replyToOlderQuery: (() => void) | undefined;
    const transport = new FakeHelperTransport(request => {
      if (request.command === 'bindWindow') return { requestId: request.requestId, ok: true, result: { bound: true, pid: 12, hwnd: '0xc' } };
      if (request.command === 'releaseOwnedInputs') return { requestId: request.requestId, ok: true, result: { released: true } };
      if (request.command === 'shutdown') return { requestId: request.requestId, ok: true, result: { stopped: true } };
      if (request.command !== 'getWindowState') return { requestId: request.requestId, ok: true };
      const evidence = (focused: boolean) => ({
        requestId: request.requestId, ok: true, result: { exists: true, focused, visible: true, pid: 12, hwnd: '0xc' },
      });
      if (replyToOlderQuery) return evidence(false);
      return new Promise<HelperResponse>(resolve => { replyToOlderQuery = () => resolve(evidence(true)); });
    });
    const driver = new WindowsHelperDriver(transport, true, () => 100);
    try {
      await driver.bindWindow(12, '0xc');
      const older = driver.getWindowState();
      const rejected = expect(older).rejects.toThrow('window-binding-superseded');
      expect((await driver.getWindowState()).focused).toBe(false);
      replyToOlderQuery!();
      await rejected;
      expect(() => driver.click('left', 'stale-focus', 200)).toThrow('window-not-actionable');
      expect(transport.requests.some(request => request.command === 'click')).toBe(false);
    } finally {
      await driver.shutdown();
    }
  });
});
