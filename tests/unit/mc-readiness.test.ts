import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it('runs an offline Minecraft capability query and rejects claims supplied as arguments', () => {
  const entry = resolve('dist/bridge/minecraft/readiness.js');
  const run = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8', timeout: 5000 });
  const report = run();
  expect(report.stdout, report.stderr).not.toBe('');
  expect(report.status).toBe(0);
  expect(report.stderr).toBe('');
  expect(JSON.parse(report.stdout)).toMatchObject({
    expected: { release: '26.3', protocolVersion: 777, dataVersion: 5023 },
    actual: { state: 'unknown', reason: 'no-candidate-session' },
    codec: { live: 'unavailable' },
    candidate: { state: 'disabled', freshness: 'unknown' },
    observation: { pose: 'unknown', inventory: 'unknown', world: 'unknown', ui: 'unknown' },
    effect: { state: 'unavailable', controlEligible: false },
  });
  const rejected = run('--verified=secret-attestation');
  expect(rejected.status).toBe(2);
  expect(rejected.stdout).toBe('');
  expect(rejected.stderr).toBe('minecraft-readiness-takes-no-arguments\n');
});
