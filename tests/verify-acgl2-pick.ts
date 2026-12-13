/**
 * @ac/acgl2 picking (M5, A5.3): `serverObjects.pick(ray)` answers the nearest part the LAST frame drew, at the level it drew it. No dats: hand-built quads on the fake GL.
 *
 * Retail (acclient 11.4186): `CPhysicsPart::Draw @ 0050d7a0` sets check_curr_object only for parts of objects with an id; `RenderDeviceD3D::DrawMesh @ 005a0860` then
 * runs `Render::GfxObjUnderSelectionRay @ 0054c740` on the DRAWN level; nearest wins. So only DRAWN parts, at the DRAWN level, of objects that exist as objects count.
 *
 * Expected distances come from three.js itself where an object is a plain quad: it is also built as a `THREE.Mesh` (the same triangles, FrontSide or DoubleSide material,
 * the band's own world matrix) and `Raycaster.intersectObject` answers. The band's side never sees a three object.
 *
 * Pinned: nearest wins; a held item answers with the item's handle; a part drawn at level 1 is tested on the level-1 mesh (and one drawn at level 0 on level 0);
 * an undrawn (translucency 1) part is skipped and a faded one still found; a part the last frame did not draw (outside the frustum) is not found; nothing is found
 * before a first frame; a front-only triangle is found from its front side only, a double-sided one from both; zero allocation per pick with a positive control.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { PLACEMENT_RESTING, acFrameMatrix, buildGfxObjGeometry, resolveSetupParts, type SetupPartsSource } from '../packages/world-geom/src/index.js';
import type { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import {
  PIPE_MESH_OPAQUE, ServerObjects, buildPickGeometry, type ChainRec, type ObjectRec, type PickGeometry, type PoseFrame, type ServerObjectLib,
} from '../packages/acgl2/src/index.js';
import { addChain, addMesh, blockId, frame as camera, rig, type Rig } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, positiveControl, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc } from './_harness/allocProbe.ts';

const TARGET = { framebuffer: null, width: 640, height: 480 };
const G = (n: number): number => 0x01000000 + n;
const fr = (x: number, y: number, z: number): PoseFrame => ({ origin: { x, y, z }, orientation: { x: 0, y: 0, z: 0, w: 1 } });
const CAM: [number, number, number] = [96, 1.5, -20];

function setupOf(parts: number[], holds: Record<number, { partId: number; frame: PoseFrame }> = {}): SetupPartsSource {
  return {
    parts,
    placementFrames: new Map([[PLACEMENT_RESTING, { frames: parts.map(() => fr(0, 0, 0)), hooks: [] }], [0, { frames: parts.map(() => fr(0, 0, 0)), hooks: [] }]]),
    defaultScale: [],
    parentIndex: [],
    holdingLocations: new Map(Object.entries(holds).map(([k, v]) => [Number(k), v])),
    connectionPoints: new Map(),
  } as unknown as SetupPartsSource;
}

interface Scene {
  r: Rig;
  so: ServerObjects;
  /** arena mesh -> what a pick tests of it */
  geoms: Map<number, PickGeometry>;
  /** arena mesh -> the same triangles for the three.js oracle */
  threeGeoms: Map<number, { positions: Float32Array; double: boolean }>;
  /** gfx id -> the level meshes of its chain, and its degrade table */
  gfx: Map<number, { levels: number[]; degrades: ChainRec['degrades'] }>;
  setups: Map<number, SetupPartsSource>;
}

function scene(): Scene {
  const r = rig();
  [0, 1, 2].forEach((by) => r.w.addBlock(blockId(0, by)));
  const s: Scene = { r, so: null as unknown as ServerObjects, geoms: new Map(), threeGeoms: new Map(), gfx: new Map(), setups: new Map() };
  const chainOf = new Map<number, number>();
  const records = new Map<number, ObjectRec | null>();
  const lib: ServerObjectLib = {
    setupOf: (id) => s.setups.get(id) ?? null,
    objectFor(id) {
      const have = records.get(id);
      if (have !== undefined) return have;
      const rec: ObjectRec = { objId: id, parts: [], key: id, refs: 0 };
      for (const p of resolveSetupParts(s.setups.get(id)!)) {
        const g = s.gfx.get(p.gfxObjId);
        if (!g) continue;
        let c = chainOf.get(p.gfxObjId);
        if (c === undefined) { c = addChain(r, g.levels, g.degrades); chainOf.set(p.gfxObjId, c); }
        rec.parts.push({ gfxId: p.gfxObjId, chain: c, local: acFrameMatrix(p.frame.origin, p.frame.orientation, p.scale), index: p.partIndex, scale: p.scale ?? null });
      }
      records.set(id, rec.parts.length > 0 ? rec : null);
      return records.get(id)!;
    },
    objectForParts(id) { return lib.objectFor(id, false); },
    pickGeometryOf(mi) { return s.geoms.get(mi) ?? null; },
  };
  s.so = new ServerObjects(r.w.dyn!, lib, r.w.dyn!);
  return s;
}

/** An arena mesh holding a quad in the XY plane (Y-up local), two triangles in three's order, `half` wide each way, centred at local `at`. */
function quadMesh(s: Scene, half: number, double: boolean, at: [number, number, number] = [0, 0, 0]): number {
  const [ox, oy, oz] = at;
  const positions = new Float32Array([-half + ox, -half + oy, oz, half + ox, -half + oy, oz, half + ox, half + oy, oz, -half + ox, half + oy, oz]);
  const mi = addMesh(s.r, [PIPE_MESH_OPAQUE], { radius: half * 1.5 + Math.hypot(ox, oy, oz) });
  // acgl2 stores each triangle as (a, c, b) of three's order.
  s.geoms.set(mi, buildPickGeometry({ positions, indices: [0, 2, 1, 0, 3, 2], doubleSided: [double, double] }));
  s.threeGeoms.set(mi, { positions, double });
  return mi;
}

/**
 * An arena mesh whose pick geometry is world-geom's OWN build of a synthetic GfxObj (AC Z-up): one 2x2 quad per entry, in list order, lying in the AC
 * plane y = `y` (three's z after the Y/Z swap) with the given SidesType, stored as `ModelLib.addMesh` stores it ((a, c, b), `doubleSided`, `pickBothSides`).
 */
function gfxMesh(s: Scene, polys: Array<{ sides: number; y: number }>): GfxObjGeometryOut {
  const vertices = new Map<number, unknown>();
  const polygons = polys.map((p, i) => {
    [[-1, -1], [1, -1], [1, 1], [-1, 1]].forEach(([x, z], j) => vertices.set(i * 4 + j, { origin: { x, y: p.y, z }, normal: { x: 0, y: -1, z: 0 }, uvs: [{ u: 0, v: 0 }] }));
    const k = i * 4;
    return { numPts: 4, stippling: 0, sidesType: p.sides, posSurface: 0, negSurface: 0, vertexIndices: [k, k + 1, k + 2, k + 3], posUVIndices: [0, 0, 0, 0], negUVIndices: [0, 0, 0, 0] };
  });
  const g = buildGfxObjGeometry({ vertexArray: { vertices }, polygons, surfaces: [] } as unknown as GfxObj);
  const idx: number[] = [];
  for (let t = 0; t * 3 < g.indices.length; t++) idx.push(g.indices[t * 3], g.indices[t * 3 + 2], g.indices[t * 3 + 1]);
  const mi = addMesh(s.r, [PIPE_MESH_OPAQUE], { radius: 2 + Math.max(...polys.map((p) => Math.abs(p.y))) });
  s.geoms.set(mi, buildPickGeometry({ positions: g.positions, indices: idx, doubleSided: g.doubleSided, pickBothSides: g.pickBothSides }));
  return { mi, pickBothSides: g.pickBothSides };
}
type GfxObjGeometryOut = { mi: number; pickBothSides: boolean[] };

/** A one-part Setup `id` drawing gfx `gfxN` with the given level meshes. */
function defineOne(s: Scene, id: number, gfxN: number, levels: number[], degrades: ChainRec['degrades'] = null, holds: Record<number, { partId: number; frame: PoseFrame }> = {}): void {
  s.gfx.set(G(gfxN), { levels, degrades });
  s.setups.set(id, setupOf([G(gfxN)], holds));
}

const entryAt = (x: number, y: number, z: number): Float64Array => Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);

function place(s: Scene, setupId: number, x: number, y: number, z: number): number {
  const h = s.so.create({ setupId });
  expect(h).toBeGreaterThanOrEqual(0);
  expect(s.so.setPose(h, entryAt(x, y, z))).toBe(true);
  expect(s.so.isFiled(h)).toBe(true);
  return h;
}

function drawFrame(s: Scene, cam: [number, number, number] = CAM): void {
  s.r.a.beginFrame(camera(cam));
  s.r.a.drawOpaque(TARGET);
  s.r.a.drawAlpha(TARGET);
}

type Ray = { origin: { x: number; y: number; z: number }; direction: { x: number; y: number; z: number }; near: number; far: number };
const ray = (o: [number, number, number], d: [number, number, number] = [0, 0, 1]): Ray => ({ origin: { x: o[0], y: o[1], z: o[2] }, direction: { x: d[0], y: d[1], z: d[2] }, near: 0, far: Infinity });

/** three.js's own answer for part `k` of object `h` drawn as mesh `mi`: the nearest intersection distance, Infinity for none. */
function threeDistance(s: Scene, h: number, k: number, mi: number, rv: Ray): number {
  const t = s.threeGeoms.get(mi)!;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(t.positions, 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  const mesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ side: t.double ? THREE.DoubleSide : THREE.FrontSide }));
  const m = new Float64Array(16);
  expect(s.r.w.dyn!.partWorldInto(h, k, m)).toBe(true);
  mesh.matrixAutoUpdate = false;
  mesh.matrix.fromArray(m as unknown as number[]);
  mesh.matrixWorld.fromArray(m as unknown as number[]);
  const rc = new THREE.Raycaster(new THREE.Vector3(rv.origin.x, rv.origin.y, rv.origin.z), new THREE.Vector3(rv.direction.x, rv.direction.y, rv.direction.z), rv.near, rv.far);
  const hits = rc.intersectObject(mesh, false);
  return hits.length > 0 ? hits[0].distance : Infinity;
}

describe('acgl2 pick: the nearest drawn part under a ray', () => {
  it('nearest wins, and its distance is three.js\'s own for the same quad; a ray beside every quad finds nothing', () => {
    const s = scene();
    const m = quadMesh(s, 1, true);
    defineOne(s, 0x02000001, 10, [m]);
    const far = place(s, 0x02000001, 96, 1.5, 40);
    const near = place(s, 0x02000001, 96, 1.5, 20);
    const mid = place(s, 0x02000001, 96, 1.5, 30);
    drawFrame(s);
    const rv = ray(CAM);
    const hit = s.so.pick(rv);
    expect(hit).not.toBeNull();
    expect(hit!.handle).toBe(near);
    expect(hit!.part).toBe(0);
    expect(hit!.distance).toBeCloseTo(40, 9);
    expect(hit!.distance).toBeCloseTo(threeDistance(s, near, 0, m, rv), 9);
    // the other two are behind it, nearest first when the front one is gone
    s.so.remove(near);
    drawFrame(s);
    expect(s.so.pick(rv)!.handle).toBe(mid);
    expect(s.so.pick(rv)!.distance).toBeCloseTo(50, 9);
    s.so.remove(mid);
    drawFrame(s);
    expect(s.so.pick(rv)!.handle).toBe(far);
    // beside the quads: no hit
    expect(s.so.pick(ray([CAM[0] + 1.6, CAM[1], CAM[2]]))).toBeNull();
    expect(s.so.pick(ray([CAM[0], CAM[1] + 1.6, CAM[2]]))).toBeNull();
  });

  it('nearest wins among FRONT-ONLY quads too (the front-only branch of the walk), from whichever side sees them', () => {
    const s = scene();
    const m = quadMesh(s, 1, false);
    defineOne(s, 0x02000040, 40, [m]);
    // The nearest quad is never the LAST one the walk tests, from either side (slot order = creation order): a walk that let the last front-only hit win
    // instead of the nearest would answer the z = 110 quad.
    const zs = [100, 120, 110];
    const hs = zs.map((z) => place(s, 0x02000040, 96, 1.5, z));
    drawFrame(s);
    const fromFront = s.so.pick(ray([96, 1.5, -20]));
    const dir = fromFront ? 1 : -1; // a front-only quad shows its face to one side; the ray goes from that side
    const rv = dir === 1 ? ray([96, 1.5, -20]) : ray([96, 1.5, 150], [0, 0, -1]);
    const hit = s.so.pick(rv)!;
    expect(hit).not.toBeNull();
    expect(hit.handle).toBe(dir === 1 ? hs[0] : hs[1]);
    expect(hit.distance).toBeCloseTo(dir === 1 ? 120 : 30, 9);
  });

  it('nothing is found before a first frame has drawn the object', () => {
    const s = scene();
    const m = quadMesh(s, 1, true);
    defineOne(s, 0x02000001, 10, [m]);
    place(s, 0x02000001, 96, 1.5, 30);
    expect(s.so.pick(ray(CAM))).toBeNull();
    drawFrame(s);
    expect(s.so.pick(ray(CAM))).not.toBeNull();
  });

  it('a held item answers with the ITEM\'s handle, a hit on its holder with the holder\'s', () => {
    const s = scene();
    const hm = quadMesh(s, 1, true), im = quadMesh(s, 1, true);
    defineOne(s, 0x02000010, 11, [hm], null, { 1: { partId: 0, frame: fr(3, 0, 0) } });
    defineOne(s, 0x02000011, 12, [im]);
    const holder = place(s, 0x02000010, 96, 1.5, 60);
    const item = s.so.create({ setupId: 0x02000011 });
    expect(s.so.attach(holder, item, 1)).toBe(true);
    drawFrame(s);
    const onItem = s.so.pick(ray([99, 1.5, -20]));
    expect(onItem).not.toBeNull();
    expect(onItem!.handle).toBe(item);
    expect(onItem!.handle).not.toBe(holder);
    expect(onItem!.distance).toBeCloseTo(80, 9);
    const onHolder = s.so.pick(ray([96, 1.5, -20]));
    expect(onHolder!.handle).toBe(holder);
  });

  it('a part is tested on the mesh of the level it was DRAWN at: level 0 near, level 1 far, and level 0 again once the viewer is close', () => {
    const s = scene();
    const lod = (g: number, min: number, ideal: number, max: number) => ({ gfxObjId: g, degradeMode: 1, minDist: min, idealDist: ideal, maxDist: max }) as never;
    const m0 = quadMesh(s, 1, true), m1 = quadMesh(s, 1, true, [4, 0, 0]);
    defineOne(s, 0x02000020, 20, [m0, m1], [lod(G(20), 0, 20, 30), lod(G(21), 0, 1000, 1100)]);
    const nearH = place(s, 0x02000020, 96, 1.5, 30); // 50 m from the camera: 50 - 50 = 0 < 20 -> level 0
    const farH = place(s, 0x02000020, 96, 1.5, 200); // 220 m: 170 > 20 -> level 1
    drawFrame(s);
    const dyn = s.r.w.dyn!, rows = { first: 0, count: 0 };
    dyn.rowsOf(nearH, rows); expect(dyn.drawnLevelAt(rows.first)).toBe(0);
    dyn.rowsOf(farH, rows); expect(dyn.drawnLevelAt(rows.first)).toBe(1);
    // the level-0 mesh sits at the origin, the level-1 mesh 4 m to the +x side
    const atOrigin = s.so.pick(ray([96, 1.5, -20]))!;
    expect(atOrigin.handle).toBe(nearH); // the far object's level-1 quad is not here, so it does not hide the near one either way
    expect(s.so.pick(ray([100, 1.5, -20]))!.handle).toBe(farH); // only the far object's level-1 quad covers x = 100
    expect(s.so.pick(ray([100, 1.5, -20]))!.distance).toBeCloseTo(220, 9);
    // now stand close to the far object: it draws at level 0 and the pick moves with it
    drawFrame(s, [96, 1.5, 170]);
    dyn.rowsOf(farH, rows); expect(dyn.drawnLevelAt(rows.first)).toBe(0);
    expect(s.so.pick(ray([96, 1.5, 170]))!.handle).toBe(farH);
    expect(s.so.pick(ray([100, 1.5, 170]))).toBeNull();
  });

  it('an undrawn part (translucency 1) is skipped, so the object behind it is found; a faded part (0 < t < 1) is still found', () => {
    const s = scene();
    const m = quadMesh(s, 1, true);
    defineOne(s, 0x02000001, 10, [m]);
    const front = place(s, 0x02000001, 96, 1.5, 30);
    const back = place(s, 0x02000001, 96, 1.5, 60);
    const rv = ray(CAM);
    s.so.setTranslucency(front, -1, 1);
    drawFrame(s);
    expect(s.so.pick(rv)!.handle).toBe(back);
    s.so.setTranslucency(front, -1, 0.5);
    drawFrame(s);
    expect(s.so.pick(rv)!.handle).toBe(front);
    s.so.setTranslucency(front, -1, 0);
    drawFrame(s);
    expect(s.so.pick(rv)!.handle).toBe(front);
  });

  it('a part the last frame did not draw (outside the frustum) is not found, and is found again once a frame draws it', () => {
    const s = scene();
    const m = quadMesh(s, 1, true);
    defineOne(s, 0x02000001, 10, [m]);
    place(s, 0x02000001, 96, 1.5, 30);
    const rv = ray(CAM);
    drawFrame(s);
    expect(s.so.pick(rv)).not.toBeNull(); // drawn: found (so the null below is the cleared record, not an object that was never drawn)
    drawFrame(s, [96, 1.5, 500]); // everything is behind this viewer
    expect(s.so.pick(rv)).toBeNull();
    drawFrame(s);
    expect(s.so.pick(rv)).not.toBeNull();
  });

  it('a front-only triangle is hit from its front side only (three\'s FrontSide), a double-sided one from both', () => {
    const s = scene();
    const one = quadMesh(s, 1, false), two = quadMesh(s, 1, true);
    defineOne(s, 0x02000030, 30, [one]);
    defineOne(s, 0x02000031, 31, [two]);
    const a = place(s, 0x02000030, 96, 1.5, 30);
    const b = place(s, 0x02000031, 120, 1.5, 30);
    drawFrame(s);
    const hits = (x: number, from: number, dz: number): boolean => s.so.pick(ray([x, 1.5, from], [0, 0, dz])) !== null;
    const aFront = hits(96, -20, 1), aBack = hits(96, 80, -1);
    expect(aFront !== aBack, 'a front-only quad is hit from exactly one side').toBe(true);
    expect(hits(120, -20, 1) && hits(120, 80, -1)).toBe(true);
    // three agrees on which side
    expect(threeDistance(s, a, 0, one, ray([96, 1.5, -20])) < Infinity).toBe(aFront);
    expect(threeDistance(s, a, 0, one, ray([96, 1.5, 80], [0, 0, -1])) < Infinity).toBe(aBack);
    void b;
  });

  it('retail rule 1: inside a part the FIRST polygon in list order that the ray hits answers, not the nearest (GfxObjUnderSelectionRay @ 0054c740)', () => {
    const s = scene();
    // One part, two parallel quads 4 m apart: polygon 0 at local three z +2, polygon 1 at -2. Placed at z = 100: polygon 0 at 102, polygon 1 at 98.
    const firstFar = gfxMesh(s, [{ sides: 1, y: 2 }, { sides: 1, y: -2 }]).mi;
    const firstNear = gfxMesh(s, [{ sides: 1, y: -2 }, { sides: 1, y: 2 }]).mi;
    defineOne(s, 0x02000050, 50, [firstFar]);
    defineOne(s, 0x02000051, 51, [firstNear]);
    const a = place(s, 0x02000050, 96, 1.5, 100);
    const b = place(s, 0x02000051, 120, 1.5, 100);
    drawFrame(s);
    // From z = -20 heading +z the ray meets polygon 1 (z 98) before polygon 0 (z 102): retail answers polygon 0, the first in the list, at 122; nearest would be 118.
    const hitA = s.so.pick(ray([96, 1.5, -20]))!;
    expect(hitA.handle).toBe(a);
    expect(hitA.distance).toBeCloseTo(122, 9);
    // The same quads listed the other way round: the first in the list is now the near one.
    const hitB = s.so.pick(ray([120, 1.5, -20]))!;
    expect(hitB.handle).toBe(b);
    expect(hitB.distance).toBeCloseTo(118, 9);
    // From behind (z = 150 heading -z) the first polygon of `a` is also the nearer one: 48.
    expect(s.so.pick(ray([96, 1.5, 150], [0, 0, -1]))!.distance).toBeCloseTo(48, 9);
    // Across parts the nearest still wins: another object's quad at z = 100 (distance 120) beats `a`'s first-polygon answer (122).
    const m = quadMesh(s, 1, true);
    defineOne(s, 0x02000052, 52, [m]);
    const c = place(s, 0x02000052, 96, 1.5, 100);
    drawFrame(s);
    const hitC = s.so.pick(ray([96, 1.5, -20]))!;
    expect(hitC.handle).toBe(c);
    expect(hitC.distance).toBeCloseTo(120, 9);
  });

  it('retail rule 2: a SidesType 1 or 2 polygon is hit from either side, a SidesType 0 polygon from its front only (CPolygon::polygon_hits_ray @ 005395e0)', () => {
    const s = scene();
    const st0 = gfxMesh(s, [{ sides: 0, y: 0 }]), st1 = gfxMesh(s, [{ sides: 1, y: 0 }]), st2 = gfxMesh(s, [{ sides: 2, y: 0 }]);
    // The flag world-geom hands the pick, per triangle: a SidesType 2 quad is its 2 front triangles plus the 2 of its negative copy, all hit from both sides.
    expect(st0.pickBothSides).toEqual([false, false]);
    expect(st1.pickBothSides).toEqual([true, true]);
    expect(st2.pickBothSides).toEqual([true, true, true, true]);
    defineOne(s, 0x02000060, 60, [st0.mi]);
    defineOne(s, 0x02000061, 61, [st1.mi]);
    defineOne(s, 0x02000062, 62, [st2.mi]);
    const h0 = place(s, 0x02000060, 90, 1.5, 30), h1 = place(s, 0x02000061, 100, 1.5, 30), h2 = place(s, 0x02000062, 110, 1.5, 30);
    drawFrame(s);
    const pickFrom = (x: number, from: number, dz: number): number => s.so.pick(ray([x, 1.5, from], [0, 0, dz]))?.handle ?? -1;
    const front0 = pickFrom(90, -20, 1) === h0, back0 = pickFrom(90, 80, -1) === h0;
    expect(front0 !== back0, 'a SidesType 0 quad is hit from exactly one side').toBe(true);
    expect([pickFrom(100, -20, 1), pickFrom(100, 80, -1)]).toEqual([h1, h1]);
    expect([pickFrom(110, -20, 1), pickFrom(110, 80, -1)]).toEqual([h2, h2]);
    // three's raycast differs here on purpose: it tests both SidesType 2 copies FrontSide with the same winding, so it hits that quad from the SidesType 0 quad's
    // side only (README "Picking").
  });

  it('retail rule 3: a ray all but lying in a polygon\'s plane does not hit it: |dir . N| < 0.0002 with retail\'s 1 / sqrt(sx^2 + sy^2 + sz^2) long direction (Plane::compute_time_of_intersection @ 00538320, GfxObjUnderSelectionRay @ 0054c740)', () => {
    const s = scene();
    const q = gfxMesh(s, [{ sides: 1, y: 0 }]);
    defineOne(s, 0x02000070, 70, [q.mi]);
    const one = place(s, 0x02000070, 90, 1.5, 30);
    // The same quad at scale 2 (pose matrix scaled), its plane at z = 60.
    const two = s.so.create({ setupId: 0x02000070 });
    expect(s.so.setPose(two, Float64Array.from([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 90, 1.5, 60, 1]))).toBe(true);
    drawFrame(s);
    // Along +x, tilted by angle a toward +z, crossing the plane z = zc at x = 90 (the middle of the quad). |cos| between the ray and the normal = sin(a).
    const tilted = (a: number, zc: number): Ray => ray([80, 1.5, zc - 10 * Math.tan(a)], [Math.cos(a), 0, Math.sin(a)]);
    const cut1 = 0.0002 * Math.sqrt(3), cut2 = 0.0002 * Math.sqrt(12); // sqrt(sx^2 + sy^2 + sz^2) at scale 1 and 2
    const at = (a: number, zc: number) => s.so.pick(tilted(Math.asin(a), zc));
    // Unit scale: the cut sits at 0.000346 (a unit-direction cut of 0.0002 would take the 0.0003 ray).
    expect(at(cut1 * 0.98, 30)).toBeNull();
    expect(at(0.0003, 30)).toBeNull();
    const hit1 = at(cut1 * 1.02, 30)!;
    expect(hit1.handle).toBe(one);
    expect(hit1.distance).toBeCloseTo(10 / Math.cos(Math.asin(cut1 * 1.02)), 6);
    // Scale 2: the cut doubles, 0.000693.
    expect(at(cut2 * 0.98, 60)).toBeNull();
    expect(at(cut1 * 1.5, 60)).toBeNull();
    expect(at(cut2 * 1.02, 60)!.handle).toBe(two);
  });

  it('retail rule 3, a held item: the cut scales with the ITEM\'s own scale, not the scale-2 holder\'s (heldItemMatrixInto divides the chain scale out)', () => {
    const s = scene();
    const hm = quadMesh(s, 0.25, true), im = quadMesh(s, 1, true);
    defineOne(s, 0x02000080, 81, [hm], null, { 1: { partId: 0, frame: fr(3, 0, 0) } });
    defineOne(s, 0x02000081, 82, [im]);
    const holder = s.so.create({ setupId: 0x02000080, objScale: 2 });
    expect(s.so.setPose(holder, entryAt(96, 1.5, 60))).toBe(true);
    const item = s.so.create({ setupId: 0x02000081 }); // its own ObjScale is 1
    expect(s.so.attach(holder, item, 1)).toBe(true);
    drawFrame(s);
    // The item sits 3 m beside the holder (the hold origin is divided by the chain scale 2, then the scale-2 part matrix multiplies it back) at unit world scale.
    expect(s.so.pick(ray([99, 1.5, -20]))!.handle).toBe(item);
    const cut = 0.0002 * Math.sqrt(3); // sqrt(sx^2 + sy^2 + sz^2) of the ITEM at scale 1; the holder's would be twice that
    // Along +x, tilted by angle a toward +z, crossing the item's plane z = 60 at x = 99. The ray misses the holder's own tiny quad (x 95.5 to 96.5).
    const at = (a: number) => s.so.pick(ray([89, 1.5, 60 - 10 * Math.tan(Math.asin(a))], [Math.cos(Math.asin(a)), 0, a]));
    expect(at(cut * 0.98)).toBeNull();
    expect(at(cut * 1.2)?.handle, 'between the item\'s cut and the holder\'s (2x): the item is hit').toBe(item);
    expect(at(cut * 1.9)?.handle).toBe(item);
  });

  it('retail rule 3, non-uniform scale (1, 2, 3): the cut is 0.0002 * sqrt(1 + 4 + 9), the Frobenius norm of the part matrix (retail\'s norm, applied to acgl2\'s model-space cosine; not identical to retail\'s rotated world direction)', () => {
    const s = scene();
    const q = gfxMesh(s, [{ sides: 1, y: 0 }]);
    defineOne(s, 0x02000090, 90, [q.mi]);
    const h = s.so.create({ setupId: 0x02000090 });
    expect(s.so.setPose(h, Float64Array.from([1, 0, 0, 0, 0, 2, 0, 0, 0, 0, 3, 0, 90, 1.5, 30, 1]))).toBe(true);
    drawFrame(s);
    // The NORM is retail's. What it multiplies is acgl2's cosine of the normalised MODEL-space direction; retail's own direction is the rotated WORLD direction times 1 / |scale|,
    // which is not model-space under a non-uniform scale, so for (1, 2, 3) the two cuts are the same order of magnitude, not equal. This pins acgl2's convention.
    const cut = 0.0002 * Math.sqrt(14); // 0.000748: the largest axis scale alone (3) would give 0.0006, the mean 0.0004, a unit-scale cut 0.000346
    // The quad's normal is local z. A LOCAL direction (cos a, 0, sin a) is the world direction (cos a, 0, 3 sin a) (z scaled by 3), and its cosine with the normal is sin a.
    const at = (a: number) => {
      const c = Math.cos(Math.asin(a)), wz = 3 * a, len = Math.hypot(c, wz);
      return s.so.pick(ray([80, 1.5, 30 - 10 * (wz / c)], [c / len, 0, wz / len]));
    };
    expect(at(cut * 0.98)).toBeNull();
    expect(at(cut * 1.02)?.handle).toBe(h);
  });

  it('allocates nothing per pick once warm (hits and misses over 20 objects); the probe sees an allocation when one is added', () => {
    const s = scene();
    const m = quadMesh(s, 1, true), m2 = quadMesh(s, 1, false);
    defineOne(s, 0x02000001, 10, [m]);
    defineOne(s, 0x02000002, 13, [m2]);
    for (let k = 0; k < 20; k++) place(s, k % 2 ? 0x02000001 : 0x02000002, 96 + (k % 5) * 0.2, 1.5, 30 + k * 4);
    drawFrame(s);
    const hitRay = ray(CAM), missRay = ray([CAM[0] + 40, CAM[1], CAM[2]]);
    expect(s.so.pick(hitRay)).not.toBeNull();
    expect(s.so.pick(missRay)).toBeNull();
    s.r.fake.setQuiet(true);
    try {
      // Three shapes, so a reading says where an allocation is: a ray beside every part (the sphere stage only), a ray through 20 parts, and both alternating.
      const shapes: Array<[string, () => void]> = [
        ['miss', () => { s.so.pick(missRay); }],
        ['hit', () => { s.so.pick(hitRay); }],
      ];
      let flip = false;
      shapes.push(['alternating', () => { flip = !flip; s.so.pick(flip ? hitRay : missRay); }]);
      for (const [name, once] of shapes) {
        const res = allocPerFrame(once, {});
        expect(res.dirty, `${name}: ${describeAlloc(res)}`).toBeLessThan(30);
        expect(Math.abs(res.bytesPerFrame), `${name}: ${describeAlloc(res)}`).toBeLessThan(1);
      }
      const once = shapes[2][1];
      expect(positiveControl().bytesPerFrame).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
      let sink: Float64Array | null = null;
      const leak = allocPerFrame(() => { once(); sink = new Float64Array(4); }, {});
      void sink;
      expect(leak.bytesPerFrame, describeAlloc(leak)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally {
      s.r.fake.setQuiet(false);
    }
  }, 180_000);
});
