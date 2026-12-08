import { describe, expect, it } from 'vitest';
import { createWorkerLeaseAuthority } from '../../src/adapters/workspace/broker-protocol.js';
import { createLinuxWorkerAdmission } from '../../src/adapters/workspace/linux-worker.js';

const id = (char: string) => char.repeat(32);
const scope = { ownerId: id('a'), workspaceId: id('b'), generation: id('c'), grantEpoch: 4 };
const request = { ...scope, operationId: id('d'), deadline: 1200 };

describe('B2 host-only lease and control protocol', () => {
  it('requires host issuance and current owner, epoch and generation', () => {
    let current = scope;
    const auth = createWorkerLeaseAuthority({ current: () => current, now: () => 1000 });
    expect(() => auth.claim({ ...request })).toThrow('worker-lease-invalid');
    expect(() => auth.issue({ ...request, ownerId: id('e') })).toThrow('worker-lease-stale');
    const lease = auth.issue(request);
    current = { ...scope, generation: id('e') };
    expect(() => auth.claim(lease)).toThrow('worker-lease-stale');
    expect(() => auth.claim(lease)).toThrow('worker-lease-invalid');
  });

  it('binds fixed frames, rejects replay and extra fields, and checks lifetime and revocation', () => {
    let now = 1000;
    const auth = createWorkerLeaseAuthority({ current: () => scope, now: () => now });
    const lease = auth.issue(request);
    const control = auth.claim(lease);
    expect(() => auth.claim(lease)).toThrow('worker-lease-invalid');
    const frame = { v: 1, ...request, seq: 0, event: 'ready' };
    expect(() => control.receive(Buffer.alloc(1025))).toThrow('worker-frame-invalid');
    const wire = (value: object) => Buffer.from(JSON.stringify(value));
    expect(() => control.receive(wire({ ...frame, path: '/does-not-belong' }))).toThrow('worker-frame-invalid');
    expect(() => control.receive(wire({ ...frame, grantEpoch: 3 }))).toThrow('worker-frame-invalid');
    expect(control.receive(wire(frame))).toBe('ready');
    expect(() => control.receive(wire(frame))).toThrow('worker-frame-invalid');
    now = request.deadline;
    expect(() => control.receive(wire({ ...frame, seq: 1, event: 'stopped' }))).toThrow('worker-lease-expired');
    now = 1000;
    const second = auth.issue({ ...request, operationId: id('e') });
    auth.revoke(second);
    expect(() => auth.claim(second)).toThrow('worker-lease-invalid');
  });

  it('refuses before any project dispatch even if host reports cgroup prerequisites', () => {
    for (const cgroup of [false, true]) {
      const auth = createWorkerLeaseAuthority({ current: () => scope, now: () => 1000 });
      const admission = createLinuxWorkerAdmission(auth, { delegatedCgroupConfigured: cgroup });
      expect(admission.admit(auth.issue(request))).toEqual({ status: 'isolation-backend-unavailable',
        reason: cgroup ? 'qualified-worker-not-wired' : 'delegated-cgroup-not-configured', projectSpawned: false });
      expect(Object.keys(admission)).toEqual(['admit']);
    }
  });
});
