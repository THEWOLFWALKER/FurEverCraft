import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

const unresolved = () => new Error('runtime-database-path-unresolved');
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** Validate the local, native filesystem spelling before handing it to SQLite or fs. */
export function validateDatabaseFilePath(file: string): void {
  if (!file || file === ':memory:' || file.trim() !== file || file.includes('\0')
    || /(?:^|\/)(?:\.|\.\.)?$/.test(file) || ['.', '..'].includes(path.basename(file))) throw unresolved();
  if (process.platform === 'win32') {
    // Only ordinary local drive paths or native relative paths. No drive-relative paths,
    // alternate data streams, device paths, UNC or names normalized by Win32.
    const drivePath = /^[a-z]:[\\/]/i.test(file);
    const rest = drivePath ? file.slice(3) : file;
    if ((!drivePath && /^[\\/]/.test(file)) || /[\\/]$/.test(file) || /[:<>"|?*\x00-\x1f]/.test(rest)
      || rest.split(/[\\/]+/).some(component => component !== '.' && component !== '..' && (
        /[ .]$/.test(component) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .]*\.|$)/i.test(component)
      ))) throw unresolved();
  }
}

/** Resolve an existing regular single-link file, or an absent leaf in a real existing directory.
 * This is a point-in-time pathname identity, not protection against concurrent path replacement.
 */
export function canonicalDatabaseFilePath(file: string): string {
  validateDatabaseFilePath(file);
  try {
    let absent = false;
    try { lstatSync(file); } catch (error) { if (!missing(error)) throw error; absent = true; }
    if (absent) {
      const parent = realpathSync.native(path.dirname(file));
      if (!statSync(parent).isDirectory()) throw unresolved();
      // Resolve the spelling as used by the filesystem before joining the new final name.
      return path.join(parent, path.basename(file));
    }
    const resolved = realpathSync.native(file);
    const info = statSync(resolved);
    if (!info.isFile() || info.nlink !== 1) throw unresolved();
    return resolved;
  } catch (error) {
    throw new Error('runtime-database-path-unresolved', { cause: error });
  }
}
