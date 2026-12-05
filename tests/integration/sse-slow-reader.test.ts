import { get, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { createRuntime } from '../../src/execution/factory.js';
import { createControlServer } from '../../src/server/index.js';

const framePayload = 'x'.repeat(12 * 1024);
const writeCap = 64 * 1024;
const maxProduced = 700;
const maxReadBytes = 10 * 1024 * 1024;
const connectionDeadlineMs = 10_000;
type Frame = { id?: string; kind: string; data: { index?: number; cursor?: string; reason?: string; gap?: boolean; marker?: string } };

async function readFrames(response: IncomingMessage, stopAt?: string): Promise<{ frames: Frame[]; bytes: number }> {
  const frames: Frame[] = [];
  let bytes = 0;
  let pending = '';
  for await (const chunk of response as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > maxReadBytes) throw new Error(`TCP response exceeded read budget: ${bytes}`);
    pending += chunk.toString('utf8'); // fixture payload, IDs and SSE delimiters are ASCII
    for (let end = pending.indexOf('\n\n'); end >= 0; end = pending.indexOf('\n\n')) {
      const lines = pending.slice(0, end).split('\n');
      pending = pending.slice(end + 2);
      const read = (name: string) => lines.find(line => line.startsWith(`${name}: `))?.slice(name.length + 2);
      const kind = read('event');
      const data = read('data');
      if (!kind || !data) continue;
      frames.push({ id: read('id'), kind, data: JSON.parse(data) });
      if (kind === stopAt) return { frames, bytes };
    }
  }
  return { frames, bytes };
}

it('never writes a new old-scope replay frame after the runtime scope changes during a pending-credit wait', { timeout: 10_000 }, async () => {
  const runtime = createRuntime();
  const server = createControlServer(runtime, { maxSsePendingBytes: writeCap, pollMs: 5 });
  let queuedBeforeSwitch = 0;
  let switched = false;
  // Tap actual response write calls only to mark the pre-switch boundary. The wire
  // parser below independently determines which complete frames were delivered.
  server.addHook('onRequest', async request => {
    const response = request.raw.socket; // schedule after the first batch filled the pending budget
    if (request.url !== '/api/v1/events/stream') return;
    setImmediate(() => {
      queuedBeforeSwitch = response.bytesWritten;
      runtime.bridge.context.worldGenerationId = 'new-runtime-world';
      runtime.bridge.context.bodyEpoch = 'new-runtime-body';
      switched = true;
    });
  });
  const controller = new AbortController();
  const socketSet = new Set<Socket>();
  server.server.on('connection', socket => socketSet.add(socket));
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const oldScope = { ...runtime.bridge.context };
    for (let index = 1; index <= 15; index++) {
      runtime.session.events.publish('fixture.scope', { index, marker: 'old-scope-marker', padding: framePayload }, false, oldScope);
    }
    const url = await server.listen({ host: '127.0.0.1', port: 0 });
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get(`${url}/api/v1/events/stream`, { agent: false, signal: controller.signal }, resolve).once('error', reject);
    });
    const result = await readFrames(response, 'snapshot');
    expect(switched).toBe(true);
    const oldFrames = result.frames.filter(frame => frame.data.marker === 'old-scope-marker');
    expect(oldFrames.length).toBeGreaterThan(0);
    expect(oldFrames.length * framePayload.length, `old frames=${oldFrames.length}; TCP bytes submitted before switch=${queuedBeforeSwitch}`).toBeLessThanOrEqual(queuedBeforeSwitch);
    expect(result.frames.at(-1)).toMatchObject({ kind: 'gap', data: { reason: 'stream-scope-changed', gap: true } });
  } finally {
    clearTimeout(timeout);
    controller.abort();
    for (const socket of socketSet) socket.destroy();
    try { await server.close(); } finally { await runtime.close(); }
  }
});

it.each(['slow-consumer', 'shutdown', 'peer-abort'] as const)('reclaims a never-draining TCP peer on %s before releasing its slot', { timeout: 15_000 }, async reason => {
  const runtime = createRuntime();
  const state: Array<[string, boolean]> = [];
  let peer: Socket | undefined;
  const server = createControlServer(runtime, {
    maxSseConnections: 1, maxSsePendingBytes: writeCap, maxSseEvents: 1000, maxSseBytes: maxReadBytes,
    pollMs: 5, sseSlowConsumerMs: 300, heartbeatMs: 60_000,
    onSseConnection: entry => state.push([entry, peer?.destroyed ?? false]),
  });
  let wireClosed = false;
  server.server.once('connection', socket => {
    peer = socket;
    socket.once('close', () => { wireClosed = true; });
  });
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), connectionDeadlineMs);
  try {
    const url = await server.listen({ host: '127.0.0.1', port: 0 });
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get(`${url}/api/v1/events/stream`, { agent: false, signal: controller.signal }, response => {
        response.pause();
        response.on('error', () => {});
        resolve(response);
      }).once('error', reject);
    });
    expect(response.statusCode).toBe(200);
    for (let index = 0; index < maxProduced && (peer?.writableLength ?? 0) < framePayload.length; index++) {
      runtime.session.events.publish('fixture.never-drained', { index, padding: framePayload });
      await delay(7);
    }
    expect(peer!.writableLength).toBeGreaterThanOrEqual(framePayload.length);
    // One further frame can fill the remaining write credit and trigger live slow-consumer logic.
    for (let index = 0; index < 8; index++) runtime.session.events.publish('fixture.never-drained', { index, padding: framePayload });
    const closing = reason === 'shutdown' ? server.close() : undefined;
    if (reason === 'peer-abort') controller.abort();
    const until = Date.now() + 2000;
    while (!wireClosed && Date.now() < until) await delay(10);
    console.info('Never-draining peer:', { reason, wireClosed, destroyed: peer?.destroyed, queued: peer?.writableLength, state });
    expect(wireClosed).toBe(true);
    expect(peer?.destroyed).toBe(true);
    expect(state).toEqual([['open', false], ['closed', true]]);
    await closing;
    if (reason !== 'shutdown') {
      const replacement = await fetch(`${url}/api/v1/events/stream?cursor=0`, { signal: AbortSignal.timeout(2000) });
      try { expect(replacement.status).toBe(200); }
      finally { await replacement.body?.cancel(); }
    }
  } finally {
    clearTimeout(deadline);
    controller.abort();
    peer?.destroy();
    try { await server.close(); } finally { await runtime.close(); }
  }
});

it('applies TCP backpressure and resumes the first undelivered SSE event from the last observed ID', { timeout: 15_000 }, async () => {
  const runtime = createRuntime();
  const state: string[] = [];
  const server = createControlServer(runtime, {
    maxSsePendingBytes: writeCap, maxSseEvents: 1000, maxSseBytes: maxReadBytes,
    pollMs: 5, sseSlowConsumerMs: 300, heartbeatMs: 60_000,
    onSseConnection: entry => state.push(entry),
  });
  let firstResponse: ServerResponse | undefined;
  server.server.prependOnceListener('request', (_request, response) => { firstResponse = response; });
  const connections = new Set<AbortController>();
  const peers = new Set<Socket>();
  server.server.on('connection', peer => {
    peers.add(peer);
    peer.once('close', () => peers.delete(peer));
  });
  const open = (url: string, lastId?: string) => new Promise<IncomingMessage>((resolve, reject) => {
    const controller = new AbortController();
    connections.add(controller);
    const deadline = setTimeout(() => controller.abort(), connectionDeadlineMs);
    const request = get(`${url}/api/v1/events/stream`, {
      signal: controller.signal, agent: false,
      ...(lastId === undefined ? {} : { headers: { 'Last-Event-ID': lastId } }),
    }, response => {
      response.pause(); // do not drain the real TCP HTTP response until the server backs up
      response.on('error', () => {}); // readFrames will observe errors once consuming
      resolve(response);
    });
    request.once('error', reject);
    request.once('close', () => { clearTimeout(deadline); connections.delete(controller); });
  });
  try {
    const url = await server.listen({ host: '127.0.0.1', port: 0 });
    const stalled = await open(url);
    expect(stalled.statusCode).toBe(200);
    const peer = [...peers][0]!;
    expect(peer.remoteAddress).toBe('127.0.0.1');
    let queuedPeak = 0;
    let produced = 0;
    // Pace below the SSE poll rate so a single synchronous batch cannot fake sustained pressure.
    for (; produced < maxProduced && !firstResponse?.writableEnded;) {
      runtime.session.events.publish('fixture.tcp', { index: ++produced, padding: framePayload });
      await delay(7);
      queuedPeak = Math.max(queuedPeak, peer.writableLength);
    }
    const stalledDiagnostics = { produced, queuedPeak, wireBytes: peer.bytesWritten, state: [...state] };
    console.info('SSE stalled TCP:', JSON.stringify(stalledDiagnostics));
    expect(queuedPeak, JSON.stringify(stalledDiagnostics)).toBeGreaterThanOrEqual(framePayload.length);
    expect(queuedPeak).toBeLessThanOrEqual(writeCap + 1024);
    expect(firstResponse?.writableEnded).toBe(true);

    const before = await readFrames(stalled);
    const until = Date.now() + 1000;
    while (!state.includes('closed') && Date.now() < until) await delay(5);
    expect(state).toEqual(['open', 'closed']);
    const gap = before.frames.at(-1)!;
    expect(gap).toMatchObject({ kind: 'gap', data: { gap: true, reason: 'slow-consumer' } });
    expect(gap.id).toBeUndefined();
    const delivered = before.frames.filter(frame => frame.kind === 'fixture.tcp');
    const last = delivered.at(-1)!;
    expect(last.id).toMatch(/^boot_[^:]+:\d+$/);
    expect(gap.data.cursor).toBe(String(last.data.index));
    expect(delivered.map(frame => frame.data.index)).toEqual(Array.from({ length: delivered.length }, (_, i) => i + 1));
    expect(delivered.length).toBeLessThan(produced);

    // This marker is published after replay starts but before its pending-credit
    // wait can complete. It must be delivered by live polling after the snapshot.
    let publishedDuringReplay = false;
    const publishDuringReplay = () => setImmediate(() => {
      runtime.session.events.publish('fixture.live-during-replay', { index: produced + 1, marker: 'same-scope-live' });
      publishedDuringReplay = true;
    });
    server.server.prependOnceListener('request', publishDuringReplay);
    const resumed = await open(url, last.id);
    expect(resumed.statusCode).toBe(200);
    const after = await readFrames(resumed, 'fixture.live-during-replay');
    expect(publishedDuringReplay).toBe(true);
    console.info('SSE reconnect frames:', JSON.stringify(after.frames.map(frame => [frame.kind, frame.data.index ?? frame.data.reason ?? frame.data.cursor])));
    expect(after.frames.map(frame => frame.kind)).not.toContain('gap');
    expect(after.frames.slice(-2)).toMatchObject([
      { kind: 'snapshot', data: { gap: false, cursor: String(produced) } },
      { kind: 'fixture.live-during-replay', data: { index: produced + 1, marker: 'same-scope-live' } },
    ]);
    expect(after.frames.filter(frame => frame.kind === 'fixture.tcp').map(frame => frame.data.index))
      .toEqual(Array.from({ length: produced - delivered.length }, (_, i) => delivered.length + i + 1));
    console.info('SSE resumed TCP:', JSON.stringify({ delivered: delivered.length, replayed: produced - delivered.length, beforeBytes: before.bytes, afterBytes: after.bytes }));
  } finally {
    for (const controller of connections) controller.abort();
    for (const peer of peers) peer.destroy();
    try { await server.close(); } finally { await runtime.close(); }
  }
});
