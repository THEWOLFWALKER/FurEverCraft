import type { PacketReader } from './target-play.js';

export type DimensionLayout = { minSectionY: number; sectionCount: number };

/** Skip Java network NBT with bounded depth and work. Only requested root integers leave it. */
export function readNetworkNbt(reader: PacketReader, rootFields?: Set<string>): Map<string, number> {
  const found = new Map<string, number>();
  let nodes = 32_768;
  function count(): number {
    const value = reader.i32();
    if (value < 0 || value > 1024 * 1024) throw new Error('invalid-nbt-count');
    return value;
  }
  function payload(tag: number, depth: number): void {
    if (--nodes < 0 || depth > 32) throw new Error('nbt-budget-exceeded');
    switch (tag) {
      case 1: return reader.skip(1);
      case 2: return reader.skip(2);
      case 3: case 5: return reader.skip(4);
      case 4: case 6: return reader.skip(8);
      case 7: return reader.skip(count());
      case 8: return reader.skip(reader.u16());
      case 9: {
        const element = reader.byte();
        const length = count();
        if (element > 12 || (element === 0 && length !== 0) || length > nodes) throw new Error('invalid-nbt-list');
        for (let i = 0; i < length; i++) payload(element, depth + 1);
        return;
      }
      case 10: {
        for (let field = reader.byte(); field !== 0; field = reader.byte()) {
          const size = reader.u16();
          if (depth === 0 && rootFields && size <= 16) {
            const name = reader.text(size);
            if (rootFields.has(name)) {
              if (field !== 3 || found.has(name)) throw new Error('invalid-dimension-field');
              found.set(name, reader.i32());
              continue;
            }
          } else reader.skip(size);
          payload(field, depth + 1);
        }
        return;
      }
      case 11: return reader.skip(count() * 4);
      case 12: return reader.skip(count() * 8);
      default: throw new Error('invalid-nbt-tag');
    }
  }
  const root = reader.byte();
  if (rootFields && root !== 10) throw new Error('invalid-dimension-nbt');
  if (root !== 0) payload(root, 0);
  return found;
}

/** CONFIGURATION registry numeric order is the dimension type ID used in SpawnInfo. */
export function readDimensionRegistry(reader: PacketReader): (DimensionLayout | null)[] | undefined {
  if (reader.text(reader.varInt()) !== 'minecraft:dimension_type') return undefined;
  const dimensions = reader.varInt();
  if (dimensions < 1 || dimensions > 128) throw new Error('dimension-registry-size');
  const keys = new Set<string>();
  const fields = new Set(['min_y', 'height']);
  const layouts: (DimensionLayout | null)[] = [];
  for (let i = 0; i < dimensions; i++) {
    const key = reader.identifier();
    if (keys.has(key)) throw new Error('duplicate-dimension-key');
    keys.add(key);
    if (!reader.boolean()) { layouts.push(null); continue; }
    const nbt = readNetworkNbt(reader, fields);
    const y = nbt.get('min_y');
    const height = nbt.get('height');
    if (y === undefined || height === undefined || y % 16 || height % 16 || Math.abs(y) > 4096 || height < 16 || height > 512) {
      layouts.push(null);
    } else layouts.push({ minSectionY: y / 16, sectionCount: height / 16 });
  }
  if (reader.remaining) throw new Error('dimension-registry-trailing-data');
  return layouts;
}
