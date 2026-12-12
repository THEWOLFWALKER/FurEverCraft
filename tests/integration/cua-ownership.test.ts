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
    const lease = owner.acquire('agent', 'body-1');
    expect(owner.acceptInput(lease, 'body-1')).toBe(true);
    owner.preempt('human');
    expect(owner.acceptInput(lease, 'body-1')).toBe(false);
    expect(owner.acceptInput(lease, 'body-2')).toBe(false);
  });

  it('focus loss releases the current lease and requires explicit rebind', () => {
    const owner = new CuaOwner();
    const lease = owner.acquire('agent', 'body-1');
    owner.focusLost();
    expect(owner.acceptInput(lease, 'body-1')).toBe(false);
    expect(owner.status().reason).toBe('focus-lost');
    expect(owner.rebind('body-2').epoch).toBe('body-2');
  });
});
