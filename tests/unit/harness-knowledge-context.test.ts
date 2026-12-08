import { describe, expect, it } from 'vitest';
import {
  KNOWLEDGE_CONTEXT_HEADER,
  assembleKnowledgeContext,
} from '../../src/harness/core/knowledge-context.js';
import type { KnowledgeSearchHit } from '../../src/harness/core/knowledge-source.js';

const hit = (id: string, title: string, snippet: string, score: number, citationId = `k1_${id}`): KnowledgeSearchHit => ({
  citationId, id, title, snippet, score, version: '2026.12', namespace: 'notes', source: `fixture://${id}`,
});
const bytes = (value: string) => Buffer.byteLength(value, 'utf8');

describe('knowledge context assembly R2', () => {
  it('packs ranked items into byte and token budgets with citations', () => {
    const items = [
      hit('note-a', 'Quota policy', 'Requests are capped per window.', 9),
      hit('note-b', 'Billing quota', 'Billing stays local and reviewed.', 5),
    ];
    const context = assembleKnowledgeContext({ items, maxBytes: 2048, maxTokens: 512, minScore: 1 });
    expect(context.text.startsWith(KNOWLEDGE_CONTEXT_HEADER)).toBe(true);
    expect(context.citations).toEqual([
      { citationId: 'k1_note-a', id: 'note-a', version: '2026.12', source: 'fixture://note-a' },
      { citationId: 'k1_note-b', id: 'note-b', version: '2026.12', source: 'fixture://note-b' },
    ]);
    for (const citation of context.citations) expect(context.text).toContain(`[${citation.citationId}]`);
    expect(bytes(context.text)).toBeLessThanOrEqual(2048);
    expect(context.usedTokens).toBeLessThanOrEqual(512);
    expect(context.dropped).toBe(0);
    expect(context.reason).toBeUndefined();
  });

  it('injects nothing for low-relevance items and reports the reason', () => {
    const context = assembleKnowledgeContext({
      items: [hit('note-a', 'Quota', 'unrelated mention', 1)], maxBytes: 2048, maxTokens: 512, minScore: 2,
    });
    expect(context).toMatchObject({ text: '', citations: [], reason: 'low-relevance' });
    expect(context.dropped).toBe(1);
  });

  it('deduplicates identical citation/content and reports drops', () => {
    const items = [
      hit('note-a', 'Quota policy', 'Same content.', 9, 'k1_deadbeefdeadbeef'),
      hit('note-a-dup', 'Quota policy', 'Same content.', 9, 'k1_deadbeefdeadbeef'),
    ];
    const context = assembleKnowledgeContext({ items, maxBytes: 2048, maxTokens: 512, minScore: 1 });
    expect(context.citations).toHaveLength(1);
    expect(context.dropped).toBe(1);
    expect(context.reason).toBe('budget');
  });

  it('honours a tight byte budget and never overflows it', () => {
    const long = '本地知识内容与表情 😀，用于预算测试。'.repeat(20);
    const items = [hit('note-a', 'Quota', long, 9), hit('note-b', 'Quota two', long, 8)];
    const tight = assembleKnowledgeContext({ items, maxBytes: 60, maxTokens: 512, minScore: 1 });
    expect(tight.text).toBe('');
    expect(tight.reason).toBe('budget');
    const medium = assembleKnowledgeContext({ items, maxBytes: 400, maxTokens: 512, minScore: 1 });
    expect(bytes(medium.text)).toBeLessThanOrEqual(400);
    expect(medium.citations.length).toBeLessThanOrEqual(2);
  });

  it('honours a tight token budget independently of bytes', () => {
    const context = assembleKnowledgeContext({
      items: [hit('note-a', 'Quota policy', 'Requests are capped per window.', 9)],
      maxBytes: 8192, maxTokens: 8, minScore: 1,
    });
    expect(context.text).toBe('');
    expect(context.reason).toBe('budget');
  });

  it('is deterministic for the same ranked input', () => {
    const items = [hit('note-b', 'B', 'second body', 5), hit('note-a', 'A', 'first body', 9)];
    const first = assembleKnowledgeContext({ items, maxBytes: 2048, maxTokens: 512 });
    const second = assembleKnowledgeContext({ items, maxBytes: 2048, maxTokens: 512 });
    expect(second).toEqual(first);
    expect(first.text).toContain('first body');
  });
});

describe('knowledge context labels', () => {
  it('keeps candidate/class evidence labels in text and citations within budget', () => {
    const context = assembleKnowledgeContext({
      items: [{ ...hit('note-candidate', 'Recipe plank', '{"n":2}', 9, 'k1_aaaaaaaaaaaaaaaa'), evidence: 'candidate-inherited-unverified', knowledgeClass: 'rule' }],
      maxBytes: 2048, maxTokens: 512, minScore: 1,
    });
    expect(context.text).toContain('class=rule');
    expect(context.text).toContain('evidence=candidate-inherited-unverified');
    expect(context.citations[0]).toMatchObject({ evidence: 'candidate-inherited-unverified', knowledgeClass: 'rule' });
    expect(Buffer.byteLength(context.text, 'utf8')).toBeLessThanOrEqual(2048);
  });
});
