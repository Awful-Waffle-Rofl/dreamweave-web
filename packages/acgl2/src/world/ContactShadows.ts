/**
 * Contact (blob) shadows (Enhanced V3): a soft dark ellipse on the ground under each creature and player, drawn in ONE instanced draw at the end of `drawOpaque`. NOT retail.
 *
 * The interface is data only. The host (dreamweave/acgl2/contactShadowHost.ts) decides which objects get one and where the ground is, and writes the instances to a three-free record
 * (world-geom records/contactShadow.ts); the frame input carries it as `FrameInput.contactShadows`. This class knows nothing about objects: per instance it takes the ellipse's
 * centre on the ground, its two semi-axis vectors (3-D, so the quad lies in the slope) and an opacity, all in world metres. `stage` (called by `Acgl2.beginFrame`) copies them into the
 * instance buffer camera-relative, fades each with its distance from the camera so none outlives the object draw distance (a shadow under an object that is no longer drawn would be
 * a ghost), and counts what survived. `draw` issues the one `drawElementsInstanced`.
 *
 * Off = nothing: no `contactShadows` in the frame input (or a count of 0) means `stage` returns 0 and `draw` returns before it binds a program, a buffer or any state.
 *
 * The state: depth test LEQUAL, no depth write, blend SRC_ALPHA / ONE_MINUS_SRC_ALPHA, a polygon offset (-2, -2) so a shadow lying on the terrain wins the z-fight (the host also lifts
 * the quad a few centimetres). A draw before the alpha list: translucent surfaces and particles draw over a shadow, not under it.
 */
import type { GlStateCache } from '../gl/GlStateCache.js';
import type { LinkedProgram } from '../gl/ProgramSet.js';
import type { Executor, ExecPipeline } from '../draw/Executor.js';

/** Instances the buffer holds (a frame with more draws the first CONTACT_SHADOW_MAX the host listed: the host lists (the nearest ones, unordered)). */
export const CONTACT_SHADOW_MAX = 64;
/** Floats per instance in the host's list: centre xyz, semi-axis a xyz, semi-axis b xyz, opacity. */
export const CONTACT_SHADOW_FLOATS = 10;
/** The fade with distance from the camera: full up to this fraction of the cap distance, gone at the cap (`smoothstep`). */
export const CONTACT_FADE_START = 0.7;
/** The cap distance when the frame input names none (metres; the retail default object draw distance is of this order). */
export const CONTACT_DEFAULT_CAP_M = 60;
/** Instances whose opacity is under this after the fade are not drawn. */
export const CONTACT_MIN_ALPHA = 0.004;

/** What the host hands acgl2 per frame (`FrameInput.contactShadows`): `count` instances of CONTACT_SHADOW_FLOATS each in `data`, world coordinates (f64). */
export interface ContactShadowInput {
  count: number;
  data: ArrayLike<number>;
}

export interface ContactShadowStats {
  /** Instances the host listed, and the ones that survived the fade (drawn) in the last staged frame. */
  listed: number;
  drawn: number;
  /** Draw calls made by the last `draw` (0 or 1). */
  draws: number;
}

export interface ContactShadowDeps {
  gl: WebGL2RenderingContext;
  cache: GlStateCache;
  executor: Executor;
  /** The linked `contact` program (replaced when the context is restored), or null while the programs are not linked. */
  program(): LinkedProgram | null;
  /** Bind the Frame block (the world's uniform buffers). */
  bindFrame(): void;
}

export class ContactShadowPass {
  private readonly staged = new Float32Array(CONTACT_SHADOW_MAX * CONTACT_SHADOW_FLOATS);
  private n = 0;
  private listed = 0;
  private draws = 0;
  private vao: WebGLVertexArrayObject | null = null;
  private vbo: WebGLBuffer | null = null;
  private ibo: WebGLBuffer | null = null;
  private pipeline: ExecPipeline | null = null;
  private pipelineProgram: WebGLProgram | null = null;

  constructor(private readonly d: ContactShadowDeps) {}

  get stats(): ContactShadowStats { return { listed: this.listed, drawn: this.n, draws: this.draws }; }

  /**
   * Copy the frame's list in, camera-relative (the draw's own frame), with the distance fade applied. `cam` is the frame's camera position (f64), `capM` the distance the shadows are gone at
   * (the frame's degrade distance). `anchor` (the character, `FrameInput.anchorChar`) is where the fade measures from, distance rule P7: a continuous fade keyed to the character does not
   * move when the camera turns on its boom; absent (Map View, before login) it measures from the camera, as before. Returns the instances that will draw. Allocates nothing.
   */
  stage(input: ContactShadowInput | null | undefined, cam: ArrayLike<number>, capM: number | undefined, anchor?: ArrayLike<number>): number {
    this.n = 0; this.listed = 0;
    if (!input || !(input.count > 0)) return 0;
    const cap = capM !== undefined && capM > 0 ? capM : CONTACT_DEFAULT_CAP_M;
    const d = input.data, out = this.staged, F = CONTACT_SHADOW_FLOATS;
    const count = Math.min(input.count | 0, CONTACT_SHADOW_MAX, Math.floor(d.length / F));
    this.listed = count;
    const near = cap * CONTACT_FADE_START;
    const from = anchor !== undefined ? anchor : cam;
    let k = 0;
    for (let i = 0; i < count; i++) {
      const s = i * F;
      const rx = d[s] - cam[0], ry = d[s + 1] - cam[1], rz = d[s + 2] - cam[2];
      const fx = d[s] - from[0], fy = d[s + 1] - from[1], fz = d[s + 2] - from[2];
      const dist = Math.sqrt(fx * fx + fy * fy + fz * fz);
      let a = d[s + 9];
      if (dist > near) {
        const t = Math.min(1, (dist - near) / (cap - near));
        a *= 1 - t * t * (3 - 2 * t);
      }
      if (!(a >= CONTACT_MIN_ALPHA)) continue;
      const o = k * F;
      out[o] = rx; out[o + 1] = ry; out[o + 2] = rz;
      for (let j = 3; j < 9; j++) out[o + j] = d[s + j];
      out[o + 9] = a;
      k++;
    }
    this.n = k;
    return k;
  }

  private build(): void {
    const gl = this.d.gl, cache = this.d.cache;
    this.vao = gl.createVertexArray(); this.vbo = gl.createBuffer(); this.ibo = gl.createBuffer();
    cache.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.staged.byteLength, gl.DYNAMIC_DRAW);
    const stride = CONTACT_SHADOW_FLOATS * 4;
    const attrs: ReadonlyArray<readonly [number, number, number]> = [[0, 3, 0], [1, 3, 12], [2, 3, 24], [3, 1, 36]];
    for (const [loc, size, off] of attrs) {
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, off);
      gl.vertexAttribDivisor(loc, 1);
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array([0, 1, 2, 2, 1, 3]), gl.STATIC_DRAW);
    cache.note(14);
  }

  private pipelineFor(prog: LinkedProgram): ExecPipeline {
    if (this.pipeline && this.pipelineProgram === prog.handle) return this.pipeline;
    const gl = this.d.gl;
    this.pipelineProgram = prog.handle;
    return this.pipeline = {
      program: prog, depthTest: true, depthWrite: false, depthFunc: gl.LEQUAL, cullBack: false, colorWrite: true, pass: 0,
      blend: { src: gl.SRC_ALPHA, dst: gl.ONE_MINUS_SRC_ALPHA, srcA: gl.ONE, dstA: gl.ONE_MINUS_SRC_ALPHA },
      polygonOffset: { factor: -2, units: -2 },
    };
  }

  /** Draw the staged instances (after the opaque world, the target still bound). Returns the draw calls made (0 or 1). Binds nothing when there is nothing to draw. */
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
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.staged, 0, this.n * CONTACT_SHADOW_FLOATS);
    cache.note(2);
    cache.drawElementsInstanced(gl.TRIANGLES, 6, gl.UNSIGNED_INT, 0, this.n);
    this.draws = 1;
    return 1;
  }

  /** The context was lost and restored: the GL objects are gone, the next draw rebuilds them. */
  contextLost(): void {
    this.vao = this.vbo = this.ibo = null;
    this.pipeline = null; this.pipelineProgram = null;
    this.n = 0;
  }

  dispose(): void {
    const gl = this.d.gl;
    if (this.vao) { this.d.cache.bindVertexArray(null); gl.deleteVertexArray(this.vao); }
    if (this.vbo) gl.deleteBuffer(this.vbo);
    if (this.ibo) gl.deleteBuffer(this.ibo);
    this.contextLost();
  }
}
