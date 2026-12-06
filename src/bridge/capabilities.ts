import { sameStableScope } from '../contracts/context.js';
import { FakeClientBridge } from './fake/index.js';
import type { BodyContext, WorldSnapshot } from '../contracts/index.js';

export type PlaceReceipt = { accepted: boolean; ambiguous?: boolean; commandId: string; seq: number };
export type ChatDeliveryEvidence = {
  source: 'passive-observer' | 'simulated-chat-sink';
  commandId: string;
  observationSequence: string;
};
/** Acceptance is dispatch-only. A body supplies delivery evidence only after observing this command's matching echo (or synthetic sink entry). */
export type ChatReceipt = PlaceReceipt & { deliveryEvidence?: ChatDeliveryEvidence; text?: string };

export function chatDeliveryEvidence(receipt: ChatReceipt | undefined): ChatDeliveryEvidence | undefined {
  const evidence = receipt?.deliveryEvidence;
  if (!evidence || receipt?.accepted !== true || receipt.ambiguous === true || typeof receipt.commandId !== 'string' || !receipt.commandId
    || evidence.commandId !== receipt.commandId || !['passive-observer', 'simulated-chat-sink'].includes(evidence.source)
    || typeof evidence.observationSequence !== 'string' || !/^[1-9]\d*$/.test(evidence.observationSequence)) return undefined;
  return { source: evidence.source, commandId: evidence.commandId, observationSequence: evidence.observationSequence };
}

/** Small body capability surface shared by simulated and client bridges. */
export interface ClientBridgeCapabilities {
  readonly context: BodyContext;
  readonly size: number;
  position: { x: number; y: number };
  inventory: number;
  snapshot(gap?: boolean): WorldSnapshot;
  cell(x: number, y: number): 'free' | 'blocked' | 'unknown';
  walk(x: number, y: number): void;
  place(x: number, y: number): PlaceReceipt;
  setUi(ui: 'gameplay' | 'chat' | 'inventory'): void;
  dispatchChat?(text: string): ChatReceipt;
  /** The receipt can confirm delivery only after matching backend evidence. */
  dispatchChatAsync?(text: string, signal?: AbortSignal): Promise<ChatReceipt>;
  /** Optional oriented look. Absent means the body cannot orient; skills must fail closed. */
  lookAt?(x: number, y: number): { accepted: boolean; yawDegrees: number };
  /** Optional dig. Absent means mining is unavailable in this profile. */
  dig?(x: number, y: number): { accepted: boolean; ambiguous?: boolean; commandId: string };
  /** Optional typed mining and adjacent-block discovery for gather_blocks. */
  digBlock?(x: number, y: number, block: string): { accepted: boolean; commandId: string; block: string };
  adjacentBlock?(block: string): { x: number; y: number } | undefined;
  /** Optional entity/drop collection for collect_nearby. */
  collectNearby?(): { accepted: boolean; commandId: string; collected: number; items: string[] };
  /** Optional remembered-place lookup for return_to_place. */
  findPlace?(placeId: string): { x: number; y: number } | undefined;
}

/** The in-process fixture has an explicit local account when older fixture rows omit it. */
export function matchesBridgeScope(context: unknown, bridge: ClientBridgeCapabilities): boolean {
  if (!context || typeof context !== 'object' || Array.isArray(context)) return false;
  const scoped = context as Record<string, unknown>;
  if (typeof scoped.serverProfileId !== 'string' || typeof scoped.worldGenerationId !== 'string'
    || (typeof scoped.dimension !== 'string' && typeof scoped.dimensionId !== 'string')
    || (scoped.accountId !== undefined && typeof scoped.accountId !== 'string')) return false;
  const identity = scoped as Partial<BodyContext>;
  if (!(bridge instanceof FakeClientBridge)) return sameStableScope(identity, bridge.context);
  return sameStableScope(
    { ...identity, accountId: identity.accountId ?? 'local' },
    { ...bridge.context, accountId: bridge.context.accountId ?? 'local' },
  );
}
