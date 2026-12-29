/**
 * The built-in colour grade stage (E3): one fullscreen pass, LAST in the chain (after any other stage; bloom, E1, runs before it). It declares `hdr`, so while it is enabled the scene
 * target is RGBA16F when the context can render to float (`EXT_color_buffer_float`) and RGBA8 otherwise; the grade runs on either. The HDR light ceiling (E5, Frame.look.y) is the
 * other half: it lifts the land and mesh light clamp so a sunlit surface can go above 1.0 for this stage's shoulder to roll off; the host only asks for it while the target is float
 * (`frame.ts`), so on RGBA8 the ceiling stays 1.0 and the grade still runs.
 *
 * Which pixels are lit is `enabled`, read once a frame before the world is drawn; the chain registers it with `() => this.grade` and the host writes `PostChain.grade` from the `grade`
 * effect every frame (dreamweave/acgl2/gradeHost.ts).
 */
import type { PostStage, PostStageContext } from './PostStage.js';
import { compilePostProgram, queuePostProgram, type PostLink } from './shaders.js';
import { deferredLinks } from '../gl/LinkQueue.js';
import { uniformOf } from '../gl/Locations.js';
import { GRADE_EXPOSURE, GRADE_FRAGMENT, GRADE_FRAGMENT_VIVID, GRADE_SATURATION } from '../shaders/grade.js';

export const GRADE_STAGE_ID = 'grade';
/** Run order: after every other stage a later effect adds (bloom is below this). */
export const GRADE_STAGE_ORDER = 1000;

/**
 * `params` (W1, vividGrade) is read once a frame while the stage draws: six numbers (shaders/gradeMath.ts GRADE_PARAM_*) turn the vivid grade on, null keeps the plain grade. The vivid grade is a
 * SEPARATE program (GRADE_FRAGMENT_VIVID), linked the first frame the parameters are non-null; the plain program, GRADE_FRAGMENT, is the text it always was and is what runs with the effect off.
 * A vivid link that fails is said once and leaves the stage on the plain program (the effect off). Parameters upload only when they change, locations looked up once per program.
 */
export function createGradeStage(enabled: () => boolean, params: () => ArrayLike<number> | null = () => null): PostStage & { readonly vividLinkMs: number } {
  let owner: WebGL2RenderingContext | null = null;
  let program: WebGLProgram | null = null;
  let configured = false;
  let vivid: WebGLProgram | null = null, vividConfigured = false, vividFailure: string | null = null;
  let locA: WebGLUniformLocation | null = null, locB: WebGLUniformLocation | null = null;
  /** What the vivid program holds in u_vivA / u_vivB (8 numbers), compared (in f32) before an upload; `sentValid` is false for a fresh program. */
  const sent = new Float32Array(8);
  let sentValid = false;
  /** Milliseconds the vivid program took to compile and link (the synchronous path of `linkVivid`); 0 until it has. Read by the tests and the gallery tool. */
  let vividLinkMs = 0;
  /** The program failed to link: the grade stays off for this context (a context restore forgets it), so a driver that refuses it is asked once, not every frame. */
  let failure: string | null = null;
  const link = (gl: WebGL2RenderingContext): WebGLProgram => { const p = compilePostProgram(gl, GRADE_FRAGMENT); owner = gl; program = p; configured = false; return p; };
  /** Compile and link the vivid program (synchronously: one small fullscreen program), timed; a failure is said once and keeps the stage on the plain program. */
  const linkVivid = (gl: WebGL2RenderingContext): void => {
    const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
    try { vivid = compilePostProgram(gl, GRADE_FRAGMENT_VIVID); vividConfigured = false; sentValid = false; owner = gl; } catch (err) {
      vividFailure = err instanceof Error ? err.message : String(err);
      vivid = null;
      console.warn(`[acgl2] the vivid colour grade program failed to link; the vivid grade is off (${vividFailure})`);
    }
    vividLinkMs = typeof performance !== 'undefined' ? performance.now() - t0 : 0;
  };
  // Queue mode (gl/LinkQueue.ts): the two links on their way. A program joins the stage once it has linked; nothing waits.
  let plainLink: PostLink | null = null, vividLink: PostLink | null = null;
  /** Take what the queue has finished. True when the plain program is there. */
  const takeQueued = (gl: WebGL2RenderingContext, log: (msg: string) => void): boolean => {
    const links = deferredLinks(gl)!;
    owner = gl;
    if (program === null) {
      plainLink ??= queuePostProgram(gl, links, 'grade', GRADE_FRAGMENT);
      if (plainLink.failure !== null) { failure = plainLink.failure; log(`[acgl2] the colour grade program failed to link; the grade and the HDR light ceiling are off (${failure})`); return false; }
      program = plainLink.program; configured = false;
    }
    const p = params();
    if (p !== null && p.length >= 6 && vivid === null && vividFailure === null) {
      vividLink ??= queuePostProgram(gl, links, 'gradeVivid', GRADE_FRAGMENT_VIVID);
      if (vividLink.failure !== null) { vividFailure = vividLink.failure; console.warn(`[acgl2] the vivid colour grade program failed to link; the vivid grade is off (${vividFailure})`); }
      else if (vividLink.program !== null) { vivid = vividLink.program; vividConfigured = false; sentValid = false; }
    }
    return program !== null;
  };
  return {
    id: GRADE_STAGE_ID,
    order: GRADE_STAGE_ORDER,
    hdr: true,
    inlineable: true, // the programs have grade twins (shaders/gradeInline.ts): alone, this stage is dropped for them
    direct: true, // the grade clamps its output to 0..1: it is the last stage and draws onto the canvas itself (PostStage.direct)
    enabled,
    /**
     * The program variant rule: the link happens here, before the world is drawn, and a failed link turns off the grade alone. The chain then leaves the stage out (`active()` counts it as
     * not enabled), so a frame that asked for the grade is the canvas frame: no scene target, no float target (the host lowers the HDR ceiling `Frame.look.y` to 1 for a frame without
     * one, frame.ts), `Acgl2.health` untouched. Said once; `contextLost` clears the verdict.
     */
    prepare(gl: WebGL2RenderingContext, log: (msg: string) => void): boolean {
      if (failure !== null) return false;
      if (deferredLinks(gl) !== null) return takeQueued(gl, log);
      if (program !== null) return true;
      try { link(gl); } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
        program = null;
        log(`[acgl2] the colour grade program failed to link; the grade and the HDR light ceiling are off (${failure})`);
        return false;
      }
      return true;
    },
    render(c: PostStageContext): void {
      const gl = c.gl;
      const plain = program ?? link(gl); // a chain always calls `prepare` first; a caller that drives `render` itself still gets a program (and a throw on a failed link)
      const p = params();
      let prog = plain;
      if (p !== null && p.length >= 6) {
        if (vivid === null && vividFailure === null && deferredLinks(gl) === null) linkVivid(gl);
        if (vivid !== null) prog = vivid;
      }
      gl.useProgram(prog);
      if (prog === vivid) {
        if (!vividConfigured) {
          vividConfigured = true; sentValid = false;
          gl.uniform1i(uniformOf(gl, prog, 'u_color'), 0);
          gl.uniform2f(uniformOf(gl, prog, 'u_grade'), GRADE_EXPOSURE, GRADE_SATURATION);
          locA = uniformOf(gl, prog, 'u_vivA'); locB = uniformOf(gl, prog, 'u_vivB');
        }
        const q = p!;
        if (!sentValid || sent[0] !== Math.fround(q[0]) || sent[1] !== Math.fround(q[1]) || sent[2] !== Math.fround(q[2]) || sent[4] !== Math.fround(q[3]) || sent[5] !== Math.fround(q[4]) || sent[6] !== Math.fround(q[5])) {
          sent[0] = q[0]; sent[1] = q[1]; sent[2] = q[2]; sent[3] = 1; sent[4] = q[3]; sent[5] = q[4]; sent[6] = q[5]; sentValid = true;
          gl.uniform4f(locA, sent[0], sent[1], sent[2], 1); gl.uniform4f(locB, sent[4], sent[5], sent[6], 0);
        }
      } else if (!configured) {
        configured = true;
        gl.uniform1i(uniformOf(gl, prog, 'u_color'), 0); // once: the program keeps them (nothing is looked up per frame)
        gl.uniform2f(uniformOf(gl, prog, 'u_grade'), GRADE_EXPOSURE, GRADE_SATURATION);
      }
      gl.bindTexture(gl.TEXTURE_2D, c.color);
      c.drawFullscreen();
    },
    linking(): boolean { return (plainLink !== null && plainLink.program === null && plainLink.failure === null) || (vividLink !== null && vividLink.program === null && vividLink.failure === null); },
    contextLost(): void { plainLink = null; vividLink = null; program = null; configured = false; failure = null; vivid = null; vividConfigured = false; vividFailure = null; sentValid = false; },
    release(): void {
      if (plainLink !== null) { plainLink.drop(); plainLink = null; program = null; }
      if (vividLink !== null) { vividLink.drop(); vividLink = null; vivid = null; }
      if (program !== null) owner?.deleteProgram(program); if (vivid !== null) owner?.deleteProgram(vivid); program = null; configured = false; vivid = null; vividConfigured = false; sentValid = false; },
    get vividLinkMs(): number { return vividLinkMs; },
  };
}
