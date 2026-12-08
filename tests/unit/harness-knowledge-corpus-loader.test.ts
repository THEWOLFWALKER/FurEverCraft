import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LOCAL_KNOWLEDGE_MAX_BYTES,
  loadLocalKnowledgeIndex,
} from '../../src/harness/knowledge/local-corpus.js';

const WORKSPACE = 'ws_0123456789abcdef01234567';
const cleanup: string[] = [];

function trustedDir(): string {
  const dir = mkdtempSync(join(process.cwd(), '.knowledge-loader-'));
  cleanup.push(dir);
  chmodSync(dir, 0o700);
  return dir;
}

function indexJson(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    indexVersion: 1,
    corpusId: 'loader-fixture',
    workspaceId: WORKSPACE,
    version: '2026.12',
    namespace: 'notes',
    permission: { basis: 'operator synthetic fixture', redistribution: 'local-only' },
    entries: [{ id: 'note-a', title: 'Quota', text: 'Requests are capped.', source: 'fixture://a' }],
    ...extra,
  });
}

function writeIndex(dir: string, body: string): string {
  const file = join(dir, 'index.json');
  writeFileSync(file, body);
  return file;
}

afterEach(() => {
  while (cleanup.length) {
    const dir = cleanup.pop()!;
    try { chmodSync(dir, 0o700); } catch { /* best effort */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('trusted local knowledge corpus loader', () => {
  it('loads a trusted ordinary file with a single bounded handle', () => {
    const dir = trustedDir();
    const file = writeIndex(dir, indexJson());
    const partition = loadLocalKnowledgeIndex({ file, workspaceId: WORKSPACE });
    expect(partition.binding()).toMatchObject({ corpusId: 'loader-fixture', workspaceId: WORKSPACE, version: '2026.12' });
    expect(partition.lookup('note-a')).toMatchObject({ id: 'note-a', text: 'Requests are capped.' });
  });

  it('accepts exactly the 4 MiB budget and rejects one byte over it', () => {
    const dir = trustedDir();
    const base = indexJson();
    const exact = `${base}${' '.repeat(LOCAL_KNOWLEDGE_MAX_BYTES - Buffer.byteLength(base, 'utf8'))}`;
    expect(Buffer.byteLength(exact, 'utf8')).toBe(LOCAL_KNOWLEDGE_MAX_BYTES);
    const exactFile = writeIndex(dir, exact);
    expect(() => loadLocalKnowledgeIndex({ file: exactFile, workspaceId: WORKSPACE })).not.toThrow();

    // Valid JSON with trailing whitespace one byte over the budget: only the byte bound rejects it.
    const overDir = trustedDir();
    const over = `${base}${' '.repeat(LOCAL_KNOWLEDGE_MAX_BYTES + 1 - Buffer.byteLength(base, 'utf8'))}`;
    const overFile = writeIndex(overDir, over);
    expect(Buffer.byteLength(over, 'utf8')).toBe(LOCAL_KNOWLEDGE_MAX_BYTES + 1);
    expect(() => loadLocalKnowledgeIndex({ file: overFile, workspaceId: WORKSPACE })).toThrow('knowledge/index-invalid');
  });

  it('rejects FIFO paths quickly instead of blocking on open/read', () => {
    const dir = trustedDir();
    const fifo = join(dir, 'index.fifo');
    const made = spawnSync('mkfifo', [fifo]);
    expect(made.status).toBe(0);
    const started = Date.now();
    expect(() => loadLocalKnowledgeIndex({ file: fifo, workspaceId: WORKSPACE })).toThrow('knowledge/index-invalid');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('rejects symlinked files and symlinked ancestors', () => {
    const dir = trustedDir();
    const realDir = join(dir, 'real');
    mkdirSync(realDir, { mode: 0o700 });
    const realFile = writeIndex(realDir, indexJson());
    const linkFile = join(dir, 'link.json');
    symlinkSync(realFile, linkFile);
    expect(() => loadLocalKnowledgeIndex({ file: linkFile, workspaceId: WORKSPACE })).toThrow('knowledge/index-invalid');

    const linkDir = join(dir, 'link-dir');
    symlinkSync(realDir, linkDir);
    expect(() => loadLocalKnowledgeIndex({ file: join(linkDir, 'index.json'), workspaceId: WORKSPACE })).toThrow('knowledge/index-invalid');
  });

  it('rejects group/other-writable ancestors and non-regular targets with one stable code', () => {
    const dir = trustedDir();
    const file = writeIndex(dir, indexJson());
    chmodSync(dir, 0o777);
    expect(() => loadLocalKnowledgeIndex({ file, workspaceId: WORKSPACE })).toThrow('knowledge/index-invalid');
    chmodSync(dir, 0o700);
    expect(() => loadLocalKnowledgeIndex({ file: dir, workspaceId: WORKSPACE })).toThrow('knowledge/index-invalid');

    // The public error never carries the path or the raw exception text.
    let message = '';
    try { loadLocalKnowledgeIndex({ file: join(dir, 'missing.json'), workspaceId: WORKSPACE }); }
    catch (error) { message = error instanceof Error ? error.message : String(error); }
    expect(message).toBe('knowledge/index-invalid');
    expect(message).not.toContain(dir);
  });

  it('fails closed on an index without permission basis and for another workspace', () => {
    const dir = trustedDir();
    const noPermission = writeIndex(dir, indexJson({ permission: { basis: '', redistribution: 'local-only' } }));
    expect(() => loadLocalKnowledgeIndex({ file: noPermission, workspaceId: WORKSPACE })).toThrow('knowledge/index-invalid');
    const clean = writeIndex(trustedDir(), indexJson());
    expect(() => loadLocalKnowledgeIndex({ file: clean, workspaceId: 'ws_fedcba9876543210fedcba98' })).toThrow('knowledge/index-invalid');
  });
});
