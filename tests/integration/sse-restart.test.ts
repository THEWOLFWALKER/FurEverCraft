import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createRuntime } from '../../src/execution/factory.js';
import { createControlServer } from '../../src/server/index.js';

type Frame = { id?: string; kind?: string; data: Record<string, unknown> };
async function framesThroughSnapshot(url: string, lastId?: string) {
  const response = await fetch(`${url}/api/v1/events/stream`, {
    signal: AbortSignal.timeout(3_000),
    headers: { Connection: 'close', ...(lastId === undefined ? {} : { 'Last-Event-ID': lastId }) },
  });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const frames: Frame[] = [];
  let pending = '';
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) throw new Error('SSE ended before snapshot');
      pending += decoder.decode(result.value, { stream: true });
      for (let boundary = pending.indexOf('\n\n'); boundary >= 0; boundary = pending.indexOf('\n\n')) {
        const lines = pending.slice(0, boundary).split('\n');
        pending = pending.slice(boundary + 2);
        const field = (name: string) => lines.find(line => line.startsWith(`${name}: `))?.slice(name.length + 2);
        const data = field('data');
        if (!data) continue;
        const frame = { id: field('id'), kind: field('event'), data: JSON.parse(data) };
        frames.push(frame);
        if (frame.kind === 'snapshot') return frames;
      }
    }
  } finally { await reader.cancel(); }
}

it.each([0, 1, 3])('resyncs an old boot cursor with %i new volatile events', async count => {
  const dir = mkdtempSync(join(tmpdir(), 'furevercraft-sse-restart-'));
  const db = join(dir, 'state.sqlite');
  async function withRuntime<T>(work: (runtime: ReturnType<typeof createRuntime>, url: string) => Promise<T>) {
    const runtime = createRuntime({ db });
    const server = createControlServer(runtime);
    try { return await work(runtime, await server.listen({ host: '127.0.0.1', port: 0 })); }
    finally { try { await server.close(); } finally { await runtime.close(); } }
  }
  try {
    const original = await withRuntime(async (runtime, url) => {
      runtime.session.events.publish('fixture.durable', { value: 'stored' }, true);
      runtime.session.events.publish('fixture.volatile', { value: 'old' });
      const first = await framesThroughSnapshot(url);
      expect(first.map(frame => frame.kind)).toEqual(['fixture.durable', 'fixture.volatile', 'snapshot']);
      expect(first[0]?.data).toEqual({ value: 'stored' });
      expect(first[1]?.data).toEqual({ value: 'old' });
      expect(first[2]?.data.cursor).toBe('2');
      expect(first[2]?.id).toBeTruthy();
      return first[2]!;
    });
    await withRuntime(async (runtime, url) => {
      for (let n = 0; n < count; n++) runtime.session.events.publish('fixture.volatile', { value: 'new', n });
      const resumed = await framesThroughSnapshot(url, original.id!);
      expect(resumed.map(frame => frame.kind)).toEqual(['gap', 'snapshot']);
      expect(resumed[0]?.data.reason).toBe('stream-restarted');
      expect(resumed[1]?.data).toMatchObject({ gap: true, cursor: String(1 + count) });
      expect(resumed[1]?.id).not.toBe(original.id);
      const legacy = await framesThroughSnapshot(url, '2');
      expect(legacy.map(frame => frame.kind)).toEqual(['gap', 'snapshot']);
      expect(legacy[0]?.data.reason).toBe('cursor-boot-unknown');
      expect(legacy[1]?.id).toBe(resumed[1]?.id);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
