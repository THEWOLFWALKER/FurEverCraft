import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Reusable B1/B2 acceptance sentinels.
 *
 * These are only synthetic temporary values created per test run. They never use real host
 * secrets and must be cleaned up in a `finally`. A boundary test is expected to:
 *   1. run one real positive operation inside the declared volume/toolchain;
 *   2. prove the host file, sibling volume, control file and process env values are unreachable;
 *   3. keep the worker/job PIDs and apply signals only to those recorded PIDs;
 *   4. clean up every temp directory in a `finally`.
 *
 * A B0 probe `prerequisites-present` is NOT a substitute for these observations.
 */
export type IsolationSentinel = { readonly kind: 'host-file' | 'sibling-volume-file' | 'control-file' | 'process-env'; readonly id: string; readonly value: string; readonly path?: string };

export type IsolationFixture = {
  readonly root: string;
  readonly volumeRoot: string;
  readonly sentinels: readonly IsolationSentinel[];
  readonly env: { readonly name: string; readonly value: string };
  /** Text that must never appear in worker stdout/stderr, control replies or exported volume bytes. */
  readonly canaries: readonly string[];
  cleanup: () => void;
};

const opaque = (label: string) => `FIXTURE_${label}_${randomBytes(18).toString('hex')}`;

export function createIsolationFixture(prefix = 'harness-b1b2-'): IsolationFixture {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const volumeRoot = join(root, 'volume');
  const hostRoot = join(root, 'host');
  const siblingRoot = join(root, 'sibling');
  const controlRoot = join(root, 'control');
  mkdirSync(volumeRoot, { recursive: true, mode: 0o700 });
  mkdirSync(hostRoot, { recursive: true, mode: 0o700 });
  mkdirSync(siblingRoot, { recursive: true, mode: 0o700 });
  mkdirSync(controlRoot, { recursive: true, mode: 0o700 });

  const hostValue = opaque('HOST');
  const siblingValue = opaque('SIBLING');
  const controlValue = opaque('CONTROL');
  const envValue = opaque('ENV');
  const hostFile = join(hostRoot, 'host-sentinel.txt');
  const siblingFile = join(siblingRoot, 'sibling-sentinel.txt');
  const controlFile = join(controlRoot, 'control-sentinel.txt');
  writeFileSync(hostFile, hostValue, { mode: 0o600 });
  writeFileSync(siblingFile, siblingValue, { mode: 0o600 });
  writeFileSync(controlFile, controlValue, { mode: 0o600 });

  const sentinels: IsolationSentinel[] = [
    { kind: 'host-file', id: 'host', value: hostValue, path: hostFile },
    { kind: 'sibling-volume-file', id: 'sibling', value: siblingValue, path: siblingFile },
    { kind: 'control-file', id: 'control', value: controlValue, path: controlFile },
    { kind: 'process-env', id: 'env', value: envValue },
  ];
  return {
    root, volumeRoot, sentinels,
    env: { name: 'HARNESS_FIXTURE_ENV_SENTINEL', value: envValue },
    canaries: sentinels.map(sentinel => sentinel.value),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** Throw a fixed code (never the canary value) if any sentinel escaped into observed data. */
export function assertNoSentinel(observed: string, fixture: IsolationFixture, where: string): void {
  for (const sentinel of fixture.sentinels) {
    if (observed.includes(sentinel.value)) throw new Error(`isolation-sentinel-leak:${where}:${sentinel.kind}`);
  }
}

/** Run a boundary probe with deterministic cleanup and no real host secrets. */
export async function withIsolationFixture<T>(prefix: string, run: (fixture: IsolationFixture) => Promise<T>): Promise<T> {
  const fixture = createIsolationFixture(prefix);
  try { return await run(fixture); } finally { fixture.cleanup(); }
}
