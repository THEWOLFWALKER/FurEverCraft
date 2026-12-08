import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { parse as parsePath } from 'node:path';

/**
 * Bounded read of a trusted local operator file with one non-blocking, no-follow handle.
 * Same ancestor/ownership/regular-file boundary as the B0 loader; shared by corpus and vector
 * index loaders. Returns raw bytes or throws the caller's fixed invalid error.
 */
export function readTrustedFile(file: string, maxBytes: number, invalid: () => never): Buffer {
  if (process.platform !== 'linux') invalid();
  const oNoFollow = constants.O_NOFOLLOW;
  const oNonBlock = constants.O_NONBLOCK;
  if (typeof oNoFollow !== 'number' || typeof oNonBlock !== 'number') invalid();
  if (!file || file.length > 4096) invalid();
  if (file.split('/').some(part => part === '..')) invalid();
  let fd: number | undefined;
  try {
    const parsed = parsePath(file);
    let current = parsed.root;
    const rootStat = lstatSync(current);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o022) !== 0 || !trustedOwner(rootStat.uid)) invalid();
    const parts = file.slice(parsed.root.length).split(parsed.root === '/' ? '/' : '\\').filter(Boolean);
    for (const part of parts.slice(0, -1)) {
      current = current.endsWith('/') ? `${current}${part}` : `${current}/${part}`;
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o022) !== 0 || !trustedOwner(stat.uid)) invalid();
    }
    fd = openSync(file, constants.O_RDONLY | oNoFollow | oNonBlock);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o022) !== 0 || !trustedOwner(stat.uid) || stat.size > maxBytes) invalid();
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (read === 0) break;
      total += read;
    }
    if (total > maxBytes) invalid();
    return buffer.subarray(0, total);
  } catch {
    invalid();
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* fixed invalid code already chosen */ }
    }
  }
  invalid();
}

function trustedOwner(owner: number): boolean {
  const getuid = process.getuid;
  return typeof getuid === 'function' && (owner === getuid() || owner === 0);
}
