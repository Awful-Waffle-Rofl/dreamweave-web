/**
 * Enhanced passive grass (PoC), the `grass` program: the ground-height function against the terrain mesh, the shipped GLSL text evaluated against its JS twin, and the structure of the program.
 *
 * vitest never compiles GLSL for a real driver: the real compile is `tools/glsl-compile-check.ts` (provider acgl2 lists the grass program) and the fake GL links it in
 * tests/verify-acgl2-grass-pass.ts. What this file pins is the part that can be computed: where a blade stands (the exact terrain triangle, both splits), which tints the blades get, and that the
 * text uses the helpers the other programs use (so the colour path is the land program's, not a copy).
 */
import { describe, expect, it } from 'vitest';
import { LandblockMesh } from '../packages/world-geom/src/LandblockMesh.ts';
import { GRASS_I, GRASS_ROOT_SHADE, GRASS_U, grassBilinear, grassRoadBare, GRASS_TINTS, GRASS_TINT_DEFAULT, GLSL_GRASS_HEIGHT, GLSL_GRASS_SLOPE, GRASS_VERTS_PER_BLADE, grassFragment, grassHash, grassHash2, grassPlacement, grassSlot, grassSlot2, grassTerrainHeight, grassTerrainSlope, grassU01, grassVertex } from '../packages/acgl2/src/shaders/grass.js';
import { grassProgramSources } from '../packages/acgl2/src/shaders/index.js';
import { GRASS_BLOCK_FLOATS, GRASS_CELL_VEC4, GRASS_DEFAULTS, GRASS_ROAD_CUTOFF, GRASS_VTX_VEC4, grassVtxIndex } from '../packages/acgl2/src/grass/contract.js';
import { GrassField } from '../packages/acgl2/src/grass/GrassField.js';
import { FakeSrc, block } from './_harness/grassFixtures.ts';
import { glslFunction } from './_harness/glslEval.ts';

/** A small deterministic generator (mulberry32) so the cases are the same on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

describe('the terrain height under a blade: the JS twin against the real terrain mesh', () => {
  // LandblockMesh.buildGeometry: x = col * 24, y = the height, z = row * 24; vertex (col, row) at col * 9 + row; the split of cell (c, r) is the block's PRNG choice.
  const ids = [0xa9b40000, 0x7e8d0000, 0x0f3a0000, 0xc1c20000, 0x20ff0000, 0x88220000].map((v) => (v | 0xffff) >>> 0);
  it('every point of every cell of six blocks lands on the triangle the mesh draws there (both splits occur), to float32 precision', () => {
    const rand = rng(7);
    let diag = 0, anti = 0, checked = 0;
    for (const id of ids) {
      const heights: number[] = [];
      for (let i = 0; i < 81; i++) heights.push(Math.floor(rand() * 200));
      const mesh = LandblockMesh.create({ heights, landblockId: id });
      const pos = mesh.geometry.positions, idx = mesh.geometry.indices;
      const hAt = (c: number, r: number): number => pos[(c * 9 + r) * 3 + 1];
      for (let c = 0; c < 8; c++) {
        for (let r = 0; r < 8; r++) {
          const split = LandblockMesh.getSplitDir(id, c, r);
          if (split) diag++; else anti++;
          for (let k = 0; k < 12; k++) {
            const fx = rand(), fz = rand();
            const x = (c + fx) * 24, z = (r + fz) * 24;
            // the mesh's own answer: the triangle (of the whole block) that contains the point, interpolated barycentrically
            let want: number | null = null;
            for (let t = 0; t < idx.length && want === null; t += 3) {
              const a = idx[t] * 3, b = idx[t + 1] * 3, d = idx[t + 2] * 3;
              const x0 = pos[a], z0 = pos[a + 2], x1 = pos[b], z1 = pos[b + 2], x2 = pos[d], z2 = pos[d + 2];
              const den = (z1 - z2) * (x0 - x2) + (x2 - x1) * (z0 - z2);
              const l0 = ((z1 - z2) * (x - x2) + (x2 - x1) * (z - z2)) / den, l1 = ((z2 - z0) * (x - x2) + (x0 - x2) * (z - z2)) / den, l2 = 1 - l0 - l1;
              if (l0 >= -1e-9 && l1 >= -1e-9 && l2 >= -1e-9) want = l0 * pos[a + 1] + l1 * pos[b + 1] + l2 * pos[d + 1];
            }
            expect(want).not.toBeNull();
            const got = grassTerrainHeight(hAt(c, r), hAt(c, r + 1), hAt(c + 1, r), hAt(c + 1, r + 1), split ? 1 : 0, fx, fz);
            expect(got, `block ${id.toString(16)} cell (${c}, ${r}) split ${split} at (${fx}, ${fz})`).toBeCloseTo(want!, 3);
            checked++;
          }
        }
      }
    }
    expect(diag).toBeGreaterThan(40); expect(anti).toBeGreaterThan(40); // both diagonals are really exercised
    expect(checked).toBe(6 * 64 * 12);
  });
  it('the two splits give different heights where the corners are not coplanar (so a swapped split bit cannot pass the test above)', () => {
    // corners: sw 0, nw 10, se 10, ne 0. The NW-SE diagonal joins the two high corners (a ridge at 10); the SW-NE diagonal joins the two low ones (0).
    expect(grassTerrainHeight(0, 10, 10, 0, 1, 0.5, 0.5)).toBeCloseTo(10, 12);
    expect(grassTerrainHeight(0, 10, 10, 0, 0, 0.5, 0.5)).toBeCloseTo(0, 12);
    // and at (0.25, 0.25): 0 + 0.25 * 10 + 0.25 * 10 = 5 inside sw-nw-se (NW-SE split), 0 + 0.25 * 10 + 0.25 * (0 - 10) = 0 on the SW-NE diagonal
    expect(grassTerrainHeight(0, 10, 10, 0, 1, 0.25, 0.25)).toBeCloseTo(5, 12);
    expect(grassTerrainHeight(0, 10, 10, 0, 0, 0.25, 0.25)).toBeCloseTo(0, 12);
  });
  it('the slope twin is the gradient of the height twin inside each triangle (finite difference), for both splits', () => {
    const rand = rng(11);
    for (let n = 0; n < 400; n++) {
      const h = [rand() * 50, rand() * 50, rand() * 50, rand() * 50] as const;
      const split = rand() < 0.5 ? 1 : 0;
      const fx = 0.05 + rand() * 0.9, fz = 0.05 + rand() * 0.9;
      const e = 1e-4;
      // stay inside the triangle: skip points within 2e on a diagonal
      if (Math.abs((split ? fx + fz - 1 : fz - fx)) < 3 * e) continue;
      const [sx, sz] = grassTerrainSlope(h[0], h[1], h[2], h[3], split, fx, fz);
      const dx = (grassTerrainHeight(h[0], h[1], h[2], h[3], split, fx + e, fz) - grassTerrainHeight(h[0], h[1], h[2], h[3], split, fx - e, fz)) / (2 * e);
      const dz = (grassTerrainHeight(h[0], h[1], h[2], h[3], split, fx, fz + e) - grassTerrainHeight(h[0], h[1], h[2], h[3], split, fx, fz - e)) / (2 * e);
      expect(sx).toBeCloseTo(dx, 5); expect(sz).toBeCloseTo(dz, 5);
    }
  });
});

describe('the shipped GLSL text, evaluated, against the JS twin', () => {
  const height = glslFunction(GLSL_GRASS_HEIGHT);
  const slope = glslFunction(GLSL_GRASS_SLOPE);
  it('grassTerrainHeight: 3000 random cells and points, both splits', () => {
    const rand = rng(3);
    for (let n = 0; n < 3000; n++) {
      const h = [rand() * 80 - 10, rand() * 80 - 10, rand() * 80 - 10, rand() * 80 - 10];
      const split = n % 2, fx = rand(), fz = rand();
      const got = height(h[0], h[1], h[2], h[3], split, [fx, fz]) as number;
      expect(got).toBeCloseTo(grassTerrainHeight(h[0], h[1], h[2], h[3], split, fx, fz), 9);
    }
  });
  it('grassTerrainSlope: the same', () => {
    const rand = rng(5);
    for (let n = 0; n < 1000; n++) {
      const h = [rand() * 80, rand() * 80, rand() * 80, rand() * 80];
      const split = n % 2, fx = rand(), fz = rand();
      const got = slope(h[0], h[1], h[2], h[3], split, [fx, fz]) as number[];
      const want = grassTerrainSlope(h[0], h[1], h[2], h[3], split, fx, fz);
      expect(got[0]).toBeCloseTo(want[0], 9); expect(got[1]).toBeCloseTo(want[1], 9);
    }
  });
  it('is the text the vertex shader contains (not a copy that could drift)', () => {
    const v = grassVertex();
    expect(v).toContain(GLSL_GRASS_HEIGHT);
    expect(v).toContain(GLSL_GRASS_SLOPE);
  });
});

describe('the program text', () => {
  const v = grassVertex(), f = grassFragment();
  const norm = (s: string): string => s.replace(/\s+/g, ' ');
  it('declares the Grass block with the contract sizes, and the loose uniforms GrassPass writes', () => {
    expect(norm(v)).toContain(`layout(std140) uniform Grass { vec4 g_vtx[${GRASS_VTX_VEC4}]; vec4 g_cell[${GRASS_CELL_VEC4}]; };`);
    expect(GRASS_BLOCK_FLOATS).toBe((81 + 64) * 4);
    expect(v).toContain('uniform ivec4 u_gI;');
    expect(v).toContain('uniform vec4 u_g[4];');
  });
  it('is attribute-less: no `in` declaration in the vertex stage, ids from gl_InstanceID and gl_VertexID, and the draw count the pass uses', () => {
    expect(v).not.toMatch(/^\s*(layout\([^)]*\)\s*)?in\s/m);
    expect(v).toContain('gl_InstanceID');
    expect(v).toContain('gl_VertexID');
    expect(GRASS_VERTS_PER_BLADE).toBe(7);
    expect(v).toContain('float(k >> 1) / 3.0'); // pairs 0..3: three pairs and the collapsed tip pair: 7 vertices of a strip
  });
  it('reuses the shared helpers instead of copying them: swayCore, vertexLight with the HDR ceiling, vertexFog, the retail colour path with the haze fog colour, and V4 bayer8', () => {
    expect(v).toContain('vec3 swayCore(float h, float height, float phase, float t)');
    expect(v).toContain('swayCore(t * bladeH, bladeH, phase, u_g[1].w)');
    expect(v).toContain('vec3 vertexLightD(vec3 n, float diffuse)');
    expect(v).toContain('clamp(sum, 0.0, u_look.y)'); // vertexLight('1.0', hemi, hdr): the land program's light
    expect(v).toContain('vec2 vertexFog(float range, float w)');
    expect(f).toContain('vec3 retailColorCeil(');
    expect(f).toContain('vec3 acFogColor()');
    expect(f).toContain('float bayer8( ivec2 p )');
    expect(norm(f)).toContain('bayer8(ivec2(gl_FragCoord.xy)) >= v_fade');
    expect(norm(f)).toContain('retailColorCeil(v_col, v_light, 0.0, v_fog, false, u_look.y)');
  });
  it('a point that draws nothing emits one position outside the clip volume, and every early reject uses it', () => {
    expect(v).toContain('gl_Position = vec4(2.0, 2.0, 2.0, 1.0);');
    expect((v.match(/emitNothing\(\); return;/g) ?? []).length).toBe(4); // radius, window, building cell, and road or the keep test
  });
  it('the tint chain carries every entry of the table and the default, so editing the table changes the shader', () => {
    for (const [t, c] of Object.entries(GRASS_TINTS)) expect(v).toMatch(new RegExp(`if \\(ty == ${t}\\) return vec3\\(${c.map((x) => String(x).replace('.', '\\.')).join(', ')}\\);`));
    expect(v).toContain(`return vec3(${GRASS_TINT_DEFAULT.join(', ')});`);
    // Lush is the darkest green and Marsh the most olive (blue above the others'): the look the design asks for
    expect(GRASS_TINTS[3][1]).toBeLessThan(GRASS_TINTS[1][1]);
    expect(GRASS_TINTS[4][2]).toBeGreaterThan(GRASS_TINTS[1][2]);
  });
  it('the program source list has the one `grass` program, vertex stage first, with a single main in each stage (the inline grade wraps the fragment)', () => {
    const list = grassProgramSources();
    expect(list.map((s) => s.name)).toEqual(['grass']);
    expect(list[0].vertex.startsWith('#version 300 es')).toBe(true);
    expect(list[0].fragment.startsWith('#version 300 es')).toBe(true);
    expect((list[0].fragment.match(/void main\(\)/g) ?? []).length).toBe(1);
    expect((list[0].vertex.match(/void main\(\)/g) ?? []).length).toBe(1);
  });
});

describe('the uniform slots: one table, pinned by number, shared by GrassPass.stage and the shader text', () => {
  it('the slot numbers are the documented layout (a swap of two of them on either side shows here, not only in a picture)', () => {
    expect({ ...GRASS_U }).toEqual({
      fracX: 0, fracZ: 1, spacing: 2, radius: 3, winX: 4, winZ: 5, camY: 6, time: 7, height: 8, width: 9, farDensity: 10, wind: 11, fade: 12,
    });
    expect({ ...GRASS_I }).toEqual({ tileX: 0, tileZ: 1, side: 2, half: 3 });
    expect(new Set(Object.values(GRASS_U)).size).toBe(Object.keys(GRASS_U).length); // no two meanings share a slot
    expect(grassSlot(GRASS_U.farDensity)).toBe('u_g[2].z');
    expect(grassSlot(GRASS_U.wind)).toBe('u_g[2].w');
    expect(grassSlot2(GRASS_U.fracX)).toBe('u_g[0].xy');
  });
  it('the vertex text reads every uniform by the documented position, written out here by hand (not through the table)', () => {
    const v = grassVertex();
    const has = (t: string): void => { expect(v, t).toContain(t); };
    has('float spacing = u_g[0].z, radius = u_g[0].w;');
    has('- u_g[0].xy) * spacing;'); // the camera fraction
    has('vec2 wl = rel - u_g[1].xy;'); // the window origin
    has('float thin = mix(1.0, u_g[2].z, dist / radius);'); // far density
    has('float bladeH = u_g[2].x *');
    has('float bladeW = u_g[2].y *');
    has('gy - u_g[1].z -'); // the camera height
    has('phase, u_g[1].w) * ('); // the clock into swayCore
    has('* u_g[2].w);'); // the wind gain
    has('radius * u_g[3].x,'); // the edge fade fraction
    has('int side = u_gI.z;'); has('- u_gI.w;'); has('gHash2(u_gI.xy + ivec2(di, dj))');
  });
  it('the far-density and wind reads are not each other (the swap this table exists to catch)', () => {
    const v = grassVertex();
    expect(v).not.toContain('mix(1.0, u_g[2].w');
    expect(v).not.toContain('* u_g[2].z);');
  });
});

describe('the integer hash: its JS twin against golden values and the shader text', () => {
  // Golden values computed with BigInt arithmetic (independent of the Math.imul twin) from the lowbias32 finaliser the shader declares.
  it('grassHash: golden values, including 0 -> 0', () => {
    expect([0, 1, 0xdeadbeef, 0xffffffff].map((x) => grassHash(x))).toEqual([0, 1753845952, 3861431939, 1734902346]);
  });
  it('grassHash2: golden values for tiles, including negative and far ones (the two components are not interchangeable)', () => {
    const t: Array<[number, number]> = [[0, 0], [1, 0], [0, 1], [-1, -1], [117647, 115196], [-5, 70000]];
    expect(t.map(([a, b]) => grassHash2(a, b))).toEqual([2703108842, 2163606836, 3123965055, 2345368123, 1489135810, 1156560726]);
    expect(grassHash2(1, 0)).not.toBe(grassHash2(0, 1));
  });
  it('grassU01 is the top 24 bits over 2^24: in [0, 1), exact', () => {
    expect(grassU01(0)).toBe(0); expect(grassU01(0xffffffff)).toBe(16777215 / 16777216);
    expect(grassU01(grassHash2(117647, 115196))).toBeCloseTo(0.34671640396118164, 12);
  });
  it('the shader declares the same finaliser the twin implements (constants and shifts)', () => {
    const v = grassVertex();
    for (const t of ['x ^= x >> 16u;', 'x *= 0x7feb352du;', 'x ^= x >> 15u;', 'x *= 0x846ca68bu;', 'uint(t.x) * 0x9e3779b1u + gHash(uint(t.y) ^ 0x85ebca6bu)', 'float(h >> 8) * (1.0 / 16777216.0)', 'u01(gHash(h0 ^ 0x68bc21ebu))']) expect(v, t).toContain(t);
  });
});

describe('the placement step: the JS twin', () => {
  const ints = [100, -40, 9, 4], uni = new Float32Array(16);
  uni[GRASS_U.fracX] = 0.25; uni[GRASS_U.fracZ] = 0.75; uni[GRASS_U.spacing] = 0.5;
  it('is (tile offset + jitter - camera fraction) * spacing, the jitter from the hash of the WORLD tile', () => {
    const out: [number, number] = [0, 0];
    grassPlacement(ints, uni, 2, -3, out);
    const h0 = grassHash2(102, -43);
    expect(out[0]).toBeCloseTo((2 + grassU01(h0) - 0.25) * 0.5, 12);
    expect(out[1]).toBeCloseTo((-3 + grassU01(grassHash((h0 ^ 0x68bc21eb) >>> 0)) - 0.75) * 0.5, 12);
  });
  it('the same world tile reached from two different camera tiles has the same jitter (the hash reads tile + offset, never the offset alone)', () => {
    const a: [number, number] = [0, 0], b: [number, number] = [0, 0];
    const u2 = new Float32Array(uni);
    grassPlacement([100, -40, 9, 4], u2, 3, 1, a);
    grassPlacement([101, -41, 9, 4], u2, 2, 2, b);
    // (jitter - fraction) in tiles is what is left once the whole-tile offset is taken off: the same here, so the jitter matched
    expect(a[0] / 0.5 - 3).toBeCloseTo(b[0] / 0.5 - 2, 12);
    expect(a[1] / 0.5 - 1).toBeCloseTo(b[1] / 0.5 - 2, 12);
  });
});

describe('the road: only the road surface is bare, the verge keeps its grass', () => {
  const GRASSLAND = 1, LUSH = 3;
  const byteOf = (type: number, road = 0): number => (type << 2) | road;
  // Block (5, 5), camera cell (43, 43): window origin vertex 40, so window column c is block column c. A road runs north-south through block column 2 (world x = 42 * 24): its vertices are LushGrass
  // with road bits (as the dat's 0xA9B3 road does), the verge beside them Grassland.
  function window(): GrassField {
    const src = new FakeSrc();
    src.put(5, 5, block(() => 0, (c) => (c === 2 ? byteOf(LUSH, 1) : byteOf(GRASSLAND))));
    const f = new GrassField();
    f.update(43 * 24, 43 * 24, src);
    return f;
  }
  const vo = (c: number, r: number): number => grassVtxIndex(c, r) * 4;
  it('the cutoff is a named tunable of 0.6, and the shader rejects above exactly that', () => {
    expect(GRASS_ROAD_CUTOFF).toBe(0.6);
    expect(grassVertex()).toContain('road > 0.6 ||');
    expect(grassRoadBare(0.61)).toBe(true); expect(grassRoadBare(0.6)).toBe(false); expect(grassRoadBare(0.35)).toBe(false);
  });
  it('a road vertex keeps the density of its own terrain type and carries the road flag', () => {
    const f = window();
    expect(Array.from(f.data.subarray(vo(2, 3), vo(2, 3) + 4))).toEqual([0, 1, 1, LUSH]);
    expect(Array.from(f.data.subarray(vo(1, 3), vo(1, 3) + 4))).toEqual([0, 1, 0, GRASSLAND]);
  });
  it('a point 12 m from the road vertex line keeps its grass (road weight 0.5, density 1); a point on the line is bare; the bare strip is about 9.6 m each side', () => {
    const f = window();
    // cell column 1 spans window columns 1..2: the road is its east edge (fx = 1); the cell east of it (column 2) has the road as its west edge (fx = 0).
    const at = (col: number, fx: number): { road: number; dens: number } => ({ road: grassBilinear(f.data, col, 3, fx, 0.5, 2), dens: grassBilinear(f.data, col, 3, fx, 0.5, 1) });
    const west12 = at(1, 12 / 24), east12 = at(2, 0.5); // 12 m west of the line (fx 0.5 of the west cell); 12 m east of it (fx 0.5 of the east cell)
    expect(west12.road).toBeCloseTo(0.5, 9); expect(west12.dens).toBeCloseTo(1, 9);
    expect(grassRoadBare(west12.road)).toBe(false);
    expect(east12.road).toBeCloseTo(0.5, 9); expect(grassRoadBare(east12.road)).toBe(false);
    const on = at(2, 0);
    expect(on.road).toBe(1); expect(grassRoadBare(on.road)).toBe(true);
    // 9 m off the line: weight 1 - 9 / 24 = 0.625, bare; 10 m: 0.583, kept
    expect(grassRoadBare(at(1, 15 / 24).road)).toBe(true);
    expect(grassRoadBare(at(1, 14 / 24).road)).toBe(false);
    // far side of the verge: no road weight at all
    expect(at(4, 0.5).road).toBe(0);
  });
});

describe('the blade colour: pulled toward the ground, subtle', () => {
  it('every tint is yellow-olive and low in saturation (green barely above red, saturation at most 0.55), and the default is one of them', () => {
    for (const [ty, c] of [...Object.entries(GRASS_TINTS), ['default', GRASS_TINT_DEFAULT] as const]) {
      const mx = Math.max(...c), mn = Math.min(...c);
      expect((mx - mn) / mx, `type ${ty} saturation`).toBeLessThanOrEqual(0.55);
      expect(c[1] - c[0], `type ${ty} green over red`).toBeLessThanOrEqual(0.1);
      expect(c[2], `type ${ty} blue`).toBeLessThan(c[0]);
    }
  });
  it('the root is only slightly darker than the tip (tip 1.0, root GRASS_ROOT_SHADE), and the shader uses that constant', () => {
    expect(GRASS_ROOT_SHADE).toBeGreaterThanOrEqual(0.7); expect(GRASS_ROOT_SHADE).toBeLessThan(1);
    expect(grassVertex()).toContain(`mix(${GRASS_ROOT_SHADE}, 1.0, t)`);
  });
});

describe('the default density', () => {
  it('is 16 per square metre: at the 50 m default radius a 0.25 m spacing, 401 points a side, 160801 instances, under the 262144 cap', () => {
    expect(GRASS_DEFAULTS.density).toBe(16);
    expect(GRASS_DEFAULTS.radiusM).toBe(50);
    expect(401 * 401).toBe(160801);
    expect(401 * 401).toBeLessThan(1 << 18);
  });
});
