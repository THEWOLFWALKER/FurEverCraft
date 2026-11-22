import type { PacketDecodeResult, ProtocolFrame, CanonicalObservation } from './ports.js';

/** PLAY subset from the hash-locked 26.3 candidate in target-lifecycle.ts. */
export const TARGET_PLAY_LAYOUTS = [
  'clientbound:08/block_change', 'clientbound:26/unload_chunk', 'clientbound:49/position',
  'clientbound:56/multi_block_change', 'clientbound:78/start_configuration',
  'serverbound:00/teleport_confirm', 'serverbound:1e/position', 'serverbound:1f/position_look',
  'serverbound:20/look', 'serverbound:21/flying',
] as const;

export class PacketReader {
  readonly view: DataView;
  constructor(bytes: Uint8Array, public offset: number) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  get remaining() { return this.view.byteLength - this.offset; }
  byte() { return this.view.getUint8(this.offset++); }
  varInt() { return this.unsignedVar(31); }
  /** A packed section record has a non-negative 31-bit state ID and a 12-bit local position. */
  sectionRecord() { return this.unsignedVar(43); }
  private unsignedVar(bits: number) {
    let value = 0;
    for (let index = 0; index < Math.ceil(bits / 7); index++) {
      const byte = this.byte();
      value += (byte & 127) * 2 ** (index * 7);
      if (byte < 128) {
        if (value >= 2 ** bits || (index > 0 && byte === 0)) break;
        return value;
      }
    }
    throw new Error('invalid-varint');
  }
  i32() { const value = this.view.getInt32(this.offset); this.offset += 4; return value; }
  u32() { const value = this.view.getUint32(this.offset); this.offset += 4; return value; }
  u64() { const value = this.view.getBigUint64(this.offset); this.offset += 8; return value; }
  f32() { const value = this.view.getFloat32(this.offset); this.offset += 4; return finite(value); }
  f64() { const value = this.view.getFloat64(this.offset); this.offset += 8; return finite(value); }
  vector() { return { x: this.f64(), y: this.f64(), z: this.f64() }; }
  rotation() { return { yaw: this.f32(), pitch: this.f32() }; }
}

function finite(value: number) {
  if (!Number.isFinite(value)) throw new Error('non-finite-motion-value');
  return value;
}
const signed = (value: bigint, bits: number) => Number(BigInt.asIntN(bits, value));
const omitted = (dependency: string, affectedDomains: string[]): PacketDecodeResult =>
  ({ status: 'unsupported', dependency, affectedDomains });

type Payload = Pick<CanonicalObservation, 'domain' | 'kind' | 'payload'>;

function readClientbound(reader: PacketReader, id: number): Payload | PacketDecodeResult {
  switch (id) {
    case 0x08: {
      const packed = reader.u64();
      return { domain: 'blocks', kind: 'blocks.delta', payload: { cells: [
        { x: signed(packed >> 38n, 26), y: signed(packed, 12), z: signed(packed >> 12n, 26), stateId: reader.varInt() },
      ] } };
    }
    case 0x26: {
      const z = reader.i32();
      return { domain: 'blocks', kind: 'blocks.unload', payload: { x: reader.i32(), z } };
    }
    case 0x49: {
      const teleportId = reader.varInt();
      const position = reader.vector();
      const velocity = reader.vector();
      const rotation = reader.rotation();
      const relativeFlags = reader.u32();
      if (relativeFlags > 0x1ff) throw new Error('unknown-position-flags');
      return { domain: 'position', kind: 'position.correction', payload: { teleportId, position, velocity, rotation, relativeFlags } };
    }
    case 0x56: {
      const packed = reader.u64();
      const x = signed(packed >> 42n, 22) * 16;
      const y = signed(packed, 20) * 16;
      const z = signed(packed >> 20n, 22) * 16;
      const count = reader.varInt();
      if (count > 4096 || count > reader.remaining) throw new Error('invalid-section-update-count');
      const cells: Array<{ x: number; y: number; z: number; stateId: number }> = [];
      for (let index = 0; index < count; index++) {
        const record = reader.sectionRecord();
        const local = record % 4096;
        cells.push({ x: x + (local >> 8), y: y + (local & 15), z: z + ((local >> 4) & 15), stateId: Math.floor(record / 4096) });
      }
      return { domain: 'blocks', kind: 'blocks.delta', payload: { cells } };
    }
    case 0x78: return { domain: 'lifecycle', kind: 'lifecycle.start-configuration', payload: {} };
    case 0x2e: return omitted('26.3-chunk-layout-not-enabled', ['blocks']);
    case 0x20:
    case 0x32:
    case 0x54: return omitted('26.3-play-lifecycle-layout-not-enabled', ['position', 'blocks', 'lifecycle']);
    default: return omitted('26.3-play-packet-layout-not-enabled', ['all']);
  }
}

function readServerbound(reader: PacketReader, id: number): Payload | PacketDecodeResult {
  if (id === 0) {
    const teleportId = reader.varInt();
    return { domain: 'position', kind: 'position.teleport-confirm', payload: { teleportId, position: reader.vector(), rotation: reader.rotation() } };
  }
  if (id < 0x1e || id > 0x21) return omitted('26.3-play-packet-layout-not-enabled', ['all']);
  const position = id <= 0x1f ? reader.vector() : undefined;
  const rotation = id === 0x1f || id === 0x20 ? reader.rotation() : undefined;
  const flags = reader.byte();
  if (flags > 3) throw new Error('unknown-movement-flags');
  return { domain: 'position', kind: 'position.client-motion', payload: {
    ...(position ? { position } : {}), ...(rotation ? { rotation } : {}),
    onGround: Boolean(flags & 1), horizontalCollision: Boolean(flags & 2),
  } };
}

export function decodeTargetPlay(frame: Readonly<ProtocolFrame>, packetId: number, reader: PacketReader): PacketDecodeResult {
  try {
    const event = frame.direction === 'server-to-client' ? readClientbound(reader, packetId) : readServerbound(reader, packetId);
    if ('status' in event) return event;
    return { status: 'decoded', consumedBytes: reader.offset, events: [{ ...event, source: 'synthetic' }] };
  } catch (error) {
    return { status: 'invalid', reason: error instanceof RangeError ? 'truncated-play-packet' : error instanceof Error ? error.message : 'invalid-play-packet', affectedDomains: ['all'] };
  }
}
