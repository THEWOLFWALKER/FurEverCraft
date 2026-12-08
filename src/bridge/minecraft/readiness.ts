import { fileURLToPath, pathToFileURL } from 'node:url';
import { versionProfileSummary } from '../version-profile.js';

export type MinecraftCandidateReadiness = {
  state: 'disabled' | 'awaiting-play' | 'awaiting-anchor' | 'candidate-anchor' | 'gap';
  freshness: 'unknown' | 'current' | 'stale';
  sessionPresent: boolean;
};

// Resolve the installed catalogue relative to this module, not the caller's cwd.
const installRoot = fileURLToPath(new URL('../../../', import.meta.url));

/** Internal projection for the Minecraft bridge. Candidate metadata cannot establish trust. */
export function projectMinecraftReadiness(candidate: MinecraftCandidateReadiness = {
  state: 'disabled', freshness: 'unknown', sessionPresent: false,
}) {
  const version = versionProfileSummary(undefined, { rootDir: installRoot });
  const { release, protocolVersion, dataVersion, status } = version;
  const identity = version.installedIdentity;
  return {
    adapter: 'minecraft-java' as const,
    expected: { release, protocolVersion, dataVersion, profile: status },
    actual: {
      state: 'unknown' as const,
      reason: candidate.state === 'gap' ? 'observer-gap' as const : candidate.sessionPresent
        ? 'no-trusted-version-evidence' as const : 'no-candidate-session' as const,
    },
    codec: {
      catalogue: identity ? {
        state: version.identityMatched ? 'target-match' as const : 'target-mismatch' as const,
        release: identity.release, protocolVersion: identity.protocolVersion, dataVersion: identity.dataVersion,
      } : { state: 'unavailable' as const },
      live: 'unavailable' as const,
    },
    candidate: {
      state: candidate.state,
      freshness: candidate.freshness,
      source: candidate.state === 'disabled' ? 'none' as const : 'synthetic' as const,
    },
    observation: { pose: 'unknown', inventory: 'unknown', world: 'unknown', ui: 'unknown' } as const,
    effect: { state: 'unavailable', controlEligible: false } as const,
  };
}

export type MinecraftReadiness = ReturnType<typeof projectMinecraftReadiness>;

/** Installed readiness only: no relay, connection, caller attestations or game access. */
export function inspectMinecraftReadiness(): MinecraftReadiness {
  return projectMinecraftReadiness();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 2) {
    process.stderr.write('minecraft-readiness-takes-no-arguments\n');
    process.exitCode = 2;
  } else {
    process.stdout.write(JSON.stringify(inspectMinecraftReadiness()) + '\n');
  }
}
