/**
 * tools/gfx-smooth-survey.ts and its crease smoothing (tools/lib/smooth-normals.ts): a Phase 5 diagnostic only (the
 * client ships per-pixel lighting on the retail normals, per the owner's gate verdict). Synthetic, flat-authored
 * meshes (every face has its own vertices, normal = face normal) and the survey's pure helpers; the dat walk itself
 * is run by hand (see the tool header).
 */
import { describe, it, expect } from 'vitest';
import { authoredSplits, flatAuthoredShare, quantile, summarize, type SurveyRow } from '../tools/gfx-smooth-survey.ts';
import { smoothNormals, positionGroups, type SmoothInput } from '../tools/lib/smooth-normals.ts';

type V3 = [number, number, number];

/** Flat-authored mesh builder: each polygon gets its own vertices; front faces wind CCW about their normal. */
function flatMesh(polys: V3[][], opts: { doubleSided?: boolean[]; flipNormal?: boolean[] } = {}): SmoothInput {
  const pos: number[] = [], nor: number[] = [], idx: number[] = [], ds: boolean[] = [];
  polys.forEach((poly, pi) => {
    const [a, b, c] = poly;
    const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const l = Math.hypot(n[0], n[1], n[2]);
    n = n.map((x) => x / l);
    if (opts.flipNormal?.[pi]) n = n.map((x) => -x);
    const base = pos.length / 3;
    for (const p of poly) { pos.push(...p); nor.push(...n); }
    for (let i = 2; i < poly.length; i++) { idx.push(base, base + i - 1, base + i); ds.push(opts.doubleSided?.[pi] ?? false); }
  });
  return { positions: new Float32Array(pos), normals: new Float32Array(nor), indices: new Uint16Array(idx), doubleSided: ds };
}

/** A closed n-sided prism (radius 1, height 2) with caps, flat-authored. */
function prism(sides: number): SmoothInput {
  const ring = (y: number): V3[] => Array.from({ length: sides }, (_, i) => {
    const a = (i / sides) * Math.PI * 2;
    return [Math.cos(a), y, -Math.sin(a)] as V3;
  });
  const lo = ring(-1), hi = ring(1);
  const polys: V3[][] = [];
  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    polys.push([lo[i], lo[j], hi[j], hi[i]]);
  }
  polys.push([...hi]);
  polys.push([...lo].reverse());
  return flatMesh(polys);
}

const cube = (): SmoothInput => {
  const p = (x: number, y: number, z: number): V3 => [x, y, z];
  return flatMesh([
    [p(1, -1, 1), p(1, -1, -1), p(1, 1, -1), p(1, 1, 1)],
    [p(-1, -1, -1), p(-1, -1, 1), p(-1, 1, 1), p(-1, 1, -1)],
    [p(-1, 1, 1), p(1, 1, 1), p(1, 1, -1), p(-1, 1, -1)],
    [p(-1, -1, -1), p(1, -1, -1), p(1, -1, 1), p(-1, -1, 1)],
    [p(-1, -1, 1), p(1, -1, 1), p(1, 1, 1), p(-1, 1, 1)],
    [p(1, -1, -1), p(-1, -1, -1), p(-1, 1, -1), p(1, 1, -1)],
  ]);
};

const angleDeg = (a: Float32Array, b: Float32Array, i: number): number => {
  const d = a[i * 3] * b[i * 3] + a[i * 3 + 1] * b[i * 3 + 1] + a[i * 3 + 2] * b[i * 3 + 2];
  return Math.acos(Math.min(1, Math.max(-1, d))) * 180 / Math.PI;
};

const same = (a: Float32Array, b: Float32Array, i: number): boolean =>
  a[i * 3] === b[i * 3] && a[i * 3 + 1] === b[i * 3 + 1] && a[i * 3 + 2] === b[i * 3 + 2];

describe('smoothNormals', () => {
  it('keeps a cube crisp at every surveyed crease', () => {
    for (const crease of [45, 55, 65]) {
      const g = cube();
      const r = smoothNormals(g, crease);
      expect(r.moved).toBe(0);
      expect(r.boundary).toBe(0);
      expect(Array.from(r.normals)).toEqual(Array.from(g.normals));
    }
  });

  it('smooths an 8-sided prism at 55 and 65 but not at 30, and keeps its caps flat', () => {
    const g = prism(8);
    const r55 = smoothNormals(g, 55);
    const sideVerts = 8 * 4;
    expect(r55.moved).toBe(sideVerts);
    expect(r55.boundary).toBe(0);
    // A side vertex moves half the 45 degree corner, 22.5 degrees.
    for (let i = 0; i < sideVerts; i++) expect(angleDeg(r55.normals, g.normals, i)).toBeCloseTo(22.5, 3);
    // Cap vertices (after the sides) do not move: their neighbours are 90 degrees away.
    for (let i = sideVerts; i < g.positions.length / 3; i++) expect(same(r55.normals, g.normals, i)).toBe(true);
    expect(smoothNormals(g, 65).moved).toBe(sideVerts);
    expect(smoothNormals(g, 30).moved).toBe(0);
  });

  it('a smooth-authored prism (DAT normals already the face average, as AC authors them) does not move', () => {
    const g = prism(8);
    const sideVerts = 8 * 4;
    // Side vertex k of quad i sits on ring index i (k 0, 3) or i + 1 (k 1, 2): its smooth normal is radial.
    const smooth = new Float32Array(g.normals);
    for (let v = 0; v < sideVerts; v++) {
      const x = g.positions[v * 3], z = g.positions[v * 3 + 2];
      const l = Math.hypot(x, z);
      smooth[v * 3] = x / l; smooth[v * 3 + 1] = 0; smooth[v * 3 + 2] = z / l;
    }
    const r = smoothNormals({ ...g, normals: smooth }, 55);
    expect(r.moved).toBe(0);
  });

  it('never writes positions, normals or indices', () => {
    const g = prism(8);
    const pos = g.positions, nor = g.normals, idx = g.indices;
    const before = [Array.from(pos), Array.from(nor), Array.from(idx)];
    smoothNormals(g, 55);
    expect(g.positions).toBe(pos);
    expect(g.normals).toBe(nor);
    expect(g.indices).toBe(idx);
    expect([Array.from(pos), Array.from(nor), Array.from(idx)]).toEqual(before);
  });

  it('pins open-boundary vertices: an open tube does not move at all', () => {
    const g = prism(8);
    // Drop the two caps (the last two polygons: 6 triangles each).
    const tubeTris = 8 * 2;
    const open: SmoothInput = { ...g, indices: g.indices.slice(0, tubeTris * 3), doubleSided: g.doubleSided.slice(0, tubeTris) };
    const r = smoothNormals(open, 55);
    expect(r.moved).toBe(0);
    expect(r.boundary).toBe(8 * 4);
  });

  it('pins the vertices of a triangle that draws both faces', () => {
    const g = prism(8);
    const ds = g.doubleSided.map((_, t) => t < 2); // side quad 0 draws both faces
    const r = smoothNormals({ ...g, doubleSided: ds }, 55);
    for (let i = 0; i < 4; i++) expect(same(r.normals, g.normals, i)).toBe(true);
    expect(r.moved).toBe(8 * 4 - 4);
  });

  it('a negative copy (same winding, negated normals) is pinned and does not close the front surface', () => {
    // A two-quad hinge, plus a SidesType 2 style back copy of both quads.
    const hinge: V3[][] = [
      [[0, 0, 0], [1, 0, 0], [1, 0, -1], [0, 0, -1]],
      [[1, 0, 0], [1.7, 0.7, 0], [1.7, 0.7, -1], [1, 0, -1]],
    ];
    const g = flatMesh([...hinge, ...hinge], { flipNormal: [false, false, true, true] });
    const r = smoothNormals(g, 55);
    // The front is open on every rim edge, so every vertex is on the boundary: nothing moves.
    expect(r.moved).toBe(0);
    // Back-copy vertices (8..15) are pinned.
    for (let i = 8; i < 16; i++) expect(same(r.normals, g.normals, i)).toBe(true);
  });

  it('groups by position at 1e-4 m', () => {
    const p = new Float32Array([0, 0, 0, 0.00004, 0, 0, 0.0002, 0, 0]);
    const { group, count } = positionGroups(p);
    expect(count).toBe(2);
    expect(group[0]).toBe(group[1]);
    expect(group[2]).not.toBe(group[0]);
  });
});

describe('gfx-smooth-survey helpers', () => {
  it('quantile takes the nearest-rank value', () => {
    const v = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(quantile(v, 0.5)).toBe(5);
    expect(quantile(v, 0.99)).toBe(10);
    expect(quantile([], 0.5)).toBe(0);
  });

  it('flatAuthoredShare: 1 for a face-normal quad, 0 when the normals lean off the face', () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 1, 0, -1, 0, 0, -1]);
    const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
    expect(flatAuthoredShare({ positions, normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]), indices })).toBe(1);
    const l = Math.SQRT1_2;
    expect(flatAuthoredShare({ positions, normals: new Float32Array([l, l, 0, l, l, 0, l, l, 0, l, l, 0]), indices })).toBe(0);
  });

  it('summarize counts moved shares, skipped models and the middle-crease time', () => {
    const row = (id: number, vertices: number, moved: number[], ms: number): SurveyRow => ({
      id, vertices, triangles: 1, moved, boundary: 1, pinned: 2, flatShare: 0, movedFull: moved[1], splits: 0, minSplitDeg: 0, ms,
    });
    const s = summarize([row(1, 10, [0, 0, 0], 1), row(2, 30, [30, 15, 3], 3)], [45, 55, 65], 2, 0, 100);
    expect(s.vertices.total).toBe(40);
    expect(s.movedShare).toEqual([30 / 40, 15 / 40, 3 / 40]);
    expect(s.skipped).toEqual([1, 1, 1]);
    expect(s.mostlyMoved).toEqual([1, 1, 0]);
    expect(s.smoothMs.median).toBe(1);
    expect(s.smoothMs.p99).toBe(3);
    expect(s.boundaryVertices).toBe(2);
    expect(s.alreadySmooth).toBe(1);
  });

  it('authoredSplits: a hard edge (two unit normals at one position), never a zero-length normal or a SidesType 2 back copy', () => {
    const p = new Float32Array([0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 2, 0, 0, 2, 0, 0]);
    const hard = authoredSplits({ positions: p, normals: new Float32Array([0, 1, 0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]) });
    expect(hard).toEqual({ positions: 1, minDeg: 90 });
    // A zero normal next to a unit one (what a first sample misread as 90 degree splits), and a negated copy: neither counts.
    const none = authoredSplits({ positions: p, normals: new Float32Array([0, 1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 1, 0, 0, 1, 0]) });
    expect(none).toEqual({ positions: 0, minDeg: 0 });
  });
});
