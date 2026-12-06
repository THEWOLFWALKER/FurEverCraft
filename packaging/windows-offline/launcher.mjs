import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const guidance = Object.freeze({
  PREFLIGHT_OK: 'Windows x64, Node v22.23.4, ABI 127, better-sqlite3 11.8.1; in-memory SQLite SELECT 1 passed.',
  PLATFORM_MISMATCH: 'Use the bundled Node v22.23.4 (ABI 127) on Windows x64; do not substitute system Node.',
  SQLITE_LOAD_FAILED: 'In-memory SQLite probe failed. Re-extract the complete verified x64 ZIP; do not remove any database or lock.',
  PREFLIGHT_FAILED: 'Preflight failed. Re-extract the verified ZIP and check that the package directory is readable.',
  START_OK: 'Bundled CLI started the local synthetic fixture using an in-memory database.',
  START_FAILED: 'CLI did not publish an owned loopback address. Check application-control and local loopback policy; do not retry automatically.',
  DOCTOR_OK: 'Read-only doctor: SQLite healthy; model network, real game, OS input and screen capture disabled.',
  DOCTOR_FAILED: 'Doctor could not verify the offline gates or SQLite health. Do not activate any external capability.',
  SMOKE_OK: 'Fixture-only stone collection confirmed by execution outcome and inventory change.',
  SMOKE_FAILED: 'Fixture-only collection unconfirmed. No retry; shutdown will be attempted.',
  STOP_OK: 'Runtime accepted graceful shutdown and its owned process exited successfully.',
  STOP_FORCED: 'The owned child exited after termination was requested. This is not a clean shutdown; keep any state and do not clear locks.',
  STOP_UNCERTAIN: 'A clean shutdown or termination was not confirmed. Keep this report and any state; do not kill by process name or clear locks.',
  REPORT_WRITE_FAILED: 'The report could not be written completely. Use the fixed stage codes printed here; make the extracted directory writable before another run.',
});

export function ownedLoopbackUrl(line) {
  let doc;
  try { doc = JSON.parse(line); } catch { return undefined; }
  if (doc?.db !== ':memory:' || doc?.fixture !== 'loopback-player' || doc?.profile !== 'simulated'
      || doc?.pairing !== false || doc?.cliAccess !== 'loopback-open' || typeof doc?.listening !== 'string') return undefined;
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(doc.listening);
  return match && Number(match[1]) <= 65535 ? doc.listening : undefined;
}

export async function runChecks(mode, io, fallback = () => {}) {
  let reportFailed = false;
  const log = code => {
    try { io.log(code); }
    catch {
      reportFailed = true;
      try { fallback(code); } catch { /* diagnostics must not prevent cleanup */ }
    }
  };
  try { io.preflight(); }
  catch (failure) {
    log(failure?.code === 'PLATFORM_MISMATCH' || failure?.code === 'SQLITE_LOAD_FAILED' ? failure.code : 'PREFLIGHT_FAILED');
    return false;
  }
  log('PREFLIGHT_OK');
  let failure = 'START_FAILED';
  let passed = false;
  let stop = 'uncertain';
  try {
    await io.start(); log('START_OK');
    failure = 'DOCTOR_FAILED';
    await io.doctor(); log('DOCTOR_OK');
    if (mode === 'smoke' && !reportFailed) {
      failure = 'SMOKE_FAILED';
      await io.smoke(); log('SMOKE_OK');
    }
    passed = true;
  } catch { log(failure); }
  finally {
    try { stop = await io.stop(); } catch { /* no successful stop acknowledgement */ }
    log(stop === 'clean' ? 'STOP_OK' : stop === 'forced' ? 'STOP_FORCED' : 'STOP_UNCERTAIN');
  }
  return passed && !reportFailed && stop === 'clean';
}

function deadline(promise, ms) {
  let timeout;
  return Promise.race([promise, new Promise((_, reject) => { timeout = setTimeout(reject, ms); })]).finally(() => clearTimeout(timeout));
}

export function fixtureIo(root, log, preflight = () => verifyRuntime(root), {
  startupMs = 15000, httpMs = 10000, gracefulMs = 15000, terminateMs = 2000,
} = {}) {
  let child, url, exited;
  let didExit = false;
  const json = async (route, command, timeout = httpMs) => {
    const response = await fetch(`${url}/api/v1/${route}`, {
      headers: { connection: 'close', ...(command && { 'content-type': 'application/json' }) },
      ...(command && { method: 'POST', body: JSON.stringify(command) }),
      redirect: 'error', signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) throw new Error('fixture-http');
    return response.json();
  };
  return {
    log, preflight,
    async start() {
      // Only preserve standard Windows execution/temp directories; no tokens, profiles, or NODE_OPTIONS.
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(SystemRoot|windir|ComSpec|TEMP|TMP|TMPDIR)$/i.test(key)));
      child = spawn(process.execPath, ['dist/cli/main.js', 'serve', '--host', '127.0.0.1', '--port', '0', '--db', ':memory:', '--loopback-player', '--no-pairing'], {
        cwd: root, env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
      });
      exited = new Promise(resolve => {
        // A failed spawn has no PID; an error during kill is not an exit observation.
        child.on('error', () => { if (child.pid === undefined) { didExit = true; resolve(null); } });
        child.once('exit', code => { didExit = true; resolve(code); });
      });
      let acceptingStartup = true;
      try { await deadline(new Promise((resolve, reject) => {
        let pending = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => {
          if (!acceptingStartup || url) return;
          pending += chunk;
          if (pending.length > 65536) { pending = ''; reject(); return; }
          const lines = pending.split('\n'); pending = lines.pop();
          for (const line of lines) {
            url = ownedLoopbackUrl(line);
            if (url) { resolve(); break; }
          }
        });
        void exited.then(() => reject());
      }), startupMs); } finally { acceptingStartup = false; }
    },
    async doctor() {
      const report = await json('doctor');
      if (report?.store?.health !== 'ok' || report?.store?.durable !== false || report?.provider?.networkEnabled !== false
          || !['osInput', 'screenCapture', 'liveMinecraft'].every(key => report?.external?.[key]?.state === 'disabled')) throw new Error('fixture-gates');
    },
    async smoke() {
      const before = await json('status');
      if (before.inventory !== 0) throw new Error('fixture-inventory-initial');
      const write = await json('commands', { requestId: randomUUID(), command: 'message', payload: { text: 'gather stone' } });
      if (write.state !== 'terminal') throw new Error('fixture-command');
      const after = await json('status');
      const executions = await json('executions');
      if (after.inventory !== 1 || !executions.some(e => e.skillId === 'gather_blocks' && e.outcome === 'confirmed' && e.status === 'succeeded')) throw new Error('fixture-evidence');
    },
    async stop() {
      if (!child || didExit) return 'uncertain';
      try {
        if (url) {
          try {
            const graceful = async () => {
              const receipt = await json('commands', { requestId: randomUUID(), command: 'quit', payload: {} }, Math.min(httpMs, gracefulMs));
              const code = await exited;
              return receipt.state === 'accepted' && receipt.result?.cleanup === 'complete' && receipt.result?.closed === true && code === 0;
            };
            if (await deadline(graceful(), gracefulMs)) return 'clean';
          } catch { /* quit unconfirmed; terminate only if still owned and live */ }
        }
        for (const signal of ['SIGTERM', 'SIGKILL']) {
          if (didExit) return 'uncertain';
          const requested = child.kill(signal);
          try {
            await deadline(exited, terminateMs);
            return requested ? 'forced' : 'uncertain';
          } catch { /* timeout; escalate once on this same ChildProcess */ }
        }
        return 'uncertain';
      } finally {
        if (!didExit) { child.stdout.destroy(); child.unref(); }
      }
    },
  };
}

function verifyRuntime(root) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.version !== 'v22.23.4' || process.versions.modules !== '127') {
    throw { code: 'PLATFORM_MISMATCH' };
  }
  try {
    const require = createRequire(join(root, 'package.json'));
    if (require('better-sqlite3/package.json').version !== '11.8.1') throw new Error();
    const db = require('better-sqlite3')(':memory:');
    try { if (db.prepare('SELECT 1 AS ok').get().ok !== 1) throw new Error(); }
    finally { db.close(); }
  } catch { throw { code: 'SQLITE_LOAD_FAILED' }; }
}

async function main() {
  const root = dirname(fileURLToPath(import.meta.url));
  let choice;
  const tty = createInterface({ input: process.stdin, output: process.stdout });
  try { choice = (await tty.question('1 - Run offline smoke (auto-stop)\n2 - Read-only diagnostics (auto-stop)\nEnter - Exit without starting\n> ')).trim(); }
  finally { tty.close(); }
  if (choice !== '1' && choice !== '2') return;
  const logs = join(root, 'logs');
  const report = join('logs', `${randomUUID()}.log`);
  const logfile = join(root, report);
  const lineFor = code => {
    if (!Object.hasOwn(guidance, code)) throw new Error();
    return `${new Date().toISOString()} ${code} ${guidance[code]}`;
  };
  let reportFailed = false;
  try {
    mkdirSync(logs, { recursive: true });
    appendFileSync(logfile, 'Windows x64 offline fixture; target Node v22.23.4 / ABI 127 / SQLite addon 11.8.1\n', { flag: 'wx' });
  } catch { reportFailed = true; }
  const log = code => {
    if (reportFailed) throw new Error();
    const line = lineFor(code);
    appendFileSync(logfile, line + '\n');
    console.log(line);
  };
  let explained = false;
  const fallback = code => {
    reportFailed = true;
    if (!explained) { console.log(lineFor('REPORT_WRITE_FAILED')); explained = true; }
    console.log(lineFor(code));
  };
  process.exitCode = await runChecks(choice === '1' ? 'smoke' : 'doctor', fixtureIo(root, log), fallback) ? 0 : 1;
  console.log(reportFailed ? 'Report unavailable or incomplete; use the console stage codes.' : `Report: ${report} (relative to the extracted folder)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error('LAUNCHER_FAILED: Check that this fully extracted directory is writable. Do not delete any database or lock.'); process.exitCode = 1; });
}
