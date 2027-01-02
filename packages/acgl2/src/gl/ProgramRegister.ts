/**
 * What is done once to a linked scene program: its block bindings, its sampler units and its uniform locations. Shared by `ProgramSet` and the program bank (gl/ProgramBank.ts),
 * which does it for a program nobody has claimed yet. Call it only with no link in flight.
 */
import { markReady } from './ReadyMarks.js';
import { readLocationsAhead, uniformOf } from './Locations.js';
import type { LinkedProgram } from './ProgramSet.js';
import type { ProgramSource } from '../shaders/index.js';
import { PARTICLE_HEAD_UNIT, PARTICLE_REC_UNIT, UBO_BINDING_FRAME, UBO_BINDING_LIGHTS, UBO_BINDING_WATER, UBO_BINDING_GRASS, UBO_BINDING_HIGHLIGHT, TEX_UNIT_WATER, WATER_SKY_CUBE_UNIT } from './Units.js';
import { TEX_UNIT_MARKER, TEX_UNIT_PART_UV, TEX_UNIT_SKY_VEIL, TEX_UNIT_SKY_NOISE, SOFT_DEPTH_UNIT, RAIN_COVER_UNIT, PLANT_PICTURE_UNIT, TEX_UNIT_HAZE, TEX_UNIT_SHADOW, TEX_UNIT_DETAIL_BUILDING, TEX_UNIT_DETAIL_ENV, TEX_UNIT_ALPHA, TEX_UNIT_ARRAY, TEX_UNIT_BLOCKS, TEX_UNIT_CELLS, TEX_UNIT_PARTS, TEX_UNIT_SURFACES, TEX_UNIT_TERRAIN } from './Units.js';

/** `ahead`: read every location now (queue mode: no pass may ask for one later, when a link may be in flight). */
export function registerProgram(gl: WebGL2RenderingContext, src: ProgramSource, h: WebGLProgram, ahead: boolean): LinkedProgram {
  markReady(gl, src.name);
  if (ahead) readLocationsAhead(gl, h, src.vertex, src.fragment);
  const bind = (name: string, binding: number): void => {
    const i = gl.getUniformBlockIndex(h, name);
    if (i !== gl.INVALID_INDEX) gl.uniformBlockBinding(h, i, binding);
  };
  bind('Frame', UBO_BINDING_FRAME);
  bind('Lights', UBO_BINDING_LIGHTS);
  bind('Water', UBO_BINDING_WATER);
  bind('Highlight', UBO_BINDING_HIGHLIGHT); // only the mesh and cell families declare it (shaders/common.ts GLSL_HIGHLIGHT_BLOCK): the lookup skips every other program
  if (src.name.startsWith('grass')) bind('Grass', UBO_BINDING_GRASS); // only the grass programs (grass, grassBlade, grassCard, grassShell) have the block: no other program asks GL about it
  // Sampler uniforms are program state: set once now (the program must be current to set them).
  const prev = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null;
  gl.useProgram(h);
  const setI = (name: string, v: number): void => { const l = uniformOf(gl, h, name); if (l) gl.uniform1i(l, v); };
  setI('u_parts', TEX_UNIT_PARTS); setI('u_surfaces', TEX_UNIT_SURFACES); setI('u_tex', TEX_UNIT_ARRAY);
  setI('u_terr', TEX_UNIT_TERRAIN); setI('u_alpha', TEX_UNIT_ALPHA); setI('u_cells', TEX_UNIT_CELLS); setI('u_blocks', TEX_UNIT_BLOCKS);
  // The detail sampler: the cell programs read the ENVIRONMENT detail, the mesh programs the BUILDING detail (A4.6).
  setI('u_hazeCube', TEX_UNIT_HAZE); setI('u_shMap', TEX_UNIT_SHADOW);
  setI('u_skyNoise', TEX_UNIT_SKY_NOISE); setI('u_waField', TEX_UNIT_WATER); setI('u_waSkyCube', WATER_SKY_CUBE_UNIT);
  setI('u_veilCube', TEX_UNIT_SKY_VEIL);
  if (src.vertex.includes('u_particleRec')) { setI('u_particleRec', PARTICLE_REC_UNIT); setI('u_particleHead', PARTICLE_HEAD_UNIT); } // the particle program built with `particleGpu`; no lookup for any other
  setI('u_marker', TEX_UNIT_MARKER); setI('u_partUv', TEX_UNIT_PART_UV); setI('u_softDepth', SOFT_DEPTH_UNIT);
  if (src.name === 'rain') setI('u_rainCover', RAIN_COVER_UNIT); // the roof cover map; no lookup for any other program
  if (src.name === 'grassCover') setI('u_plants', PLANT_PICTURE_UNIT); // the plant pictures; no lookup for any other program
  setI('u_detail', src.name.startsWith('cell') ? TEX_UNIT_DETAIL_ENV : TEX_UNIT_DETAIL_BUILDING);
  gl.useProgram(prev);
  return {
    name: src.name, handle: h,
    uDraw: uniformOf(gl, h, 'u_draw'),
    uMultiPart: uniformOf(gl, h, 'u_multiPart'),
    uPass: uniformOf(gl, h, 'u_pass'),
    uSoft: uniformOf(gl, h, 'u_softMode'),
    uSoftP: uniformOf(gl, h, 'u_softP'),
    softEpoch: -1,
  };
}
