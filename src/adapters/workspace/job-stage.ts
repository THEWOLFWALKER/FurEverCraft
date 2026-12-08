import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, rmdirSync, rmSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import type { WorkerLeaseAuthority } from './broker-protocol.js';
import type { VolumeHostBinding, VolumeIdentity } from './volume.js';

const MAX_ENTRIES = 1024;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ACTIVE = 8;
const ID = /^[a-f0-9]{32}$/;
const fail = (code: string): never => { throw new Error(code); };
const flag = constants.O_NOFOLLOW;
const mode = (n: number) => n & 0o7777;

/** Never forward exceptions from the host authority's clock, scope lookup, or callbacks. */
function authorize<T>(call: () => T): T {
  try { return call(); }
  catch (error) {
    let code = 'worker-stage-authority-unavailable';
    try {
      const message: unknown = error instanceof Error ? error.message : undefined;
      if (message === 'worker-lease-invalid' || message === 'worker-lease-stale' || message === 'worker-lease-expired') code = message;
    } catch { /* Even a thrown object with an accessor is untrusted diagnostic data. */ }
    return fail(code);
  }
}

function components(path: string) {
  if (typeof path !== 'string' || path.includes('\0') || Buffer.byteLength(path) >= 4096 || Buffer.from(path).toString() !== path) {
    return fail('worker-stage-unsafe-path');
  }
  const parts = path.split('/');
  if (parts.length > 16 || parts.some(p => !p || p === '.' || p === '..' || Buffer.byteLength(p) > 255)) return fail('worker-stage-unsafe-path');
  return parts;
}
function absolute(path: string) {
  if (typeof path !== 'string' || !isAbsolute(path)) return fail('worker-stage-unavailable');
  components(path.slice(1));
  return path;
}
function under(child: string, parent: string) {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel));
}
function checkScratch(path: string) {
  const uid = process.geteuid?.();
  if (uid === undefined) return fail('worker-stage-unavailable');
  let here = '/';
  // No low-trust ancestor can rename a validated descendant (except root-owned sticky parents,
  // where removing the following root/host-owned entry is kernel-protected).
  for (const part of ['', ...path.slice(1).split('/')]) {
    here = join(here, part);
    const st = lstatSync(here);
    if (!st.isDirectory() || (st.uid !== 0 && st.uid !== uid) ||
        ((st.mode & 0o022) && !(st.uid === 0 && (st.mode & 0o1000))) ||
        (here === path && (st.uid !== uid || mode(st.mode) !== 0o700))) return fail('worker-stage-unavailable');
  }
  if (statfsSync(path).type !== 0xef53) return fail('worker-stage-unavailable');
  return lstatSync(path);
}

function readRegular(path: string, size: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | flag);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid?.() || stat.size !== size) return fail('worker-stage-io');
    const data = Buffer.allocUnsafe(size);
    for (let offset = 0; offset < size;) {
      const count = readSync(fd, data, offset, size - offset, offset);
      if (!count) return fail('worker-stage-io');
      offset += count;
    }
    if (fstatSync(fd).size !== size) return fail('worker-stage-io');
    return data;
  } finally { closeSync(fd); }
}

type Entry = Readonly<{ type: 'directory' } | { type: 'file'; size: number; sha256: string; executable: boolean }>;
type Change = Readonly<{ path: string; kind: 'added' | 'modified' | 'removed'; before?: Entry; after?: Entry }>;
function manifest(root: string) {
  const entries = new Map<string, Entry>();
  let size = 0;
  const uid = process.geteuid?.();
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.uid !== uid || mode(rootStat.mode) !== 0o700) fail('worker-stage-io');
  function walk(dir: string, prefix: string) {
    for (const raw of readdirSync(dir, { encoding: 'buffer' })) {
      const name = raw.toString();
      if (!Buffer.from(name).equals(raw)) return fail('worker-stage-unsafe-path');
      const path = prefix + name;
      components(path);
      if (entries.size >= MAX_ENTRIES) return fail('worker-stage-quota');
      const full = join(dir, name);
      const stat = lstatSync(full);
      if (stat.uid !== uid || stat.dev !== rootStat.dev) return fail('worker-stage-io');
      if (stat.isDirectory() && mode(stat.mode) === 0o700) {
        entries.set(path, Object.freeze({ type: 'directory' }));
        walk(full, path + '/');
      } else if (stat.isFile() && stat.nlink === 1 && [0o600, 0o700].includes(mode(stat.mode))) {
        size += stat.size;
        if (size > MAX_BYTES) return fail('worker-stage-quota');
        const data = readRegular(full, stat.size);
        entries.set(path, Object.freeze({ type: 'file', size: data.length, executable: Boolean(stat.mode & 0o100),
          sha256: createHash('sha256').update(data).digest('hex') }));
      } else return fail('worker-stage-io');
    }
  }
  walk(root, '');
  return { entries, size };
}

/** Only the fixed, trusted B1 broker is launched, never stage bytes. */
function snapshot(host: VolumeHostBinding, base: VolumeIdentity, target: string) {
  const child = spawn(host.brokerExecutable, ['job-snapshot', host.stateDirectory, base.workspaceId, target, base.generation],
    { cwd: '/', shell: false, env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
  const kill = () => { child.kill('SIGKILL'); };
  let out = '', diagnostic = '', bad = false;
  const bounded = (chunk: Buffer, stdout: boolean) => {
    const text = (stdout ? out : diagnostic) + chunk.toString('latin1');
    if (text.length > 256) { bad = true; kill(); return; }
    if (stdout) out = text; else diagnostic = text;
  };
  child.stdout.on('data', chunk => bounded(chunk, true));
  child.stderr.on('data', chunk => bounded(chunk, false));
  child.on('error', () => { bad = true; });
  const done = new Promise<void>((resolve, reject) => child.once('close', code => {
    if (!bad && code === 0 && out === JSON.stringify(base) + '\n' && !diagnostic) return resolve();
    const reason = diagnostic.trim();
    reject(new Error(reason === 'workspace-volume-pin-stale' ? 'worker-stage-stale' :
      reason === 'workspace-volume-quota' ? 'worker-stage-quota' : reason === 'workspace-volume-busy' ? 'worker-stage-busy' : 'worker-stage-io'));
  }));
  return { kill, done };
}

/** Trusted single-process data bridge only. Scratch has no external writers, renderer or worker mounts. */
export function createJobStageBridge(binding: VolumeHostBinding & { readonly scratchDirectory: string }, authority: WorkerLeaseAuthority) {
  const host = { brokerExecutable: absolute(binding.brokerExecutable), stateDirectory: absolute(binding.stateDirectory) };
  const scratch = absolute(binding.scratchDirectory);
  if (process.platform !== 'linux' || under(host.stateDirectory, scratch) || under(scratch, host.stateDirectory) ||
      under(host.brokerExecutable, scratch)) return fail('worker-stage-unavailable');
  let live = 0;
  return Object.freeze({
    bind(workspaceId: string) {
      if (typeof workspaceId !== 'string' || workspaceId.length !== 32 || !ID.test(workspaceId)) return fail('worker-stage-invalid-id');
      return Object.freeze({
        async prepare(lease: unknown) {
          const active = authorize(() => authority.claim(lease));
          const { request } = active;
          const remainingMs = () => authorize(() => active.remainingMs());
          if (request.workspaceId !== workspaceId) return fail('worker-lease-stale');
          const base = Object.freeze({ workspaceId, generation: request.generation });
          const duration = Math.floor(remainingMs());
          if (duration < 1) return fail('worker-lease-expired');
          if (live >= MAX_ACTIVE) return fail('worker-stage-quota');
          let job: string;
          let scratchStat: ReturnType<typeof checkScratch>, jobStat: ReturnType<typeof lstatSync>;
          try {
            scratchStat = checkScratch(scratch);
            job = mkdtempSync(join(scratch, 'job-'));
            jobStat = lstatSync(job);
          }
          catch { return fail('worker-stage-unavailable'); }
          live++;
          const tree = join(job, 'tree');
          let state: 'open' | 'closed' = 'open';
          let interrupted: string | undefined;
          let child: ReturnType<typeof snapshot> | undefined;
          let detached: (() => void) | undefined;
          let closing: Promise<void> | undefined;
          const ownJob = () => {
            const parent = checkScratch(scratch), found = lstatSync(job);
            return parent.dev === scratchStat.dev && parent.ino === scratchStat.ino &&
              found.isDirectory() && found.dev === jobStat.dev && found.ino === jobStat.ino && mode(found.mode) === 0o700;
          };
          const close = () => {
            state = 'closed';
            clearTimeout(timer);
            return closing ??= (async () => {
              const unsubscribe = detached;
              detached = undefined;
              try { if (unsubscribe) authorize(unsubscribe); }
              finally {
                if (child) { child.kill(); await child.done.catch(() => {}); }
                // Fail closed if the operator replaced the private scratch or this job directory.
                try {
                  if (!ownJob()) return fail('worker-stage-cleanup-failed');
                  rmSync(job, { recursive: true, force: true });
                  live--;
                } catch { fail('worker-stage-cleanup-failed'); } // Keep slot charged on unknown cleanup.
              }
            })();
          };
          const cancel = (code: string) => { interrupted = code; void close().catch(() => {}); };
          const timer = setTimeout(() => cancel('worker-lease-expired'), duration);
          const check = () => {
            if (interrupted) return fail(interrupted);
            if (state !== 'open') return fail('worker-stage-closed');
            remainingMs();
            try { if (ownJob()) return; }
            catch { /* Internal filesystem errors must not disclose the job directory. */ }
            return fail('worker-stage-io');
          };
          try {
            detached = authorize(() => active.onRevoke(() => cancel('worker-lease-invalid')));
            child = snapshot(host, base, tree);
            await child.done;
            child = undefined;
            check();
            const treeStat = lstatSync(tree);
            const checkTree = () => {
              const found = lstatSync(tree);
              if (!found.isDirectory() || found.dev !== treeStat.dev || found.ino !== treeStat.ino || mode(found.mode) !== 0o700) return fail('worker-stage-io');
            };
            const initial = manifest(tree);
            check();
            let current = initial;
            let writeQueued = false;
            let finishing = false;
            // Yield before touching the disk so a just-enqueued operation cannot outrun revoke/close.
            // Each synchronous data operation is serialized by the host JS thread. No caller runs in it.
            async function operate<T>(perform: () => T, terminal = false): Promise<T> {
              if (state !== 'open' || (finishing && !terminal)) return fail('worker-stage-closed');
              await Promise.resolve();
              try {
                check();
                const result = perform();
                check();
                return result;
              } catch (error) {
                const code = error instanceof Error && /^worker-(stage|lease)-[a-z-]+$/.test(error.message) ? error.message : 'worker-stage-io';
                if (!['worker-stage-quota', 'worker-stage-unsafe-path', 'worker-stage-not-file', 'worker-stage-not-empty'].includes(code)) await close();
                return fail(code);
              }
            }
            function verify(path: string) {
              const parts = components(path);
              checkTree();
              let dir = tree;
              for (const component of parts.slice(0, -1)) {
                dir = join(dir, component);
                const st = lstatSync(dir);
                if (!st.isDirectory() || st.uid !== process.geteuid?.() || st.dev !== treeStat.dev || mode(st.mode) !== 0o700) return fail('worker-stage-io');
              }
              return join(tree, path);
            }
            function parents(path: string) {
              const split = path.lastIndexOf('/');
              if (split !== -1 && current.entries.get(path.slice(0, split))?.type !== 'directory') return fail('worker-stage-io');
            }
            return Object.freeze({
              identity: base,
              async list() { return operate(() => {
                checkTree();
                return Object.freeze([...current.entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
                  .map(([path, entry]) => Object.freeze({ path, ...entry })));
              }); },
              async read(path: string) { return operate(() => {
                const dest = verify(path);
                const entry = current.entries.get(path);
                if (entry?.type !== 'file') return fail('worker-stage-not-file');
                return readRegular(dest, entry.size);
              }); },
              async write(path: string, bytes: Uint8Array) {
                // One retained write payload per stage. Native file operations only run after the lease recheck.
                if (state !== 'open' || finishing) return fail('worker-stage-closed');
                if (writeQueued) return fail('worker-stage-busy');
                if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_BYTES) return fail('worker-stage-quota');
                const data = Buffer.from(bytes);
                writeQueued = true;
                try { return await operate(() => {
                  const dest = verify(path);
                  const entry = current.entries.get(path);
                  if (entry?.type === 'directory') return fail('worker-stage-not-file');
                  if ((!entry && current.entries.size >= MAX_ENTRIES) || current.size - (entry?.size ?? 0) + data.length > MAX_BYTES) return fail('worker-stage-quota');
                  parents(path);
                  const fd = openSync(dest, constants.O_WRONLY | flag | constants.O_NONBLOCK |
                    (entry ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600);
                  try {
                    const stat = fstatSync(fd);
                    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid?.() || stat.size !== (entry?.size ?? 0)) return fail('worker-stage-io');
                    ftruncateSync(fd, 0);
                    writeFileSync(fd, data);
                  } finally { closeSync(fd); }
                  current = manifest(tree);
                }); } finally { writeQueued = false; }
              },
              async mkdir(path: string) { return operate(() => {
                const dest = verify(path);
                if (current.entries.size >= MAX_ENTRIES) return fail('worker-stage-quota');
                parents(path);
                mkdirSync(dest, { mode: 0o700 });
                current = manifest(tree);
              }); },
              async remove(path: string) { return operate(() => {
                const dest = verify(path);
                const entry = current.entries.get(path);
                if (!entry) return fail('worker-stage-not-file');
                if (entry.type === 'directory') {
                  if ([...current.entries.keys()].some(name => name.startsWith(path + '/'))) return fail('worker-stage-not-empty');
                  rmdirSync(dest);
                } else unlinkSync(dest);
                current = manifest(tree);
              }); },
              async finish() {
                if (state !== 'open' || finishing) return fail('worker-stage-closed');
                finishing = true;
                try {
                  const diff = await operate(() => {
                    const changes: Change[] = [];
                    checkTree();
                    const final = manifest(tree);
                    for (const path of [...new Set([...initial.entries.keys(), ...final.entries.keys()])].sort()) {
                      const before = initial.entries.get(path), after = final.entries.get(path);
                      if (JSON.stringify(before) === JSON.stringify(after)) continue;
                      changes.push(Object.freeze({ path, kind: before ? after ? 'modified' : 'removed' : 'added',
                        ...(before ? { before } : {}), ...(after ? { after } : {}) }));
                    }
                    return Object.freeze({ status: 'pending-verification' as const, base, operationId: request.operationId,
                      changes: Object.freeze(changes) });
                  }, true);
                  check();
                  await close();
                  if (interrupted) return fail(interrupted);
                  remainingMs();
                  return diff;
                } catch (error) { await close(); throw error; }
              },
              close,
            });
          } catch (error) {
            await close();
            if (interrupted) return fail(interrupted);
            remainingMs();
            return fail(error instanceof Error && /^worker-stage-[a-z-]+$/.test(error.message) ? error.message : 'worker-stage-io');
          }
        },
      });
    },
  });
}
