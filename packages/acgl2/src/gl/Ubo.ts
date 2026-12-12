/**
 * std140 uniform blocks: pure packers plus the two buffers that hold them (updated once per frame with bufferSubData).
 *
 * ---- Frame (binding 0), 144 bytes, floats [index] ---------------------------------------------------------------------
 *   mat4  viewProj        [0..15]   column-major; proj * (view ROTATION only). View translation is left out on purpose:
 *                                   every position the shaders see is camera-relative (block offset - camera, see Blocks).
 *   vec4  sunDir          [16..19]  xyz = unit vector from the surface TOWARD the sun, world space (Y up); w unused
 *   vec4  sunColor        [20..23]  rgb = sunlight colour * brightness (CLandBlockStruct::calc_lighting's sunlight term), RETAIL's gamma-space value; w unused
 *   vec4  ambient         [24..27]  rgb = scene ambient colour (the LANDSCAPE value, ambient_color * ambient_level); w = objectAmbientScale
 *                                   (objects multiply the ambient by it, the landscape by 1: RetailLighting.ts retailObjectAmbientScale)
 *   vec4  fogColor        [28..31]  rgb = fog colour as retail holds it (gamma space, mixed in gamma space; NOT three's linear-converted uniform); w = 1 when fog is on
 *   vec4  fogParams       [32..35]  x = near, y = far (view-space depth), z = outputSrgb (1 = the target stores display-encoded values, i.e. the canvas OR the 8-bit RGBA8 scene target: the gamma-space result is written as-is; 0 = only a linear HalfFloat HDR target: decoded to linear once), w = time (s)
 * std140 rules applied: mat4 = 4 vec4 columns; every member here is a vec4/mat4, so there is no padding to get wrong.
 *
 * ---- Blocks (binding 1), vec4 offset[MAX_BLOCKS], 1024 bytes ---------------------------------------------------------------
 *   offset[i].xyz = block i's origin MINUS the camera, computed in f64 and stored f32; w = the block's `extra` value (the land program's
 *   cells per side; 0 when none is given).
 */
import type { GlStateCache } from './GlStateCache.js';
import { MAX_BLOCKS } from './Capabilities.js';
import { UBO_BINDING_BLOCKS, UBO_BINDING_FRAME } from './Units.js';

export const FRAME_FLOATS = 36;
export const FRAME_BYTES = FRAME_FLOATS * 4;
export const BLOCKS_FLOATS = MAX_BLOCKS * 4;
export const BLOCKS_BYTES = BLOCKS_FLOATS * 4;

/** Float offsets of every Frame member (std140). */
export const FRAME_OFFSET = {
  viewProj: 0, sunDir: 16, sunColor: 20, ambient: 24, objectAmbientScale: 27, fogColor: 28, fogEnabled: 31,
  fogNear: 32, fogFar: 33, outputSrgb: 34, time: 35,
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
  if (count > MAX_BLOCKS) throw new Error(`packBlocks: ${count} blocks, the UBO holds ${MAX_BLOCKS}`);
  out.fill(0, 0, BLOCKS_FLOATS);
  for (let i = 0; i < count; i++) {
    out[i * 4] = origins[i * 3] - cameraPos[0];
    out[i * 4 + 1] = origins[i * 3 + 1] - cameraPos[1];
    out[i * 4 + 2] = origins[i * 3 + 2] - cameraPos[2];
    if (extra) out[i * 4 + 3] = extra[i];
  }
}

/** The two per-frame uniform buffers. */
export class FrameUbos {
  readonly frameBuffer: WebGLBuffer;
  readonly blocksBuffer: WebGLBuffer;
  private readonly frameData = new Float32Array(FRAME_FLOATS);
  private readonly blocksData = new Float32Array(BLOCKS_FLOATS);

  constructor(private readonly gl: WebGL2RenderingContext, private readonly cache: GlStateCache) {
    this.frameBuffer = gl.createBuffer()!;
    this.blocksBuffer = gl.createBuffer()!;
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.frameBuffer);
    gl.bufferData(gl.COPY_WRITE_BUFFER, FRAME_BYTES, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.blocksBuffer);
    gl.bufferData(gl.COPY_WRITE_BUFFER, BLOCKS_BYTES, gl.DYNAMIC_DRAW);
    cache.note(5);
  }

  /** Pack and upload both blocks (one bufferSubData each), then bind them to their binding points through the cache. */
  update(frame: FrameUboInput, blockOrigins: ArrayLike<number>, blockCount: number, cameraPos: ArrayLike<number>, blockExtra?: ArrayLike<number>): void {
    const gl = this.gl;
    packFrame(this.frameData, frame);
    packBlocks(this.blocksData, blockOrigins, blockCount, cameraPos, blockExtra);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.frameBuffer);
    gl.bufferSubData(gl.COPY_WRITE_BUFFER, 0, this.frameData);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.blocksBuffer);
    gl.bufferSubData(gl.COPY_WRITE_BUFFER, 0, this.blocksData);
    this.cache.note(4);
    this.bind();
  }

  bind(): void {
    this.cache.bindBufferBase(UBO_BINDING_FRAME, this.frameBuffer);
    this.cache.bindBufferBase(UBO_BINDING_BLOCKS, this.blocksBuffer);
  }

  dispose(): void {
    this.gl.deleteBuffer(this.frameBuffer);
    this.gl.deleteBuffer(this.blocksBuffer);
  }
}
