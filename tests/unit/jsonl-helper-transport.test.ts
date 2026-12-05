import { spawn } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { createInterface } from 'node:readline';
import { describe, expect, it, vi } from 'vitest';
import { JsonlHelperTransport, type HelperResponse } from '../../src/bridge/windows/driver.js';

// Synthetic JSONL peer: only stdio; no Windows helper, input, capture, or sockets.
const peerSource = String.raw`
const { createInterface } = require('node:readline');
const stdin = createInterface({ input: process.stdin });
function write(...frames) {
  process.stdout.write(frames.map(frame => JSON.stringify(frame) + '\n').join(''));
}
write({ requestId: null, ok: true, result: 'ready' });
stdin.on('line', line => {
  const { requestId, mode, lateId } = JSON.parse(line);
  if (mode === 'stderr-reply') {
    process.stderr.write('synthetic-stderr:'.repeat(100));
  }
  if (mode === 'reply' || mode === 'stderr-reply') {
    write({ requestId: 'unknown-id', ok: true, result: 'wrong-id' },
      { requestId, ok: true, result: { proofScope: 'synthetic_contract', pulse: 17 } },
      { requestId, ok: true, result: 'duplicate' });
  } else if (mode === 'reject') {
    write({ requestId, ok: false, errorCode: 'fixture-denied', error: 'fixture refused' });
  } else if (mode === 'late-then-reply') {
    write({ requestId: lateId, ok: true, result: 'late' },
      { requestId, ok: true, result: 'fresh' });
  }
  write({ requestId: null, ok: true, result: { received: requestId } });
});
`;

function within<T>(promise: Promise<T>, label: string, ms = 750): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`fixture deadline: ${label}`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

async function withPeer(run: (transport: JsonlHelperTransport, wire: HelperResponse[], exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>) => Promise<void>, options: ConstructorParameters<typeof JsonlHelperTransport>[1] = {}) {
  const child = spawn(process.execPath, ['-e', peerSource], { stdio: ['pipe', 'pipe', 'pipe'] });
  const transport = new JsonlHelperTransport(child, { requestTimeoutMs: 3_000, ...options });
  const dead = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  const wire: HelperResponse[] = [];
  const reader = createInterface({ input: child.stdout });
  reader.on('line', line => { wire.push(JSON.parse(line) as HelperResponse); });
  try {
    await vi.waitFor(() => expect(wire).toContainEqual({ requestId: null, ok: true, result: 'ready' }), { timeout: 1_000 });
    await run(transport, wire, dead);
  } finally {
    try {
      await within(transport.close(), 'close the fixture');
    } finally {
      reader.close();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await within(dead, 'reap the fixture');
    }
  }
}

function sendAndObserve(transport: JsonlHelperTransport, requestId: string, mode: string, signal?: AbortSignal, lateId?: string) {
  // Attach both handlers immediately, even while waiting for independent wire evidence.
  return transport.send({ requestId, command: 'probe', mode, lateId }, signal).then(
    response => ({ response }),
    (error: unknown) => ({ error }),
  );
}

async function saw(wire: HelperResponse[], frame: HelperResponse) {
  await vi.waitFor(() => expect(wire).toContainEqual(frame), { timeout: 1_000 });
}

const accepted = { requestId: 'accept', ok: true, result: { proofScope: 'synthetic_contract', pulse: 17 } };
const refused = { requestId: 'refuse', ok: false, errorCode: 'fixture-denied', error: 'fixture refused' };

describe('JsonlHelperTransport response settlement', () => {
  it('reserves wire capacity for release and shutdown under diagnostic and ordinary load', async () => {
    await withPeer(async (transport, wire, exited) => {
      const waiting = (['probe', 'getWindowState', 'heartbeat', 'moveRelative'] as const).map(command =>
        transport.send({ requestId: command, command, mode: 'hold' }).catch((error: unknown) => error));
      const extraProbe = transport.send({ requestId: 'extra-probe', command: 'probe', mode: 'hold' }).catch((error: unknown) => error);
      const extraMove = transport.send({ requestId: 'extra-move', command: 'moveRelative', mode: 'hold' }).catch((error: unknown) => error);
      const release = transport.send({ requestId: 'urgent-release', command: 'releaseOwnedInputs', mode: 'reply' });
      const stop = transport.send({ requestId: 'urgent-stop', command: 'shutdown', mode: 'reply' });
      const settled = Promise.allSettled([release, stop]);
      await expect(transport.send({ requestId: 'extra-release', command: 'releaseOwnedInputs', mode: 'hold' })).rejects.toMatchObject({ code: 'helper-safety-limit' });
      expect(await within(settled, 'emergency replies under load')).toMatchObject([
        { status: 'fulfilled', value: { ok: true } }, { status: 'fulfilled', value: { ok: true } },
      ]);
      expect(await within(extraProbe, 'diagnostic overflow')).toMatchObject({ code: 'helper-diagnostic-limit' });
      expect(await within(extraMove, 'ordinary overflow')).toMatchObject({ code: 'helper-inflight-limit' });
      for (const id of ['probe', 'getWindowState', 'heartbeat', 'moveRelative', 'urgent-release', 'urgent-stop']) {
        await saw(wire, { requestId: null, ok: true, result: { received: id } });
      }
      expect(transport.state()).toMatchObject({ pending: 4, pendingPeak: 6, safetyPendingPeak: 2, diagnosticPending: 3 });
      const latency = transport.state().releaseLatencyMs;
      expect(latency).toBeGreaterThanOrEqual(0);
      expect(latency).toBeLessThan(750);
      await transport.close();
      expect(await Promise.all(waiting)).toMatchObject(Array.from({ length: 4 }, () => ({ code: 'helper-closed' })));
      expect(transport.state()).toMatchObject({ pending: 0, safetyPending: 0, diagnosticPending: 0, closed: true });
      const exit = await within(exited, 'synthetic peer exit');
      expect(exit).toEqual({ code: 0, signal: null });
      console.info('synthetic helper resource evidence', { pendingPeak: transport.state().pendingPeak, releaseLatencyMs: latency, exit });
    }, { maxInFlight: 1, maxDiagnosticInFlight: 3, maxSafetyInFlight: 2 });
  });

  it('bounds ordinary and safety pending independently and records peaks/latency', async () => {
    await withPeer(async (transport, wire) => {
      const ordinary = transport.send({ requestId: 'ordinary', command: 'moveRelative', mode: 'hold' }).catch((error: unknown) => error);
      await saw(wire, { requestId: null, ok: true, result: { received: 'ordinary' } });
      expect(transport.state()).toMatchObject({ pendingPeak: 1, safetyPendingPeak: 0 });
      await expect(transport.send({ requestId: 'ordinary-2', command: 'moveRelative', mode: 'hold' })).rejects.toMatchObject({ code: 'helper-inflight-limit' });
      const release = transport.send({ requestId: 'release', command: 'releaseOwnedInputs', mode: 'reply' });
      await saw(wire, { requestId: 'release', ok: true, result: { proofScope: 'synthetic_contract', pulse: 17 } });
      await expect(release).resolves.toMatchObject({ ok: true });
      expect(transport.state()).toMatchObject({ pendingPeak: 2, safetyPendingPeak: 1, safetyPending: 0 });
      expect(transport.state().releaseLatencyMs).toEqual(expect.any(Number));
      await transport.close();
      expect(await ordinary).toMatchObject({ code: 'helper-closed' });
    }, { maxInFlight: 1 });
  });

  it('keeps safety channel available over ordinary saturation, rejects excess safety, and cleans on exit', async () => {
    await withPeer(async (transport, wire) => {
      const ordinary = transport.send({ requestId: 'ordinary', command: 'moveRelative', mode: 'hold' }).catch((error: unknown) => error);
      await saw(wire, { requestId: null, ok: true, result: { received: 'ordinary' } });
      const safety = transport.send({ requestId: 'release', command: 'releaseOwnedInputs', mode: 'hold' }).catch((error: unknown) => error);
      await saw(wire, { requestId: null, ok: true, result: { received: 'release' } });
      await expect(transport.send({ requestId: 'stop', command: 'shutdown', mode: 'hold' })).rejects.toMatchObject({ code: 'helper-safety-limit' });
      expect(transport.state()).toMatchObject({ pending: 2, pendingPeak: 2, safetyPending: 1 });
      await transport.close();
      expect(await Promise.all([ordinary, safety])).toMatchObject([
        { code: 'helper-closed' }, { code: 'helper-closed' },
      ]);
      expect(transport.state()).toMatchObject({ pending: 0, safetyPending: 0, closed: true });
    }, { maxInFlight: 1, maxSafetyInFlight: 1 });
  });

  it('stderr diagnostics are bounded independently and do not consume request quota', async () => {
    await withPeer(async (transport, wire) => {
      const release = transport.send({ requestId: 'release', command: 'releaseOwnedInputs', mode: 'stderr-reply' });
      await saw(wire, { requestId: 'release', ok: true, result: { proofScope: 'synthetic_contract', pulse: 17 } });
      await expect(release).resolves.toMatchObject({ ok: true });
      await vi.waitFor(() => expect(transport.state()).toMatchObject({ pending: 0, pendingPeak: 1, safetyPendingPeak: 1, stderrBytes: 64, stderrDropped: 1636 }));
      expect(transport.drainStderr()).toHaveLength(64);
      expect(transport.state().stderrBytes).toBe(0);
    }, { stderrLimitBytes: 64, maxSafetyInFlight: 1 });
  });
  it('returns the raw matching positive reply, not an unknown-ID or duplicate frame', async () => {
    await withPeer(async (transport, wire) => {
      const abort = new AbortController();
      const settled = sendAndObserve(transport, 'accept', 'reply', abort.signal);
      await saw(wire, { requestId: 'unknown-id', ok: true, result: 'wrong-id' });
      await saw(wire, accepted);
      await saw(wire, { requestId: 'accept', ok: true, result: 'duplicate' });
      await expect(within(settled, 'matching positive reply reached stdout but did not settle')).resolves.toEqual({ response: accepted });
      expect(transport.state().pending).toBe(0);
      expect(getEventListeners(abort.signal, 'abort')).toHaveLength(0);
    });
  });

  it('returns a matching negative reply as a raw response, not a transport rejection', async () => {
    await withPeer(async (transport, wire) => {
      const settled = sendAndObserve(transport, 'refuse', 'reject');
      await saw(wire, refused);
      await expect(within(settled, 'matching negative reply reached stdout but did not settle')).resolves.toEqual({ response: refused });
    });
  });

  it('rejects an aborted request and does not route its late reply to the next request', async () => {
    await withPeer(async (transport, wire) => {
      const abort = new AbortController();
      const aborted = sendAndObserve(transport, 'abort', 'hold', abort.signal);
      await saw(wire, { requestId: null, ok: true, result: { received: 'abort' } });
      abort.abort();
      await expect(within(aborted, 'abort settlement')).resolves.toMatchObject({ error: { code: 'helper-aborted' } });
      expect(transport.state().pending).toBe(0);
      expect(getEventListeners(abort.signal, 'abort')).toHaveLength(0);

      const fresh = sendAndObserve(transport, 'fresh', 'late-then-reply', undefined, 'abort');
      await saw(wire, { requestId: 'abort', ok: true, result: 'late' });
      await saw(wire, { requestId: 'fresh', ok: true, result: 'fresh' });
      await expect(within(fresh, 'fresh reply reached stdout but did not settle')).resolves.toEqual({ response: { requestId: 'fresh', ok: true, result: 'fresh' } });
    });
  });

  it('rejects all unmatched requests on close and refuses subsequent sends', async () => {
    await withPeer(async (transport, wire) => {
      const abort = new AbortController();
      const first = sendAndObserve(transport, 'close-first', 'hold', abort.signal);
      const second = sendAndObserve(transport, 'close-second', 'hold', abort.signal);
      await saw(wire, { requestId: null, ok: true, result: { received: 'close-second' } });
      await within(transport.close(), 'close with pending requests');
      await expect(within(Promise.all([first, second]), 'close settlement')).resolves.toMatchObject([
        { error: { code: 'helper-closed' } }, { error: { code: 'helper-closed' } },
      ]);
      expect(getEventListeners(abort.signal, 'abort')).toHaveLength(0);
      expect(transport.state()).toMatchObject({ pending: 0, closed: true });
      await expect(transport.send({ requestId: 'after-close', command: 'probe' })).rejects.toMatchObject({ code: 'helper-closed' });
    });
  });
});
