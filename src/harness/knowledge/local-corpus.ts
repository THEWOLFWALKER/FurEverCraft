import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { parse as parsePath, resolve } from 'node:path';
import { z } from 'zod';
import { KnowledgeSourceError, type KnowledgeBinding, type KnowledgeEntry, type KnowledgePartitionPort } from '../core/knowledge-source.js';

/**
 * Trusted-host loader for a bounded, versioned local knowledge index (rev20 R1).
 *
 * The operator supplies one JSON file through the trusted local provider config. It must declare
 * an explicit permission basis and `local-only` redistribution; nothing is downloaded or fetched.
 * Rows outside the configured workspace/version/namespace are private to that scope and are
 * filtered before any query, so they cannot affect public results, cursors or reads.
 */

export const LOCAL_KNOWLEDGE_MAX_BYTES = 4 * 1024 * 1024;
export const LOCAL_KNOWLEDGE_MAX_ENTRIES = 5_000;
export const LOCAL_KNOWLEDGE_MAX_ENTRY_TEXT_BYTES = 64 * 1024;
export const LOCAL_KNOWLEDGE_MAX_TOTAL_TEXT_BYTES = 8 * 1024 * 1024;

const idPattern = /^[A-Za-z0-9._:-]{1,200}$/;
const namespacePattern = /^[A-Za-z0-9._:-]{1,64}$/;

const EntrySchema = z.object({
  id: z.string().regex(idPattern),
  title: z.string().min(1).max(200).optional(),
  text: z.string().min(1).max(LOCAL_KNOWLEDGE_MAX_ENTRY_TEXT_BYTES),
  source: z.string().min(1).max(200),
  version: z.string().min(1).max(64).optional(),
  namespace: z.string().regex(namespacePattern).optional(),
  workspaceId: z.string().min(1).max(128).optional(),
}).strict();

const IndexSchema = z.object({
  indexVersion: z.literal(1),
  corpusId: z.string().min(1).max(128),
  workspaceId: z.string().min(1).max(128),
  version: z.string().min(1).max(64),
  namespace: z.string().regex(namespacePattern),
  expiresAt: z.string().min(1).optional(),
  permission: z.object({
    basis: z.string().min(1).max(200),
    redistribution: z.literal('local-only'),
  }).strict(),
  entries: z.array(EntrySchema).max(LOCAL_KNOWLEDGE_MAX_ENTRIES),
}).strict();

export type LocalKnowledgeIndexOptions = {
  file: string;
  workspaceId: string;
  expectedVersion?: string;
  expectedNamespace?: string;
};

function invalid(): never { throw new KnowledgeSourceError('knowledge/index-invalid'); }

function trustedOwner(owner: number): boolean {
  const getuid = process.getuid;
  return typeof getuid === 'function' && (owner === getuid() || owner === 0);
}

/** Same boundary as the B0 trusted declaration loader, with the corpus's own 4 MiB budget. */
function trustedAncestors(file: string): boolean {
  const parsed = parsePath(file);
  let current = parsed.root;
  const rootStat = lstatSync(current);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o022) !== 0 || !trustedOwner(rootStat.uid)) return false;
  const parts = file.slice(parsed.root.length).split(parsed.root === '/' ? '/' : '\\').filter(Boolean);
  for (const part of parts.slice(0, -1)) {
    current = current.endsWith('/') ? `${current}${part}` : `${current}/${part}`;
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o022) !== 0 || !trustedOwner(stat.uid)) return false;
  }
  return true;
}

/**
 * Read a trusted local corpus with one non-blocking, no-follow handle.
 *
 * The same open FD is used for fstat and the bounded read (at most limit+1 bytes), so a path
 * replacement or post-check growth cannot bypass the byte limit. Only a regular, non-symlink,
 * group/other-non-writable file owned by the current UID or root is accepted, under ancestors with
 * the same properties. Every failure is the single public `knowledge/index-invalid`; no path,
 * content or raw exception is exposed.
 */
export function loadLocalKnowledgeIndex(options: LocalKnowledgeIndexOptions): KnowledgePartitionPort {
  if (typeof options?.workspaceId !== 'string' || !options.workspaceId) invalid();
  if (process.platform !== 'linux') invalid();
  const oNoFollow = constants.O_NOFOLLOW;
  const oNonBlock = constants.O_NONBLOCK;
  if (typeof oNoFollow !== 'number' || typeof oNonBlock !== 'number' || typeof options.file !== 'string') invalid();
  if (!options.file || options.file.length > 4096) invalid();
  // A lexical `link/../file` is not the same object as the normalized path on Linux.
  if (options.file.split('/').some(part => part === '..')) invalid();
  const file = resolve(options.file);
  let fd: number | undefined;
  let buffer: Buffer;
  try {
    if (!trustedAncestors(file)) invalid();
    fd = openSync(file, constants.O_RDONLY | oNoFollow | oNonBlock);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o022) !== 0 || !trustedOwner(stat.uid) || stat.size > LOCAL_KNOWLEDGE_MAX_BYTES) invalid();
    buffer = Buffer.allocUnsafe(LOCAL_KNOWLEDGE_MAX_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (read === 0) break;
      total += read;
    }
    if (total > LOCAL_KNOWLEDGE_MAX_BYTES) invalid();
    buffer = buffer.subarray(0, total);
  } catch (error) {
    if (error instanceof KnowledgeSourceError) throw error;
    invalid();
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* fixed invalid code already chosen */ }
    }
  }

  let parsed: unknown;
  try { parsed = JSON.parse(buffer.toString('utf8')); } catch { invalid(); }
  const result = IndexSchema.safeParse(parsed);
  if (!result.success) invalid();
  const index = result.data;
  if (index.workspaceId !== options.workspaceId) invalid();
  if (options.expectedVersion !== undefined && index.version !== options.expectedVersion) invalid();
  if (options.expectedNamespace !== undefined && index.namespace !== options.expectedNamespace) invalid();
  if (index.expiresAt !== undefined) {
    const expires = Date.parse(index.expiresAt);
    if (!Number.isFinite(expires)) invalid();
  }

  const entries: KnowledgeEntry[] = [];
  const ids = new Set<string>();
  let totalTextBytes = 0;
  for (const row of index.entries) {
    const workspaceId = row.workspaceId ?? index.workspaceId;
    const version = row.version ?? index.version;
    const namespace = row.namespace ?? index.namespace;
    // Rows outside this scope are private and never enter the partition.
    if (workspaceId !== index.workspaceId || version !== index.version || namespace !== index.namespace) continue;
    if (ids.has(row.id)) invalid();
    ids.add(row.id);
    const textBytes = Buffer.byteLength(row.text, 'utf8');
    if (textBytes > LOCAL_KNOWLEDGE_MAX_ENTRY_TEXT_BYTES) invalid();
    totalTextBytes += textBytes;
    if (totalTextBytes > LOCAL_KNOWLEDGE_MAX_TOTAL_TEXT_BYTES) invalid();
    entries.push(Object.freeze({
      id: row.id,
      ...(row.title !== undefined ? { title: row.title } : {}),
      text: row.text,
      source: row.source,
      version,
      namespace,
      workspaceId,
    }));
  }
  if (entries.length > LOCAL_KNOWLEDGE_MAX_ENTRIES) invalid();
  entries.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const binding: KnowledgeBinding = Object.freeze({
    corpusId: index.corpusId,
    workspaceId: index.workspaceId,
    version: index.version,
    namespace: index.namespace,
    ...(index.expiresAt !== undefined ? { expiresAt: index.expiresAt } : {}),
    maxEntries: LOCAL_KNOWLEDGE_MAX_ENTRIES,
  });
  return Object.freeze({
    binding: () => binding,
    entries: () => entries,
    lookup: (id: string) => byId.get(id),
  });
}
