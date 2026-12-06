import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRuntime } from '../../src/execution/factory.js';
import { FakeClientBridge } from '../../src/bridge/fake/index.js';
import { chatDeliveryEvidence, type ChatReceipt } from '../../src/bridge/capabilities.js';

const text = 'ordinary chat without an echo';
const chatRequest = { requestId: 'chat-no-echo', command: 'chat', payload: { text } };
const messageRequest = { requestId: 'message-no-echo', command: 'message', payload: { text: 'Send one message' } };
const dispatchReceipt = { accepted: true, commandId: 'accepted-only', seq: 7 };

function open(db: string, writes: string[], route: 'async' | 'sync' = 'async', accepted = true) {
  const bridge = new FakeClientBridge(12, { context: { accountId: 'accepted-only-fixture' } });
  const dispatch = (value: string) => { writes.push(value); return { ...dispatchReceipt, accepted, text: value }; };
  if (route === 'sync') bridge.dispatchChat = dispatch;
  const body = route === 'async' ? Object.assign(bridge, { dispatchChatAsync: async (value: string) => dispatch(value) }) : bridge;
  return createRuntime({ db, bridge: body, provider: {
    async complete(messages) {
      if (messages.at(-1)?.role === 'tool') return { stopReason: 'end_turn' };
      return { stopReason: 'tool_calls', toolCalls: [{ id: 'send-one', name: 'send_chat', arguments: JSON.stringify({ text }) }] };
    },
    cancel() {},
  } });
}

const ambiguousEffect = { status: 'ambiguous', evidence: { barrier: 'pre-dispatch', commandId: 'accepted-only', reason: 'chat-delivery-unconfirmed' } };
const recoveredEffect = { status: 'ambiguous', evidence: { source: 'recovery-observation', dispatched: 'ambiguous' } };

describe('trusted chat adapter receipt validation', () => {
  const valid: ChatReceipt = { ...dispatchReceipt, deliveryEvidence: {
    source: 'passive-observer', commandId: dispatchReceipt.commandId, observationSequence: '42',
  } };
  it('returns matched explicit evidence', () => expect(chatDeliveryEvidence(valid)).toEqual(valid.deliveryEvidence));
  it.each([
    ['different command ID', { ...valid, deliveryEvidence: { ...valid.deliveryEvidence, commandId: 'previous' } }],
    ['zero sequence', { ...valid, deliveryEvidence: { ...valid.deliveryEvidence, observationSequence: '0' } }],
    ['non-decimal sequence', { ...valid, deliveryEvidence: { ...valid.deliveryEvidence, observationSequence: '1e2' } }],
    ['numeric sequence', { ...valid, deliveryEvidence: { ...valid.deliveryEvidence, observationSequence: 42 } }],
    ['unrecognized source', { ...valid, deliveryEvidence: { ...valid.deliveryEvidence, source: 'transport-ack' } }],
    ['rejected receipt', { ...valid, accepted: false }],
    ['ambiguous receipt', { ...valid, ambiguous: true }],
  ])('refuses %s', (_label, invalid) => expect(chatDeliveryEvidence(invalid as ChatReceipt)).toBeUndefined());
});

describe('chat delivery needs evidence beyond transport acceptance', () => {
  it.each(['async', 'sync'] as const)('durably records accepted but unobserved %s chat and never re-dispatches the request across reopen', async route => {
    const db = join(mkdtempSync(join(tmpdir(), 'fec-chat-delivery-')), 'chat.sqlite');
    const writes: string[] = [];
    const first = open(db, writes, route);
    let receipt;
    try {
      await first.start();
      receipt = await first.control.command(chatRequest);
      expect(writes).toEqual([text]);
      expect(receipt).toMatchObject({ state: 'unknown', result: { ok: false, error: 'chat-delivery-unconfirmed' } });
      expect(first.control.effects()).toMatchObject([ambiguousEffect]);
    } finally { await first.close(); }
    const reopened = open(db, writes, route);
    try {
      await reopened.start();
      expect(await reopened.control.command(chatRequest)).toEqual(receipt);
      expect(reopened.control.effects()).toMatchObject([recoveredEffect]);
      expect(writes).toEqual([text]);
    } finally { await reopened.close(); }
  });

  it('keeps the chat effect ambiguous within a completed message turn, including after replay', async () => {
    const db = join(mkdtempSync(join(tmpdir(), 'fec-message-delivery-')), 'chat.sqlite');
    const writes: string[] = [];
    const first = open(db, writes);
    let receipt;
    try {
      await first.start();
      receipt = await first.control.command(messageRequest);
      expect(receipt.state).toBe('terminal'); // Model turn completed; this is not a delivery receipt.
      expect(writes).toEqual([text]);
      expect(first.control.effects()).toMatchObject([ambiguousEffect]);
      expect(first.control.executions()).toMatchObject([{ skillId: 'send_chat', outcome: 'ambiguous' }]);
    } finally { await first.close(); }
    const reopened = open(db, writes);
    try {
      await reopened.start();
      expect(await reopened.control.command(messageRequest)).toEqual(receipt);
      expect(reopened.control.effects()).toMatchObject([recoveredEffect]);
      expect(writes).toEqual([text]);
    } finally { await reopened.close(); }
  });

  it('does not confirm explicit rejection or dispatch slash commands', async () => {
    const writes: string[] = [];
    const runtime = open(':memory:', writes, 'async', false);
    try {
      await runtime.start();
      expect(await runtime.control.command({ ...chatRequest, requestId: 'slash', payload: { text: '/not-an-ordinary-chat' } })).toMatchObject({ state: 'unknown' });
      expect(writes).toEqual([]);
      expect(await runtime.control.command(chatRequest)).toMatchObject({ state: 'unknown' });
      expect(runtime.control.effects()).toMatchObject([ambiguousEffect]);
      expect(writes).toEqual([text]);
    } finally { await runtime.close(); }
  });
});
