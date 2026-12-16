/**
 * Enhanced passive grass (PoC): the pass. One attribute-less instanced draw of short blades on grassy terrain near the camera (shaders/grass.ts has the program and what it does per point;
 * grass/contract.ts the shared contract). NOT retail.
 *
 * `stage` (called by `Acgl2.beginFrame` once the `grass` program has linked) repacks the terrain window when the camera crossed a cell or a block attached or dropped (`GrassField.update`) and
 * works out the per-frame uniforms: the camera's lattice tile as an integer pair and its fraction of a tile past it, the window origin relative to the camera and the tunables. All of that is
 * done in doubles here, so big world coordinates never reach float32 and a blade's hash stays the same as the camera moves. `draw` (in `drawOpaque`, after the opaque world and before the contact
 * shadows) binds the pipeline, uploads the `Grass` block only when the window changed (or after a context loss), writes the uniforms and issues the one `drawArraysInstanced`.
 *
 * Off = nothing: no input to `stage` (or a failed program) means `n` stays 0 and `draw` returns before it binds a program, a buffer, a VAO or any state. The owner (`Acgl2`) does not even
 * make this object until a frame asks.
 *
 * Opaque: depth test LESS and write, no blend, no cull. Allocation: nothing per frame (two preallocated typed arrays hold the uniforms).
 */
import type { GlStateCache } from '../gl/GlStateCache.js';
import type { LinkedProgram } from '../gl/ProgramSet.js';
import type { Executor, ExecPipeline } from '../draw/Executor.js';
import { GRASS_BLOCK_FLOATS, GRASS_CELL_M, GRASS_MAX_RADIUS_M, UBO_BINDING_GRASS, type GrassFieldApi, type GrassInput, type GrassStats, type GrassTerrainSource } from './contract.js';
import { GRASS_I, GRASS_MAX_INSTANCES, GRASS_U, GRASS_VERTS_PER_BLADE } from '../shaders/grass.js';

/** The lowest density the pass honours (blades per square metre): a knob of 0 or less would otherwise make an infinite spacing. */
export const GRASS_MIN_DENSITY = 0.05;
/** The smallest radius the pass honours, metres. */
export const GRASS_MIN_RADIUS_M = 1;
/** The widest lattice side: 2 * maxHalf + 1 <= sqrt(GRASS_MAX_INSTANCES). */
const MAX_HALF = Math.floor((Math.floor(Math.sqrt(GRASS_MAX_INSTANCES)) - 1) / 2);

export interface GrassDeps {
  gl: WebGL2RenderingContext;
  cache: GlStateCache;
  executor: Executor;
  /** The terrain window (GrassField, or a test's stand-in): repacked in `stage`, uploaded in `draw` when it changed. */
  field: GrassFieldApi;
  /** The linked `grass` program (replaced when the context is restored), or null while it is not linked. */
  program(): LinkedProgram | null;
  /** Bind the Frame block (the world's uniform buffers). */
  bindFrame(): void;
}

/** The lattice for a request: spacing between points and the half side in points (the draw covers (2 * half + 1)^2 points). */
export interface GrassLattice { spacing: number; half: number; side: number; radius: number }

/**
 * The lattice a `GrassInput` asks for: spacing `1 / sqrt(density)`, radius clamped to [GRASS_MIN_RADIUS_M, GRASS_MAX_RADIUS_M], half = ceil(radius / spacing). A request that would submit more
 * than GRASS_MAX_INSTANCES points widens the spacing (a lower density) instead, so the draw cannot grow without bound. Non-finite fields fall back to the defaults' values. Writes into `out`.
 */
export function grassLattice(density: number, radiusM: number, out: GrassLattice): GrassLattice {
  const d = Number.isFinite(density) ? Math.max(density, GRASS_MIN_DENSITY) : GRASS_MIN_DENSITY;
  const r = Number.isFinite(radiusM) ? Math.min(Math.max(radiusM, GRASS_MIN_RADIUS_M), GRASS_MAX_RADIUS_M) : GRASS_MIN_RADIUS_M;
  let spacing = 1 / Math.sqrt(d);
  if (r / spacing > MAX_HALF) spacing = r / MAX_HALF;
  const half = Math.min(MAX_HALF, Math.ceil(r / spacing - 1e-9)); // the epsilon: r / (r / MAX_HALF) can land a hair above MAX_HALF
  out.spacing = spacing; out.half = half; out.side = 2 * half + 1; out.radius = r;
  return out;
}

const clamp01 = (v: number): number => (v > 0 ? (v < 1 ? v : 1) : 0);

export class GrassPass {
  private readonly uni = new Float32Array(16);
  private readonly ints = new Int32Array(4);
  private readonly lat: GrassLattice = { spacing: 1, half: 0, side: 1, radius: 1 };
  private n = 0;
  private draws = 0;
  private dirty = true;
  private vao: WebGLVertexArrayObject | null = null;
  private ubo: WebGLBuffer | null = null;
  private pipeline: ExecPipeline | null = null;
  private pipelineProgram: WebGLProgram | null = null;
  private locProgram: WebGLProgram | null = null;
  private locI: WebGLUniformLocation | null = null;
  private locG: WebGLUniformLocation | null = null;
  /** Block uploads since creation (tests). */
  uploads = 0;

  constructor(private readonly d: GrassDeps) {}

  private readonly statsOut: GrassStats = { instances: 0, draws: 0, rebuilds: 0 };
  /** The counters (one object, refreshed in place on each read: it allocates nothing, so do not keep it across frames). */
  get stats(): GrassStats {
    const s = this.statsOut;
    s.instances = this.n; s.draws = this.draws; s.rebuilds = this.d.field.rebuilds;
    return s;
  }

  /**
   * Repack the window (when the camera's cell or the source's generation changed) and compute this frame's uniforms. `cam` is the frame's camera position (f64). Returns the instances that will
   * draw (0 for no input). Allocates nothing.
   */
  stage(input: GrassInput | null | undefined, cam: ArrayLike<number>, src: GrassTerrainSource): number {
    this.n = 0;
    if (!input) return 0;
    const field = this.d.field;
    if (field.update(cam[0], cam[2], src)) this.dirty = true;
    const lat = grassLattice(input.density, input.radiusM, this.lat);
    const sp = lat.spacing;
    const tx = Math.floor(cam[0] / sp), tz = Math.floor(cam[2] / sp);
    const u = this.uni, i = this.ints;
    i[GRASS_I.tileX] = tx; i[GRASS_I.tileZ] = tz; i[GRASS_I.side] = lat.side; i[GRASS_I.half] = lat.half;
    u[GRASS_U.fracX] = cam[0] / sp - tx; u[GRASS_U.fracZ] = cam[2] / sp - tz; u[GRASS_U.spacing] = sp; u[GRASS_U.radius] = lat.radius;
    u[GRASS_U.winX] = field.originVx * GRASS_CELL_M - cam[0]; u[GRASS_U.winZ] = field.originVz * GRASS_CELL_M - cam[2];
    u[GRASS_U.camY] = cam[1]; u[GRASS_U.time] = Number.isFinite(input.timeSec) ? input.timeSec : 0;
    u[GRASS_U.height] = Number.isFinite(input.heightM) ? Math.max(input.heightM, 0) : 0; u[GRASS_U.width] = Number.isFinite(input.widthM) ? Math.max(input.widthM, 0) : 0;
    u[GRASS_U.farDensity] = clamp01(input.farDensity); u[GRASS_U.wind] = Number.isFinite(input.wind) ? Math.max(input.wind, 0) : 0;
    u[GRASS_U.fade] = clamp01(input.fadeFraction); u[13] = 0; u[14] = 0; u[15] = 0;
    this.n = lat.side * lat.side;
    return this.n;
  }

  private build(): void {
    const gl = this.d.gl, cache = this.d.cache;
    this.vao = gl.createVertexArray();
    this.ubo = gl.createBuffer();
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.ubo);
    gl.bufferData(gl.COPY_WRITE_BUFFER, GRASS_BLOCK_FLOATS * 4, gl.DYNAMIC_DRAW);
    cache.note(3);
    this.dirty = true;
  }

  private pipelineFor(prog: LinkedProgram): ExecPipeline {
    if (this.pipeline && this.pipelineProgram === prog.handle) return this.pipeline;
    const gl = this.d.gl;
    this.pipelineProgram = prog.handle;
    return this.pipeline = {
      program: prog, blend: null, depthTest: true, depthWrite: true, depthFunc: gl.LESS, cullBack: false, colorWrite: true, pass: 0,
    };
  }

  /** Draw the staged lattice (after the opaque world, the target still bound). Returns the draw calls made (0 or 1). Binds nothing when there is nothing to draw. */
  draw(): number {
    this.draws = 0;
    if (this.n === 0) return 0;
    const prog = this.d.program();
    if (!prog) return 0;
    const gl = this.d.gl, cache = this.d.cache;
    if (!this.vao) this.build();
    this.d.bindFrame();
    this.d.executor.applyPipeline(this.pipelineFor(prog));
    cache.bindVertexArray(this.vao);
    cache.bindBufferBase(UBO_BINDING_GRASS, this.ubo);
    if (this.dirty) {
      gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.ubo);
      gl.bufferSubData(gl.COPY_WRITE_BUFFER, 0, this.d.field.data);
      cache.note(2);
      this.dirty = false;
      this.uploads++;
    }
    if (this.locProgram !== prog.handle) {
      this.locProgram = prog.handle;
      this.locI = gl.getUniformLocation(prog.handle, 'u_gI');
      this.locG = gl.getUniformLocation(prog.handle, 'u_g');
    }
    gl.uniform4iv(this.locI, this.ints);
    gl.uniform4fv(this.locG, this.uni);
    cache.note(2);
    cache.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, GRASS_VERTS_PER_BLADE, this.n);
    this.draws = 1;
    return 1;
  }

  /** This frame's draw is skipped on purpose (the indoor split): nothing is drawn, and the counters say so. */
  idle(): void { this.draws = 0; }

  /** The context was lost and restored: the GL objects are gone, the next draw rebuilds them and uploads the window again. */
  contextLost(): void {
    this.vao = this.ubo = null;
    this.pipeline = null; this.pipelineProgram = null;
    this.locProgram = null; this.locI = this.locG = null;
    this.dirty = true;
    this.n = 0;
  }

  dispose(): void {
    const gl = this.d.gl;
    if (this.ubo) { this.d.cache.bindBufferBase(UBO_BINDING_GRASS, null); gl.deleteBuffer(this.ubo); }
    if (this.vao) { this.d.cache.bindVertexArray(null); gl.deleteVertexArray(this.vao); }
    this.contextLost();
  }
}
