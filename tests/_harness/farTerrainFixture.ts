/**
 * Fixtures for the far-terrain LOD tests: deterministic synthetic landblocks (a seeded generator, never
 * Math.random) and a content hash of a built LOD mesh. The Retail golden table
 * (tests/fixtures/far-terrain-lod/retail-golden.json) is hashes of THIS data built by the PRE-CHANGE
 * retailBlockLod / buildLandblockLod (origin/main 6a72a174).
 */
import { LandblockMesh, type BlockLod, type LandblockData, buildLandblockLod } from '../../packages/renderer/src/terrain/LandblockMesh.js';

/** mulberry32: a small seeded generator. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A landblock with rough heights (a table-free 0..255 byte x 2 m), mixed terrain types (0..31) and road bits,
 * so every cell has a varied corner set. `landblockId` keys the diagonal split hash.
 */
export function roughBlock(landblockId: number, seed: number, opts: { flat?: boolean } = {}): LandblockData {
  const r = seeded(seed);
  const heights: number[] = [];
  const terrain: number[] = [];
  for (let i = 0; i < 81; i++) {
    heights.push(opts.flat ? 20 : Math.floor(r() * 120));
    const type = Math.floor(r() * 32);
    const road = r() < 0.15 ? 1 + Math.floor(r() * 3) : 0;
    terrain.push((type << 2) | road);
  }
  return { heights, terrain, landblockId };
}

/** The golden fixture blocks: three ids (different diagonal hashes) and seeds. */
export const GOLDEN_BLOCKS: readonly LandblockData[] = [
  roughBlock(0x3a5cffff, 11),
  roughBlock(0x7f12ffff, 29),
  roughBlock(0xa9b4ffff, 47),
];

const FNV_OFFSET = 0x811c9dc5;
function fnv(h: number, bytes: Uint8Array): number {
  for (let i = 0; i < bytes.length; i++) { h ^= bytes[i]; h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}
const f32 = (a: Float32Array): Uint8Array => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
const u16 = (a: Uint16Array): Uint8Array => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
const nums = (a: number[]): Uint8Array => new Uint8Array(new Uint32Array(a).buffer);

/** FNV-1a over every output array of a built LOD mesh (positions, normals, uvs, indices, per-cell data) and its lod fields. */
export function hashLodMesh(m: ReturnType<typeof buildLandblockLod>): string {
  let h = FNV_OFFSET;
  h = fnv(h, f32(m.geometry.positions));
  h = fnv(h, f32(m.geometry.normals));
  h = fnv(h, f32(m.geometry.uvs));
  h = fnv(h, u16(m.geometry.indices));
  h = fnv(h, nums(m.cellTerrainTypes));
  h = fnv(h, nums(m.cellRoadMasks));
  h = fnv(h, nums(m.cellCornerTerrainTypes));
  h = fnv(h, nums(m.cellCornerRoadBits));
  h = fnv(h, nums([m.sideCells, m.dir]));
  return h.toString(16).padStart(8, '0');
}

/**
 * One hash for an offset: the LOD at (dx, dy) built over every golden block, with and without full-resolution
 * normals, folded together. `lodAt` is the function under test (retailBlockLod for the golden table).
 */
export function hashOffset(lodAt: (dx: number, dy: number) => BlockLod, dx: number, dy: number): string {
  let h = FNV_OFFSET;
  const lod = lodAt(dx, dy);
  for (const b of GOLDEN_BLOCKS) {
    for (const fullResNormals of [false, true]) {
      const hash = hashLodMesh(buildLandblockLod(b, lod, { fullResNormals }));
      h = fnv(h, new TextEncoder().encode(hash));
    }
  }
  return h.toString(16).padStart(8, '0');
}

/** Keep LandblockMesh referenced for callers that want the full-res mesh of a golden block. */
export const fullMeshOf = (b: LandblockData): LandblockMesh => new LandblockMesh(b);
