import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import net, { type AddressInfo } from 'node:net';
import { runServe } from '../../src/cli/main.js';
import { RuntimeOwnershipLock } from '../../src/execution/ownership.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cliMain = join(root, 'dist/cli/main.js');
const children = new Set<ChildProcess>();
const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'furevercraft-round4-cli-'));
  dirs.push(dir);
  return dir;
};
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

beforeAll(() => {
  if (!existsSync(cliMain)) {
    throw new Error(`missing-built-cli: Round 4 CLI tests spawn the real CLI at ${cliMain}. Run \`npm run build\` before this test file.`);
  }
});

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    children.delete(child);
    return;
  }
  child.kill('SIGTERM');
  const exited = await Promise.race([once(child, 'exit').then(() => true), delay(5_000).then(() => false)]);
  if (!exited) {
    child.kill('SIGKILL');
    await Promise.race([once(child, 'exit'), delay(2_000)]);
  }
  children.delete(child);
}

afterEach(async () => {
  for (const child of [...children]) await stopChild(child);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type SpawnedServe = {
  child: ChildProcess;
  ready: Promise<Record<string, any>>;
  stdout: () => string;
  stderr: () => string;
};

/** Spawn the public CLI exactly as an operator would, with globals before the subcommand. */
function startServe(globalArgs: string[], serveArgs: string[], env?: NodeJS.ProcessEnv): SpawnedServe {
  const child = spawn(process.execPath, [cliMain, ...globalArgs, 'serve', ...serveArgs], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  children.add(child);
  let stdout = '';
  let stderr = '';
  let buffer = '';
  child.stdout!.setEncoding('utf8');
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk: string) => { stderr += chunk; });
  const ready = new Promise<Record<string, any>>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => finish(new Error(`serve-ready-timeout: stdout=${stdout.trim()} stderr=${stderr.trim()}`)), 20_000);
    const finish = (error: Error | undefined, value?: Record<string, any>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout!.off('data', onData);
      child.off('exit', onExit);
      if (error) reject(error); else resolve(value!);
    };
    const onData = (chunk: string) => {
      stdout += chunk;
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let document: Record<string, any>;
        try { document = JSON.parse(line) as Record<string, any>; } catch { continue; }
        if (typeof document.listening === 'string') { finish(undefined, document); return; }
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(new Error(`serve exited before ready (code=${code}, signal=${signal}); stderr=${stderr.trim()}`));
    };
    child.stdout!.on('data', onData);
    child.once('exit', onExit);
  });
  return { child, ready, stdout: () => stdout, stderr: () => stderr };
}

/** Spawn a one-shot CLI command and return its exit code plus parsed stdout lines. */
async function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string; documents: any[] }> {
  const child = spawn(process.execPath, [cliMain, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8');
  child.stderr!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr!.on('data', (chunk: string) => { stderr += chunk; });
  const [code] = await Promise.race([
    once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>,
    delay(20_000).then(() => { child.kill('SIGKILL'); return [null, null] as [null, null]; }),
  ]);
  children.delete(child);
  const documents = stdout.split(/\r?\n/).flatMap(line => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line) as any]; } catch { return []; }
  });
  return { code, stdout, stderr, documents };
}

const listen = (server: net.Server) => new Promise<void>((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const closeServer = (server: net.Server) => new Promise<void>(resolve => server.close(() => resolve()));

describe('Round 4 — serve resolves merged --db options through the public CLI', () => {
  it('honors both serve --db and global --db, and isolated runtimes never share a lock', async () => {
    const dir = tempDir();
    const dbLocal = join(dir, 'local.sqlite');
    const dbGlobal = join(dir, 'global.sqlite');

    const local = startServe([], ['--db', dbLocal, '--port', '0', '--no-pairing']);
    const global = startServe(['--db', dbGlobal], ['--port', '0', '--no-pairing']);
    const [localReady, globalReady] = await Promise.all([local.ready, global.ready]);

    // The ready line reports the exact requested path, not the historical /tmp default.
    expect(localReady.db).toBe(dbLocal);
    expect(globalReady.db).toBe(dbGlobal);
    expect(localReady.db).not.toBe('/tmp/minecraft-agent.sqlite');
    expect(localReady.listening).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(globalReady.listening).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // Each serve really opened its own database and its own ownership lock.
    expect(existsSync(dbLocal)).toBe(true);
    expect(existsSync(dbGlobal)).toBe(true);
    expect(existsSync(`${dbLocal}.owner.lock`)).toBe(true);
    expect(existsSync(`${dbGlobal}.owner.lock`)).toBe(true);
    expect(localReady.listening).not.toBe(globalReady.listening);

    // Both processes are serving concurrently; neither blocked the other's lock.
    expect(local.child.exitCode).toBeNull();
    expect(global.child.exitCode).toBeNull();

    await stopChild(local.child);
    await stopChild(global.child);
    // A clean shutdown releases the lock each Runtime wrote, not an unknown owner's lock.
    expect(existsSync(`${dbLocal}.owner.lock`)).toBe(false);
    expect(existsSync(`${dbGlobal}.owner.lock`)).toBe(false);
  }, 40_000);
});

describe('Round 4 — serve model-network gate is never inert', () => {
  it('rejects allowModelNetwork:true without a provider and reports a configured provider when selected', async () => {
    const dir = tempDir();
    const configPath = join(dir, 'serve.json');
    writeFileSync(configPath, JSON.stringify({ profile: 'simulated', allowModelNetwork: true }));

    // An open gate with no provider selection would silently stay on the scripted provider.
    const rejected = startServe([], ['--config', configPath, '--port', '0', '--no-pairing']);
    await expect(rejected.ready).rejects.toThrow(/model-provider-required/);
    await Promise.race([once(rejected.child, 'exit'), delay(5_000)]);
    children.delete(rejected.child);
    expect(existsSync(join(dir, 'state.sqlite'))).toBe(false);

    // With explicit provider selection the gate yields a real configured provider. No model
    // call is made; the startup document reports the factory's effective metadata.
    const db = join(dir, 'provider.sqlite');
    const keyFile = join(dir, 'key.txt');
    writeFileSync(keyFile, 'round4-secret-key', { mode: 0o600 });
    const configured = startServe([], [
      '--config', configPath, '--db', db, '--port', '0', '--no-pairing',
      '--provider', 'openai', '--model', 'offline-model',
      '--base-url', 'http://127.0.0.1:9/v1', '--api-key-file', keyFile,
    ]);
    const ready = await configured.ready;
    expect(ready.provider).toMatchObject({
      requested: 'openai', model: 'offline-model', configured: true, networkEnabled: true, transport: 'network',
    });
    expect(ready.config).toMatchObject({ allowModelNetwork: true });
    // The key is never printed in the startup line.
    expect(configured.stdout()).not.toContain('round4-secret-key');
    await stopChild(configured.child);
  }, 40_000);
});

describe('Round 4 — failed serve startup releases the Runtime and listeners', () => {
  it('releases the ownership lock and removes signal listeners when the port is occupied', async () => {
    const dir = tempDir();
    const db = join(dir, 'state.sqlite');
    const blocker = net.createServer();
    await listen(blocker);
    const port = (blocker.address() as AddressInfo).port;
    const beforeInt = process.listenerCount('SIGINT');
    const beforeTerm = process.listenerCount('SIGTERM');
    try {
      await expect(runServe({ db, host: '127.0.0.1', port: String(port), pairing: false }))
        .rejects.toThrow();
    } finally {
      await closeServer(blocker);
    }

    // No duplicate SIGINT/SIGTERM handlers remain from the failed attempt.
    expect(process.listenerCount('SIGINT')).toBe(beforeInt);
    expect(process.listenerCount('SIGTERM')).toBe(beforeTerm);
    // The Runtime was closed, so the lock it acquired is gone and a new owner can take over.
    expect(existsSync(`${db}.owner.lock`)).toBe(false);
    const probe = new RuntimeOwnershipLock(db);
    expect(probe.acquire()).toMatchObject({ pid: process.pid });
    expect(probe.release()).toBe(true);
  }, 30_000);
});

describe('Round 4 — default bridge command is runnable', () => {
  it('runs the default fixture bridge from the repository root', async () => {
    const result = await runCli(['bridge']);
    expect(result.code).toBe(0);
    expect(result.documents).toHaveLength(1);
    expect(result.documents[0]).toMatchObject({
      mode: 'fixture',
      source: 'fixture',
      network: 'loopback-only',
      scenario: { byteEquality: true },
      config: { profile: 'simulated', allowMinecraftUpstream: true },
    });
    expect(result.documents[0].config.path).toMatch(/configs\/bridge-fixture\.example\.json$/);
    expect(result.stdout).not.toContain('client-offline.example.json');
  }, 30_000);
});

it('runs the client-offline serve relay and fences the candidate body across IPC and disconnect', async () => {
  const config = join(tempDir(), 'client.json');
  const upstream = net.createServer();
  await listen(upstream);
  const sockets: net.Socket[] = [];
  const token = 'loopback-cli-test-bearer';
  const auth = { authorization: `Bearer ${token}` };
  writeFileSync(config, JSON.stringify({ profile: 'client-offline', targetHost: '127.0.0.1',
    targetPort: (upstream.address() as AddressInfo).port, listenPort: 0, allowMinecraftUpstream: true, observeCandidate: true }));
  const serving = startServe([], ['--config', config, '--db', ':memory:', '--port', '0'], {
    MINECRAFT_AGENT_PAIRING_CODE: 'candidate-fixture-pairing', MINECRAFT_AGENT_CLI_TOKEN: token,
  });
  try {
    const { listening: url } = await serving.ready;
    async function stateWhere(check: (status: any) => boolean) {
      const deadline = Date.now() + 4_000;
      let status: any;
      do {
        const response = await fetch(url + '/api/v1/status', { headers: auth });
        expect(response.ok).toBe(true);
        status = await response.json();
        if (check(status)) return status;
        await delay(20);
      } while (Date.now() < deadline);
      throw new Error('client-offline-status-timeout: ' + JSON.stringify(status));
    }
    const ready = await stateWhere(status => Number.isInteger(status.bridgeStatus?.observer?.listenPort));
    const report = (status: any) => status.bridgeStatus.observer.minecraft;
    const unknownDomains = { pose: 'unknown', inventory: 'unknown', world: 'unknown', ui: 'unknown' };
    expect(report(ready)).toMatchObject({ actual: { state: 'unknown', reason: 'no-candidate-session' }, observation: unknownDomains });
    const incoming = once(upstream, 'connection');
    const client = net.connect(ready.bridgeStatus.observer.listenPort, '127.0.0.1');
    sockets.push(client);
    const [server] = await incoming as [net.Socket];
    sockets.push(server);
    async function transfer(from: net.Socket, to: net.Socket, bytes: Buffer) {
      const data = (async () => {
        let observed = Buffer.alloc(0);
        while (observed.length < bytes.length) {
          const [chunk] = await once(to, 'data') as [Buffer];
          observed = Buffer.concat([observed, chunk]);
        }
        return observed;
      })();
      from.write(bytes);
      expect(await data).toEqual(bytes);
    }
    const hello = Buffer.from('08008906017863dd0213000178' + '00'.repeat(16), 'hex');
    const success = Buffer.from('2402' + '00'.repeat(16) + '017800' + '00'.repeat(16), 'hex');
    const finish = Buffer.from('0103', 'hex');
    await transfer(client, server, hello);
    await transfer(server, client, success);
    await transfer(client, server, finish);
    await transfer(server, client, finish);
    await transfer(client, server, finish);
    const awaiting = await stateWhere(status => status.bridgeStatus.observer.candidate.state === 'awaiting-anchor');
    const awaitingCandidate = awaiting.bridgeStatus.observer.candidate;
    expect(awaitingCandidate).toMatchObject({ scope: { status: 'unresolved' }, generation: { phaseGeneration: 1 } });
    expect(awaitingCandidate).not.toHaveProperty('anchorEvidence');
    const correction = Buffer.from('3e4942bfe00000000000004050000000000000bff8000000000000' + '00'.repeat(24) + '42b400000000000000000000', 'hex');
    const confirm = Buffer.from('220042bfe00000000000004050000000000000bff800000000000042b4000000000000', 'hex');
    await transfer(server, client, correction);
    await transfer(client, server, confirm);
    const candidate = await stateWhere(status => status.bridgeStatus.observer.candidate.state === 'candidate-anchor');
    const unknownField = { source: 'unknown', freshness: 'unknown', available: false };
    const unknownFields = { pose: unknownField, inventory: unknownField, cells: unknownField, ui: unknownField };
    expect(candidate).toMatchObject({ state: 'read-only', observation: { source: 'unknown', gap: true, fields: unknownFields }, gameInput: { allowed: false } });
    expect(candidate.bridgeStatus.observer.candidate).toMatchObject({
      source: 'synthetic', state: 'candidate-anchor', controlEligible: false,
      scope: { status: 'unresolved' },
      generation: { sessionEpoch: expect.any(String), observerEpoch: expect.any(String), phaseGeneration: 1 },
      anchorEvidence: { source: 'synthetic', freshness: 'current' },
    });
    expect(candidate.bridgeStatus.observer.candidate.generation).toEqual(awaitingCandidate.generation);
    expect(candidate.bridgeStatus.observer.candidate.anchorEvidence).toEqual({ source: 'synthetic', freshness: 'current' });
    const candidateReport = report(candidate);
    expect(candidateReport).toMatchObject({
      expected: { release: '26.3' }, actual: { state: 'unknown', reason: 'no-trusted-version-evidence' },
      candidate: { state: 'candidate-anchor', freshness: 'current', source: 'synthetic' },
      observation: unknownDomains, effect: { state: 'unavailable', controlEligible: false },
    });
    expect(candidateReport.candidate).not.toHaveProperty('generation');
    expect(candidate.body).toBeUndefined();
    expect(candidate.position).toBeUndefined();
    expect(candidate.inventory).toBeUndefined();
    const arm = await fetch(url + '/api/v1/commands', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'unverified-arm', command: 'arm', payload: {} }) });
    expect(await arm.json()).toMatchObject({ state: 'rejected', result: { allowed: false, reasons: expect.arrayContaining(['verified-26.3-body-unavailable']) } });
    // The same socket survives opaque chat bytes without exposing secret text in APIs or logs.
    const text = Buffer.from('this could be an echoed password');
    await transfer(server, client, Buffer.concat([Buffer.from([text.length + 5, 0x7c, 8, 0, text.length]), text, Buffer.from([0])]));
    expect(JSON.stringify(await stateWhere(status => status.state === 'read-only'))).not.toContain(text.toString());
    const stale = await stateWhere(status => report(status)?.candidate.freshness === 'stale');
    expect(report(stale)).toMatchObject({ candidate: { state: 'awaiting-anchor', freshness: 'stale' }, observation: unknownDomains });
    client.destroy(); server.destroy();
    const disconnected = await stateWhere(status => status.bridgeStatus.observer.candidate.state === 'awaiting-play');
    expect(disconnected.bridgeStatus.observer.candidate).toMatchObject({ scope: { status: 'unresolved' }, source: 'synthetic', controlEligible: false });
    expect(disconnected.bridgeStatus.observer.candidate).not.toHaveProperty('generation');
    expect(disconnected.bridgeStatus.observer.candidate).not.toHaveProperty('anchorEvidence');
    expect(disconnected).toMatchObject({ observation: { fields: unknownFields }, gameInput: { allowed: false } });
    expect(report(disconnected)).toMatchObject({ actual: { reason: 'no-candidate-session' }, candidate: { freshness: 'unknown' }, observation: unknownDomains });
    const nextIncoming = once(upstream, 'connection');
    const nextClient = net.connect(ready.bridgeStatus.observer.listenPort, '127.0.0.1');
    sockets.push(nextClient);
    const [nextServer] = await nextIncoming as [net.Socket];
    sockets.push(nextServer);
    await transfer(nextClient, nextServer, hello);
    const next = await stateWhere(status => Boolean(status.bridgeStatus.observer.candidate.generation));
    expect(next.bridgeStatus.observer.candidate.generation.sessionEpoch).not.toBe(awaitingCandidate.generation.sessionEpoch);
    expect(report(next)).toMatchObject({ actual: { reason: 'no-trusted-version-evidence' }, candidate: { state: 'awaiting-play', freshness: 'unknown' }, observation: unknownDomains });
    await transfer(nextServer, nextClient, Buffer.from('0101', 'hex')); // Fixture encryption request: relay forwards it, candidate gaps.
    const encrypted = await stateWhere(status => report(status)?.candidate.state === 'gap');
    expect(report(encrypted)).toMatchObject({ actual: { state: 'unknown' }, candidate: { freshness: 'unknown' }, observation: unknownDomains, effect: { controlEligible: false } });
    expect(serving.stderr()).not.toContain(text.toString());
  } finally {
    sockets.forEach(socket => socket.destroy());
    await stopChild(serving.child);
    await closeServer(upstream);
  }
}, 20_000);

it('reports no candidate session while a raw relay with candidate observation disabled forwards bytes', async () => {
  const config = join(tempDir(), 'raw.json');
  const upstream = net.createServer();
  await listen(upstream);
  const sockets: net.Socket[] = [];
  const token = 'raw-fixture-bearer';
  writeFileSync(config, JSON.stringify({ profile: 'client-offline', targetHost: '127.0.0.1',
    targetPort: (upstream.address() as AddressInfo).port, listenPort: 0, allowMinecraftUpstream: true, observeCandidate: false }));
  const serving = startServe([], ['--config', config, '--db', ':memory:', '--port', '0'], {
    MINECRAFT_AGENT_PAIRING_CODE: 'raw-fixture-pairing', MINECRAFT_AGENT_CLI_TOKEN: token,
  });
  try {
    const { listening: url } = await serving.ready;
    const readObserver = async () => {
      const response = await fetch(url + '/api/v1/status', { headers: { authorization: `Bearer ${token}` } });
      expect(response.ok).toBe(true);
      return (await response.json()).bridgeStatus?.observer;
    };
    let observer = await readObserver();
    const deadline = Date.now() + 4_000;
    while (!Number.isInteger(observer?.listenPort) && Date.now() < deadline) {
      await delay(20);
      observer = await readObserver();
    }
    expect(Number.isInteger(observer?.listenPort)).toBe(true);
    const incoming = once(upstream, 'connection');
    const client = net.connect(observer.listenPort, '127.0.0.1');
    sockets.push(client);
    const [server] = await incoming as [net.Socket];
    sockets.push(server);
    const bytes = Buffer.from('08008906017863dd02', 'hex');
    const received = (async () => {
      const chunks: Buffer[] = [];
      let length = 0;
      while (length < bytes.length) {
        const [chunk] = await once(server, 'data') as [Buffer];
        chunks.push(chunk);
        length += chunk.length;
      }
      return Buffer.concat(chunks);
    })();
    client.write(bytes);
    expect(await received).toEqual(bytes);
    expect((await readObserver()).minecraft).toMatchObject({
      actual: { state: 'unknown', reason: 'no-candidate-session' },
      candidate: { state: 'disabled', source: 'none', freshness: 'unknown' },
      observation: { pose: 'unknown', inventory: 'unknown', world: 'unknown', ui: 'unknown' },
      effect: { state: 'unavailable', controlEligible: false },
    });
  } finally {
    sockets.forEach(socket => socket.destroy());
    await stopChild(serving.child);
    await closeServer(upstream);
  }
}, 15_000);

describe('offline protocol player through the public serve entry point', () => {
  it('restores a saved goal from SQLite and plans against a fresh body after restarting serve', async () => {
    const db = join(tempDir(), 'restart.sqlite');
    const start = () => startServe([], ['--loopback-player', '--no-pairing', '--port', '0', '--db', db]);
    const first = start();
    const firstUrl = (await first.ready).listening;
    const post = async (command: string, payload: object) => {
      const response = await fetch(firstUrl + '/api/v1/commands', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: `restart-${command}`, command, payload }) });
      expect(response.ok).toBe(true);
      return response.json();
    };
    expect(await post('pause', {})).toMatchObject({ state: 'terminal' });
    expect(await post('goal.set', { goalId: 'persisted', text: 'walk 0 2' })).toMatchObject({ state: 'terminal' });
    expect(await fetch(firstUrl + '/api/v1/executions').then(response => response.json())).toEqual([]);
    await stopChild(first.child);
    const second = start();
    const secondUrl = (await second.ready).listening;
    let executions: any[] = [];
    for (let attempt = 0; attempt < 100; attempt++) {
      executions = await fetch(secondUrl + '/api/v1/executions').then(response => response.json());
      if (executions.some(item => item.status === 'succeeded')) break;
      await delay(30);
    }
    expect(executions).toEqual([expect.objectContaining({ goalId: 'persisted', status: 'succeeded' })]);
    const state = await fetch(secondUrl + '/api/v1/status').then(response => response.json());
    expect(state.body).toMatchObject({ source: 'simulated', x: 0.5 });
    expect(Math.abs(state.body.z - 2.5)).toBeLessThanOrEqual(0.25);
  }, 20_000);

  it('automatically reconnects the fixture and starts a new attempt on the same goal', async () => {
    const serving = startServe([], [
      '--loopback-player', '--fixture-disconnect-on-walk', '1', '--fixture-auto-reconnect', '--no-pairing', '--port', '0',
    ]);
    const { listening: url } = await serving.ready;
    const response = await fetch(url + '/api/v1/commands', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'auto-reconnect-goal', command: 'goal.set', payload: { goalId: 'auto', text: 'walk 0 2' } }),
    });
    expect(response.ok).toBe(true);
    const deadline = Date.now() + 6_000;
    let entries = [];
    do {
      entries = await fetch(url + '/api/v1/executions').then(result => result.json());
      if (entries.some((entry: { status: string }) => entry.status === 'succeeded')) break;
      await delay(25);
    } while (Date.now() < deadline);
    expect(entries).toHaveLength(2);
    expect(entries).toContainEqual(expect.objectContaining({ goalId: 'auto', status: 'succeeded' }));
  }, 20_000);

  it('stops on a broken link, then resumes the persisted goal through a new wire session', async () => {
    const serving = startServe([], ['--loopback-player', '--fixture-disconnect-on-walk', '2', '--no-pairing', '--port', '0']);
    const ready = await serving.ready;
    const url = ready.listening as string;
    expect(ready).toMatchObject({ profile: 'simulated', fixture: 'loopback-player', db: ':memory:' });
    const read = async (path: string) => {
      const response = await fetch(url + '/api/v1/' + path);
      expect(response.ok).toBe(true);
      return response.json();
    };
    const command = async (requestId: string, command: string, payload: object = {}) => {
      const response = await fetch(url + '/api/v1/commands', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId, command, payload }),
      });
      expect(response.ok).toBe(true);
      return response.json();
    };
    const eventually = async <T>(get: () => Promise<T>, ready: (value: T) => boolean): Promise<T> => {
      const end = Date.now() + 6_000;
      for (;;) {
        const value = await get();
        if (ready(value)) return value;
        if (Date.now() >= end) throw new Error('fixture-state-timeout: ' + JSON.stringify(value));
        await delay(25);
      }
    };

    const before = await read('status');
    expect(before.body).toMatchObject({ source: 'simulated', support: 'supported', x: 0.5, z: 0.5 });
    expect((await read('capabilities')).skills).toEqual(expect.arrayContaining(['send_chat', 'gather_blocks']));
    expect(await command('saved-goal', 'goal.set', { goalId: 'walk-test', text: 'walk 0 3' })).toMatchObject({ state: 'terminal' });
    const lost = await eventually(() => read('status'), status => status.session.clientState === 'disconnected');
    expect(lost.observation).toMatchObject({ freshness: 'unknown', gap: true });
    const released = await eventually(() => read('events'), eventPage => eventPage.events.some((event: { kind: string }) => event.kind === 'fixture.input-released'));
    expect(released.events).toContainEqual(expect.objectContaining({ kind: 'fixture.input-released' }));
    const old = await eventually(() => read('executions'), executions => executions.length === 1 && !['running', 'queued', 'verifying'].includes(executions[0].status));
    expect(old[0].status).not.toBe('succeeded');
    expect(await command('fixture-recover', 'recover')).toMatchObject({ state: 'terminal' });
    const resumed = await eventually(() => read('executions'), entries => entries.some((entry: { status: string }) => entry.status === 'succeeded'));
    expect(resumed).toHaveLength(2);
    expect(resumed).toEqual(expect.arrayContaining([
      expect.objectContaining({ goalId: 'walk-test', status: old[0].status, executionId: old[0].executionId }),
      expect.objectContaining({ goalId: 'walk-test', status: 'succeeded' }),
    ]));
    const arrived = await read('status');
    expect(arrived.context.connectionEpoch).not.toBe(before.context.connectionEpoch);
    expect(arrived.session.clientState).toBe('ready');
    expect(Math.abs(arrived.body.z - 3.5)).toBeLessThanOrEqual(0.25);
    const auth = (await read('events')).events.filter((event: { kind: string }) => event.kind === 'fixture.auth-confirmed');
    expect(auth.map((event: { payload: { action: string } }) => event.payload)).toEqual([{ action: 'register' }, { action: 'login' }]);
  }, 20_000);

  it('confirms observed chat but does not promote the wire mining slot to whole-inventory evidence', async () => {
    const serving = startServe([], ['--loopback-player', '--no-pairing', '--port', '0']);
    const { listening: url } = await serving.ready;
    const read = async (path: string) => fetch(url + '/api/v1/' + path).then(response => response.json());
    const write = async (requestId: string, command: string, payload: object) => fetch(url + '/api/v1/commands', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId, command, payload }),
    }).then(response => response.json());
    expect(await read('status')).not.toHaveProperty('inventory');
    expect(await write('chat-hello', 'chat', { text: 'hello from fixture' })).toMatchObject({ state: 'terminal', result: { ok: true } });
    const chatEffects = (await read('effects')).items;
    expect(chatEffects).toHaveLength(1);
    expect(chatEffects[0]).toMatchObject({ status: 'confirmed', evidenceLevel: 'synthetic-contract', evidence: {
      deliveryEvidence: { source: 'passive-observer', commandId: chatEffects[0].evidence.commandId, observationSequence: expect.stringMatching(/^[1-9]\d*$/) },
    } });
    expect(await write('chat-hello-again', 'chat', { text: 'hello from fixture' })).toMatchObject({ state: 'terminal', result: { ok: true } });
    const repeatedEffects = (await read('effects')).items;
    expect(repeatedEffects).toHaveLength(2);
    const second = repeatedEffects.find((effect: { effectId: string }) => effect.effectId !== chatEffects[0].effectId);
    expect(second).toMatchObject({ status: 'confirmed', evidenceLevel: 'synthetic-contract', evidence: {
      deliveryEvidence: { source: 'passive-observer', commandId: second.evidence.commandId, observationSequence: expect.stringMatching(/^[1-9]\d*$/) },
    } });
    expect(second.evidence.commandId).not.toBe(chatEffects[0].evidence.commandId);
    expect(BigInt(second.evidence.deliveryEvidence.observationSequence)).toBeGreaterThan(BigInt(chatEffects[0].evidence.deliveryEvidence.observationSequence));
    expect(await write('dig-stone', 'message', { text: 'gather stone' })).toMatchObject({ state: 'terminal' });
    expect(await read('executions')).toEqual(expect.arrayContaining([
      expect.objectContaining({ skillId: 'send_chat', status: 'succeeded', outcome: 'confirmed' }),
      expect.objectContaining({ skillId: 'gather_blocks', status: 'suspended', outcome: 'partial', reason: 'inventory-delta-unconfirmed' }),
    ]));
    const digEffects = (await read('effects')).items.filter((effect: { status: string }) => effect.status === 'partial');
    expect(digEffects).toEqual([expect.objectContaining({ evidence: expect.objectContaining({ observedFree: true, inventoryEvidence: 'missing' }) })]);
    expect(await read('status')).not.toHaveProperty('inventory');
    expect(await write('no-login-in-chat', 'chat', { text: '/login test-credential' })).toMatchObject({ state: 'unknown', result: { ok: false } });
    expect(JSON.stringify(await read('effects'))).not.toContain('test-credential');
  }, 20_000);
});
