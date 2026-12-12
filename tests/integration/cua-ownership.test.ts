import { describe, expect, it } from 'vitest';
import { CuaOwner } from '../../src/cua/owner.js';
import { bindWindow, type WindowBinding } from '../../src/cua/window.js';

describe('CUA client-window ownership seam', () => {
  const binding: WindowBinding = { pid: 42, hwnd: '0xabc', epoch: 'body-1' };

  it('is unavailable by default and never sends desktop input', async () => {
    const owner = new CuaOwner();
    expect(owner.status()).toMatchObject({ state: 'unavailable', reason: 'client-window-unavailable' });
    const result = await bindWindow(binding, { platform: 'linux' });
    expect(result).toMatchObject({ state: 'blocked-external', reason: 'windows-required' });
  });

  it('rejects stale epoch and stale lease input after preemption', async () => {
    const owner = new CuaOwner();
    owner.bindVerified({ pid: 42, hwnd: '0xabc', epoch: 'body-1' });
    const lease = owner.acquire('agent', 'body-1');
    expect(owner.acceptInput(lease, 'body-1')).toBe(true);
    owner.preempt('human');
    expect(owner.acceptInput(lease, 'body-1')).toBe(false);
    expect(owner.acceptInput(lease, 'body-2')).toBe(false);
  });

  it('focus loss releases the current lease and requires explicit rebind', () => {
    const owner = new CuaOwner();
    owner.bindVerified({ pid: 42, hwnd: '0xabc', epoch: 'body-1' });
    const lease = owner.acquire('agent', 'body-1');
    owner.focusLost();
    expect(owner.acceptInput(lease, 'body-1')).toBe(false);
    expect(owner.status().reason).toBe('focus-lost');
    expect(() => owner.rebind('body-2')).toThrow('client-window-unavailable');
    owner.bindVerified({ pid: 42, hwnd: '0xdef', epoch: 'body-2' });
    expect(owner.rebind('body-2').epoch).toBe('body-2');
  });

  it('rejects a lease whose epoch disagrees with the active epoch', () => {
    const seen: string[] = [];
    const owner = new CuaOwner((_input, lease) => { seen.push(lease.epoch); return true; });
    owner.bindVerified({ pid: 42, hwnd: '0xabc', epoch: 'body-1' });
    const lease = owner.acquire('agent', 'body-1');
    const forged = { ...lease, epoch: 'stale' };
    expect(owner.acceptInput(forged, 'body-1', { kind: 'stale' })).toBe(false);
    expect(seen).toEqual([]);
  });

  it('requires a fresh verified binding after focus loss before same-epoch rebind', () => {
    const owner = new CuaOwner();
    owner.bindVerified({ pid: 42, hwnd: '0xabc', epoch: 'body-1' });
    owner.acquire('agent', 'body-1');
    owner.focusLost();
    expect(() => owner.rebind('body-1')).toThrow('client-window-unavailable');
    owner.bindVerified({ pid: 42, hwnd: '0xdef', epoch: 'body-1' });
    expect(owner.rebind('body-1').epoch).toBe('body-1');
  });

  it('rejects an async bind that is aborted while platform verification is pending', async () => {
    const controller = new AbortController();
    let release!: (value: boolean) => void;
    const pending = new Promise<boolean>((resolve) => { release = resolve; });
    const owner = new CuaOwner();
    const bindingPromise = bindWindow(
      { pid: 42, hwnd: '0xabc', epoch: 'body-1' },
      { platform: 'win32', bind: async () => pending },
      controller.signal,
      owner,
    );
    controller.abort();
    release(true);
    const binding = await bindingPromise;
    expect(binding.state).toBe('blocked-external');
    expect(owner.status().state).not.toBe('available');
  });

  it('binds the verified window to the owner and rejects late input at the sink', async () => {
    const seen: string[] = [];
    const owner = new CuaOwner((_input, lease) => { seen.push(lease.leaseId); return true; });
    const result = await bindWindow(binding, { platform: 'win32', bind: async () => true }, undefined, owner);
    expect(result.state).toBe('bound');
    const lease = owner.acquire('agent', 'body-1');
    expect(owner.acceptInput(lease, 'body-1', { kind: 'click' })).toBe(true);
    owner.focusLost();
    expect(owner.acceptInput(lease, 'body-1', { kind: 'late' })).toBe(false);
    expect(seen).toEqual([lease.leaseId]);
  });
});
