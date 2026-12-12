import { nextId } from '../contracts/index.js';

export type CuaStatus = { state: 'available' | 'unavailable' | 'blocked-external'; reason: string; epoch?: string; owner?: string };
export type CuaLease = { leaseId: string; owner: string; epoch: string; generation: number };
export type VerifiedWindowBinding = { pid: number; hwnd: string; epoch: string };
export type CuaInput = { kind: string; payload?: unknown };
export type CuaInputSink = (input: CuaInput, lease: CuaLease) => boolean;

/** Small in-process CUA fencing seam. It never performs OS input itself. */
export class CuaOwner {
  private generation = 0;
  private active?: CuaLease;
  private verifiedBinding?: VerifiedWindowBinding;
  private current: CuaStatus = { state: 'unavailable', reason: 'client-window-unavailable' };

  constructor(private readonly sink?: CuaInputSink) {}

  status(): CuaStatus { return { ...this.current }; }

  /** Records a platform-verified binding; it does not grant input ownership. */
  bindVerified(binding: VerifiedWindowBinding): void {
    if (!Number.isInteger(binding.pid) || binding.pid <= 0 || !binding.hwnd || !binding.epoch) throw new Error('cua-binding-invalid');
    this.verifiedBinding = { ...binding };
    this.current = { state: 'unavailable', reason: 'client-window-unavailable', epoch: binding.epoch };
  }

  acquire(owner: string, epoch: string): CuaLease {
    if (!owner || !epoch) throw new Error('cua-identity-required');
    if (!this.verifiedBinding || this.verifiedBinding.epoch !== epoch) throw new Error('client-window-unavailable');
    const lease = { leaseId: nextId('cua'), owner, epoch, generation: ++this.generation };
    this.active = lease;
    this.current = { state: 'available', reason: 'bound', epoch, owner };
    return { ...lease };
  }

  acceptInput(lease: CuaLease, epoch: string, input: CuaInput = { kind: 'input' }): boolean {
    const active = this.active;
    if (!active || this.current.state !== 'available' || active.leaseId !== lease.leaseId
      || active.generation !== lease.generation || active.owner !== lease.owner
      || active.epoch !== lease.epoch || active.epoch !== epoch
      || !this.verifiedBinding || this.verifiedBinding.epoch !== epoch) return false;
    return this.sink ? this.sink(input, { ...active }) : true;
  }

  preempt(owner: string): void {
    this.active = undefined;
    this.generation++;
    this.current = { state: 'unavailable', reason: owner === 'human' ? 'user-preempted' : 'owner-preempted' };
  }

  focusLost(): void {
    this.active = undefined;
    this.verifiedBinding = undefined;
    this.generation++;
    this.current = { state: 'unavailable', reason: 'focus-lost' };
  }

  rebind(epoch: string): CuaLease {
    this.active = undefined;
    if (!this.verifiedBinding || this.verifiedBinding.epoch !== epoch) {
      this.current = { state: 'unavailable', reason: 'client-window-unavailable', epoch };
      throw new Error('client-window-unavailable');
    }
    return this.acquire('agent', epoch);
  }
}
