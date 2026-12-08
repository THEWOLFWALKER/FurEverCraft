import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fixtureIo, ownedLoopbackUrl, runChecks } from '../../packaging/windows-offline/launcher.mjs';

describe('Windows offline launcher', () => {
  it('drives the actual locally built CLI fixture and confirms orderly shutdown', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'fec 子运行 '));
    try {
      const events: string[] = [];
      expect(await runChecks('smoke', fixtureIo(process.cwd(), (code: string) => events.push(code), () => {}, { cwd }))).toBe(true);
      expect(events).toEqual(['PREFLIGHT_OK', 'START_OK', 'DOCTOR_OK', 'SMOKE_OK', 'STOP_OK']);
      expect(readdirSync(cwd)).toEqual([]);
    } finally {
      // Exact absolute temporary directory allocated above.
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 45_000);
  it('only permits the owned CLI startup record on a numeric IPv4 loopback port', () => {
    const startup = { listening: 'http://127.0.0.1:49231', db: ':memory:', fixture: 'loopback-player', profile: 'simulated', pairing: false, cliAccess: 'loopback-open' };
    expect(ownedLoopbackUrl(JSON.stringify(startup))).toBe(startup.listening);
    for (const listening of ['https://127.0.0.1:123', 'http://localhost:123', 'http://127.0.0.1:123@invalid.test', 'http://127.0.0.1:123/path']) {
      expect(ownedLoopbackUrl(JSON.stringify({ ...startup, listening }))).toBeUndefined();
    }
    expect(ownedLoopbackUrl(JSON.stringify({ ...startup, db: 'user.sqlite' }))).toBeUndefined();
  });

  it('records fixed diagnostics on failure and attempts graceful shutdown without logging raw data', async () => {
    const events: string[] = [];
    let stopped = false;
    const ok = await runChecks('smoke', {
      preflight() {}, async start() {},
      async doctor() { throw new Error('do not print secret cookie=attack-value'); },
      async smoke() { throw new Error('must not proceed after doctor failure'); },
      async stop() { stopped = true; return 'uncertain'; },
      log: (code: string) => events.push(code),
    });
    expect(ok).toBe(false);
    expect(stopped).toBe(true);
    expect(events).toEqual(['PREFLIGHT_OK', 'START_OK', 'DOCTOR_FAILED', 'STOP_UNCERTAIN']);
  });

  it('does not run mutations in diagnostics mode and does not start after preflight fails', async () => {
    const calls: string[] = [];
    const io = {
      preflight() { calls.push('preflight'); }, async start() { calls.push('start'); },
      async doctor() { calls.push('doctor'); }, async smoke() { calls.push('smoke'); },
      async stop() { calls.push('stop'); return 'clean' as const; }, log: () => {},
    };
    expect(await runChecks('preflight', io)).toBe(true);
    expect(calls).toEqual(['preflight']);
    calls.length = 0;
    expect(await runChecks('doctor', io)).toBe(true);
    expect(calls).toEqual(['preflight', 'start', 'doctor', 'stop']);
    calls.length = 0;
    expect(await runChecks('smoke', { ...io, preflight() { throw new Error('ABI mismatch'); } })).toBe(false);
    expect(calls).toEqual([]);
  });
});
