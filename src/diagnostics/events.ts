import { randomUUID } from 'node:crypto';
import { nextId, type BodyContext } from '../contracts/index.js';
import type { SQLiteStore } from '../persistence/store.js';
import { redact } from './redaction.js';

export type Event = { seq: string; eventId: string; kind: string; payload: unknown; durable: boolean; context?: unknown };
export type EventRead = { events: Event[]; gap: boolean; next: string; scannedCursor: string; availableFrom: string };

export class EventHub {
  private readonly events: Event[] = [];
  readonly bootEpoch: string;
  private seq: bigint;
  private readonly subscribers = new Set<(event: Event) => void>();
  constructor(private readonly capacity = 1024, private readonly store?: SQLiteStore, private readonly defaultContext?: BodyContext) {
    this.bootEpoch = `boot_${randomUUID()}`;
    this.seq = BigInt(store?.getLatestCriticalSequence() ?? '0');
  }
  publish(kind: string, payload: unknown, durable = false, context: unknown = this.defaultContext) {
    return this.stage(kind, payload, durable, context)();
  }
  /** Persist now, but notify only after the caller's synchronous transaction has committed.
   * Discard the callback on rollback; no other events may be published in between. */
  stage(kind: string, payload: unknown, durable = false, context: unknown = this.defaultContext): () => Event {
    const sequence = this.seq + 1n;
    const event: Event = { seq: sequence.toString(), eventId: nextId('event'), kind, payload: redact(payload), durable: durable && this.store !== undefined, context: redact(context) };
    if (event.durable) this.store!.addCriticalEvent(event);
    return () => {
      this.seq = sequence;
      this.events.push(event);
      while (this.events.length > this.capacity) this.events.shift();
      for (const subscriber of this.subscribers) { try { subscriber(event); } catch { /* isolate consumers */ } }
      return event;
    };
  }
  subscribe(listener: (event: Event) => void) { this.subscribers.add(listener); return () => this.subscribers.delete(listener); }
  /** Highest sequence assigned so far, including non-durable events. Used to build SSE snapshots. */
  head(): string { return this.seq.toString(); }
  read(after = '0', limit = 100, filter?: string, visible?: (event: Event) => boolean): EventRead {
    if (!/^\d+$/.test(after)) throw new Error('invalid-event-cursor');
    if (!Number.isInteger(limit) || limit < 1 || limit > 10000) throw new Error('invalid-event-limit');
    const cursor = BigInt(after);
    const scanLimit = Math.max(1, this.capacity, limit);
    const durable = this.store?.getCriticalEvents(after, scanLimit + 1) as Event[] ?? [];
    // When SQLite has another page, don't advance past that unread range using
    // a newer ring-buffer entry. A later read can merge the next contiguous slice.
    const scanThrough = durable.length > scanLimit ? BigInt(durable.pop()!.seq) - 1n : this.seq;
    const retained = this.events.filter(e => BigInt(e.seq) > cursor && BigInt(e.seq) <= scanThrough);
    const bySeq = new Map<string, Event>();
    for (const event of [...durable, ...retained]) bySeq.set(event.seq, event);
    const all = [...bySeq.values()].sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1));
    const scanned = all.filter(e => BigInt(e.seq) > cursor);
    const matching = scanned.filter(event => (!filter || event.kind === filter) && (!visible || visible(event)));
    const events = matching.slice(0, limit);
    const scannedCursor = events.length === limit ? events.at(-1)!.seq : scanThrough > cursor ? String(scanThrough) : after;
    const matchingRetained = filter ? this.events.filter(event => event.kind === filter) : this.events;
    const retainedFirst = matchingRetained.length ? BigInt(matchingRetained[0]!.seq) : this.seq + 1n;
    const durableMatching = filter ? this.store?.getCriticalEvents(after, this.capacity, filter) as Event[] ?? [] : durable;
    const durableFirst = durableMatching.length ? BigInt(durableMatching[0]!.seq) : this.seq + 1n;
    const available = this.store ? (durableFirst < retainedFirst ? durableFirst : retainedFirst) : retainedFirst;
    let expected = cursor + 1n;
    let gap = false;
    if (!filter) {
      const end = BigInt(scannedCursor);
      for (const event of scanned) {
        const sequence = BigInt(event.seq);
        if (sequence > end) break;
        if (sequence !== expected) { gap = true; break; }
        expected++;
      }
      if (expected <= end) gap = true;
    }
    return { events, gap, next: events.at(-1)?.seq ?? after, scannedCursor, availableFrom: available.toString() };
  }
}
