import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceToolRegistry } from '../../src/agent/workspace-tools.js';

describe('WorkspaceToolRegistry offline read-only tools', () => {
  function fixture() { const root = mkdtempSync(join(tmpdir(), 'workspace-tools-')); writeFileSync(join(root, 'note.txt'), 'stone pickaxe\n'); writeFileSync(join(root, 'other.md'), 'stone'); return { root, tools: new WorkspaceToolRegistry({ root }) }; }
  it('reads only relative paths inside the configured root', async () => { const { tools } = fixture(); await expect(tools.read({ path: 'note.txt' })).resolves.toMatchObject({ ok: true, content: 'stone pickaxe\n' }); await expect(tools.read({ path: '../note.txt' })).resolves.toMatchObject({ ok: false, error: 'path-outside-root' }); });
  it('searches bounded text and records an audit event', async () => { const { tools } = fixture(); await expect(tools.search({ query: 'stone' })).resolves.toMatchObject({ ok: true, matches: [{ path: 'note.txt' }, { path: 'other.md' }] }); expect(tools.audit()).toEqual(expect.arrayContaining([expect.objectContaining({ tool: 'workspace.search' })])); });
  it('defaults network and shell off and rejects writes', async () => { const { tools } = fixture(); expect(tools.capabilities()).toMatchObject({ network: false, shell: false }); await expect(tools.write({ path: 'x', content: 'x' })).resolves.toMatchObject({ ok: false, error: 'workspace-write-not-implemented' }); });
  it('rejects symlink escapes for read and search', async () => { const { root, tools } = fixture(); const outside = join(root, '..', 'outside-secret.txt'); writeFileSync(outside, 'secret'); symlinkSync(outside, join(root, 'escape.txt')); await expect(tools.read({ path: 'escape.txt' })).resolves.toMatchObject({ ok: false, error: 'path-outside-root' }); await expect(tools.search({ query: 'secret' })).resolves.toMatchObject({ ok: true, matches: [] }); });
  it('enforces quota and cancellation', async () => { const { root } = fixture(); writeFileSync(join(root, 'large.txt'), 'abcdef'); const tools = new WorkspaceToolRegistry({ root, maxBytes: 3 }); await expect(tools.read({ path: 'large.txt' })).resolves.toMatchObject({ ok: false, error: 'quota-exceeded' }); const controller = new AbortController(); controller.abort(); await expect(tools.search({ query: 'a', signal: controller.signal })).resolves.toMatchObject({ ok: false, error: 'canceled' }); });
});
