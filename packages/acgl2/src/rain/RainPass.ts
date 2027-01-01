/**
 * Falling rain drops (a trial, rain/contract.ts; NOT retail): the pass. One attribute-less instanced draw (shaders/rain.ts), drawn where the sky's front sheet is (`drawSky(t, 1)`).
 * `stage` (per frame, by `Acgl2.beginFrame`) works out the drop count and the uniforms, in doubles; `draw` uploads them and issues the draw. No uniform block and no buffer.
 * With no input, no drops or no linked program `draw` returns before any GL call. Nothing allocates per frame: the per-frame doubles travel in the typed array `at`, never as call arguments or returns.
 */
import type { GlStateCache } from '../gl/GlStateCache.js';
import type { LinkedProgram } from '../gl/ProgramSet.js';
import type { Executor, ExecPipeline } from '../draw/Executor.js';
import { uniformOf } from '../gl/Locations.js';
import { RAIN_SPEED_STEPS } from '../shaders/rain.js';
import { RAIN_BOX_M, RAIN_CENTRE_M, RAIN_DEFAULTS, RAIN_MAX_DROPS, type RainInput } from './contract.js';

/** The cells of `RainPass.at`. */
export const RAIN_AT_AMOUNT = 0, RAIN_AT_TIME = 1, RAIN_AT_HEIGHT = 2;

export interface RainDeps {
  gl: WebGL2RenderingContext;
  cache: GlStateCache;
  executor: Executor;
  /** The linked `rain` program, or null while it is not linked. */
  program(): LinkedProgram | null;
  /** Bind the Frame and Lights blocks. */
  bindFrame(): void;
}

export class RainPass {
  /** This frame's doubles, written by the owner (RAIN_AT_*): the rain sheet's opacity 0..1 and the clock before `stage`, the target's height in pixels before `draw`. */
  readonly at = new Float64Array(3);
  private n = 0;
  private draws = 0;
  private vao: WebGLVertexArrayObject | null = null;
  private pipe: ExecPipeline | null = null;
  private locFor: WebGLProgram | null = null;
  private uFall: WebGLUniformLocation | null = null;
  private uWrap: WebGLUniformLocation | null = null;
  private uCentre: WebGLUniformLocation | null = null;
  private uStreak: WebGLUniformLocation | null = null;
  private uLook: WebGLUniformLocation | null = null;
  private readonly fall = new Float32Array(3);
  private readonly wrap = new Float32Array(3);
  private readonly centre = new Float32Array(3);
  private readonly streak = new Float32Array(3);
  private readonly look = new Float32Array(2);
  /** The drops' velocity of the last staged frame, m/s (the cover's slant). */
  readonly vel = new Float64Array(3);
  /** The cover's receiver terms, written by the owner (`RainCover.receiver`); `coverShear[2]` 0 = no cover. */
  readonly coverAt = new Float32Array(3);
  readonly coverShear = new Float32Array(3);
  private uCoverAt: WebGLUniformLocation | null = null;
  private uCoverShear: WebGLUniformLocation | null = null;
  private readonly statsOut = { drops: 0, draws: 0 };

  constructor(private readonly d: RainDeps) {}

  /** The counters (one object, refreshed in place on each read, so do not keep it across frames). */
  get stats(): { readonly drops: number; readonly draws: number } {
    this.statsOut.drops = this.n; this.statsOut.draws = this.draws;
    return this.statsOut;
  }

  /**
   * This frame's drop count and uniforms. `cam` is the frame's camera position (f64), `view` its world-to-eye matrix (column-major). Returns the drops to draw: `drops * at.amount`,
   * at most RAIN_MAX_DROPS, 0 for no input. A field that is not a finite number takes the default's value.
   */
  stage(input: RainInput | null, cam: ArrayLike<number>, view: ArrayLike<number>): number {
    this.n = 0; this.draws = 0;
    if (!input) return 0;
    const opacity = this.at[RAIN_AT_AMOUNT]!, clock = this.at[RAIN_AT_TIME]!;
    const drops = Number.isFinite(input.drops) ? input.drops : RAIN_DEFAULTS.drops;
    const amount = opacity > 0 ? Math.min(1, opacity) : 0;
    const n = Math.min(RAIN_MAX_DROPS, Math.max(0, Math.round(drops * amount))) | 0;
    if (n === 0) return 0;
    const vel = this.vel;
    vel[0] = Number.isFinite(input.windX) ? input.windX : RAIN_DEFAULTS.windX;
    vel[1] = -(Number.isFinite(input.fallMps) ? input.fallMps : RAIN_DEFAULTS.fallMps);
    vel[2] = Number.isFinite(input.windZ) ? input.windZ : RAIN_DEFAULTS.windZ;
    const shutter = Number.isFinite(input.shutterSec) ? input.shutterSec : RAIN_DEFAULTS.shutterSec;
    const time = Number.isFinite(clock) ? clock : 0;
    for (let k = 0; k < 3; k++) {
      const box = RAIN_BOX_M[k]!, period = box * RAIN_SPEED_STEPS;
      const centre = -view[2 + 4 * k]! * RAIN_CENTRE_M[k]!; // the camera's forward is minus the view's third row
      this.centre[k] = centre;
      const low = (cam[k]! + this.centre[k]! - box / 2) / box;
      this.wrap[k] = low - Math.floor(low);
      const fall = (vel[k]! * time) % period;
      this.fall[k] = fall < 0 ? fall + period : fall;
      this.streak[k] = vel[k]! * shutter;
    }
    this.look[0] = Number.isFinite(input.brightness) ? input.brightness : RAIN_DEFAULTS.brightness;
    this.n = n;
    return n;
  }

  /** Draw the staged drops over the opaque world (depth tested, never written), the target bound and `at[RAIN_AT_HEIGHT]` its height. Returns the draw calls made (0 or 1). */
  draw(): number {
    if (this.n === 0) return 0;
    const prog = this.d.program();
    if (!prog) return 0;
    const gl = this.d.gl, cache = this.d.cache;
    this.vao ??= gl.createVertexArray();
    this.d.bindFrame();
    if (this.locFor !== prog.handle) {
      this.uFall = uniformOf(gl, prog.handle, 'u_rainFall');
      this.uWrap = uniformOf(gl, prog.handle, 'u_rainWrap');
      this.uCentre = uniformOf(gl, prog.handle, 'u_rainCentre');
      this.uStreak = uniformOf(gl, prog.handle, 'u_rainStreak');
      this.uLook = uniformOf(gl, prog.handle, 'u_rainLook');
      this.uCoverAt = uniformOf(gl, prog.handle, 'u_rainCoverAt');
      this.uCoverShear = uniformOf(gl, prog.handle, 'u_rainCoverShear');
      this.pipe = {
        program: prog, blend: { src: gl.SRC_ALPHA, dst: gl.ONE_MINUS_SRC_ALPHA, srcA: gl.ONE, dstA: gl.ONE_MINUS_SRC_ALPHA }, // alpha "over": an opaque target stays opaque
        depthTest: true, depthWrite: false, depthFunc: gl.LESS, cullBack: false, colorWrite: true, pass: 0,
      };
      this.locFor = prog.handle;
    }
    this.d.executor.applyPipeline(this.pipe!);
    cache.bindVertexArray(this.vao);
    this.look[1] = this.at[RAIN_AT_HEIGHT]!;
    gl.uniform3fv(this.uFall, this.fall);
    gl.uniform3fv(this.uWrap, this.wrap);
    gl.uniform3fv(this.uCentre, this.centre);
    gl.uniform3fv(this.uStreak, this.streak);
    gl.uniform2fv(this.uLook, this.look);
    gl.uniform3fv(this.uCoverAt, this.coverAt);
    gl.uniform3fv(this.uCoverShear, this.coverShear);
    cache.note(7);
    cache.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.n);
    this.draws = 1;
    return 1;
  }

  /** The context was lost: the vertex array is gone, the next draw makes another. */
  contextLost(): void {
    this.vao = null; this.pipe = null; this.locFor = null;
    this.n = 0; this.draws = 0;
  }

  dispose(): void {
    if (this.vao) { this.d.cache.bindVertexArray(null); this.d.gl.deleteVertexArray(this.vao); }
    this.contextLost();
  }
}
