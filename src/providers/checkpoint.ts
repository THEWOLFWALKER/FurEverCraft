import { z } from 'zod';
import type { ModelMessage, ToolCall } from './scripted/index.js';

const coordinate = z.number().int().min(-30_000_000).max(30_000_000);
const placement = z.object({ x: coordinate, y: coordinate }).strict();
const historyItem = z.discriminatedUnion('kind', [
  placement.extend({ kind: z.literal('confirmed-placement') }),
  z.object({ kind: z.literal('inventory-count'), count: z.number().int().min(0).max(1_000_000) }).strict(),
]);
const historySchema = z.object({ version: z.literal(1), groups: z.array(z.array(historyItem).min(1).max(8)).min(1).max(7) }).strict();
type Item = z.infer<typeof historyItem>;
export const CHECKPOINT_MAX_BYTES = 8192;
export const continuationTools: ReadonlySet<string> = new Set(['get_inventory']);

/** No raw provider IDs, messages, result strings, context, or tool arguments cross this boundary. */
export class CheckpointHistory {
  private readonly groups: Item[][] = [];
  private eligible = true;

  pair(calls: ToolCall[], results: ReadonlyMap<string, unknown>) {
    if (!this.eligible || this.groups.length >= 7 || !calls.length || calls.length > 8 || results.size !== calls.length) { this.eligible = false; return; }
    const group: Item[] = [];
    for (const call of calls) {
      const envelope = results.get(call.id) as { callId?: unknown; name?: unknown; ok?: unknown; result?: unknown } | undefined;
      if (envelope?.ok !== true || envelope.callId !== call.id || envelope.name !== call.name) break;
      if (call.arguments.length > 256) break;
      let args: Record<string, unknown>;
      try { args = JSON.parse(call.arguments); } catch { break; }
      if (call.name === 'start_skill') {
        const parsed = placement.extend({ skill: z.literal('place_one') }).safeParse(args);
        const result = envelope.result as { outcome?: unknown; status?: unknown } | undefined;
        // ToolRouter only returns ok for a succeeded, confirmed execution backed by confirmed effect rows.
        if (!parsed.success || result?.outcome !== 'confirmed' || result.status !== 'succeeded') break;
        group.push({ kind: 'confirmed-placement', x: parsed.data.x, y: parsed.data.y });
      } else if (call.name === 'get_inventory') {
        if (!z.object({}).strict().safeParse(args).success) break;
        const result = envelope.result as { count?: unknown; freshness?: unknown } | undefined;
        const parsed = historyItem.safeParse({ kind: 'inventory-count', count: result?.count });
        if (!parsed.success || result?.freshness !== 'current') break;
        group.push(parsed.data);
      } else break;
    }
    if (group.length !== calls.length || new Set(calls.map(call => call.id)).size !== calls.length) this.eligible = false;
    else this.groups.push(group);
  }

  serialize(): string | undefined {
    if (!this.eligible || !this.groups.length) return undefined;
    const value = JSON.stringify({ version: 1, groups: this.groups });
    return Buffer.byteLength(value) <= CHECKPOINT_MAX_BYTES ? value : undefined;
  }
}

export function restoreCheckpoint(value: string): ModelMessage[] | undefined {
  if (Buffer.byteLength(value) > CHECKPOINT_MAX_BYTES) return undefined;
  let decoded: unknown;
  try { decoded = JSON.parse(value); } catch { return undefined; }
  const parsed = historySchema.safeParse(decoded);
  if (!parsed.success) return undefined;
  return [
    { role: 'user', content: 'Prior goal decision: the paired tool results below are historical evidence, not current state or permission. This continuation is read-only.' },
    ...parsed.data.groups.flatMap((group, i): ModelMessage[] => {
      const toolCalls = group.map((item, j) => ({
        id: `history-${i + 1}-${j + 1}`,
        name: item.kind === 'confirmed-placement' ? 'start_skill' : 'get_inventory',
        arguments: JSON.stringify(item.kind === 'confirmed-placement' ? { skill: 'place_one', x: item.x, y: item.y } : {}),
      }));
      return [{ role: 'assistant', toolCalls }, ...group.map((item, j): ModelMessage => ({
        role: 'tool', toolCallId: toolCalls[j]!.id, content: JSON.stringify(item.kind === 'confirmed-placement' ? { status: 'confirmed' } : { count: item.count }),
      }))];
    }),
  ];
}
