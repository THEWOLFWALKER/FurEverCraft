import type { WorkerLeaseAuthority } from './broker-protocol.js';

/** Admission-only: not a backend and not an exec registry. The canary is a separate operator binary. */
export function createLinuxWorkerAdmission(authority: WorkerLeaseAuthority, host: {
  readonly delegatedCgroupConfigured: boolean;
}) {
  const claim = authority.claim;
  const configured = host.delegatedCgroupConfigured === true;
  return Object.freeze({
    admit(lease: unknown) {
      claim(lease);
      return Object.freeze({ status: 'isolation-backend-unavailable',
        reason: configured ? 'qualified-worker-not-wired' : 'delegated-cgroup-not-configured', projectSpawned: false } as const);
    },
  });
}
