import { isUtf8 } from 'node:buffer';
import type { VolumeIdentity } from './volume.js';

export interface WorkerAuthorityScope extends VolumeIdentity {
  readonly ownerId: string;
  readonly grantEpoch: number;
}
export interface WorkerLeaseRequest extends WorkerAuthorityScope {
  readonly operationId: string;
  /** Absolute deadline on the host’s monotonic clock, in milliseconds. */
  readonly deadline: number;
}
export const WORKER_FRAME_BYTES = 1024;
const MAX_LEASE_MS = 30_000;
const ID = /^[a-f0-9]{32}$/;
const fail = (message: string): never => { throw new Error(message); };
const validId = (v: unknown) => typeof v === 'string' && v.length === 32 && ID.test(v);
const validNumber = (v: number) => Number.isSafeInteger(v) && v >= 0;
const matches = (a: WorkerAuthorityScope, b: WorkerAuthorityScope | undefined) => b !== undefined &&
  a.ownerId === b.ownerId && a.workspaceId === b.workspaceId && a.generation === b.generation && a.grantEpoch === b.grantEpoch;
const scopeKeys = ['ownerId', 'workspaceId', 'generation', 'grantEpoch'] as const;
const leaseKeys = [...scopeKeys, 'operationId', 'deadline'] as const;
const frameKeys = ['v', ...leaseKeys, 'seq', 'event'] as const;

/** Private host-side authority; never expose the issuer over project stdout or model/API input. */
export function createWorkerLeaseAuthority(host: {
  readonly current: (workspaceId: string) => WorkerAuthorityScope | undefined;
  readonly now: () => number;
}) {
  const current = host.current;
  const now = host.now;
  const states = new WeakMap<object, { issued: WorkerLeaseRequest; state: 'issued' | 'claimed' | 'revoked'; onRevoke?: () => void }>();
  function requireCurrent(req: WorkerLeaseRequest) {
    const at = now();
    if (!Number.isFinite(at) || at < 0 || at >= req.deadline) fail('worker-lease-expired');
    if (!matches(req, current(req.workspaceId))) fail('worker-lease-stale');
    return req.deadline - at;
  }
  return Object.freeze({
    issue(request: WorkerLeaseRequest): WorkerLeaseRequest {
      const { ownerId, workspaceId, generation, grantEpoch, operationId, deadline } = request;
      const issued = Object.freeze({ ownerId, workspaceId, generation, grantEpoch, operationId, deadline });
      if (![ownerId, workspaceId, generation, operationId].every(validId) || !validNumber(grantEpoch) ||
          !validNumber(deadline) || deadline - now() > MAX_LEASE_MS) fail('worker-lease-invalid');
      requireCurrent(issued);
      states.set(issued, { issued, state: 'issued' });
      return issued;
    },
    revoke(lease: object): void {
      const record = states.get(lease);
      if (record && record.state !== 'revoked') {
        record.state = 'revoked';
        const cancel = record.onRevoke;
        delete record.onRevoke;
        cancel?.();
      }
    },
    claim(lease: unknown) {
      const record = typeof lease === 'object' && lease !== null ? states.get(lease) : undefined;
      if (!record || record.state !== 'issued') return fail('worker-lease-invalid');
      record.state = 'claimed';
      const req = record.issued;
      requireCurrent(req);
      let sequence = 0;
      const remainingMs = () => {
        if (record.state !== 'claimed') return fail('worker-lease-invalid');
        return requireCurrent(req);
      };
      return Object.freeze({
        /** The original frozen issuer snapshot; no caller-provided replacement after claim. */
        request: req,
        remainingMs,
        onRevoke(cancel: () => void): () => void {
          remainingMs();
          if (record.onRevoke) return fail('worker-lease-invalid');
          record.onRevoke = cancel;
          return () => { if (record.onRevoke === cancel) delete record.onRevoke; };
        },
        /** Frames from the trusted supervisor channel only; never feed project output here. */
        receive(bytes: Uint8Array): 'ready' | 'stopped' {
          if (record.state !== 'claimed') return fail('worker-lease-invalid');
          requireCurrent(req);
          if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > WORKER_FRAME_BYTES || !isUtf8(bytes)) {
            return fail('worker-frame-invalid');
          }
          const text = Buffer.from(bytes).toString('utf8');
          let parsed: Record<string, unknown>;
          try { parsed = JSON.parse(text) as typeof parsed; } catch { return fail('worker-frame-invalid'); }
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) ||
              Object.keys(parsed).length !== frameKeys.length || !frameKeys.every(key => Object.hasOwn(parsed, key)) ||
              parsed.v !== 1 || !leaseKeys.every(key => parsed[key] === req[key]) || parsed.seq !== sequence ||
              (sequence === 0 ? parsed.event !== 'ready' : sequence === 1 ? parsed.event !== 'stopped' : true)) {
            return fail('worker-frame-invalid');
          }
          // Canonical framing (property order may vary) also excludes duplicate JSON keys.
          if (JSON.stringify(parsed) !== text) return fail('worker-frame-invalid');
          sequence++;
          return sequence === 1 ? 'ready' : 'stopped';
        },
      });
    },
  });
}
export type WorkerLeaseAuthority = ReturnType<typeof createWorkerLeaseAuthority>;
