/** SSE resume ids include a boot epoch; SQLite and JSON event APIs use decimal sequences. */
export function parseStreamCursor(value: string): { boot?: string; seq: string } | undefined {
  const match = /^(?:([a-zA-Z0-9_-]{1,64}):)?(\d{1,64})$/.exec(value);
  return match ? { boot: match[1], seq: match[2]! } : undefined;
}

export function streamCursor(boot: string, seq: string): string { return `${boot}:${seq}`; }

/** Only a snapshot may move an established subscriber to another boot. */
export function acceptStreamCursor(current: string, next: string, snapshot = false, resync = false): boolean {
  const incoming = parseStreamCursor(next);
  if (!incoming) return false;
  const previous = parseStreamCursor(current);
  if (!previous) return snapshot;
  if (previous.boot !== incoming.boot) return snapshot || previous.boot === undefined;
  return (snapshot && resync) || BigInt(incoming.seq) >= BigInt(previous.seq);
}
