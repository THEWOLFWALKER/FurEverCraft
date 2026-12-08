import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const CLI = join(process.cwd(), 'dist', 'cli', 'agent.js');

export function tempDir(prefix: string) { return mkdtempSync(join(tmpdir(), prefix)); }
/** A trusted-style local test directory under the repo (ancestors are not group/other writable). */
export function trustedTempDir(prefix: string) { return mkdtempSync(join(process.cwd(), `.${prefix}`)); }

export function runCli(args: string[], env: NodeJS.ProcessEnv = {}, timeoutMs = 0): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: process.cwd(), env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    let timer: NodeJS.Timeout | undefined;
    if (timeoutMs > 0) timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', error => { if (timer) clearTimeout(timer); reject(error); });
    child.on('exit', code => { if (timer) clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

export async function createWorkspace(stateDir: string): Promise<string> {
  const result = await runCli(['workspace', 'create', '--state-dir', stateDir]);
  if (result.code !== 0) throw new Error(`create failed: ${result.stderr}`);
  return (JSON.parse(result.stdout) as { workspaceId: string }).workspaceId;
}

export type ServeHandle = { child: ChildProcess; url: string; stop: () => Promise<void>; stderr: () => string; stdout: () => string; exited: Promise<number | null> };

export async function serve(stateDir: string, workspaceId: string, pairCode: string, extra: string[] = []): Promise<ServeHandle> {
  const codeFile = join(tempDir('hpair-'), 'pair.txt');
  writeFileSync(codeFile, `${pairCode}\n`, { mode: 0o600 });
  const child = spawn(process.execPath, [CLI, 'serve', '--profile', 'standalone', '--workspace', workspaceId,
    '--state-dir', stateDir, '--host', '127.0.0.1', '--port', '0', '--pair-code-file', codeFile, ...extra],
  { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', chunk => { stdout += String(chunk); });
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`serve did not announce: ${stderr}`)), 15_000);
    child.stdout.on('data', () => {
      const line = stdout.split('\n').find(entry => entry.includes('"listening"'));
      if (line) { clearTimeout(timer); resolve((JSON.parse(line) as { url: string }).url); }
    });
    child.on('exit', code => { clearTimeout(timer); reject(new Error(`serve exited ${code}: ${stderr}`)); });
  });
  const exited = new Promise<number | null>(resolve => child.on('exit', code => resolve(code)));
  return {
    child, url,
    stderr: () => stderr,
    stdout: () => stdout,
    exited,
    stop: async () => { if (child.exitCode === null) child.kill('SIGTERM'); await exited; },
  };
}

export async function pair(url: string, code: string): Promise<string> {
  const response = await fetch(`${url}/api/agent/v1/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
  const body = await response.json() as { token?: string };
  if (!response.ok || !body.token) throw new Error(`pair failed ${response.status}`);
  return body.token;
}

export function client(url: string, token: string) {
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  return {
    async command(body: unknown) {
      const response = await fetch(`${url}/api/agent/v1/commands`, { method: 'POST', headers, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    },
    async get(path: string, extra: Record<string, string> = {}) {
      const response = await fetch(`${url}${path}`, { headers: { ...headers, ...extra } });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    },
  };
}
