/**
 * Enhanced passive grass (PoC), the `grass` program: the ground-height function against the terrain mesh, the shipped GLSL text evaluated against its JS twin, and the structure of the program.
 *
 * vitest never compiles GLSL for a real driver: the real compile is `tools/glsl-compile-check.ts` (provider acgl2 lists the grass program) and the fake GL links it in
 * tests/verify-acgl2-grass-pass.ts. What this file pins is the part that can be computed: where a blade stands (the exact terrain triangle, both splits), which tints the blades get, and that the
 * text uses the helpers the other programs use (so the colour path is the land program's, not a copy).
 */
import { describe, expect, it } from 'vitest';
import { LandblockMesh } from '../packages/world-geom/src/LandblockMesh.ts';
import { GRASS_TINTS, GRASS_TINT_DEFAULT, GLSL_GRASS_HEIGHT, GLSL_GRASS_SLOPE, GRASS_VERTS_PER_BLADE, grassFragment, grassTerrainHeight, grassTerrainSlope, grassVertex } from '../packages/acgl2/src/shaders/grass.js';
import { grassProgramSources } from '../packages/acgl2/src/shaders/index.js';
import { GRASS_BLOCK_FLOATS, GRASS_CELL_VEC4, GRASS_VTX_VEC4 } from '../packages/acgl2/src/grass/contract.js';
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
