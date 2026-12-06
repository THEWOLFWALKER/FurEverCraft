import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceToolRegistry } from '../../src/agent/workspace-tools.js';
import { ToolRouter } from '../../src/agent/router.js';
import { FakeClientBridge } from '../../src/bridge/fake/index.js';

describe('WorkspaceToolRegistry offline read-only tools', () => {
  function fixture() { const root = mkdtempSync(join(tmpdir(), 'workspace-tools-')); writeFileSync(join(root, 'note.txt'), 'stone pickaxe\n'); writeFileSync(join(root, 'other.md'), 'stone'); return { root, tools: new WorkspaceToolRegistry({ root }) }; }
  it('reads only relative paths inside the configured root', async () => { const { tools } = fixture(); await expect(tools.read({ path: 'note.txt' })).resolves.toMatchObject({ ok: true, content: 'stone pickaxe\n' }); await expect(tools.read({ path: '../note.txt' })).resolves.toMatchObject({ ok: false, error: 'path-outside-root' }); });
  it('searches bounded text and records an audit event', async () => { const { tools } = fixture(); await expect(tools.search({ query: 'stone' })).resolves.toMatchObject({ ok: true, matches: [{ path: 'note.txt' }, { path: 'other.md' }] }); expect(tools.audit()).toEqual(expect.arrayContaining([expect.objectContaining({ tool: 'workspace.search' })])); });
  it('defaults network and shell off and rejects writes', async () => { const { tools } = fixture(); expect(tools.capabilities()).toMatchObject({ network: false, shell: false }); await expect(tools.write({ path: 'x', content: 'x' })).resolves.toMatchObject({ ok: false, error: 'workspace-write-not-implemented' }); });
  it('rejects symlink escapes for read and search', async () => { const { root, tools } = fixture(); const outside = join(root, '..', 'outside-secret.txt'); writeFileSync(outside, 'secret'); symlinkSync(outside, join(root, 'escape.txt')); await expect(tools.read({ path: 'escape.txt' })).resolves.toMatchObject({ ok: false, error: 'path-outside-root' }); await expect(tools.search({ query: 'secret' })).resolves.toMatchObject({ ok: true, matches: [] }); });
  it('keeps valid siblings when a directory entry cannot be resolved', async () => { const { root, tools } = fixture(); const outside = join(root, '..', 'workspace-outside-dir'); writeFileSync(join(outside), 'not-a-directory'); symlinkSync(join(root, 'missing-dir'), join(root, 'broken-dir')); const result = await tools.search({ query: 'stone' }); expect(result.ok).toBe(true); if ('matches' in result) expect(result.matches.map((match: { path: string }) => match.path)).toEqual(expect.arrayContaining(['note.txt', 'other.md'])); expect(tools.audit()).toEqual(expect.arrayContaining([expect.objectContaining({ tool: 'workspace.search', path: expect.stringContaining('broken-dir'), ok: false })])); });
  it('enforces total scan files bytes and depth budgets with reasoned audit', async () => { const { root } = fixture(); writeFileSync(join(root, 'deep.txt'), 'x'); const tools = new WorkspaceToolRegistry({ root, maxScanFiles: 1, maxScanBytes: 1, maxDepth: 0 }); const result = await tools.search({ query: 'stone' }); expect(result).toMatchObject({ ok: false, error: 'scan-budget-exceeded' }); expect(tools.audit()).toEqual(expect.arrayContaining([expect.objectContaining({ tool: 'workspace.search', ok: false, reason: 'scan-budget-exceeded' })])); });
  it('isolates broken entries and audits read failures while counting oversized files', async () => { const { root } = fixture(); const tools = new WorkspaceToolRegistry({ root, maxScanBytes: 3 }); writeFileSync(join(root, 'big.txt'), '123456'); symlinkSync(join(root, 'missing.txt'), join(root, 'broken.txt')); await expect(tools.search({ query: 'stone' })).resolves.toMatchObject({ ok: false, error: 'scan-budget-exceeded' }); expect(tools.audit()).toEqual(expect.arrayContaining([expect.objectContaining({ reason: expect.any(String) })])); await expect(tools.read({ path: 'broken.txt' })).resolves.toMatchObject({ ok: false }); expect(tools.audit()).toEqual(expect.arrayContaining([expect.objectContaining({ tool: 'workspace.read', ok: false })])); });
  it('is not exposed as a production ToolRouter tool without an explicit contract', async () => {
    const root = mkdtempSync(join(tmpdir(), 'workspace-router-')); writeFileSync(join(root, 'note.txt'), 'safe');
    const tools = new WorkspaceToolRegistry({ root });
    const router = new ToolRouter(new FakeClientBridge(4, { context: { accountId: 'workspace-router' } }));
    const result = await router.invoke({ id: 'workspace-1', name: 'workspace.read', arguments: JSON.stringify({ path: 'note.txt' }) });
    expect(result).toMatchObject({ ok: false, error: 'unknown-tool' });
    expect(tools.audit()).toEqual([]);
  });

  it('enforces quota and cancellation', async () => { const { root } = fixture(); writeFileSync(join(root, 'large.txt'), 'abcdef'); const tools = new WorkspaceToolRegistry({ root, maxBytes: 3 }); await expect(tools.read({ path: 'large.txt' })).resolves.toMatchObject({ ok: false, error: 'quota-exceeded' }); const controller = new AbortController(); controller.abort(); await expect(tools.search({ query: 'a', signal: controller.signal })).resolves.toMatchObject({ ok: false, error: 'canceled' }); });
});
