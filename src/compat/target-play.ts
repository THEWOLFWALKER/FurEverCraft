import type { PacketDecodeResult, ProtocolFrame, CanonicalObservation } from './ports.js';
import { readNetworkNbt } from './target-registry-data.js';

/** PLAY subset from the hash-locked 26.3 candidate in target-lifecycle.ts. */
export const TARGET_PLAY_LAYOUTS = [
  'clientbound:08/block_change', 'clientbound:26/unload_chunk', 'clientbound:49/position',
  'clientbound:2e/map_chunk', 'clientbound:32/login', 'clientbound:54/respawn', 'clientbound:6a/update_health',
  'clientbound:56/multi_block_change', 'clientbound:78/start_configuration',
  'clientbound:6e/set_player_inventory', 'clientbound:7c/system_chat_literal',
  'serverbound:00/teleport_confirm', 'serverbound:1e/position', 'serverbound:1f/position_look',
  'serverbound:20/look', 'serverbound:21/flying', 'serverbound:07/chat_command_opaque', 'serverbound:09/chat_message_unsigned',
] as const;

export class PacketReader {
  readonly view: DataView;
  constructor(bytes: Uint8Array, public offset: number) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  get remaining() { return this.view.byteLength - this.offset; }
  byte() { return this.view.getUint8(this.offset++); }
  u16() { const value = this.view.getUint16(this.offset); this.offset += 2; return value; }
  skip(length: number) {
    if (length < 0 || length > this.remaining) throw new RangeError('truncated-field');
    this.offset += length;
  }
  slice(length: number) {
    const start = this.offset;
    this.skip(length);
    return new PacketReader(new Uint8Array(this.view.buffer, this.view.byteOffset + start, length), 0);
  }
  text(length: number) {
    if (length > 1024) throw new Error('candidate-text-too-large');
    const offset = this.offset;
    this.skip(length);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      new Uint8Array(this.view.buffer, this.view.byteOffset + offset, length),
    );
  }
  varInt() { return this.unsignedVar(31); }
  signedVarInt() { return this.unsignedVar(32) | 0; }
  boolean() { const value = this.byte(); if (value > 1) throw new Error('invalid-boolean'); return value === 1; }
  identifier() {
    const value = this.text(this.varInt());
    if (!/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(value)) throw new Error('invalid-resource-identifier');
    return value;
  }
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

// These are confirmed IDs from the pinned map. Leave payloads opaque, and degrade
// only the relevant projection. Unclassified server packets still invalidate all.
const opaqueClientbound = new Map<string, Set<number>>([
  ['entities', new Set([0x01, 0x02, 0x19, 0x22, 0x23, 0x2b, 0x36, 0x37, 0x38, 0x39, 0x46, 0x47, 0x4e, 0x4f, 0x55, 0x65, 0x68, 0x76, 0x7b, 0x7f, 0x80, 0x87])],
  ['inventory', new Set([0x11, 0x12, 0x13, 0x14, 0x2a, 0x35, 0x3b, 0x3c, 0x40, 0x62, 0x6b])],
  ['chat', new Set([0x1f, 0x21, 0x42])],
]);
const opaqueMetadata = new Set([0x03, 0x04, 0x05, 0x06, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e,
  0x0f, 0x10, 0x16, 0x17, 0x28, 0x29, 0x30, 0x31, 0x33, 0x34, 0x3e, 0x3f, 0x43, 0x44, 0x4b, 0x4c,
  0x4d, 0x50, 0x53, 0x57, 0x58, 0x59, 0x60, 0x61, 0x63, 0x64, 0x69, 0x6c, 0x6f, 0x70, 0x71, 0x72,
  0x73, 0x74, 0x75, 0x77, 0x79, 0x7d, 0x7e, 0x85, 0x88, 0x89, 0x8b, 0x8c]);

/** 26.3 inherits fixed-length packed words and the separate fluid count from 26.1. */
function readPalette(reader: PacketReader, entries: number, minimum: number, maximum: number): Uint32Array {
  const bits = reader.byte();
  if (bits === 0) return new Uint32Array(entries).fill(reader.varInt());
  if (bits < minimum || bits > 16) throw new Error('invalid-chunk-palette-bits');
  let palette: number[] | undefined;
  if (bits <= maximum) {
    const size = reader.varInt();
    if (size < 1 || size > 2 ** bits) throw new Error('invalid-chunk-palette-size');
    palette = Array.from({ length: size }, () => reader.varInt());
  }
  const perWord = Math.floor(64 / bits);
  const mask = (1n << BigInt(bits)) - 1n;
  const values = new Uint32Array(entries);
  for (let start = 0; start < entries; start += perWord) {
    const word = reader.u64();
    for (let index = 0; index < perWord && start + index < entries; index++) {
      const encoded = Number((word >> BigInt(index * bits)) & mask);
      const state = palette ? palette[encoded] : encoded;
      if (state === undefined) throw new Error('invalid-chunk-palette-index');
      values[start + index] = state;
    }
  }
  return values;
}

function readChunk(reader: PacketReader): Payload | PacketDecodeResult {
  const x = reader.i32();
  const z = reader.i32();
  const heightmaps = reader.varInt();
  if (heightmaps > 6) throw new Error('invalid-chunk-heightmaps');
  const types = new Set<number>();
  for (let index = 0; index < heightmaps; index++) {
    const type = reader.varInt();
    const count = reader.varInt();
    if (type > 5 || types.has(type) || count > 256) throw new Error('invalid-chunk-heightmap');
    types.add(type);
    reader.skip(count * 8);
  }
  const size = reader.varInt();
  if (size > 384 * 1024) throw new Error('chunk-data-too-large');
  const chunkData = reader.slice(size);
  const entities = reader.varInt();
  if (entities > 1024 || reader.remaining > 512 * 1024) throw new Error('chunk-block-entities-outside-budget');
  for (let index = 0; index < entities; index++) {
    reader.skip(3); // Packed local x/z plus i16 y.
    reader.varInt();
    readNetworkNbt(reader); // Inventory and other block entity contents stay opaque.
  }
  for (let index = 0; index < 4; index++) {
    const maskBytes = reader.varInt();
    if (maskBytes > 32) throw new Error('chunk-light-mask-too-large');
    reader.skip(maskBytes);
  }
  for (let kind = 0; kind < 2; kind++) {
    const arrays = reader.varInt();
    if (arrays > 34) throw new Error('chunk-light-array-count');
    for (let index = 0; index < arrays; index++) {
      if (reader.varInt() !== 2048) throw new Error('invalid-chunk-light-array-size');
      reader.skip(2048);
    }
  }
  const sections: Uint32Array[] = [];
  while (chunkData.remaining > 0) {
    if (sections.length >= 32 || chunkData.u16() > 4096 || chunkData.u16() > 4096) throw new Error('invalid-chunk-section-counts');
    sections.push(readPalette(chunkData, 4096, 4, 8));
    readPalette(chunkData, 64, 1, 3);
  }
  if (!sections.length) throw new Error('empty-chunk-baseline');
  return { domain: 'blocks', kind: 'blocks.column', payload: { x, z, sections } };
}

function spawnDimension(reader: PacketReader) {
  const dimensionType = reader.varInt();
  const dimension = reader.identifier();
  reader.skip(8); // The hashed world seed is not needed for observation.
  const mode = reader.byte();
  const previous = reader.byte();
  if (mode > 3 || (previous > 3 && previous !== 255)) throw new Error('invalid-spawn-gamemode');
  reader.boolean();
  reader.boolean();
  if (reader.boolean()) { reader.identifier(); reader.skip(8); }
  reader.varInt();
  reader.signedVarInt();
  return { dimension, dimensionType };
}

function readClientbound(reader: PacketReader, id: number): Payload | PacketDecodeResult {
  switch (id) {
    case 0x32: {
      reader.i32();
      reader.boolean();
      const worldCount = reader.varInt();
      if (worldCount > 128) throw new Error('world-count-too-large');
      for (let i = 0; i < worldCount; i++) reader.identifier();
      for (let i = 0; i < 3; i++) reader.varInt();
      for (let i = 0; i < 3; i++) reader.boolean();
      const payload = spawnDimension(reader);
      reader.boolean();
      reader.boolean();
      return { domain: 'lifecycle', kind: 'lifecycle.join-world', payload };
    }
    case 0x54: {
      const payload = spawnDimension(reader);
      if (reader.byte() > 3) throw new Error('invalid-respawn-flags');
      return { domain: 'lifecycle', kind: 'lifecycle.respawn', payload };
    }
    case 0x6a: {
      const health = reader.f32();
      reader.varInt();
      reader.f32();
      return { domain: 'lifecycle', kind: 'lifecycle.health', payload: { dead: health <= 0 } };
    }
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
    case 0x6e: {
      const slot = reader.varInt();
      const count = reader.varInt();
      if (count === 0) return { domain: 'inventory', kind: 'inventory.slot', payload: { slot, count } };
      const itemId = reader.varInt();
      if (reader.varInt() !== 0 || reader.varInt() !== 0) return omitted('26.3-item-components-not-enabled', ['inventory']);
      return { domain: 'inventory', kind: 'inventory.slot', payload: { slot, count, itemId } };
    }
    case 0x7c: {
      if (reader.byte() !== 8) return omitted('26.3-chat-nbt-not-enabled', ['chat']);
      const text = reader.text(reader.u16());
      const actionBar = reader.byte();
      if (actionBar > 1) throw new Error('invalid-system-chat-flag');
      return { domain: 'chat', kind: 'chat.system', payload: { text, actionBar: actionBar === 1 } };
    }
    case 0x2e: return readChunk(reader);
    case 0x20:
    case 0x84: return omitted('26.3-play-lifecycle-layout-not-enabled', ['lifecycle']);
    case 0x24: return omitted('26.3-explosion-layout-not-enabled', ['position', 'blocks']);
    case 0x25: return omitted('26.3-transient-block-layout-not-enabled', ['blocks']);
    default: {
      for (const [domain, known] of opaqueClientbound) if (known.has(id)) return omitted('26.3-opaque-packet', [domain]);
      return omitted('26.3-play-packet-layout-not-enabled', opaqueMetadata.has(id) ? [] : ['all']);
    }
  }
}

function readServerbound(reader: PacketReader, id: number): Payload | PacketDecodeResult {
  if (id === 7) {
    // The command could hold a password. The observer never materializes or publishes it.
    const length = reader.varInt();
    if (length > 1024) throw new Error('candidate-command-too-large');
    reader.skip(length);
    return { status: 'decoded', consumedBytes: reader.offset, events: [] };
  }
  if (id === 9) {
    // Consume without retaining the user's outgoing text or signing metadata.
    const length = reader.varInt();
    if (length > 1024) throw new Error('candidate-chat-too-large');
    reader.skip(length + 16);
    const signature = reader.byte();
    if (signature > 1) throw new Error('invalid-chat-signature-flag');
    if (signature === 1) reader.skip(256);
    reader.varInt();
    reader.skip(4);
    return { status: 'decoded', consumedBytes: reader.offset, events: [] };
  }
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
