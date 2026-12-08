import { Command } from 'commander';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createWorkspace, openHarness } from '../harness/composition.js';
import { createAgentServer } from '../server/agent.js';
import { HarnessError, type CommandName } from '../harness/ports.js';
import { ISOLATION_UNAVAILABLE_REASON, loadTrustedIsolationConfig, probeLinuxIsolation } from '../adapters/workspace/linux-capabilities.js';

const id = (prefix: string) => `${prefix}_${randomBytes(12).toString('hex')}`;
const loopback = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);

function fail(error: unknown): never {
  const code = error instanceof HarnessError ? error.code
    : error instanceof Error && /^(workspace|owner|provider|invalid)-/.test(error.message) ? error.message
      : 'internal';
  process.stderr.write(`${JSON.stringify({ ok: false, code })}\n`);
  process.exit(1);
}

function readCode(file: string): string {
  const value = readFileSync(file, 'utf8').split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (!value) throw new HarnessError('invalid-request');
  return value;
}

function checkLoopback(url: string): URL {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new HarnessError('invalid-request'); }
  if (parsed.protocol !== 'http:' || !loopback.has(parsed.hostname)) throw new HarnessError('invalid-request');
  return parsed;
}

async function postJson(url: string, path: string, body: unknown, token?: string) {
  const response = await fetch(`${url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    redirect: 'error',
  });
  let parsed: unknown;
  try { parsed = await response.json(); } catch { parsed = {}; }
  if (!response.ok) {
    const code = (parsed as { code?: unknown }).code;
    throw new HarnessError(typeof code === 'string' ? code as HarnessError['code'] : 'internal', response.status);
  }
  return parsed as Record<string, unknown>;
}

async function command(url: string, token: string, commandName: CommandName, payload: Record<string, unknown>, expectedRevision?: number) {
  const response = await postJson(url, '/api/agent/v1/commands', {
    requestId: id('req'), command: commandName, payload,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
  }, token);
  return response.receipt as { status: string; result?: unknown; code?: string };
}

const program = new Command();
program.name('agent').description('Independent Agent harness control entry').version('0.1.0');

program.command('doctor')
  .description('Read-only isolation capability self-check; never spawns a project, installs or modifies the host')
  .option('--isolation-config <file>', 'trusted local host declaration')
  .action((options: { isolationConfig?: string }) => {
    const loaded = options.isolationConfig ? loadTrustedIsolationConfig(options.isolationConfig) : undefined;
    const capability = probeLinuxIsolation({
      platform: process.platform,
      ...(loaded?.ok ? { hostConfig: loaded.config } : {}),
    });
    print({
      ok: true,
      doctor: {
        exec: { registered: false, available: false, reason: ISOLATION_UNAVAILABLE_REASON },
        isolation: capability,
        config: loaded ? { loaded: loaded.ok, ...(loaded.ok ? {} : { code: loaded.code }) } : { loaded: false },
      },
    });
  });

program.command('workspace')
  .command('create')
  .requiredOption('--state-dir <dir>')
  .option('--json', 'print JSON')
  .action((options: { stateDir: string }) => {
    try { print({ ok: true, ...createWorkspace(options.stateDir) }); } catch (error) { fail(error); }
  });

program.command('serve')
  .requiredOption('--workspace <id>')
  .requiredOption('--state-dir <dir>')
  .requiredOption('--pair-code-file <file>')
  .option('--profile <profile>', 'standalone', 'standalone')
  .option('--host <host>', 'loopback host', '127.0.0.1')
  .option('--port <port>', 'port (0 announces one)', value => Number(value), 0)
  .option('--provider-config <file>')
  .option('--minecraft-knowledge-config <file>', 'explicitly enable the optional Minecraft declared-knowledge source')
  .option('--operator <id>', 'operator id', 'operator_local')
  .option('--owner-stale-ms <ms>', 'owner heartbeat takeover window', value => Number(value), 15_000)
  .option('--session-ttl-ms <ms>', 'paired credential lifetime', value => Number(value), 12 * 60 * 60_000)
  .option('--drain-timeout-ms <ms>', 'bounded shutdown drain', value => Number(value), 5_000)
  .action(async (options: { workspace: string; stateDir: string; pairCodeFile: string; profile: string; host: string; port: number; providerConfig?: string; minecraftKnowledgeConfig?: string; operator: string; ownerStaleMs: number; sessionTtlMs: number; drainTimeoutMs: number }) => {
    if (options.profile !== 'standalone') return fail(new Error('invalid-profile'));
    if (!loopback.has(options.host)) return fail(new HarnessError('invalid-request'));
    try {
      const pairCode = readCode(options.pairCodeFile);
      // The optional MC adapter is loaded only for an explicit operator flag, and only through a
      // runtime-computed specifier so the default harness import graph never includes MC modules.
      let preparedKnowledge: import('../harness/core/runtime.js').RuntimeKnowledgeOptions | undefined;
      if (options.minecraftKnowledgeConfig) {
        try {
          const adapterPath = ['..', 'adapters', 'minecraft', 'knowledge-adapter.js'].join('/');
          const adapter = await import(adapterPath) as {
            prepareMinecraftKnowledgeSource: (input: { configFile: string; workspaceId: string }) =>
              Promise<{ knowledge: import('../harness/core/runtime.js').RuntimeKnowledgeOptions }>;
          };
          const prepared = await adapter.prepareMinecraftKnowledgeSource({
            configFile: options.minecraftKnowledgeConfig,
            workspaceId: options.workspace,
          });
          preparedKnowledge = prepared.knowledge;
        } catch { throw new HarnessError('mc-knowledge-unavailable'); }
      }
      const harness = openHarness({
        stateDir: options.stateDir, workspaceId: options.workspace, operatorId: options.operator,
        ...(options.providerConfig ? { providerConfigPath: options.providerConfig } : {}),
        ...(preparedKnowledge ? { knowledge: preparedKnowledge } : {}),
        ...(Number.isSafeInteger(options.ownerStaleMs) && options.ownerStaleMs > 0 ? { ownerStaleMs: options.ownerStaleMs } : {}),
      });
      let terminalExiting = false;
      const finishTerminal = (result: { clean: boolean; code?: string }) => {
        if (terminalExiting) return;
        terminalExiting = true;
        const code = result.clean ? 0 : 1;
        const line = JSON.stringify({ event: 'shutdown', clean: result.clean, ...(result.code ? { code: result.code } : {}) }) + '\n';
        let exited = false;
        const exit = () => { if (exited) return; exited = true; process.exit(code); };
        process.stdout.write(line, exit);
        setTimeout(exit, 200).unref();
      };
      const server = await createAgentServer({
        runtime: harness.runtime, operatorId: options.operator, pairCode,
        host: options.host, port: options.port,
        ...(Number.isSafeInteger(options.sessionTtlMs) && options.sessionTtlMs > 0 ? { sessionTtlMs: options.sessionTtlMs } : {}),
        ...(Number.isSafeInteger(options.drainTimeoutMs) && options.drainTimeoutMs > 0 ? { drainTimeoutMs: options.drainTimeoutMs } : {}),
        onShutdown: () => harness.close(),
        onTerminal: finishTerminal,
      });
      const url = await server.listen();
      print({ event: 'listening', url, workspaceId: options.workspace, profile: 'standalone' });
      const stop = async () => {
        try { await server.close(); }
        catch { finishTerminal({ clean: false, code: 'shutdown-close-failed' }); }
      };
      process.once('SIGINT', () => { void stop(); });
      process.once('SIGTERM', () => { void stop(); });
    } catch (error) { fail(error); }
  });

program.command('attach')
  .requiredOption('--url <url>')
  .requiredOption('--pair-code-file <file>')
  .option('--session <id>')
  .option('--goal <text>')
  .option('--message <text>')
  .option('--exit', 'detach after running the requested command')
  .action(async (options: { url: string; pairCodeFile: string; session?: string; goal?: string; message?: string; exit?: boolean }) => {
    try {
      const base = checkLoopback(options.url).toString().replace(/\/$/, '');
      const pairCode = readCode(options.pairCodeFile);
      const paired = await postJson(base, '/api/agent/v1/pair', { code: pairCode });
      const token = paired.token;
      if (typeof token !== 'string') throw new HarnessError('internal');
      const opened = await command(base, token, 'session.open', options.session ? { sessionId: options.session } : {});
      const sessionId = (opened.result as { sessionId?: string } | undefined)?.sessionId;
      if (!sessionId) throw new HarnessError('internal');
      print({ event: 'attached', url: base, sessionId });
      let goalId: string | undefined;
      if (options.goal !== undefined) {
        const goal = await command(base, token, 'goal.set', { sessionId, text: options.goal });
        goalId = (goal.result as { goalId?: string } | undefined)?.goalId;
        print({ event: 'goal.set', receipt: goal });
      }
      if (options.message !== undefined) {
        if (!goalId) throw new HarnessError('invalid-request');
        print({ event: 'message', receipt: await command(base, token, 'message', { sessionId, goalId, text: options.message }) });
      }
      if (options.exit) {
        print({ event: 'detached' });
        return;
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      print({ event: 'ready', hint: '/goal <text> | /message <text> | /quit' });
      rl.on('line', (line: string) => {
        const value = line.trim();
        if (!value) return;
        if (value === '/quit' || value === '/exit') { rl.close(); print({ event: 'detached' }); return; }
        void (async () => {
          try {
            if (value.startsWith('/goal ')) {
              const receipt = await command(base, token, 'goal.set', { sessionId, text: value.slice(6) });
              goalId = (receipt.result as { goalId?: string } | undefined)?.goalId;
              print({ event: 'goal.set', receipt });
            } else if (value.startsWith('/message ')) {
              if (!goalId) throw new HarnessError('invalid-request');
              print({ event: 'message', receipt: await command(base, token, 'message', { sessionId, goalId, text: value.slice(9) }) });
            } else {
              print({ event: 'ignored' });
            }
          } catch (error) { print({ event: 'error', code: error instanceof HarnessError ? error.code : 'internal' }); }
        })();
      });
    } catch (error) { fail(error); }
  });

program.parseAsync(process.argv).catch(fail);
