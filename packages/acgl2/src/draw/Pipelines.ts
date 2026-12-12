/**
 * The standard pipeline table (program + fixed-function state) a draw list's `pipeline` field indexes.
 * The states mirror MaterialFactory.surfaceDrawState (retail's D3DPolyRender::SetSurface):
 *   opaque  no blend, depth test + write                           (u_pass 0)
 *   clip    blend ONE / INV_SRC_ALPHA, alpha test, depth write     (u_pass 1; the clip list, drawn after opaque)
 *   alpha   blend SRC_ALPHA / INV_SRC_ALPHA, depth test, no write  (u_pass 2; the alpha list, drawn last)
 *   punch   colour writes off, depth test + write                  (depth-only)
 *   land    like opaque, with the land program
 *   opaqueLequal  opaque with depthFunc LEQUAL (the redraw after a punch stamped the same depth)
 *   cell    like opaque, with the `cell` program (env-cell geometry; see PIPE_CELL)
 * Additive surfaces (dst ONE) are a per-surface blend: the world model adds pipelines for them in M1-5. All cull back faces
 * (the arena's winding is already acgl2's CCW-front: see the winding contract in the README); `land` too.
 */
import type { ProgramSet } from '../gl/ProgramSet.js';
import type { ExecPipeline } from './Executor.js';

export const PIPE_MESH_OPAQUE = 0;
export const PIPE_MESH_CLIP = 1;
export const PIPE_MESH_ALPHA = 2;
export const PIPE_PUNCH = 3;
export const PIPE_LAND = 4;
/** Opaque mesh with a LEQUAL depth test: the redraw that must pass at the exact depth a PIPE_PUNCH stamped. */
export const PIPE_MESH_OPAQUE_LEQUAL = 5;
/**
 * The other blend factors SetSurface can pick for a delayed (alpha-list) batch, each an alpha-list pipeline (u_pass 2, depth test, no
 * depth write): Alpha|Additive = SRCALPHA/ONE, Additive alone = ONE/ONE, InvAlpha = INVSRCALPHA/SRCALPHA, InvAlpha|Additive = INVSRCALPHA/ONE.
 * `alphaPipelineFor` maps surfaceDrawState's (src, dst) onto them.
 */
export const PIPE_MESH_ALPHA_ADD = 6;
export const PIPE_MESH_ADD_ONE = 7;
export const PIPE_MESH_INVALPHA = 8;
export const PIPE_MESH_INVALPHA_ADD = 9;
/**
 * Env-cell geometry (the `cell` program, opaque pass): baked vertex colour + ambient + dynamic point lights, no sun, drawn UNCLIPPED (retail's
 * draw has no clip plane; the owner's "match retail" ruling). Same fixed-function state as PIPE_MESH_OPAQUE. A cell's clip or alpha batches take
 * `{ ...table[PIPE_CELL], pass: 1 | 2, blend: ... }` the way the mesh pipelines do.
 */
export const PIPE_CELL = 10;
export const PIPELINE_COUNT = 11;

export function makeStandardPipelines(gl: WebGL2RenderingContext, programs: ProgramSet): ExecPipeline[] {
  const mesh = programs.get('mesh');
  const meshMulti = programs.programs.get('meshMulti');
  const punch = programs.get('punch');
  const punchMulti = programs.programs.get('punchMulti');
  const cell = programs.get('cell');
  const cellMulti = programs.programs.get('cellMulti');
  // Retail's Z compare is DEPTHTEST_LESS ("zfuncVal" in SetSurface @ 0059c4d0 is .data 0x820e1c = 2 = LESS, never written;
  // MaterialFactory.surfaceMaterialState reads it the same way). A pass that must redraw at the depth it just stamped (a punch
  // followed by the surface) needs a LEQUAL pipeline: add one to the table with `{ ...table[i], depthFunc: gl.LEQUAL }`.
  const base = { depthTest: true, depthWrite: true, depthFunc: gl.LESS, cullBack: true, colorWrite: true, blend: null } as const;
  const out: ExecPipeline[] = [];
  out[PIPE_MESH_OPAQUE] = { ...base, program: mesh, programMulti: meshMulti, pass: 0 };
  out[PIPE_MESH_CLIP] = { ...base, program: mesh, programMulti: meshMulti, pass: 1, blend: { src: gl.ONE, dst: gl.ONE_MINUS_SRC_ALPHA } };
  out[PIPE_MESH_ALPHA] = { ...base, program: mesh, programMulti: meshMulti, pass: 2, depthWrite: false, blend: { src: gl.SRC_ALPHA, dst: gl.ONE_MINUS_SRC_ALPHA } };
  out[PIPE_PUNCH] = { ...base, program: punch, programMulti: punchMulti, pass: 0, colorWrite: false };
  out[PIPE_CELL] = { ...base, program: cell, programMulti: cellMulti, pass: 0 };
  out[PIPE_MESH_OPAQUE_LEQUAL] = { ...base, program: mesh, programMulti: meshMulti, pass: 0, depthFunc: gl.LEQUAL };
  out[PIPE_LAND] = { ...base, program: programs.get('land'), pass: 0 };
  const alphaBase = { ...base, program: mesh, programMulti: meshMulti, pass: 2, depthWrite: false } as const;
  out[PIPE_MESH_ALPHA_ADD] = { ...alphaBase, blend: { src: gl.SRC_ALPHA, dst: gl.ONE } };
  out[PIPE_MESH_ADD_ONE] = { ...alphaBase, blend: { src: gl.ONE, dst: gl.ONE } };
  out[PIPE_MESH_INVALPHA] = { ...alphaBase, blend: { src: gl.ONE_MINUS_SRC_ALPHA, dst: gl.SRC_ALPHA } };
  out[PIPE_MESH_INVALPHA_ADD] = { ...alphaBase, blend: { src: gl.ONE_MINUS_SRC_ALPHA, dst: gl.ONE } };
  return out;
}

/** The alpha-list pipeline for a surface's D3DBlend (src, dst) pair (world-geom surfaceDrawState: Zero 1, One 2, SrcAlpha 5, InvSrcAlpha 6). */
export function alphaPipelineFor(src: number, dst: number): number {
  if (src === 5) return dst === 2 ? PIPE_MESH_ALPHA_ADD : PIPE_MESH_ALPHA;
  if (src === 2) return PIPE_MESH_ADD_ONE;
  return dst === 2 ? PIPE_MESH_INVALPHA_ADD : PIPE_MESH_INVALPHA;
}
