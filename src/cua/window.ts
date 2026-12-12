export type WindowBinding = { pid: number; hwnd: string; epoch: string };
export type WindowBindResult =
  | { state: 'bound'; binding: WindowBinding }
  | { state: 'blocked-external'; reason: 'windows-required' | 'client-window-unavailable' };

import type { CuaOwner } from './owner.js';

export type WindowPlatform = { platform?: string; bind?: (binding: WindowBinding, signal?: AbortSignal) => Promise<boolean> };

/** Client-window binding seam. Real Windows helper integration is external-gated. */
export async function bindWindow(binding: WindowBinding, platform: WindowPlatform = {}, signal?: AbortSignal, owner?: CuaOwner): Promise<WindowBindResult> {
  if (!Number.isInteger(binding.pid) || binding.pid <= 0 || !binding.hwnd || !binding.epoch) {
    return { state: 'blocked-external', reason: 'client-window-unavailable' };
  }
  if (platform.platform && platform.platform !== 'win32') return { state: 'blocked-external', reason: 'windows-required' };
  if (!platform.bind) return { state: 'blocked-external', reason: 'client-window-unavailable' };
  if (signal?.aborted) return { state: 'blocked-external', reason: 'client-window-unavailable' };
  const bound = await platform.bind(binding, signal);
  if (signal?.aborted) return { state: 'blocked-external', reason: 'client-window-unavailable' };
  if (!bound) return { state: 'blocked-external', reason: 'client-window-unavailable' };
  const verified = { ...binding };
  owner?.bindVerified(verified);
  return { state: 'bound', binding: verified };
}
