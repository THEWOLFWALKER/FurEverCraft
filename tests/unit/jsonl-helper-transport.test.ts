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
  if (mode === 'reply') {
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

async function withPeer(run: (transport: JsonlHelperTransport, wire: HelperResponse[]) => Promise<void>) {
  const child = spawn(process.execPath, ['-e', peerSource], { stdio: ['pipe', 'pipe', 'pipe'] });
  const transport = new JsonlHelperTransport(child, { requestTimeoutMs: 3_000 });
  const dead = new Promise<void>(resolve => child.once('close', () => resolve()));
  const wire: HelperResponse[] = [];
  const reader = createInterface({ input: child.stdout });
  reader.on('line', line => { wire.push(JSON.parse(line) as HelperResponse); });
  try {
    await vi.waitFor(() => expect(wire).toContainEqual({ requestId: null, ok: true, result: 'ready' }), { timeout: 1_000 });
    await run(transport, wire);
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
