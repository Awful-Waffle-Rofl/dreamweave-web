/**
 * The Frame uniform block (std140) and the block-offset data texture: pure packers plus the GL objects that hold them (updated once per
 * frame with bufferSubData / texSubImage2D).
 *
 * ---- Frame (binding 0), 224 bytes, floats [index] ---------------------------------------------------------------------
 *   mat4  viewProj        [0..15]   column-major; proj * (view ROTATION only). View translation is left out on purpose:
 *                                   every position the shaders see is camera-relative (block offset - camera, see Blocks).
 *   vec4  sunDir          [16..19]  xyz = unit vector from the surface TOWARD the sun, world space (Y up); w = landTexScale (the land program's terrain texture coordinates per
 *                                   24 m cell: 1 = the whole image once, 2 = twice, 0.5 = its top-left half; FrameInput.landscapeTexScale, 1 when omitted;
 *                                   negative = the same, and the ground fades to its broad texture by distance: world-geom farLodByDistance)
 *   vec4  sunColor        [20..23]  rgb = sunlight colour * brightness (CLandBlockStruct::calc_lighting's sunlight term), RETAIL's gamma-space value; w = mipBias (the
 *                                   texture LOD bias every colour sample adds: retail's Sharp filtering is -1.4, RenderDeviceD3D::BeginScene @ 0059fc80; 0 = none)
 *   vec4  ambient         [24..27]  rgb = scene ambient colour (the LANDSCAPE value, ambient_color * ambient_level); w = objectAmbientScale
 *                                   (objects AND the env cells multiply the ambient by it, the landscape by 1: `SmartBox::SetWorldAmbientLight` @ 004530a0 is the one render ambient of
 *                                   everything but the landscape's own per-vertex lighting; RetailLighting.ts retailObjectAmbientScale)
 *   vec4  fogColor        [28..31]  rgb = fog colour as retail holds it (gamma space, mixed in gamma space; NOT three's linear-converted uniform); w = 1 when fog is on
 *   vec4  fogParams       [32..35]  x = near, y = far (view-space depth), z = outputSrgb (1 = the target stores display-encoded values, i.e. the canvas OR any scene target three.js treats as sRGB, whatever its storage format: the gamma-space result is written as-is; 0 = only a target three.js treats as linear: decoded to linear once), w = time (s)
 *   vec4  detail          [36..39]  x = BUILDING detail tiling, y = ENVIRONMENT detail tiling (the region's detail_tex_tiling), each 0 when that kind is off (the option is off, or
 *                                   the region names no detail image for it): the `mesh` program reads x for building parts, the `cell` program y for env-cell structure;
 *                                   z = the picture's width, w = its height while the inline colour grade is on (0 otherwise; read only by the grade twins, shaders/gradeInline.ts) (the land program never reads a detail member: retail's EoL forces landscape detail off)
 *   vec4  look            [40..43]  x = hemisphere ambient tint on (1) / off (0), read by `hemiTint` (shaders/common.ts);
 *                                   y = the HDR light ceiling (PR #730, E5; 1 = retail's clamp: NOT a flag, never read as one; the E5 HDR ceiling lifts it, read by the `land` and `mesh` programs only: `retailColorCeil`, `vertexLight` with `hdr`),
 *                                   z = haze colour tint strength (HAZE_K x the host's fade, 0 = off: the fog mix is exactly what it was), read by `acFogColor` (shaders/common.ts);
 *                                   w = the Multiple Pass Alpha depth cut (`FrameInput.multiPassAlphaDepthCut`; 0 = off, only the clip rows' own alpha-test reference applies), read by the clip test of the `mesh` and `cell` programs: it applies to EVERY `u_pass` 1 mesh / cell draw of the frame (while the effect is on and draws depth first those are the depth-only clip draws; debug-only, default 0)
 *   vec4  fogOrigin       [44..47]  the distance rule's fog origin: xyz = the CHARACTER minus the camera (f64 subtraction, f32 store), w = 1 while the frame fogs per PIXEL from the character (an Enhanced
 *                                   preset with an anchor), 0 = retail's per-vertex fog from the eye (Classic, Map View, before login, any other viewport): then xyz is 0 and every program takes today's path
 *   vec4  gradeA          [48..51]  the vivid grade (W1, vividGrade): xyz = exposure, saturation, S-curve strength; w = 1 while it is on (the grade twins then call acGradeVivid), 0 = off (all four 0)
 *   vec4  gradeB          [52..55]  xyz = warmth, shadow lift, vignette; w unused
 * std140 rules applied: mat4 = 4 vec4 columns; every member here is a vec4/mat4, so there is no padding to get wrong.
 *
 * ---- Blocks (texture unit TEX_UNIT_BLOCKS), RGBA32F, BLOCK_TEX_WIDTH x BLOCK_TEX_ROWS texels; texel i = block slot i ---------------
 *   texel.xyz = block i's origin MINUS the camera, computed in f64 and stored f32; w = the block's `extra` value (the land program's
 *   cells per side; 0 when none is given). A texture rather than a uniform block: MAX_BLOCKS (2688) x 16 bytes is 43008, over the 16384
 *   bytes a UBO is guaranteed (see Capabilities.MAX_BLOCKS). Only the rows holding live slots are uploaded each frame.
 */
import type { GlStateCache } from './GlStateCache.js';
import { BLOCK_TEX_ROWS, BLOCK_TEX_WIDTH, MAX_BLOCKS } from './Capabilities.js';
import { TEX_UNIT_BLOCKS, UBO_BINDING_FRAME } from './Units.js';

export const FRAME_FLOATS = 56;
export const FRAME_BYTES = FRAME_FLOATS * 4;
export const BLOCKS_FLOATS = MAX_BLOCKS * 4;
export const BLOCKS_BYTES = BLOCKS_FLOATS * 4;

/** Float offsets of every Frame member (std140). */
export const FRAME_OFFSET = {
  viewProj: 0, sunDir: 16, sunColor: 20, ambient: 24, objectAmbientScale: 27, fogColor: 28, fogEnabled: 31,
  fogNear: 32, fogFar: 33, outputSrgb: 34, time: 35, landTexScale: 19, mipBias: 23, detailBuilding: 36, detailEnvironment: 37, hemi: 40, hdrCeiling: 41, haze: 42, mpaDepthCut: 43, gradeWidth: 38, gradeHeight: 39, fogOrigin: 44, gradeA: 48, gradeB: 52,
} as const;

export interface FrameUboInput {
  /** Column-major view matrix (f64); only its rotation is used. */
  view: ArrayLike<number>;
  /** Column-major projection matrix. */
  proj: ArrayLike<number>;
  sunDir: ArrayLike<number>;
  sunColor: ArrayLike<number>;
  ambient: ArrayLike<number>;
  objectAmbientScale: number;
  fog: { color: ArrayLike<number>; near: number; far: number } | null;
  outputSrgb: boolean;
  time: number;
  /** Terrain texture repeats per cell (Frame.sunDir.w); 1 when omitted. */
  landTexScale?: number;
  /** Texture LOD bias added to every colour sample (Frame.sunColor.w); 0 when omitted. */
  mipBias?: number;
  /** Detail tiling for building parts / env-cell structure, 0 = off (Frame.detail.x / .y); 0 when omitted. */
  detailBuilding?: number;
  detailEnvironment?: number;
  /** The hemisphere ambient tint is on (Frame.look.x = 1); off when omitted. */
  hemi?: boolean;
  /** The haze colour tint's strength (Frame.look.z): HAZE_K x the host's fade while the probe cube is bound, 0 when omitted (off). */
  haze?: number;
  /** The light ceiling the `land` and `mesh` programs clamp a lit surface to (Frame.look.y); 1 (retail's clamp) when omitted. Never below 1. */
  hdrCeiling?: number;
  /** The Multiple Pass Alpha depth cut (Frame.look.w): the clip test of a `u_pass` 1 draw also discards a texel below it; 0 (or omitted) leaves the surface's own reference alone. */
  mpaDepthCut?: number;
  /** The fog origin (Frame.fogOrigin): [x, y, z, w] with xyz = the character minus the camera and w = 1 for per-pixel fog from the character; absent or null = 0 (retail's per-vertex fog from the eye). */
  fogOrigin?: ArrayLike<number> | null;
  /** The grade is applied inline by the programs' grade twins over a `gradeWidth` x `gradeHeight` picture (Frame.detail.zw, the vignette's size). Off (0, 0) when omitted. */
  gradeInline?: boolean;
  gradeWidth?: number;
  gradeHeight?: number;
  /** The vivid grade's six parameters (shaders/gradeMath.ts GRADE_PARAM_*), written only while the inline grade is on; absent or null = the plain grade (Frame.gradeA/gradeB stay 0). */
  gradeParams?: ArrayLike<number> | null;
}

const ROT_SCRATCH = new Float64Array(16);

/** proj * viewRotation, column-major, multiplied in f64. */
export function viewRotProj(view: ArrayLike<number>, proj: ArrayLike<number>, out: Float32Array, o = 0): void {
  // viewRot: view with its translation column removed.
  const r = ROT_SCRATCH;
  r[0] = view[0]; r[1] = view[1]; r[2] = view[2]; r[3] = 0; r[4] = view[4]; r[5] = view[5]; r[6] = view[6]; r[7] = 0;
  r[8] = view[8]; r[9] = view[9]; r[10] = view[10]; r[11] = 0; r[12] = 0; r[13] = 0; r[14] = 0; r[15] = 1;
  for (let c = 0; c < 4; c++) {
    for (let row = 0; row < 4; row++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += proj[k * 4 + row] * r[c * 4 + k];
      out[o + c * 4 + row] = s;
    }
  }
}

/** Writes the Frame block into `out` (>= FRAME_FLOATS floats). */
export function packFrame(out: Float32Array, f: FrameUboInput): void {
  out.fill(0, 0, FRAME_FLOATS);
  viewRotProj(f.view, f.proj, out, FRAME_OFFSET.viewProj);
  for (let i = 0; i < 3; i++) {
    out[FRAME_OFFSET.sunDir + i] = f.sunDir[i];
    out[FRAME_OFFSET.sunColor + i] = f.sunColor[i];
    out[FRAME_OFFSET.ambient + i] = f.ambient[i];
  }
  out[FRAME_OFFSET.landTexScale] = f.landTexScale ?? 1;
  out[FRAME_OFFSET.mipBias] = f.mipBias ?? 0;
  out[FRAME_OFFSET.detailBuilding] = f.detailBuilding ?? 0;
  out[FRAME_OFFSET.detailEnvironment] = f.detailEnvironment ?? 0;
  out[FRAME_OFFSET.hemi] = f.hemi ? 1 : 0;
  out[FRAME_OFFSET.haze] = f.haze ?? 0;
  out[FRAME_OFFSET.hdrCeiling] = f.hdrCeiling !== undefined && f.hdrCeiling > 1 ? f.hdrCeiling : 1;
  out[FRAME_OFFSET.mpaDepthCut] = f.mpaDepthCut !== undefined && f.mpaDepthCut > 0 ? Math.min(f.mpaDepthCut, 1) : 0;
  const gradeOn = f.gradeInline === true && f.gradeWidth !== undefined && f.gradeHeight !== undefined && f.gradeWidth >= 1 && f.gradeHeight >= 1;
  out[FRAME_OFFSET.gradeWidth] = gradeOn ? f.gradeWidth! : 0;
  out[FRAME_OFFSET.gradeHeight] = gradeOn ? f.gradeHeight! : 0;
  const gp = gradeOn ? f.gradeParams : null;
  if (gp && gp.length >= 6) {
    const a = FRAME_OFFSET.gradeA, b = FRAME_OFFSET.gradeB;
    out[a] = gp[0]; out[a + 1] = gp[1]; out[a + 2] = gp[2]; out[a + 3] = 1;
    out[b] = gp[3]; out[b + 1] = gp[4]; out[b + 2] = gp[5];
  }
  const fo = f.fogOrigin;
  if (fo && fo[3] > 0.5) {
    const o = FRAME_OFFSET.fogOrigin;
    out[o] = fo[0]; out[o + 1] = fo[1]; out[o + 2] = fo[2]; out[o + 3] = 1;
  }
  out[FRAME_OFFSET.objectAmbientScale] = f.objectAmbientScale;
  if (f.fog) {
    for (let i = 0; i < 3; i++) out[FRAME_OFFSET.fogColor + i] = f.fog.color[i];
    out[FRAME_OFFSET.fogEnabled] = 1;
    out[FRAME_OFFSET.fogNear] = f.fog.near;
    out[FRAME_OFFSET.fogFar] = f.fog.far;
  }
  out[FRAME_OFFSET.outputSrgb] = f.outputSrgb ? 1 : 0;
  out[FRAME_OFFSET.time] = f.time;
}

/**
 * Writes `count` block offsets: `origins` holds x,y,z per block (world space, f64); each stored as origin - camera, the
 * subtraction done in f64 before the f32 store. Entries past `count` are zeroed.
 */
export function packBlocks(out: Float32Array, origins: ArrayLike<number>, count: number, cameraPos: ArrayLike<number>, extra?: ArrayLike<number>): void {
  if (count > MAX_BLOCKS) throw new Error(`packBlocks: ${count} blocks, the block texture holds ${MAX_BLOCKS}`);
  out.fill(0, count * 4, out.length);
  for (let i = 0; i < count; i++) {
    out[i * 4] = origins[i * 3] - cameraPos[0];
    out[i * 4 + 1] = origins[i * 3 + 1] - cameraPos[1];
    out[i * 4 + 2] = origins[i * 3 + 2] - cameraPos[2];
    if (extra) out[i * 4 + 3] = extra[i];
  }
}

/** The per-frame GPU inputs: the Frame uniform buffer and the block-offset texture. */
export class FrameUbos {
  readonly frameBuffer: WebGLBuffer;
  readonly blocksTexture: WebGLTexture;
  private readonly frameData = new Float32Array(FRAME_FLOATS);
  private readonly blocksData: Float32Array;
  /** texSubImage2D uploads of the block texture so far (tests). */
  blockUploads = 0;

  /**
   * `blockRows` (default BLOCK_TEX_ROWS, the world's) sizes the block-offset texture: a second viewport's scene is one block, so it asks for 1 row
   * (BLOCK_TEX_WIDTH texels, 1 KB) instead of the world's 42 rows (43 KB). A block index past the rows it holds is out of range for the shader.
   */
  constructor(private readonly gl: WebGL2RenderingContext, private readonly cache: GlStateCache, private readonly blockRows: number = BLOCK_TEX_ROWS) {
    this.blocksData = new Float32Array(blockRows * BLOCK_TEX_WIDTH * 4);
    this.frameBuffer = gl.createBuffer()!;
    this.blocksTexture = gl.createTexture()!;
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.frameBuffer);
    gl.bufferData(gl.COPY_WRITE_BUFFER, FRAME_BYTES, gl.DYNAMIC_DRAW);
    cache.unpackDefaults();
    cache.bindTexture2D(TEX_UNIT_BLOCKS, this.blocksTexture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, BLOCK_TEX_WIDTH, blockRows);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    cache.note(9);
  }

  /** Pack and upload both (one bufferSubData and one texSubImage2D over the live rows), then bind them through the cache. */
  update(frame: FrameUboInput, blockOrigins: ArrayLike<number>, blockCount: number, cameraPos: ArrayLike<number>, blockExtra?: ArrayLike<number>): void {
    const gl = this.gl;
    packFrame(this.frameData, frame);
    if (blockCount > this.blockRows * BLOCK_TEX_WIDTH) throw new Error(`FrameUbos.update: ${blockCount} blocks, the block texture holds ${this.blockRows * BLOCK_TEX_WIDTH}`);
    packBlocks(this.blocksData, blockOrigins, blockCount, cameraPos, blockExtra);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.frameBuffer);
    gl.bufferSubData(gl.COPY_WRITE_BUFFER, 0, this.frameData);
    const rows = Math.max(1, Math.ceil(blockCount / BLOCK_TEX_WIDTH));
    this.cache.unpackDefaults();
    // bindTexture2D returns early when its shadow says the unit already holds the texture, WITHOUT making the unit active, and texSubImage2D goes to
    // the ACTIVE unit's texture: select the unit explicitly (as DataTextures.flush does). A FrameUbos made earlier in the same frame (a second
    // viewport's, on its first render) is the case that reaches it: its bind is still in the shadow while a later flush moved the active unit.
    this.cache.bindTexture2D(TEX_UNIT_BLOCKS, this.blocksTexture);
    this.cache.activeTexture(TEX_UNIT_BLOCKS);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, BLOCK_TEX_WIDTH, rows, gl.RGBA, gl.FLOAT, this.blocksData, 0); // srcOffset form: no subarray view per frame
    this.blockUploads++;
    this.cache.note(3);
    this.bind();
  }

  /**
   * Pack and upload the Frame block alone (one bufferSubData) and bind it; the block-offset texture is left as it is. For a pass whose shaders read no block origin (the sky probe's
   * faces, `sky/SkyProbe.ts`): it owns a one-row `FrameUbos`, so the world's Frame block is never rewritten for a face.
   */
  updateFrameBlock(frame: FrameUboInput): void {
    packFrame(this.frameData, frame);
    this.gl.bindBuffer(this.gl.COPY_WRITE_BUFFER, this.frameBuffer);
    this.gl.bufferSubData(this.gl.COPY_WRITE_BUFFER, 0, this.frameData);
    this.cache.note(2);
    this.bind();
  }

  bind(): void {
    this.cache.bindBufferBase(UBO_BINDING_FRAME, this.frameBuffer);
    this.cache.bindTexture2D(TEX_UNIT_BLOCKS, this.blocksTexture);
  }

  dispose(): void {
    this.gl.deleteBuffer(this.frameBuffer);
    this.gl.deleteTexture(this.blocksTexture);
  }
}
