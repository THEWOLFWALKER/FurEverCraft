import { readdirSync, statSync, realpathSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

export type WorkspaceToolOptions = { root: string; maxBytes?: number; maxMatches?: number; maxScanFiles?: number; maxScanBytes?: number; maxDepth?: number };
export class WorkspaceToolRegistry {
  private readonly root: string;
  private readonly maxBytes: number;
  private readonly maxMatches: number;
  private readonly maxScanFiles: number;
  private readonly maxScanBytes: number;
  private readonly maxDepth: number;
  private readonly events: Array<Record<string, unknown>> = [];
  constructor(options: WorkspaceToolOptions) {
    this.root = realpathSync(options.root);
    this.maxBytes = options.maxBytes ?? 1_000_000;
    this.maxMatches = options.maxMatches ?? 100;
    this.maxScanFiles = options.maxScanFiles ?? 10_000;
    this.maxScanBytes = options.maxScanBytes ?? 10_000_000;
    this.maxDepth = options.maxDepth ?? 16;
  }
  capabilities() { return { network: false, shell: false, workspaceWrite: false }; }
  audit() { return [...this.events]; }
  private safe(path: string) {
    const target = resolve(this.root, path);
    if (!(target === this.root || target.startsWith(`${this.root}/`))) return undefined;
    try {
      const actual = realpathSync(target);
      return actual === this.root || actual.startsWith(`${this.root}/`) ? actual : undefined;
    } catch { return target; }
  }
  async read(input: { path: string; signal?: AbortSignal }) {
    const fail = (error: string) => { this.events.push({ tool: 'workspace.read', path: input.path, ok: false, reason: error }); return { ok: false, error }; };
    if (input.signal?.aborted) return fail('canceled');
    const target = this.safe(input.path);
    if (!target) return fail('path-outside-root');
    let stat; try { stat = statSync(target); } catch { return fail('file-not-found'); }
    if (!stat.isFile()) return fail('not-a-file');
    if (stat.size > this.maxBytes) return fail('quota-exceeded');
    let content: string; try { content = readFileSync(target, 'utf8'); } catch { return fail('read-failed'); }
    this.events.push({ tool: 'workspace.read', path: relative(this.root, target), ok: true });
    return { ok: true, content };
  }
  async search(input: { query: string; signal?: AbortSignal }) {
    const fail = (reason: string) => { this.events.push({ tool: 'workspace.search', ok: false, reason }); return { ok: false, error: reason }; };
    if (input.signal?.aborted) return fail('canceled');
    const matches: Array<{ path: string; line: number; text: string }> = [];
    let files = 0; let bytes = 0;
    const entryFailure = (target: string, reason: string) => this.events.push({ tool: 'workspace.search', path: relative(this.root, target), ok: false, reason });
    const walk = (dir: string, depth = 0) => {
      if (depth > this.maxDepth) throw new Error('scan-budget-exceeded');
      let entries: import('node:fs').Dirent[];
      try { entries = readdirSync(dir, { withFileTypes: true }); }
      catch { entryFailure(dir, 'readdir-failed'); return; }
      for (const entry of entries) {
        if (input.signal?.aborted) return;
        const target = join(dir, entry.name);
        const safeTarget = this.safe(relative(this.root, target));
        if (!safeTarget) { entryFailure(target, 'path-outside-root'); continue; }
        if (entry.isDirectory()) { walk(safeTarget, depth + 1); continue; }
        let size: number;
        try { size = statSync(safeTarget).size; }
        catch { entryFailure(target, 'stat-failed'); continue; }
        files++; bytes += size;
        if (files > this.maxScanFiles || bytes > this.maxScanBytes) throw new Error('scan-budget-exceeded');
        if (size > this.maxBytes) continue;
        let lines: string[];
        try { lines = readFileSync(safeTarget, 'utf8').split(/\r?\n/); }
        catch { entryFailure(target, 'read-failed'); continue; }
        lines.forEach((text, index) => { if (text.includes(input.query) && matches.length < this.maxMatches) matches.push({ path: relative(this.root, safeTarget), line: index + 1, text }); });
      }
    };
    try { walk(this.root); } catch (error) { return fail(error instanceof Error ? error.message : 'scan-failed'); }
    if (input.signal?.aborted) return fail('canceled');
    this.events.push({ tool: 'workspace.search', query: input.query, count: matches.length });
    return { ok: true, matches };
  }
  async write(_input: { path: string; content: string }) { return { ok: false, error: 'workspace-write-not-implemented' }; }
}
