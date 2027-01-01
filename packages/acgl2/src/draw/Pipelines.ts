/**
 * The standard pipeline table (program + fixed-function state) a draw list's `pipeline` field indexes.
 * The states mirror MaterialFactory.surfaceDrawState (retail's D3DPolyRender::SetSurface):
 *   opaque  no blend, depth test + write                           (u_pass 0)
 *   clip    blend ONE / INV_SRC_ALPHA, alpha test, depth write     (u_pass 1; the clip list, drawn after opaque)
 *   alpha   blend SRC_ALPHA / INV_SRC_ALPHA, depth test, no write  (u_pass 2; the alpha list, drawn last)
 *   punchMark  the doorway polygon at its real depth, depth test LEQUAL (u_pass 1), colour and depth writes off, writes the stencil bit where it passes
 *   punch   colour writes off, depth ALWAYS + write at the far plane, only where the stencil bit is set (depth-only: erases the terrain's depth inside a doorway the terrain does not hide)
 *   land    like opaque, with the land program
 *   cell    like opaque, with the `cell` program (env-cell geometry; see PIPE_CELL)
 * Additive surfaces (dst ONE) are a per-surface blend: the world model adds pipelines for them in M1-5. All cull back faces
 * (the arena's winding is already acgl2's CCW-front: see the winding contract in the README); `land` too.
 */
import { PORTAL_PUNCH_STENCIL_BIT } from '@ac/world-geom';
import type { LinkedProgram, ProgramSet } from '../gl/ProgramSet.js';
import type { ExecPipeline } from './Executor.js';
import { PASS_ALPHA, PASS_CLIP_A2C } from '../shaders/common.js';

export const PIPE_MESH_OPAQUE = 0;
export const PIPE_MESH_CLIP = 1;
export const PIPE_MESH_ALPHA = 2;
export const PIPE_PUNCH = 3;
export const PIPE_LAND = 4;
/**
 * The punch's MARK pass: the portal polygon at its real depth, depth test LEQUAL against the terrain (fdf0e334's mark kept three's LEQUAL default, so a doorway coplanar with the terrain still marks), a stencil bit written where it passes, nothing else (see shaders/punch.ts).
 * Slot 5 was an opaque LEQUAL mesh pipeline for a surface redrawn at a punch's own depth; the retail punch is at the far plane (ALWAYS), so nothing drew at its depth and nothing emitted it.
 */
export const PIPE_PUNCH_MARK = 5;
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
/**
 * The cell program's clip and alpha-list variants (`{ ...table[PIPE_CELL], pass, blend }`): a cell batch row keeps its SURFACE pipeline in `ModelLib.batches`
 * (a cell mesh and a model share the surface path), and the world's cell draw maps it through `CELL_PIPELINE_OF`.
 */
export const PIPE_CELL_CLIP = 11;
export const PIPE_CELL_ALPHA = 12;
export const PIPE_CELL_ALPHA_ADD = 13;
export const PIPE_CELL_ADD_ONE = 14;
export const PIPE_CELL_INVALPHA = 15;
export const PIPE_CELL_INVALPHA_ADD = 16;
/**
 * The sun-shadow caster draw (M6, `ShadowPass`): the `shadow` program into the host's cascade map, depth test + write, colour off, no cull. PIPE_SHADOW_CLIP alpha-tests (u_pass 1).
 */
export const PIPE_SHADOW = 17;
export const PIPE_SHADOW_CLIP = 18;
export const PIPELINE_COUNT = 19;

/** `ExecPipeline.soft` values: fade the output alpha (SRC_ALPHA blends) or the output colour (ONE / ONE). */
export const SOFT_ALPHA = 1;
export const SOFT_COLOUR = 2;
/** A ground decal (a marker item, never a list pipeline): the alpha follows a depth window around the surface (shaders/softDepth.ts softDecal), and the item draws with the depth test off. */
export const SOFT_DECAL = 3;

/** A fading part (`CMaterial::CheckAlphaValues` @ 005396a0 then SetSurface): an opaque or clip batch becomes SRCALPHA/INVSRCALPHA with the test off and depth writes off. */
export function fadedPipeline(p: number): number { return p === PIPE_MESH_OPAQUE || p === PIPE_MESH_CLIP ? PIPE_MESH_ALPHA : p; }
/** Whether an emitter's particles fade over their life. */
export function emitterFades(info: { startTrans: number; finalTrans: number; transRand: number }): boolean { return info.startTrans !== 0 || info.finalTrans !== 0 || info.transRand !== 0; }
/** The pipeline a particle batch of pipeline `p` draws through: a fading emitter's opaque batches blend. */
export function particlePipeline(p: number, fades: boolean): number { return fades ? fadedPipeline(p) : p; }
export function isOpaquePass(p: number): boolean { return p === PIPE_MESH_OPAQUE || p === PIPE_MESH_CLIP; }
/** Additive blends commute: their particles need no depth order. */
export function commutes(p: number): boolean { return p === PIPE_MESH_ALPHA_ADD || p === PIPE_MESH_ADD_ONE || p === PIPE_MESH_INVALPHA_ADD; }

/** The soft mode a PARTICLE takes on each alpha-list pipeline (every blend a sprite can draw with that the fade can act on): the INV_SRC_ALPHA blends are left alone. */
export function particleSoftMode(pipeline: number): number {
  return pipeline === PIPE_MESH_ALPHA || pipeline === PIPE_MESH_ALPHA_ADD ? SOFT_ALPHA : pipeline === PIPE_MESH_ADD_ONE ? SOFT_COLOUR : 0;
}

/** Surface pipeline (a `ModelLib.batches` row) -> the cell program's pipeline for the same blend; a pipeline with no cell variant maps to itself. */
export const CELL_PIPELINE_OF: Int32Array = (() => {
  const m = new Int32Array(PIPELINE_COUNT);
  for (let i = 0; i < PIPELINE_COUNT; i++) m[i] = i;
  m[PIPE_MESH_OPAQUE] = PIPE_CELL; m[PIPE_MESH_CLIP] = PIPE_CELL_CLIP; m[PIPE_MESH_ALPHA] = PIPE_CELL_ALPHA;
  m[PIPE_MESH_ALPHA_ADD] = PIPE_CELL_ALPHA_ADD; m[PIPE_MESH_ADD_ONE] = PIPE_CELL_ADD_ONE;
  m[PIPE_MESH_INVALPHA] = PIPE_CELL_INVALPHA; m[PIPE_MESH_INVALPHA_ADD] = PIPE_CELL_INVALPHA_ADD;
  return m;
})();

/** What `makeStandardPipelines` takes beyond the standard program set (each set is absent until the frame that wants it has its variants linked, see Acgl2.fadeProgramsReady / swayProgramsReady). */
export interface PipelineOptions {
  /** V4: the detail-fade variants (`meshFade`, `meshMultiFade`, `cellFade`, `cellMultiFade`): the Executor binds them for records with a fade code. */
  fadePrograms?: ProgramSet | null;
  /** The soft glow variants (shaders/softDepth.ts, Acgl2.softProgramsReady): present only while the effect is on and they have linked. The additive pipelines draw with them; every other pipeline keeps its program. */
  softPrograms?: ProgramSet | null;
  /**
   * V5: the foliage-sway variants (`meshSway`, `meshMultiSway`, `shadowSway`, and `meshFadeSway` / `meshMultiFadeSway` once linked) stand in for `mesh`, `meshMulti`, `shadow` and the fade
   * pair. Passed only while the host's `foliage` switch is on and the set is linked, so with it off the table is today's, program for program. A fade variant the set lacks (the fade+sway
   * pair is built only when the fade is wanted too) falls back to V4's plain fade program, so a fading part is never left without one.
   */
  swayPrograms?: ProgramSet | null;
}

/** Retail's Z compare is DEPTHTEST_LESS ("zfuncVal" in SetSurface @ 0059c4d0 is .data 0x820e1c = 2 = LESS, never written; MaterialFactory.surfaceMaterialState reads it the same way). The punch is the one ALWAYS pass. */
function baseState(gl: WebGL2RenderingContext) {
  return { depthTest: true, depthWrite: true, depthFunc: gl.LESS, cullBack: true, colorWrite: true, blend: null } as const;
}

/** The programs the mesh rows are made of. Only `mesh` is required: the others are variants the full renderer links beside it. */
export interface MeshPrograms {
  mesh: LinkedProgram;
  meshMulti?: LinkedProgram;
  meshFade?: LinkedProgram;
  meshMultiFade?: LinkedProgram;
  softMesh?: LinkedProgram;
  softMeshMulti?: LinkedProgram;
}

/**
 * The mesh pipeline rows (opaque, clip and the five alpha-list blends), at their `PIPE_*` indices in an otherwise EMPTY table: everything a second viewport's
 * models draw with (`ModelLib` gives a surface no other pipeline). `makeStandardPipelines` builds its table on these, and the tunnel's own core (`world/TunnelCore.ts`)
 * uses them alone, so the two cannot differ.
 */
export function makeMeshPipelines(gl: WebGL2RenderingContext, p: MeshPrograms): ExecPipeline[] {
  const { mesh, meshMulti, meshFade, meshMultiFade, softMesh, softMeshMulti } = p;
  const base = baseState(gl);
  const variants = { program: mesh, programMulti: meshMulti, programFade: meshFade, programMultiFade: meshMultiFade } as const;
  const out: ExecPipeline[] = [];
  out[PIPE_MESH_OPAQUE] = { ...base, ...variants, pass: 0 };
  out[PIPE_MESH_CLIP] = { ...base, ...variants, pass: 1, blend: { src: gl.ONE, dst: gl.ONE_MINUS_SRC_ALPHA } };
  // The alpha channel takes the coverage (a over what is there), as an image target's does: a fading part's clip rows draw with this in the OPAQUE list, where the alpha is the solid world's coverage
  // (PostStage.needsCoverage), and the colour's own factors would leave a hole of up to a quarter in it over solid ground.
  out[PIPE_MESH_ALPHA] = { ...base, ...variants, pass: 2, depthWrite: false, blend: { src: gl.SRC_ALPHA, dst: gl.ONE_MINUS_SRC_ALPHA, srcA: gl.ONE, dstA: gl.ONE_MINUS_SRC_ALPHA } };
  const alphaBase = { ...base, ...variants, pass: 2, depthWrite: false } as const;
  // Soft glow edges (shaders/softDepth.ts): the additive blends of a dat surface fade where they sink into the opaque world (alpha for SRC_ALPHA / ONE, the colour for ONE / ONE). Dormant until SoftDepth has a snapshot live.
  // The soft variants replace `program` and `programMulti` (the fade variants stay: a record with a fade code is drawn by them, far from the camera). A pipeline whose variant is missing keeps the plain program and mode 0.
  const softOf = (mode: number): Partial<ExecPipeline> => (softMesh ? { program: softMesh, programMulti: softMeshMulti ?? meshMulti, soft: mode } : {});
  out[PIPE_MESH_ALPHA_ADD] = { ...alphaBase, blend: { src: gl.SRC_ALPHA, dst: gl.ONE }, ...softOf(SOFT_ALPHA) };
  out[PIPE_MESH_ADD_ONE] = { ...alphaBase, blend: { src: gl.ONE, dst: gl.ONE }, ...softOf(SOFT_COLOUR) };
  out[PIPE_MESH_INVALPHA] = { ...alphaBase, blend: { src: gl.ONE_MINUS_SRC_ALPHA, dst: gl.SRC_ALPHA } };
  out[PIPE_MESH_INVALPHA_ADD] = { ...alphaBase, blend: { src: gl.ONE_MINUS_SRC_ALPHA, dst: gl.ONE } };
  return out;
}

export function makeStandardPipelines(gl: WebGL2RenderingContext, programs: ProgramSet, opts: PipelineOptions = {}): ExecPipeline[] {
  const fadePrograms = opts.fadePrograms ?? null, sway = opts.swayPrograms ?? null, softSet = opts.softPrograms ?? null;
  const mesh = sway?.programs.get('meshSway') ?? programs.get('mesh');
  const meshMulti = sway?.programs.get('meshMultiSway') ?? programs.programs.get('meshMulti');
  const punch = programs.get('punch');
  const punchMulti = programs.programs.get('punchMulti');
  const shadow = sway?.programs.get('shadowSway') ?? programs.get('shadow');
  const cell = programs.get('cell');
  const cellMulti = programs.programs.get('cellMulti');
  // V4's fade variants (their own program set, absent until the first fade frame asks for them and they link, see Acgl2.fadeProgramsReady): the Executor binds them for records with a fade code.
  const meshFade = sway?.programs.get('meshFadeSway') ?? fadePrograms?.programs.get('meshFade'), meshMultiFade = sway?.programs.get('meshMultiFadeSway') ?? fadePrograms?.programs.get('meshMultiFade');
  const cellFade = fadePrograms?.programs.get('cellFade'), cellMultiFade = fadePrograms?.programs.get('cellMultiFade');
  const base = baseState(gl);
  const out = makeMeshPipelines(gl, {
    mesh, meshMulti, meshFade, meshMultiFade,
    softMesh: softSet?.programs.get(sway ? 'meshSwaySoft' : 'meshSoft'), softMeshMulti: softSet?.programs.get(sway ? 'meshMultiSwaySoft' : 'meshMultiSoft'),
  });
  // Retail's portal punch (DrawPortalPolyInternal @ 0059bc90): DEPTHTEST_ALWAYS with depth write on, and the program puts every vertex at the far plane (shaders/punch.ts): the terrain's depth is erased inside the doorway.
  // Retail runs the erase alone (its per-land-cell order lets nearer terrain draw over a doorway behind it); acgl2 draws all terrain first, so the erase is held to the pixels the mark pass set,
  // the way the pre-acgl2 build's two-pass punch was (world/PortalPunch.ts at fdf0e334): a doorway the terrain hides erases nothing. Without a stencil buffer (an offscreen target) the test passes everywhere: the single pass.
  const bit = PORTAL_PUNCH_STENCIL_BIT;
  out[PIPE_PUNCH_MARK] = { ...base, program: punch, programMulti: punchMulti, pass: 1, colorWrite: false, depthWrite: false, depthFunc: gl.LEQUAL, stencil: { func: gl.ALWAYS, ref: bit, funcMask: bit, writeMask: bit, zpass: gl.REPLACE } };
  out[PIPE_PUNCH] = { ...base, program: punch, programMulti: punchMulti, pass: 0, colorWrite: false, depthFunc: gl.ALWAYS, stencil: { func: gl.EQUAL, ref: bit, funcMask: bit, writeMask: 0xff, zpass: gl.KEEP } };
  out[PIPE_CELL] = { ...base, program: cell, programMulti: cellMulti, pass: 0 };
  out[PIPE_LAND] = { ...base, program: programs.get('land'), pass: 0 };
  out[PIPE_SHADOW] = { ...base, program: shadow, pass: 0, colorWrite: false, cullBack: false };
  out[PIPE_SHADOW_CLIP] = { ...base, program: shadow, pass: 1, colorWrite: false, cullBack: false };
  // The cell program's variants: the same state as the mesh pipeline of the same blend, with the cell program.
  const softCell = softSet?.programs.get('cellSoft'), softCellMulti = softSet?.programs.get('cellMultiSoft');
  const cellOf = (meshPipe: number): ExecPipeline => {
    const soft = out[meshPipe].soft;
    return { ...out[meshPipe], program: soft && softCell ? softCell : cell, programMulti: soft && softCell ? softCellMulti ?? cellMulti : cellMulti, programFade: cellFade, programMultiFade: cellMultiFade, ...(soft && !softCell ? { soft: 0 } : {}) };
  };
  for (const mp of [PIPE_MESH_CLIP, PIPE_MESH_ALPHA, PIPE_MESH_ALPHA_ADD, PIPE_MESH_ADD_ONE, PIPE_MESH_INVALPHA, PIPE_MESH_INVALPHA_ADD]) out[CELL_PIPELINE_OF[mp]] = cellOf(mp);
  return out;
}

/** The alpha-list pipeline for a surface's D3DBlend (src, dst) pair (world-geom surfaceDrawState: Zero 1, One 2, SrcAlpha 5, InvSrcAlpha 6). */
export function alphaPipelineFor(src: number, dst: number): number {
  if (src === 5) return dst === 2 ? PIPE_MESH_ALPHA_ADD : PIPE_MESH_ALPHA;
  if (src === 2) return PIPE_MESH_ADD_ONE;
  return dst === 2 ? PIPE_MESH_INVALPHA_ADD : PIPE_MESH_INVALPHA;
}

/**
 * The `foliage` effect's table (old foliage/a2c.ts at 95ea11c5): the standard table with the two CLIP pipelines (mesh and cell, `PIPE_MESH_CLIP` and `PIPE_CELL_CLIP`) swapped for their
 * alpha-to-coverage variants, every other entry the same object. The variant is the same program with `u_pass` 3 (so no extra program is compiled or bound; the `gl_DrawID` variant of the
 * program has the same branch), SAMPLE_ALPHA_TO_COVERAGE on, and the blend of a2c.ts's `blendDst = ZeroFactor`: ONE / ZERO for the colour. Retail's ONE / INV_SRC_ALPHA would add the
 * background twice at an edge (the covered samples keep `dst * (1 - a)`, the uncovered keep all of `dst`); inside the leaf the sharpened alpha is 1 and INV_SRC_ALPHA is 0 already, so ZERO
 * changes only the edge.
 * The ALPHA channel is retail's ONE / INV_SRC_ALPHA: a covered sample over anything solid stays 1, and over the sky it takes the leaf's alpha, which the god rays read as coverage
 * (`PostStage.needsCoverage`). There the resolved pixel is a little low (about a of the samples each hold a, so a * a where a is meant): no blend factor writes 1 into a covered sample. The old build's ZERO applied to alpha too, so an edge sample was written with the sharpened alpha (< 1) over solid ground as well.
 * Only for a multisampled target (`Acgl2.worldPipelines`): into one sample GL ignores alpha-to-coverage, the ONE / ZERO blend ignores the output alpha and the cut-out would draw as a hard edge dilated by about half a pixel (the discard is only at coverage 0).
 */
export function makeA2cPipelines(gl: WebGL2RenderingContext, std: readonly ExecPipeline[]): ExecPipeline[] {
  const out = std.slice();
  for (const p of [PIPE_MESH_CLIP, PIPE_CELL_CLIP]) {
    out[p] = { ...std[p], pass: PASS_CLIP_A2C, alphaToCoverage: true, blend: { src: gl.ONE, dst: gl.ZERO, srcA: gl.ONE, dstA: gl.ONE_MINUS_SRC_ALPHA } };
  }
  return out;
}

/**
 * The `multiPassAlpha` effect's table (retail's `Render.MultiPassAlpha` option): the standard table with the two CLIP pipelines (mesh and cell) drawn the way retail draws a clip-map subset
 * with the option on. Every other entry is the same object.
 *
 * Retail (decomp, `D3DPolyRender::DrawMesh @ 0059d4a0`): with the option on, a clip-map subset (mask bit 8) goes to the delayed clip list through `AddMeshToAlphaList @ 0059c230` with its last
 * two flags true; `FlushAlphaList @ 0059d2e0` (once, at the end of the world draw, clip list then alpha list, each in the order the subsets were added) hands the entry's flag to
 * `RenderMeshSubset @ 0059ca10` -> `SetSurface @ 0059c4d0` as its fourth argument, and with that set SetSurface (a) takes the blend SRCALPHA / INVSRCALPHA (ONE as the destination for an
 * additive surface), (b) skips the `type & 4` branch that turns the alpha test on, and (c) because the blend is on and the test is off, passes `local_8 = false` to `SetDepthBufferMode`: the
 * depth TEST stays (`zfuncVal`, LESS), the depth WRITE goes off. One draw per subset; "multiple pass" is the extra, delayed pass the clip subsets take, not several draws of one.
 *
 * DEVIATION (flagged, owner's call after the live look): by default (`mpaDepthFirst`, on) acgl2 draws the depth-only twin below FIRST, so this blend runs against a depth buffer that already holds the nearest surviving card of every pixel, and the depth
 * func is LEQUAL, not retail's LESS. Each pixel then blends only the nearest card (sharp needles, retail's soft cut-out edge kept) where retail layers every card of the canopy and averages them. With `depthFirst` false (the `mpaDepthFirst`
 * debug switch off) the table is retail's own LESS, drawn BEFORE the depth-only redraw (the order #871 shipped); there a farther card drawn later in the list passes the depth test (only the opaque depth is in the buffer yet) and blends over a nearer one.
 *
 * The result is the state of acgl2's alpha pipeline (`PIPE_MESH_ALPHA`: u_pass 2 = texture alpha times the surface and part translucency, no test; blend SRC_ALPHA / ONE_MINUS_SRC_ALPHA; depth test,
 * no depth write), applied to the clip rows, so nothing is added to a shader: the same programs, `u_pass` 2 instead of 1, and the table's order is unchanged (a clip row still sorts after every
 * opaque row and before every alpha row, as retail's flush runs the clip list first). The ALPHA channel takes the leaf's coverage (ONE / ONE_MINUS_SRC_ALPHA; retail's back buffer has none to
 * disturb): 1 over anything solid, the texture's own alpha over the sky, which is what the god rays weigh a soft edge by (`PostStage.needsCoverage`: that edge writes no depth). The colour factors are retail's. The detail pass is skipped on these rows (`u_pass` 2 draws none), as retail's flush
 * passes `false` for the detail flag of every delayed entry.
 */
export function makeMultiPassAlphaPipelines(gl: WebGL2RenderingContext, std: readonly ExecPipeline[], depthFirst = true): ExecPipeline[] {
  const out = std.slice();
  for (const p of [PIPE_MESH_CLIP, PIPE_CELL_CLIP]) {
    out[p] = { ...std[p], pass: PASS_ALPHA, depthWrite: false, ...(depthFirst ? { depthFunc: gl.LEQUAL } : null), alphaToCoverage: false, blend: { src: gl.SRC_ALPHA, dst: gl.ONE_MINUS_SRC_ALPHA, srcA: gl.ONE, dstA: gl.ONE_MINUS_SRC_ALPHA } };
  }
  return out;
}

/**
 * The depth-only twin of the `multiPassAlpha` clip draw: the standard table with the two CLIP pipelines (mesh and cell) set to write DEPTH ONLY, through the same alpha test (`u_pass` 1, the
 * same programs, so the same cut-out shape), colour off, depth write on, depth func LEQUAL. Retail's delayed clip entries write no depth (`SetSurface @ 0059c4d0`, see
 * `makeMultiPassAlphaPipelines`), but acgl2's post stages read the world's depth buffer where retail has no such stage: the god rays' sky mask (`post/godRays.ts`), the sun glare's occlusion
 * test, the soft-glow depth snapshot. By default `Acgl2.runWorldList` runs a span of the opaque list through THIS table first (the opaque rows draw in colour, the clip rows only write
 * depth; the land slot is overwritten with the one in force before each such span, because `waterSwapIn` edits the other table and not this copy of the standard one), then draws the clip ranges again through the blended table (`makeMultiPassAlphaPipelines`, LEQUAL, depth write off). Two reasons for the order: the blend then shows only the nearest
 * surviving card of each pixel (sharp, with the alpha test's soft edge: a deliberate deviation from retail, which layers every card), and the world depth buffer keeps the canopy for the post
 * stages that read it where retail has none. LEQUAL, not LESS: the blended draw of the card that wrote a pixel's depth must pass against its own depth. With `mpaDepthFirst` off the same table
 * is drawn AFTER the blended pass (clip ranges only), as #871 did.
 */
export function makeMultiPassAlphaDepthPipelines(gl: WebGL2RenderingContext, std: readonly ExecPipeline[]): ExecPipeline[] {
  const out = std.slice();
  for (const p of [PIPE_MESH_CLIP, PIPE_CELL_CLIP]) {
    out[p] = { ...std[p], colorWrite: false, depthWrite: true, depthTest: true, depthFunc: gl.LEQUAL, blend: null, alphaToCoverage: false };
  }
  return out;
}

/**
 * The hidden-doorway rule's proxy (`draw/DoorwayQueries.ts`) from the punch MARK pipeline: the doorway polygon at its real depth, depth test LEQUAL against the WHOLE opaque world
 * (it runs after the opaque list), colour, depth and stencil all off, wrapped by the host in an occlusion query. Kept out of the standard table (it has no place in a draw list the
 * planner sorts): `Acgl2` runs it through a one-entry table of its own.
 */
export function doorProbeFrom(mark: ExecPipeline): ExecPipeline {
  const { stencil: _stencil, ...rest } = mark;
  void _stencil;
  return { ...rest, depthTest: true, depthWrite: false, colorWrite: false };
}
