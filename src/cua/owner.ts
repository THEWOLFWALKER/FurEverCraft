import { nextId } from '../contracts/index.js';

export type CuaStatus = { state: 'available' | 'unavailable' | 'blocked-external'; reason: string; epoch?: string; owner?: string };
export type CuaLease = { leaseId: string; owner: string; epoch: string; generation: number };

/** Small in-process CUA fencing seam. It never performs OS input itself. */
export class CuaOwner {
  private generation = 0;
  private active?: CuaLease;
  private current: CuaStatus = { state: 'unavailable', reason: 'client-window-unavailable' };

  status(): CuaStatus { return { ...this.current }; }

  acquire(owner: string, epoch: string): CuaLease {
    if (!owner || !epoch) throw new Error('cua-identity-required');
    const lease = { leaseId: nextId('cua'), owner, epoch, generation: ++this.generation };
    this.active = lease;
    this.current = { state: 'available', reason: 'bound', epoch, owner };
    return { ...lease };
  }

  acceptInput(lease: CuaLease, epoch: string): boolean {
    const active = this.active;
    return Boolean(active && this.current.state === 'available' && active.leaseId === lease.leaseId
      && active.generation === lease.generation && active.owner === lease.owner && active.epoch === epoch);
  }

  preempt(owner: string): void {
    this.active = undefined;
    this.generation++;
    this.current = { state: 'unavailable', reason: owner === 'human' ? 'user-preempted' : 'owner-preempted' };
  }

  focusLost(): void {
    this.active = undefined;
    this.generation++;
    this.current = { state: 'unavailable', reason: 'focus-lost' };
  }

  rebind(epoch: string): CuaLease {
    this.active = undefined;
    return this.acquire('agent', epoch);
  }
}
