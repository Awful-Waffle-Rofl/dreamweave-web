/**
 * Retail's fog, pinned for acgl2 (C4-fg; ported from the deleted verify-retail-fog-linear-range, whose subject was three's fog-chunk patch).
 *
 * VISUAL.fog-sky-tint-towns: RenderDeviceD3D::SetDefaultD3DStates @ 005a3800 programs D3D fixed-function vertex fog, FOGTABLEMODE (0x23) = NONE,
 * FOGVERTEXMODE (0x8c) = LINEAR, RANGEFOGENABLE (0x30) = TRUE. So the factor is LINEAR in the eye-to-vertex DISTANCE between the start and end of
 * the sky keyframe's fog, computed per vertex. acgl2's land, mesh, cell and particle programs do that in `vertexFog(range, w)` (shaders/common.ts),
 * fed `length(rel)` (the camera-relative position: the eye distance), not the view depth; the horizon ring fogs per fragment by the same range.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { GLSL_VERTEX_FOG } from '../packages/acgl2/src/shaders/common.js';

const DECOMP = 'reference/client-eol/decomp/acclient-decompiled.annotated.c';

/** The real shader expression: `float f = <cond> ? <expr> : 0.0;` out of GLSL_VERTEX_FOG, evaluated as JS (only clamp and max, which the shader uses). */
function shaderFactor(range: number, near: number, far: number): number {
  const m = GLSL_VERTEX_FOG.match(/float f = (.+?) \? (.+?) : 0\.0;/s);
  expect(m, 'the fog factor line').not.toBeNull();
  const expr = m![2]!.replace(/u_fogParams\.x/g, 'near').replace(/u_fogParams\.y/g, 'far');
  const clamp = (x: number, lo: number, hi: number): number => Math.min(Math.max(x, lo), hi);
  const max = Math.max;
  return new Function('clamp', 'max', 'range', 'near', 'far', `return ${expr};`)(clamp, max, range, near, far) as number;
}

describe('acgl2 fog is retail D3DFOG_LINEAR over the eye distance', () => {
  it('the factor is linear between start and end (Clear day group 150-2400 m) and clamps at both ends', () => {
    expect(shaderFactor(600, 150, 2400)).toBeCloseTo(0.2, 9);
    expect(shaderFactor(1800, 150, 2400)).toBeCloseTo(0.7333, 3);
    expect(shaderFactor(2000, 150, 2400)).toBeCloseTo(0.8222, 3);
    expect(shaderFactor(100, 150, 2400)).toBe(0);
    expect(shaderFactor(3000, 150, 2400)).toBe(1);
  });

  it('every world vertex program (land, mesh, cell, particle, sky) feeds it the eye distance length(rel), never the clip w (view depth)', () => {
    const progs = programSources({ partsPerRow: 256, surfacesPerRow: 512 });
    for (const n of ['land', 'mesh', 'cell']) {
      const vs = progs.find((p) => p.name === n)!.vertex;
      expect(vs, n).toContain('v_fog = vertexFog(length(rel), gl_Position.w);');
      expect(vs, n).not.toContain('vertexFog(gl_Position.w');
    }
    const sky = progs.find((p) => p.name === 'sky')!.vertex;
    expect(sky).toContain('float range = length(rel) * 4.0;');
    expect(sky).toContain('clamp((range - u_fogParams.x)');
    expect(sky).not.toContain('gl_Position.w * 4.0');
    const part = progs.find((p) => p.name === 'particle')!.vertex;
    expect(part).toContain('vertexFog(length(rel), gl_Position.w)');
    expect(part).not.toContain('vertexFog(gl_Position.w');
  });

  it('the factor argument is the range and the clip w only rides along for the screen-space interpolation', () => {
    expect(GLSL_VERTEX_FOG.replace(/\s+/g, ' ')).toContain('vec2 vertexFog(float range, float w)');
    expect(GLSL_VERTEX_FOG.replace(/\s+/g, ' ')).toContain('return vec2(f * w, w);');
  });

  it('the horizon ring fogs by the same range per fragment', () => {
    const fs = programSources({ partsPerRow: 256, surfacesPerRow: 512 }).find((p) => p.name === 'horizon')!.fragment;
    expect(fs).toContain('float d = length( v_rel - u_fogOrigin.xyz * u_fogOrigin.w );'); // from the character while the frame fogs per pixel (w = 1), else the eye's: x - 0.0 is x
  });
});

describe.skipIf(!existsSync(DECOMP))('retail fog state - decomp pins (needs reference/client-eol)', () => {
  it('SetDefaultD3DStates sets FOGTABLEMODE none, FOGVERTEXMODE linear, RANGEFOGENABLE', () => {
    const src = readFileSync(DECOMP, 'utf8');
    const start = src.indexOf('// ===== RenderDeviceD3D::SetDefaultD3DStates @ 005a3800 =====');
    expect(start).toBeGreaterThan(0);
    const body = src.slice(start, src.indexOf('// =====', start + 10));
    expect(body).toContain('(this->m_pDirect3DDevice,0x23,0)');
    expect(body).toContain('(this->m_pDirect3DDevice,0x8c,3)');
    expect(body).toContain('(this->m_pDirect3DDevice,0x30,1)');
  });
});
