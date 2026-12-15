/**
 * acgl2 glow lights, the loader feed and its lifetime WITHOUT dats: a hand-built landblock whose LandblockInfo lists statics of one lit Setup, run through the real
 * `Acgl2` / `WorldLoader` / `GlowIndex` (only the Setup a static names is stubbed: `lib.setupOf` hands back a Setup with one light, so no dat is needed).
 *
 * Pins what the runtime holds, not what the loader computes about itself:
 *   - every static whose Setup carries a light leaves a glow light at the static's frame, in the render axes (x, z up, y) with the block's origin added;
 *   - the pre-acgl2 dedupe: a stab listed twice (same Setup, same place to the centimetre) lights once and takes one pick slot, while the same Setup elsewhere is a second lamp;
 *   - the lifetime: dropping a block's objects (`setObjectsLoaded(id, false)`, the ring moved away) and unloading the block (`unloadBlock`) both remove the block's lights from the index
 *     AND from the pick, and a reload does not double them (a rebuild replaces the block's entry).
 *
 * Mutation proofs (each run in a copy, never by editing the worktree): the dedupe `glowSeen` check removed (the dedupe test); the `glow.dropBlock` call removed from `clearBlockObjects`
 * (the objects-ring test); the one removed from `unloadBlock` (the unload test); `glow.setBlock` removed from `buildObjects` (the feed test).
 */
import { describe, expect, it } from 'vitest';
import { Acgl2, BLOCK_SIZE, GLOW_OFFSET, type Acgl2Dats } from '../packages/acgl2/src/index.js';
import { noteDatMiss } from '../packages/dat-parser/src/streaming/DatMiss.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const BX = 0x80, BY = 0x80;
const blockId = ((BX << 24) | (BY << 16) | 0xffff) >>> 0;
const infoId = ((BX << 24) | (BY << 16) | 0xfffe) >>> 0;
const OX = BX * BLOCK_SIZE, OZ = BY * BLOCK_SIZE;
const LAMP_SETUP = 0x02000001;

/** A listed file reads its bytes once resident; an unlisted one reads null (no miss). The part of `StreamedDat` the loader needs. */
class Dat {
  readonly files = new Map<number, ArrayBuffer>();
  add(id: number, bytes: ArrayBuffer): this { this.files.set(id, bytes); return this; }
  getFileData(id: number): ArrayBuffer | null { const f = this.files.get(id); if (!f) { if (id === LAMP_SETUP) noteDatMiss(); return null; } return f.slice(0); }
  hasFile(id: number): boolean { return this.files.has(id); }
  isResident(id: number): boolean { return this.files.has(id); }
}

function landblockBytes(id: number): ArrayBuffer {
  const buf = new ArrayBuffer(252);
  const dv = new DataView(buf);
  dv.setUint32(0, id, true);
  dv.setUint32(4, 1, true);
  for (let i = 0; i < 81; i++) dv.setUint8(8 + 162 + i, 10);
  return buf;
}
/** A LandblockInfo with one static of `stabId` per position (AC x, y, z; identity orientation) and no buildings. */
function infoBytes(id: number, stabId: number, at: Array<[number, number, number]>): ArrayBuffer {
  const buf = new ArrayBuffer(12 + at.length * 32 + 4);
  const dv = new DataView(buf);
  let o = 0;
  dv.setUint32(o, id, true); o += 4;
  dv.setUint32(o, 0, true); o += 4; // numCells
  dv.setUint32(o, at.length, true); o += 4;
  for (const [x, y, z] of at) {
    dv.setUint32(o, stabId, true); o += 4;
    dv.setFloat32(o, x, true); dv.setFloat32(o + 4, y, true); dv.setFloat32(o + 8, z, true);
    dv.setFloat32(o + 12, 1, true); // orientation w
    o += 28;
  }
  return buf;
}

/** A world over a streamed block with `at` statics of the lit Setup; the Setup has one light 2 m above its origin (AC z). */
function world(at: Array<[number, number, number]>) {
  const cell = new Dat().add(blockId, landblockBytes(blockId)).add(infoId, infoBytes(infoId, LAMP_SETUP, at));
  const a = new Acgl2({ gl: createFakeGl().gl });
  expect(a.finishPrograms()).toBeNull();
  const region = {
    landDefs: { landHeightTable: new Float32Array(256).map((_, i) => i * 2) },
    terrainInfo: { landSurfaces: { texMerge: { terrainDesc: [], cornerTerrainMaps: [], sideTerrainMaps: [], roadMaps: [], baseTexSize: 32 } } },
  };
  a.attachDats({ cell, portal: new Dat(), region } as unknown as Acgl2Dats);
  (a.lib as unknown as { objectFor: () => null }).objectFor = () => null; // no geometry: the statics only carry their lights
  (a.lib as unknown as { setupOf: (id: number) => unknown }).setupOf = (id: number) => id !== LAMP_SETUP ? null : {
    defaultAnimation: 0, sortingSphere: undefined,
    lights: new Map([[0, { viewerSpaceLocation: { origin: { x: 0, y: 0, z: 2 } }, color: 0xffff8040, intensity: 1, falloff: 6 }]]),
  };
  return a;
}

/** The lights the pick writes for a camera (world, render axes): world position, colour, range. */
function picks(a: Acgl2, cam: number[]): Array<{ pos: number[]; range: number }> {
  const t = a.lightTable;
  t.reset(cam);
  const n = a.glow.fill(t, cam, 1);
  const f = new Float32Array(t.bytes.buffer, t.bytes.byteOffset, t.bytes.byteLength >> 2);
  const out = [];
  for (let i = 0; i < n; i++) { const o = (GLOW_OFFSET >> 2) + i * 8; out.push({ pos: [f[o] + cam[0], f[o + 1] + cam[1], f[o + 2] + cam[2]], range: f[o + 3] }); }
  return out;
}
const CAM = [OX + 10, 0, OZ + 10];

describe('acgl2 glow lights: what the loader leaves in the index (no dats)', () => {
  it('a static whose Setup carries a light leaves a glow light at its frame, in render axes with the block origin added, range = falloff * 1.5 * 1.4', () => {
    const a = world([[10, 20, 0.5]]);
    expect(a.loadBlock(blockId, true)).toBe(true);
    expect(a.glow.count).toBe(1);
    const [p] = picks(a, CAM);
    expect(p.pos[0]).toBeCloseTo(OX + 10, 3); // AC x
    expect(p.pos[1]).toBeCloseTo(2.5, 3); // AC z up: the static's z 0.5 plus the light's 2 m
    expect(p.pos[2]).toBeCloseTo(OZ + 20, 3); // AC y
    expect(p.range).toBeCloseTo(6 * 1.5 * 1.4, 4);
  });

  it('the pre-acgl2 dedupe: a stab listed twice at one place lights once (one pick slot), the same Setup at another place is a second lamp', () => {
    const a = world([[10, 20, 0.5], [10, 20, 0.5], [10.004, 20, 0.5], [40, 20, 0.5]]); // the third is within the centimetre: still the same stab
    expect(a.loadBlock(blockId, true)).toBe(true);
    expect(a.glow.count, 'lights indexed').toBe(2);
    const ps = picks(a, CAM);
    expect(ps.length, 'pick slots taken').toBe(2);
    expect(ps.map((p) => Math.round(p.pos[0] - OX)).sort((x, y) => x - y)).toEqual([10, 40]);
  });
});

describe('acgl2 glow lights: a block\'s lights leave with its objects and with the block, and a reload does not double them (no dats)', () => {
  it('objects ring moves away (setObjectsLoaded false): the index and the pick are empty; back: the same lights, not twice', () => {
    const a = world([[10, 20, 0.5], [40, 20, 0.5]]);
    expect(a.loadBlock(blockId, true)).toBe(true);
    expect(a.glow.count).toBe(2);
    a.setObjectsLoaded(blockId, false);
    expect(a.glow.count, 'lights after the objects went').toBe(0);
    expect(a.glow.blockCount).toBe(0);
    expect(picks(a, CAM)).toEqual([]);
    a.setObjectsLoaded(blockId, true);
    expect(a.glow.count, 'lights after the objects came back').toBe(2);
    expect(picks(a, CAM).length).toBe(2);
  });

  it('unloadBlock: the index and the pick are empty, and a reload brings the same two back', () => {
    const a = world([[10, 20, 0.5], [40, 20, 0.5]]);
    expect(a.loadBlock(blockId, true)).toBe(true);
    expect(a.glow.count).toBe(2);
    a.unloadBlock(blockId);
    expect(a.glow.count, 'lights after the block unloaded').toBe(0);
    expect(a.glow.blockCount).toBe(0);
    expect(picks(a, CAM)).toEqual([]);
    expect(a.loadBlock(blockId, true)).toBe(true);
    expect(a.glow.count).toBe(2);
  });
});
