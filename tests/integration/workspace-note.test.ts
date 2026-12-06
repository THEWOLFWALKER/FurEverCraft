import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';

const cli = resolve('dist/cli/main.js');
const sentinel = 'workspace-note-private-哨兵-5263';
const pairCode = 'consult-fixture-58901';
const plain = ['serve', '--loopback-player', '--host', '127.0.0.1', '--port', '0'];
const noteFlags = ['--workspace-note-stdin', '--note-server-profile', 'loopback-player', '--note-account', 'fixture', '--note-world', 'world-1', '--note-dimension', 'overworld'];
const id = () => `workspace-consult:${randomUUID()}`;

function launch(args: string[], note?: string | Buffer) {
  const proc = spawn(process.execPath, [cli, ...args], {
    stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, MINECRAFT_AGENT_PAIRING_CODE: pairCode },
  });
  let stdout = '', stderr = '';
  proc.stdin.on('error', () => {});
  proc.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
  proc.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  const ended = once(proc, 'close').then(([code]) => ({ code, stdout, stderr }));
  if (note !== undefined) proc.stdin.end(note);
  return { proc, ended, out: () => stdout + stderr, async address() {
    for (let i = 0; i < 300; i++) {
      const line = stdout.split('\n').find(l => l.includes('"listening"'));
      if (line) return (JSON.parse(line) as { listening: string }).listening;
      if (proc.exitCode !== null) throw new Error(`serve exited: ${stderr.trim()}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('serve did not listen');
  }, async close() { proc.kill('SIGTERM'); return ended; } };
}

async function auth(base: string) {
  const paired = await fetch(base + '/api/v1/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pairCode }) });
  expect(paired.status).toBe(200);
  const { csrfToken } = await paired.json() as { csrfToken: string };
  return { cookie: paired.headers.get('set-cookie')!.split(';')[0]!, origin: base, 'x-csrf-token': csrfToken };
}

async function command(base: string, headers: Record<string, string>, name: string, payload: object = {}, requestId = id()) {
  const response = await fetch(base + '/api/v1/commands', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ command: name, payload, requestId }) });
  return { status: response.status, body: await response.json() as any };
}

describe('formal workspace note consult (no model network)', () => {
  it('rejects malformed scope, oversized/invalid stdin, and unpaired opt-in before listening', async () => {
    const oversized = launch([...plain, ...noteFlags, '--db', ':memory:'], Buffer.alloc(4097, 97));
    const result = await oversized.ended;
    expect(result.code).not.toBe(0);
    expect(result.stdout).not.toContain('"listening"');
    expect(result.stderr).not.toContain(sentinel);
    const malformed = launch([...plain, ...noteFlags, '--db', ':memory:'], Buffer.from([0xc3, 0x28]));
    expect((await malformed.ended).code).not.toBe(0);
    const unpaired = launch([...plain, '--no-pairing', ...noteFlags, '--db', ':memory:'], 'activity: explore');
    expect((await unpaired.ended).code).not.toBe(0);
  }, 15_000);

  it('selects two different options only from operator stdin; never stores or replays note/decision', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workspace-note-'));
    const requestId = id();
    try {
      for (const [activity, enabled] of [['explore', true], ['gather', true], ['gather', false]] as const) {
        const server = launch([...plain, '--db', join(root, 'store.sqlite'), ...(enabled ? noteFlags : [])], `${sentinel}\nactivity: ${activity}\n`);
        try {
          const base = await server.address();
          const unauthorized = await command(base, {}, 'workspace.consult', {}, requestId);
          expect(unauthorized.status).toBe(401);
          const headers = await auth(base);
          const response = await command(base, headers, 'workspace.consult', {}, requestId);
          if (enabled) {
            expect(response).toMatchObject({ status: 200, body: { state: 'terminal', result: { activity } } });
            expect((await command(base, headers, 'workspace.consult', {}, requestId)).body).toMatchObject({ state: 'conflict', code: 'workspace-consult-duplicate' });
          } else {
            expect(response.body).toMatchObject({ state: 'rejected', code: 'workspace-consult-unavailable' });
          }
          expect((await command(base, headers, 'workspace.consult', { path: sentinel })).body).toMatchObject({ state: 'rejected', code: 'workspace-consult-invalid' });
          const events = await (await fetch(base + '/api/v1/events', { headers })).text();
          expect(events).not.toContain(sentinel);
          expect(events).not.toContain('control.workspace.consult');
        } finally {
          expect((await server.close()).stdout).not.toContain(sentinel);
          expect(server.out()).not.toContain(sentinel);
        }
      }
      for (const name of await readdir(root)) {
        const contents = await readFile(join(root, name));
        expect(contents.includes(Buffer.from(sentinel))).toBe(false);
        expect(contents.includes(Buffer.from(requestId))).toBe(false);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 30_000);
});
