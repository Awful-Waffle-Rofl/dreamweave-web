/**
 * Enhanced Graphics horizon ring: sector geometry (dreamweave/gfx/horizon/ringGeometry), the data source (landHeights,
 * TerrainManager.readBlock) and the time-sliced installer (horizon/index).
 */
import { TestColor } from './_harness/testNode.js';
import { afterEach, describe, expect, it } from 'vitest';
import { RING_SAMPLE_CELLS, RING_SINK_M, RING_SKIRT_M, buildRingSector, ringIncludesBlock, type RingBlockData, type RingSectorInput } from '../packages/renderer/src/dreamweave/gfx/horizon/ringGeometry.js';
import { LandblockMesh } from '../packages/renderer/src/terrain/LandblockMesh.js';
import { createHorizonRingRecord, type HorizonRingRecord, type HorizonSector } from '@ac/world-geom/records/horizonRing.js';
import { noteDatMiss } from '@ac/dat-parser/streaming/DatMiss.js';
import { NO_EFFECTS, type GfxEffects } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import { MARGIN_M, RING_REACH_PAD_M, farPlaneFor, farState, ringReachM } from '../packages/renderer/src/dreamweave/gfx/haze/fogReach.js';
import { GODRAYS_SKY_DEPTH } from '../packages/acgl2/src/shaders/godRays.js';
import { createHazeInstaller } from '../packages/renderer/src/dreamweave/gfx/haze/index.js';
import {
  HORIZON_DEBUG_INFO, HORIZON_FRAME_BUDGET_MS, HORIZON_HOOK_ID, HORIZON_HYSTERESIS_BLOCKS, HORIZON_MAX_SECTORS_PER_FRAME,
  HORIZON_REACH_INFLATE_M, HORIZON_RETRY_MS, HORIZON_SECTOR_BLOCKS, HORIZON_SHED_HIDE_S, createHorizonInstaller, horizonOuterM,
} from '../packages/renderer/src/dreamweave/gfx/horizon/index.js';
import { HORIZON_FALLBACK_COLOR, LAND_PENDING, averageRgbaLinear, createLandHeights } from '../packages/renderer/src/dreamweave/gfx/horizon/landHeights.js';
import { TerrainManager } from '../packages/renderer/src/terrain/TerrainManager.js';
import { SkyboxRenderer } from '../packages/renderer/src/effects/SkyboxRenderer.js';
import { makeFog } from './_harness/skyFogRecord.js';

const hRaw = (bx: number, by: number, gx: number, gy: number): number => (bx * 7 + by * 13 + gx * 3 + gy * 5) % 200;
function block(bx: number, by: number, table?: Float32Array): RingBlockData {
  const heights = new Uint8Array(81), terrain = new Uint16Array(81);
  for (let gx = 0; gx < 9; gx++) for (let gy = 0; gy < 9; gy++) {
    heights[gx * 9 + gy] = hRaw(bx, by, gx, gy);
    terrain[gx * 9 + gy] = (((gx * 3 + gy) % 20) << 2) | 3 | 0x8000;
  }
  return { heights, terrain, landHeightTable: table };
}
const colorOf = (t: number): [number, number, number] => [t, t / 2, 1];
const base = (over: Record<string, unknown> = {}) => ({
  centerBlock: { x: 100, y: 100 }, innerRadiusBlocks: 3, outerRadiusM: 100000,
  sector: { x0: 90, y0: 90, x1: 110, y1: 110 }, heightsAt: (bx: number, by: number) => block(bx, by), colorOf, ...over,
});

describe('buildRingSector', () => {
  it('pins constants', () => { expect(RING_SAMPLE_CELLS).toBe(2); expect(RING_SINK_M).toBe(2.5); });
  it('(a) no vertex inside the inner square', () => {
    const g = buildRingSector(base());
    expect(g.positions.length).toBeGreaterThan(0);
    for (let k = 0; k < g.positions.length; k += 3) {
      const bx = Math.floor(g.positions[k] / 192), by = Math.floor(g.positions[k + 2] / 192);
      // a vertex on a block edge belongs to the neighbouring ring block, so the strict test is on the hole interior
      const inside = g.positions[k] > (100 - 3) * 192 && g.positions[k] < (100 + 4) * 192
        && g.positions[k + 2] > (100 - 3) * 192 && g.positions[k + 2] < (100 + 4) * 192;
      expect(inside, `vertex in block ${bx},${by}`).toBe(false);
    }
  });
  it('(b) a sector entirely past outerRadiusM is empty', () => {
    const g = buildRingSector(base({ outerRadiusM: 500, sector: { x0: 120, y0: 100, x1: 128, y1: 108 } }));
    expect(g.positions.length).toBe(0); expect(g.indices.length).toBe(0);
  });
  it('(c) vertex y = sampled height - 2.5 (raw*2 and table)', () => {
    const g = buildRingSector(base({ sector: { x0: 104, y0: 104, x1: 105, y1: 105 } }));
    const hs = [...g.positions].filter((_, k) => k % 3 === 1);
    const expected: number[] = [];
    for (let u = 0; u <= 4; u++) for (let v = 0; v <= 4; v++) expected.push(hRaw(104, 104, u * 2, v * 2) * 2 - 2.5);
    expect(hs.sort((p, q) => p - q)).toEqual(expected.sort((p, q) => p - q));
    const table = new Float32Array(256).map((_, k) => k * 0.5 + 7);
    const t = buildRingSector(base({ sector: { x0: 104, y0: 104, x1: 105, y1: 105 }, heightsAt: (bx: number, by: number) => block(bx, by, table) }));
    const te: number[] = [];
    for (let u = 0; u <= 4; u++) for (let v = 0; v <= 4; v++) te.push(table[hRaw(104, 104, u * 2, v * 2)] - 2.5);
    expect([...t.positions].filter((_, k) => k % 3 === 1).sort((p, q) => p - q)).toEqual(te.sort((p, q) => p - q));
  });
  it('(d) null heightsAt at the world edge leaves no vertex past it and does not throw', () => {
    const run = () => buildRingSector(base({
      centerBlock: { x: 240, y: 100 }, innerRadiusBlocks: 2, sector: { x0: 244, y0: 100, x1: 260, y1: 110 },
      heightsAt: (bx: number, by: number) => (bx >= 254 ? null : block(bx, by)),
    }));
    const g = run();
    expect(g.positions.length).toBeGreaterThan(0);
    for (let k = 0; k < g.positions.length; k += 3) expect(g.positions[k]).toBeLessThanOrEqual(254 * 192);
  });
  it('(e) normals are unit length and point up on a flat ring', () => {
    const g = buildRingSector(base());
    for (let k = 0; k < g.normals.length; k += 3) expect(Math.hypot(g.normals[k], g.normals[k + 1], g.normals[k + 2])).toBeCloseTo(1, 4);
    const flat = buildRingSector(base({ heightsAt: () => ({ heights: new Uint8Array(81).fill(10), terrain: new Uint16Array(81) }) }));
    for (let k = 1; k < flat.normals.length; k += 3) expect(flat.normals[k]).toBeCloseTo(1, 5);
  });
  it('colours come from terrain type bits 2-6 and indices are Uint32 and in range', () => {
    const g = buildRingSector(base({ sector: { x0: 104, y0: 104, x1: 105, y1: 105 } }));
    expect(g.indices).toBeInstanceOf(Uint32Array);
    expect(g.indices.length).toBe(4 * 4 * 6);
    expect(Math.max(...g.indices)).toBeLessThan(g.positions.length / 3);
    expect(g.positions.length / 3).toBe(25);
    // vertex (u=1,v=2) -> grid (2,4): word type = (2*3+4)%20 = 10 (asymmetric, so a transposed index differs)
    const n = [...Array(25).keys()].find((q) => g.positions[q * 3] === 104 * 192 + 48 && g.positions[q * 3 + 2] === 104 * 192 + 96)!;
    expect(g.colors[n * 3]).toBe(10);
  });
  it('outer radius boundary: block within reach kept, next one just beyond dropped', () => {
    // centre midpoint x = 100*192+96; block 105 nearest edge is 105*192, i.e. 4*192+96 = 864 m away.
    // innerRadiusBlocks 2 keeps the hole off these blocks' sides, so the counts are ring vertices only (no skirt).
    const at = (r: number) => buildRingSector(base({ outerRadiusM: r, innerRadiusBlocks: 2, sector: { x0: 104, y0: 100, x1: 106, y1: 101 } }));
    expect(at(863.9).positions.length / 3).toBe(25); // block 104 (672 m) only
    expect(at(864).positions.length / 3).toBe(9 * 5 - 0); // both blocks, welded
    expect(at(671.9).positions.length).toBe(0);
  });
  it('welds shared block edges (2 blocks -> 9x5 vertices)', () => {
    const g = buildRingSector(base({ sector: { x0: 104, y0: 104, x1: 106, y1: 105 } }));
    expect(g.positions.length / 3).toBe(9 * 5);
  });
  it('pins all 25 vertex world positions against the real terrain mesh (axis convention)', () => {
    const bx = 104, by = 107;
    const b = block(bx, by);
    const real = new LandblockMesh({ heights: Array.from(b.heights), terrain: Array.from(b.terrain), landblockId: ((bx << 24) | (by << 16) | 0xffff) >>> 0 });
    const g = buildRingSector(base({ sector: { x0: bx, y0: by, x1: bx + 1, y1: by + 1 } }));
    const rp = real.geometry.positions;
    for (let u = 0; u <= 4; u++) for (let v = 0; v <= 4; v++) {
      const gi = u * 2 * 9 + v * 2; // real index col*9+row
      const wx = bx * 192 + rp[gi * 3], wz = by * 192 + rp[gi * 3 + 2];
      const n = [...Array(25).keys()].find((q) => g.positions[q * 3] === wx && g.positions[q * 3 + 2] === wz);
      expect(n, `vertex ${u},${v}`).toBeDefined();
      expect(g.positions[n! * 3 + 1]).toBe(rp[gi * 3 + 1] - RING_SINK_M);
    }
  });
});

describe('buildRingSector: welded edge first-wins (Task 11 deferred minor)', () => {
  it('two adjacent blocks that disagree on the shared edge: the edge takes the lower bx block\'s height and colour', () => {
    const flat = (raw: number, type: number): RingBlockData => ({
      heights: new Uint8Array(81).fill(raw), terrain: new Uint16Array(81).fill(type << 2),
    });
    const g = buildRingSector(base({
      sector: { x0: 104, y0: 104, x1: 106, y1: 105 },
      heightsAt: (bx: number) => (bx === 104 ? flat(10, 1) : flat(50, 2)),
    }));
    expect(g.positions.length / 3).toBe(9 * 5);
    let edge = 0;
    for (let n = 0; n < g.positions.length / 3; n++) {
      if (g.positions[n * 3] !== 105 * 192) continue;
      edge++;
      expect(g.positions[n * 3 + 1]).toBe(10 * 2 - RING_SINK_M);
      expect(g.colors[n * 3]).toBe(1);
    }
    expect(edge).toBe(5);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Task 12: the horizon data source, the time-sliced ring and its installer.
// ---------------------------------------------------------------------------------------------------------------------

describe('buildRingSector: winding (the ring material is FrontSide)', () => {
  it('every triangle faces +y: (b - a) x (c - a) has y > 0, on varied heights and a steep table', () => {
    const steep = new Float32Array(256).map((_, k) => k * 3);
    for (const g of [buildRingSector(base()), buildRingSector(base({ heightsAt: (bx: number, by: number) => block(bx, by, steep) }))]) {
      const P = g.positions, I = g.indices;
      expect(I.length).toBeGreaterThan(0);
      for (let k = 0; k < I.length; k += 3) {
        const a = I[k]! * 3, b = I[k + 1]! * 3, c = I[k + 2]! * 3;
        const ux = P[b]! - P[a]!, uz = P[b + 2]! - P[a + 2]!, vx = P[c]! - P[a]!, vz = P[c + 2]! - P[a + 2]!;
        if (uz * vx - ux * vz === 0) continue; // a skirt triangle (vertical): its own test below
        expect(uz * vx - ux * vz).toBeGreaterThan(0); // the cross product's y component
      }
    }
  });
});

describe('buildRingSector: inner-edge skirt (the seam: the reduced terrain edge runs straight, the ring follows the heights)', () => {
  // Centre 100,100, hole 97..103 (inner 3). Sector 104..105 x 100..101: two ring blocks, only x = 104 borders the hole (on its west).
  const one = () => buildRingSector(base({ sector: { x0: 104, y0: 100, x1: 106, y1: 102 } }));
  const skirtVerts = (g: ReturnType<typeof buildRingSector>, ringVerts: number) => g.positions.length / 3 - ringVerts;
  it('pins the depth', () => { expect(RING_SKIRT_M).toBe(96); });
  it('only the sides that border the hole get a strip: 2 blocks on the west edge, 5 top + 5 bottom vertices each', () => {
    const g = one();
    expect(skirtVerts(g, 9 * 9)).toBe(2 * 10);
    for (let n = 9 * 9; n < g.positions.length / 3; n++) expect(g.positions[n * 3]).toBe(104 * 192);
  });
  it('a sector that touches no hole side has no skirt', () => {
    const g = buildRingSector(base({ sector: { x0: 106, y0: 100, x1: 108, y1: 102 } }));
    expect(skirtVerts(g, 9 * 9)).toBe(0);
  });
  it('a block meeting the hole only at a corner gets no strip; one sharing a side gets one', () => {
    const g = buildRingSector(base({ sector: { x0: 104, y0: 96, x1: 105, y1: 97 } }));
    expect(skirtVerts(g, 25)).toBe(0); // 104,96: its west neighbour 103,96 is outside the hole (|96-100| = 4)
    const h = buildRingSector(base({ sector: { x0: 104, y0: 104, x1: 105, y1: 105 } }));
    expect(skirtVerts(h, 25)).toBe(0); // diagonal only: no shared side with the hole
    const k = buildRingSector(base({ sector: { x0: 100, y0: 104, x1: 101, y1: 105 } }));
    expect(skirtVerts(k, 25)).toBe(10); // south side borders 100,103
  });
  it('each bottom vertex hangs RING_SKIRT_M under its top, which sits exactly on the ring edge vertex (same colour and normal)', () => {
    const g = one();
    const ringAt = new Map<string, number>();
    for (let n = 0; n < 9 * 9; n++) ringAt.set(`${g.positions[n * 3]},${g.positions[n * 3 + 2]}`, n);
    const extra = g.positions.length / 3 - 81;
    for (let n = 81; n < 81 + extra; n++) {
      const r = ringAt.get(`${g.positions[n * 3]},${g.positions[n * 3 + 2]}`)!;
      expect(r).toBeDefined();
      const dy = g.positions[r * 3 + 1] - g.positions[n * 3 + 1];
      expect([0, RING_SKIRT_M]).toContain(dy);
      for (const k of [0, 1, 2]) { expect(g.colors[n * 3 + k]).toBe(g.colors[r * 3 + k]); expect(g.normals[n * 3 + k]).toBeCloseTo(g.normals[r * 3 + k], 6); }
    }
  });
  it('skirt triangles are vertical and face into the hole (FrontSide), on varied heights', () => {
    for (const [sector, dir] of [[{ x0: 104, y0: 100, x1: 105, y1: 101 }, [-1, 0]], [{ x0: 96, y0: 100, x1: 97, y1: 101 }, [1, 0]],
      [{ x0: 100, y0: 104, x1: 101, y1: 105 }, [0, -1]], [{ x0: 100, y0: 96, x1: 101, y1: 97 }, [0, 1]]] as Array<[RingSectorInput['sector'], [number, number]]>) {
      const g = buildRingSector(base({ sector }));
      const P = g.positions, I = g.indices; let vertical = 0;
      for (let k = 0; k < I.length; k += 3) {
        const a = I[k]! * 3, b = I[k + 1]! * 3, c = I[k + 2]! * 3;
        const ux = P[b]! - P[a]!, uy = P[b + 1]! - P[a + 1]!, uz = P[b + 2]! - P[a + 2]!, vx = P[c]! - P[a]!, vy = P[c + 1]! - P[a + 1]!, vz = P[c + 2]! - P[a + 2]!;
        if (uz * vx - ux * vz !== 0) continue;
        vertical++;
        const nx = uy * vz - uz * vy, nz = ux * vy - uy * vx;
        expect(nx * dir[0] + nz * dir[1], `sector ${JSON.stringify(sector)}`).toBeGreaterThan(0);
      }
      expect(vertical).toBe(8);
    }
  });
  it('indices stay in range and ring vertices come first (the ring part is unchanged by the skirt)', () => {
    const g = one();
    for (const i of g.indices) expect(i).toBeLessThan(g.positions.length / 3);
    const plain = buildRingSector(base({ sector: { x0: 104, y0: 100, x1: 106, y1: 102 }, innerRadiusBlocks: 2 })); // hole 98..102: no side touches
    expect(plain.positions.length / 3).toBe(81);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Task 12: the horizon data source, the time-sliced ring and its installer.
// ---------------------------------------------------------------------------------------------------------------------
type Tier = 'low' | 'medium' | 'high';
type Hook = { id: string; before?: (c: unknown) => void; after?: (c: unknown) => void };
type Listener = (e: Readonly<GfxEffects>, env: GfxWorldEnv, chosen: Readonly<GfxEffects>) => void;

/** tickMs: the sky's fog tick cadence (0, the default: a tick after every frame; SkyboxRenderer ticks every 0.8 s). */
interface RigOpts { tier?: Tier; eff?: number; loaded?: number; cost?: number; withHaze?: boolean; tickMs?: number }

function horizonRig(o: RigOpts = {}) {
  const rec = createHorizonRingRecord();
  const w = {
    centre: { x: 100, y: 100 } as { x: number; y: number } | null, eff: o.eff ?? 8, loaded: o.loaded ?? o.eff ?? 8,
    map: false, sealed: false, fog: true, tier: (o.tier ?? 'medium') as Tier | 'classic',
    pending: new Set<number>(), unknownColour: new Set<number>(),
  };
  const readLog: number[] = [];
  let colourCalls = 0;
  const land = {
    read: (bx: number, by: number) => { readLog.push(bx * 256 + by); return w.pending.has(bx * 256 + by) ? LAND_PENDING : block(bx, by); },
    colorOf: (t: number): [number, number, number] | null => { colourCalls++; return w.unknownColour.has(t) ? null : colorOf(t); },
  };
  let fogExt: ((r: { near: number; far: number }) => { near: number; far: number }) | null = null;
  const env: GfxWorldEnv = {
    ...NULL_ENV, landHeights: () => land, terrainCentre: () => w.centre, effectiveDrawDistance: () => w.eff,
    loadedDrawDistance: () => w.loaded, mapView: () => w.map, sealedInterior: () => w.sealed, distanceFogEnabled: () => w.fog,
    // reapplyFog runs a fog tick now, as SkyboxRenderer.reapplyFog does.
    fogHost: () => ({ setFogExtension: (e) => { fogExt = e as typeof fogExt; }, reapplyFog: () => { fogExt?.({ near: 150, far: 2400 }); } }),
  };
  const hooks: Hook[] = [];
  const switches: Record<string, (on: boolean) => void> = {};
  const infos: Record<string, () => unknown> = {};
  const listeners: Listener[] = [];
  const rt = {
    pipeline: { addFrameHook: (h: Hook) => { hooks.push(h); return () => {}; } },
    shader: { add: () => () => {} },
    env: () => env, state: () => ({ active: w.tier }),
    onEffects: (fn: Listener) => { listeners.push(fn); return () => {}; },
    debugInfo: (n: string, fn: () => unknown) => { infos[n] = fn; return () => {}; },
    debugSwitch: (n: string, fn: (on: boolean) => void) => { switches[n] = fn; return () => {}; },
  };
  let t = 0;
  let nextTick = 0;
  let builds = 0;
  const builtSectors: Array<RingSectorInput['sector']> = [];
  const cost = o.cost ?? 1;
  // GFX_FEATURES order: the ring, then haze.
  createHorizonInstaller({ record: rec, now: () => t, build: (i) => { t += cost; builds++; builtSectors.push(i.sector); return buildRingSector(i); } })(rt as never);
  if (o.withHaze) createHazeInstaller(() => t / 1000)(rt as never);
  const ctx = { env, frame: 0 };
  /** The ring is shown this instant (true only inside an Enhanced frame). */
  const shown = (): boolean => rec.shown;
  /** Nothing of the ring is held any more: no sectors, not shown. */
  const gone = (): boolean => rec.sectors.size === 0 && !rec.shown;
  const sectors = (): HorizonSector[] => [...rec.sectors.values()]; // a copy: the record's own map changes
  /** One Enhanced frame (then, with haze, one sky fog tick at retail 150 / 2400): returns the sectors built this frame. */
  const frame = (inFrame?: () => void, dtMs = 16): number => {
    t += dtMs;
    const b0 = builds;
    for (const h of hooks) h.before?.(ctx);
    inFrame?.();
    for (const h of [...hooks].reverse()) h.after?.(ctx);
    if (fogExt && (!o.tickMs || t >= nextTick)) { fogExt({ near: 150, far: 2400 }); nextTick = t + (o.tickMs ?? 0); }
    return builds - b0;
  };
  const info = () => infos[HORIZON_DEBUG_INFO]!() as Record<string, unknown>;
  /** Frames (at least one, so a change made since the last frame is seen) until the report is no longer pending. */
  const settle = (max = 400): number => { let n = 0; do { frame(); n++; } while (info().pending === true && n < max); return n; };
  const effects = (e: Readonly<GfxEffects>) => { for (const l of listeners) l(e, env, e); };
  return {
    rec, w, hooks, switches, infos, info, frame, settle, shown, gone, sectors, readLog, builtSectors, effects,
    builds: () => builds, colourCalls: () => colourCalls, now: () => t, advance: (ms: number) => { t += ms; },
    enable: (tier: Tier = 'medium') => { w.tier = tier; effects(presetEffects(tier)); },
  };
}

/** The blocks that have a ring vertex strictly inside them (a vertex on a block edge belongs to two blocks). */
function coveredBlocks(meshes: HorizonSector[]): Set<number> {
  const out = new Set<number>();
  for (const m of meshes) {
    const p = m.positions;
    for (let k = 0; k < p.length; k += 3) {
      const x = p[k] / 192, z = p[k + 2] / 192;
      if (Number.isInteger(x) || Number.isInteger(z)) continue;
      out.add(Math.floor(x) * 256 + Math.floor(z));
    }
  }
  return out;
}

/** Every block in the circle (centre, radiusM) outside the hole that has no ring vertex. */
function uncovered(meshes: HorizonSector[], c: { x: number; y: number }, inner: number, radiusM: number): number[] {
  const got = coveredBlocks(meshes);
  const miss: number[] = [];
  const span = Math.ceil(radiusM / 192) + 1;
  for (let bx = c.x - span; bx <= c.x + span; bx++) {
    for (let by = c.y - span; by <= c.y + span; by++) {
      if (ringIncludesBlock(bx, by, c, inner, radiusM) && !got.has(bx * 256 + by)) miss.push(bx * 256 + by);
    }
  }
  return miss;
}

function vertexBlocks(meshes: HorizonSector[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const m of meshes) {
    const p = m.positions;
    for (let k = 0; k < p.length; k += 3) out.push([p[k] / 192, p[k + 2] / 192]);
  }
  return out;
}

const resetFar = (): void => {
  farState.ringOuterM = null; farState.ringDrawnM = null; farState.fogEndM = 2400; farState.fogGoalM = 2400; farState.fogGoalRingM = null;
};

describe('horizon installer', () => {
  afterEach(resetFar);

  it('pins its names and constants: published outer = tier fog target + 2 margins; reach inflated by the hysteresis', () => {
    expect([HORIZON_HOOK_ID, HORIZON_DEBUG_INFO]).toEqual(['horizon', 'horizon']);
    expect([HORIZON_SECTOR_BLOCKS, HORIZON_FRAME_BUDGET_MS, HORIZON_HYSTERESIS_BLOCKS, HORIZON_REACH_INFLATE_M, HORIZON_SHED_HIDE_S]).toEqual([8, 2, 2, 384, 5]);
    expect([horizonOuterM('low'), horizonOuterM('medium'), horizonOuterM('high')]).toEqual([3000 + 384, 4884, 6384]);
    expect(MARGIN_M).toBe(192);
  });

  it('registers one frame hook and the horizon report (no debug switch: there is no three material to probe)', () => {
    const r = horizonRig();
    expect(r.hooks.map((h) => h.id)).toEqual(['horizon']);
    expect(Object.keys(r.switches)).toEqual([]);
    expect(Object.keys(r.infos)).toEqual(['horizon']);
  });

  it('Medium: ringOuterM is null while the first ring builds, then 4884 once it is complete', () => {
    const r = horizonRig();
    r.enable('medium');
    expect(farState.ringOuterM).toBeNull();
    r.frame();
    expect(r.info().pending).toBe(true);
    expect(farState.ringOuterM).toBeNull(); // incomplete with no old ring drawn
    const frames = r.settle();
    expect(frames).toBeGreaterThan(3); // never in one frame
    expect(r.info().pending).toBe(false);
    expect(farState.ringOuterM).toBe(4884);
    expect(r.sectors().length).toBeGreaterThan(0);
  });

  it('High: 6384', () => {
    const r = horizonRig({ tier: 'high' });
    r.enable('high');
    r.settle();
    expect(farState.ringOuterM).toBe(6384);
  });

  it('the ring is shown only inside an Enhanced frame (the record is not shown between frames)', () => {
    const r = horizonRig();
    r.enable(); r.settle();
    let seen = false;
    r.frame(() => { seen = r.shown(); });
    expect(seen).toBe(true);
    expect(r.shown()).toBe(false);
  });

  it('the record holds typed, matching position / normal / colour / index arrays per sector, and counts the triangles', () => {
    const r = horizonRig();
    r.enable(); r.settle();
    const got = r.sectors();
    expect(got.length).toBe(r.info().sectors);
    expect(got.length).toBeGreaterThan(0);
    for (const sec of got) {
      expect(sec.positions).toBeInstanceOf(Float32Array);
      expect(sec.normals.length).toBe(sec.positions.length);
      expect(sec.colors.length).toBe(sec.positions.length);
      expect(sec.indices).toBeInstanceOf(Uint32Array);
      expect(sec.indices.length % 3).toBe(0);
    }
    expect(r.rec.triangles).toBe(got.reduce((n, x) => n + x.indices.length / 3, 0));
    expect(r.info().tris).toBe(r.rec.triangles);
  });

  it('NO_EFFECTS: ringOuterM null, every sector and the shown flag leave the record, synchronously; the effect back on rebuilds the same ring', () => {
    const r = horizonRig();
    r.enable(); r.settle();
    expect(farState.ringOuterM).toBe(4884);
    const n = r.sectors().length;
    const v = r.rec.version;
    r.effects(NO_EFFECTS);
    expect(farState.ringOuterM).toBeNull();
    expect(r.gone()).toBe(true);
    expect(r.rec.triangles).toBe(0);
    expect(r.rec.version).toBeGreaterThan(v);
    expect(r.info().sectors).toBe(0);
    r.enable(); r.settle();
    expect(r.sectors().length).toBe(n);
    expect(farState.ringOuterM).toBe(4884);
  });

  it('a move rebuilds the sectors whose blocks just entered the hole first: no ring or skirt vertex inside the new hole after the next frames', () => {
    // Behind them in the queue sit older stale sectors: a 2-block move recentres the anchor and restales the far edge, and a
    // few frames later most of it still waits. The next 1-block move's near sectors are newer, so oldest-first alone would
    // build the whole far edge before them, and the old near sectors would keep their skirt wall inside the drawn grid.
    const r = horizonRig({ eff: 8 });
    r.enable(); r.settle();
    r.w.centre = { x: 102, y: 100 };
    for (let f = 0; f < 6; f++) r.frame();
    expect(r.info().queue as number).toBeGreaterThan(6); // the far edge is still queued
    r.w.centre = { x: 103, y: 100 };
    const inside = (): number => vertexBlocks(r.sectors()).filter(([x, y]) => x > 103 - 8 && x < 103 + 9 && y > 100 - 8 && y < 100 + 9).length;
    for (let f = 0; f < 3; f++) r.frame();
    expect(inside()).toBe(0);
  });

  it('a one-block move: the gap sectors at once, then at most the 2 ms budget a frame (1 ms a sector: 2); the old ring and ringOuterM stay', () => {
    const r = horizonRig();
    r.enable(); r.settle();
    r.w.centre = { x: 101, y: 100 };
    const perFrame: number[] = [];
    const urgent: number[] = [];
    do {
      perFrame.push(r.frame(() => { expect(r.shown()).toBe(true); }));
      urgent.push(r.info().lastUrgent as number);
      if (r.info().pending === true) expect(farState.ringOuterM).toBe(4884); // the old ring is still drawn
    } while (r.info().pending === true && perFrame.length < 400);
    expect(urgent[0]).toBeGreaterThan(0);
    expect(perFrame[0]).toBe(urgent[0]); // the gap took the frame's budget (1 ms each), so nothing else ran
    expect(perFrame.slice(1).every((n) => n <= 2)).toBe(true);
    expect(Math.max(...perFrame.slice(1))).toBe(2);
    expect(farState.ringOuterM).toBe(4884);
    for (const [x, y] of vertexBlocks(r.sectors())) expect(x > 101 - 8 && x < 101 + 9 && y > 100 - 8 && y < 100 + 9).toBe(false);
  });

  it('(b) a normal one-block move restales only sectors touching the hole; the outer edge waits for the hysteresis', () => {
    const r = horizonRig();
    r.enable(); r.settle();
    const total = r.info().sectors as number;
    r.builtSectors.length = 0;
    r.w.centre = { x: 101, y: 100 };
    r.settle();
    expect(r.builtSectors.length).toBeGreaterThan(0);
    expect(r.builtSectors.length).toBeLessThan(total / 3);
    for (const s of r.builtSectors) {
      // the sector's block range meets the square of the old or new hole plus one
      expect(s.x0 <= 101 + 9 && s.x1 > 100 - 9 && s.y0 <= 100 + 9 && s.y1 > 100 - 9).toBe(true);
    }
    expect(r.info().anchor).toEqual([100, 100]);
  });

  it('a hole move across a sector boundary re-skirts the next sector even though all its blocks stay in the ring', () => {
    // Centre 102 -> 103 (inner 8): the hole's east column becomes 111, the last column of sector 104..111, so column 112
    // (sector 112..119, every block in the ring before and after) newly borders the hole and needs its west skirt.
    const r = horizonRig();
    r.w.centre = { x: 102, y: 100 };
    r.enable(); r.settle();
    r.w.centre = { x: 103, y: 100 };
    r.settle();
    // Every edge point of column 112 along the hole's east side: the ring vertex there and a skirt bottom RING_SKIRT_M under it.
    const ys = new Map<number, number[]>();
    for (const m of r.sectors()) {
      const p = m.positions;
      for (let k = 0; k < p.length; k += 3) if (p[k] === 112 * 192) (ys.get(p[k + 2]) ?? ys.set(p[k + 2], []).get(p[k + 2])!).push(p[k + 1]);
    }
    // (Endpoints excluded: there the next sector's ring block 111,91 or 111,109 also has an edge vertex, at its own height.)
    for (let z = (100 - 8) * 192 + 48; z < (100 + 9) * 192; z += 48) {
      const at = ys.get(z) ?? [];
      // (On a sector boundary two sectors each hold the point, each at its own first-wins height: so pair, not max - min.)
      expect(at.length, `x 112, z ${z / 192}`).toBeGreaterThan(1);
      for (const y of at) expect(at.some((o) => Math.abs(Math.abs(o - y) - RING_SKIRT_M) < 1e-3), `x 112, z ${z / 192}, y ${y}`).toBe(true);
    }
  });

  it('(b) at the hysteresis the anchor recentres; the outer rebuild keeps ringOuterM published (no fog pump)', () => {
    const r = horizonRig();
    r.enable(); r.settle();
    r.w.centre = { x: 101, y: 100 }; r.settle();
    r.builtSectors.length = 0;
    r.w.centre = { x: 102, y: 100 };
    let frames = 0;
    do { r.frame(); frames++; expect(farState.ringOuterM).toBe(4884); } while (r.info().pending === true && frames < 400);
    expect(r.info().anchor).toEqual([102, 100]);
    expect(r.builtSectors.length).toBeGreaterThan(5); // the outer edge rebuilt
    expect(uncovered(r.sectors(), { x: 102, y: 100 }, 8, 4884 - 192)).toEqual([]);
  });

  it('(b) more than the hysteresis from the complete ring\'s anchor while rebuilding: ringOuterM null until complete', () => {
    const r = horizonRig();
    r.enable(); r.settle();
    r.w.centre = { x: 101, y: 100 }; r.settle();
    r.w.centre = { x: 102, y: 100 }; r.frame(); // recentred: the complete ring is still the one anchored at 100
    expect(r.info().pending).toBe(true);
    expect(farState.ringOuterM).toBe(4884);
    r.w.centre = { x: 103, y: 100 }; r.frame(); // 3 from the complete ring's anchor, 1 from the new anchor: not a teleport
    expect(r.info().anchor).toEqual([102, 100]);
    expect(r.info().sectors).toBeGreaterThan(0); // the old ring was kept
    expect(farState.ringOuterM).toBeNull();
    r.settle();
    expect(farState.ringOuterM).toBe(4884);
  });

  it('free sectors still never rebuild the whole ring in one frame (a per-frame sector cap)', () => {
    const r = horizonRig({ cost: 0 });
    r.enable();
    const perFrame: number[] = [];
    do perFrame.push(r.frame()); while (r.info().pending === true && perFrame.length < 400);
    expect(Math.max(...perFrame)).toBe(HORIZON_MAX_SECTORS_PER_FRAME);
    expect(HORIZON_MAX_SECTORS_PER_FRAME).toBeLessThan(r.info().sectors as number);
  });

  it('M2: the budget clock starts at the top of the hook: time spent before the queue (here a slow centre read) counts', () => {
    const r = horizonRig({ cost: 0 });
    let slow = false;
    const env = r.w;
    r.enable();
    // the hook reads the terrain centre before planning; make that read cost the whole budget
    const origCentre = { ...env.centre! };
    Object.defineProperty(env, 'centre', { get: () => { if (slow) r.advance(HORIZON_FRAME_BUDGET_MS); return origCentre; }, configurable: true });
    slow = true;
    expect(r.frame()).toBe(0);
  });

  it('a teleport (more than the hysteresis from the anchor) drops the old ring at once and publishes null until the new one is complete', () => {
    const r = horizonRig();
    r.enable(); r.settle();
    r.w.centre = { x: 140, y: 60 };
    r.frame();
    expect(farState.ringOuterM).toBeNull();
    for (const [x, y] of vertexBlocks(r.sectors())) expect(Math.max(Math.abs(x - 140.5), Math.abs(y - 60.5))).toBeLessThan(40);
    r.settle();
    expect(farState.ringOuterM).toBe(4884);
  });

  describe('I1: no uncovered gap while ringOuterM is published', () => {
    const check = (r: ReturnType<typeof horizonRig>, c: { x: number; y: number }, inner: number): void => {
      expect(farState.ringOuterM).toBe(4884);
      expect(uncovered(r.sectors(), c, inner, farState.ringOuterM! - 192)).toEqual([]);
    };
    it('after a +1 centre move and exactly one frame', () => {
      const r = horizonRig();
      r.enable(); r.settle();
      r.w.centre = { x: 101, y: 100 };
      r.frame();
      expect(r.info().pending).toBe(true);
      check(r, { x: 101, y: 100 }, 8);
    });
    it('after a diagonal move and exactly one frame', () => {
      const r = horizonRig();
      r.enable(); r.settle();
      r.w.centre = { x: 101, y: 101 };
      r.frame();
      check(r, { x: 101, y: 101 }, 8);
    });
    it('after a draw-distance drop 15 -> 8 and exactly one frame (the whole band at once: an over-budget frame)', () => {
      const r = horizonRig({ eff: 15, loaded: 15 });
      r.enable(); r.settle();
      r.w.eff = 8; // the terrain still has 15 loaded until its next update, the hole follows min(effective, loaded)
      r.frame();
      expect(r.info().lastUrgent as number).toBeGreaterThan(HORIZON_MAX_SECTORS_PER_FRAME);
      check(r, { x: 100, y: 100 }, 8);
    });
  });

  it('I2: during an arrival (loaded 0) nothing is planned or built and ringOuterM is null; then the ring is built once', () => {
    const r = horizonRig({ eff: 8, loaded: 0 });
    r.enable();
    for (let i = 0; i < 10; i++) {
      let vis = true;
      r.frame(() => { vis = r.shown(); });
      expect(vis).toBe(false);
    }
    expect(r.builds()).toBe(0);
    expect(r.info().pending).toBe(true);
    expect(farState.ringOuterM).toBeNull();
    r.w.loaded = 8;
    r.settle();
    expect(farState.ringOuterM).toBe(4884);
    expect(r.builds()).toBe(r.info().desired); // each sector built exactly once, for the terrain that arrived
    expect(new Set(r.builtSectors.map((s) => `${s.x0},${s.y0}`)).size).toBe(r.builds());
  });

  it('I3: a pending block is not cached; its sector holds the ring unpublished until the data arrives', () => {
    const r = horizonRig();
    const k = 100 * 256 + 112; // in the ring: 12 blocks north of the centre
    r.w.pending.add(k);
    r.enable();
    for (let i = 0; i < 200; i++) r.frame(undefined, 50);
    expect(r.info().pendingSectors).toBe(1);
    expect(r.info().queue).toBe(0);
    expect(r.info().pending).toBe(true);
    expect(farState.ringOuterM).toBeNull();
    expect(r.readLog.filter((x) => x === k).length).toBeGreaterThan(2); // re-read on the retry timer, never cached
    r.w.pending.delete(k);
    r.frame(undefined, HORIZON_RETRY_MS);
    r.settle();
    expect(r.info().pendingSectors).toBe(0);
    expect(farState.ringOuterM).toBe(4884);
    expect(coveredBlocks(r.sectors()).has(k)).toBe(true);
  });

  it('(c) an unknown terrain colour draws the fallback, asks once per build, and is rebuilt once the colour is known', () => {
    const r = horizonRig();
    r.w.unknownColour.add(10);
    r.enable();
    r.frame();
    const b1 = r.builds();
    expect(r.colourCalls()).toBeLessThanOrEqual(b1 * 20); // the test terrain has 20 types: at most one ask per type per build
    r.settle();
    expect(farState.ringOuterM).toBe(4884); // a colour does not hold the ring back
    const fb = r.info().fallbackSectors as number;
    expect(fb).toBeGreaterThan(0);
    const hasFallback = (): boolean => r.sectors().some((m) => {
      const c = m.colors;
      for (let i = 0; i < c.length; i += 3) if (Math.abs(c[i] - HORIZON_FALLBACK_COLOR[0]) < 1e-6 && Math.abs(c[i + 2] - HORIZON_FALLBACK_COLOR[2]) < 1e-6) return true;
      return false;
    });
    expect(hasFallback()).toBe(true);
    for (let i = 0; i < 20; i++) r.frame(undefined, 50); // retries while still unknown change nothing
    expect(r.info().fallbackSectors).toBe(fb);
    r.w.unknownColour.delete(10);
    const before = r.builds();
    r.frame(undefined, HORIZON_RETRY_MS);
    r.settle();
    expect(r.builds() - before).toBe(fb);
    expect(r.info().fallbackSectors).toBe(0);
    expect(hasFallback()).toBe(false);
    expect(farState.ringOuterM).toBe(4884);
  });

  it('mapView hides the ring and publishes null; leaving map view shows it again with no rebuild', () => {
    const r = horizonRig();
    r.enable(); r.settle();
    r.w.map = true;
    let vis = true;
    const n = r.frame(() => { vis = r.shown(); });
    expect(vis).toBe(false);
    expect(n).toBe(0);
    expect(farState.ringOuterM).toBeNull();
    r.w.map = false;
    expect(r.frame(() => { vis = r.shown(); })).toBe(0);
    expect(vis).toBe(true);
    expect(farState.ringOuterM).toBe(4884);
  });

  it('a sealed interior hides the ring and publishes null', () => {
    const r = horizonRig();
    r.enable(); r.settle();
    r.w.sealed = true;
    let vis = true;
    r.frame(() => { vis = r.shown(); });
    expect(vis).toBe(false);
    expect(farState.ringOuterM).toBeNull();
  });

  describe('(a) shed below Medium', () => {
    it('with real haze, draw distance 8 by day: the ring stays through the ease and hides once the fog shown reaches the Low goal', () => {
      const r = horizonRig({ eff: 8, loaded: 8, withHaze: true });
      r.enable('medium');
      for (let i = 0; i < 80; i++) r.frame(undefined, 50); // ring built, fog eased out
      expect(farState.ringOuterM).toBe(4884);
      expect(farState.fogEndM).toBe(4500);
      r.w.tier = 'low';
      r.effects(presetEffects('low'));
      expect(farState.ringOuterM).toBeNull();
      const t0 = r.now();
      let hiddenAt: number | null = null;
      let fogAtHide = 0;
      for (let i = 0; i < 200 && hiddenAt === null; i++) {
        let vis = false;
        const fogBefore = farState.fogEndM;
        r.frame(() => { vis = r.shown(); }, 50);
        if (!vis) { hiddenAt = r.now() - t0; fogAtHide = fogBefore; }
      }
      expect(hiddenAt).not.toBeNull();
      expect(hiddenAt!).toBeGreaterThanOrEqual(1000); // haze's 1 s ease from 4500 to the retail 2400 (> the 1344 m grid edge)
      expect(hiddenAt!).toBeLessThan(HORIZON_SHED_HIDE_S * 1000); // not the backstop
      expect(fogAtHide).toBe(2400);
      expect(farState.fogGoalM).toBe(2400);
      expect(farState.fogGoalRingM).toBeNull();
      expect(r.gone()).toBe(true);
    });

    it('the first shed frame does not hide, even when the fog shown equals the goal haze last computed WITH the ring', () => {
      const r = horizonRig();
      r.enable(); r.settle();
      farState.fogEndM = 4500; farState.fogGoalM = 4500; farState.fogGoalRingM = 4884; // haze's last frame, with the ring
      r.w.tier = 'low'; r.effects(presetEffects('low'));
      let vis = false;
      r.frame(() => { vis = r.shown(); });
      expect(vis).toBe(true);
      // haze's next frame: the goal without the ring
      farState.fogGoalM = 2400; farState.fogGoalRingM = null;
      r.frame(() => { vis = r.shown(); });
      expect(vis).toBe(true); // the fog shown is still 4500
      farState.fogEndM = 2400;
      r.frame(() => { vis = r.shown(); });
      expect(vis).toBe(false);
      expect(r.gone()).toBe(true);
    });

    it('inert haze hides at once: haze overridden off, distance fog off', () => {
      for (const make of [
        (r: ReturnType<typeof horizonRig>) => { r.effects({ ...presetEffects('low'), haze: false }); },
        (r: ReturnType<typeof horizonRig>) => { r.w.fog = false; r.effects(presetEffects('low')); },
      ]) {
        const r = horizonRig();
        r.enable(); r.settle();
        farState.fogEndM = 4500; farState.fogGoalM = 4500; farState.fogGoalRingM = 4884;
        r.w.tier = 'low';
        make(r);
        let vis = true;
        r.frame(() => { vis = r.shown(); });
        expect(vis).toBe(false);
        expect(r.gone()).toBe(true);
        resetFar();
      }
    });

    it('the 5 s backstop hides it if haze never reports the goal reached', () => {
      const r = horizonRig();
      r.enable(); r.settle();
      farState.fogEndM = 4500; farState.fogGoalM = 2400; farState.fogGoalRingM = null;
      r.w.tier = 'low'; r.effects(presetEffects('low'));
      let vis = false;
      r.frame(() => { vis = r.shown(); }, 100);
      expect(vis).toBe(true);
      for (let i = 0; i < 48; i++) r.frame(undefined, 100);
      r.frame(() => { vis = r.shown(); }, 100);
      expect(vis).toBe(true); // 4.9 s after the first shed frame
      r.frame(() => { vis = r.shown(); }, 200);
      expect(vis).toBe(false);
    });

    it('turning horizon back on during a shed resumes the ring without a rebuild', () => {
      const r = horizonRig({ eff: 15, loaded: 15 });
      r.enable(); r.settle();
      farState.fogEndM = 4500; farState.fogGoalM = 3000; farState.fogGoalRingM = null;
      r.w.tier = 'low'; r.effects(presetEffects('low'));
      r.frame();
      r.enable('medium');
      expect(r.frame()).toBe(0);
      expect(farState.ringOuterM).toBe(4884);
    });
  });

  it('the inner hole follows the terrain actually drawn: min(effective, loaded); a change rebuilds only the affected sectors', () => {
    const r = horizonRig({ eff: 10, loaded: 6 });
    r.enable(); r.settle();
    const total = r.info().sectors as number;
    expect(r.info().inner).toBe(6);
    const has7 = vertexBlocks(r.sectors()).some(([x, y]) => Math.max(Math.abs(Math.floor(x) - 100), Math.abs(Math.floor(y) - 100)) === 7);
    expect(has7).toBe(true);
    r.w.loaded = 10;
    const b0 = r.builds();
    r.frame();
    expect(r.info().inner).toBe(10);
    r.settle();
    expect(r.builds() - b0).toBeLessThan(total);
    for (const [x, y] of vertexBlocks(r.sectors())) expect(x > 100 - 10 && x < 100 + 11 && y > 100 - 10 && y < 100 + 11).toBe(false);
  });

  it('block reads are cached: moving re-reads none of the blocks already read', () => {
    const r = horizonRig();
    r.enable(); r.settle();
    const first = new Set(r.readLog);
    expect(first.size).toBe(r.readLog.length); // each block read once
    const n0 = r.readLog.length;
    r.w.centre = { x: 101, y: 100 }; r.settle();
    r.w.centre = { x: 102, y: 100 }; r.settle(); // the anchor recentres: new outer blocks
    const again = r.readLog.slice(n0);
    expect(again.filter((k) => first.has(k))).toEqual([]);
    expect(again.length).toBeGreaterThan(0);
  });

  it('with no terrain centre: nothing built, ringOuterM null, not pending', () => {
    const r = horizonRig();
    r.w.centre = null;
    r.enable();
    r.frame();
    expect([r.info().sectors, farState.ringOuterM, r.info().pending]).toEqual([0, null, false]);
  });
});

describe('haze publishes its fog goal for the ring (farState.fogGoalM / fogGoalRingM)', () => {
  afterEach(resetFar);
  it('the goal and the ring it was computed with, then the no-ring goal once the ring is unpublished', () => {
    const r = horizonRig({ eff: 8, loaded: 8, withHaze: true });
    r.enable('medium');
    for (let i = 0; i < 80; i++) r.frame(undefined, 50);
    expect([farState.fogGoalM, farState.fogGoalRingM]).toEqual([4500, 4884]);
    r.w.map = true; // haze eases back to retail in map view; the ring is hidden and unpublished
    r.frame();
    expect([farState.fogGoalM, farState.fogGoalRingM]).toEqual([2400, null]);
  });
});

describe('horizon data source', () => {
  it('createLandHeights reads a block by file id into typed arrays, carries the height table, and passes pending through', () => {
    const table = new Float32Array(256).map((_, k) => k);
    const ids: number[] = [];
    const src = createLandHeights({
      readBlock: (id) => {
        ids.push(id);
        if (id === TerrainManager.blockToFileId(3, 4)) return { kind: 'data', data: { heights: Array(81).fill(7), terrain: Array(81).fill(0x8004) } };
        return id === TerrainManager.blockToFileId(6, 6) ? { kind: 'pending' } : { kind: 'absent' };
      },
      landHeightTable: () => table, texGidOf: () => undefined, rgbaOf: () => null,
    });
    const b = src.read(3, 4);
    if (b === null || b === LAND_PENDING) throw new Error('expected data');
    expect(ids).toEqual([TerrainManager.blockToFileId(3, 4)]);
    expect(b.heights).toBeInstanceOf(Uint8Array);
    expect(b.terrain).toBeInstanceOf(Uint16Array);
    expect([b.heights[80], b.terrain[0], b.landHeightTable]).toEqual([7, 0x8004, table]);
    expect(src.read(5, 5)).toBeNull();
    expect(src.read(6, 6)).toBe(LAND_PENDING);
  });

  it('a block without terrain words or with short heights reads as null', () => {
    const src = createLandHeights({ readBlock: () => ({ kind: 'data', data: { heights: [1, 2] } }), landHeightTable: () => undefined, texGidOf: () => undefined, rgbaOf: () => null });
    expect(src.read(1, 1)).toBeNull();
  });

  it('colorOf: the linear mean of the base texture, cached; null (never cached) while unavailable or decoded across a DAT miss', () => {
    let calls = 0;
    let state: 'none' | 'miss' | 'ok' = 'none';
    const data = new Uint8Array([255, 0, 0, 255, 0, 0, 0, 255]);
    const src = createLandHeights({
      readBlock: () => ({ kind: 'absent' }), landHeightTable: () => undefined, texGidOf: (t) => (t === 4 ? 0x05001234 : undefined),
      rgbaOf: () => {
        calls++;
        if (state === 'none') return null;
        if (state === 'miss') noteDatMiss(); // a placeholder decode: a palette was not resident
        return { width: 2, height: 1, data };
      },
    });
    expect(src.colorOf(4)).toBeNull();
    expect(src.colorOf(9)).toBeNull(); // no texture for the type
    state = 'miss';
    expect(src.colorOf(4)).toBeNull();
    state = 'ok';
    expect(src.colorOf(4)).toEqual([0.5, 0, 0]);
    expect(src.colorOf(4)).toEqual([0.5, 0, 0]);
    expect(calls).toBe(3);
    expect(averageRgbaLinear(new Uint8Array([188, 188, 188, 255]))![0]).toBeCloseTo(0.5029, 3);
  });

  it('TerrainManager.readBlock reads without loading or caching; getLandHeightTable; getLoadedCentre after update', () => {
    const table = new Float32Array(256);
    const tm = new TerrainManager({ loadRadius: 1, landHeightTable: table });
    expect(tm.readBlock(1)).toEqual({ kind: 'absent' }); // not initialised
    let reads = 0;
    const present = new Set([TerrainManager.blockToFileId(10, 10), TerrainManager.blockToFileId(50, 50)]);
    tm.init({ hasFile: (id) => present.has(id), getReader: (id) => id }, {
      read: () => { reads++; return { heights: Array(81).fill(1), terrain: Array(81).fill(0) }; },
    });
    expect(tm.getLoadedCentre()).toBeNull();
    const d = tm.readBlock(TerrainManager.blockToFileId(50, 50));
    expect(d.kind === 'data' ? d.data.heights.length : -1).toBe(81);
    expect(tm.readBlock(TerrainManager.blockToFileId(50, 50)).kind).toBe('data');
    expect(reads).toBe(2); // not cached
    expect(tm.getMesh(TerrainManager.blockToFileId(50, 50))).toBeUndefined();
    expect(tm.getLoadedMeshes().size).toBe(0);
    expect(tm.readBlock(TerrainManager.blockToFileId(51, 50))).toEqual({ kind: 'absent' });
    expect(tm.getLandHeightTable()).toBe(table);
    tm.update(10 * 192 + 5, 10 * 192 + 5);
    expect(tm.getLoadedCentre()).toEqual({ blockX: 10, blockY: 10 });
    tm.clear();
    expect(tm.getLoadedCentre()).toBeNull();
  });

  it('TerrainManager.readBlock: a throw during a streamed-DAT miss is pending; a throw with no miss is absent (a bad block)', () => {
    const pendingTm = new TerrainManager();
    pendingTm.init({ hasFile: () => true, getReader: () => { noteDatMiss(); throw new Error('not resident'); } }, { read: () => ({ heights: [] }) });
    expect(pendingTm.readBlock(TerrainManager.blockToFileId(1, 1))).toEqual({ kind: 'pending' });
    const badTm = new TerrainManager();
    badTm.init({ hasFile: () => true, getReader: () => 0 }, { read: () => { throw new Error('bad'); } });
    expect(badTm.readBlock(TerrainManager.blockToFileId(1, 1))).toEqual({ kind: 'absent' });
  });
});

describe('I2: a teleport snaps the fog in to the grid edge; a shed still eases', () => {
  afterEach(resetFar);

  it('Medium dd 15 with real haze, teleport +20 with the loaded radius kept: the fog never shows past the grid edge while the new ring builds', () => {
    // The sky ticks its fog every 0.8 s, as SkyboxRenderer does: the snap must reach the fog without waiting for one.
    const r = horizonRig({ eff: 15, loaded: 15, withHaze: true, tickMs: 800 });
    r.enable('medium');
    for (let i = 0; i < 80; i++) r.frame(undefined, 50);
    expect([farState.ringOuterM, farState.fogEndM]).toEqual([4884, 4500]);
    expect(farState.ringDrawnM).toBe(4884);
    const gridEdge = 15 * 192 - 192;
    r.w.centre = { x: 120, y: 100 };
    let frames = 0;
    let unpublished = 0;
    do {
      r.frame(undefined, 16);
      frames++;
      // While no ring is published (the new one is incomplete), the fog shown may not reach past the grid edge.
      if (farState.ringOuterM === null) { unpublished++; expect(farState.fogEndM, `frame ${frames}`).toBeLessThanOrEqual(gridEdge); }
    } while (r.info().pending === true && frames < 400);
    expect(unpublished).toBeGreaterThan(3); // the new ring really took several frames
    expect(farState.ringOuterM).toBe(4884);
    for (let i = 0; i < 40; i++) r.frame(undefined, 50);
    expect(farState.fogEndM).toBe(4500); // and the fog eases back out over the new ring
    r.effects(NO_EFFECTS);
  });

  it('ringDrawnM: set while the ring is drawn and during a shed, null when hidden, dropped or torn down', () => {
    const r = horizonRig();
    r.enable(); r.settle();
    expect(farState.ringDrawnM).toBe(4884);
    r.w.map = true; r.frame();
    expect(farState.ringDrawnM).toBeNull();
    r.w.map = false; r.frame();
    expect(farState.ringDrawnM).toBe(4884);
    farState.fogEndM = 4500; farState.fogGoalM = 4500; farState.fogGoalRingM = 4884;
    r.w.tier = 'low'; r.effects(presetEffects('low'));
    r.frame();
    expect([farState.ringOuterM, farState.ringDrawnM]).toEqual([null, 4884]); // a shed keeps it: haze eases
    r.enable('medium'); r.settle();
    r.w.centre = { x: 140, y: 60 }; r.frame(); // a teleport drops the ring; the new one is partial
    expect(r.sectors().length).toBeGreaterThan(0);
    expect(farState.ringDrawnM).toBeNull();
    r.settle();
    expect(farState.ringDrawnM).toBe(4884);
    r.effects(NO_EFFECTS);
    expect(farState.ringDrawnM).toBeNull();
  });
});

describe('SkyboxRenderer.reapplyFog', () => {
  it('runs a fog tick now: a changed extension value reaches the fog without waiting for the tick cadence; a no-op while sealed', () => {
    const desc = {
      tickSize: 0.8, lightTickSize: 15,
      dayGroups: [{ chanceOfOccur: 5, dayName: 'Sunny', skyObjects: [], skyTime: [
        { begin: 0, worldFog: 1, minWorldFog: 100, maxWorldFog: 400, worldFogColor: 0xff101010, dirBright: 0, dirHeading: 0, dirPitch: 0, dirColor: 0, ambBright: 0.2, ambColor: 0, skyObjReplace: [] },
        { begin: 0.5, worldFog: 1, minWorldFog: 150, maxWorldFog: 2400, worldFogColor: 0xff808080, dirBright: 1, dirHeading: 0, dirPitch: 60, dirColor: 0, ambBright: 0.5, ambColor: 0, skyObjReplace: [] },
      ] }],
    } as never;
    const sky = new SkyboxRenderer(desc, { dayLength: 1e9, zeroTimeOfYear: 0, zeroYear: 10, daysPerYear: 360 } as never);
    const fog = makeFog(0x000000, 1, 2);
    sky.setFog(fog);
    sky.noteLandscapeLoaded();
    let far = 6000;
    sky.setFogExtension(() => ({ near: 300, far }));
    sky.update(0.016);
    expect(fog.far).toBe(6000);
    far = 2688;
    sky.reapplyFog();
    expect(fog.far).toBe(2688);
    sky.setSealedInterior(true);
    const sealedFar = fog.far;
    far = 5000;
    sky.reapplyFog();
    expect(fog.far).toBe(sealedFar); // no fog tick runs sealed, and reapplyFog does not run one either
    expect(sealedFar).not.toBe(5000);
  });
});

describe('M3: the uncovered-gap band\'s build time is in the debug report', () => {
  afterEach(resetFar);
  it('lastUrgentMs / maxUrgentMs: 0 before any band; the band\'s time on a draw-distance drop (1 ms a sector here); kept by a quiet frame', () => {
    const r = horizonRig({ eff: 15, loaded: 15 });
    r.enable(); r.settle();
    expect([r.info().lastUrgentMs, r.info().maxUrgentMs]).toEqual([0, 0]);
    r.w.eff = 8;
    r.frame();
    const n = r.info().lastUrgent as number;
    expect(n).toBeGreaterThan(HORIZON_MAX_SECTORS_PER_FRAME);
    expect(r.info().lastUrgentMs).toBe(n); // the fake build costs 1 ms a sector
    expect(r.info().maxUrgentMs).toBe(n);
    r.settle();
    r.w.centre = { x: 101, y: 100 }; r.frame(); // a small band
    const m = r.info().lastUrgent as number;
    expect(m).toBeGreaterThan(0);
    expect(m).toBeLessThan(n);
    expect([r.info().lastUrgentMs, r.info().maxUrgentMs]).toEqual([m, n]);
    r.frame(); // no band this frame: the last band's time is kept
    expect(r.info().lastUrgentMs).toBe(m);
  });
});

describe('M4: a teleport or an arrival during a shed drops the ring at once', () => {
  afterEach(resetFar);
  const shedding = () => {
    const r = horizonRig();
    r.enable(); r.settle();
    farState.fogEndM = 4500; farState.fogGoalM = 2400; farState.fogGoalRingM = null; // haze still easing in
    r.w.tier = 'low'; r.effects(presetEffects('low'));
    let vis = false;
    r.frame(() => { vis = r.shown(); });
    expect(vis).toBe(true); // the shed keeps it while haze eases
    return r;
  };
  it('a teleport (+10)', () => {
    const r = shedding();
    r.w.centre = { x: 110, y: 100 };
    r.frame();
    expect(r.gone()).toBe(true);
    expect(farState.ringDrawnM).toBeNull();
  });
  it('an ordinary one-block move keeps it (within the hysteresis)', () => {
    const r = shedding();
    r.w.centre = { x: 101, y: 100 };
    let vis = false;
    r.frame(() => { vis = r.shown(); });
    expect(vis).toBe(true);
  });
  it('an arrival (loaded 0)', () => {
    const r = shedding();
    r.w.loaded = 0;
    r.frame();
    expect(r.gone()).toBe(true);
  });
});

describe('what is drawn far away does not depend on the camera: player-anchored selection, hysteresis, a plane that encloses it', () => {
  type Cam = { x: number; y: number; z: number };
  /** Every camera position the ring can be seen from while its anchor stays put: the centre block within one block of the anchor (the hysteresis recentres at two) and the camera within +-96 m of that block's midpoint on both axes: 81 positions. */
  const cams = (home: { x: number; y: number }): Cam[] => {
    const out: Cam[] = [];
    for (let bx = -1; bx <= 1; bx++) for (let by = -1; by <= 1; by++) for (const ox of [-96, 0, 96]) for (const oz of [-96, 0, 96]) out.push({ x: (home.x + bx + 0.5) * 192 + ox, y: 100, z: (home.y + by + 0.5) * 192 + oz });
    return out;
  };
  /** The depth the GL stores for a surface at view depth z (near n, far f), as a fraction: drivers floor or round the last of 24 bits. */
  const stored = (q: (x: number) => number, z: number, n: number, f: number): number => q(((f / (f - n)) * (1 - n / z)) * (2 ** 24 - 1)) / (2 ** 24 - 1);
  const STORAGES = { floor: Math.floor, round: Math.round } as const;
  /** Ring vertices by view depth per camera yaw: [clipped by the far plane, read as sky by the god-ray mask under each storage] among the vertices inside a 90 degree horizontal view. Also the farthest vertex distance over all cameras. */
  function census(meshes: HorizonSector[], cameras: Cam[], far: number, near: number): { rows: Array<{ yaw: number; clipped: number; floorSky: number; roundSky: number }>; maxD: number } {
    const rows: Array<{ yaw: number; clipped: number; floorSky: number; roundSky: number }> = [];
    let maxD = 0;
    for (let yawDeg = 0; yawDeg < 360; yawDeg += 10) {
      const fx = Math.sin((yawDeg * Math.PI) / 180), fz = Math.cos((yawDeg * Math.PI) / 180);
      let clipped = 0, floorSky = 0, roundSky = 0;
      for (const cam of cameras) {
        for (const m of meshes) {
          const p = m.positions;
          for (let k = 0; k < p.length; k += 3) {
            const dx = p[k]! - cam.x, dz = p[k + 2]! - cam.z;
            if (yawDeg === 0) maxD = Math.max(maxD, Math.hypot(dx, dz, p[k + 1]! - cam.y));
            const depth = dx * fx + dz * fz;
            if (depth <= near || Math.abs(dx * fz - dz * fx) > depth) continue; // behind, or outside the 90 degree view
            if (depth > far) { clipped++; continue; }
            if (depth < 5000) continue; // nowhere near the sky threshold
            if (stored(Math.floor, depth, near, far) >= GODRAYS_SKY_DEPTH) floorSky++;
            if (stored(Math.round, depth, near, far) >= GODRAYS_SKY_DEPTH) roundSky++;
          }
        }
      }
      rows.push({ yaw: yawDeg, clipped, floorSky, roundSky });
    }
    return { rows, maxD };
  }

  it('the reach pad is pinned to the horizon books: inflate + two block diagonals + the in-block offset', () => {
    expect(HORIZON_HYSTERESIS_BLOCKS).toBe(2); // the camera's block can be one block off the anchor (it recentres at two): the cameras above
    expect(RING_REACH_PAD_M).toBe(HORIZON_REACH_INFLATE_M + 2 * Math.ceil(192 * Math.SQRT2) + Math.ceil(96 * Math.SQRT2));
    expect(ringReachM(6384)).toBe(7448);
  });

  for (const home of [{ x: 100, y: 100 }, { x: 150, y: 60 }]) it(`the far plane derived from the drawn ring (ringReachM) clips and sky-classes no ring vertex at any yaw, from every camera position, under floor and round depth storage; the branch-point plane and the first 5-block reach do not (positive controls), at ${home.x},${home.y}`, () => {
    const r = horizonRig({ tier: 'high', eff: 15, loaded: 15 });
    r.w.centre = home;
    r.enable('high'); r.settle(2000);
    const outer = farState.ringDrawnM;
    expect(outer).toBe(6384);
    const near = 0.1, mesh = r.sectors(), cameras = cams(home);
    expect(cameras.length).toBe(81);
    const oldFar = farPlaneFor(6000, 4000);
    const firstFar = farPlaneFor(6000, 4000, { reachM: outer! + 5 * MARGIN_M, near }); // the reach the first cut of this branch used
    const newFar = farPlaneFor(6000, 4000, { reachM: ringReachM(outer!), near });
    expect(oldFar).toBe(6192);
    const nu = census(mesh, cameras, newFar, near);
    for (const row of nu.rows) { expect(row.clipped, `new plane clipped, yaw ${row.yaw}`).toBe(0); expect(row.floorSky, `floor sky, yaw ${row.yaw}`).toBe(0); expect(row.roundSky, `round sky, yaw ${row.yaw}`).toBe(0); }
    // The worst case itself, on the axis: the farthest vertex from any camera stays below the threshold under both storages, and is past the first 5-block reach (so that reach was understated).
    expect(nu.maxD).toBeGreaterThan(outer! + 5 * MARGIN_M);
    expect(nu.maxD).toBeLessThanOrEqual(ringReachM(outer!));
    for (const [name, q] of Object.entries(STORAGES)) expect(stored(q, nu.maxD, near, newFar), name).toBeLessThan(GODRAYS_SKY_DEPTH);
    expect(stored(Math.round, nu.maxD, near, firstFar)).toBeGreaterThanOrEqual(GODRAYS_SKY_DEPTH);
    // The branch-point plane clips and sky-classes, with a count that moves with yaw.
    const was = census(mesh, cameras, oldFar, near).rows;
    expect(was.reduce((a, row) => a + row.clipped + row.roundSky, 0)).toBeGreaterThan(0);
    expect(new Set(was.map((row) => row.clipped + row.roundSky)).size).toBeGreaterThan(5);
  });

  it('walking across the threshold loads once and does not toggle: the anchor (the selection) moves once per 2 blocks and a reversal inside the dead band changes nothing', () => {
    const r = horizonRig({ tier: 'high', eff: 15, loaded: 15 });
    r.enable('high'); r.settle(2000);
    const anchors: string[] = [];
    const step = (x: number): void => { r.w.centre = { x, y: 100 }; r.settle(2000); anchors.push(String(r.info().anchor)); };
    for (const x of [101, 102, 103, 102, 103, 102, 103, 102]) step(x);
    expect(new Set(anchors)).toEqual(new Set(['100,100', '102,100']));
    expect(anchors.indexOf('102,100')).toBe(1);
    expect(anchors.filter((a, i) => i > 0 && a !== anchors[i - 1]).length).toBe(1); // 100 -> 102 once, then never back
    // the far selection (blocks beyond the old hole by a wide margin) after the jitter equals the one right after the recentre
    const far = (): string[] => [...coveredBlocks(r.sectors())].filter((k) => Math.max(Math.abs(Math.floor(k / 256) - 102), Math.abs((k % 256) - 100)) > 20).sort().map(String);
    const after = far();
    r.builtSectors.length = 0;
    for (const x of [103, 102, 103, 102, 103, 102]) { r.w.centre = { x, y: 100 }; r.settle(2000); }
    expect(far()).toEqual(after);
    expect(r.builtSectors.every((sc) => sc.x0 <= 103 + 16 && sc.x1 > 102 - 16)).toBe(true); // only sectors touching the hole rebuilt
  });
});
