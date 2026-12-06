import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { fixtureIo, runChecks } from '../../packaging/windows-offline/launcher.mjs';

it.each(['missing-startup', 'late-startup', 'quit-hangs', 'log-fails'] as const)('does not leave an owned child after %s', async kind => {
  const root = await mkdtemp(join(tmpdir(), 'fec-owned-child-'));
  await mkdir(join(root, 'dist/cli'), { recursive: true });
  const childScript = `
    const fs = require('node:fs');
    const http = require('node:http');
    const kind = ${JSON.stringify(kind)};
    fs.writeFileSync('owned.pid', String(process.pid));
    // Emergency limit for the RED run; normal success must reap before this fires.
    setTimeout(() => process.exit(99), 20000).unref();
    if (process.platform !== 'win32' && kind !== 'log-fails') process.on('SIGTERM', () => {});
    const server = http.createServer((req, res) => {
      if (req.url === '/api/v1/commands') {
        fs.writeFileSync('quit-seen', 'yes');
        if (kind === 'quit-hangs') return;
        res.end(JSON.stringify({ state: 'accepted', result: { cleanup: 'complete', closed: true } }), () => server.close());
      } else res.end(JSON.stringify({ store: { health: 'ok', durable: false }, provider: { networkEnabled: false }, external: Object.fromEntries(['osInput', 'screenCapture', 'liveMinecraft'].map(k => [k,{state:'disabled'}])) }));
    });
    server.listen(0, '127.0.0.1', () => {
      if (kind === 'missing-startup') return;
      const announce = () => console.log(JSON.stringify({ listening: 'http://127.0.0.1:' + server.address().port, db: ':memory:', fixture: 'loopback-player', profile: 'simulated', pairing: false, cliAccess: 'loopback-open' }));
      if (kind === 'late-startup') setTimeout(announce, 1100); else announce();
    });`;
  await writeFile(join(root, 'dist/cli/main.js'), childScript);
  const events: string[] = [];
  const fallback: string[] = [];
  const io = fixtureIo(root, (code: string) => {
    if (kind === 'log-fails' && ['START_OK', 'START_FAILED'].includes(code)) throw new Error('injected log write failure');
    events.push(code);
  }, () => {}, { startupMs: kind === 'late-startup' || kind === 'missing-startup' ? 1000 : 4000, httpMs: 400, gracefulMs: 1000, terminateMs: 400 });
  const result = await runChecks('doctor', io, code => fallback.push(code));
  const pid = Number(await readFile(join(root, 'owned.pid'), 'utf8'));
  const live = () => { try { process.kill(pid, 0); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; } };
  try {
    expect(live()).toBe(false);
    if (kind === 'quit-hangs' || kind === 'log-fails') expect(await readFile(join(root, 'quit-seen'), 'utf8')).toBe('yes');
    expect(events).toContain(kind === 'log-fails' ? 'STOP_OK' : 'STOP_FORCED');
    expect(fallback).toEqual(kind === 'log-fails' ? ['START_OK'] : []);
    expect(result).toBe(false);
  } finally {
    // Do not touch an unrelated process; let the fixture's own watchdog expire on RED.
    if (live()) await delay(20500);
  }
}, 45000);
