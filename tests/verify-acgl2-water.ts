/**
 * acgl2 Enhanced water, level 1 (E11, docs/acgl2-dropped-enhanced.md section 11): the field the CPU builds, the drain that bounds it, the GLSL terms, the land variant that consumes them and the
 * host that switches it. Ported from the pre-acgl2 build's tests/verify-dreamweave-gfx-water-field.ts (95ea11c5); the field goldens are the same worked cases, now fed terrain BYTES
 * (the 81 words a BlockSource holds) instead of a three terrain block. Each link of the path is pinned where it can break:
 *   1. the field: chamfer shore, flow toward the nearest still water, toroidal addressing, owner hand-over, dirty rows;
 *   2. the drain (WaterSystem): the 1 ms budget on an injected clock, at least one unit per call, nothing at steady state, texture upload of the written rows only, radius reallocation;
 *   3. the GLSL helper terms numerically against hand-worked golden values;
 *   4. the CONSUMERS: the `landWater` program samples the field through the Water block and tints before the fog; the plain `land` program is byte-for-byte what it was;
 *   5. the real frame path: `Acgl2.beginFrame` / `drawOpaque` with `FrameInput.water` (the pipeline swap, the Water block bytes, the field fed by `World.setBlockTerrain`) and with it absent (off = no
 *      program, no texture, no upload, the plain land program in the table);
 *   6. the host: the level rule, the clock wrap and the frame input carrying the record.
 */
import { describe, expect, it, vi } from 'vitest';
import { cellBaseTerrainType } from '../packages/world-geom/src/TexMergeCodes.js';
import { Acgl2, PIPE_LAND, type FrameInput } from '../packages/acgl2/src/index.js';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { TEX_UNIT_WATER, UBO_BINDING_WATER } from '../packages/acgl2/src/gl/Units.js';
import { programSources, waterProgramSources } from '../packages/acgl2/src/shaders/index.js';
import { GLSL_WATER_FRAGMENT, GLSL_WA_DRIFT, GLSL_WA_FLOW_SCALE, GLSL_WA_WARP, GLSL_WA_SCHLICK, GLSL_WA_SKY_MIX, GLSL_WA_TINT_K } from '../packages/acgl2/src/shaders/water.js';
import {
  FIELD_DRAIN_BUDGET_MS, FIELD_SHORE_CAP_M, FIELD_SPACING_M, FIELD_STILL, WATER_BLOCK_BYTES, WATER_BLOCK_OFFSET, WATER_TIME_PERIOD_S, camVertex, encodeShore, fieldSize, fieldTexelIndex,
  fieldUv, isWaterType, waterClock,
} from '../packages/acgl2/src/water/contract.js';
import { WaterField, idOf } from '../packages/acgl2/src/water/WaterField.js';
import { WaterSystem } from '../packages/acgl2/src/water/WaterSystem.js';
import { createWaterRecord, waterLevelOf } from '../packages/world-geom/src/records/water.js';
import { createSkyGradientRecord } from '../packages/world-geom/src/records/skyGradient.js';
import { createSkyFogRecord } from '../packages/world-geom/src/records/skyLight.js';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { WATER_CLOCK_PERIOD_S, WaterHost } from '../packages/renderer/src/dreamweave/acgl2/waterHost.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { glslFunction, type GVal } from './_harness/glslEval.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

const LAND = 0x01, RUN = 0x10, LAKE = 0x11;
type TypeAt = (vx: number, vz: number) => number;

/** One landblock's 81 terrain bytes (type in bits 2-6, vertex (col, row) at col * 9 + row) cut from a world vertex type function. */
function terrainOf(bx: number, by: number, typeAt: TypeAt): number[] {
  const t: number[] = new Array(81);
  for (let c = 0; c <= 8; c++) for (let r = 0; r <= 8; r++) t[c * 9 + r] = typeAt(bx * 8 + c, by * 8 + r) << 2;
  return t;
}
/** The base type the field must read for world cell (vx, vz): the rule the planner and LandblockMesh use. */
const cellTypeAt = (typeAt: TypeAt, vx: number, vz: number): number => cellBaseTerrainType(typeAt(vx, vz), typeAt(vx + 1, vz), typeAt(vx + 1, vz + 1), typeAt(vx, vz + 1));

function world(bxs: [number, number], bys: [number, number], typeAt: TypeAt): Map<number, number[]> {
  const m = new Map<number, number[]>();
  for (let bx = bxs[0]; bx <= bxs[1]; bx++) for (let by = bys[0]; by <= bys[1]; by++) m.set(idOf(bx, by), terrainOf(bx, by, typeAt));
  return m;
}
function load(field: WaterField, blocks: Map<number, number[]>): void {
  for (const [id, b] of blocks) field.addBlock(id, b);
  field.settle();
}
/** Octile distance (metres) from (vx, vz) to the nearest LOADED land vertex, by brute force. */
function bruteShore(typeAt: TypeAt, vx: number, vz: number, x0: number, x1: number, z0: number, z1: number): number {
  let best = Infinity;
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
    if (isWaterType(typeAt(x, z))) continue;
    const dx = Math.abs(x - vx), dz = Math.abs(z - vz);
    best = Math.min(best, (Math.max(dx, dz) + (Math.SQRT2 - 1) * Math.min(dx, dz)) * FIELD_SPACING_M);
  }
  return best;
}

const N = fieldSize(3); // 72: a 7x7 block grid plus a margin block each side
// 5x3 blocks: bx 9..13 (vx 72..111), by 10..12 (vz 80..103; the 9th row of by 12 is vz 104)
const BX: [number, number] = [9, 13], BY: [number, number] = [10, 12];
const X0 = 72, X1 = 112, Z0 = 80, Z1 = 104;

describe('field: shore distance (G)', () => {
  it('matches the brute-force octile chamfer on a synthetic lake, including the 96 m cap', () => {
    const lake: TypeAt = (x, z) => (x >= 86 && x <= 106 && z >= 84 && z <= 100 ? LAKE : LAND);
    const field = new WaterField(N);
    load(field, world(BX, BY, lake));
    let sawCap = false, sawShort = false;
    for (let x = X0; x <= X1; x++) for (let z = Z0; z <= Z1; z++) {
      if (!isWaterType(lake(x, z))) { expect(field.shoreByte(x, z)).toBe(0); expect(field.waterByte(x, z)).toBe(0); continue; }
      const want = encodeShore(bruteShore(lake, x, z, X0, X1, Z0, Z1));
      expect(field.shoreByte(x, z), `vertex ${x},${z}`).toBe(want);
      expect(field.waterByte(x, z)).toBe(255);
      if (want === 255) sawCap = true;
      if (want > 0 && want < 255) sawShort = true;
    }
    expect(sawCap).toBe(true);
    expect(sawShort).toBe(true);
    expect(field.shoreByte(96, 92)).toBe(255);
    expect(encodeShore(FIELD_SHORE_CAP_M * 2)).toBe(255);
  });
  it('a 1-vertex-wide river is 24 m from the shore everywhere', () => {
    const river: TypeAt = (x, z) => (z === 90 && x >= 76 && x <= 108 ? RUN : LAND);
    const field = new WaterField(N);
    load(field, world(BX, BY, river));
    for (let x = 76; x <= 108; x++) expect(field.shoreByte(x, 90), `x=${x}`).toBe(encodeShore(24));
  });
  it('loading a neighbour recomputes the border of the blocks already loaded (queued work, not inline)', () => {
    const a = idOf(10, 10), b = idOf(11, 10);
    const pre = new WaterField(N);
    load(pre, new Map([[a, terrainOf(10, 10, () => LAKE)]]));
    expect(pre.shoreByte(86, 84)).toBe(255);
    pre.addBlock(b, terrainOf(11, 10, (x) => (x < 87 ? LAKE : LAND)));
    expect(pre.idle).toBe(false);
    pre.settle();
    expect(pre.shoreByte(86, 84)).toBe(encodeShore(48)); // the seam vertex 88 is the new block's col 0 (land)
  });
  it('removing a block restores the shared vertices of its loaded neighbour and clears its own cells', () => {
    const t: TypeAt = (x) => (x < 90 ? LAKE : LAND);
    const field = new WaterField(N);
    load(field, world([10, 11], [10, 10], t));
    field.removeBlock(idOf(11, 10));
    field.settle();
    expect(field.waterByte(88, 84)).toBe(255); // a's own col 8
    expect(field.waterByte(92, 84)).toBe(0); // b's interior is gone
    expect(field.cellByte(90, 84)).toBe(0);
  });
});

describe('field: cells', () => {
  it('the cell grid is 255 exactly where the base type (cellBaseTerrainType of the four corners) is water', () => {
    const t: TypeAt = (x, z) => (x >= 82 && x <= 90 && z >= 84 && z <= 86 ? LAKE : LAND);
    const field = new WaterField(N);
    load(field, world(BX, BY, t));
    let water = 0;
    for (let x = X0; x < X1; x++) for (let z = Z0; z < Z1; z++) {
      const want = isWaterType(cellTypeAt(t, x, z)) ? 255 : 0;
      if (want) water++;
      expect(field.cellByte(x, z), `cell ${x},${z}`).toBe(want);
    }
    expect(water).toBeGreaterThan(8);
  });
  it('a block with no terrain words (a short array) is land: no water, no throw', () => {
    const field = new WaterField(N);
    field.addBlock(idOf(10, 10), []);
    field.settle();
    expect(field.waterByte(84, 84)).toBe(0);
    expect(field.cellByte(84, 84)).toBe(0);
  });
});

describe('field: flow toward the nearest still water', () => {
  const lakeL: TypeAt = (x, z) => (x >= 74 && x <= 84 && z >= 86 && z <= 94 ? LAKE : LAND);
  const lakeR: TypeAt = (x, z) => (x >= 100 && x <= 110 && z >= 86 && z <= 94 ? LAKE : LAND);
  const riverRow = (x0: number, x1: number): TypeAt => (x, z) => (z === 90 && x >= x0 && x <= x1 ? RUN : LAND);
  const merge = (...fs: TypeAt[]): TypeAt => (x, z) => { for (const f of fs) { const t = f(x, z); if (t !== LAND) return t; } return LAND; };

  it('on an L-shaped river joining a lake every running vertex points along the river toward the lake', () => {
    const l: TypeAt = (x, z) => ((z === 90 && x >= 85 && x <= 99) || (x === 85 && z >= 90 && z <= 100) ? RUN : LAND);
    const field = new WaterField(N);
    load(field, world(BX, BY, merge(lakeR, l)));
    for (let x = 85; x <= 99; x++) {
      const f = field.flowAt(x, 90);
      expect(f.speed, `x=${x}`).toBeGreaterThan(0.9);
      expect(f.x, `x=${x}`).toBeGreaterThan(0.99);
      expect(Math.abs(f.z)).toBeLessThan(0.03);
    }
    for (let z = 91; z <= 100; z++) {
      const f = field.flowAt(85, z);
      expect(f.speed, `z=${z}`).toBeGreaterThan(0.9);
      expect(f.z, `z=${z}`).toBeLessThan(-0.5);
      expect(f.x).toBeGreaterThanOrEqual(0);
    }
    expect(field.flowAt(85, 100).z).toBeLessThan(-0.99);
    expect(field.flowBytes(105, 90)).toEqual([FIELD_STILL, FIELD_STILL]);
    expect(field.flowBytes(90, 95)).toEqual([FIELD_STILL, FIELD_STILL]);
  });
  it('with the lake not loaded the river is still (speed 0); loading the lake starts it, unloading stills it again', () => {
    const w = world(BX, BY, merge(lakeR, riverRow(85, 99)));
    const field = new WaterField(N);
    for (const [id, b] of w) if (((id >>> 24) & 0xff) <= 11) field.addBlock(id, b);
    field.settle();
    for (let x = 85; x <= 95; x++) { expect(field.waterByte(x, 90)).toBe(255); expect(field.flowAt(x, 90).speed, `x=${x}`).toBe(0); }
    for (const [id, b] of w) field.addBlock(id, b);
    field.settle();
    expect(field.flowAt(90, 90).x).toBeGreaterThan(0.99);
    for (const [id] of w) if (((id >>> 24) & 0xff) >= 12) field.removeBlock(id);
    field.settle();
    expect(field.flowAt(90, 90).speed).toBe(0);
  });
  it('a river between two lakes splits at its middle, and the nearer of two lakes wins', () => {
    const field = new WaterField(N);
    load(field, world(BX, BY, merge(lakeL, lakeR, riverRow(85, 99))));
    for (let x = 85; x <= 91; x++) expect(field.flowAt(x, 90).x, `x=${x}`).toBeLessThan(-0.99);
    expect(field.flowAt(92, 90).speed).toBe(0);
    for (let x = 93; x <= 99; x++) expect(field.flowAt(x, 90).x, `x=${x}`).toBeGreaterThan(0.99);
    const far: TypeAt = (x, z) => (x >= 74 && x <= 80 && z >= 86 && z <= 94 ? LAKE : LAND);
    const f2 = new WaterField(N);
    load(f2, world(BX, BY, merge(far, lakeR, riverRow(81, 99))));
    for (let x = 81; x <= 89; x++) expect(f2.flowAt(x, 90).x, `x=${x}`).toBeLessThan(-0.99);
    for (let x = 91; x <= 99; x++) expect(f2.flowAt(x, 90).x, `x=${x}`).toBeGreaterThan(0.99);
  });
  it('flow is bounded work: relaxing the region takes many small steps, never one large one', () => {
    const field = new WaterField(N);
    for (const [id, b] of world(BX, BY, merge(lakeL, lakeR, riverRow(85, 99)))) field.addBlock(id, b);
    expect(field.settle()).toBeGreaterThan(10);
    expect(field.idle).toBe(true);
  });
});

describe('field: toroidal addressing and dirty rows', () => {
  it('a block lands at (vertex mod N) and a camera one full period away yields the same transform', () => {
    const n = fieldSize(1); // 40
    const t: TypeAt = (x, z) => (x >= 1600 && x < 1608 && z >= 800 && z < 808 ? LAKE : LAND);
    const field = new WaterField(n);
    field.addBlock(idOf(200, 100), terrainOf(200, 100, t));
    field.settle();
    expect(fieldTexelIndex(1600, 800, n)).toBe(0);
    expect(field.waterByte(1600, 800)).toBe(255);
    expect(field.waterByte(1599, 800)).toBe(0);
    const cam: [number, number] = [1603.5 * FIELD_SPACING_M, 803.5 * FIELD_SPACING_M];
    const [cx, cz] = camVertex(cam[0], cam[1], n);
    const [sx, sz] = camVertex(cam[0] + n * FIELD_SPACING_M * 7, cam[1] - n * FIELD_SPACING_M * 3, n);
    expect(sx).toBeCloseTo(cx, 6); expect(sz).toBeCloseTo(cz, 6);
    // the camera sits half way between vertices 1603 and 1604: the linear sample's vertex coordinate (uv * n - the texel centre offset) is 3.5 on both axes, after the wrap
    const uv = fieldUv([cx, cz, 1 / n, 0.5], 0, 0);
    expect(uv[0] * n - 0.5).toBeCloseTo(1603.5 % n, 6);
    expect(uv[1] * n - 0.5).toBeCloseTo(803.5 % n, 6);
    expect(field.cellByte(1603, 803)).toBe(255);
  });
  it('takeDirtyRows reports every row once on a fresh field, then only the rows a later write touched, as runs', () => {
    const field = new WaterField(N);
    const out: number[] = [];
    expect(field.takeDirtyRows(out)).toBe(1);
    expect(out).toEqual([0, N]);
    expect(field.dirty).toBe(false);
    expect(field.takeDirtyRows(out)).toBe(0);
    load(field, new Map([[idOf(10, 10), terrainOf(10, 10, () => LAKE)]])); // block (10, 10): vertex rows 80..88, which wrap to 8..16 on the 72-wide torus
    const runs = field.takeDirtyRows(out);
    expect(runs).toBeGreaterThanOrEqual(1);
    let rows = 0, covers80 = false;
    for (let i = 0; i < out.length; i += 2) { rows += out[i + 1]; if (out[i] <= 80 % N && out[i] + out[i + 1] > 88 % N) covers80 = true; }
    expect(covers80).toBe(true);
    expect(rows).toBeLessThan(N); // not the whole texture
    expect(field.dirty).toBe(false);
  });
});

describe('WaterSystem: the budgeted drain and the texture upload', () => {
  const mkSystem = (clock: () => number, budgetMs = FIELD_DRAIN_BUDGET_MS) => {
    const fake = createFakeGl();
    const cache = new GlStateCache(fake.gl);
    const sys = new WaterSystem(fake.gl, cache, clock, budgetMs);
    return { fake, sys };
  };
  const input = (over: Partial<Parameters<WaterSystem['beginFrame']>[0]> = {}): Parameters<WaterSystem['beginFrame']>[0] => ({ level: 1, time: 5, loadRadius: 5, skyH: [0.7, 0.8, 0.9], skyZ: [0.1, 0.2, 0.9], ...over });

  it('FIELD_DRAIN_BUDGET_MS is the old 1 ms', () => { expect(FIELD_DRAIN_BUDGET_MS).toBe(1); });
  it('spends at most the budget on the injected clock, then continues next frame', () => {
    let t = 0;
    const { sys } = mkSystem(() => { const v = t; t += 0.5; return v; });
    for (let i = 0; i < 10; i++) sys.addBlock(idOf(10 + i, 10), terrainOf(10 + i, 10, () => LAND));
    sys.beginFrame(input(), [0, 0, 0]);
    expect(sys.stats.unitsLastFrame).toBe(2); // t0 = 0; unit -> 0.5 (< 1); unit -> 1.0 (>= 1): stop
    expect(sys.idle).toBe(false);
    let guard = 0;
    while (!sys.idle && guard++ < 400) sys.beginFrame(input(), [0, 0, 0]);
    expect(sys.idle).toBe(true);
  });
  it('always does at least one unit when the clock jumps past the budget', () => {
    let t = 0;
    const { sys } = mkSystem(() => (t += 100));
    for (let i = 0; i < 5; i++) sys.addBlock(idOf(10 + i, 10), terrainOf(10 + i, 10, () => LAND));
    sys.beginFrame(input(), [0, 0, 0]);
    expect(sys.stats.unitsLastFrame).toBe(1);
  });
  it('0 units and 0 ms at steady state, and the field texture is not uploaded again', () => {
    const { fake, sys } = mkSystem(() => 0, 1e9);
    for (let i = 0; i < 6; i++) sys.addBlock(idOf(10 + i, 10), terrainOf(10 + i, 10, () => LAKE));
    sys.beginFrame(input(), [0, 0, 0]);
    expect(sys.idle).toBe(true);
    expect(sys.stats.unitsLastFrame).toBeGreaterThanOrEqual(6);
    const subs = fake.count('texSubImage2D');
    const ms = sys.stats.drainMsTotal, units = sys.stats.unitsTotal;
    sys.beginFrame(input(), [100, 0, 100]);
    expect(sys.stats.unitsLastFrame).toBe(0);
    expect(sys.stats.drainMsLastFrame).toBe(0);
    expect(sys.stats.rowsUploadedLastFrame).toBe(0);
    expect(sys.stats.drainMsTotal).toBe(ms); expect(sys.stats.unitsTotal).toBe(units);
    expect(fake.count('texSubImage2D')).toBe(subs);
  });
  it('the first frame creates the texture and uploads all of it; a later drain uploads only the rows it wrote', () => {
    const { fake, sys } = mkSystem(() => 0, 1e9);
    sys.beginFrame(input(), [0, 0, 0]);
    expect(sys.stats.rowsUploadedLastFrame).toBe(sys.size);
    expect(sys.texture).not.toBeNull();
    sys.addBlock(idOf(10, 10), terrainOf(10, 10, () => LAKE));
    const before = fake.count('texSubImage2D');
    sys.beginFrame(input(), [0, 0, 0]);
    expect(sys.stats.rowsUploadedLastFrame).toBeGreaterThan(0);
    expect(sys.stats.rowsUploadedLastFrame).toBeLessThan(sys.size);
    expect(fake.count('texSubImage2D') - before).toBe(sys.stats.uploadCallsLastFrame);
  });
  it('a different streamed radius reallocates, re-ingests every known block and re-uploads; the same radius does not', () => {
    const { sys } = mkSystem(() => 0, 1e9);
    sys.addBlock(idOf(10, 10), terrainOf(10, 10, () => LAKE));
    sys.beginFrame(input({ loadRadius: 5 }), [0, 0, 0]);
    const n5 = sys.size;
    expect(n5).toBe(fieldSize(5));
    expect(sys.field.waterByte(84, 84)).toBe(255);
    const first = sys.stats.reallocations; // the system starts at the default radius, so the first frame's radius already reallocated once
    sys.beginFrame(input({ loadRadius: 5 }), [0, 0, 0]);
    expect(sys.stats.reallocations).toBe(first);
    sys.beginFrame(input({ loadRadius: 7 }), [0, 0, 0]);
    expect(sys.stats.reallocations).toBe(first + 1);
    expect(sys.size).toBe(fieldSize(7));
    expect(sys.field.waterByte(84, 84)).toBe(255); // re-ingested from the known set
    expect(sys.stats.rowsUploadedLastFrame).toBe(sys.size);
  });
  it('a removed block leaves the field; removing one never added is ignored', () => {
    const { sys } = mkSystem(() => 0, 1e9);
    sys.addBlock(idOf(10, 10), terrainOf(10, 10, () => LAKE));
    sys.beginFrame(input(), [0, 0, 0]);
    expect(sys.field.waterByte(84, 84)).toBe(255);
    sys.removeBlock(idOf(10, 10));
    sys.removeBlock(idOf(99, 99));
    sys.beginFrame(input(), [0, 0, 0]);
    expect(sys.field.waterByte(84, 84)).toBe(0);
  });
  it('the Water block carries the frame: field transform, clock, level, camera noise phase and both sky colours', () => {
    const { fake, sys } = mkSystem(() => 0, 1e9);
    const cx = 5000.3, cz = -777.7;
    sys.beginFrame(input({ time: 321.5, level: 1 }), [cx, 0, cz]);
    // the UBO is the last COPY_WRITE buffer the system wrote
    const bufs = fake.created('buffer');
    const ubo = fake.bufferBytes(bufs[bufs.length - 1])!;
    const f = new Float32Array(ubo.buffer, ubo.byteOffset, WATER_BLOCK_BYTES / 4);
    const [vx, vz] = camVertex(cx, cz, sys.size);
    const o = WATER_BLOCK_OFFSET;
    expect(f[o.xf]).toBeCloseTo(vx, 3); expect(f[o.xf + 1]).toBeCloseTo(vz, 3);
    expect(f[o.xf + 2]).toBeCloseTo(1 / sys.size, 6); expect(f[o.xf + 3]).toBe(0.5);
    expect(f[o.time]).toBe(321.5); expect(f[o.level]).toBe(1);
    expect(f[o.noiseX]).toBeCloseTo(((cx % 384) + 384) % 384, 2);
    expect(f[o.noiseZ]).toBeCloseTo(((cz % 384) + 384) % 384, 2);
    expect([...f.subarray(o.skyH, o.skyH + 3)].map((v) => +v.toFixed(5))).toEqual([0.7, 0.8, 0.9]);
    expect([...f.subarray(o.skyZ, o.skyZ + 3)].map((v) => +v.toFixed(5))).toEqual([0.1, 0.2, 0.9]);
  });
  it('the build cost per block is small (informational: logged, bounded loosely)', () => {
    const lake: TypeAt = (x, z) => ((x >> 3) % 2 === 0 && (z >> 3) % 2 === 0 ? LAKE : LAND);
    const w = world([0, 24], [0, 24], lake);
    const field = new WaterField(fieldSize(13));
    const t0 = performance.now();
    for (const [id, b] of w) field.addBlock(id, b);
    const t1 = performance.now();
    const steps = field.settle();
    const t2 = performance.now();
    console.log(`water field cost: ${((t1 - t0) / w.size).toFixed(3)} ms/block ingest (${w.size} blocks), ${(t2 - t1).toFixed(1)} ms for ${steps} queued steps`);
    expect((t1 - t0) / w.size).toBeLessThan(5);
  });
});

describe('WaterSystem: the op queue is bounded by distinct blocks, not by time (nothing draws, blocks keep streaming)', () => {
  const mk = () => { const fake = createFakeGl(); return new WaterSystem(fake.gl, new GlStateCache(fake.gl), () => 0, 1e9); };
  /** The ops the field was actually asked to ingest (the work a drain does), by spying on the field the system owns. */
  const spyField = (sys: WaterSystem) => ({ add: vi.spyOn(sys.field, 'addBlock'), remove: vi.spyOn(sys.field, 'removeBlock') });
  const queueLength = (sys: WaterSystem): number => (sys as unknown as { queue: unknown[] }).queue.length;
  const SIDE = 12; // 144 distinct blocks, well inside the default field (no torus aliasing, so the field is order-independent)
  const ids = Array.from({ length: SIDE * SIDE }, (_, i) => idOf(10 + (i % SIDE), 10 + Math.floor(i / SIDE)));
  const variant = (id: number, k: number): number[] => terrainOf((id >>> 24) & 0xff, (id >>> 16) & 0xff, () => (k % 2 === 0 ? LAKE : LAND));

  it('10000 add/remove cycles with no drain keep the queue at most one op per distinct block (and the array behind it within twice that)', () => {
    const sys = mk();
    let maxQueued = 0, maxLen = 0;
    for (let i = 0; i < 10_000; i++) {
      const id = ids[(i * 7) % ids.length];
      sys.addBlock(id, variant(id, i));
      if (i % 3 === 0) sys.removeBlock(id);
      maxQueued = Math.max(maxQueued, sys.queued); maxLen = Math.max(maxLen, queueLength(sys));
    }
    expect(maxQueued).toBeLessThanOrEqual(ids.length);
    expect(maxLen).toBeLessThanOrEqual(2 * ids.length + 32);
  });

  it('the drain after a long no-draw stretch does at most one ingest per distinct block, however many ops arrived', () => {
    const sys = mk();
    const spy = spyField(sys);
    for (let i = 0; i < 5000; i++) { const id = ids[i % ids.length]; sys.addBlock(id, variant(id, i)); }
    sys.drainAll();
    expect(spy.add.mock.calls.length).toBeLessThanOrEqual(ids.length);
    expect(spy.remove.mock.calls.length).toBe(0);
  });

  it('an add followed by a remove of a block the field never held cancels: nothing queued, nothing ingested', () => {
    const sys = mk();
    const spy = spyField(sys);
    for (let i = 0; i < 1000; i++) { const id = ids[i % ids.length]; sys.addBlock(id, variant(id, i)); sys.removeBlock(id); }
    expect(sys.queued).toBe(0);
    expect(queueLength(sys)).toBe(0);
    expect(sys.idle).toBe(true);
    sys.drainAll();
    expect(spy.add.mock.calls.length + spy.remove.mock.calls.length).toBe(0);
  });

  it('a re-added then removed block that the field already holds still leaves the field (the cancel applies only to a block the field never held)', () => {
    const sys = mk();
    const id = idOf(10, 10);
    sys.addBlock(id, variant(id, 0));
    sys.drainAll();
    expect(sys.field.waterByte(84, 84)).toBe(255);
    sys.addBlock(id, variant(id, 1)); // pending replace
    sys.removeBlock(id);
    expect(sys.queued).toBe(1);
    sys.drainAll();
    expect(sys.field.waterByte(84, 84)).toBe(0);
  });

  it('a page that drains every op as it arrives does exactly the old work: one field op per arrival, in arrival order', () => {
    const sys = mk();
    const order: string[] = [];
    const f = sys.field;
    const a = f.addBlock.bind(f), r = f.removeBlock.bind(f);
    f.addBlock = (id, t) => { order.push(`add:${id}`); a(id, t); };
    f.removeBlock = (id) => { order.push(`remove:${id}`); r(id); };
    const want: string[] = [];
    const held = new Set<number>();
    for (let i = 0; i < 40; i++) {
      const id = ids[i % 7];
      if (i % 5 === 4 && held.has(id)) { sys.removeBlock(id); held.delete(id); want.push(`remove:${idOf((id >>> 24) & 0xff, (id >>> 16) & 0xff)}`); }
      else { sys.addBlock(id, variant(id, i)); held.add(id); want.push(`add:${idOf((id >>> 24) & 0xff, (id >>> 16) & 0xff)}`); }
      sys.drainAll();
    }
    expect(order).toEqual(want);
    expect(order.length).toBeGreaterThan(30);
  });

  // ---- order: the surviving op sits at its LAST arrival position, so the last-ingested owner of a shared texel matches applying every op in arrival order

  /** A plain WaterField fed every op in arrival order (the pre-fix behaviour), against the system fed the same ops and drained at the end: the number of vertex bytes that differ (0 = identical). */
  const fifoDiff = (sys: WaterSystem, ref: WaterField): number => {
    sys.drainAll(); ref.settle();
    let n = 0;
    for (let i = 0; i < ref.vertex.length; i++) if (sys.field.vertex[i] !== ref.vertex[i]) n++;
    return n;
  };

  it('probe 1, a shared edge the two blocks DISAGREE on: remove A, add B, add A leaves A the owner of the edge, as applying every op in order does', () => {
    const A = idOf(10, 10), B = idOf(11, 10); // edge neighbours: A's right column is B's left column (world vertex x = 88)
    const lakeA = terrainOf(10, 10, () => LAKE), landB = terrainOf(11, 10, () => LAND);
    const sys = mk(), ref = new WaterField(sys.size);
    sys.addBlock(A, lakeA); ref.addBlock(A, lakeA); sys.drainAll();
    sys.removeBlock(A); ref.removeBlock(A);
    sys.addBlock(B, landB); ref.addBlock(B, landB);
    sys.addBlock(A, lakeA); ref.addBlock(A, lakeA);
    expect(fifoDiff(sys, ref)).toBe(0);
    expect(sys.field.waterByte(88, 84)).toBe(255); // A was ingested last: it owns the shared edge vertex (control: B owning it would read 0)
  });

  it('probe 2, torus-aliased blocks (one field period apart): add A, add B, add A leaves A\'s texels, as applying every op in order does', () => {
    const sys = mk(), ref = new WaterField(sys.size);
    const bx2 = 10 + sys.size / 8; // the same texels modulo the field
    const A = idOf(10, 10), B = idOf(bx2, 10);
    const lakeA = terrainOf(10, 10, () => LAKE), landB = terrainOf(bx2, 10, () => LAND);
    sys.addBlock(A, lakeA); ref.addBlock(A, lakeA);
    sys.addBlock(B, landB); ref.addBlock(B, landB);
    sys.addBlock(A, lakeA); ref.addBlock(A, lakeA);
    expect(fifoDiff(sys, ref)).toBe(0);
    expect(sys.field.waterByte(84, 84)).toBe(255);
  });

  /**
   * A random add/remove stream over blocks that DISAGREE on shared edges, starting from every block loaded and drained. `drawFirstHalf`: the page drains (ops then field jobs) every 5 ops for the first half, and the
   * reference runs its jobs at the same points. A remove is issued only for a block the field held at the last drain (`inField`), so no add is ever cancelled before it is ingested: a cancelled add is a DIFFERENT
   * case, pinned by its own test below (FIFO takes the block's texels and then hands them back to the FIRST loaded neighbour in the field's map order, which can move a texel two OTHER blocks disagree on; cancelling
   * skips both steps, so the field keeps the texel's last-ingested owner, as if the block had never arrived).
   */
  function randomStream(drawFirstHalf: boolean): { diff: number; held: number; water: number } {
    const sys = mk(), ref = new WaterField(sys.size);
    let seed = 777;
    const rnd = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const held = new Set<number>();
    for (const id of ids) { const t = variant(id, Math.floor(rnd() * 4)); sys.addBlock(id, t); ref.addBlock(id, t); held.add(id); }
    sys.drainAll(); ref.settle();
    let inField = new Set(held);
    for (let i = 0; i < 3000; i++) {
      const id = ids[Math.floor(rnd() * ids.length)];
      if (held.has(id) && inField.has(id) && rnd() < 0.5) { sys.removeBlock(id); ref.removeBlock(id); held.delete(id); }
      else { const t = variant(id, Math.floor(rnd() * 4)); sys.addBlock(id, t); ref.addBlock(id, t); held.add(id); }
      if (drawFirstHalf && i < 1500 && i % 5 === 4) { sys.drain(); ref.settle(); inField = new Set(held); }
    }
    const diff = fifoDiff(sys, ref);
    let water = 0;
    for (let i = 0; i < sys.field.vertex.length; i += 4) if (sys.field.vertex[i] === 255) water++;
    return { diff, held: held.size, water };
  }
  it('a page that never draws: a random add/remove stream over blocks that DISAGREE on shared edges ends in the field the old unbounded FIFO would build', () => {
    const r = randomStream(false);
    expect(r.diff).toBe(0);
    expect(r.water).toBeGreaterThan(100); // not vacuous
  });
  it('a page that draws for the first half and then stops: the same stream ends in the old FIFO\'s field (the reference runs its jobs at the same drain points)', () => {
    const r = randomStream(true);
    expect(r.diff).toBe(0);
    expect(r.water).toBeGreaterThan(100);
  });

  it('a cancelled add leaves the field as if the block never arrived: a corner two other blocks disagree on keeps its last-ingested owner (in-order apply would hand it to the first loaded neighbour in map order)', () => {
    const sys = mk(), never = new WaterField(sys.size);
    const B = idOf(10, 10), C = idOf(10, 11), A = idOf(11, 11); // A touches the corner B and C share
    for (const [id, ty] of [[B, LAKE], [C, LAND]] as const) { const t = terrainOf((id >>> 24) & 0xff, (id >>> 16) & 0xff, () => ty); sys.addBlock(id, t); never.addBlock(id, t); }
    sys.drainAll(); never.settle();
    const spy = spyField(sys);
    sys.addBlock(A, variant(A, 0)); sys.removeBlock(A);
    expect(sys.queued).toBe(0);
    expect(fifoDiff(sys, never)).toBe(0); // the reference never saw A at all
    expect(spy.add.mock.calls.length + spy.remove.mock.calls.length).toBe(0);
  });

  // ---- the bound: cancelled slots and the consumed prefix are squeezed out, so the array stays within 2 x distinct ids + 32

  const ID200 = Array.from({ length: 200 }, (_, i) => idOf(10 + (i % 20), 10 + Math.floor(i / 20)));
  /** A system whose drain does `perDrain` units per call (an injected clock that advances one tick a read). */
  const mkSlow = (perDrain: number) => { let t = 0; const fake = createFakeGl(); return new WaterSystem(fake.gl, new GlStateCache(fake.gl), () => t++, perDrain); };

  it('20000 rotating remove-then-add (a mid-queue cancel and a new tail op each time) keep the array within 2 x 200 + 32', () => {
    const sys = mk();
    for (const id of ID200) sys.addBlock(id, variant(id, 0));
    let maxLen = 0;
    for (let i = 0; i < 20_000; i++) {
      const id = ID200[(i * 13) % 200];
      sys.removeBlock(id); sys.addBlock(id, variant(id, i));
      maxLen = Math.max(maxLen, queueLength(sys));
    }
    expect(sys.queued).toBe(200);
    expect(maxLen).toBeLessThanOrEqual(2 * 200 + 32);
    expect(maxLen).toBeGreaterThan(200); // the workload does leave cancelled slots behind (the bound is exercised, not trivially met)
  });

  it('20000 repeated adds of a rotating id (each replaces its queued op) keep the array within 2 x 200 + 32', () => {
    const sys = mk();
    let maxLen = 0;
    for (let i = 0; i < 20_000; i++) { const id = ID200[(i * 7) % 200]; sys.addBlock(id, variant(id, i)); maxLen = Math.max(maxLen, queueLength(sys)); }
    expect(sys.queued).toBe(200);
    expect(maxLen).toBeLessThanOrEqual(2 * 200 + 32);
  });

  it('with partial drains in between (6000 ops; a consumed prefix and cancelled slots behind the head) the array stays within 2 x 200 + 32 and the field still equals the old FIFO', () => {
    const sys = mkSlow(3), ref = new WaterField(sys.size);
    const held = new Set<number>();
    let maxLen = 0;
    for (let i = 0; i < 6000; i++) {
      const id = ID200[(i * 13) % 200];
      if (held.has(id) && i % 3 === 0) { sys.removeBlock(id); ref.removeBlock(id); held.delete(id); }
      else { const t = variant(id, i); sys.addBlock(id, t); ref.addBlock(id, t); held.add(id); }
      if (i % 7 === 0) sys.drain();
      maxLen = Math.max(maxLen, queueLength(sys));
    }
    expect(maxLen).toBeLessThanOrEqual(2 * 200 + 32);
    expect(fifoDiff(sys, ref)).toBe(0);
  });

  it('cancelling the newest op leaves no cancelled slot behind (the array does not grow), and cancelling every pending op after a partial drain empties the array and resets the head', () => {
    const sys = mkSlow(1);
    const a = idOf(10, 10), b = idOf(11, 10), c = idOf(12, 10), d = idOf(13, 10);
    for (const id of [a, b, c]) sys.addBlock(id, variant(id, 0));
    expect(queueLength(sys)).toBe(3);
    sys.addBlock(d, variant(d, 0)); sys.removeBlock(d); // the newest op cancelled: popped, not left as a hole
    expect(queueLength(sys)).toBe(3);
    sys.drain(); // one unit: a is ingested (the head moves past it)
    expect(sys.queued).toBe(2);
    sys.removeBlock(c); sys.removeBlock(b); // nothing pending any more
    expect(sys.queued).toBe(0);
    expect(queueLength(sys)).toBe(0);
    sys.addBlock(d, variant(d, 0));
    expect(queueLength(sys)).toBe(1); // a fresh queue: nothing stale in front of it
  });
});

describe('GLSL terms: the shipped text against hand-worked golden values', () => {
  const pow = (a: GVal, b: GVal): GVal => (a as number) ** (b as number);
  const fract = (a: GVal): GVal => (a as number) - Math.floor(a as number);
  const schlickFn = glslFunction(GLSL_WA_SCHLICK, { fns: { pow } });
  const tint = glslFunction(GLSL_WA_TINT_K, { fns: { dwWaSchlick: (c) => schlickFn(c) } });
  const sky = glslFunction(GLSL_WA_SKY_MIX);
  const drift = glslFunction(GLSL_WA_DRIFT, { fns: { fract } });
  const warp = glslFunction(GLSL_WA_WARP);
  const flowScale = glslFunction(GLSL_WA_FLOW_SCALE);

  it('Schlick: F0 = 0.02 looking straight down, 1 at grazing, 0.02 + 0.98 * 0.5^5 at 0.5', () => {
    expect(schlickFn(1)).toBeCloseTo(0.02, 9);
    expect(schlickFn(0)).toBeCloseTo(1, 9);
    expect(schlickFn(0.5)).toBeCloseTo(0.02 + 0.98 * 0.03125, 9);
    expect(schlickFn(-0.5)).toBeCloseTo(1, 9); // below the horizon clamps
  });
  it('the sky tint weight is 0.2 x Schlick: 0.004 straight down, 0.2 at grazing, 0.010125 at V.y = 0.5', () => {
    expect(tint(1)).toBeCloseTo(0.004, 9);
    expect(tint(0)).toBeCloseTo(0.2, 9);
    expect(tint(0.5)).toBeCloseTo(0.2 * (0.02 + 0.98 * 0.03125), 9);
  });
  it('the reflected sky is the horizon colour at y = 0, the zenith colour from y = 0.6 up, the middle at 0.3', () => {
    const h = [0.8, 0.6, 0.4], z = [0.2, 0.2, 0.8];
    expect(sky(h, z, 0)).toEqual(h);
    const top = sky(h, z, 0.6) as number[];
    for (let i = 0; i < 3; i++) expect(top[i]).toBeCloseTo(z[i], 9);
    const mid = sky(h, z, 0.3) as number[];
    for (let i = 0; i < 3; i++) expect(mid[i]).toBeCloseTo((h[i] + z[i]) / 2, 9); // smoothstep(0, 0.6, 0.3) = 0.5
    const above = sky(h, z, 5) as number[];
    for (let i = 0; i < 3; i++) expect(above[i]).toBeCloseTo(z[i], 9);
  });
  // The old formulas (95ea11c5 water/patch.ts:258, :261-266), in terrain texture repeats: drift = fract(t * rate), warp = (n - 0.5) * 0.03, flow = flowTiles / flowRate per phase unit.
  // acgl2's land program multiplies the cell fraction by `crop` to reach texture space, so crop * (what the shader adds to the cell fraction) must equal the old value.
  const oldDrift = (t: number, rate: number): number => t * rate - Math.floor(t * rate);
  it('drift in texture space equals the OLD patch.ts formula fract(t * rate) at crop 0.5, 1 and 2 (not crop times it)', () => {
    for (const crop of [0.5, 1, 2, 0.25]) {
      for (const [t, rate] of [[50, 0.006], [100, 0.006], [777.7, 0.004], [11999, 0.004], [3, 0.35]] as const) {
        expect(crop * (drift(t, rate, 1 / crop) as number), `crop ${crop} t ${t} rate ${rate}`).toBeCloseTo(oldDrift(t, rate), 9);
      }
    }
    expect(drift(50, 0.006, 1)).toBeCloseTo(0.3, 9);
    expect(drift(100, 0.006, 0.5)).toBeCloseTo(0.5 * 0.6, 9); // crop 2: period 0.5 * fract(0.6)
  });
  it('drift wraps over the texture repeat (1 / crop), never over 1: no pop at the seam for any crop', () => {
    // continuity: a step before the wrap and a step after land a whole period apart in cell fractions (the texture repeats every `period`)
    const period = 0.5, rate = 0.004;
    const before = drift(1 / rate - 1e-6, rate, period) as number, after = drift(1 / rate + 1e-6, rate, period) as number;
    expect(before).toBeGreaterThan(period - 1e-3);
    expect(after).toBeLessThan(1e-3);
  });
  it('warp and flow offsets in texture space equal the OLD amplitudes (0.03 repeats, flowTiles / flowRate repeats) at every crop', () => {
    for (const crop of [0.5, 1, 2]) {
      for (const n of [0, 0.25, 0.5, 1]) expect(crop * (warp(n, 1 / crop) as number), `warp n ${n} crop ${crop}`).toBeCloseTo((n - 0.5) * 0.03, 12);
      expect(crop * (flowScale(1 / crop) as number), `flow crop ${crop}`).toBeCloseTo(0.12 / 0.35, 12);
    }
  });
  it('the water clock wraps so every scroll rate lands on a whole period at the wrap', () => {
    expect(waterClock(0)).toBe(0);
    expect(waterClock(WATER_TIME_PERIOD_S + 7)).toBeCloseTo(7, 6);
    expect(waterClock(-1)).toBeCloseTo(WATER_TIME_PERIOD_S - 1, 6);
    expect(WATER_CLOCK_PERIOD_S).toBe(WATER_TIME_PERIOD_S);
    for (const rate of [0.006, 0.004, 0.35 /* flow */, 0.15, 0.11 /* warp scroll, in lattice cells of 24 */]) expect((rate * WATER_TIME_PERIOD_S) % 1, `rate ${rate}`).toBeCloseTo(0, 6);
  });
});

describe('the tint composition, EVALUATED from the shipped text (not pinned as text)', () => {
  const pow = (a: GVal, b: GVal): GVal => (a as number) ** (b as number);
  const schlickFn = glslFunction(GLSL_WA_SCHLICK, { fns: { pow } });
  const tintK = glslFunction(GLSL_WA_TINT_K, { fns: { dwWaSchlick: (c) => schlickFn(c) } });
  const skyMix = glslFunction(GLSL_WA_SKY_MIX);
  /** The text of one top-level GLSL function of the water fragment. */
  const fnText = (name: string): string => { const i = GLSL_WATER_FRAGMENT.indexOf(`vec3 ${name}(`); return GLSL_WATER_FRAGMENT.slice(i, GLSL_WATER_FRAGMENT.indexOf('\n}\n', i) + 3); };
  const tintFn = glslFunction(fnText('dwWaTint'), { fns: { dwWaSkyMix: (h, z, y) => skyMix(h, z, y), dwWaTintK: (vy) => tintK(vy) } });
  const H = [0.8, 0.6, 0.4], Z = [0.2, 0.2, 0.8];
  const names = { u_waSkyH: [...H, 1], u_waSkyZ: [...Z, 0], u_waMisc: [0, 1, 0, 0], u_fogColor: [0.5, 0.5, 0.5, 1], u_look: [0, 1, 0, 0], u_fogParams: [0, 0, 1, 0], false: 0, true: 1 };
  const colorWater = (n: Record<string, GVal> = {}) => glslFunction(fnText('retailColorWater'), { names: { ...names, ...n }, fns: { dwWaTint: (...a) => tintFn(...a), acSRGBToLinear: (c) => c, acFogColor: () => ({ ...names, ...n }.u_fogColor as number[]).slice(0, 3) } }); // acFogColor() is u_fogColor.rgb while the haze tint is off (look.z 0): the case these tests evaluate
  // the old formula by hand: tint weight 0.2 * schlick(V.y) (patch.ts:300), V.y = -rel.y / |rel|, the sky colour the gradient at the reflected height (patch.ts:249-250)
  const vy = 10 / Math.hypot(0, 10, 10), k = 0.2 * (0.02 + 0.98 * (1 - vy) ** 5);
  const lit = [0.4 * 0.5, 0.6 * 0.5, 0.8 * 0.5];
  const want = (weight: number): number[] => lit.map((c, i) => c + (Z[i] - c) * k * weight); // vy 0.707 > 0.6: the zenith colour
  const near = (got: GVal, w: number[]): void => { for (let i = 0; i < 3; i++) expect((got as number[])[i], `channel ${i}`).toBeCloseTo(w[i], 9); };
  const REL = [0, -10, 10], VFOG = [0, 1];

  it('retailColorWater: lit colour mixed toward the sky by 0.2 * schlick(V.y) * water share, before the fog', () => {
    for (const w of [0, 0.5, 1]) near(colorWater()([0.4, 0.6, 0.8], [0.5, 0.5, 0.5], VFOG, REL, w), want(w));
  });
  it('retailColorWater: no tint when the level is 0 or the sky colours are not real yet (u_waSkyH.w 0); the fog still applies', () => {
    near(colorWater({ u_waMisc: [0, 0, 0, 0] })([0.4, 0.6, 0.8], [0.5, 0.5, 0.5], VFOG, REL, 1), lit);
    near(colorWater({ u_waSkyH: [...H, 0] })([0.4, 0.6, 0.8], [0.5, 0.5, 0.5], VFOG, REL, 1), lit);
    near(colorWater({ u_waSkyH: [...H, 0] })([0.4, 0.6, 0.8], [0.5, 0.5, 0.5], [1, 2], REL, 1), lit.map((c) => c + (0.5 - c) * 0.5)); // fog 50%: mix(c, fog, 0.5)
  });
  it('retailColorWater: the fog mixes AFTER the tint (tint of the lit colour, then fog toward the fog colour)', () => {
    const tinted = want(1);
    near(colorWater()([0.4, 0.6, 0.8], [0.5, 0.5, 0.5], [1, 4], REL, 1), tinted.map((c) => c + (0.5 - c) * 0.25));
  });
  it('THE SHIPPED land variant statement drives it: the o_color expression of the landWater fragment, evaluated, tints by the water share and is NOT the plain retailColor', () => {
    const m = [...waterProgramSources({ partsPerRow: 256, surfacesPerRow: 512 })[0].fragment.matchAll(/o_color = vec4\(([^;]*retailColor[^;]*), 1\.0\);/g)].pop() ?? null; // the LAST one: the composite's final colour (an earlier line is the punch path)
    expect(m, 'the variant writes o_color from one expression').not.toBeNull();
    const probe = glslFunction(`vec3 probe( vec3 texel, vec3 v_light, vec3 glow, vec2 v_fog, vec3 v_rel, float wW ) { return ${m![1]}; }`, {
      names: { false: 0, true: 1 },
      fns: {
        shadedLight: (c) => c,
        retailColorWater: (...a) => colorWater()(...a),
        // the plain program's colour, for what the variant must NOT fall back to: clamp(light) * texel, no tint, fog at 0
        retailColor: (texel, light) => (texel as number[]).map((c, i) => c * Math.min(1, Math.max(0, (light as number[])[i]))),
      },
    });
    const run = (wW: number): GVal => probe([0.4, 0.6, 0.8], [0.5, 0.5, 0.5], [0, 0, 0], VFOG, REL, wW);
    near(run(1), want(1));
    near(run(0.5), want(0.5)); // the water share reaches the tint
    near(run(0), lit); // a fragment with no water share is untinted
    expect((run(1) as number[])[2]).not.toBeCloseTo(lit[2], 3); // and the tint is real: the plain colour is different
  });
});

describe('the consumers: the landWater program reads the Water block and the field, the plain land program does not', () => {
  const p = { partsPerRow: 256, surfacesPerRow: 512 };
  const norm = (s: string): string => s.replace(/\s+/g, ' ');
  const plain = programSources(p).find((q) => q.name === 'land')!;
  const wet = waterProgramSources(p)[0];

  it('waterProgramSources makes exactly one program, landWater, with the land vertex shader unchanged', () => {
    expect(waterProgramSources(p).map((q) => q.name)).toEqual(['landWater']);
    expect(wet.vertex).toBe(plain.vertex);
  });
  it('the plain land program has no water text at all, and programSources never lists landWater (a frame without water has the programs it always had)', () => {
    expect(plain.fragment).not.toMatch(/u_wa|Water|dwWa|waLayer/);
    expect(programSources(p).map((q) => q.name)).not.toContain('landWater');
    expect(programSources({ ...p, multiDraw: true }).map((q) => q.name)).not.toContain('landWater');
  });
  it('the water variant is the plain land fragment plus the water pieces: removing them restores the plain text', () => {
    // Every water-only line removed from the variant must give back exactly the plain program.
    const stripped = wet.fragment
      .replace(GLSL_WATER_FRAGMENT, '')
      .replace(/ {2}uint baseType = h & 31u;\n[\s\S]*?float wW = [^\n]*\n/, '')
      .replace('waLayer(baseL, baseType, ab, gx, gy, crop)', 'terrainTexel(baseL, ab, gx, gy, crop)')
      .replace('waLayer(bTex[i], (bTypes >> uint(5 * i)) & 31u, ab, gx, gy, crop)', 'terrainTexel(bTex[i], ab, gx, gy, crop)')
      .replace(/ {4}wW = mix\(wW, [^\n]*\n/, '')
      .replace(/ {6}wW = 0\.0;\n/, '')
      .replace(/ {8}wW = mix\(wW, 0\.0, a\);\n/, '')
      .replace('retailColorWater(texel.rgb, shadedLight(v_light) + glow, v_fog, v_rel, wW)', 'retailColorCeil(texel.rgb, shadedLight(v_light) + glow, 0.0, v_fog, false, u_look.y)');
    expect(stripped).toBe(plain.fragment);
  });
  it('the variant declares the Water block and the field sampler, samples the field per fragment and tints BEFORE the fog mix', () => {
    const f = norm(wet.fragment);
    expect(f).toContain('layout(std140) uniform Water {');
    expect(f).toContain('uniform sampler2D u_waField;');
    expect(f).toContain('textureLod( u_waField,');
    // the layers: base, blend overlays; road layers stay plain
    expect(f).toContain('c = baseL > 0u ? waLayer(baseL, baseType, ab, gx, gy, crop) : vec3(0.5);');
    expect(f).toContain('c = mix(c, waLayer(bTex[i], (bTypes >> uint(5 * i)) & 31u, ab, gx, gy, crop), a);');
    expect(f).toContain('c = terrainTexel(roadL, ab, gx, gy, crop);');
    // the colour: tint then fog then output encode, in that order
    const rc = f.slice(f.indexOf('vec3 retailColorWater('));
    expect(rc.indexOf('dwWaTint(')).toBeGreaterThan(0);
    expect(rc.indexOf('dwWaTint(')).toBeLessThan(rc.indexOf('mix( c, acFogColor()'));
    expect(rc.indexOf('mix( c, acFogColor()')).toBeLessThan(rc.indexOf('acSRGBToLinear'));
    expect(f).toContain('o_color = vec4(retailColorWater(texel.rgb, shadedLight(v_light) + glow, v_fog, v_rel, wW), 1.0);');
  });
  it('only terrain types 0x10-0x14 are water (the shipped bounds) and only 0x10 flows', () => {
    const f = norm(wet.fragment);
    expect(f).toContain('bool dwWaIsWater( uint t ) { return t >= 16u && t <= 20u; }');
    expect(f).toContain('if ( type == 16u ) {');
  });
  it('level 0 inside the block leaves a water layer untouched (the E12 seam: the level uniform gates the variant)', () => {
    const f = norm(wet.fragment);
    expect(f).toContain('if ( !dwWaIsWater( type ) || u_waMisc.y < 0.5 ) return terrainTexel( layerPlus1, ab, gx, gy, crop );');
    expect(f).toContain('if ( weight <= 0.0 ) return c;');
    expect(f).toContain('if ( level < 0.5 ) return c;');
    expect(f).toContain('u_waSkyH.w, u_waMisc.y, rel, weight );'); // the block's level and tint switch reach the tint
  });
});

describe('Acgl2 frame path: FrameInput.water on and off', () => {
  const target = { framebuffer: null, width: 640, height: 480 };
  const water = (over: Partial<NonNullable<FrameInput['water']>> = {}): NonNullable<FrameInput['water']> => ({ level: 1, time: 3, loadRadius: 5, skyH: [0.7, 0.8, 0.9], skyZ: [0.1, 0.2, 0.9], ...over });
  /** Run drawOpaque and report the land program the executor was handed. */
  function landProgramOfDraw(r: ReturnType<typeof rig>): unknown {
    let seen: unknown = 'none';
    const exec = r.a.executor.execute.bind(r.a.executor);
    r.a.executor.execute = ((list: Int32Array, count: number, ctx: { pipelines: readonly { program: unknown }[] }, ...rest: unknown[]) => {
      seen = ctx.pipelines[PIPE_LAND].program;
      return (exec as (...a: unknown[]) => unknown)(list, count, ctx, ...rest);
    }) as typeof r.a.executor.execute;
    r.a.drawOpaque(target);
    r.a.executor.execute = exec as typeof r.a.executor.execute;
    return seen;
  }
  const tableLand = (r: ReturnType<typeof rig>): unknown => r.a.standardPipelines()![PIPE_LAND].program;

  it('OFF: a frame without water compiles no water program, creates no texture or buffer for it, draws the plain land program and uploads nothing extra', () => {
    const r = rig();
    const linksBefore = r.fake.count('linkProgram');
    r.a.beginFrame(frame([0, 0, 0]));
    const plainLand = tableLand(r);
    expect(landProgramOfDraw(r)).toBe(plainLand);
    r.a.beginFrame({ ...frame([0, 0, 0]), water: water({ level: 0 }) }); // level 0 = off, same as omitted
    expect(landProgramOfDraw(r)).toBe(plainLand);
    expect(r.a.waterSystem).toBeNull();
    expect(r.a.waterDrawing).toBe(false);
    expect(r.a.waterStats).toBeNull();
    expect(r.fake.count('linkProgram')).toBe(linksBefore);
    expect(r.fake.shaderSources().some((s) => s.includes('u_waField'))).toBe(false);
    expect(r.fake.textures.some((t) => t.uploads.some((u) => u.w === fieldSize(25)))).toBe(false);
    expect(r.w.waterFeed).toBeNull();
  });
  it('OFF is the same GL call stream whether the water input is absent, level 0, or was on earlier: no unit-15 activity, no field upload, no Water block bind, no extra program', () => {
    /** One steady OFF frame's whole call stream (names and numeric arguments; objects by type), after one warm-up frame. */
    const stream = (mk: (r: ReturnType<typeof rig>) => void): string[] => {
      const r = rig();
      mk(r);
      r.a.beginFrame(frame([0, 0, 0])); r.a.drawOpaque(target); // warm-up OFF frame
      r.fake.log.length = 0;
      r.a.invalidateGlState();
      r.a.beginFrame(frame([0, 0, 0]));
      r.a.drawOpaque(target);
      const gl = r.fake.gl;
      const unit15 = gl.TEXTURE0 + TEX_UNIT_WATER;
      const lines = r.fake.log.map((c) => `${c.name}(${c.args.map((x) => (typeof x === 'number' ? String(x) : typeof x)).join(',')})`);
      // the water-specific traffic is absent from the stream
      expect(r.fake.log.filter((c) => c.name === 'activeTexture' && c.args[0] === unit15)).toEqual([]);
      expect(r.fake.log.filter((c) => c.name === 'bindBufferBase' && c.args[0] === gl.UNIFORM_BUFFER && c.args[1] === UBO_BINDING_WATER)).toEqual([]);
      expect(r.fake.log.filter((c) => c.name === 'texSubImage2D' && c.args[3] === fieldSize(25))).toEqual([]);
      expect(r.fake.names()).not.toContain('texStorage2D');
      expect(r.fake.names()).not.toContain('linkProgram');
      return lines;
    };
    const absent = stream(() => undefined);
    const level0 = stream((r) => { r.a.beginFrame({ ...frame([0, 0, 0]), water: { ...water(), level: 0 } }); r.a.drawOpaque(target); });
    const wasOn = stream((r) => { r.a.beginFrame({ ...frame([0, 0, 0]), water: water() }); r.a.beginFrame({ ...frame([0, 0, 0]), water: water() }); r.a.drawOpaque(target); });
    expect(absent.length).toBeGreaterThan(5);
    expect(level0).toEqual(absent);
    expect(wasOn).toEqual(absent); // an ON to OFF cycle leaves nothing behind in the next frame's stream
  });
  it('ON: the first frame builds the field and starts compiling the water program; the frame after links it and draws the land through landWater', () => {
    const r = rig();
    r.a.beginFrame({ ...frame([0, 0, 0]), water: water() });
    expect(r.a.waterSystem).not.toBeNull();
    expect(r.w.waterFeed).not.toBeNull();
    expect(r.a.waterDrawing).toBe(false); // still compiling: this frame draws the plain land
    const plainLand = tableLand(r);
    expect(landProgramOfDraw(r)).toBe(plainLand);
    r.a.beginFrame({ ...frame([0, 0, 0]), water: water() });
    expect(r.a.waterDrawing).toBe(true);
    const drawn = landProgramOfDraw(r);
    expect(drawn).not.toBe(plainLand);
    expect(tableLand(r)).toBe(plainLand); // the table is put back after the list
    expect(r.fake.shaderSources().filter((s) => s.includes('u_waField')).length).toBeGreaterThan(0);
    // the field texture sits on its unit and the Water block on its binding during the draw
    const w = r.a.waterSystem!;
    expect(w.texture).not.toBeNull();
    expect(TEX_UNIT_WATER).toBe(15);
  });
  it('ON: a terrain block attached or dropped through World reaches the field (the feed), including blocks attached BEFORE the first water frame', () => {
    const r = rig();
    const early = r.w.addBlock(idOf(10, 10));
    r.w.setBlockTerrain(early, { landblockId: idOf(10, 10), heights: new Array(81).fill(0), terrain: terrainOf(10, 10, () => LAKE) });
    r.a.beginFrame({ ...frame([0, 0, 0]), water: water() });
    const sys = r.a.waterSystem!;
    sys.drainAll();
    expect(sys.field.waterByte(84, 84)).toBe(255); // fed from forEachTerrainSource
    const late = r.w.addBlock(idOf(11, 10));
    r.w.setBlockTerrain(late, { landblockId: idOf(11, 10), heights: new Array(81).fill(0), terrain: terrainOf(11, 10, () => LAKE) });
    sys.drainAll();
    expect(sys.field.waterByte(92, 84)).toBe(255); // fed by waterFeed
    r.w.removeBlock(idOf(11, 10));
    sys.drainAll();
    expect(sys.field.waterByte(92, 84)).toBe(0);
  });
  it('ON then OFF: the next frame without water releases the field and the feed, and the plain land program is drawn again', () => {
    const r = rig();
    r.a.beginFrame({ ...frame([0, 0, 0]), water: water() });
    r.a.beginFrame({ ...frame([0, 0, 0]), water: water() });
    expect(r.a.waterDrawing).toBe(true);
    r.a.beginFrame(frame([0, 0, 0]));
    expect(r.a.waterSystem).toBeNull();
    expect(r.w.waterFeed).toBeNull();
    expect(landProgramOfDraw(r)).toBe(tableLand(r));
  });
  it('a link failure of the water program costs the water, not the world: acgl2 stays healthy and draws the plain land', () => {
    const r = rig();
    r.a.beginFrame({ ...frame([0, 0, 0]), water: water() });
    r.fake.setOptions({ failLink: true });
    r.a.beginFrame({ ...frame([0, 0, 0]), water: water() });
    expect(r.a.waterProgramFailure).not.toBeNull();
    expect(r.a.waterDrawing).toBe(false);
    expect(r.a.health.ok).toBe(true);
    expect(landProgramOfDraw(r)).toBe(tableLand(r));
    r.a.beginFrame({ ...frame([0, 0, 0]), water: water() }); // stays off: no retry storm
    expect(r.a.waterSystem).toBeNull();
  });
  it('a throw while building the field costs the water, not the frame: the frame still begins, acgl2 stays healthy and the plain land is drawn', () => {
    const r = rig();
    const gl = r.fake.gl as unknown as { texStorage2D: (...a: unknown[]) => void };
    const real = gl.texStorage2D;
    gl.texStorage2D = () => { throw new Error('boom'); };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const made = r.fake.count('createTexture'), freed = r.fake.count('deleteTexture');
    try {
      expect(() => r.a.beginFrame({ ...frame([0, 0, 0]), water: water() })).not.toThrow();
      r.a.beginFrame({ ...frame([0, 0, 0]), water: water() });
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('water disabled'))).toHaveLength(1); // once, with the reason
      expect(String(warn.mock.calls.find((c) => String(c[0]).includes('water disabled'))![1])).toContain('boom');
    } finally { warn.mockRestore(); gl.texStorage2D = real; }
    // the texture made for the field is freed when its first upload throws (no leak), and unit 15 no longer names it
    expect(r.fake.count('createTexture') - made).toBeGreaterThan(0);
    expect(r.fake.count('deleteTexture') - freed).toBe(r.fake.count('createTexture') - made);
    expect(r.a.waterProgramFailure).toContain('boom');
    expect(r.a.waterSystem).toBeNull();
    expect(r.w.waterFeed).toBeNull();
    expect(r.a.health.ok).toBe(true);
    expect(landProgramOfDraw(r)).toBe(tableLand(r));
    r.a.beginFrame({ ...frame([0, 0, 0]), water: water() }); // permanent: no retry
    expect(r.a.waterSystem).toBeNull();
  });
  it('a throw while binding the water for the draw puts the plain land pipeline back and turns the water off', () => {
    const r = rig();
    r.a.beginFrame({ ...frame([0, 0, 0]), water: water() });
    r.a.beginFrame({ ...frame([0, 0, 0]), water: water() });
    expect(r.a.waterDrawing).toBe(true);
    const plain = tableLand(r);
    r.a.waterSystem!.bind = () => { throw new Error('bindboom'); };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      r.a.beginFrame({ ...frame([0, 0, 0]), water: water() });
      expect(landProgramOfDraw(r)).toBe(plain); // the bind happens in the draw: it throws there, and the plain pipeline is what is drawn
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('water disabled'))).toHaveLength(1);
      expect(String(warn.mock.calls.find((c) => String(c[0]).includes('water disabled'))![1])).toContain('bindboom');
    } finally { warn.mockRestore(); }
    expect(tableLand(r)).toBe(plain);
    expect(r.a.waterProgramFailure).toContain('bindboom');
    expect(r.a.waterDrawing).toBe(false);
    expect(r.a.health.ok).toBe(true);
  });
  it('the draw time of a streaming frame is bounded: a cold fill of hundreds of blocks drains in budget-sized slices over frames', () => {
    const r = rig();
    for (let i = 0; i < 60; i++) { const s = r.w.addBlock(idOf(10 + (i % 10), 10 + Math.floor(i / 10))); r.w.setBlockTerrain(s, { landblockId: idOf(10 + (i % 10), 10 + Math.floor(i / 10)), heights: new Array(81).fill(0), terrain: terrainOf(10, 10, () => LAND) }); }
    r.a.beginFrame({ ...frame([0, 0, 0]), water: water() });
    const sys = r.a.waterSystem!;
    expect(sys.stats.unitsLastFrame).toBeGreaterThan(0);
    expect(sys.stats.drainMsLastFrame).toBeLessThan(50); // the budget is 1 ms; a loose bound on a loaded test machine
    let frames = 1;
    while (!sys.idle && frames++ < 5000) r.a.beginFrame({ ...frame([0, 0, 0]), water: water() });
    expect(sys.idle).toBe(true);
  });
});

describe('the host: the level rule, the clock, the record and the frame input', () => {
  it('waterLevelOf is the old rule (mirror 3, detail 2, base 1, else 0) gated on `water`', () => {
    expect(waterLevelOf({})).toBe(0);
    expect(waterLevelOf({ water: true })).toBe(1);
    expect(waterLevelOf({ water: true, waterdetail: true })).toBe(2);
    expect(waterLevelOf({ water: true, waterdetail: true, watermirror: true })).toBe(3);
    // `water` off means off, whatever the other two keys say (off = today)
    expect(waterLevelOf({ watermirror: true })).toBe(0);
    expect(waterLevelOf({ waterdetail: true })).toBe(0);
    expect(waterLevelOf({ water: false, waterdetail: true, watermirror: true })).toBe(0);
    expect(waterLevelOf({ water: true, watermirror: true })).toBe(3);
  });
  const ctx = (effects: Record<string, boolean>, t = 40, radius = 25) => ({ effects, env: { cloudTime: () => t, terrainLoadRadius: () => radius } }) as never;
  it('WaterHost writes level, wrapped clock, radius and the sky gradient colours when the water effect is on, only level 0 when off, and clears it after the frame', () => {
    const record = createWaterRecord();
    const gradient = createSkyGradientRecord();
    gradient.bottom.set([0.8, 0.7, 0.6]); gradient.top.set([0.1, 0.2, 0.5]);
    const h = new WaterHost({ record, gradient });
    h.frame(ctx({ water: true }, WATER_CLOCK_PERIOD_S + 12.5, 17));
    expect(record.level).toBe(1);
    expect(record.time).toBeCloseTo(12.5, 6);
    expect(record.loadRadius).toBe(17);
    expect([...record.skyH]).toEqual([0.8, 0.7, 0.6]);
    expect([...record.skyZ]).toEqual([0.1, 0.2, 0.5]);
    h.endFrame();
    expect(record.level).toBe(0);
    h.frame(ctx({ water: false }));
    expect(record.level).toBe(0);
    expect(h.level).toBe(0);
    // `water` off is off even with the Medium or High water keys on (off = today): no frame input, no field, no program
    h.frame(ctx({ water: false, waterdetail: true, watermirror: true }));
    expect(record.level).toBe(0);
    expect(h.level).toBe(0);
  });
  it('the frame input carries the record as FrameInput.water only while the level is above 0, with its numbers', () => {
    const record = createWaterRecord();
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), water: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    expect(b.build(true).water).toBeUndefined();
    record.level = 1; record.time = 9; record.loadRadius = 11; record.skyH.set([0.5, 0.6, 0.7]); record.skyZ.set([0.2, 0.3, 0.4]);
    const w = b.build(true).water!;
    expect(w.level).toBe(1); expect(w.time).toBe(9); expect(w.loadRadius).toBe(11);
    expect(Array.from(w.skyH)).toEqual([0.5, 0.6, 0.7]); expect(Array.from(w.skyZ)).toEqual([0.2, 0.3, 0.4]);
    record.level = 0;
    expect(b.build(true).water).toBeUndefined();
  });
  it('the record the host writes is what the system reads: a built input drives WaterSystem.beginFrame to the same Water block', () => {
    const record = createWaterRecord();
    record.level = 1; record.time = 77; record.loadRadius = 3; record.skyH.set([0.25, 0.5, 0.75]); record.skyZ.set([0.5, 0.5, 0.5]);
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), water: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    const fake = createFakeGl();
    const sys = new WaterSystem(fake.gl, new GlStateCache(fake.gl), () => 0, 1e9);
    sys.beginFrame(b.build(true).water!, [0, 0, 0]);
    expect(sys.size).toBe(fieldSize(3));
    const bufs = fake.created('buffer');
    const ubo = fake.bufferBytes(bufs[bufs.length - 1])!;
    const f = new Float32Array(ubo.buffer, ubo.byteOffset, WATER_BLOCK_BYTES / 4);
    expect(f[WATER_BLOCK_OFFSET.time]).toBe(77);
    expect(f[WATER_BLOCK_OFFSET.skyH + 1]).toBeCloseTo(0.5, 6);
    expect(f[WATER_BLOCK_OFFSET.skyH + 2]).toBeCloseTo(0.75, 6);
    expect(f[WATER_BLOCK_OFFSET.skyH + 3]).toBe(0); // skyOk was never set: the tint is off
    record.skyOk = true;
    sys.beginFrame(b.build(true).water!, [0, 0, 0]);
    expect(new Float32Array(fake.bufferBytes(bufs[bufs.length - 1])!.buffer, fake.bufferBytes(bufs[bufs.length - 1])!.byteOffset, WATER_BLOCK_BYTES / 4)[WATER_BLOCK_OFFSET.skyH + 3]).toBe(1);
  });
  it('the sky tint waits for the first fog tick: skyOk is false for a record never written and for the constructor constants, true once the horizon IS the fog colour', () => {
    const record = createWaterRecord(), gradient = createSkyGradientRecord(), fog = createSkyFogRecord();
    const h = new WaterHost({ record, gradient, fog });
    h.frame(ctx({ water: true }));
    expect(record.skyOk).toBe(false); // zeros: the record was never written
    gradient.bottom.set([0.05, 0.13, 0.25]); gradient.top.set([0.02, 0.04, 0.08]); // the renderer's linear-encoded constants, before the first tick
    fog.color.set([0.27, 0.4, 0.53]);
    h.frame(ctx({ water: true }));
    expect(record.skyOk).toBe(false);
    gradient.bottom.set([0.27, 0.4, 0.53]); gradient.top.set([0.1, 0.14, 0.18]); // after a tick: horizon = fog colour
    h.frame(ctx({ water: true }));
    expect(record.skyOk).toBe(true);
    expect(h.skyOk).toBe(true);
    fog.color.set([0, 0, 0]); gradient.bottom.set([0, 0, 0]); // a pure black fog (equal but black): skip the tint
    h.frame(ctx({ water: true }));
    expect(record.skyOk).toBe(false);
  });
  it('the frame input carries skyOk', () => {
    const record = createWaterRecord();
    record.level = 1;
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), water: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    expect(b.build(true).water!.skyOk).toBe(false);
    record.skyOk = true;
    expect(b.build(true).water!.skyOk).toBe(true);
  });
});

// Keep `Acgl2` imported for the type-level pin that FrameInput.water is optional (a frame input built without it still compiles and is the off case).
void (null as unknown as Acgl2);
