/**
 * The standard pipeline table (program + fixed-function state) a draw list's `pipeline` field indexes.
 * The states mirror MaterialFactory.surfaceDrawState (retail's D3DPolyRender::SetSurface):
 *   opaque  no blend, depth test + write                           (u_pass 0)
 *   clip    blend ONE / INV_SRC_ALPHA, alpha test, depth write     (u_pass 1; the clip list, drawn after opaque)
 *   alpha   blend SRC_ALPHA / INV_SRC_ALPHA, depth test, no write  (u_pass 2; the alpha list, drawn last)
 *   punch   colour writes off, depth test + write                  (depth-only)
 *   land    like opaque, with the land program
 * Additive surfaces (dst ONE) are a per-surface blend: the world model adds pipelines for them in M1-5. All cull back faces
 * (the arena's winding is already the renderer's CCW-front); `land` too.
 */
import type { ProgramSet } from '../gl/ProgramSet.js';
import type { ExecPipeline } from './Executor.js';

export const PIPE_MESH_OPAQUE = 0;
export const PIPE_MESH_CLIP = 1;
export const PIPE_MESH_ALPHA = 2;
export const PIPE_PUNCH = 3;
export const PIPE_LAND = 4;

export function makeStandardPipelines(gl: WebGL2RenderingContext, programs: ProgramSet): ExecPipeline[] {
  const mesh = programs.get('mesh');
  const meshMulti = programs.programs.get('meshMulti');
  const punch = programs.get('punch');
  const punchMulti = programs.programs.get('punchMulti');
  const base = { depthTest: true, depthWrite: true, cullBack: true, colorWrite: true, blend: null } as const;
  const out: ExecPipeline[] = [];
  out[PIPE_MESH_OPAQUE] = { ...base, program: mesh, programMulti: meshMulti, pass: 0 };
  out[PIPE_MESH_CLIP] = { ...base, program: mesh, programMulti: meshMulti, pass: 1, blend: { src: gl.ONE, dst: gl.ONE_MINUS_SRC_ALPHA } };
  out[PIPE_MESH_ALPHA] = { ...base, program: mesh, programMulti: meshMulti, pass: 2, depthWrite: false, blend: { src: gl.SRC_ALPHA, dst: gl.ONE_MINUS_SRC_ALPHA } };
  out[PIPE_PUNCH] = { ...base, program: punch, programMulti: punchMulti, pass: 0, colorWrite: false };
  out[PIPE_LAND] = { ...base, program: programs.get('land'), pass: 0 };
  return out;
}
