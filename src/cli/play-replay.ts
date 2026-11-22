import { z } from 'zod';
import { AdapterRegistry } from '../compat/registry.js';
import { registerTargetLifecycleCandidate } from '../compat/target-lifecycle.js';
import { ProtocolBodyProjection } from '../bridge/protocol/body-projection.js';
import { ManualClock } from '../contracts/index.js';
import { bodyStateFromObservation } from '../motor/contracts.js';
import { readTraceFile } from '../diagnostics/trace.js';

const frames = z.array(z.object({
  direction: z.enum(['client-to-server', 'server-to-client']),
  sequence: z.string().regex(/^[1-9]\d{0,19}$/),
  payloadHex: z.string().min(2).max(131072).regex(/^(?:[0-9a-fA-F]{2})+$/),
}).strict()).min(1).max(4096);

export function runPlayReplay(file: string) {
  const source = 'synthetic' as const;
  const bundle = registerTargetLifecycleCandidate(new AdapterRegistry());
  const sessionId = 'cli-play-replay';
  const registryEpoch = 'unresolved';
  const context = {
    serverProfileId: 'cli-play-replay', connectionEpoch: 'replay-1', bodyEpoch: 'replay-1', dimension: 'fixture:overworld',
  };
  const clock = new ManualClock();
  const projection = new ProtocolBodyProjection({ context, sessionId, registryEpoch, bundle, clock, synthetic: true });
  const entries = frames.parse(JSON.parse(readTraceFile(file, 2 * 1024 * 1024)));
  const counts = { decoded: 0, unsupported: 0, invalid: 0 };
  let firstFailure: { sequence: string; direction: string; reason: string } | undefined;
  for (const entry of entries) {
    const result = projection.accept({
      gameRelease: bundle.manifest.game.release, protocol: bundle.manifest.game.protocol, dataVersion: bundle.manifest.game.dataVersion,
      direction: entry.direction, phase: 'PLAY', sessionId, connectionEpoch: context.connectionEpoch, registryEpoch,
      payload: Buffer.from(entry.payloadHex, 'hex'),
    }, entry.sequence);
    counts[result.status]++;
    if (result.status !== 'decoded' && !firstFailure) {
      firstFailure = { direction: entry.direction, sequence: entry.sequence, reason: result.status === 'invalid' ? result.reason : result.dependency };
    }
  }
  let body: ReturnType<typeof bodyStateFromObservation> | null = null;
  let cells = 0;
  try {
    const observation = projection.peek();
    body = bodyStateFromObservation(observation);
    cells = observation.cells.size;
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'body-pose-unavailable') throw error;
  }
  return { mode: 'play-replay', source, network: 'disabled', inputsEnabled: false, counts, firstFailure, body, cells };
}
