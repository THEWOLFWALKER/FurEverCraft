import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, lstatSync, mkdirSync, openSync } from 'node:fs';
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
  START_OK: 'The local synthetic runtime started with an in-memory database.',
  START_FAILED: 'The local synthetic runtime did not start. Check application-control and local loopback policy; do not retry automatically.',
  DOCTOR_OK: 'Read-only doctor: SQLite healthy; model network, real game, OS input and screen capture disabled.',
  DOCTOR_FAILED: 'Doctor could not verify the offline gates or SQLite health. Do not activate any external capability.',
  SMOKE_OK: 'Synthetic-3D harvest confirmed by a current successor frame, independent inventory change and a confirmed effect receipt.',
  SMOKE_FAILED: 'Synthetic-3D harvest was partial, unknown or unconfirmed. No success is claimed; no retry, shutdown will be attempted.',
  STOP_OK: 'The local synthetic runtime accepted graceful shutdown and closed successfully.',
  STOP_FORCED: 'The owned child exited after termination was requested. This is not a clean shutdown; keep any state and do not clear locks.',
  STOP_UNCERTAIN: 'A clean shutdown or termination was not confirmed. Keep this report and any state; do not kill by process name or clear locks.',
  REPORT_WRITE_FAILED: 'The report could not be written completely. Use the fixed stage codes printed here; make the extracted directory writable before another run.',
});

const chinese = Object.freeze({
  PREFLIGHT_OK: 'Windows x64、Node 和 SQLite 内存查询自检通过。',
  PLATFORM_MISMATCH: '请使用完整离线包内置的 Windows x64 Node，不要使用系统 Node。',
  SQLITE_LOAD_FAILED: 'SQLite 内存查询失败。请核验并重新完整解压，不要删除数据库或锁。',
  PREFLIGHT_FAILED: '自检失败。请核验离线包并检查解压目录是否可读。',
  START_OK: '本机合成运行时已启动，使用内存数据库。',
  START_FAILED: '本机合成运行时未启动。请检查应用运行和回环策略；不会自动重试。',
  DOCTOR_OK: '只读诊断通过。真实游戏、模型网络、系统输入和截屏均关闭。',
  DOCTOR_FAILED: '未能确认 SQLite 或离线限制；请勿开启任何外部能力。',
  SMOKE_OK: '已确认合成三维体后继完整帧、独立库存变化和已确认效果回执。',
  SMOKE_FAILED: '合成三维体采集为部分/未知/未确认；不宣称成功，不重试，将尝试退出。',
  STOP_OK: '本机合成运行时已接受正常关闭并完成清理。',
  STOP_FORCED: '本次启动的进程在请求终止后退出，不算正常关闭。请勿删除锁。',
  STOP_UNCERTAIN: '未确认进程已退出。请保留报告和状态，不要按进程名终止，也不要删除锁。',
  REPORT_WRITE_FAILED: '报告无法完整写入。请记录固定阶段码，检查解压目录写权限。',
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
  if (mode === 'preflight') return !reportFailed;
  let failure = 'START_FAILED';
  let passed = false;
  let smokePassed = false;
  let stop = 'uncertain';
  try {
    await io.start(); log('START_OK');
    failure = 'DOCTOR_FAILED';
    await io.doctor(); log('DOCTOR_OK');
    if (mode === 'smoke' && !reportFailed) {
      failure = 'SMOKE_FAILED';
      await io.smoke();
      smokePassed = true; // Success is announced only after cleanup is confirmed clean.
    }
    passed = true;
  } catch { log(failure); }
  finally {
    try { stop = await io.stop(); } catch { /* no successful stop acknowledgement */ }
    log(stop === 'clean' ? 'STOP_OK' : stop === 'forced' ? 'STOP_FORCED' : 'STOP_UNCERTAIN');
    // SMOKE_OK is the final acknowledgement: stop cleanup must be clean and its report line
    // must have been written first. Uncertain/forced/throwing cleanup never reaches this.
    if (smokePassed && stop === 'clean' && !reportFailed) log('SMOKE_OK');
  }
  return passed && !reportFailed && stop === 'clean';
}

function deadline(promise, ms) {
  let timeout;
  return Promise.race([promise, new Promise((_, reject) => { timeout = setTimeout(reject, ms); })]).finally(() => clearTimeout(timeout));
}

export function fixtureIo(root, log, preflight = () => verifyRuntime(root), {
  startupMs = 15000, httpMs = 10000, gracefulMs = 15000, terminateMs = 2000, cwd = root,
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
      child = spawn(process.execPath, [join(root, 'dist', 'cli', 'main.js'), 'serve', '--host', '127.0.0.1', '--port', '0', '--db', ':memory:', '--loopback-player', '--no-pairing'], {
        cwd, env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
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
    async slotOnly() {
      const before = await json('status');
      const write = await json('commands', { requestId: randomUUID(), command: 'message', payload: { text: 'gather stone' } });
      const after = await json('status');
      const executions = await json('executions');
      const effects = await json('effects');
      return { before, write, after, executions, effects };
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

function harvestRevision(value) {
  // Body revisions are canonical non-negative decimal sequence strings; a missing,
  // non-canonical or unsafe value is not a comparable frame order.
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) throw new Error('fixture-body-sequence');
  const revision = Number(value);
  if (!Number.isSafeInteger(revision)) throw new Error('fixture-body-sequence');
  return revision;
}

export function assertHarvestEvidence(before, after, executions, effects) {
  if (before?.inventory !== 0 || before?.body?.freshness !== 'current' || before?.body?.gap !== false
      || before?.observation?.threeDimensional !== true || before?.observation?.freshness !== 'current') {
    throw new Error('fixture-inventory-initial');
  }
  const beforeRevision = harvestRevision(before?.body?.revision);
  const afterRevision = harvestRevision(after?.body?.revision);
  if (afterRevision <= beforeRevision) throw new Error('fixture-body-sequence');
  if (after.inventory !== 1 || after.body?.freshness !== 'current' || after.body?.gap !== false
      || after.observation?.freshness !== 'current') throw new Error('fixture-evidence');
  const execution = executions.find(e => e.skillId === 'gather_blocks' && e.status === 'succeeded' && e.outcome === 'confirmed');
  if (!execution) throw new Error('fixture-execution');
  const effect = (effects.items ?? []).find(e => e.execution_id === execution.executionId && e.status === 'confirmed');
  if (!effect) throw new Error('fixture-effect');
  let evidence;
  try { evidence = JSON.parse(effect.evidence_json); } catch { throw new Error('fixture-effect-evidence'); }
  if (evidence.inventoryDelta !== 1 || evidence.inventoryEvidence !== 'complete' || evidence.observedFree !== true) {
    throw new Error('fixture-evidence');
  }
}

/**
 * Public full-harvest smoke over the supported simulated-3D body. It uses the same
 * runtime/control-server composition as the product, with an injected scripted model and
 * no real game, network or desktop. The TCP loopback fixture is deliberately separate:
 * its wire inventory is slot-only and must never be accepted as a complete harvest proof.
 */
export function harvestIo(root, log, preflight = () => verifyRuntime(root), { cwd = root } = {}) {
  let runtime, server, url;
  const json = async (route, command, timeout = 10000) => {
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
      const [{ ManualClock }, { FakeClientBridge }, { createSimulatedBodyAdapter },
        { ScriptedModelProvider }, { createRuntime }, { createControlServer }] = await Promise.all([
        import(pathToFileURL(join(root, 'dist', 'contracts', 'index.js')).href),
        import(pathToFileURL(join(root, 'dist', 'bridge', 'fake', 'index.js')).href),
        import(pathToFileURL(join(root, 'dist', 'fixtures', 'body-adapter.js')).href),
        import(pathToFileURL(join(root, 'dist', 'providers', 'scripted', 'index.js')).href),
        import(pathToFileURL(join(root, 'dist', 'execution', 'factory.js')).href),
        import(pathToFileURL(join(root, 'dist', 'server', 'index.js')).href),
      ]);
      const context = { serverProfileId: 'simulated', accountId: 'fixture', worldGenerationId: 'world-1',
        connectionEpoch: '1', bodyEpoch: '1', dimension: 'overworld' };
      const clock = new ManualClock();
      const bridge = new FakeClientBridge(12, { context });
      const bodyAdapter = createSimulatedBodyAdapter(context, clock);
      const provider = new ScriptedModelProvider([
        { stopReason: 'tool_calls', toolCalls: [{ id: 'packaging-harvest',
          name: 'start_skill', arguments: JSON.stringify({ skill: 'gather_blocks', block: 'stone', count: 1 }) }] },
        { stopReason: 'end_turn', text: 'packaging harvest complete' },
      ]);
      runtime = createRuntime({ profile: 'simulated-3d', db: ':memory:', bridge, bodyAdapter, clock, provider });
      server = createControlServer(runtime);
      await runtime.start();
      url = await server.listen({ host: '127.0.0.1', port: 0 });
      void cwd;
    },
    async doctor() {
      const report = await json('doctor');
      if (report?.store?.health !== 'ok' || report?.store?.durable !== false || report?.provider?.networkEnabled !== false
          || !['osInput', 'screenCapture', 'liveMinecraft'].every(key => report?.external?.[key]?.state === 'disabled')) throw new Error('fixture-gates');
    },
    async smoke() {
      const before = await json('status');
      harvestRevision(before?.body?.revision); // Reject a bad pre-dispatch order before acting.
      const goalId = 'packaging-smoke';
      const goal = await json('commands', { requestId: randomUUID(), command: 'goal.set', payload: { goalId, text: 'gather stone' } });
      if (goal.state !== 'terminal') throw new Error('fixture-goal');
      const write = await json('commands', { requestId: randomUUID(), command: 'message', payload: { goalId, text: 'gather stone' } });
      if (write.state !== 'terminal') throw new Error('fixture-command');
      const after = await json('status');
      const executions = await json('executions');
      const effects = await json('effects');
      assertHarvestEvidence(before, after, executions, effects);
    },
    async stop() {
      if (!server) return 'uncertain';
      try {
        if (url) {
          try {
            const receipt = await json('commands', { requestId: randomUUID(), command: 'quit', payload: {} }, 10000);
            const clean = receipt.state === 'accepted' && receipt.result?.cleanup === 'complete' && receipt.result?.closed === true;
            await server.close();
            await runtime?.close();
            return clean ? 'clean' : 'uncertain';
          } catch { /* fall through to close */ }
        }
        await server.close();
        await runtime?.close();
        return 'uncertain';
      } finally { server = undefined; }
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

const zh = process.argv[2] === '--lang=zh';

async function main() {
  const root = dirname(fileURLToPath(import.meta.url));
  let choice;
  const prompt = zh
    ? '1 - 本机合成 3D 采集测试（进程内，自动停止）\n2 - 只读诊断（本机 CLI，自动停止）\n3 - 仅运行环境自检（不启动服务）\n回车 - 不启动，退出\n> '
    : '1 - In-process synthetic 3D harvest smoke (auto-stop)\n2 - Read-only diagnostics (local CLI, auto-stop)\nEnter - Exit without starting\n> ';
  const tty = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (process.stdin.isTTY) {
      choice = await tty.question(prompt);
    } else {
      process.stdout.write(prompt);
      for await (const line of tty) {
        if (choice !== undefined) return; // Never act on a pasted batch of commands.
        choice = line;
      }
    }
  } finally { tty.close(); }
  const mode = choice === '1' ? 'smoke' : choice === '2' ? 'doctor' : choice === '3' && zh ? 'preflight' : undefined;
  if (!mode) return;
  const runs = join(root, 'runs');
  const id = randomUUID();
  const runDir = join(runs, id);
  const report = join('runs', id, 'report.log');
  const lineFor = code => {
    if (!Object.hasOwn(guidance, code)) throw new Error();
    return `${new Date().toISOString()} ${code} ${guidance[code]}`;
  };
  let reportFailed = false;
  let reportFd;
  try {
    mkdirSync(runs, { recursive: true });
    if (!lstatSync(runs).isDirectory()) throw new Error();
    mkdirSync(runDir); // Exclusive: never reuse a pre-existing directory, even if empty.
    reportFd = openSync(join(runDir, 'report.log'), 'wx', 0o600);
    appendFileSync(reportFd, 'Windows x64 offline fixture; target Node v22.23.4 / ABI 127 / SQLite addon 11.8.1\n');
  } catch { reportFailed = true; }
  const log = code => {
    if (reportFailed) throw new Error();
    const line = lineFor(code);
    appendFileSync(reportFd, line + '\n');
    console.log(zh ? `${code} ${chinese[code]}` : line);
  };
  let explained = false;
  const explainReportFailure = () => {
    reportFailed = true;
    if (!explained) { console.log(zh ? `REPORT_WRITE_FAILED ${chinese.REPORT_WRITE_FAILED}` : lineFor('REPORT_WRITE_FAILED')); explained = true; }
  };
  const fallback = code => {
    explainReportFailure();
    console.log(zh ? `${code} ${chinese[code]}` : lineFor(code));
  };
  let passed = false;
  try {
    if (reportFailed) explainReportFailure(); // No child without an owned directory and report.
    else {
      const io = mode === 'smoke'
        ? harvestIo(root, log, undefined, { cwd: runDir })
        : fixtureIo(root, log, undefined, { cwd: runDir });
      passed = await runChecks(mode, io, fallback);
    }
  } finally {
    if (reportFd !== undefined) {
      try { closeSync(reportFd); } catch { explainReportFailure(); }
    }
  }
  process.exitCode = passed && !reportFailed ? 0 : 1;
  console.log(zh
    ? (reportFailed ? '报告不可用或不完整；请记录固定阶段码。' : `报告：${report}（相对解压目录）`)
    : (reportFailed ? 'Report unavailable or incomplete; use the console stage codes.' : `Report: ${report} (relative to the extracted folder)`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error(zh ? 'LAUNCHER_FAILED：请检查完整解压目录是否可写。不要删除数据库或锁。'
      : 'LAUNCHER_FAILED: Check that this fully extracted directory is writable. Do not delete any database or lock.');
    process.exitCode = 1;
  });
}
