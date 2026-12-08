import type { BodyContext } from '../../src/contracts/index.js';
import { ManualClock } from '../../src/contracts/index.js';
import { SparseVoxelWorld } from '../../src/motor/geometry.js';
import type { BlockPos } from '../../src/motor/types.js';
import { SimulatedBody } from '../../src/fixtures/simulated-body.js';
import { SimulatedBodyAdapter, type SimulatedBodyAdapterOptions } from '../../src/fixtures/body-adapter.js';

/**
 * Offline-only MC navigation/effect fixtures. Nothing here models real 26.3
 * protocol data, physics or a real client: every result produced from these
 * fixtures keeps the existing `simulated-control-loop` evidence label.
 */
export const mcContext: BodyContext = { serverProfileId: 'mc-feedback-fixture', worldGenerationId: 'world-1', connectionEpoch: 'epoch-1', bodyEpoch: 'body-1', dimension: 'overworld' };

/**
 * Flat stone floor at y=-1 with explicit air above (nothing is inferred).
 * `corridor` limits the open strip along +x; `riser` opens a one-block step.
 */
export function buildWorld(context: BodyContext = mcContext, spec: { radius?: number; corridor?: { toX: number }; riser?: { atX: number }; width?: number } = {}): SparseVoxelWorld {
  const radius = Math.max(2, Math.floor(spec.radius ?? 4));
  const width = Math.max(0, Math.floor(spec.width ?? 2));
  const world = new SparseVoxelWorld(context, { id: 'mc-feedback-fixture', registryVersion: 'fixture-1', source: 'fixture', approximate: false });
  for (let x = -radius; x <= radius; x++) {
    for (let z = -radius; z <= radius; z++) {
      const open = Math.abs(z) <= width && (!spec.corridor || x <= spec.corridor.toX);
      if (!open) continue;
      const top = spec.riser && x >= spec.riser.atX ? 1 : -1;
      world.setBlock({ x, y: top, z }, 'full_cube', 'stone');
      for (let y = top + 1; y <= 4; y++) world.setAir({ x, y, z });
    }
  }
  return world;
}

export type SinkRecord = { kind: string; toward?: BlockPos; ownerToken: string; commandId: string };

export type Fixture = {
  clock: ManualClock;
  world: SparseVoxelWorld;
  body: SimulatedBody;
  adapter: SimulatedBodyAdapter;
  /** Independent witness: every motion command that actually crossed the sink, in order. */
  sink: SinkRecord[];
};

export function makeFixture(options: { start?: { x?: number; y?: number; z?: number; yaw?: number }; world?: SparseVoxelWorld; context?: BodyContext; adapter?: SimulatedBodyAdapterOptions } = {}): Fixture {
  const context = options.context ?? mcContext;
  const clock = new ManualClock();
  const world = options.world ?? buildWorld(context);
  const body = new SimulatedBody(context, world, clock, { start: { x: 0.5, y: 0, z: 0.5, yaw: 0, pitch: 0, ...options.start } });
  const adapter = new SimulatedBodyAdapter(body, world, clock, { tickMs: 20, observationRadius: 16, ...options.adapter });
  const sink: SinkRecord[] = [];
  const submit = adapter.submit.bind(adapter);
  adapter.submit = async (plan, onDispatch) => {
    const receipt = await submit(plan, onDispatch);
    if (receipt.accepted) sink.push({ kind: plan.intent.kind, ...('toward' in plan.intent ? { toward: { ...plan.intent.toward } } : {}), ownerToken: plan.ownerToken, commandId: receipt.commandId });
    return receipt;
  };
  return { clock, world, body, adapter, sink };
}
