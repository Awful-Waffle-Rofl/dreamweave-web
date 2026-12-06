/**
 * tools/lib/occlusion/raster.ts: the conservative CPU occlusion buffer of the occlusion-culling feasibility spike.
 * Every case builds clip-space triangles directly (helpers below), so nothing here depends on three.js or the world.
 *
 * Mutation proofs (restore by copy; see the PR): margin (BOX_MARGIN_NDC -> 0), pad (BOX_PAD_SAMPLES -> 0), conservative erase (centre-only),
 * farthest-depth rule (centre depth). Each has one case below that fails when only that rule is removed.
 */
import { describe, expect, it } from 'vitest';
import {
  BOX_MARGIN_NDC, OcclusionBuffer, boxOccluded, eraseClipTriangle, rasterClipTriangle, rasterizeMesh,
  type CullMode, type OccluderMesh,
} from '../tools/lib/occlusion/raster.ts';

const W = 64, H = 48;
const buf = (k = 1, track = false): OcclusionBuffer => new OcclusionBuffer(W, H, k, track);

/** A clip-space vertex at canvas pixel (px, py) with 1/w = iw (z = 0, always between the near and far planes). */
function cv(px: number, py: number, iw: number): [number, number, number, number] {
  const w = 1 / iw;
  const nx = (px / W) * 2 - 1, ny = 1 - (py / H) * 2;
  return [nx * w, ny * w, 0, w];
}
const tri = (a: number[], b: number[], c: number[]): Float64Array => Float64Array.from([...a, ...b, ...c]);

/** Counter-clockwise on screen with y down is a back face; this orders a rect's triangles so both are FRONT faces (clockwise on screen, y down). */
function quad(b: OcclusionBuffer, x0: number, y0: number, x1: number, y1: number, iw: number, cull: CullMode = 0): void {
  const a = cv(x0, y0, iw), bb = cv(x1, y0, iw), c = cv(x1, y1, iw), d = cv(x0, y1, iw);
  rasterClipTriangle(b, tri(a, bb, c), cull);
  rasterClipTriangle(b, tri(a, c, d), cull);
}

/** The box whose screen projection is exactly px [x0, x1] x [y0, y1] at 1/w = iw: mvp makes w = z, so a box at z = 1/iw. */
function boxAt(x0: number, y0: number, x1: number, y1: number, iw: number): { mvp: Float64Array; min: [number, number, number]; max: [number, number, number] } {
  const z = 1 / iw;
  const nx0 = (x0 / W) * 2 - 1, nx1 = (x1 / W) * 2 - 1, ny0 = 1 - (y1 / H) * 2, ny1 = 1 - (y0 / H) * 2;
  // clip = (x, y, *, z): x' = x / z. Local x = nx * z.
  const mvp = new Float64Array(16);
  mvp[0] = 1; mvp[5] = 1; mvp[10] = 1; mvp[11] = 1; // column-major: clip.w = z
  return { mvp, min: [nx0 * z, ny0 * z, z], max: [nx1 * z, ny1 * z, z] };
}
const occluded = (b: OcclusionBuffer, bx: ReturnType<typeof boxAt>): boolean => boxOccluded(b, bx.mvp, bx.min[0], bx.min[1], bx.min[2], bx.max[0], bx.max[1], bx.max[2]);

describe('raster: coverage', () => {
  for (const k of [1, 2]) {
    it(`two abutting quads are watertight at k=${k}: every sample hit exactly once, none twice (shared edge off and on a sample centre)`, () => {
      for (const seam of [20.37, 20.5, 21.0, 22.25]) {
        const b = buf(k, true);
        quad(b, 5.2, 6.1, seam, 30.8, 0.5);
        quad(b, seam, 6.1, 50.9, 30.8, 0.5);
        const hits = b.hits!;
        let covered = 0;
        for (let j = 0; j < b.sh; j++) {
          for (let i = 0; i < b.sw; i++) {
            const cx = (i + 0.5) * k, cy = (j + 0.5) * k;
            const inside = cx >= 5.2 && cx <= 50.9 && cy >= 6.1 && cy <= 30.8;
            const strictlyInside = cx > 5.2 && cx < 50.9 && cy > 6.1 && cy < 30.8;
            expect(hits[j * b.sw + i], `seam ${seam} sample ${i},${j}`).toBeLessThanOrEqual(1);
            if (strictlyInside) expect(hits[j * b.sw + i], `seam ${seam} sample ${i},${j} inside`).toBe(1);
            if (!inside) expect(hits[j * b.sw + i]).toBe(0);
            if (hits[j * b.sw + i] === 1) covered++;
          }
        }
        expect(covered).toBeGreaterThan(100);
      }
    });

    it(`a quad's diagonal leaves no gap and no double cover at k=${k}, through sample centres too`, () => {
      // The diagonal of a square with corners on sample centres passes through centres of the samples on it.
      const b = buf(k, true);
      const o = k * 0.5;
      quad(b, 10 + o, 8 + o, 34 + o, 32 + o, 0.5);
      let n = 0;
      for (let j = 0; j < b.sh; j++) for (let i = 0; i < b.sw; i++) {
        const cx = (i + 0.5) * k, cy = (j + 0.5) * k;
        const h = b.hits![j * b.sw + i];
        expect(h).toBeLessThanOrEqual(1);
        const inside = cx > 10 + o && cx < 34 + o && cy > 8 + o && cy < 32 + o;
        if (inside) expect(h, `sample ${i},${j}`).toBe(1);
        n += h;
      }
      expect(n).toBeGreaterThan(0);
    });
  }

  it('one triangle covers a sample centre on its top or left edge and not one on its bottom or right edge', () => {
    // Right triangle with a horizontal top edge at y = 10.5 and a vertical left edge at x = 10.5: the top-left rule owns both.
    const b = buf(1, true);
    rasterClipTriangle(b, tri(cv(10.5, 10.5, 0.5), cv(30.5, 10.5, 0.5), cv(10.5, 30.5, 0.5)), 0);
    expect(b.hits![10 * b.sw + 10]).toBe(1); // the corner sample sits on the top and the left edge
    expect(b.hits![10 * b.sw + 20]).toBe(1); // on the top edge
    expect(b.hits![20 * b.sw + 10]).toBe(1); // on the left edge
    expect(b.hits![15 * b.sw + 25]).toBe(0); // beyond the hypotenuse
  });

  it('face culling follows the winding: a front-face-only draw skips a back face, a back-face-only draw skips a front face', () => {
    // (10,10) -> (40,10) -> (10,40) is counter-clockwise on screen with y down = clockwise in NDC (y up) = a BACK face.
    const a = cv(10, 10, 0.5), bb = cv(40, 10, 0.5), c = cv(10, 40, 0.5);
    const frontOnly = buf(), backOnly = buf(), both = buf();
    rasterClipTriangle(frontOnly, tri(a, bb, c), 1);
    rasterClipTriangle(backOnly, tri(a, bb, c), 2);
    rasterClipTriangle(both, tri(a, bb, c), 0);
    expect(frontOnly.coveredCount()).toBe(0);
    expect(backOnly.coveredCount()).toBeGreaterThan(0);
    expect(both.coveredCount()).toBe(backOnly.coveredCount());
    const rev = buf(), revBack = buf();
    rasterClipTriangle(rev, tri(a, c, bb), 1); // reversed winding: a front face
    rasterClipTriangle(revBack, tri(a, c, bb), 2);
    expect(rev.coveredCount()).toBe(backOnly.coveredCount());
    expect(revBack.coveredCount()).toBe(0);
  });

  it('a mirrored camera (the game\'s CORE.18 world mirror) inverts which winding is the front face', () => {
    const a = cv(10, 10, 0.5), bb = cv(40, 10, 0.5), c = cv(10, 40, 0.5);
    const plain = buf(), mirrored = buf();
    mirrored.mirrored = true;
    rasterClipTriangle(plain, tri(a, bb, c), 2);
    rasterClipTriangle(mirrored, tri(a, bb, c), 2);
    expect(plain.coveredCount()).toBeGreaterThan(0); // back-only draw keeps a back face
    expect(mirrored.coveredCount()).toBe(0); // the same winding is a front face in the mirror
    const m2 = buf(); m2.mirrored = true;
    rasterClipTriangle(m2, tri(a, bb, c), 1);
    expect(m2.coveredCount()).toBe(plain.coveredCount());
  });

  it('stores the nearest occluder: a nearer quad overwrites a farther one, not the reverse', () => {
    const b = buf();
    quad(b, 10, 10, 30, 30, 0.2);
    quad(b, 10, 10, 30, 30, 0.6);
    quad(b, 10, 10, 30, 30, 0.3);
    expect(b.depth[20 * b.sw + 20]).toBeCloseTo(0.6, 5);
  });
});

describe('raster: clipping', () => {
  it('a triangle with a vertex behind the eye is clipped at the near plane: coverage is the visible part only', () => {
    // 90 degree vertical fov, aspect W/H, near 0.5, far 100; view space looks down -z.
    const near = 0.5, far = 100, fy = 1, fx = fy / (W / H);
    const proj = (x: number, y: number, z: number): number[] => [x * fx, y * fy, ((far + near) / (near - far)) * z + (2 * far * near) / (near - far), -z];
    // A: front-left, B: front-right, C: BEHIND the eye (z = +1) and above.
    const A = [-1, -1, -2], B = [1, -1, -2], C = [0, 1.5, 1];
    const b = buf(1, true);
    rasterClipTriangle(b, tri(proj(A[0], A[1], A[2]), proj(B[0], B[1], B[2]), proj(C[0], C[1], C[2])), 0);
    // Visible part: the triangle's intersection with z <= -near. Edges A-C and B-C cross z = -near at t = (-near - Az) / (Cz - Az).
    const t = (-near - A[2]) / (C[2] - A[2]);
    const P = [A[0] + (C[0] - A[0]) * t, A[1] + (C[1] - A[1]) * t, -near];
    const Q = [B[0] + (C[0] - B[0]) * t, B[1] + (C[1] - B[1]) * t, -near];
    const scr = (p: number[]): [number, number] => [((p[0] * fx) / -p[2] * 0.5 + 0.5) * W, (0.5 - ((p[1] * fy) / -p[2]) * 0.5) * H];
    const poly = [scr(A), scr(B), scr(Q), scr(P)];
    const inPoly = (x: number, y: number): boolean => {
      let s = 0;
      for (let i = 0; i < poly.length; i++) {
        const [x0, y0] = poly[i], [x1, y1] = poly[(i + 1) % poly.length];
        const e = (x1 - x0) * (y - y0) - (y1 - y0) * (x - x0);
        if (e !== 0) { if (s === 0) s = Math.sign(e); else if (Math.sign(e) !== s) return false; }
      }
      return true;
    };
    let covered = 0, expected = 0, wrong = 0;
    for (let j = 0; j < b.sh; j++) for (let i = 0; i < b.sw; i++) {
      const c = b.hits![j * b.sw + i] > 0, e = inPoly(i + 0.5, j + 0.5);
      if (c) covered++;
      if (e) expected++;
      if (c !== e) wrong++;
    }
    expect(covered).toBeGreaterThan(200);
    expect(wrong).toBeLessThanOrEqual(Math.ceil(expected * 0.02)); // only samples within rounding of the clipped edges may differ
    // and nothing from the wrapped (negative w) image: the top rows stay empty
    for (let i = 0; i < b.sw; i++) expect(b.hits![0 * b.sw + i]).toBe(0);
  });

  it('a triangle wholly behind the eye or wholly beyond the far plane covers nothing', () => {
    const b = buf();
    rasterClipTriangle(b, tri([0, 0, 0, -1], [1, 0, 0, -1], [0, 1, 0, -1]), 0);
    rasterClipTriangle(b, tri([0, 0, 2, 1], [0.5, 0, 2, 1], [0, 0.5, 2, 1]), 0); // z > w: past the far plane
    expect(b.coveredCount()).toBe(0);
  });

  it('a huge triangle reaching far outside the screen fills exactly the screen', () => {
    const b = buf(1, true);
    rasterClipTriangle(b, tri(cv(-5000, -5000, 0.5), cv(9000, -5000, 0.5), cv(-5000, 9000, 0.5)), 0);
    expect(b.coveredCount()).toBe(b.sw * b.sh);
  });
});

describe('raster: occludee test', () => {
  it('hides a box wholly behind a covering quad and keeps one in front of it', () => {
    const b = buf();
    quad(b, 0, 0, W, H, 0.5);
    expect(occluded(b, boxAt(20, 15, 40, 30, 0.2))).toBe(true);
    expect(occluded(b, boxAt(20, 15, 40, 30, 0.9))).toBe(false);
  });

  it('keeps a box when one sample of its padded box is uncovered', () => {
    const b = buf();
    quad(b, 0, 0, W, H, 0.5);
    b.depth[20 * b.sw + 30] = 0;
    expect(occluded(b, boxAt(20, 15, 40, 30, 0.2))).toBe(false);
    expect(occluded(b, boxAt(20, 25, 28, 30, 0.2))).toBe(true); // the hole is outside this box
  });

  it('a box corner at or behind the eye keeps the occludee, even under a full cover', () => {
    const b = buf();
    quad(b, 0, 0, W, H, 0.5);
    const bx = boxAt(20, 15, 40, 30, 0.2);
    expect(occluded(b, bx)).toBe(true);
    // Same box with its near z pushed behind the eye (w <= 0 at one corner).
    expect(boxOccluded(b, bx.mvp, bx.min[0], bx.min[1], -1, bx.max[0], bx.max[1], bx.max[2])).toBe(false);
    expect(boxOccluded(b, bx.mvp, bx.min[0], bx.min[1], 0, bx.max[0], bx.max[1], bx.max[2])).toBe(false); // w = 0 exactly
    expect(boxOccluded(b, bx.mvp, bx.min[0], bx.min[1], 5e-5, bx.max[0], bx.max[1], bx.max[2])).toBe(false); // w below W_EPS
  });

  it('a box wholly off screen is not culled by this test', () => {
    const b = buf();
    quad(b, 0, 0, W, H, 0.5);
    expect(occluded(b, boxAt(W + 20, 10, W + 30, 20, 0.2))).toBe(false);
  });

  it('MARGIN: the NDC margin pushes the box edge across a sample boundary (fails with BOX_MARGIN_NDC = 0)', () => {
    expect(BOX_MARGIN_NDC).toBeGreaterThan(0);
    const b = buf();
    quad(b, 20, 0, 50, H, 0.5);
    // Left edge at 21.5 px: the margin (0.02 NDC = 0.64 px) moves it to 20.86, the sample 20, and the pad to sample 19, which is uncovered.
    expect(occluded(b, boxAt(21.5, 15, 40, 30, 0.2))).toBe(false);
    // The same box well inside the cover is hidden.
    expect(occluded(b, boxAt(24, 15, 40, 30, 0.2))).toBe(true);
  });

  it('PAD: one extra sample around the box (fails with BOX_PAD_SAMPLES = 0)', () => {
    const b = buf();
    quad(b, 20, 0, 50, H, 0.5);
    // Left edge at 21.2 px: margin gives 20.56 (sample 20, covered); only the pad reaches sample 19.
    expect(occluded(b, boxAt(21.2, 15, 40, 30, 0.2))).toBe(false);
  });

  it('a tight margin at k=2 is also padded by whole samples', () => {
    const b = buf(2);
    quad(b, 20, 0, 50, H, 0.5);
    expect(occluded(b, boxAt(22.5, 15, 40, 30, 0.2))).toBe(false); // sample pad = 2 px each side
    expect(occluded(b, boxAt(27, 15, 40, 30, 0.2))).toBe(true);
  });

  it('FARTHEST DEPTH: a box behind the sample centre but in front of the footprint-farthest depth is kept (fails with the centre rule)', () => {
    // A surface that gets nearer by g (1/w) per pixel along x, covering the whole screen: d(x) = 0.5 + g * x.
    const b = buf();
    const g = 0.01;
    const d = (x: number): number => 0.5 + g * x;
    rasterClipTriangle(b, tri(cv(-10, -10, d(-10)), cv(200, -10, d(200)), cv(-10, 200, d(-10))), 0);
    // Stored at sample i is the farthest value over its pixel: d(i + 0.5) - g / 2.
    const probe = 40;
    const stored = b.depth[10 * b.sw + probe];
    expect(stored).toBeCloseTo(d(probe + 0.5) - g / 2, 5);
    const centre = d(probe + 0.5);
    const nearest = (stored + centre) / 2; // behind the centre value, in front of the farthest-in-footprint value
    expect(nearest).toBeGreaterThan(stored * (1 + 1e-5));
    expect(nearest).toBeLessThan(centre);
    // A box whose leftmost padded sample is `probe` and which spans a single sample otherwise: x0 = probe + 1 + margin + pad.
    const padPx = 0.02 * W * 0.5; // margin in pixels
    const x0 = probe + 1 + 0.4 + padPx; // floor(x0 - padPx) - 1 = probe
    const bx = boxAt(x0, 20, x0 + 0.2, 21, nearest);
    expect(Math.floor(x0 - padPx) - 1).toBe(probe);
    expect(occluded(b, bx)).toBe(false);
    // Sanity: the same box with its nearest 1/w behind the farthest value is hidden.
    expect(occluded(b, boxAt(x0, 20, x0 + 0.2, 21, stored * 0.9))).toBe(true);
  });
});

describe('raster: doorway punch erase', () => {
  const sliver = (x0: number, x1: number): Float64Array => tri(cv(x0, 10, 0.5), cv(x1, 10, 0.5), cv(x0, 40, 0.5));
  for (const k of [1, 2]) {
    it(`ERASE: a doorway polygon thinner than a sample, containing no sample centre, still opens every sample it touches at k=${k} (fails with centre-only erase)`, () => {
      const b = buf(k);
      quad(b, 0, 0, W, H, 0.5);
      // A thin triangle between x = 30.6 and 30.9 (k=1: no centre at x = 30.5 / 31.5; k=2: none at 31.0 / 33.0 within it).
      const t = tri(cv(30.6, 10, 0.5), cv(30.9, 10, 0.5), cv(30.6, 40, 0.5));
      eraseClipTriangle(b, t);
      const i = Math.floor(30.7 / k);
      expect(b.depth[(i === 0 ? 0 : 0) + 20 * b.sw + i]).toBe(0);
      expect(b.depth[20 * b.sw + i + 3]).toBeGreaterThan(0); // far from the doorway: still covered
      // A box behind the doorway, over the opening, is kept; one away from it is hidden.
      expect(occluded(b, boxAt(28, 15, 34, 20, 0.1))).toBe(false);
      expect(occluded(b, boxAt(4, 15, 12, 20, 0.1))).toBe(true);
    });
  }

  it('erase opens a whole polygon and shells drawn after it cover the opening again', () => {
    const b = buf();
    quad(b, 0, 0, W, H, 0.3); // terrain
    eraseClipTriangle(b, tri(cv(20, 10, 0.3), cv(40, 10, 0.3), cv(20, 40, 0.3)));
    eraseClipTriangle(b, tri(cv(40, 10, 0.3), cv(40, 40, 0.3), cv(20, 40, 0.3)));
    expect(occluded(b, boxAt(25, 15, 35, 35, 0.1))).toBe(false); // seen through the doorway
    quad(b, 18, 8, 42, 42, 0.5); // a door drawn after the punch
    expect(occluded(b, boxAt(25, 15, 35, 35, 0.1))).toBe(true);
  });

  it('erase of a polygon that straddles the near plane opens the part in front of the eye and nothing from the wrapped image', () => {
    const b = buf();
    quad(b, 0, 0, W, H, 0.5);
    const near = 0.5, far = 100, fy = 1, fx = fy / (W / H);
    const proj = (x: number, y: number, z: number): number[] => [x * fx, y * fy, ((far + near) / (near - far)) * z + (2 * far * near) / (near - far), -z];
    eraseClipTriangle(b, tri(proj(-1, -1, -2), proj(1, -1, -2), proj(0, 1.5, 1)));
    const n = b.coveredCount();
    expect(n).toBeLessThan(b.sw * b.sh);
    expect(n).toBeGreaterThan(0);
    expect(b.depth[0 * b.sw + 32]).toBeGreaterThan(0); // the top row stays covered
    expect(b.depth[30 * b.sw + 32]).toBe(0); // inside the visible part of the triangle
  });
});

describe('raster: meshes', () => {
  it('rasterizeMesh transforms world vertices with the matrix and honours the cull mode', () => {
    // Identity "view-projection" with w = 1: world xy are NDC.
    const vp = new Float64Array(16); vp[0] = 1; vp[5] = 1; vp[10] = 1; vp[15] = 1;
    const mesh: OccluderMesh = { tag: 't', pos: Float32Array.from([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), idx: Uint16Array.from([0, 1, 2, 0, 2, 3]), cull: 0 };
    const b = buf();
    expect(rasterizeMesh(b, mesh, vp)).toBe(2);
    expect(b.coveredCount()).toBe(b.sw * b.sh);
    // iw = 1 everywhere: depth 1
    expect(b.depth[5]).toBeCloseTo(1, 5);
  });
});
