import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface, type Interface } from 'node:readline';

/** Host/operator composition only. Never construct this binding from a model/HTTP payload. */
export interface VolumeHostBinding {
  readonly stateDirectory: string;
  /** Explicit installed native broker from the trusted toolchain, not PATH discovery. */
  readonly brokerExecutable: string;
}
export interface VolumeIdentity {
  readonly workspaceId: string;
  readonly generation: string;
}
export interface StagedVolumeGeneration {
  readonly identity: VolumeIdentity;
  /** Only the host may publish. A failed/stopped stage cannot be reused. */
  publish(): Promise<VolumeIdentity>;
  abort(): Promise<void>;
}

const ID = /^[0-9a-f]{32}$/;
const ERROR = /^workspace-volume-[a-z-]{1,55}$/;
const fail = (code: string): never => { throw new Error(code); };
const safeAbsolute = (value: string): boolean => typeof value === 'string' && value.length < 4096 &&
  isAbsolute(value) && !value.includes('\u0000');
const checkId = (id: string) => { if (typeof id !== 'string' || !ID.test(id)) fail('workspace-volume-invalid-id'); };

function identity(line: string | undefined, stage = false): VolumeIdentity {
  if (!line) return fail('workspace-volume-protocol');
  let value: { workspaceId?: unknown; generation?: unknown; state?: unknown };
  try { value = JSON.parse(line) as typeof value; } catch { return fail('workspace-volume-protocol'); }
  if (!value || typeof value.workspaceId !== 'string' || !ID.test(value.workspaceId) ||
      typeof value.generation !== 'string' || !ID.test(value.generation) ||
      (stage ? value.state !== 'staged' : value.state !== undefined)) return fail('workspace-volume-protocol');
  return Object.freeze({ workspaceId: value.workspaceId, generation: value.generation });
}

interface Broker {
  readonly lines: Interface;
  readonly output: AsyncIterator<string>;
  readonly outcome: Promise<{ code: number | null; diagnostic: string }>;
  send(input?: string): void;
  kill(): void;
}
function start(binding: VolumeHostBinding, command: string, args: readonly string[]): Broker {
  const child = spawn(binding.brokerExecutable, [command, binding.stateDirectory, ...args], {
    env: {}, stdio: ['pipe', 'pipe', 'pipe'], cwd: '/', shell: false,
  });
  let diagnostic = '';
  let bytes = 0;
  let failed = false;
  const stop = () => { child.kill('SIGKILL'); };
  child.on('error', () => { failed = true; });
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8').on('data', (value: string) => {
    diagnostic += value;
    if (diagnostic.length > 128) { diagnostic = ''; stop(); }
  });
  child.stdout.on('data', (data: Buffer) => { bytes += data.length; if (bytes > 512) stop(); });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('error', stop);
  const output = lines[Symbol.asyncIterator]();
  const outcome = new Promise<{ code: number | null; diagnostic: string }>(resolve => child.once('close', (code: number | null) => {
    resolve({ code, diagnostic: failed ? 'workspace-volume-unavailable' : diagnostic.trim() });
  }));
  return { lines, output, outcome, send: input => { child.stdin.end(input); }, kill: stop };
}
async function check(broker: Broker, mayPublish = false): Promise<void> {
  const { code, diagnostic } = await broker.outcome;
  if (code === 0) return;
  if (ERROR.test(diagnostic)) fail(diagnostic);
  fail(mayPublish ? 'workspace-volume-publication-unknown' : 'workspace-volume-broker-failed');
}

/**
 * B1 operator API. Data authority comes from the bound volume ID and the native broker's
 * handle-based checks; it never returns a host path, arbitrary writable FD or mount.
 * No grant/fence, durable effect witness, or command execution is registered by this module.
 */
export function openVolumeOperator(input: VolumeHostBinding) {
  if (process.platform !== 'linux') return fail('workspace-volume-unavailable');
  if (!safeAbsolute(input.stateDirectory) || !safeAbsolute(input.brokerExecutable)) return fail('workspace-volume-unsafe-path');
  const binding = Object.freeze({ ...input });
  async function invoke(command: string, args: readonly string[]) {
    const broker = start(binding, command, args);
    broker.send();
    try {
      const first = await broker.output.next();
      await check(broker, command !== 'inspect');
      if (!(await broker.output.next()).done) return fail('workspace-volume-protocol');
      return identity(first.value);
    } finally { broker.lines.close(); }
  }
  return Object.freeze({
    create: () => invoke('create', []),
    bind(workspaceId: string) {
      checkId(workspaceId);
      return Object.freeze({
        inspect: () => invoke('inspect', [workspaceId]),
        importLocal(source: string) {
          if (!safeAbsolute(source)) return fail('workspace-volume-unsafe-path');
          return invoke('import', [workspaceId, source]);
        },
        exportLocal(target: string) {
          if (!safeAbsolute(target)) return fail('workspace-volume-unsafe-path');
          return invoke('export', [workspaceId, target]);
        },
        async stageLocalImport(source: string): Promise<StagedVolumeGeneration> {
          if (!safeAbsolute(source)) return fail('workspace-volume-unsafe-path');
          const broker = start(binding, 'stage-import', [workspaceId, source]);
          try {
            const draft = await broker.output.next();
            if (draft.done) await check(broker);
            const stage = identity(draft.value, true);
            if (stage.workspaceId !== workspaceId) return fail('workspace-volume-protocol');
            let closed = false;
            return Object.freeze({
              identity: stage,
              async publish() {
                if (closed) return fail('workspace-volume-stage-closed');
                closed = true;
                broker.send('publish\n');
                try {
                  const last = await broker.output.next();
                  await check(broker, true);
                  if (!(await broker.output.next()).done) return fail('workspace-volume-publication-unknown');
                  const published = identity(last.value);
                  if (published.workspaceId !== stage.workspaceId || published.generation !== stage.generation) {
                    return fail('workspace-volume-publication-unknown');
                  }
                  return published;
                } finally { broker.lines.close(); }
              },
              async abort() {
                if (closed) return fail('workspace-volume-stage-closed');
                closed = true;
                broker.send();
                try {
                  const { code, diagnostic } = await broker.outcome;
                  if (code !== 1 || diagnostic !== 'workspace-volume-stage-aborted') return fail('workspace-volume-broker-failed');
                } finally { broker.lines.close(); }
              },
            });
          } catch (error) {
            broker.kill();
            await broker.outcome;
            broker.lines.close();
            throw error;
          }
        },
      });
    },
  });
}

/** Temporary standalone operator entry; no change to the shared Harness CLI. */
export async function runVolumeOperator(argv: readonly string[]): Promise<VolumeIdentity> {
  const [command, stateArg, stateDirectory, brokerArg, brokerExecutable, workspaceArg, workspaceId, pathArg, path] = argv;
  if (stateArg !== '--state-dir' || !stateDirectory || brokerArg !== '--broker' || !brokerExecutable) {
    return fail('workspace-volume-invalid-command');
  }
  const host = openVolumeOperator({ stateDirectory, brokerExecutable });
  if (command === 'create' && argv.length === 5) return host.create();
  if (workspaceArg !== '--workspace' || !workspaceId) return fail('workspace-volume-invalid-command');
  const volume = host.bind(workspaceId);
  if (command === 'inspect' && argv.length === 7) return volume.inspect();
  if (command === 'import' && argv.length === 9 && pathArg === '--from' && path) return volume.importLocal(path);
  if (command === 'export' && argv.length === 9 && pathArg === '--to' && path) return volume.exportLocal(path);
  return fail('workspace-volume-invalid-command');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runVolumeOperator(process.argv.slice(2)).then(result => {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }, error => {
    const code = error instanceof Error && ERROR.test(error.message) ? error.message : 'workspace-volume-broker-failed';
    process.stderr.write(`${code}\n`);
    process.exitCode = 1;
  });
}
