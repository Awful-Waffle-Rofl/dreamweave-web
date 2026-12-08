/**
 * DreamWeave perf - portal views (packages/renderer/src/dreamweave/world/portalViews.ts): an opening as world half-spaces,
 * and the bound tests the doorway cull's planes stage runs (design: dw-web-r1-bh-design.md, "Conservative-bounds rule").
 *
 * The property: a bound the views SKIP never produces a pixel inside the PADDED opening. Checked against brute-force
 * sampling that shares no code with the module: random points of the bound are projected with three's own matrices and
 * tested against the opening in NDC (a rectangle: four comparisons; a triangle: whether any of 17 NDC points within the
 * margin of the sample lies on a ray that hits the triangle). A skipped bound with any sample inside fails. A
 * verdict that skips nothing would pass that property, so the cases also pin that skipping happens, and the targeted band
 * cases put a bound's whole image inside the margin ring, where flipping the margin's sign skips it. The mutations the PR
 * records (margin sign, triangle orientation, sphere radius term) each fail one of these.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { PortalViews, type ViewRect } from '../packages/renderer/src/dreamweave/world/portalViews.js';

const DELTA = 0.02;

/** Deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Cam { camera: THREE.PerspectiveCamera; e: number[]; eye: THREE.Vector3 }
function makeCam(r: () => number): Cam {
  const camera = new THREE.PerspectiveCamera(40 + r() * 60, 0.7 + r() * 1.3, 0.1, 1000);
  camera.position.set((r() - 0.5) * 40, (r() - 0.5) * 40, (r() - 0.5) * 40);
  camera.lookAt((r() - 0.5) * 40, (r() - 0.5) * 40, (r() - 0.5) * 40);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  const vp = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  return { camera, e: vp.elements.slice(), eye: camera.position.clone() };
}

/** A point at `dist` along the camera's ray through NDC (x, y). */
function atNdc(c: Cam, x: number, y: number, dist: number): THREE.Vector3 {
  const far = new THREE.Vector3(x, y, 0.5).unproject(c.camera);
  return c.eye.clone().add(far.sub(c.eye).normalize().multiplyScalar(dist));
}

/** NDC of a world point and its clip w. */
function project(c: Cam, p: THREE.Vector3): { x: number; y: number; w: number } {
  const e = c.e;
  const w = e[3] * p.x + e[7] * p.y + e[11] * p.z + e[15];
  return { x: (e[0] * p.x + e[4] * p.y + e[8] * p.z + e[12]) / w, y: (e[1] * p.x + e[5] * p.y + e[9] * p.z + e[13]) / w, w };
}

type Opening = { kind: 'rect'; r: ViewRect } | { kind: 'tri'; a: THREE.Vector3; b: THREE.Vector3; c: THREE.Vector3 };

const ray = new THREE.Ray();
const hit = new THREE.Vector3();
const DIRS = Array.from({ length: 16 }, (_, i) => [Math.cos((i * Math.PI) / 8), Math.sin((i * Math.PI) / 8)] as const);

/** Oracle: whether NDC point (x, y) is inside the opening grown by `pad` (the triangle: some point within pad of it is on a ray that hits it). */
function ndcInside(c: Cam, o: Opening, x: number, y: number, pad: number): boolean {
  if (o.kind === 'rect') return x >= o.r.x0 - pad && x <= o.r.x1 + pad && y >= o.r.y0 - pad && y <= o.r.y1 + pad;
  const hits = (qx: number, qy: number): boolean => {
    const far = new THREE.Vector3(qx, qy, 0.5).unproject(c.camera);
    ray.origin.copy(c.eye); ray.direction.copy(far.sub(c.eye).normalize());
    return ray.intersectTriangle(o.a, o.b, o.c, false, hit) !== null;
  };
  if (hits(x, y)) return true;
  if (pad <= 0) return false;
  const p = pad * 0.999;
  for (const [dx, dy] of DIRS) if (hits(x + dx * p, y + dy * p)) return true;
  return false;
}

interface Bound { kind: 'sphere' | 'box'; c: THREE.Vector3; r: number; q: THREE.Quaternion; h: THREE.Vector3 }
function randomBound(rand: () => number, c: Cam): Bound {
  // Near the camera's view (some behind the eye) at 1..40 m.
  const toward = rand() < 0.8;
  const centre = toward ? atNdc(c, (rand() - 0.5) * 3, (rand() - 0.5) * 3, 1 + rand() * 40) : c.eye.clone().add(new THREE.Vector3(rand() - 0.5, rand() - 0.5, rand() - 0.5).multiplyScalar(30));
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rand() * 6, rand() * 6, rand() * 6));
  const big = rand() < 0.15;
  const h = new THREE.Vector3(0.1 + rand() * (big ? 12 : 2), 0.1 + rand() * (big ? 12 : 2), 0.1 + rand() * (big ? 12 : 2));
  return rand() < 0.5 ? { kind: 'sphere', c: centre, r: 0.1 + rand() * (big ? 8 : 2), q, h } : { kind: 'box', c: centre, r: 0, q, h };
}
function corners(b: Bound): Float64Array {
  const out = new Float64Array(24);
  for (let i = 0; i < 8; i++) {
    const p = new THREE.Vector3(i & 1 ? b.h.x : -b.h.x, i & 2 ? b.h.y : -b.h.y, i & 4 ? b.h.z : -b.h.z).applyQuaternion(b.q).add(b.c);
    out[i * 3] = p.x; out[i * 3 + 1] = p.y; out[i * 3 + 2] = p.z;
  }
  return out;
}
function samplePoint(rand: () => number, b: Bound): THREE.Vector3 {
  if (b.kind === 'sphere') {
    for (;;) {
      const v = new THREE.Vector3(rand() * 2 - 1, rand() * 2 - 1, rand() * 2 - 1);
      if (v.lengthSq() <= 1) return v.multiplyScalar(b.r).add(b.c);
    }
  }
  return new THREE.Vector3((rand() * 2 - 1) * b.h.x, (rand() * 2 - 1) * b.h.y, (rand() * 2 - 1) * b.h.z).applyQuaternion(b.q).add(b.c);
}

function randomOpening(rand: () => number, c: Cam): Opening {
  if (rand() < 0.4) {
    const x0 = (rand() - 0.5) * 1.6, y0 = (rand() - 0.5) * 1.6;
    return { kind: 'rect', r: { x0, y0, x1: x0 + 0.03 + rand() * 0.8, y1: y0 + 0.03 + rand() * 0.8 } };
  }
  // A triangle: sometimes a doorway-sized one at depth, sometimes big and close (crossing the eye plane).
  const near = rand() < 0.25;
  const centre = near ? c.eye.clone().add(new THREE.Vector3(rand() - 0.5, rand() - 0.5, rand() - 0.5).multiplyScalar(6)) : atNdc(c, (rand() - 0.5) * 1.2, (rand() - 0.5) * 1.2, 3 + rand() * 30);
  const s = near ? 6 : 0.5 + rand() * 4;
  const v = (): THREE.Vector3 => centre.clone().add(new THREE.Vector3(rand() - 0.5, rand() - 0.5, rand() - 0.5).multiplyScalar(s * 2));
  return { kind: 'tri', a: v(), b: v(), c: v() };
}

function addOpening(views: PortalViews, c: Cam, o: Opening, delta: number): number {
  if (o.kind === 'rect') return views.addRect(c.e, o.r, delta);
  return views.addTriangle(c.e, [o.a.x, o.a.y, o.a.z, o.b.x, o.b.y, o.b.z, o.c.x, o.c.y, o.c.z], 0, delta);
}

function skipped(views: PortalViews, id: number, b: Bound): boolean {
  return b.kind === 'sphere' ? views.sphereOutside(id, b.c.x, b.c.y, b.c.z, b.r) : views.cornersOutside(id, corners(b), 8);
}

describe('portalViews: property against brute-force sampling', () => {
  it('a skipped bound never has a sampled pixel inside the padded opening (random cameras, rectangles and triangles, spheres and boxes, in front of and behind the eye)', () => {
    const rand = rng(20261207);
    let skippedPairs = 0, keptPairs = 0, behindSkipped = 0, sampledChecks = 0;
    const views = new PortalViews();
    for (let s = 0; s < 400; s++) {
      const c = makeCam(rand);
      views.clear();
      const openings: Opening[] = [];
      for (let k = 0; k < 4; k++) openings.push(randomOpening(rand, c));
      const ids = openings.map((o) => addOpening(views, c, o, DELTA));
      for (let bi = 0; bi < 12; bi++) {
        const b = randomBound(rand, c);
        for (let k = 0; k < openings.length; k++) {
          if (ids[k] < 0) continue; // a triangle with no part in front of the eye has no image: nothing to test
          if (!skipped(views, ids[k], b)) { keptPairs++; continue; }
          skippedPairs++;
          const cs = corners(b);
          let anyBehind = false;
          for (let i = 0; i < 8; i++) if (project(c, new THREE.Vector3(cs[i * 3], cs[i * 3 + 1], cs[i * 3 + 2])).w <= 1e-4) anyBehind = true;
          if (anyBehind || (b.kind === 'sphere' && project(c, b.c).w <= b.r * 2)) behindSkipped++;
          for (let n = 0; n < 150; n++) {
            const p = samplePoint(rand, b);
            const q = project(c, p);
            if (!(q.w > 1e-9)) continue; // never rasterises
            sampledChecks++;
            // Inside the PADDED opening: a skipped bound must not have this pixel.
            if (ndcInside(c, openings[k], q.x, q.y, DELTA * 0.999)) {
              throw new Error(`skipped ${b.kind} has a sample at NDC (${q.x.toFixed(4)}, ${q.y.toFixed(4)}) inside the padded ${openings[k].kind} opening (scene ${s}, bound ${bi}, opening ${k})`);
            }
          }
        }
      }
    }
    // Not vacuous: plenty of skips, plenty of keeps, some of the skips resolved a bound that reaches the eye plane.
    expect(skippedPairs).toBeGreaterThan(1000);
    expect(keptPairs).toBeGreaterThan(1000);
    expect(behindSkipped).toBeGreaterThan(50);
    expect(sampledChecks).toBeGreaterThan(100000);
  });

  it('the unpadded opening too: no sampled pixel of a skipped bound lies inside the opening itself (delta 0)', () => {
    const rand = rng(77);
    const views = new PortalViews();
    let skippedPairs = 0;
    for (let s = 0; s < 150; s++) {
      const c = makeCam(rand);
      views.clear();
      const o = randomOpening(rand, c);
      const id = addOpening(views, c, o, 0);
      if (id < 0) continue;
      for (let bi = 0; bi < 20; bi++) {
        const b = randomBound(rand, c);
        if (!skipped(views, id, b)) continue;
        skippedPairs++;
        for (let n = 0; n < 150; n++) {
          const q = project(c, samplePoint(rand, b));
          if (!(q.w > 1e-9)) continue;
          if (ndcInside(c, o, q.x, q.y, 0)) throw new Error(`skipped bound has a sample inside the unpadded ${o.kind} (scene ${s})`);
        }
      }
    }
    expect(skippedPairs).toBeGreaterThan(200);
  });

  it('the margin ring: a bound whose whole image lies within delta outside the opening is KEPT (flipping the margin sign skips it)', () => {
    const rand = rng(9);
    const views = new PortalViews();
    let rings = 0;
    for (let s = 0; s < 120; s++) {
      const c = makeCam(rand);
      views.clear();
      // A rectangle: a tiny sphere half a margin outside each side.
      const x0 = -0.2, x1 = 0.25, y0 = -0.15, y1 = 0.3;
      const rid = views.addRect(c.e, { x0, y0, x1, y1 }, DELTA);
      const ring: Array<[number, number]> = [[x1 + DELTA / 2, 0], [x0 - DELTA / 2, 0.05], [0, y1 + DELTA / 2], [0.1, y0 - DELTA / 2]];
      for (const [x, y] of ring) {
        const dist = 2 + rand() * 30;
        const ctr = atNdc(c, x, y, dist);
        expect(views.sphereOutside(rid, ctr.x, ctr.y, ctr.z, dist * 0.0005)).toBe(false);
        rings++;
      }
      // A triangle: a tiny sphere half a margin outside the middle of each edge, in NDC (the three vertices in front of the eye).
      const a = atNdc(c, -0.3, -0.25, 10 + rand() * 10), b = atNdc(c, 0.35, -0.2, 10 + rand() * 10), t = atNdc(c, 0.0, 0.4, 10 + rand() * 10);
      const tid = views.addTriangle(c.e, [a.x, a.y, a.z, b.x, b.y, b.z, t.x, t.y, t.z], 0, DELTA);
      const pa = project(c, a), pb = project(c, b), pt = project(c, t);
      const edges: Array<[typeof pa, typeof pa, typeof pa]> = [[pa, pb, pt], [pb, pt, pa], [pt, pa, pb]];
      for (const [p, q, third] of edges) {
        const mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2;
        let nx = -(q.y - p.y), ny = q.x - p.x;
        const len = Math.hypot(nx, ny); nx /= len; ny /= len;
        if (nx * (third.x - mx) + ny * (third.y - my) > 0) { nx = -nx; ny = -ny; }
        const dist = 12;
        const ctr = atNdc(c, mx + nx * DELTA / 2, my + ny * DELTA / 2, dist);
        expect(views.sphereOutside(tid, ctr.x, ctr.y, ctr.z, dist * 0.0005)).toBe(false);
        rings++;
      }
    }
    expect(rings).toBe(120 * 7);
  });

  it('past the margin the same bounds ARE skipped (the ring cases are not trivially kept): a sphere 3 margins outside every side', () => {
    const rand = rng(10);
    const views = new PortalViews();
    for (let s = 0; s < 60; s++) {
      const c = makeCam(rand);
      views.clear();
      const rid = views.addRect(c.e, { x0: -0.2, y0: -0.15, x1: 0.25, y1: 0.3 }, DELTA);
      for (const [x, y] of [[0.25 + 3 * DELTA, 0], [-0.2 - 3 * DELTA, 0.05], [0, 0.3 + 3 * DELTA], [0.1, -0.15 - 3 * DELTA]] as const) {
        const dist = 2 + rand() * 30;
        const ctr = atNdc(c, x, y, dist);
        expect(views.sphereOutside(rid, ctr.x, ctr.y, ctr.z, dist * 0.0005)).toBe(true);
      }
    }
  });
});

describe('portalViews: cases', () => {
  // Camera at the origin looking down -Z, 90 degree fov, aspect 1: at depth d a point (x, y) is at NDC (x/d, y/d).
  const cam = (): Cam => {
    const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 1000);
    camera.updateMatrixWorld(true);
    const vp = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    return { camera, e: vp.elements.slice(), eye: new THREE.Vector3() };
  };
  const DOOR: ViewRect = { x0: -0.1, y0: -0.2, x1: 0.1, y1: 0.2 };

  it('a box stretched behind the eye is skipped when it lies outside the doorway (today\'s corner rectangle cannot bound it)', () => {
    const c = cam();
    const v = new PortalViews();
    const id = v.addRect(c.e, DOOR, DELTA);
    // x in [5, 7], y in [-1, 1], z from -10 to +1 (behind the eye): its rectangle is unbounded.
    const box = new Float64Array([5, -1, -10, 7, -1, -10, 5, 1, -10, 7, 1, -10, 5, -1, 1, 7, -1, 1, 5, 1, 1, 7, 1, 1]);
    expect(v.cornersOutside(id, box, 8)).toBe(true);
    // The same box over the doorway (x in [-1, 1]) is kept.
    const over = new Float64Array([-1, -1, -10, 1, -1, -10, -1, 1, -10, 1, 1, -10, -1, -1, 1, 1, -1, 1, -1, 1, 1, 1, 1, 1]);
    expect(v.cornersOutside(id, over, 8)).toBe(false);
  });

  it('a sphere around the eye is kept by every opening (it reaches every pixel)', () => {
    const c = cam();
    const v = new PortalViews();
    const id = v.addRect(c.e, DOOR, DELTA);
    expect(v.sphereOutside(id, 0, 0, 0, 0.5)).toBe(false);
    expect(v.sphereOutside(id, 0.2, 0.1, 0.3, 1)).toBe(false);
  });

  it('a set skips a bound only when it is outside EVERY opening: inside one is enough to keep; an empty set skips; an opening with no half-space never lets a bound go', () => {
    const c = cam();
    const v = new PortalViews();
    const a = v.addRect(c.e, DOOR, DELTA);
    const b = v.addRect(c.e, { x0: 0.5, y0: -0.2, x1: 0.7, y1: 0.2 }, DELTA);
    const sphere = (x: number): [number, number, number, number] => [x, 0, -10, 0.1];
    expect(v.sphereOutsideAll([a, b], 2, ...sphere(0))).toBe(false); // over a
    expect(v.sphereOutsideAll([a, b], 2, ...sphere(6))).toBe(false); // over b
    expect(v.sphereOutsideAll([a, b], 2, ...sphere(3))).toBe(true); // over neither
    expect(v.sphereOutsideAll([], 0, ...sphere(0))).toBe(true); // nothing is visible
    const none = v.addRect(c.e, { x0: NaN, y0: NaN, x1: NaN, y1: NaN }, DELTA);
    expect(v.planeCount(none)).toBe(0);
    expect(v.sphereOutsideAll([a, none], 2, ...sphere(3))).toBe(false);
  });

  it('a triangle has three half-spaces, a rectangle four, and the triangle opening is tighter than its bounding rectangle', () => {
    const c = cam();
    const v = new PortalViews();
    // The doorway's lower-left half at depth 10: NDC (-0.1,-0.2), (0.1,-0.2), (-0.1,0.2).
    const t = v.addTriangle(c.e, [-1, -2, -10, 1, -2, -10, -1, 2, -10], 0, DELTA);
    const r = v.addRect(c.e, DOOR, DELTA);
    expect(v.planeCount(t)).toBe(3);
    expect(v.planeCount(r)).toBe(4);
    // The upper-right corner of the bounding rectangle, 0.14 NDC from the hypotenuse: the triangle skips it, the rectangle keeps it.
    expect(v.sphereOutside(t, 0.8, 1.6, -10, 0.1)).toBe(true);
    expect(v.sphereOutside(r, 0.8, 1.6, -10, 0.1)).toBe(false);
  });

  it('a triangle with no part in front of the eye has no image (-1, nothing added); one crossing the eye plane is bounded without a cut', () => {
    const c = cam();
    const v = new PortalViews();
    expect(v.addTriangle(c.e, [-1, -1, 5, 1, -1, 5, 0, 1, 6], 0, DELTA)).toBe(-1);
    expect(v.openings).toBe(0);
    // Crosses the eye plane: one vertex at z = +3 (behind the eye).
    const id = v.addTriangle(c.e, [-1, -1, -5, 1, -1, -5, 0, 1, 3], 0, DELTA);
    expect(id).toBeGreaterThanOrEqual(0);
    expect(v.planeCount(id)).toBe(3);
    // Straight ahead, between the near edge and the apex: kept. Far off to the side at depth: skipped.
    expect(v.sphereOutside(id, 0, -0.5, -4, 0.05)).toBe(false);
    expect(v.sphereOutside(id, 40, 0, -10, 0.05)).toBe(true);
  });

  it('a triangle seen exactly edge-on falls back to the bounding rectangle of its part in front: a bound over the line is kept, one off it by more than the margin is skipped', () => {
    const c = cam();
    const v = new PortalViews();
    // In the plane x = 0, which holds the eye: it projects onto NDC x = 0 (a doorway seen edge-on).
    const id = v.addTriangle(c.e, [0, -1, -9, 0, 1, -9, 0, 1, -11], 0, DELTA);
    expect(id).toBeGreaterThanOrEqual(0);
    expect(v.planeCount(id)).toBe(4);
    expect(v.sphereOutside(id, 0.01, 0.05, -10, 0.001)).toBe(false);
    expect(v.sphereOutside(id, 0.5, 0.05, -10, 0.001)).toBe(true);
  });

  it('margin and bound size are honoured: a sphere whose radius reaches into the opening is kept, a smaller one beside it is skipped', () => {
    const c = cam();
    const v = new PortalViews();
    const id = v.addRect(c.e, DOOR, DELTA);
    // Centre at NDC x 0.3 (3 m at depth 10): the padded edge is at 0.12 (1.2 m). Gap 1.8 m.
    expect(v.sphereOutside(id, 3, 0, -10, 1.7)).toBe(true);
    expect(v.sphereOutside(id, 3, 0, -10, 1.9)).toBe(false);
  });

  it('the pools survive clear(): a second set of openings after a clear answers as a fresh view', () => {
    const c = cam();
    const v = new PortalViews();
    for (let i = 0; i < 100; i++) v.addRect(c.e, DOOR, DELTA); // grows the pool past its first size
    expect(v.openings).toBe(100);
    v.clear();
    expect(v.openings).toBe(0);
    const id = v.addRect(c.e, DOOR, DELTA);
    expect(id).toBe(0);
    expect(v.sphereOutside(id, 5, 0, -10, 0.1)).toBe(true);
    expect(v.sphereOutside(id, 0, 0, -10, 0.1)).toBe(false);
  });
});
