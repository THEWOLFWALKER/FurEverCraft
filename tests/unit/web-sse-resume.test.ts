import { expect, it, vi } from 'vitest';
import { subscribeEvents } from '../../web/src/api.js';

class EventSourceFixture extends EventTarget {
  static latest: EventSourceFixture;
  constructor(readonly url: string) { super(); EventSourceFixture.latest = this; }
  close() {}
  frame(kind: string, id: string, data: unknown) {
    this.dispatchEvent(new MessageEvent(kind, { lastEventId: id, data: JSON.stringify(data) }));
  }
}

it('accepts a lower boot snapshot and fences old events, snapshots, and disconnected sources', () => {
  vi.stubGlobal('EventSource', EventSourceFixture);
  const seen: unknown[] = [];
  const handlers = {
    onCursor: (value: string) => seen.push(value),
    onEvent: (event: { seq: string }) => seen.push(event.seq),
    onSnapshot: (snapshot: { cursor?: string }, restarted: boolean) => seen.push([snapshot.cursor, restarted]),
    onState: () => {},
  };
  const close = subscribeEvents(handlers, 'boot_old:9');
  try {
    const first = EventSourceFixture.latest;
    first.frame('snapshot', 'boot_new:2', { cursor: '2', gap: true });
    first.frame('control.message', 'boot_old:10', {});
    first.frame('snapshot', 'boot_old:11', { cursor: '11' });
    first.frame('control.message', 'boot_new:3', {});
    close();
    const stop = subscribeEvents(handlers, 'boot_new:3');
    try {
      expect(EventSourceFixture.latest.url).toBe('/api/v1/events/stream?cursor=boot_new%3A3');
      first.frame('snapshot', 'boot_old:12', { cursor: '12' });
      expect(seen).toEqual(['boot_new:2', ['2', true], 'boot_new:3', '3']);
    } finally { stop(); }
  } finally { close(); vi.unstubAllGlobals(); }
});
