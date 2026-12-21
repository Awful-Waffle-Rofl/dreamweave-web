/**
 * glsl-compile-check provider `acgl2`: the raw GLSL ES 3.00 programs packages/acgl2 compiles itself (no three.js in the path).
 * Variants: the full family with the gl_DrawID programs (WEBGL_multi_draw; the page enables the extension before compiling),
 * and a narrow-device build (16 parts per row, 32 surfaces per row) proving the limits-derived constants still compile.
 */
import { GRASS_ALL_PROGRAMS, grassProgramSources, programSources, waterLevel2ProgramSources, waterProgramSources, type ShaderParams } from '../../packages/acgl2/src/shaders/index.js';
import type { GlslProgram, GlslProgramProvider } from './glsl-check.ts';

const VARIANTS: ReadonlyArray<{ id: string; params: ShaderParams }> = [
  { id: 'full', params: { partsPerRow: 256, surfacesPerRow: 512, multiDraw: true } },
  { id: 'narrow', params: { partsPerRow: 16, surfacesPerRow: 32, multiDraw: false } },
];

export function acgl2Programs(): GlslProgram[] {
  const out: GlslProgram[] = [];
  for (const v of VARIANTS) {
    // landWater (Enhanced water level 1) is compiled by the core in a ProgramSet of its own, so it is not part of programSources; a compile error in it would only show as a silent fall back to plain land.
    // landWater2 (Enhanced water level 2, E12) likewise: its own ProgramSet, so a compile error would only show as the level 1 water.
    // grass (Enhanced passive grass PoC) likewise: its own ProgramSet, so a compile error would only show as no grass (and one console.warn).
    for (const s of [...programSources(v.params), ...waterProgramSources(v.params), ...waterLevel2ProgramSources(v.params), ...grassProgramSources(GRASS_ALL_PROGRAMS)]) out.push({ name: `acgl2/${v.id}/${s.name}`, vertex: s.vertex, fragment: s.fragment });
    // the grass programs WITH the sun-shadow receiver (GrassInput.receiveShadow): a vertex-stage sampler2DShadow tap; a compile error would only show as no grass on High
    for (const s of grassProgramSources(GRASS_ALL_PROGRAMS, true)) out.push({ name: `acgl2/${v.id}/${s.name}+receive`, vertex: s.vertex, fragment: s.fragment });
  }
  return out;
}

export const ACGL2_PROVIDER: GlslProgramProvider = {
  id: 'acgl2',
  description: 'acgl2 raw GL core: land, landWater, landWater2, grass, mesh, punch, cell (+ gl_DrawID variants), full and narrow-device builds',
  programs: acgl2Programs,
};
