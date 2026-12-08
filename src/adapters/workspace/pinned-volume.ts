import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import type { Readable } from 'node:stream';
import type { WorkerLeaseAuthority } from './broker-protocol.js';
import type { VolumeHostBinding, VolumeIdentity } from './volume.js';

const ID = /^[a-f0-9]{32}$/;
const DIAGNOSTIC = /^workspace-volume-[a-z-]{1,55}$/;
const fail = (reason: string): never => { throw new Error(reason); };
const absolute = (v: string) => typeof v === 'string' && isAbsolute(v) && !v.includes('\0') && Buffer.byteLength(v) < 4096;
const relative = (v: string) => {
  if (typeof v !== 'string' || v.includes('\0') || Buffer.byteLength(v) >= 4096 || Buffer.from(v).toString() !== v) return false;
  const parts = v.split('/');
  return parts.length <= 16 && parts.every(p => p && p !== '.' && p !== '..' && Buffer.byteLength(p) <= 255);
};
export interface PinnedVolumeRead {
  readonly identity: VolumeIdentity;
  /** One request, at most 64 KiB; the lease is rechecked before handing bytes back. */
  read(): Promise<Buffer>;
  /** Releases the native lease, waiting for its process to exit. Safe to call repeatedly. */
  close(): Promise<void>;
}

/** Host composition only. No path/FD or pin factory goes into model schemas or remote APIs. */
export function createPinnedVolumeReader(host: VolumeHostBinding, authority: WorkerLeaseAuthority) {
  if (process.platform !== 'linux') return fail('workspace-volume-unavailable');
  const { brokerExecutable, stateDirectory } = host;
  if (!absolute(brokerExecutable) || !absolute(stateDirectory)) return fail('workspace-volume-unsafe-path');
  const claim = authority.claim;
  return Object.freeze({
    bind(workspaceId: string) {
      if (typeof workspaceId !== 'string' || workspaceId.length !== 32 || !ID.test(workspaceId)) return fail('workspace-volume-invalid-id');
      return Object.freeze({
        async open(lease: unknown, filename: string): Promise<PinnedVolumeRead> {
          const active = claim(lease);
          const { generation } = active.request;
          if (active.request.workspaceId !== workspaceId) return fail('worker-lease-stale');
          if (!relative(filename)) return fail('workspace-volume-unsafe-path');
          const duration = Math.min(30_000, Math.floor(active.remainingMs()));
          if (duration < 1) return fail('worker-lease-expired');
          const child = spawn(brokerExecutable, ['pin-read', stateDirectory, workspaceId, generation, filename, String(duration)], {
            cwd: '/', shell: false, env: {}, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
          });
          const identity = Object.freeze({ workspaceId, generation });
          const expected = JSON.stringify({ state: 'pinned', ...identity }) + '\n';
          let control = '', diagnostic = '', bytes = 0;
          let state: 'opening' | 'pinned' | 'reading' | 'closed' = 'opening';
          let invalid = false, expired = false, spawnFailed = false;
          const chunks: Buffer[] = [];
          const kill = () => { child.kill('SIGKILL'); };
          const protocol = () => { invalid = true; kill(); };
          let ready!: () => void;
          const waiting = new Promise<void>(resolve => { ready = resolve; });
          child.on('error', () => { spawnFailed = true; });
          child.stdin.on('error', () => {});
          child.stdout.on('data', (chunk: Buffer) => {
            if (control.length + chunk.length > expected.length) return protocol();
            control += chunk.toString('latin1');
            if (!expected.startsWith(control)) return protocol();
            if (control === expected) ready();
          });
          child.stderr.on('data', (chunk: Buffer) => {
            if (diagnostic.length + chunk.length > 128) return protocol();
            diagnostic += chunk.toString('latin1');
          });
          const data = child.stdio[3] as Readable;
          data.on('error', protocol);
          data.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (state !== 'reading' || bytes > 65536) return protocol();
            chunks.push(chunk);
          });
          const timer = setTimeout(() => { expired = true; kill(); }, duration);
          let detach: (() => void) | undefined;
          const outcome = new Promise<number | null>(resolve => child.once('close', code => {
            clearTimeout(timer);
            detach?.();
            resolve(code);
          }));
          const check = (code: number | null, requireSuccess: boolean) => {
            active.remainingMs();
            if (expired) fail('worker-lease-expired');
            if (invalid) fail('workspace-volume-protocol');
            if (spawnFailed) fail('workspace-volume-unavailable');
            if (requireSuccess && code !== 0) {
              const error = diagnostic.trim();
              fail(DIAGNOSTIC.test(error) ? error : 'workspace-volume-broker-failed');
            }
          };
          try {
            detach = active.onRevoke(kill);
            const result = await Promise.race([waiting.then(() => 'ready' as const), outcome]);
            check(result === 'ready' ? null : result, result !== 'ready');
            if (result !== 'ready' || control !== expected) return fail('workspace-volume-protocol');
            state = 'pinned';
            return Object.freeze({
              identity,
              async read() {
                if (state !== 'pinned') return fail('workspace-volume-pin-closed');
                state = 'reading';
                let result: Buffer;
                try {
                  check(null, false);
                  child.stdin.end('r');
                  check(await outcome, true);
                  if (state !== 'reading') return fail('workspace-volume-pin-closed');
                  result = Buffer.concat(chunks, bytes);
                } catch (error) {
                  kill();
                  await outcome;
                  throw error;
                } finally {
                  state = 'closed';
                  chunks.length = 0;
                }
                return result;
              },
              async close() {
                state = 'closed';
                kill();
                await outcome;
                chunks.length = 0;
              },
            });
          } catch (error) {
            state = 'closed';
            kill();
            await outcome;
            throw error;
          }
        },
      });
    },
  });
}
