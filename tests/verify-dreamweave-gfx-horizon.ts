/**
 * Enhanced Graphics horizon ring: sector geometry (dreamweave/gfx/horizon/ringGeometry), the data source (landHeights,
 * TerrainManager.readBlockData) and the time-sliced installer (horizon/index).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { RING_SAMPLE_CELLS, RING_SINK_M, buildRingSector, type RingBlockData } from '../packages/renderer/src/dreamweave/gfx/horizon/ringGeometry.js';
import { LandblockMesh } from '../packages/renderer/src/terrain/LandblockMesh.js';
import * as THREE from 'three';
import { NO_EFFECTS, type GfxEffects } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import { MARGIN_M, farState } from '../packages/renderer/src/dreamweave/gfx/haze/fogReach.js';
import {
  HORIZON_DEBUG_INFO, HORIZON_DEBUG_SWITCH, HORIZON_FRAME_BUDGET_MS, HORIZON_HOOK_ID, HORIZON_MAX_SECTORS_PER_FRAME, HORIZON_ROOT_NAME,
  HORIZON_SECTOR_BLOCKS, HORIZON_SHED_HIDE_S, createHorizonInstaller, horizonOuterM,
} from '../packages/renderer/src/dreamweave/gfx/horizon/index.js';
import { averageRgbaLinear, createLandHeights } from '../packages/renderer/src/dreamweave/gfx/horizon/landHeights.js';
import { retailLightingKindOf } from '../packages/renderer/src/models/RetailLighting.js';
import { TerrainManager } from '../packages/renderer/src/terrain/TerrainManager.js';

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
    const at = (r: number) => buildRingSector(base({ outerRadiusM: r, innerRadiusBlocks: 3, sector: { x0: 104, y0: 100, x1: 106, y1: 101 } }));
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

type Tier = 'low' | 'medium' | 'high';
type Hook = { id: string; before?: (c: unknown) => void; after?: (c: unknown) => void };

function horizonRig(o: { tier?: Tier; eff?: number; loaded?: number; cost?: number } = {}) {
  const scene = new THREE.Scene();
  const w = {
    centre: { x: 100, y: 100 } as { x: number; y: number } | null, eff: o.eff ?? 8, loaded: o.loaded ?? o.eff ?? 8,
    map: false, sealed: false, tier: (o.tier ?? 'medium') as Tier | 'classic',
  };
  const readLog: number[] = [];
  const land = { read: (bx: number, by: number) => { readLog.push(bx * 256 + by); return block(bx, by); }, colorOf };
  const env: GfxWorldEnv = {
    ...NULL_ENV, landHeights: () => land, terrainCentre: () => w.centre, effectiveDrawDistance: () => w.eff,
    loadedDrawDistance: () => w.loaded, mapView: () => w.map, sealedInterior: () => w.sealed,
  };
  const hooks: Hook[] = [];
  const switches: Record<string, (on: boolean) => void> = {};
  const infos: Record<string, () => unknown> = {};
  let listener: ((e: Readonly<GfxEffects>, env: GfxWorldEnv, chosen: Readonly<GfxEffects>) => void) | null = null;
  const rt = {
    pipeline: { addFrameHook: (h: Hook) => { hooks.push(h); return () => {}; } },
    shader: { add: () => () => {} },
    env: () => env, state: () => ({ active: w.tier }),
    onEffects: (fn: typeof listener) => { listener = fn; return () => {}; },
    debugInfo: (n: string, fn: () => unknown) => { infos[n] = fn; return () => {}; },
    debugSwitch: (n: string, fn: (on: boolean) => void) => { switches[n] = fn; return () => {}; },
  };
  let t = 0;
  let builds = 0;
  const cost = o.cost ?? 1;
  createHorizonInstaller({ now: () => t, build: (i) => { t += cost; builds++; return buildRingSector(i); } })(rt as never);
  const ctx = { scene, env, frame: 0 };
  const root = (): THREE.Object3D | undefined => scene.getObjectByName(HORIZON_ROOT_NAME);
  const meshes = (): THREE.Mesh[] => [...(root()?.children ?? [])] as THREE.Mesh[]; // a copy: the root's own array changes
  /** One Enhanced frame: before, `inFrame` (sees the frame as drawn), after. Returns the sectors built this frame. */
  const frame = (inFrame?: () => void, dtMs = 16): number => {
    t += dtMs;
    const b0 = builds;
    for (const h of hooks) h.before?.(ctx);
    inFrame?.();
    for (const h of [...hooks].reverse()) h.after?.(ctx);
    return builds - b0;
  };
  const info = () => infos[HORIZON_DEBUG_INFO]!() as Record<string, unknown>;
  /** Frames (at least one, so a change made since the last frame is seen) until the report is no longer pending. */
  const settle = (max = 400): number => { let n = 0; do { frame(); n++; } while (info().pending === true && n < max); return n; };
  const fx = (tier: Tier) => presetEffects(tier);
  return {
    scene, w, hooks, switches, infos, info, frame, settle, root, meshes, readLog, builds: () => builds,
    effects: (e: Readonly<GfxEffects>) => listener!(e, env, e),
    enable: (tier: Tier = 'medium') => { w.tier = tier; listener!(fx(tier), env, fx(tier)); },
  };
}

/** Every built vertex's block, for hole checks. */
function vertexBlocks(meshes: THREE.Mesh[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const m of meshes) {
    const p = m.geometry.getAttribute('position');
    for (let k = 0; k < p.count; k++) out.push([p.getX(k) / 192, p.getZ(k) / 192]);
  }
  return out;
}

describe('horizon installer', () => {
  afterEach(() => { farState.ringOuterM = null; farState.fogEndM = 2400; });

  it('pins its names and constants: ring outer = tier fog target + 2 margins', () => {
    expect([HORIZON_HOOK_ID, HORIZON_DEBUG_SWITCH, HORIZON_DEBUG_INFO]).toEqual(['horizon', 'horizonProbe', 'horizon']);
    expect([HORIZON_SECTOR_BLOCKS, HORIZON_FRAME_BUDGET_MS]).toEqual([8, 2]);
    expect([horizonOuterM('low'), horizonOuterM('medium'), horizonOuterM('high')]).toEqual([3000 + 384, 4884, 6384]);
    expect(MARGIN_M).toBe(192);
  });

  it('registers one frame hook, the horizonProbe switch and the horizon report', () => {
    const r = horizonRig();
    expect(r.hooks.map((h) => h.id)).toEqual(['horizon']);
    expect(Object.keys(r.switches)).toEqual(['horizonProbe']);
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
    r.frame();
    expect(farState.ringOuterM).toBe(4884);
    expect(r.meshes().length).toBeGreaterThan(0);
  });

  it('High: 6384', () => {
    const r = horizonRig({ tier: 'high' });
    r.enable('high');
    r.settle(); r.frame();
    expect(farState.ringOuterM).toBe(6384);
  });

  it('the ring is visible only inside an Enhanced frame, under a plain Object3D root (not a Group)', () => {
    const r = horizonRig();
    r.enable(); r.settle();
    let seen = false;
    r.frame(() => { seen = r.root()!.visible; });
    expect(seen).toBe(true);
    expect(r.root()!.visible).toBe(false);
    expect((r.root() as THREE.Group).isGroup).toBeUndefined();
  });

  it('NO_EFFECTS: ringOuterM null, the root leaves the scene, geometries and material disposed, synchronously', () => {
    const r = horizonRig();
    r.enable(); r.settle(); r.frame();
    expect(farState.ringOuterM).toBe(4884);
    const ms = r.meshes();
    const disposed = { geo: 0, mat: 0 };
    for (const m of ms) m.geometry.addEventListener('dispose', () => { disposed.geo++; });
    (ms[0]!.material as THREE.Material).addEventListener('dispose', () => { disposed.mat++; });
    r.effects(NO_EFFECTS);
    expect(farState.ringOuterM).toBeNull();
    expect(r.root()).toBeUndefined();
    expect(disposed.geo).toBe(ms.length);
    expect(disposed.mat).toBe(1);
    expect(r.info().sectors).toBe(0);
  });

  it('a landblock change spends at most the 2 ms budget a frame (1 ms a sector: at most 2), keeps the old ring and its ringOuterM', () => {
    const r = horizonRig();
    r.enable(); r.settle(); r.frame();
    const total = r.info().sectors as number;
    r.w.centre = { x: 101, y: 100 };
    const perFrame: number[] = [];
    let frames = 0;
    do {
      perFrame.push(r.frame(() => { expect(r.root()!.visible).toBe(true); }));
      if (r.info().pending === true) expect(farState.ringOuterM).toBe(4884); // the old ring is still drawn
      frames++;
    } while (r.info().pending === true && frames < 400);
    expect(Math.max(...perFrame)).toBe(2);
    expect(perFrame.every((n) => n <= 2)).toBe(true);
    const rebuilt = perFrame.reduce((a, b) => a + b, 0);
    expect(rebuilt).toBeGreaterThan(2);
    expect(rebuilt).toBeLessThan(total); // incremental, not the whole ring
    expect(farState.ringOuterM).toBe(4884);
    for (const [x, y] of vertexBlocks(r.meshes())) {
      const inside = x > 101 - 8 && x < 101 + 9 && y > 100 - 8 && y < 100 + 9;
      expect(inside).toBe(false);
    }
  });

  it('free sectors still never rebuild the whole ring in one frame (a per-frame sector cap)', () => {
    const r = horizonRig({ cost: 0 });
    r.enable();
    const perFrame: number[] = [];
    do perFrame.push(r.frame()); while (r.info().pending === true && perFrame.length < 400);
    expect(Math.max(...perFrame)).toBe(HORIZON_MAX_SECTORS_PER_FRAME);
    expect(HORIZON_MAX_SECTORS_PER_FRAME).toBeLessThan(r.info().sectors as number);
  });

  it('a teleport (more than one block) drops the old ring at once and publishes null until the new one is complete', () => {
    const r = horizonRig();
    r.enable(); r.settle(); r.frame();
    r.w.centre = { x: 140, y: 60 };
    r.frame();
    expect(farState.ringOuterM).toBeNull();
    for (const [x, y] of vertexBlocks(r.meshes())) expect(Math.max(Math.abs(x - 140.5), Math.abs(y - 60.5))).toBeLessThan(40);
    r.settle(); r.frame();
    expect(farState.ringOuterM).toBe(4884);
  });

  it('mapView hides the ring and publishes null; leaving map view shows it again with no rebuild', () => {
    const r = horizonRig();
    r.enable(); r.settle(); r.frame();
    r.w.map = true;
    let vis = true;
    const n = r.frame(() => { vis = r.root()?.visible ?? false; });
    expect(vis).toBe(false);
    expect(n).toBe(0);
    expect(farState.ringOuterM).toBeNull();
    r.w.map = false;
    expect(r.frame(() => { vis = r.root()!.visible; })).toBe(0);
    expect(vis).toBe(true);
    expect(farState.ringOuterM).toBe(4884);
  });

  it('a sealed interior hides the ring and publishes null', () => {
    const r = horizonRig();
    r.enable(); r.settle(); r.frame();
    r.w.sealed = true;
    let vis = true;
    r.frame(() => { vis = r.root()?.visible ?? false; });
    expect(vis).toBe(false);
    expect(farState.ringOuterM).toBeNull();
  });

  it('shed Medium -> Low: ringOuterM null at once; the ring stays drawn until the fog end has eased in to the grid edge', () => {
    const r = horizonRig({ eff: 15, loaded: 15 });
    r.enable(); r.settle(); r.frame();
    farState.fogEndM = 4500;
    const ms = r.meshes();
    let disposed = 0;
    for (const m of ms) m.geometry.addEventListener('dispose', () => { disposed++; });
    r.w.tier = 'low';
    r.effects(presetEffects('low'));
    expect(farState.ringOuterM).toBeNull();
    const gridEdge = 15 * 192 - MARGIN_M; // 2688
    let vis = false;
    farState.fogEndM = 3000;
    r.frame(() => { vis = r.root()!.visible; });
    expect(vis).toBe(true);
    expect(farState.ringOuterM).toBeNull();
    farState.fogEndM = gridEdge + 10;
    r.frame(() => { vis = r.root()!.visible; });
    expect(vis).toBe(true);
    farState.fogEndM = gridEdge;
    r.frame(() => { vis = r.root()?.visible ?? false; });
    expect(vis).toBe(false);
    expect(r.root()).toBeUndefined();
    expect(disposed).toBe(ms.length);
  });

  it('shed with the fog end held above the grid edge (Low at draw distance 8 keeps retail 2400): the ring hides after the shed timeout', () => {
    const r = horizonRig({ eff: 8, loaded: 8 });
    r.enable(); r.settle(); r.frame();
    farState.fogEndM = 2400;
    r.w.tier = 'low';
    r.effects(presetEffects('low'));
    let vis = false;
    r.frame(() => { vis = r.root()!.visible; }, 100);
    expect(vis).toBe(true);
    const steps = Math.ceil((HORIZON_SHED_HIDE_S * 1000) / 100) + 1;
    for (let i = 0; i < steps; i++) r.frame(undefined, 100);
    r.frame(() => { vis = r.root()?.visible ?? false; }, 100);
    expect(vis).toBe(false);
  });

  it('turning horizon back on during a shed resumes the ring without a rebuild', () => {
    const r = horizonRig({ eff: 15, loaded: 15 });
    r.enable(); r.settle(); r.frame();
    farState.fogEndM = 4500;
    r.w.tier = 'low'; r.effects(presetEffects('low'));
    r.frame();
    r.enable('medium');
    expect(r.frame()).toBe(0);
    expect(farState.ringOuterM).toBe(4884);
  });

  it('the inner hole follows the terrain actually drawn: min(effective, loaded); a change rebuilds only the affected sectors', () => {
    const r = horizonRig({ eff: 10, loaded: 6 });
    r.enable(); r.settle(); r.frame();
    const total = r.info().sectors as number;
    expect(r.info().inner).toBe(6);
    const has7 = vertexBlocks(r.meshes()).some(([x, y]) => Math.max(Math.abs(Math.floor(x) - 100), Math.abs(Math.floor(y) - 100)) === 7);
    expect(has7).toBe(true);
    r.w.loaded = 10;
    const b0 = r.builds();
    r.frame();
    expect(r.info().inner).toBe(10);
    r.settle();
    expect(r.builds() - b0).toBeLessThan(total);
    for (const [x, y] of vertexBlocks(r.meshes())) {
      expect(x > 100 - 10 && x < 100 + 11 && y > 100 - 10 && y < 100 + 11).toBe(false);
    }
  });

  it('block reads are cached: moving one block re-reads none of the blocks already read', () => {
    const r = horizonRig();
    r.enable(); r.settle(); r.frame();
    const first = new Set(r.readLog);
    expect(first.size).toBe(r.readLog.length); // each block read once
    const n0 = r.readLog.length;
    r.w.centre = { x: 101, y: 100 };
    r.settle();
    const again = r.readLog.slice(n0);
    expect(again.filter((k) => first.has(k))).toEqual([]);
    expect(again.length).toBeGreaterThan(0); // the new leading edge
  });

  it('material: vertex colours, retail-lit as the landscape kind (so haze colours it), depth-offset behind real terrain', () => {
    const r = horizonRig();
    r.enable(); r.settle();
    const mat = r.meshes()[0]!.material as THREE.MeshLambertMaterial;
    expect(mat).toBeInstanceOf(THREE.MeshLambertMaterial);
    expect(mat.vertexColors).toBe(true);
    expect(mat.fog).toBe(true);
    expect(retailLightingKindOf(mat)).toBe('landscape');
    expect([mat.polygonOffset, mat.polygonOffsetFactor > 0, mat.polygonOffsetUnits > 0]).toEqual([true, true, true]);
    expect(r.meshes().every((m) => m.material === mat && m.renderOrder === 0 && !m.castShadow)).toBe(true);
  });

  it('horizonProbe makes the ring flat magenta and back', () => {
    const r = horizonRig();
    r.enable(); r.settle();
    const lit = r.meshes()[0]!.material;
    r.switches.horizonProbe!(true);
    r.frame();
    const probe = r.meshes()[0]!.material as THREE.MeshBasicMaterial;
    expect(probe).toBeInstanceOf(THREE.MeshBasicMaterial);
    expect(probe.color.getHex()).toBe(0xff00ff);
    expect(probe.fog).toBe(false);
    expect(r.meshes().every((m) => m.material === probe)).toBe(true);
    r.switches.horizonProbe!(false);
    r.frame();
    expect(r.meshes().every((m) => m.material === lit)).toBe(true);
  });

  it('with no land heights or no terrain centre: nothing built, ringOuterM null', () => {
    const r = horizonRig();
    r.w.centre = null;
    r.enable();
    r.frame();
    expect(r.info().sectors).toBe(0);
    expect(farState.ringOuterM).toBeNull();
  });
});

describe('horizon data source', () => {
  it('createLandHeights reads a block by file id into typed arrays and carries the height table', () => {
    const table = new Float32Array(256).map((_, k) => k);
    const ids: number[] = [];
    const src = createLandHeights({
      readBlockData: (id) => { ids.push(id); return id === TerrainManager.blockToFileId(3, 4) ? { heights: Array(81).fill(7), terrain: Array(81).fill(0x8004) } : null; },
      landHeightTable: () => table, texGidOf: () => undefined, rgbaOf: () => null,
    });
    const b = src.read(3, 4)!;
    expect(ids).toEqual([TerrainManager.blockToFileId(3, 4)]);
    expect(b.heights).toBeInstanceOf(Uint8Array);
    expect(b.terrain).toBeInstanceOf(Uint16Array);
    expect([b.heights[80], b.terrain[0], b.landHeightTable]).toEqual([7, 0x8004, table]);
    expect(src.read(5, 5)).toBeNull();
  });

  it('a block without terrain words or with short heights reads as null', () => {
    const src = createLandHeights({ readBlockData: () => ({ heights: [1, 2] }), landHeightTable: () => undefined, texGidOf: () => undefined, rgbaOf: () => null });
    expect(src.read(1, 1)).toBeNull();
  });

  it('colorOf is the linear mean of the type\'s base texture, cached; an unavailable texture falls back without caching', () => {
    let calls = 0;
    let ready = false;
    const data = new Uint8Array([255, 0, 0, 255, 0, 0, 0, 255]);
    const src = createLandHeights({
      readBlockData: () => null, landHeightTable: () => undefined, texGidOf: (t) => (t === 4 ? 0x05001234 : undefined),
      rgbaOf: () => { calls++; return ready ? { width: 2, height: 1, data } : null; },
    });
    const fb = src.colorOf(4);
    expect(fb.every((c) => c >= 0 && c <= 1)).toBe(true);
    ready = true;
    expect(src.colorOf(4)).toEqual([0.5, 0, 0]);
    expect(src.colorOf(4)).toEqual([0.5, 0, 0]);
    expect(calls).toBe(2);
    expect(averageRgbaLinear(new Uint8Array([188, 188, 188, 255]))![0]).toBeCloseTo(0.5029, 3);
  });

  it('TerrainManager.readBlockData reads without loading or caching; getLandHeightTable; getLoadedCentre after update', () => {
    const table = new Float32Array(256);
    const tm = new TerrainManager({ loadRadius: 1, landHeightTable: table });
    expect(tm.readBlockData(1)).toBeNull(); // not initialised
    let reads = 0;
    const present = new Set([TerrainManager.blockToFileId(10, 10), TerrainManager.blockToFileId(50, 50)]);
    tm.init({ hasFile: (id) => present.has(id), getReader: (id) => id }, {
      read: (id: number) => { reads++; if (id === -1) throw new Error('x'); return { heights: Array(81).fill(1), terrain: Array(81).fill(0) }; },
    });
    expect(tm.getLoadedCentre()).toBeNull();
    const d = tm.readBlockData(TerrainManager.blockToFileId(50, 50));
    expect(d?.heights.length).toBe(81);
    expect(reads).toBe(1);
    expect(tm.getMesh(TerrainManager.blockToFileId(50, 50))).toBeUndefined();
    expect(tm.getLoadedMeshes().size).toBe(0);
    tm.readBlockData(TerrainManager.blockToFileId(50, 50));
    expect(reads).toBe(2); // not cached
    expect(tm.readBlockData(TerrainManager.blockToFileId(51, 50))).toBeNull();
    expect(tm.getLandHeightTable()).toBe(table);
    tm.update(10 * 192 + 5, 10 * 192 + 5);
    expect(tm.getLoadedCentre()).toEqual({ blockX: 10, blockY: 10 });
    tm.clear();
    expect(tm.getLoadedCentre()).toBeNull();
  });

  it('TerrainManager.readBlockData returns null when the reader throws', () => {
    const tm = new TerrainManager();
    tm.init({ hasFile: () => true, getReader: () => 0 }, { read: () => { throw new Error('bad'); } });
    expect(tm.readBlockData(TerrainManager.blockToFileId(1, 1))).toBeNull();
  });
});
