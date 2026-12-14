/**
 * @ac/world-geom pickGeom (acgl2 M6 prep): the object pick without a scene graph - a ray against part bounding spheres and
 * GfxObj triangles, nearest wins, the UI-hidden rule and PickOcclusion's rules for the player's own model.
 *
 * The pinned values in tests/_harness/worldGeomPickGoldenValues.ts were recorded from the ORIGINAL three.js path
 * (ServerObjectManager.pickAtScreenPos, PickOcclusion; tools/wg-pick-golden-gen.ts at origin/main 0c4920c3), never by the code
 * under test. Per ray: the pick (guid and exact distance), the self hit with and without a target, the occluder rules, with the
 * player's model visible and hidden. Each ray is answered twice:
 *  - through the shipped three.js path (it now calls selfWinsPick / occluderNearer for PickOcclusion's decisions); the three.js
 *    raycast itself stays, so a pick is answered by three's Mesh.raycast as before;
 *  - through the pure functions, fed plain part records read off the same meshes (tests/_harness/worldGeomPickParts.ts).
 * Distances are compared as exact text (the same double), so the pure path is three's arithmetic bit for bit, not within a tolerance.
 *
 * Synthetic scene (always runs): boxes, tetrahedra, single and double sided quads, scaled and rotated roots, nested held copies
 * (known and unknown to the manager), a hidden object, UI-hidden objects and a UI-hidden held item, the player's own model,
 * about 1650 rays, including BackSide meshes, mirrored and skewed roots, degenerate triangles and geometry with a computed boundingBox. Real scene (needs the dats): 43 portal.dat Setups with held items, about 1600 rays.
 */
import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import {
  computePickSphere, nearestPartHit, occluderNearer, pickParts, rayPartDistance, rayPartFirstHitBuf, selfWinsPick,
  PICK_BACK_SIDE, PICK_DOUBLE_SIDE, PICK_FRONT_SIDE, type PickPart, type PickRay,
} from '@ac/world-geom/pickGeom.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { heapGrowthBytes, leastGrowth } from './_harness/heapGrowth.js';
import { buildRealScene, buildSyntheticScene, oldAnswerLine, raysFor, type PickScene } from './_harness/worldGeomPickScene.js';
import { ownAnswerLine, partsOfScene, pureAnswerLine } from './_harness/worldGeomPickParts.js';
import { ownFindUnderRay } from '../packages/renderer/src/world/PickOcclusion.js';
import { REAL_PICK_GOLDEN, SYNTH_PICK_GOLDEN, type PickSceneGolden } from './_harness/worldGeomPickGoldenValues.js';

function checkScene(scene: PickScene, golden: PickSceneGolden): void {
  const rays = raysFor(scene);
  expect(scene.objects.length).toBe(golden.objects);
  expect(rays.length).toBe(golden.rays);
  expect(Object.keys(golden.answers).length).toBe(rays.length * 2);
  const parts = partsOfScene(scene);
  const bad: string[] = [];
  let pureHits = 0;
  for (const visible of [true, false]) for (const c of rays) {
    const key = `${visible ? 'v' : 'h'} ${c.name}`;
    const want = golden.answers[key];
    scene.self.visible = visible;
    const three = oldAnswerLine(scene, c, visible);
    const pure = pureAnswerLine(parts, c, visible);
    if (three !== want) bad.push(`three ${key}: ${three} != ${want}`);
    if (pure !== want) bad.push(`pure  ${key}: ${pure} != ${want}`);
    if (!pure.startsWith('none')) pureHits++;
  }
  scene.self.visible = true;
  expect(bad.slice(0, 8)).toEqual([]);
  expect(pureHits).toBe(golden.picks);
  checkOwnFind(scene, golden, parts);
}

/**
 * C1b-3e-2: the own find as the host makes it now (acgl2's layer pick names the player or an item in its hand, ownFindUnderRay applies the retail rule) against the
 * `self:` field of the goldens, which the ORIGINAL three path produced (0c4920c3). One divergence is allowed and named: when the nearest drawn object under the ray is
 * UI-hidden and nearer than the player, the old path compared the player with "no object" (a UI-hidden nearest is nothing found) and found the player behind it;
 * the layer's nearest part IS that object, so the player behind it is not found (retail 004e5ad0: the nearest object found is nothing, it never falls through).
 */
function checkOwnFind(scene: PickScene, golden: PickSceneGolden, parts: ReturnType<typeof partsOfScene>): void {
  const SELF = 0x50000001;
  const rays = raysFor(scene);
  let agree = 0, selfFound = 0, diverged = 0;
  const unexplained: string[] = [];
  const holds = (g: number): boolean => parts.self.some((p) => p.id === g);
  for (const visible of [true, false]) for (const c of rays) {
    const key = `${visible ? 'v' : 'h'} ${c.name}`;
    const want = /self:(\S+)/.exec(golden.answers[key])![1];
    const { line, nearestObject } = ownAnswerLine(parts, c, visible, SELF, (own, vis, target) => ownFindUnderRay(own, SELF, vis, target, holds));
    const got = /self:(\S+)/.exec(line)![1];
    if (got === want) { agree++; if (got !== 'none') selfFound++; continue; }
    // the one allowed divergence: the golden found the player, the new path does not, and the nearest drawn object is UI-hidden and nearer than the player
    if (got === 'none' && want !== 'none' && nearestObject?.uiHidden && nearestObject.distance < Number(want)) { diverged++; continue; }
    unexplained.push(`${key}: ${got} != ${want}`);
  }
  expect(unexplained.slice(0, 8)).toEqual([]);
  expect(agree + diverged).toBe(rays.length * 2);
  expect(selfFound + diverged, 'positive control: the rays that reach the player').toBe(golden.selfHits);
}

describe('@ac/world-geom pick - synthetic scene vs the pre-extraction three.js pick', () => {
  const scene = buildSyntheticScene();

  it('every ray: the three.js path and the pure functions give the pinned answer, distance for distance', { timeout: 300000 }, () => {
    checkScene(scene, SYNTH_PICK_GOLDEN);
  });

  it('positive controls: the rays reach picks, held copies, UI-hidden nothing-found, the player rules and the occluder', () => {
    const lines = Object.entries(SYNTH_PICK_GOLDEN.answers).filter(([k]) => k.startsWith('v '));
    const picked = new Set<number>();
    for (const [, l] of lines) { const m = /^(\d+)@/.exec(l); if (m) picked.add(Number(m[1])); }
    expect(picked.size).toBeGreaterThanOrEqual(30);
    // The known held copies (the sword, the dart on it, the UI-hidden one's holder) resolve to the item.
    expect(picked.has(0x80000f01)).toBe(true);
    expect(lines.some(([, l]) => /alone:[0-9.e+-]+\/2147487521/.test(l))).toBe(true); // the player's own sword (0x80000f21)
    // The wider geometry: BackSide meshes, mirrored and skewed roots, degenerate triangles, boxed geometry are all found.
    for (let g = 0x80000300; g <= 0x80000306; g++) expect(picked.has(g), g.toString(16)).toBe(true);
    // UI-hidden objects are never returned.
    expect(picked.has(0x80000100 + 13)).toBe(false);
    expect(picked.has(0x80000100 + 14)).toBe(false);
    expect(picked.has(0x80000f11)).toBe(false);
    // A hidden root is never found; a ray through it finds whatever is behind.
    expect(picked.has(0x80000100 + 7)).toBe(false);
    expect(lines.filter(([, l]) => / occ:1/.test(l)).length).toBeGreaterThanOrEqual(10);
    expect(lines.filter(([, l]) => !/ self:none /.test(l)).length).toBeGreaterThanOrEqual(15);
    // The player's model hidden: no self hit anywhere.
    for (const [k, l] of Object.entries(SYNTH_PICK_GOLDEN.answers)) if (k.startsWith('h ')) expect(l, k).toMatch(/ self:none alone:none occ:00$/);
  });

  it('computePickSphere is three\'s computeBoundingSphere, bit for bit, on every mesh', () => {
    let n = 0;
    for (const p of partsOfScene(scene).objects) {
      const g = p.mesh.geometry;
      g.boundingSphere = null;
      g.computeBoundingSphere();
      const s = computePickSphere(p.positions);
      expect([s.x, s.y, s.z, s.r].map(String)).toEqual([g.boundingSphere!.center.x, g.boundingSphere!.center.y, g.boundingSphere!.center.z, g.boundingSphere!.radius].map(String));
      n++;
    }
    expect(n).toBeGreaterThan(40);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('@ac/world-geom pick - real Setups crowd vs the pre-extraction three.js pick', () => {
  it('every ray: the three.js path and the pure functions give the pinned answer, distance for distance', { timeout: 600000 }, () => {
    const scene = buildRealScene(openDat(DAT_PATHS.portal));
    expect(REAL_PICK_GOLDEN).not.toBeNull();
    checkScene(scene, REAL_PICK_GOLDEN!);
  });

  it('computePickSphere is three\'s computeBoundingSphere, bit for bit, on every real GfxObj mesh', { timeout: 300000 }, () => {
    const scene = buildRealScene(openDat(DAT_PATHS.portal));
    let n = 0;
    for (const p of partsOfScene(scene).objects) {
      const g = p.mesh.geometry;
      g.boundingSphere = null;
      g.computeBoundingSphere();
      const s = computePickSphere(p.positions);
      if (String(s.r) !== String(g.boundingSphere!.radius) || String(s.x) !== String(g.boundingSphere!.center.x)) throw new Error(`sphere differs on a real mesh`);
      n++;
    }
    expect(n).toBeGreaterThan(300);
  });
});

// ---------------------------------------------------------------- hand-built cases with literal answers

const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const ray = (ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, near = 0, far = Infinity): PickRay => ({ origin: { x: ox, y: oy, z: oz }, direction: { x: dx, y: dy, z: dz }, near, far });
/** A quad in the z = zAt plane, wound counter-clockwise seen from +z (its front faces +z). */
const quadPart = (id: number, zAt: number, side: number, extra: Partial<PickPart> = {}): PickPart => ({
  id, world: I, side, positions: new Float32Array([-1, -1, zAt, 1, -1, zAt, 1, 1, zAt, -1, 1, zAt]), indices: new Uint16Array([0, 1, 2, 0, 2, 3]), ...extra,
});

describe('@ac/world-geom pickGeom - literal cases', () => {
  const down = ray(0, 0, 10, 0, 0, -1);

  it('front-facing hit distance, culling by side', () => {
    expect(rayPartDistance(down, quadPart(1, 2, PICK_FRONT_SIDE))).toBe(8);
    expect(rayPartDistance(down, quadPart(1, 2, PICK_BACK_SIDE))).toBe(Infinity);
    expect(rayPartDistance(down, quadPart(1, 2, PICK_DOUBLE_SIDE))).toBe(8);
    const up = ray(0, 0, -10, 0, 0, 1);
    expect(rayPartDistance(up, quadPart(1, 2, PICK_FRONT_SIDE))).toBe(Infinity);
    expect(rayPartDistance(up, quadPart(1, 2, PICK_BACK_SIDE))).toBe(12);
    expect(rayPartDistance(up, quadPart(1, 2, PICK_DOUBLE_SIDE))).toBe(12);
  });

  it('a miss outside the triangles, and near / far bounds the distance', () => {
    expect(rayPartDistance(ray(3, 0, 10, 0, 0, -1), quadPart(1, 2, PICK_DOUBLE_SIDE))).toBe(Infinity);
    expect(rayPartDistance(ray(0, 0, 10, 0, 0, -1, 9, 20), quadPart(1, 2, PICK_DOUBLE_SIDE))).toBe(Infinity); // hit at 8 < near 9
    expect(rayPartDistance(ray(0, 0, 10, 0, 0, -1, 0, 7.5), quadPart(1, 2, PICK_DOUBLE_SIDE))).toBe(Infinity); // hit at 8 > far 7.5
    expect(rayPartDistance(ray(0, 0, 10, 0, 0, -1, 0, 8), quadPart(1, 2, PICK_DOUBLE_SIDE))).toBe(8);
  });

  it('the part matrix moves, scales and rotates the geometry (a world scale of 2 doubles the quad)', () => {
    const scaled = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 5, 1];
    expect(rayPartDistance(ray(1.5, 0, 10, 0, 0, -1), quadPart(1, 1, PICK_DOUBLE_SIDE, { world: scaled }))).toBe(3); // plane at z = 5 + 2
    expect(rayPartDistance(ray(2.5, 0, 10, 0, 0, -1), quadPart(1, 1, PICK_DOUBLE_SIDE, { world: scaled }))).toBe(Infinity);
  });

  it('the world bounding sphere grows by the LARGEST column scale (a ray that reaches the far end of a stretched part still hits)', () => {
    // A thin triangle in the x = 0 plane, local z -1..1, stretched 3x along z: its far end is at world z = 3.
    const tri = { id: 5, world: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 3, 0, 0, 0, 0, 1], side: PICK_DOUBLE_SIDE, positions: new Float32Array([0, -1, -1, 0, 1, -1, 0, 0, 1]), indices: null } satisfies PickPart;
    expect(rayPartDistance(ray(-10, 0, 2.5, 1, 0, 0), tri)).toBe(10);
    expect(rayPartDistance(ray(-10, 0, 3.5, 1, 0, 0), tri)).toBe(Infinity);
  });

  it('a non-indexed part reads consecutive triples', () => {
    const p: PickPart = { id: 4, world: I, side: PICK_DOUBLE_SIDE, positions: new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0]), indices: null };
    expect(rayPartDistance(ray(0, 0, 3, 0, 0, -1), p)).toBe(3);
  });

  it('a given sphere and box are used; a box the ray misses rejects a part whose triangles it would hit', () => {
    const p = quadPart(1, 2, PICK_DOUBLE_SIDE, { box: { min: { x: 5, y: 5, z: 5 }, max: { x: 6, y: 6, z: 6 } } });
    expect(rayPartDistance(down, p)).toBe(Infinity);
    const q = quadPart(1, 2, PICK_DOUBLE_SIDE, { sphere: { x: 0, y: 0, z: 2, r: 0.1 } });
    expect(rayPartDistance(down, q)).toBe(8);
    const r = quadPart(1, 2, PICK_DOUBLE_SIDE, { sphere: { x: 50, y: 0, z: 2, r: 0.1 } });
    expect(rayPartDistance(down, r)).toBe(Infinity);
    // The sphere is stored on the part when computed, as three stores it on the geometry.
    const s = quadPart(1, 2, PICK_DOUBLE_SIDE);
    rayPartDistance(down, s);
    expect(s.sphere).toEqual(computePickSphere(s.positions));
  });

  it('a ray that starts inside the bounding sphere is tested against the triangles', () => {
    const p = quadPart(1, 0, PICK_DOUBLE_SIDE);
    expect(rayPartDistance(ray(0, 0, 0.5, 0, 0, -1), p)).toBe(0.5);
  });

  it('nearest wins; the first part wins a tie; UI-hidden nearest is nothing found, not what is behind it', () => {
    const near = quadPart(10, 5, PICK_DOUBLE_SIDE), far = quadPart(20, 1, PICK_DOUBLE_SIDE), tie = quadPart(30, 5, PICK_DOUBLE_SIDE);
    expect(pickParts(down, [far, near])).toEqual({ id: 10, distance: 5, part: 1 });
    expect(pickParts(down, [tie, near])).toEqual({ id: 30, distance: 5, part: 0 });
    expect(pickParts(down, [near, tie])).toEqual({ id: 10, distance: 5, part: 0 });
    const hidden = quadPart(40, 6, PICK_DOUBLE_SIDE, { uiHidden: true });
    expect(pickParts(down, [far, hidden])).toBeNull();
    expect(nearestPartHit(down, [far, hidden])).toEqual({ id: 40, distance: 4, part: 1 });
    expect(pickParts(ray(9, 9, 10, 0, 0, -1), [far, near])).toBeNull();
    expect(pickParts(down, [])).toBeNull();
  });

  it('the player rules: the player wins with no target, or when strictly nearer; the occluder needs both hits and strictly nearer', () => {
    expect(selfWinsPick(5, undefined)).toBe(true);
    expect(selfWinsPick(5, 6)).toBe(true);
    expect(selfWinsPick(5, 5)).toBe(false);
    expect(selfWinsPick(5, 4)).toBe(false);
    expect(occluderNearer(5, 6)).toBe(true);
    expect(occluderNearer(5, 5)).toBe(false);
    expect(occluderNearer(undefined, 6)).toBe(false);
    expect(occluderNearer(5, undefined)).toBe(false);
  });

  it('a pick allocates nothing per part (positive control: a fresh record per call does)', () => {
    const parts = [quadPart(1, 2, PICK_DOUBLE_SIDE), quadPart(2, 4, PICK_FRONT_SIDE)];
    pickParts(down, parts); // the sphere is computed and stored on the first call
    const grew = leastGrowth(() => { rayPartDistance(down, parts[0]); }, 200000);
    const control = heapGrowthBytes(() => { (globalThis as { __sink?: unknown }).__sink = [quadPart(1, 2, PICK_DOUBLE_SIDE)]; }, 200000);
    expect(control).toBeGreaterThan(1_000_000);
    expect(grew).toBeLessThan(1_048_576);
  });

  it('the retail-rule part test (rayPartFirstHitBuf, A5.3b) allocates nothing per call either, its per-part grazing cut included', () => {
    const part = quadPart(1, 2, PICK_FRONT_SIDE);
    pickParts(down, [part]);
    const ray8 = Float64Array.from([0, 0, 10, 0, 0, -1, 0, Infinity]), out = new Float64Array(1), both = Uint8Array.from([1, 1]);
    rayPartFirstHitBuf(ray8, part, both, out);
    expect(out[0]).toBe(8);
    const grew = leastGrowth(() => { rayPartFirstHitBuf(ray8, part, both, out); }, 200000);
    expect(grew).toBeLessThan(1_048_576);
  });
});

// Kept so an unused-import check does not drop THREE: the harness needs three to build the scenes, and a plain Raycaster is the control below.
describe('control: three\'s own raycast of a hand-built quad gives the same distance', () => {
  it('quad at z = 2 from z = 10', () => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 2, 1, -1, 2, 1, 1, 2, -1, 1, 2]), 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    m.updateMatrixWorld(true);
    const rc = new THREE.Raycaster(new THREE.Vector3(0, 0, 10), new THREE.Vector3(0, 0, -1));
    expect(rc.intersectObject(m)[0].distance).toBe(rayPartDistance(ray(0, 0, 10, 0, 0, -1), quadPart(1, 2, PICK_DOUBLE_SIDE)));
  });
});
