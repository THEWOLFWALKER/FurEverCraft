import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertHarvestEvidence, fixtureIo, harvestIo, ownedLoopbackUrl, runChecks } from '../../packaging/windows-offline/launcher.mjs';

describe('Windows offline launcher', () => {
  it('confirms the public smoke on the supported simulated-3D body with successor, inventory and effect proof', async () => {
    const events: string[] = [];
    expect(await runChecks('smoke', harvestIo(process.cwd(), (code: string) => events.push(code), () => {}))).toBe(true);
    expect(events).toEqual(['PREFLIGHT_OK', 'START_OK', 'DOCTOR_OK', 'STOP_OK', 'SMOKE_OK']);
  }, 45_000);

  it('keeps the slot-only TCP relay self-check partial/unknown and never reports it as harvest success', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'fec 子运行 '));
    const io = fixtureIo(process.cwd(), () => {}, () => {}, { cwd });
    try {
      io.preflight();
      await io.start();
      await io.doctor();
      const result = await io.slotOnly();
      // Transport is real: the owned loopback CLI is running.
      expect(result.before.bridgeStatus?.state).toBe('running');
      expect(result.write.state).toBe('terminal');
      // Slot-only wire inventory is not a complete body sample; the harvest stays partial.
      expect(result.executions).toEqual([expect.objectContaining({
        skillId: 'gather_blocks', outcome: 'partial', status: 'suspended',
      })]);
      expect(result.after.inventory).toBeUndefined();
      expect(result.effects.items.filter((effect: { status: string }) => effect.status === 'confirmed')).toEqual([]);
      // A newer body revision is transport/observation progress, not collection proof.
      expect(Number(result.after.body.revision)).toBeGreaterThan(Number(result.before.body.revision));
    } finally {
      await io.stop();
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


  it('rejects a staged HTTP harvest whose successor body revision is missing, invalid or not advancing', async () => {
    const before = {
      inventory: 0,
      body: { revision: '7', freshness: 'current', gap: false },
      observation: { threeDimensional: true, freshness: 'current' },
    };
    const after = {
      inventory: 1,
      body: { revision: '9', freshness: 'current', gap: false },
      observation: { freshness: 'current' },
    };
    const executions = [{ executionId: 'staged-exec', skillId: 'gather_blocks', status: 'succeeded', outcome: 'confirmed' }];
    const effects = { items: [{ execution_id: 'staged-exec', status: 'confirmed',
      evidence_json: JSON.stringify({ inventoryDelta: 1, inventoryEvidence: 'complete', observedFree: true }) }] };
    const missingBefore = { ...before, body: { ...before.body } } as { body: { revision?: string } };
    delete missingBefore.body.revision;
    const payloads: Record<string, unknown> = {
      before, after, missingBefore, invalid: { ...after, body: { ...after.body, revision: '2x' } },
      notAdvancing: { ...after, body: { ...after.body, revision: '7' } },
    };
    const server = createServer((request, response) => {
      const key = String(request.url ?? '').replace(/^\/+/, '');
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(payloads[key]));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('staged-server-address');
    const get = async (route: string) => (await fetch(`http://127.0.0.1:${address.port}/${route}`)).json();
    try {
      expect(() => assertHarvestEvidence(before, after, executions, effects)).not.toThrow();
      const missing = await get('before');
      const deleted = await get('after');
      const beforeDeleted = await get('missingBefore');
      const invalid = await get('invalid');
      const notAdvancing = await get('notAdvancing');
      delete (deleted.body as { revision?: string }).revision; // Real HTTP delivery has no field at all.
      expect(() => assertHarvestEvidence(beforeDeleted, after, executions, effects)).toThrow('fixture-body-sequence');
      expect(() => assertHarvestEvidence(missing, deleted, executions, effects)).toThrow('fixture-body-sequence');
      expect(() => assertHarvestEvidence(missing, invalid, executions, effects)).toThrow('fixture-body-sequence');
      expect(() => assertHarvestEvidence(missing, notAdvancing, executions, effects)).toThrow('fixture-body-sequence');
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it('never emits SMOKE_OK when staged cleanup is uncertain or throws after a successful smoke', async () => {
    const uncertainEvents: string[] = [];
    const uncertain = harvestIo(process.cwd(), code => uncertainEvents.push(code), () => {});
    const stopUncertain = uncertain.stop.bind(uncertain);
    uncertain.stop = async () => {
      if (uncertainEvents.includes('SMOKE_OK')) throw new Error('smoke-before-stop');
      await stopUncertain();
      return 'uncertain';
    };
    expect(await runChecks('smoke', uncertain, code => uncertainEvents.push(`fallback:${code}`))).toBe(false);
    expect(uncertainEvents).toEqual(['PREFLIGHT_OK', 'START_OK', 'DOCTOR_OK', 'STOP_UNCERTAIN']);

    const throwEvents: string[] = [];
    const throwing = harvestIo(process.cwd(), code => throwEvents.push(code), () => {});
    const stopClean = throwing.stop.bind(throwing);
    throwing.stop = async () => {
      if (throwEvents.includes('SMOKE_OK')) throw new Error('smoke-before-stop');
      await stopClean();
      throw new Error('cleanup-threw-after-success');
    };
    expect(await runChecks('smoke', throwing, code => throwEvents.push(`fallback:${code}`))).toBe(false);
    expect(throwEvents).toEqual(['PREFLIGHT_OK', 'START_OK', 'DOCTOR_OK', 'STOP_UNCERTAIN']);
  }, 45_000);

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
