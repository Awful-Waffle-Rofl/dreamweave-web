/**
 * DreamWeave perf - the doorway cull's planes stage (packages/renderer/src/dreamweave/world/doorwayRectCull.ts, `?doorwayplanes=`,
 * dry `?doorwayplanesdry=1`; the geometry is dreamweave/world/portalViews.ts, tested in verify-perf-portal-views.ts; design:
 * dw-web-r1-bh-design.md).
 *
 * Stage 2 runs only on the walls, furniture meshes and object parts stage 1 (the rectangle cull and the flood) KEPT. Pinned
 * here: it culls only a subset of what stage 1 keeps (random scenes, planes off against on); a dry run tags exactly what the live
 * rule hides; what it hides is sound (no ray through a punch pixel meets a hidden bound); a bound at or behind the eye is
 * resolved by the planes where stage 1 keeps it; the flood's per-room rectangles are openings of their own; the switches
 * (default off, `?doorwaycull=0` the master); furniture and parts are hidden for exactly one draw; casters still go through
 * cullHiddenCasters; and every kept mesh is counted under one keep reason (step 0 of the design).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import {
  DOORWAY_CULLED_KEY, DOORWAY_FLOOD_OFF, DOORWAY_OCCLUSION_OFF, DOORWAY_PLANES_DREAMWEAVE_DEFAULT, DOORWAY_PLANES_OFF, DOORWAY_WOULD_CULL_KEY, DoorwayRectCull, KEEP_REASONS, markWallDrawn, runDoorwayRectCull,
  type DoorwayCullBlock, type DoorwayFloodMode, type RunDoorwayCullInputs,
} from '../packages/renderer/src/dreamweave/world/doorwayRectCull.js';
import { perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { createPortalPunch, portalPunchMarkMaterial, setCellStencilClip } from '../packages/renderer/src/world/PortalPunch.js';
import { syncFurnitureClip } from '../packages/renderer/src/dreamweave/world/furnitureClip.js';
import { syncObjectClip } from '../packages/renderer/src/dreamweave/world/objectClip.js';
import { cullHiddenCasters, sunShadowsLive } from '../packages/renderer/src/dreamweave/gfx/shadows/live.js';
import { cellPortalGraph, type CellPortalData, type CellPortalView } from '../packages/renderer/src/scene/IndoorView.js';
import { createStubRenderer } from './_harness/stubGl.js';
import { FakeQueryGL } from './_harness/fakeQueryGl.js';
import { DoorwayQueries } from '../packages/renderer/src/dreamweave/world/doorwayQuery.js';
import { roomRectsFor, type FloodRect } from '../packages/renderer/src/dreamweave/world/doorwayFlood.js';

const LB = 0xa9b4;
const OX = 0xa9 * 192, OY = 0xb4 * 192;
const OUT = 0xffff;

/** Camera at the origin looking down -Z, 90 degree vertical fov, aspect 1: at depth d a point (x, y) is at NDC (x/d, y/d). */
function cam(): THREE.PerspectiveCamera { const c = new THREE.PerspectiveCamera(90, 1, 0.1, 1000); c.updateMatrixWorld(); return c; }

/** A punch group of the given world triangles (9 numbers each), as createPortalPunch builds one. */
function punch(tris: number[][]): THREE.Group {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(tris.flat(), 3));
  const group = new THREE.Group();
  group.add(new THREE.Mesh(g, portalPunchMarkMaterial()));
  return group;
}
/** The doorway at depth 10 as ONE right triangle: NDC (-0.1, -0.2), (0.1, -0.2), (-0.1, 0.2). Its bounding rectangle is [-0.1, 0.1] x [-0.2, 0.2]. */
const TRI_DOOR = (): THREE.Group => punch([[-1, -2, -10, 1, -2, -10, -1, 2, -10]]);
/** The doorway at depth 10 as the full rectangle (two triangles). */
const RECT_DOOR = (): THREE.Group => punch([[-1, -2, -10, 1, -2, -10, 1, 2, -10], [-1, -2, -10, 1, 2, -10, -1, 2, -10]]);

const shared = new THREE.MeshLambertMaterial();

/** A wall mesh over the world box [x0,x1] x [y0,y1] x [z0,z1] (the mesh's matrix is the identity, so its geometry box is the world box). */
function wallBox(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number): THREE.Mesh {
  const geo = new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0);
  geo.translate((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
  const wall = new THREE.Mesh(geo, [new THREE.MeshLambertMaterial()]);
  wall.userData.cellGeometry = true;
  return wall;
}
const sphereMesh = (x: number, y: number, z: number, r: number): THREE.Mesh => {
  const m = new THREE.Mesh(new THREE.SphereGeometry(r, 6, 4), shared);
  m.position.set(x, y, z);
  return m;
};

interface Cell { idx: number; group: THREE.Group; walls: THREE.Mesh[]; furniture: THREE.Mesh[]; parts: THREE.Mesh[] }
interface World {
  reg: Map<number, DoorwayCullBlock>;
  cells: Cell[];
  punches: THREE.Group[];
  scene: THREE.Scene;
  cull: DoorwayRectCull;
  all: THREE.Mesh[];
}

/** Builds a world of one block: `cellDefs` become clipped cell groups (index 0x100 + i); every mesh is marked drawn; furniture and object parts are hooked. */
function world(punches: THREE.Group[], cellDefs: Array<{ walls?: THREE.Mesh[]; furniture?: THREE.Mesh[]; parts?: THREE.Mesh[] }>, gateCells?: number[]): World {
  const cells: Cell[] = [];
  const scene = new THREE.Scene();
  const objects: { guid: number; mesh: THREE.Object3D }[] = [];
  cellDefs.forEach((d, i) => {
    const idx = 0x100 + i;
    const group = new THREE.Group();
    group.name = `cell_${idx.toString(16)}`;
    for (const w of d.walls ?? []) group.add(w);
    for (const f of d.furniture ?? []) group.add(f);
    group.updateMatrixWorld(true);
    setCellStencilClip(group, true);
    cells.push({ idx, group, walls: d.walls ?? [], furniture: d.furniture ?? [], parts: d.parts ?? [] });
    scene.add(group);
  });
  const reg = new Map<number, DoorwayCullBlock>([[LB, {
    meshes: new Map(cells.map((c) => [c.idx, c.group])),
    gates: punches.map((p) => ({ punch: p, cells: gateCells ?? cells.map((c) => c.idx), punchComplete: true })),
  }]]);
  for (const c of cells) {
    for (const part of c.parts) {
      const root = new THREE.Group();
      root.name = `server_${c.idx.toString(16)}_${objects.length}`;
      root.add(part);
      root.userData.objCellId = ((LB << 16) | c.idx) >>> 0;
      root.updateMatrixWorld(true);
      objects.push({ guid: objects.length + 1, mesh: root });
      scene.add(root);
    }
  }
  for (const p of punches) scene.add(p);
  syncFurnitureClip(true, reg);
  syncObjectClip(true, objects, reg, []);
  const all: THREE.Mesh[] = [];
  for (const c of cells) { for (const m of [...c.walls, ...c.furniture, ...c.parts]) { markWallDrawn(m); all.push(m); } }
  return { reg, cells, punches, scene, cull: new DoorwayRectCull(), all };
}

const hiddenSet = (w: World): Set<THREE.Mesh> => new Set(w.all.filter((m) => !m.visible));
const taggedSet = (w: World): Set<THREE.Mesh> => new Set(w.all.filter((m) => m.userData[DOORWAY_WOULD_CULL_KEY] === true));
function setOf(...m: THREE.Mesh[]): Set<THREE.Mesh> { return new Set(m); }

afterEach(() => {
  syncObjectClip(false, [], new Map(), []);
  syncFurnitureClip(false, new Map());
  sunShadowsLive.on = false;
  cullHiddenCasters.length = 0;
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------------------------------------------------
describe('planes stage: what it culls that the rectangle stage keeps', () => {
  /** The doorway is the right triangle above (NDC x -0.1..0.1, y -0.2..0.2, hypotenuse 0.4x + 0.2y = 0). */
  const corner = (): { cornerWall: THREE.Mesh; cornerBall: THREE.Mesh; cornerPart: THREE.Mesh; overWall: THREE.Mesh; overBall: THREE.Mesh } => ({
    // NDC x [0.06, 0.1], y [0.14, 0.2] at depth 10: inside the bounding rectangle, 0.116+ NDC from the hypotenuse.
    cornerWall: wallBox(0.6, 1.0, 1.4, 2.0, -10.2, -10),
    cornerBall: sphereMesh(0.8, 1.6, -10, 0.1),
    cornerPart: sphereMesh(0.7, 1.7, -10, 0.1),
    // Over the triangle itself.
    overWall: wallBox(-0.9, -0.5, -1.5, -0.5, -10.2, -10),
    overBall: sphereMesh(-0.6, -1, -10, 0.1),
  });

  it('a wall, a furniture mesh and an object part in the bounding rectangle but outside the doorway triangle are kept by stage 1 and culled by stage 2', () => {
    const k = corner();
    const w = world([TRI_DOOR()], [{ walls: [k.cornerWall, k.overWall], furniture: [k.cornerBall, k.overBall], parts: [k.cornerPart] }]);
    w.cull.update(w.reg, cam());
    expect(hiddenSet(w).size).toBe(0);
    expect(w.cull.stats).toMatchObject({ culled: 0, furnitureCulled: 0, objectPartsCulled: 0, planesCulled: 0 });
    w.cull.afterRender();
    w.cull.planesMode = 'on';
    w.cull.update(w.reg, cam());
    expect(hiddenSet(w)).toEqual(setOf(k.cornerWall, k.cornerBall, k.cornerPart));
    expect(w.cull.stats).toMatchObject({ culled: 1, furnitureCulled: 1, objectPartsCulled: 1, planesCulled: 3, planesBehindResolved: 0, keptOverlap: 1 });
    expect(k.overWall.visible && k.overBall.visible).toBe(true);
  });

  it('a margin\'s width outside the triangle is kept (the margin is the same DOORWAY_CULL_MARGIN_NDC), past it is culled', () => {
    // A wall slab whose nearest point to the hypotenuse is x/10 = 0.06, y/10 = 0.14 -> distance 0.116: kept only inside margin 0.2.
    const slab = wallBox(0.6, 1.0, 1.4, 2.0, -10.2, -10);
    const w = world([TRI_DOOR()], [{ walls: [slab] }]);
    w.cull.planesMode = 'on';
    w.cull.margin = 0.2;
    w.cull.update(w.reg, cam());
    expect(slab.visible).toBe(true);
    w.cull.margin = 0.02;
    w.cull.update(w.reg, cam());
    expect(slab.visible).toBe(false);
  });

  it('a bound at or behind the eye that stage 1 keeps is resolved by the planes: walls (keptBehind), furniture and parts (silent today)', () => {
    // Boxes / spheres out to the right of the doorway that reach behind the eye (z up to +1).
    const wall = wallBox(5, 7, -1, 1, -10, 1);
    const ball = sphereMesh(6, 0, -3, 4.5); // x [1.5, 10.5], z [-7.5, 1.5]
    const part = sphereMesh(6, 0, -3, 4.2);
    const over = wallBox(-0.5, 0.5, -0.2, 0.2, -10, 1); // over the doorway and behind the eye: stays
    const w = world([RECT_DOOR()], [{ walls: [wall, over], furniture: [ball], parts: [part] }]);
    w.cull.update(w.reg, cam());
    expect(hiddenSet(w).size).toBe(0);
    expect(w.cull.stats).toMatchObject({ keptBehind: 2, furnitureKeptBehind: 1, objectPartsKeptBehind: 1, planesCulled: 0 });
    expect(w.cull.keep.wall.behindEye).toBe(2);
    expect(w.cull.keep.furniture.behindEye).toBe(1);
    expect(w.cull.keep.part.behindEye).toBe(1);
    w.cull.afterRender();
    w.cull.planesMode = 'on';
    w.cull.update(w.reg, cam());
    expect(hiddenSet(w)).toEqual(setOf(wall, ball, part));
    expect(w.cull.stats).toMatchObject({ planesCulled: 3, planesBehindResolved: 3, keptBehind: 1, furnitureKeptBehind: 0, objectPartsKeptBehind: 0 });
    expect(over.visible).toBe(true);
  });

  it('a bound around the eye is kept by the planes too (it reaches every pixel)', () => {
    const ball = sphereMesh(0, 0, 0, 2);
    const wall = wallBox(-1, 1, -1, 1, -1, 1);
    const w = world([RECT_DOOR()], [{ walls: [wall], furniture: [ball] }]);
    w.cull.planesMode = 'on';
    w.cull.update(w.reg, cam());
    expect(hiddenSet(w).size).toBe(0);
    expect(w.cull.stats.planesCulled).toBe(0);
  });

  it('planes off is exactly the old cull: no planes counters, same hides', () => {
    const k = corner();
    const w = world([TRI_DOOR()], [{ walls: [k.cornerWall], furniture: [k.cornerBall] }]);
    w.cull.update(w.reg, cam());
    expect(w.cull.stats).toMatchObject({ planesCulled: 0, planesBehindResolved: 0, planesDry: false });
    expect(hiddenSet(w).size).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
/** A deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

interface Scene { w: World; tris: number[][] }
/** A random world of one block: 1-3 triangle punches near the view centre at depth 8-14, 3 cells of walls, furniture and parts scattered in front of and (some) behind the eye. */
function randomWorld(seed: number): Scene {
  const r = rng(seed);
  const tris: number[][] = [];
  const punches: THREE.Group[] = [];
  const nGates = 1 + Math.floor(r() * 3);
  for (let g = 0; g < nGates; g++) {
    const d = 8 + r() * 6, cx = (r() - 0.5) * 0.8, cy = (r() - 0.5) * 0.6, sx = 0.06 + r() * 0.2, sy = 0.06 + r() * 0.25;
    const v = (x: number, y: number): number[] => [x * d, y * d, -d];
    const t0 = [...v(cx - sx, cy - sy), ...v(cx + sx, cy - sy), ...v(cx - sx, cy + sy)];
    const mine = [t0];
    if (r() < 0.5) mine.push([...v(cx + sx, cy - sy), ...v(cx + sx, cy + sy), ...v(cx - sx, cy + sy)]);
    tris.push(...mine);
    punches.push(punch(mine));
  }
  const place = (): { x: number; y: number; z: number } => {
    const k = r();
    if (k < 0.5) { const d = 4 + r() * 18; return { x: (r() - 0.5) * 1.2 * d, y: (r() - 0.5) * 1.0 * d, z: -d }; }
    if (k < 0.85) return { x: (r() - 0.5) * 30, y: (r() - 0.5) * 20, z: -2 - r() * 20 };
    return { x: (r() - 0.5) * 12, y: (r() - 0.5) * 8, z: -r() * 3 + 1 }; // around and behind the eye
  };
  const defs = [0, 1, 2].map(() => {
    const walls: THREE.Mesh[] = [], furniture: THREE.Mesh[] = [], parts: THREE.Mesh[] = [];
    for (let i = 0; i < 5; i++) { const p = place(), sx = 0.3 + r() * 3, sy = 0.3 + r() * 3, sz = 0.1 + r() * (r() < 0.2 ? 14 : 1); walls.push(wallBox(p.x - sx, p.x + sx, p.y - sy, p.y + sy, p.z - sz, p.z + sz * (r() < 0.2 ? 3 : 0.5))); }
    for (let i = 0; i < 5; i++) { const p = place(); furniture.push(sphereMesh(p.x, p.y, p.z, 0.1 + r() * (r() < 0.2 ? 6 : 1))); }
    for (let i = 0; i < 4; i++) { const p = place(); parts.push(sphereMesh(p.x, p.y, p.z, 0.1 + r() * (r() < 0.2 ? 6 : 1))); }
    return { walls, furniture, parts };
  });
  return { w: world(punches, defs), tris };
}

const countHidden = (w: World): number => w.cull.stats.culled + w.cull.stats.furnitureCulled + w.cull.stats.objectPartsCulled;

describe('planes stage: random worlds', () => {
  const SEEDS = Array.from({ length: 60 }, (_, i) => 1000 + i * 17);

  it('subset invariant: everything the rectangle stage hides is still hidden with the stage on, and the extra hides are exactly planesCulled', () => {
    let extra = 0, behind = 0, base = 0;
    for (const seed of SEEDS) {
      const { w } = randomWorld(seed);
      w.cull.update(w.reg, cam());
      const off = hiddenSet(w), offCount = countHidden(w);
      w.cull.afterRender();
      w.cull.planesMode = 'on';
      w.cull.update(w.reg, cam());
      const on = hiddenSet(w);
      for (const m of off) expect(on.has(m), `seed ${seed}: stage 1 hid a mesh stage 2 left drawn`).toBe(true);
      expect(on.size - off.size, `seed ${seed}`).toBe(w.cull.stats.planesCulled);
      expect(countHidden(w) - offCount).toBe(w.cull.stats.planesCulled);
      expect(w.cull.stats.planesBehindResolved).toBeLessThanOrEqual(w.cull.stats.planesCulled);
      expect(w.cull.stats.planesOpenings, `seed ${seed}: the planes openings and the union rectangles are built in lock-step`).toBe(w.cull.stats.rects);
      extra += w.cull.stats.planesCulled; behind += w.cull.stats.planesBehindResolved; base += off.size;
      w.cull.afterRender();
      syncObjectClip(false, [], new Map(), []);
    }
    // Not vacuous: stage 1 hides a lot, and the planes stage adds a good deal of its own, some of it behind the eye.
    expect(base).toBeGreaterThan(300);
    expect(extra).toBeGreaterThan(40);
    expect(behind).toBeGreaterThan(5);
  });

  it('dry equals live: the planes dry run hides what stage 1 hides and tags exactly what the live stage hides beyond it, with the same counters', () => {
    let tagged = 0;
    for (const seed of SEEDS) {
      const { w } = randomWorld(seed);
      w.cull.update(w.reg, cam());
      const off = hiddenSet(w);
      w.cull.afterRender();
      w.cull.planesMode = 'dry';
      w.cull.update(w.reg, cam());
      expect(hiddenSet(w), `seed ${seed}: dry hid something stage 1 did not`).toEqual(off);
      const tags = taggedSet(w);
      const dryStats = { c: w.cull.stats.planesCulled, b: w.cull.stats.planesBehindResolved };
      expect(w.cull.stats.planesDry).toBe(true);
      w.cull.afterRender();
      for (const m of w.all) expect(m.userData[DOORWAY_WOULD_CULL_KEY], 'the tags are cleared after the draw').toBeUndefined();
      w.cull.planesMode = 'on';
      w.cull.update(w.reg, cam());
      const live = hiddenSet(w);
      const liveExtra = new Set([...live].filter((m) => !off.has(m)));
      expect(tags, `seed ${seed}`).toEqual(liveExtra);
      expect(dryStats).toEqual({ c: w.cull.stats.planesCulled, b: w.cull.stats.planesBehindResolved });
      tagged += tags.size;
      w.cull.afterRender();
      syncObjectClip(false, [], new Map(), []);
    }
    expect(tagged).toBeGreaterThan(40);
  });

  it('sound: no ray through a point of a punch triangle meets the bound of a mesh the stage hid', () => {
    const ray = new THREE.Ray();
    let rays = 0, checked = 0;
    for (const seed of SEEDS) {
      const r = rng(seed ^ 0x5bd1e995);
      const { w, tris } = randomWorld(seed);
      w.cull.planesMode = 'on';
      w.cull.update(w.reg, cam());
      const hidden = [...hiddenSet(w)];
      const bounds = hidden.map((m) => {
        if (m.userData.cellGeometry) { m.geometry.computeBoundingBox(); return m.geometry.boundingBox!.clone(); }
        m.geometry.computeBoundingSphere();
        return m.geometry.boundingSphere!.clone().applyMatrix4(m.matrixWorld);
      });
      for (const t of tris) {
        for (let i = 0; i < 400; i++) {
          let a = r(), b = r();
          if (a + b > 1) { a = 1 - a; b = 1 - b; }
          const p = new THREE.Vector3(t[0] + a * (t[3] - t[0]) + b * (t[6] - t[0]), t[1] + a * (t[4] - t[1]) + b * (t[7] - t[1]), t[2] + a * (t[5] - t[2]) + b * (t[8] - t[2]));
          ray.origin.set(0, 0, 0); ray.direction.copy(p).normalize();
          rays++;
          bounds.forEach((bd, k) => {
            checked++;
            const hit = (bd as THREE.Box3).isBox3 ? ray.intersectsBox(bd as THREE.Box3) : ray.intersectsSphere(bd as THREE.Sphere);
            if (hit) throw new Error(`seed ${seed}: a ray through a punch pixel meets the bound of the hidden mesh ${hidden[k].name || hidden[k].id}`);
          });
        }
      }
      w.cull.afterRender();
      syncObjectClip(false, [], new Map(), []);
    }
    expect(rays).toBeGreaterThan(20000);
    expect(checked).toBeGreaterThan(100000);
  });

  it('every mesh the update considers is hidden or counted under exactly one keep reason, with the stage on, dry and off', () => {
    const modes: DoorwayFloodMode[] = ['off', 'dry', 'on'];
    const seen = new Set<string>();
    for (const seed of SEEDS.slice(0, 30)) {
      for (const mode of modes) {
        const { w } = randomWorld(seed);
        w.cull.planesMode = mode;
        w.cull.update(w.reg, cam());
        const st = w.cull.stats, keep = w.cull.keepReasonCounts();
        const sum = (o: Record<string, number>): number => Object.values(o).reduce((a, b) => a + b, 0);
        expect(sum(keep.wall) + st.culled, `seed ${seed} ${mode} walls`).toBe(st.clippedMeshes);
        expect(sum(keep.furniture) + st.furnitureCulled, `seed ${seed} ${mode} furniture`).toBe(st.furnitureClipped);
        expect(sum(keep.part) + st.objectPartsCulled, `seed ${seed} ${mode} parts`).toBe(st.objectPartsClipped);
        // The reason names are the declared ones, and the silent-keep counters are the behind-eye / no-bound reasons.
        for (const kind of ['wall', 'furniture', 'part'] as const) for (const k of Object.keys(keep[kind])) { expect(KEEP_REASONS).toContain(k); if (keep[kind][k as keyof typeof keep.wall] > 0) seen.add(`${kind}:${k}`); }
        expect(st.furnitureKeptBehind).toBeLessThanOrEqual(keep.furniture.behindEye + keep.furniture.noBound + keep.furniture.firstDraw);
        w.cull.afterRender();
        syncObjectClip(false, [], new Map(), []);
      }
    }
    // The random worlds reach the main reasons (the flood ones have their own fixtures).
    for (const k of ['wall:unionOverlap', 'wall:behindEye', 'furniture:unionOverlap', 'furniture:behindEye', 'part:unionOverlap', 'part:behindEye']) expect(seen.has(k), k).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The flood: a doorway room A (0x100) seeded from the doorway and B (0x101) behind a portal in view; stage 2 reads their rectangles.

const portalQuad = (z: number, x0: number, x1: number, y0: number, y1: number): THREE.Vector3[] => [new THREE.Vector3(x0, y0, z), new THREE.Vector3(x0, y1, z), new THREE.Vector3(x1, y1, z), new THREE.Vector3(x1, y0, z)];
const portal = (other: number, z: number, x0: number, x1: number, y0: number, y1: number, requirePositive: boolean): CellPortalView =>
  ({ other, plane: { nx: 0, ny: 1, nz: 0, d: -z }, requirePositive, verts: portalQuad(z, x0, x1, y0, y1) });

function cellDataFor(graph: ReadonlyMap<number, readonly CellPortalView[]>): (cellId: number) => CellPortalData | null {
  return (cellId) => {
    const portals = graph.get(cellId & 0xffff);
    if (!portals) return null;
    const vertices = new Map<number, { origin: { x: number; y: number; z: number } }>();
    const polygons = new Map<number, { vertexIndices: number[] }>();
    const cellPortals: { flags: number; polygonId: number; otherCellId: number }[] = [];
    let vi = 0;
    portals.forEach((p, i) => {
      const idx: number[] = [];
      for (const v of p.verts) { vertices.set(vi, { origin: { x: v.x, y: v.z, z: v.y } }); idx.push(vi++); }
      polygons.set(i, { vertexIndices: idx });
      cellPortals.push({ flags: (p.requirePositive ? 2 : 0) | (p.other === OUT ? 4 : 0), polygonId: i, otherCellId: p.other });
    });
    return { cellStruct: { vertexArray: { vertices }, polygons }, position: { origin: { x: -OX, y: -OY, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, outsidePortalPolygonIds: [], cellPortals } as CellPortalData;
  };
}

function floodWorld(defs: Array<{ walls?: THREE.Mesh[]; furniture?: THREE.Mesh[]; parts?: THREE.Mesh[] }>, punches = [RECT_DOOR()], floodMode: DoorwayFloodMode = 'on'): World {
  // A (0x100): the front door at z -10 and a portal to B at z -12, in view; B (0x101): the portal back. C (0x102): behind a portal far to the right.
  const graph = new Map<number, CellPortalView[]>([
    [0x100, [portal(OUT, -10, -1, 1, -2, 2, false), portal(0x101, -12, -0.5, 0.5, -1, 1, true), portal(0x102, -12, 5, 6, -1, 1, true)]],
    [0x101, [portal(0x100, -12, -0.5, 0.5, -1, 1, false)]],
    [0x102, [portal(0x100, -12, 5, 6, -1, 1, false)]],
  ]);
  const w = world(punches, defs);
  w.cull.floodMode = floodMode;
  w.cull.floodData = cellDataFor(graph);
  w.cull.floodGeneration = 1;
  return w;
}

describe('planes stage with the flood: per-room views and gate scope', () => {
  it('a room\'s rectangle is an opening of its own: a wall of room B that reaches behind the eye over the doorway but outside B\'s portal is culled with the flood on, kept with it off', () => {
    // B's portal is NDC +-0.0417 x +-0.083: right plane at 0.0417 + 0.02 margin. The wall is at NDC x 0.07..0.09 (inside the doorway's 0.1) and reaches z = +1.
    const wall = () => wallBox(0.7, 0.9, -0.5, 0.5, -10, 1);
    const withFlood = floodWorld([{}, { walls: [wall()] }]);
    withFlood.cull.planesMode = 'on';
    withFlood.cull.update(withFlood.reg, cam());
    expect(withFlood.cull.flood.result(LB)!.rooms.has(0x101)).toBe(true);
    expect(withFlood.cells[1].walls[0].visible).toBe(false);
    expect(withFlood.cull.stats).toMatchObject({ planesCulled: 1, planesBehindResolved: 1, floodCulled: 0, keptBehind: 0 });
    const noFlood = floodWorld([{}, { walls: [wall()] }], [RECT_DOOR()], 'off');
    noFlood.cull.planesMode = 'on';
    noFlood.cull.update(noFlood.reg, cam());
    expect(noFlood.cells[1].walls[0].visible).toBe(true); // the doorway's own triangles hold it
    expect(noFlood.cull.stats.planesCulled).toBe(0);
    expect(noFlood.cull.keep.wall.behindEye).toBe(1);
  });

  it('flood on, stage 1 reasons: a room overlap, a gate-scope part, a flood-fallback cell and a cell with no cell id each name their reason', () => {
    const over = (): THREE.Mesh => wallBox(-0.2, 0.2, -0.2, 0.2, -10.2, -10);
    const w = floodWorld([{ walls: [over()], furniture: [sphereMesh(0, 0, -10, 0.1)], parts: [sphereMesh(0, 0, -10, 0.1)] }, {}]);
    w.cull.update(w.reg, cam());
    expect(w.cull.keep.wall.roomOverlap).toBe(1);
    expect(w.cull.keep.furniture.roomOverlap).toBe(1);
    expect(w.cull.keep.part.gateScope).toBe(1);
    // No cell data: the gate falls back to the union.
    const fb = floodWorld([{ walls: [over()], furniture: [sphereMesh(0, 0, -10, 0.1)], parts: [sphereMesh(0, 0, -10, 0.1)] }]);
    fb.cull.floodData = () => null;
    fb.cull.update(fb.reg, cam());
    expect(fb.cull.keep.wall.floodFallback).toBe(1);
    expect(fb.cull.keep.furniture.floodFallback).toBe(1);
    expect(fb.cull.keep.part.floodFallback).toBe(1);
    // Flood off: the union decides.
    const off = floodWorld([{ walls: [over()] }], [RECT_DOOR()], 'off');
    off.cull.update(off.reg, cam());
    expect(off.cull.keep.wall.unionOverlap).toBe(1);
  });

  it('gate scope: an object part is tested against every room of its gate, and a stage-2 verdict through the room rectangles never hides what its gate\'s triangles keep and the rooms reach', () => {
    // The part stands in room B but sits at the doorway\'s upper-right corner, outside the triangle doorway and inside room A\'s rectangle (which is the whole doorway).
    const corner = sphereMesh(0.8, 1.6, -10, 0.1);
    const w = floodWorld([{}, { parts: [corner] }], [TRI_DOOR()]);
    w.cull.update(w.reg, cam());
    expect(corner.visible).toBe(true); // stage 1: A's rect (the doorway's bounding rectangle) is in its gate scope
    expect(w.cull.keep.part.gateScope).toBe(1);
    w.cull.afterRender();
    w.cull.planesMode = 'on';
    w.cull.update(w.reg, cam());
    expect(corner.visible).toBe(false); // the triangle proves it unseen
    expect(w.cull.stats.planesCulled).toBe(1);
  });

  it('with the stage OFF a dry flood changes nothing about it: no extra hides, no planes tags (the would-configuration does not run a stage that is off)', () => {
    const over = wallBox(-0.2, 0.2, -0.2, 0.2, -10.2, -10); // room A, over the doorway
    const offRoom = wallBox(0.7, 0.9, -0.5, 0.5, -10.2, -10); // room B, over the doorway but outside B's portal: the flood would hide it
    const w = floodWorld([{ walls: [over] }, { walls: [offRoom] }], [RECT_DOOR()], 'dry');
    w.cull.planesMode = 'off';
    w.cull.update(w.reg, cam());
    expect(hiddenSet(w).size).toBe(0);
    expect(taggedSet(w)).toEqual(setOf(offRoom));
    expect(w.cull.stats).toMatchObject({ planesCulled: 0, planesBehindResolved: 0, floodCulled: 1 });
  });

  it('the stage composes with a dry rule: stage 2 hides under the actual configuration, a mesh only the dry flood would hide is tagged, and a stage-2 hit under the would-configuration is tagged too', () => {
    const over = wallBox(-0.2, 0.2, -0.2, 0.2, -10.2, -10);
    const offRoom = wallBox(-0.95, -0.75, -0.5, 0.5, -10.2, -10); // over the doorway triangle but left of room B's portal: the dry flood would hide it, the triangle keeps it
    const cornerBall = sphereMesh(0.8, 1.6, -10, 0.1); // outside the doorway triangle
    const w = floodWorld([{ walls: [over], furniture: [cornerBall] }, { walls: [offRoom] }], [TRI_DOOR()], 'dry');
    w.cull.planesMode = 'on';
    w.cull.update(w.reg, cam());
    expect(hiddenSet(w)).toEqual(setOf(cornerBall)); // stage 2 under the actual configuration (the flood is dry: the union's triangles)
    expect(taggedSet(w)).toEqual(setOf(offRoom)); // the dry flood's own tag
    expect(over.visible).toBe(true);
  });

  it('stage 2 never culls what stage 1 and the flood would keep and the doorway shows: a mesh over the doorway in a reached room stays', () => {
    const over = wallBox(-0.2, 0.2, -0.2, 0.2, -10.2, -10);
    const w = floodWorld([{ walls: [over] }, {}]);
    w.cull.planesMode = 'on';
    w.cull.update(w.reg, cam());
    expect(over.visible).toBe(true);
    expect(w.cull.stats.planesCulled).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Rich random worlds: the doorway flood's rooms (rect openings of their own), a camera that is moved and rotated (yaw, pitch, roll), and walls, furniture and parts with
// non-identity matrices (rotation and scale). Soundness is judged on the STAGE-2 hides only (planes on minus planes off), with an oracle that is independent of the cull.

interface MeshInfo { cell: number; scope: boolean | 'gate' }
interface Rich { w: World; tris: number[][]; camera: THREE.PerspectiveCamera; info: Map<THREE.Mesh, MeshInfo> }

function richWorld(seed: number, floodMode: DoorwayFloodMode): Rich {
  const r = rng(seed);
  const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 1000);
  camera.position.set((r() - 0.5) * 4, (r() - 0.5) * 2, r() * 3);
  camera.lookAt((r() - 0.5) * 3, (r() - 0.5) * 2, -10);
  camera.rotateZ((r() - 0.5) * 0.6);
  camera.updateMatrixWorld(true);
  const tris: number[][] = [];
  const punches: THREE.Group[] = [];
  const nGates = 1 + Math.floor(r() * 3);
  for (let g = 0; g < nGates; g++) {
    const cx = (r() - 0.5) * 2, cy = (r() - 0.5) * 3, sx = 0.2 + r() * 0.6, sy = 0.2 + r() * 0.8;
    const mine = [[cx - sx, cy - sy, -10, cx + sx, cy - sy, -10, cx - sx, cy + sy, -10]];
    if (r() < 0.5) mine.push([cx + sx, cy - sy, -10, cx + sx, cy + sy, -10, cx - sx, cy + sy, -10]);
    tris.push(...mine);
    punches.push(punch(mine));
  }
  const place = (): { x: number; y: number; z: number } => {
    const k = r();
    if (k < 0.5) { const d = 4 + r() * 18; return { x: (r() - 0.5) * 1.2 * d, y: (r() - 0.5) * 1.0 * d, z: -d }; }
    if (k < 0.8) return { x: (r() - 0.5) * 30, y: (r() - 0.5) * 20, z: -2 - r() * 20 };
    return { x: camera.position.x + (r() - 0.5) * 12, y: camera.position.y + (r() - 0.5) * 8, z: camera.position.z + (r() - 0.5) * 8 }; // around, beside and behind the eye
  };
  const spin = (m: THREE.Object3D): void => { m.rotation.set((r() - 0.5) * 1.5, (r() - 0.5) * 3.1, (r() - 0.5) * 1.5); m.scale.set(0.5 + r() * 1.5, 0.5 + r() * 1.5, 0.5 + r() * 1.5); };
  const info = new Map<THREE.Mesh, MeshInfo>();
  const defs = [0, 1, 2].map((ci) => {
    const walls: THREE.Mesh[] = [], furniture: THREE.Mesh[] = [], parts: THREE.Mesh[] = [];
    for (let i = 0; i < 5; i++) {
      const p = place(), sx = 0.3 + r() * 2.5, sy = 0.3 + r() * 2.5, sz = 0.1 + r() * (r() < 0.2 ? 10 : 1);
      const wall = new THREE.Mesh(new THREE.BoxGeometry(sx * 2, sy * 2, sz * 2), [new THREE.MeshLambertMaterial()]);
      wall.userData.cellGeometry = true;
      wall.position.set(p.x, p.y, p.z); spin(wall);
      walls.push(wall); info.set(wall, { cell: 0x100 + ci, scope: false });
    }
    for (let i = 0; i < 5; i++) { const p = place(), m = sphereMesh(p.x, p.y, p.z, 0.1 + r() * (r() < 0.2 ? 5 : 1)); spin(m); furniture.push(m); info.set(m, { cell: 0x100 + ci, scope: true }); }
    for (let i = 0; i < 4; i++) { const p = place(), m = sphereMesh(p.x, p.y, p.z, 0.1 + r() * (r() < 0.2 ? 5 : 1)); spin(m); parts.push(m); info.set(m, { cell: 0x100 + ci, scope: 'gate' }); }
    return { walls, furniture, parts };
  });
  return { w: floodWorld(defs, punches, floodMode), tris, camera, info };
}

const indices = (w: World, s: Set<THREE.Mesh>): number[] => w.all.flatMap((m, i) => (s.has(m) ? [i] : []));

describe('planes stage: rich random worlds (flood rooms, a rotated camera, transformed meshes)', () => {
  const RICH = Array.from({ length: 45 }, (_, i) => ({ seed: 5000 + i * 13, flood: (i % 3 === 2 ? 'dry' : 'on') as DoorwayFloodMode }));

  it('every opening is counted: planesOpenings equals the union rectangles with the stage on or dry, and is 0 with it off', () => {
    for (const { seed, flood } of RICH) {
      for (const mode of ['off', 'dry', 'on'] as const) {
        const { w, camera } = richWorld(seed, flood);
        w.cull.planesMode = mode;
        w.cull.update(w.reg, camera);
        expect(w.cull.stats.rects, `seed ${seed} ${mode}`).toBeGreaterThan(0);
        expect(w.cull.stats.planesOpenings, `seed ${seed} ${mode}`).toBe(mode === 'off' ? 0 : w.cull.stats.rects);
        w.cull.afterRender();
        syncObjectClip(false, [], new Map(), []);
      }
    }
  });

  it('sound, isolated: a ray from the eye through a punch pixel meets the bound of no mesh the planes stage hid beyond stage 1 (or only where the room rectangles exclude that pixel), and it hides behind-the-eye meshes', () => {
    const ray = new THREE.Ray(), inv = new THREE.Matrix4(), local = new THREE.Ray(), q = new THREE.Vector3(), eye = new THREE.Vector3(), box = new THREE.Box3(), sph = new THREE.Sphere();
    const rects: FloodRect[] = [];
    let extra = 0, behindStat = 0, behindIndep = 0, rays = 0, roomJustified = 0, roomAnswered = 0, floodRooms = 0, hitChecks = 0;
    for (const { seed, flood } of RICH) {
      const r = rng(seed ^ 0x2545f491);
      const { w, tris, camera, info } = richWorld(seed, flood);
      w.cull.update(w.reg, camera);
      const off = hiddenSet(w);
      w.cull.afterRender();
      w.cull.planesMode = 'on';
      w.cull.update(w.reg, camera);
      floodRooms += w.cull.stats.floodRooms;
      for (const m of off) expect(hiddenSet(w).has(m), `seed ${seed}: stage 1 hid a mesh stage 2 left drawn`).toBe(true);
      const extras = [...hiddenSet(w)].filter((m) => !off.has(m));
      expect(extras.length, `seed ${seed}`).toBe(w.cull.stats.planesCulled);
      extra += extras.length; behindStat += w.cull.stats.planesBehindResolved;
      const res = flood === 'on' ? w.cull.flood.result(LB) : undefined;
      camera.getWorldPosition(eye);
      const view = camera.matrixWorldInverse;
      for (const m of extras) {
        if (m.userData.cellGeometry) {
          m.geometry.computeBoundingBox(); box.copy(m.geometry.boundingBox!);
          const zs: number[] = [];
          for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) zs.push(new THREE.Vector3(x, y, z).applyMatrix4(m.matrixWorld).applyMatrix4(view).z);
          if (zs.some((z) => z >= 0)) behindIndep++;
        } else {
          m.geometry.computeBoundingSphere(); sph.copy(m.geometry.boundingSphere!).applyMatrix4(m.matrixWorld).applyMatrix4(view);
          if (sph.center.z + sph.radius >= 0) behindIndep++;
        }
      }
      const bounds = extras.map((m) => {
        if (m.userData.cellGeometry) { m.geometry.computeBoundingBox(); return { m, box: m.geometry.boundingBox!.clone(), inv: new THREE.Matrix4().copy(m.matrixWorld).invert() }; }
        m.geometry.computeBoundingSphere();
        return { m, sphere: m.geometry.boundingSphere!.clone().applyMatrix4(m.matrixWorld) };
      });
      for (const t of tris) {
        for (let i = 0; i < 400; i++) {
          let a = r(), b = r();
          if (a + b > 1) { a = 1 - a; b = 1 - b; }
          const p = new THREE.Vector3(t[0] + a * (t[3] - t[0]) + b * (t[6] - t[0]), t[1] + a * (t[4] - t[1]) + b * (t[7] - t[1]), t[2] + a * (t[5] - t[2]) + b * (t[8] - t[2]));
          q.copy(p).project(camera);
          ray.origin.copy(eye); ray.direction.copy(p).sub(eye).normalize();
          rays++;
          for (const bd of bounds) {
            let hit: boolean;
            if (bd.box) { inv.copy(bd.inv); local.copy(ray).applyMatrix4(inv); hit = local.intersectsBox(bd.box); } else hit = ray.intersectsSphere(bd.sphere!);
            hitChecks++;
            if (!hit) continue;
            const mi = info.get(bd.m)!;
            const list = res ? roomRectsFor(res, mi.cell, mi.scope, rects) : null;
            if (list === null) throw new Error(`seed ${seed}: a ray through a punch pixel meets the bound of the hidden mesh ${bd.m.id} (no room answer)`);
            roomAnswered++;
            if (list.some((u) => q.x >= u.x0 && q.x <= u.x1 && q.y >= u.y0 && q.y <= u.y1)) throw new Error(`seed ${seed}: a ray through a punch pixel inside a room rectangle meets the bound of the hidden mesh ${bd.m.id}`);
            roomJustified++;
          }
        }
      }
      w.cull.afterRender();
      syncObjectClip(false, [], new Map(), []);
    }
    // Not vacuous: stage 2 hides a good deal beyond stage 1, some of it at or behind the eye (independently counted from the camera space bound), the flood ran, and the room
    // rectangles were the sole justification of some hits (the room openings are exercised by the random worlds, not only by the fixtures).
    expect(rays).toBeGreaterThan(20000);
    expect(hitChecks).toBeGreaterThan(50000);
    expect(extra).toBeGreaterThan(40);
    expect(behindIndep).toBeGreaterThan(5);
    expect(behindStat).toBeGreaterThanOrEqual(behindIndep);
    expect(floodRooms).toBeGreaterThan(30);
    expect(roomAnswered).toBeGreaterThan(0);
    expect(roomJustified).toBe(roomAnswered);
  });

  it('dry equals live with a dry flood: a dry planes stage under a dry flood hides what stage 1 hides, and tags exactly what the flood-on, planes-on cull hides beyond that', () => {
    let tagged = 0, seeds = 0;
    for (const { seed } of RICH) {
      const dryW = richWorld(seed, 'dry');
      dryW.w.cull.planesMode = 'dry';
      dryW.w.cull.update(dryW.w.reg, dryW.camera);
      const hiddenDry = indices(dryW.w, hiddenSet(dryW.w)), tags = indices(dryW.w, taggedSet(dryW.w));
      const stage1 = richWorld(seed, 'dry');
      stage1.w.cull.update(stage1.w.reg, stage1.camera);
      expect(hiddenDry, `seed ${seed}: dry hid something stage 1 did not`).toEqual(indices(stage1.w, hiddenSet(stage1.w)));
      const live = richWorld(seed, 'on');
      live.w.cull.planesMode = 'on';
      live.w.cull.update(live.w.reg, live.camera);
      const liveHidden = indices(live.w, hiddenSet(live.w));
      expect([...new Set([...hiddenDry, ...tags])].sort((a, b) => a - b), `seed ${seed}: hides plus tags are the flood-on, planes-on hides`).toEqual(liveHidden);
      tagged += tags.length; seeds++;
      for (const x of [dryW, stage1, live]) { x.w.cull.afterRender(); syncObjectClip(false, [], new Map(), []); }
    }
    expect(seeds).toBeGreaterThan(0);
    expect(tagged).toBeGreaterThan(20);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A gate that rule 2 holds dead (its doorway answers zero twice) contributes no rectangle to the union and no triangle to the planes stage. The two builds are in lock-step
// (planesOpenings equals rects); stage 2's "an empty opening set skips nothing it cannot prove" semantics rely on it.

describe('planes stage: a dead gate adds no opening', () => {
  const poly = (z: number, x0: number, x1: number): { x: number; y: number; z: number }[] => [{ x: x0, y: z, z: -1 }, { x: x1, y: z, z: -1 }, { x: x1, y: z, z: 1 }, { x: x0, y: z, z: 1 }];
  function deadRig(): { w: World; wall: THREE.Mesh; camera: THREE.PerspectiveCamera; frame: (answerA: boolean) => void } {
    const camera = cam();
    const gl = new FakeQueryGL();
    const left = createPortalPunch([poly(-10, -3, -1)])!, right = createPortalPunch([poly(-10, 1, 3)])!;
    left.visible = true; right.visible = true;
    // A wall left of centre that reaches behind the eye: stage 1 keeps it (a corner is behind the eye), so only stage 2 can hide it. It overlaps the left doorway only.
    const wall = wallBox(-2.8, -1.2, -0.6, 0.6, -10.2, 1);
    const w = world([left, right], [{ walls: [wall] }]);
    w.cull.queries = new DoorwayQueries(gl, () => camera);
    w.cull.queryMode = 'on';
    w.cull.planesMode = 'on';
    const [mark] = left.children as THREE.Mesh[];
    const hooks = mark as unknown as { onBeforeRender: (...a: unknown[]) => void; onAfterRender: (...a: unknown[]) => void };
    // Only the left doorway's mark draw runs, so only its query is issued and answered; the right doorway has no answer and counts as open.
    const frame = (answerA: boolean): void => {
      w.cull.update(w.reg, camera);
      if (answerA && mark.visible) { hooks.onBeforeRender({}, {}, camera, {}, {}, {}); hooks.onAfterRender({}, {}, camera, {}, {}, {}); }
      gl.finishAll(0);
    };
    return { w, wall, camera, frame };
  }

  it('the left doorway live: the wall over it stays and the union and the planes stage hold both doorways\' triangles; once its answers read zero twice the gate is dead, its triangles leave both builds together, and the wall is hidden', () => {
    const { w, wall, frame } = deadRig();
    frame(true);
    expect(wall.visible).toBe(true);
    expect(w.cull.stats).toMatchObject({ rects: 4, planesOpenings: 4, queryHiddenGates: 0 });
    w.cull.afterRender();
    frame(true); w.cull.afterRender();
    frame(true);
    expect(w.cull.stats).toMatchObject({ queryHiddenGates: 1, deadGatesActual: 1, rects: 2, planesOpenings: 2 });
    expect(wall.visible).toBe(false);
    expect(w.cull.stats.planesCulled).toBe(1);
    expect(w.cull.stats.planesBehindResolved).toBe(1);
    w.cull.afterRender();
  });

  it('a dry rule 2 holds the same gate dead only in the would-configuration: nothing is hidden, the wall is tagged, and the live configuration keeps both doorways\' openings', () => {
    const { w, wall, frame } = deadRig();
    w.cull.queryMode = 'dry';
    for (let i = 0; i < 3; i++) { frame(true); if (i < 2) w.cull.afterRender(); }
    expect(wall.visible).toBe(true);
    expect(wall.userData[DOORWAY_WOULD_CULL_KEY]).toBe(true);
    expect(w.cull.stats).toMatchObject({ rects: 4, planesOpenings: 4, deadGatesWould: 1, deadGatesActual: 0 });
    w.cull.afterRender();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('planes stage: switches', () => {
  const renderer = { getContext: () => ({ getContextAttributes: () => ({ stencil: true }) }) };
  const inputs = (planes: RunDoorwayCullInputs['planes'], master = true): RunDoorwayCullInputs => ({
    pageSwitch: master, debugOn: true, clipEnabled: true, landscapeVisible: true, indoorView: null, renderer,
    cullCastersPage: true, cullCastersDebug: true, flood: DOORWAY_FLOOD_OFF, occlusion: DOORWAY_OCCLUSION_OFF, planes,
  });
  const fixture = () => {
    const ball = sphereMesh(0.8, 1.6, -10, 0.1);
    return { ball, w: world([TRI_DOOR()], [{ furniture: [ball] }]) };
  };

  it('the planes stage defaults to ON in the DreamWeave edition and OFF in the upstream edition; `=0` turns it off and `=1` is honoured only where URL overrides are (owner ruling after the PR #312 live proof)', () => {
    expect(DOORWAY_PLANES_DREAMWEAVE_DEFAULT).toBe(true);
    const on = (search: string, dreamWeave: boolean, urlOverrides: boolean): boolean => perfSwitchOn('doorwayplanes', { search, dreamWeave, urlOverrides, dreamWeaveDefault: DOORWAY_PLANES_DREAMWEAVE_DEFAULT });
    expect(on('', true, false)).toBe(true);
    expect(on('', false, true)).toBe(false);
    for (const urlOverrides of [true, false]) expect(on('?doorwayplanes=0', true, urlOverrides)).toBe(false);
    expect(on('?doorwayplanes=1', false, true)).toBe(true);
    expect(on('?doorwayplanes=1', false, false)).toBe(false); // URL overrides only where tooling runs
  });

  it('runDoorwayRectCull: no switch is stage 1 only; the page switch or an override turns it on; an override off wins; dry hides nothing', () => {
    const run = (planes: RunDoorwayCullInputs['planes'], master = true): { hidden: boolean; planes: number; tagged: boolean } => {
      const { ball, w } = fixture();
      runDoorwayRectCull(w.cull, inputs(planes, master), w.reg, cam());
      return { hidden: !ball.visible, planes: w.cull.stats.planesCulled, tagged: ball.userData[DOORWAY_WOULD_CULL_KEY] === true };
    };
    expect(run(DOORWAY_PLANES_OFF)).toEqual({ hidden: false, planes: 0, tagged: false });
    expect(run({ pageSwitch: true, debugOverride: null, dry: false })).toEqual({ hidden: true, planes: 1, tagged: false });
    expect(run({ pageSwitch: false, debugOverride: true, dry: false })).toEqual({ hidden: true, planes: 1, tagged: false });
    expect(run({ pageSwitch: true, debugOverride: false, dry: false })).toEqual({ hidden: false, planes: 0, tagged: false });
    expect(run({ pageSwitch: true, debugOverride: null, dry: true })).toEqual({ hidden: false, planes: 1, tagged: true });
    // Dry only changes an ON stage.
    expect(run({ pageSwitch: false, debugOverride: null, dry: true })).toEqual({ hidden: false, planes: 0, tagged: false });
  });

  it('`?doorwaycull=0` (the master) takes the stage down with the cull, whatever its own switches say', () => {
    const { ball, w } = fixture();
    runDoorwayRectCull(w.cull, inputs({ pageSwitch: true, debugOverride: true, dry: false }, false), w.reg, cam());
    expect(ball.visible).toBe(true);
    expect(w.cull.stats).toMatchObject({ planesCulled: 0, culled: 0, furnitureCulled: 0 });
    // Control: the same inputs with the master on hide it.
    runDoorwayRectCull(w.cull, inputs({ pageSwitch: true, debugOverride: true, dry: false }, true), w.reg, cam());
    expect(ball.visible).toBe(false);
  });

  describe('the real page switches and the config.json kill switch (a fresh module per case: pagePerfSwitch caches its first answer)', () => {
    afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetModules(); });
    const read = async (search: string, edition = 'dreamweave', config: Record<string, unknown> | null = null, urlOverrides = false): Promise<{ planes: boolean; dry: boolean }> => {
      vi.resetModules();
      vi.stubEnv('VITE_ACJS_EDITION', edition); vi.stubEnv('DEV', false); vi.stubEnv('VITE_ACJS_URL_OVERRIDES', urlOverrides ? '1' : '');
      vi.stubGlobal('location', { search });
      const m = await import('../packages/renderer/src/dreamweave/world/doorwayRectCull.js');
      if (config) {
        const ed = await import('../packages/renderer/src/dreamweave/edition.js');
        const rc = await import('../packages/renderer/src/config/RuntimeConfig.js');
        ed.setEdition(rc.resolveRuntimeConfig(config, '', false)); // the chain main.ts runs: config.json -> resolveRuntimeConfig -> setEdition
      }
      return { planes: m.doorwayPlanesOn(), dry: m.doorwayPlanesDryOn() };
    };
    it('no switch: on in the DreamWeave edition, off upstream; `=0` is the kill switch on every build', async () => {
      expect(await read('')).toEqual({ planes: true, dry: false });
      expect(await read('', 'webac')).toEqual({ planes: false, dry: false });
      for (const urlOverrides of [false, true]) expect(await read('?doorwayplanes=0', 'dreamweave', null, urlOverrides)).toEqual({ planes: false, dry: false });
    });
    it('the master composes: planes need ?doorwaycull on AND the planes switch on', async () => {
      expect(await read('?doorwaycull=1')).toEqual({ planes: true, dry: false });
      expect(await read('?doorwaycull=0')).toEqual({ planes: false, dry: false });
      expect(await read('?doorwaycull=0&doorwayplanes=1', 'dreamweave', null, true)).toEqual({ planes: false, dry: false });
      expect(await read('?doorwaycull=1&doorwayplanesdry=1', 'dreamweave', null, true)).toEqual({ planes: true, dry: true });
    });
    it('config.json "doorwayPlanes": false turns the stage off for everyone (not overridable by ?doorwayplanes=1) and leaves the rest of the cull on; a config without the key, or a non-false value, changes nothing', async () => {
      expect(await read('', 'dreamweave', { edition: 'dreamweave', doorwayPlanes: false })).toEqual({ planes: false, dry: false });
      expect(await read('?doorwayplanes=1', 'dreamweave', { edition: 'dreamweave', doorwayPlanes: false }, true)).toEqual({ planes: false, dry: false });
      expect(await read('', 'dreamweave', { edition: 'dreamweave' })).toEqual({ planes: true, dry: false });
      expect(await read('', 'dreamweave', { edition: 'dreamweave', doorwayPlanes: true })).toEqual({ planes: true, dry: false });
      // the master cull is untouched by the stage's own kill switch
      vi.resetModules(); vi.stubEnv('VITE_ACJS_EDITION', 'dreamweave'); vi.stubEnv('DEV', false); vi.stubEnv('VITE_ACJS_URL_OVERRIDES', ''); vi.stubGlobal('location', { search: '' });
      const m = await import('../packages/renderer/src/dreamweave/world/doorwayRectCull.js');
      const ed = await import('../packages/renderer/src/dreamweave/edition.js');
      const rc = await import('../packages/renderer/src/config/RuntimeConfig.js');
      ed.setEdition(rc.resolveRuntimeConfig({ edition: 'dreamweave', doorwayPlanes: false }, '', false));
      expect(m.doorwayCullOn()).toBe(true);
      expect(m.doorwayPlanesOn()).toBe(false);
      ed.resetEdition();
      expect(m.doorwayPlanesOn()).toBe(true); // resetEdition releases it
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('planes stage: one draw, casters, accounting', () => {
  /** Draws per mesh over one render of the world's scene. */
  function drawnMeshes(w: World): Set<THREE.Object3D> {
    const { renderer } = createStubRenderer();
    const drawn = new Set<THREE.Object3D>();
    const rbd = renderer.renderBufferDirect.bind(renderer);
    renderer.renderBufferDirect = (camera, scene, geometry, material, object, group) => { drawn.add(object); rbd(camera, scene, geometry, material, object, group); };
    renderer.render(w.scene, cam());
    return drawn;
  }

  it('a furniture mesh and a part the stage hides are not drawn that frame and drawn again the next: the hide lasts exactly one draw', () => {
    const ball = sphereMesh(0.8, 1.6, -10, 0.1), part = sphereMesh(0.7, 1.7, -10, 0.1), keep = sphereMesh(-0.6, -1, -10, 0.1);
    const w = world([TRI_DOOR()], [{ furniture: [ball, keep], parts: [part] }]);
    w.cull.planesMode = 'on';
    w.cull.update(w.reg, cam());
    expect(w.cull.furnitureHiddenCount).toBe(2);
    const first = drawnMeshes(w);
    expect(first.has(ball) || first.has(part)).toBe(false);
    expect(first.has(keep)).toBe(true);
    w.cull.afterRender();
    expect(w.cull.furnitureHiddenCount).toBe(0);
    for (const m of [ball, part]) { expect(m.visible).toBe(true); expect(m.userData[DOORWAY_CULLED_KEY]).toBeUndefined(); }
    const second = drawnMeshes(w);
    expect(second.has(ball) && second.has(part) && second.has(keep)).toBe(true); // no update in between: nothing hides them
    // A release (an indoor frame) restores too.
    w.cull.update(w.reg, cam());
    expect(ball.visible).toBe(false);
    w.cull.release();
    expect(ball.visible && part.visible).toBe(true);
  });

  it('a wall the stage hides stays hidden between updates like any wall the cull hides, and is restored by release or when the stage stops hiding it', () => {
    const slab = wallBox(0.6, 1.0, 1.4, 2.0, -10.2, -10);
    const w = world([TRI_DOOR()], [{ walls: [slab] }]);
    w.cull.planesMode = 'on';
    w.cull.update(w.reg, cam());
    expect(slab.visible).toBe(false);
    w.cull.afterRender();
    expect(slab.visible).toBe(false);
    w.cull.planesMode = 'off';
    w.cull.update(w.reg, cam());
    expect(slab.visible).toBe(true);
  });

  it('a caster the stage hides goes through cullHiddenCasters (the shadow pass draws it), emptied after the draw; with the caster rule off it is kept', () => {
    sunShadowsLive.on = true;
    const caster = sphereMesh(0.8, 1.6, -10, 0.1), casterPart = sphereMesh(0.7, 1.7, -10, 0.1), plain = sphereMesh(0.9, 1.8, -10, 0.1);
    caster.castShadow = true; casterPart.castShadow = true;
    const w = world([TRI_DOOR()], [{ furniture: [caster, plain], parts: [casterPart] }]);
    w.cull.planesMode = 'on';
    w.cull.cullCasters = true;
    w.cull.update(w.reg, cam());
    expect([caster.visible, casterPart.visible, plain.visible]).toEqual([false, false, false]);
    expect(new Set(cullHiddenCasters)).toEqual(new Set([caster, casterPart]));
    w.cull.afterRender();
    expect(cullHiddenCasters.length).toBe(0);
    expect([caster.visible, casterPart.visible, plain.visible]).toEqual([true, true, true]);
    // The old rule (casters kept while the shadow pass can draw): still kept, with the stage on.
    w.cull.cullCasters = false;
    w.cull.update(w.reg, cam());
    expect([caster.visible, casterPart.visible]).toEqual([true, true]);
    expect(plain.visible).toBe(false);
    expect(cullHiddenCasters.length).toBe(0);
    expect(w.cull.keep.furniture.casterKept).toBe(1);
    expect(w.cull.keep.part.casterKept).toBe(1);
  });

  it('a dry run tags a caster the live stage hides with the caster-kept key too, and lists nothing', () => {
    sunShadowsLive.on = true;
    const caster = sphereMesh(0.8, 1.6, -10, 0.1);
    caster.castShadow = true;
    const w = world([TRI_DOOR()], [{ furniture: [caster] }]);
    w.cull.planesMode = 'dry';
    w.cull.update(w.reg, cam());
    expect(caster.visible).toBe(true);
    expect(caster.userData[DOORWAY_WOULD_CULL_KEY]).toBe(true);
    expect(caster.userData.dwWouldCullCasterKept).toBe(true);
    expect(cullHiddenCasters.length).toBe(0);
  });

  it('a mesh three has not drawn yet is kept by the stage too (its first draw uploads it), with the keep reason firstDraw', () => {
    const ball = sphereMesh(0.8, 1.6, -10, 0.1);
    const w = world([TRI_DOOR()], [{ furniture: [ball] }]);
    // A fresh mesh the world() helper did not mark: add one and hook it.
    const fresh = sphereMesh(0.75, 1.65, -10, 0.1);
    w.cells[0].group.add(fresh);
    w.cells[0].group.updateMatrixWorld(true);
    syncFurnitureClip(true, w.reg);
    w.cull.planesMode = 'on';
    w.cull.update(w.reg, cam());
    expect(ball.visible).toBe(false);
    expect(fresh.visible).toBe(true);
    expect(w.cull.keep.furniture.firstDraw).toBe(1);
    expect(w.cull.stats.keptFirstDraw).toBe(1);
  });

  it('a wall three has not drawn yet is kept by the stage as well; once drawn, the stage hides it', () => {
    const settled = wallBox(0.6, 1.0, 1.4, 2.0, -10.2, -10);
    const w = world([TRI_DOOR()], [{ walls: [settled] }]);
    const fresh = wallBox(0.62, 0.98, 1.42, 1.98, -10.2, -10);
    w.cells[0].group.add(fresh);
    w.cells[0].group.updateMatrixWorld(true);
    setCellStencilClip(w.cells[0].group, false); // the clip is idempotent: release and re-apply so the new wall is clipped too
    setCellStencilClip(w.cells[0].group, true);
    w.cull.planesMode = 'on';
    w.cull.update(w.reg, cam());
    expect(settled.visible).toBe(false);
    expect(fresh.visible).toBe(true);
    expect(w.cull.keep.wall.firstDraw).toBe(1);
    markWallDrawn(fresh);
    w.cull.update(w.reg, cam());
    expect(fresh.visible).toBe(false);
  });

  it('keep reasons: acDebug-style detail log lists each kept mesh once with its kind and reason, and is dropped with the next update', () => {
    const wall = wallBox(-0.2, 0.2, -0.2, 0.2, -10.2, -10);
    wall.name = 'wall_over';
    const w = world([RECT_DOOR()], [{ walls: [wall] }]);
    w.cull.keepLogOn = true;
    w.cull.update(w.reg, cam());
    expect(w.cull.keepLog).toEqual([{ kind: 'wall', reason: 'unionOverlap', name: 'wall_over', cell: LB * 65536 + 0x100 }]);
    w.cull.keepLogOn = false;
    w.cull.update(w.reg, cam());
    expect(w.cull.keepLog.length).toBe(0);
    expect(w.cull.keepReasonCounts().wall.unionOverlap).toBe(1);
    // The counts are a copy.
    w.cull.keepReasonCounts().wall.unionOverlap = 99;
    expect(w.cull.keep.wall.unionOverlap).toBe(1);
  });
});

// cellPortalGraph is the real builder of the flood fixtures' graph; the planes tests rely on it reproducing the building.
describe('planes fixtures', () => {
  it('cellPortalGraph on the flood fixture data reproduces the building', () => {
    const graph = new Map<number, CellPortalView[]>([[0x100, [portal(OUT, -10, -1, 1, -2, 2, false), portal(0x101, -12, -0.5, 0.5, -1, 1, true)]], [0x101, [portal(0x100, -12, -0.5, 0.5, -1, 1, false)]]]);
    const g = cellPortalGraph([((LB << 16) | 0x100) >>> 0, ((LB << 16) | 0x101) >>> 0], cellDataFor(graph));
    expect(g).not.toBeNull();
    expect([...g!.keys()].sort()).toEqual([0x100, 0x101]);
    expect(g!.get(0x100)!.map((p) => p.other).sort()).toEqual([0x101, OUT].sort());
  });
});
