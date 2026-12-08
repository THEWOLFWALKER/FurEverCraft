/**
 * B0 capability probe for the future Linux isolation backend.
 *
 * This module only reads an operator-provided, trusted host declaration and turns it into a
 * bounded capability report. It does not spawn any process, import a project, open a socket,
 * install/download anything, modify the host, or register an exec tool.
 *
 * A declaration is *dependency evidence*, not isolation proof:
 *   - `prerequisites-present` means the trusted file declares every required primitive;
 *   - `proof` stays `none` and G1/G2 stay `not-run` until an independent boundary suite runs;
 *   - `exec` stays unavailable/unregistered even when prerequisites are present.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { parse as parsePath, resolve } from 'node:path';
import { z } from 'zod';

export const ISOLATION_UNAVAILABLE_REASON = 'isolation-backend-unavailable' as const;

export const ISOLATION_CHECK_IDS = [
  'platform-linux',
  'trusted-host-config',
  'isolation',
  'read-only-toolchain',
  'closed-communication',
  'resource-limits',
  'whole-tree-reclamation',
] as const;

export type IsolationCheckId = (typeof ISOLATION_CHECK_IDS)[number];

export type IsolationCheck = {
  readonly id: IsolationCheckId;
  readonly ok: boolean;
  readonly evidence: 'trusted-declaration' | 'missing';
};

export type IsolationCapability = {
  readonly probeVersion: 1;
  readonly status: 'unavailable' | 'prerequisites-present';
  readonly reason: typeof ISOLATION_UNAVAILABLE_REASON;
  /** Declared prerequisites only; this is not G1/G2 acceptance. */
  readonly prerequisitesPresent: boolean;
  readonly backend: 'none' | 'linux-namespaces' | 'vm';
  readonly checks: readonly IsolationCheck[];
  readonly missing: readonly IsolationCheckId[];
  readonly proof: 'none';
  readonly exec: {
    readonly registered: false;
    readonly available: false;
    readonly reason: typeof ISOLATION_UNAVAILABLE_REASON;
  };
  readonly verification: {
    readonly g1: 'not-run';
    readonly g2: 'not-run';
    readonly note: 'probe pass is not boundary acceptance';
  };
};

const FeaturesSchema = z.object({
  userNamespaces: z.boolean(),
  mountIsolation: z.boolean(),
  pidIsolation: z.boolean(),
  networkIsolation: z.boolean(),
  seccomp: z.boolean(),
  closedCommunication: z.boolean(),
  resourceLimits: z.boolean(),
  wholeTreeReclamation: z.boolean(),
}).strict();

const HostDeclarationSchema = z.object({
  version: z.literal(1),
  backend: z.enum(['linux-namespaces', 'vm']),
  declaration: z.literal('host-declaration'),
  features: FeaturesSchema,
  toolchain: z.object({ readOnly: z.boolean(), immutable: z.boolean() }).strict(),
}).strict();

export type TrustedHostIsolationDeclaration = z.infer<typeof HostDeclarationSchema>;

export type ProbeOptions = {
  readonly platform?: NodeJS.Platform;
  /** Parsed trusted host declaration. The CLI loads it from a local file. */
  readonly hostConfig?: unknown;
};

const check = (id: IsolationCheckId, ok: boolean): IsolationCheck => ({
  id, ok, evidence: ok ? 'trusted-declaration' : 'missing',
});

/**
 * Pure, read-only probe. No process is spawned and no host state is modified. The returned
 * `exec` object is always unavailable/unregistered in B0.
 */
export function probeLinuxIsolation(options: ProbeOptions = {}): IsolationCapability {
  const platform = options.platform ?? process.platform;
  const checks: IsolationCheck[] = [];
  checks.push(check('platform-linux', platform === 'linux'));

  const parsed = HostDeclarationSchema.safeParse(options.hostConfig);
  checks.push(check('trusted-host-config', parsed.success));
  if (!parsed.success) {
    return result('none', checks);
  }

  const config = parsed.data;
  const isolation = config.features.userNamespaces && config.features.mountIsolation
    && config.features.pidIsolation && config.features.networkIsolation && config.features.seccomp;
  const readOnlyToolchain = config.toolchain.readOnly && config.toolchain.immutable;
  const closedCommunication = config.features.networkIsolation && config.features.closedCommunication;
  const resourceLimits = config.features.resourceLimits;
  const wholeTreeReclamation = config.features.wholeTreeReclamation;
  checks.push(
    check('isolation', isolation),
    check('read-only-toolchain', readOnlyToolchain),
    check('closed-communication', closedCommunication),
    check('resource-limits', resourceLimits),
    check('whole-tree-reclamation', wholeTreeReclamation),
  );
  return result(config.backend, checks);
}

function result(backend: IsolationCapability['backend'], checks: IsolationCheck[]): IsolationCapability {
  const missing = checks.filter(entry => !entry.ok).map(entry => entry.id);
  const prerequisitesPresent = missing.length === 0;
  return Object.freeze({
    probeVersion: 1 as const,
    status: prerequisitesPresent ? 'prerequisites-present' as const : 'unavailable' as const,
    reason: ISOLATION_UNAVAILABLE_REASON,
    prerequisitesPresent,
    backend,
    checks: Object.freeze(checks.map(entry => Object.freeze(entry))),
    missing: Object.freeze(missing),
    proof: 'none' as const,
    exec: Object.freeze({ registered: false as const, available: false as const, reason: ISOLATION_UNAVAILABLE_REASON }),
    verification: Object.freeze({
      g1: 'not-run' as const,
      g2: 'not-run' as const,
      note: 'probe pass is not boundary acceptance' as const,
    }),
  });
}

export type IsolationConfigLoad =
  | { readonly ok: true; readonly config: TrustedHostIsolationDeclaration }
  | { readonly ok: false; readonly code: 'isolation-config-invalid' };

/** ASCII/UTF-8 byte limit for the trusted declaration; docs and tests use this same value. */
export const MAX_ISOLATION_CONFIG_BYTES = 16 * 1024;

function trustedOwner(owner: number): boolean {
  const getuid = process.getuid;
  return typeof getuid === 'function' && (owner === getuid() || owner === 0);
}

function trustedAncestors(file: string): boolean {
  // Supported boundary: no symlink ancestors and no ancestor writable by group/other or owned
  // by another untrusted UID. The same-UID/root operator is outside this file-authorization
  // threat model. Remote or arbitrary mounts are not supported as an isolation proof.
  const resolved = file;
  const parsed = parsePath(resolved);
  let current = parsed.root;
  const rootStat = lstatSync(current);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o022) !== 0 || !trustedOwner(rootStat.uid)) return false;
  const parts = resolved.slice(parsed.root.length).split(parsed.root === '/' ? '/' : '\\').filter(Boolean);
  for (const part of parts.slice(0, -1)) {
    current = current.endsWith('/') ? `${current}${part}` : `${current}/${part}`;
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o022) !== 0 || !trustedOwner(stat.uid)) return false;
  }
  return true;
}

/**
 * Load a trusted local declaration without exposing its path or contents.
 *
 * Boundary: Linux only; the file must be a regular, non-symlink, group/other-non-writable file
 * owned by the current UID or root, of at most 16 KiB, under ancestors that are directories,
 * non-symlinks, not group/other writable and owned by the current UID or root. One
 * O_RDONLY|O_NOFOLLOW|O_NONBLOCK handle is opened and verified with fstat before
 * a bounded read of at most limit+1 bytes. The same UID/root operator is outside this
 * file-authorization threat model; remote/arbitrary mounts are not supported.
 */
export function loadTrustedIsolationConfig(file: string): IsolationConfigLoad {
  if (process.platform !== 'linux') return { ok: false, code: 'isolation-config-invalid' };
  const oNoFollow = constants.O_NOFOLLOW;
  const oNonBlock = constants.O_NONBLOCK;
  if (typeof oNoFollow !== 'number' || typeof oNonBlock !== 'number') return { ok: false, code: 'isolation-config-invalid' };
  if (!file || file.length > 4096) return { ok: false, code: 'isolation-config-invalid' };
  // Reject raw parent components before any lexical normalization: `link/../file` is not the
  // same object as the normalized text, and Linux would follow `link` before processing `..`.
  if (file.split('/').some(part => part === '..')) return { ok: false, code: 'isolation-config-invalid' };
  const normalized = resolve(file);
  let fd: number | undefined;
  try {
    if (!trustedAncestors(normalized)) return { ok: false, code: 'isolation-config-invalid' };
    // Open exactly the normalized path that was validated; never the raw input string.
    fd = openSync(normalized, constants.O_RDONLY | oNoFollow | oNonBlock);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o022) !== 0 || !trustedOwner(stat.uid) || stat.size > MAX_ISOLATION_CONFIG_BYTES) {
      return { ok: false, code: 'isolation-config-invalid' };
    }
    const buffer = Buffer.allocUnsafe(MAX_ISOLATION_CONFIG_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (read === 0) break;
      total += read;
    }
    if (total > MAX_ISOLATION_CONFIG_BYTES) return { ok: false, code: 'isolation-config-invalid' };
    const parsed = HostDeclarationSchema.safeParse(JSON.parse(buffer.subarray(0, total).toString('utf8')));
    return parsed.success ? { ok: true, config: parsed.data } : { ok: false, code: 'isolation-config-invalid' };
  } catch {
    return { ok: false, code: 'isolation-config-invalid' };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* fixed invalid code already chosen */ }
    }
  }
}
