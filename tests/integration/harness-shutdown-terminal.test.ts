import { spawn, type ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { client, createWorkspace, pair, serve, tempDir } from '../harness/helpers.js';
import { createAgentServer } from '../../src/server/agent.js';
import { HarnessStore } from '../../src/harness/storage/operations.js';
import { HarnessRuntime } from '../../src/harness/core/runtime.js';

async function waitFor<T>(fn: () => T | undefined, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('timeout');
}

describe('shutdown terminal result', () => {
  it('reports an unclean drain timeout to process exit and fixed diagnostics', async () => {
    const stateDir = tempDir('harness-shutdown-stuck-');
    const workspaceId = await createWorkspace(stateDir);
    const fixtureDir = tempDir('harness-shutdown-fixture-');
    writeFileSync(join(fixtureDir, 'key.txt'), 'sk-stuck-sentinel\n', { mode: 0o600 });
    const providerConfig = join(fixtureDir, 'provider.json');
    writeFileSync(providerConfig, JSON.stringify({
      baseURL: 'http://127.0.0.1:9/v1', model: 'stuck-model', keyRef: 'key.txt', allowModelNetwork: true,
      disclosureGrant: {
        grantId: 'grant_stuck_1', workspaceId, sessionId: 'sess_stuck', endpoint: 'http://127.0.0.1:9/v1',
        model: 'stuck-model', dataCategories: ['goal', 'message', 'history', 'status'], maxRequests: 5,
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
    }), { mode: 0o600 });
    const pairFile = join(fixtureDir, 'pair.txt');
    writeFileSync(pairFile, 'pair-code-stuck-1\n', { mode: 0o600 });

    // Test-only child wrapper: the provider transport ignores Abort so the HTTP shutdown
    // path must reach a bounded, observable unclean terminal rather than pretend to be clean.
    const wrapper = join(stateDir, 'stuck-serve.mjs');
    const cli = join(process.cwd(), 'dist', 'cli', 'agent.js');
    writeFileSync(wrapper, `globalThis.fetch = () => new Promise(() => {});\nawait import(${JSON.stringify(cli)});\n`, { mode: 0o600 });

    const child: ChildProcess = spawn(process.execPath, [wrapper, 'serve', '--profile', 'standalone', '--workspace', workspaceId,
      '--state-dir', stateDir, '--host', '127.0.0.1', '--port', '0', '--pair-code-file', pairFile,
      '--provider-config', providerConfig, '--drain-timeout-ms', '300'],
    { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', chunk => { stdout += String(chunk); });
    child.stderr!.on('data', chunk => { stderr += String(chunk); });
    const exited = new Promise<number | null>(resolve => child.on('exit', code => resolve(code)));
    let killed = false;
    try {
      const url = await waitFor(() => {
        const line = stdout.split('\n').find(entry => entry.includes('"listening"'));
        return line ? (JSON.parse(line) as { url: string }).url : undefined;
      }, 10_000);
      const token = await pair(url, 'pair-code-stuck-1');
      const api = client(url, token);
      await api.command({ requestId: 's0', command: 'session.open', payload: { sessionId: 'sess_stuck' } });
      await api.command({ requestId: 's1', command: 'goal.set', payload: { sessionId: 'sess_stuck', goalId: 'goal_stuck', text: 'stuck' } });
      void api.command({ requestId: 's2', command: 'message', payload: { sessionId: 'sess_stuck', goalId: 'goal_stuck', text: 'blocked' } }).catch(() => undefined);
      const dbPath = join(stateDir, 'harness.sqlite');
      await waitFor(() => {
        const db = new Database(dbPath, { readonly: true });
        try {
          const row = db.prepare('SELECT used FROM harness_grants WHERE grant_id=?').get('grant_stuck_1') as { used: number } | undefined;
          return row && row.used >= 1 ? true : undefined;
        } finally { db.close(); }
      }, 10_000);

      const shutdown = await api.command({ requestId: 's3', command: 'shutdown', payload: {} });
      expect(shutdown.body.receipt).toMatchObject({ status: 'completed', replayed: false });
      // The accepted command is not itself a clean result; HTTP admission closes promptly.
      let after = 200;
      const admissionDeadline = Date.now() + 3_000;
      while (Date.now() < admissionDeadline && after === 200) {
        await new Promise(resolve => setTimeout(resolve, 25));
        after = await fetch(`${url}/api/agent/v1/capabilities`, { headers: { authorization: `Bearer ${token}` } })
          .then(r => r.status).catch(() => 0);
      }
      expect(after).not.toBe(200);

      const code = await Promise.race([exited, new Promise<number>((_, reject) => setTimeout(() => reject(new Error('child-timeout')), 15_000))]);
      expect(code).toBe(1);
      const terminal = stdout.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>).find(line => line.event === 'shutdown');
      expect(terminal).toEqual({ event: 'shutdown', clean: false, code: 'shutdown-drain-timeout' });
      expect(stderr).not.toContain('sk-stuck-sentinel');
      expect(stderr).not.toContain('Error');
    } finally {
      if (child.exitCode === null) { killed = true; child.kill('SIGKILL'); }
      await exited.catch(() => undefined);
      void killed;
    }
  }, 60_000);
});

describe('release failures', () => {
  it('surfaces a real database release failure while still closing the local DB', async () => {
    const stateDir = tempDir('harness-release-failure-');
    const workspaceId = await createWorkspace(stateDir);
    const dbPath = join(stateDir, 'harness.sqlite');
    const trigger = new Database(dbPath);
    trigger.exec(`CREATE TRIGGER release_failure BEFORE UPDATE ON harness_workspaces
      WHEN OLD.owner_status='active' AND NEW.owner_status='idle'
      BEGIN SELECT RAISE(ABORT,'RELEASE_TRIGGER_SENTINEL'); END;`);
    trigger.close();

    const server = await serve(stateDir, workspaceId, 'pair-code-release-1');
    try {
      const api = client(server.url, await pair(server.url, 'pair-code-release-1'));
      const receipt = await api.command({ requestId: 'release-1', command: 'shutdown', payload: {} });
      expect(receipt.body.receipt).toMatchObject({ status: 'completed', result: { shuttingDown: true }, replayed: false });
      await expect(server.exited).resolves.toBe(1);
      const terminal = server.stdout().trim().split('\n').filter(line => line.trim().startsWith('{')).map(line => JSON.parse(line) as Record<string, unknown>).find(line => line.event === 'shutdown');
      expect(terminal).toEqual({ event: 'shutdown', clean: false, code: 'shutdown-settle-failed' });
      expect(server.stdout()).not.toContain('RELEASE_TRIGGER_SENTINEL');
      expect(server.stderr()).not.toContain('RELEASE_TRIGGER_SENTINEL');
      // The accepted receipt is not rolled back; the failed release did not claim idle.
      const verify = new Database(dbPath, { readonly: true });
      try {
        expect(verify.prepare('SELECT status FROM harness_operations WHERE request_id=?').get('release-1')).toEqual({ status: 'completed' });
        expect(verify.prepare('SELECT owner_status FROM harness_workspaces WHERE workspace_id=?').get(workspaceId)).toEqual({ owner_status: 'active' });
      } finally { verify.close(); }
    } finally { await server.stop().catch(() => undefined); }
  }, 30_000);

  it('runtime.close rejects a real release failure and still closes the local database', async () => {
    const stateDir = tempDir('harness-release-runtime-');
    const workspaceId = await createWorkspace(stateDir);
    const store = new HarnessStore(join(stateDir, 'harness.sqlite'));
    const bootId = 'boot_release_failure';
    try {
      store.acquireOwner(workspaceId, 'operator_local', bootId);
      store.db.exec(`CREATE TRIGGER release_failure BEFORE UPDATE ON harness_workspaces
        WHEN OLD.owner_status='active' AND NEW.owner_status='idle'
        BEGIN SELECT RAISE(ABORT,'RELEASE_TRIGGER_SENTINEL'); END;`);
      const runtime = new HarnessRuntime({ store, workspaceId, operatorId: 'operator_local', bootId });
      await expect(runtime.close()).rejects.toThrow('RELEASE_TRIGGER_SENTINEL');
      expect(store.db.open).toBe(false);
      store.close();
    } finally { try { store.close(); } catch { /* already closed */ } }
  });
});

describe('shutdown settle failure', () => {
  it('maps a store/release failure to a fixed unclean code without raw exception text', async () => {
    const stateDir = tempDir('harness-shutdown-settle-');
    const workspaceId = await createWorkspace(stateDir);
    const store = new HarnessStore(join(stateDir, 'harness.sqlite'));
    const bootId = 'boot_settle_failure';
    store.acquireOwner(workspaceId, 'operator_local', bootId);
    const runtime = new HarnessRuntime({ store, workspaceId, operatorId: 'operator_local', bootId });
    const terminal = new Promise<Record<string, unknown>>(resolve => {
      void createAgentServer({
        runtime, operatorId: 'operator_local', pairCode: 'pair-code-settle-1', host: '127.0.0.1', port: 0,
        onShutdown: () => { throw new Error('DB_RELEASE_SENTINEL_91f'); },
        onTerminal: result => resolve(result as unknown as Record<string, unknown>),
      }).then(async server => {
        await server.listen();
        const token = await pair(server.url, 'pair-code-settle-1');
        await client(server.url, token).command({ requestId: 'settle-1', command: 'shutdown', payload: {} });
      });
    });
    try {
      const result = await Promise.race([terminal, new Promise<Record<string, unknown>>((_, reject) => setTimeout(() => reject(new Error('terminal-timeout')), 10_000))]);
      expect(result).toEqual({ clean: false, code: 'shutdown-settle-failed' });
      expect(JSON.stringify(result)).not.toContain('DB_RELEASE_SENTINEL');
    } finally {
      await runtime.close();
      store.close();
    }
  }, 30_000);
});
