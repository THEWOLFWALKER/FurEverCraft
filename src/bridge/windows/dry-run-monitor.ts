import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ProfileConfig } from '../../config/profile.js';
import { loadAdapterManifest } from '../adapter/manifest.js';
import type { HelperMonitor } from '../service/orchestrator.js';
import { JsonlHelperTransport, WindowsHelperDriver } from './driver.js';

function pinnedScript(scriptPath: string): string {
  const script = 'native/windows/FurEverCraft.Helper.ps1';
  const core = 'native/windows/FurEverCraft.Helper.Core.cs';
  if (realpathSync(scriptPath) !== resolve(script)) throw new Error('helper-path-not-pinned');
  const manifest = loadAdapterManifest('configs/adapters/target-26.3.candidate.json');
  for (const path of [script, core]) {
    if (realpathSync(path) !== resolve(path)) throw new Error('helper-artifact-symlink');
    const expected = manifest.artifacts.find(entry => entry.role === 'native' && entry.path === path);
    const data = readFileSync(path);
    if (!expected || data.byteLength !== expected.bytes || createHash('sha256').update(data).digest('hex') !== expected.sha256) {
      throw new Error('helper-artifact-integrity-failed');
    }
  }
  return resolve(script);
}

/** Owns the native helper subprocess for diagnostics. The transport is always launched with
 * -DryRun. The driver and native command surface stay private to this monitor. */
export function createWindowsDryRunMonitor(config: NonNullable<ProfileConfig['windowsHelper']>): HelperMonitor {
  if (!config.dryRun) throw new Error('client-input-calibration-unavailable');
  if (config.heartbeatIntervalMs < 100 || config.heartbeatIntervalMs > 1000) throw new Error('invalid-helper-heartbeat-interval');
  let state = process.platform === 'win32' ? 'idle' : 'windows-required';
  let driver: WindowsHelperDriver | undefined;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  let stopping = false;
  let processFailed = false;
  const listeners = new Set<(reason: string) => void>();
  const fail = (reason: string) => {
    if (stopping || state === 'failed') return;
    processFailed = true;
    state = 'failed';
    for (const listener of listeners) listener(reason);
  };
  function pulse(current: WindowsHelperDriver) {
    heartbeat = setTimeout(() => {
      if (stopping || state !== 'running') return;
      void current.heartbeat().then(() => { if (!stopping && state === 'running') pulse(current); }, () => fail('helper-dry-run-heartbeat-failed'));
    }, config.heartbeatIntervalMs);
    heartbeat.unref();
  }
  return {
    async start() {
      if (state !== 'idle' || stopping) return;
      const path = pinnedScript(config.scriptPath);
      const transport = JsonlHelperTransport.start(path, true, { requestTimeoutMs: 10_000 });
      const current = driver = new WindowsHelperDriver(transport, true, undefined, config.heartbeatIntervalMs, { requestTimeoutMs: 10_000 });
      current.onExit(fail);
      const proof = await current.probe() as { supported?: boolean; dryRun?: boolean; sendInputCalls?: number };
      if (proof.supported !== true || proof.dryRun !== true || proof.sendInputCalls !== 0) throw new Error('helper-dry-run-proof-invalid');
      if (stopping || processFailed) return;
      state = 'running';
      pulse(current);
    },
    state: () => ({ state, mode: 'dry-run', controlEligible: false }),
    onExit(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async releaseOwnedInputs() {
      // With no subprocess, this monitor could not have acquired any input.
      return driver ? driver.releaseOwnedInputs() : { released: true };
    },
    async shutdown() {
      stopping = true;
      clearTimeout(heartbeat);
      await driver?.shutdown();
      state = 'stopped';
    },
    forceStop() { stopping = true; clearTimeout(heartbeat); driver?.forceStop(); },
  };
}
