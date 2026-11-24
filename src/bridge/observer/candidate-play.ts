import { AdapterRegistry } from '../../compat/registry.js';
import { registerTargetLifecycleCandidate } from '../../compat/target-lifecycle.js';
import type { PacketDecodeResult } from '../../compat/ports.js';
import { PacketReader } from '../../compat/target-play.js';
import { readDimensionRegistry, type DimensionLayout } from '../../compat/target-registry-data.js';
import { DirectionalFrameDecoder, type FrameBudget, type ObserverDirection, type ObserverPhase } from './framing.js';

const directions = ['client-to-server', 'server-to-client'] as const;
const candidate = registerTargetLifecycleCandidate(new AdapterRegistry());

export type CandidatePlayEvent = {
  kind: 'play-baseline' | 'play-retired';
  source: 'synthetic';
  sessionEpoch: string;
  phaseGeneration: number;
  startAfter: Record<ObserverDirection, string>;
  dimensionLayouts?: readonly (DimensionLayout | null)[];
} | {
  kind: 'play-packet';
  source: 'synthetic';
  sessionEpoch: string;
  phaseGeneration: number;
  direction: ObserverDirection;
  frameSequence: string;
  result: PacketDecodeResult;
};

/** Passive 26.3 candidate for empty-profile local fixtures. Packet contents stay in the worker. */
export class CandidatePlayStream {
  private readonly decoder: Record<ObserverDirection, DirectionalFrameDecoder>;
  private loginStarted = false;
  private loginSucceeded = false;
  private compressionSet = false;
  private finishOffered = false;
  private reconfiguring = false;
  private generation = 0;
  private failed = false;
  private emitted = 0;
  private emittedCells = 0;
  private dimensionLayouts?: readonly (DimensionLayout | null)[];

  constructor(
    private readonly sessionEpoch: string,
    private readonly publish: (event: CandidatePlayEvent) => void,
    budget: Partial<FrameBudget> = {},
  ) {
    const recogniser = (input: { direction: ObserverDirection; phase: ObserverPhase; body: Buffer }) => {
      this.packet(input.direction, input.phase, input.body);
      return undefined;
    };
    this.decoder = {
      'client-to-server': new DirectionalFrameDecoder('client-to-server', budget, { recogniseControl: recogniser }),
      'server-to-client': new DirectionalFrameDecoder('server-to-client', budget, { recogniseControl: recogniser }),
    };
    for (const direction of directions) {
      this.decoder[direction].setCompression(false);
      this.decoder[direction].setPhase('HANDSHAKE');
    }
  }

  attach(direction: ObserverDirection, bytes: Uint8Array): string | undefined {
    if (this.failed) return;
    this.emitted = 0;
    this.emittedCells = 0;
    const result = this.decoder[direction].attach(bytes);
    if (!result.failure) return;
    this.failed = true;
    for (const peer of directions) this.decoder[peer].markUnknown(result.failure.reason);
    return result.failure.reason;
  }

  private phases(phase: ObserverPhase): void {
    for (const direction of directions) this.decoder[direction].setPhase(phase);
  }

  private lifecycle(kind: 'play-baseline' | 'play-retired'): void {
    this.publish({
      kind, source: 'synthetic', sessionEpoch: this.sessionEpoch, phaseGeneration: this.generation,
      ...(kind === 'play-baseline' && this.dimensionLayouts ? { dimensionLayouts: this.dimensionLayouts } : {}),
      startAfter: {
        'client-to-server': this.decoder['client-to-server'].frameSequence,
        'server-to-client': this.decoder['server-to-client'].frameSequence,
      },
    });
  }

  private packet(direction: ObserverDirection, phase: ObserverPhase, body: Buffer): void {
    const reader = new PacketReader(body, 0);
    const id = reader.varInt();
    const fromClient = direction === 'client-to-server';
    const empty = () => reader.remaining === 0;
    if (phase === 'HANDSHAKE') {
      if (!fromClient || id !== 0 || reader.varInt() !== candidate.manifest.game.protocol) throw new Error('unsupported-handshake');
      const hostLength = reader.varInt();
      if (hostLength < 1 || hostLength > 255 || hostLength + 3 > reader.remaining) throw new Error('invalid-handshake');
      reader.offset += hostLength + 2;
      const next = reader.varInt();
      if ((next !== 1 && next !== 2) || !empty()) throw new Error('unsupported-handshake');
      this.phases(next === 1 ? 'STATUS' : 'LOGIN');
      return;
    }
    if (phase === 'STATUS') return; // Status pings never establish a player or publish content.
    if (phase === 'LOGIN') {
      if (fromClient && id === 0 && !this.loginStarted) {
        const nameLength = reader.varInt();
        if (nameLength < 1 || nameLength > 64 || reader.remaining !== nameLength + 16) throw new Error('invalid-login-start');
        this.loginStarted = true;
        return;
      }
      if (!this.loginStarted || id === 1) throw new Error('login-or-encryption-unsupported');
      if (!fromClient && id === 3 && !this.loginSucceeded && !this.compressionSet) {
        const threshold = reader.varInt();
        if (!empty() || threshold > 8 * 1024 * 1024) throw new Error('invalid-compression');
        for (const peer of directions) this.decoder[peer].setCompression(true, threshold);
        this.compressionSet = true;
        return;
      }
      if (!fromClient && id === 2 && !this.loginSucceeded) {
        if (reader.remaining < 34) throw new Error('invalid-login-success');
        reader.offset += 16;
        const nameLength = reader.varInt();
        if (nameLength < 1 || nameLength > 64 || nameLength + 17 > reader.remaining) throw new Error('invalid-login-success');
        reader.offset += nameLength;
        const properties = reader.varInt();
        if (properties > 16) throw new Error('login-profile-properties-over-budget');
        for (let index = 0; index < properties; index++) {
          const name = reader.varInt();
          if (name < 1 || name > 128) throw new Error('invalid-login-property-name');
          reader.skip(name);
          const value = reader.varInt();
          if (value > 16_384) throw new Error('login-property-over-budget');
          reader.skip(value);
          if (reader.boolean()) {
            const signature = reader.varInt();
            if (signature > 4096) throw new Error('login-signature-over-budget');
            reader.skip(signature);
          }
        }
        if (reader.remaining !== 16) throw new Error('invalid-login-success-tail');
        this.loginSucceeded = true;
        return;
      }
      if (fromClient && id === 3 && this.loginSucceeded && empty()) {
        this.phases('CONFIGURATION');
        return;
      }
      throw new Error('unverified-login-sequence');
    }
    if (phase === 'CONFIGURATION') {
      if ((!fromClient && id > 0x14) || (fromClient && id > 9) || (!fromClient && (id === 2 || id === 0x0c))) throw new Error('unsupported-configuration');
      if (!fromClient && id === 7) {
        const layouts = readDimensionRegistry(reader);
        if (layouts) {
          if (this.dimensionLayouts) throw new Error('duplicate-dimension-registry');
          this.dimensionLayouts = layouts;
        }
        return;
      }
      if (id !== 3) return;
      if (!empty() || fromClient !== this.finishOffered) throw new Error('invalid-configuration-finish');
      this.finishOffered = !fromClient;
      if (fromClient) {
        this.reconfiguring = false;
        this.phases('PLAY');
        this.generation++;
        this.lifecycle('play-baseline');
      }
      return;
    }
    if (phase !== 'PLAY') throw new Error('unsupported-phase');
    if (!fromClient && id === 0x78 && empty() && !this.reconfiguring) {
      this.reconfiguring = true;
      this.dimensionLayouts = undefined;
      this.lifecycle('play-retired');
      this.decoder['server-to-client'].setPhase('CONFIGURATION');
      return;
    }
    if (fromClient && id === 0x10 && empty() && this.reconfiguring) {
      this.decoder['client-to-server'].setPhase('CONFIGURATION');
      return;
    }
    if (this.reconfiguring || id === (fromClient ? 0x10 : 0x78)) throw new Error('invalid-play-reconfiguration');
    if (++this.emitted > 128) throw new Error('candidate-frame-burst');
    const result = id === (fromClient ? 0x1c : 0x2d) && reader.remaining === 8
      ? { status: 'decoded' as const, consumedBytes: body.length, events: [] }
      : candidate.decode({
        gameRelease: '26.3', protocol: 777, dataVersion: 5023, direction, phase, sessionId: this.sessionEpoch,
        connectionEpoch: this.sessionEpoch, registryEpoch: String(this.generation), payload: body,
      }, { allowSynthetic: true, allowPartialObservation: true });
    if (result.status === 'invalid') throw new Error('invalid-candidate-play-packet');
    if (result.status === 'decoded') {
      for (const event of result.events) {
        if (event.kind === 'blocks.delta' && Array.isArray(event.payload.cells)) this.emittedCells += event.payload.cells.length;
        if (event.kind === 'blocks.column' && Array.isArray(event.payload.sections)) this.emittedCells += event.payload.sections.length * 4096;
      }
      if (this.emittedCells > 32 * 4096) throw new Error('candidate-cell-burst');
    }
    this.publish({
      kind: 'play-packet', source: 'synthetic', sessionEpoch: this.sessionEpoch, phaseGeneration: this.generation,
      direction, frameSequence: this.decoder[direction].frameSequence, result,
    });
  }
}
