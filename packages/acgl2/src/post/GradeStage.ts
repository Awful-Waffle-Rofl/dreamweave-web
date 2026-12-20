/**
 * The built-in colour grade stage (E3): one fullscreen pass, LAST in the chain (after any other stage; bloom, E1, runs before it). It declares `hdr`, so while it is enabled the scene
 * target is RGBA16F when the context can render to float (`EXT_color_buffer_float`) and RGBA8 otherwise; the grade runs on either. The HDR light ceiling (E5, Frame.look.y) is the
 * other half: it lifts the land and mesh light clamp so a sunlit surface can go above 1.0 for this stage's shoulder to roll off; the host only asks for it while the target is float
 * (`frame.ts`), so on RGBA8 the ceiling stays 1.0 and the grade still runs.
 *
 * Which pixels are lit is `enabled`, read once a frame before the world is drawn; the chain registers it with `() => this.grade` and the host writes `PostChain.grade` from the `grade` effect every frame (dreamweave/acgl2/gradeHost.ts).
 *
 * Ultra's linear light (U1): when the host also asks for `linear` (`PostChain.linearLight`, the `linearLight` effect) the stage is enabled even with the `grade` effect off, because it is then the
 * ENCODE of a linear scene target: it declares `linearOutput` and is never inlined. On a frame whose scene target really is float (`ctx.linear`) it runs the linear program
 * (`GRADE_LINEAR_FRAGMENT`: encode, then the same grade on the encoded value, or the encode alone when the `grade` effect is off); on any other frame it runs the gamma grade as before.
 */
import type { PostStage, PostStageContext } from './PostStage.js';
import { compilePostProgram } from './shaders.js';
import { GRADE_EXPOSURE, GRADE_FRAGMENT, GRADE_LINEAR_FRAGMENT, GRADE_SATURATION } from '../shaders/grade.js';

export const GRADE_STAGE_ID = 'grade';
/** Run order: after every other stage a later effect adds (bloom is below this). */
export const GRADE_STAGE_ORDER = 1000;

export function createGradeStage(enabled: () => boolean, linear: () => boolean = () => false): PostStage {
  let owner: WebGL2RenderingContext | null = null;
  let program: WebGLProgram | null = null;
  let linearProgram: WebGLProgram | null = null;
  let configured = false;
  let linearConfigured = false;
  /** The linear program's `u_grade` location (looked up once at link: a lookup returns a new object each call) and the grade-on flag last written (-1 = none yet). */
  let uLinearGrade: WebGLUniformLocation | null = null;
  let linearGradeOn = -1;
  /** The program failed to link: the grade stays off for this context (a context restore forgets it), so a driver that refuses it is asked once, not every frame. */
  let failure: string | null = null;
  /** The linear program failed to link: linear light stays off for this context (the gamma grade is unaffected). */
  let linearFailure: string | null = null;
  const link = (gl: WebGL2RenderingContext): WebGLProgram => { const p = compilePostProgram(gl, GRADE_FRAGMENT); owner = gl; program = p; configured = false; return p; };
  const linkLinear = (gl: WebGL2RenderingContext): WebGLProgram => { const p = compilePostProgram(gl, GRADE_LINEAR_FRAGMENT); owner = gl; linearProgram = p; linearConfigured = false; uLinearGrade = gl.getUniformLocation(p, 'u_grade'); linearGradeOn = -1; return p; };
  return {
    id: GRADE_STAGE_ID,
    order: GRADE_STAGE_ORDER,
    hdr: true,
    get inlineable(): boolean { return !linear() || linearFailure !== null; }, // the programs have grade twins (shaders/gradeInline.ts): alone, this stage is dropped for them, unless it is the linear encode
    get linearOutput(): boolean { return linear() && linearFailure === null; },
    direct: true, // the grade clamps its output to 0..1: it is the last stage and draws onto the canvas itself (PostStage.direct)
    gammaIdle: () => !enabled() || failure !== null, // asked only on a frame that is not linear: with the `grade` effect off the stage was there for linear light alone, and a gamma program that failed to link has nothing to draw
    enabled: () => enabled() || (linear() && linearFailure === null),
    /**
     * The program variant rule: the link happens here, before the world is drawn, and a failed link turns off the grade alone. The chain then leaves the stage out (`active()` counts it as
     * not enabled), so a frame that asked for the grade is the canvas frame: no scene target, no float target (the host lowers the HDR ceiling `Frame.look.y` to 1 for a frame without
     * one, frame.ts), `Acgl2.health` untouched. Said once; `contextLost` clears the verdict. The linear program is linked too while linear light is asked for; its failure turns linear light off
     * (the stage then runs as the gamma grade, or not at all when only linear light wanted it), said once.
     */
    prepare(gl: WebGL2RenderingContext, log: (msg: string) => void): boolean {
      if (linear() && linearFailure === null && linearProgram === null) {
        try { linkLinear(gl); } catch (err) {
          linearFailure = err instanceof Error ? err.message : String(err);
          linearProgram = null;
          log(`[acgl2] the linear-light grade program failed to link; linear light is off (${linearFailure})`);
        }
      }
      const linearOk = linear() && linearFailure === null; // a healthy linear program keeps the stage alive whatever happens to the gamma one
      if (!enabled()) return linearOk; // the linear encode alone: no gamma program is needed
      if (failure !== null) return linearOk;
      if (program !== null) return true;
      try { link(gl); } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
        program = null;
        log(`[acgl2] the colour grade program failed to link; the gamma grade and the HDR light ceiling are off (${failure})`);
        return linearOk;
      }
      return true;
    },
    render(c: PostStageContext): void {
      const gl = c.gl;
      if (c.linear === true) {
        const lp = linearProgram ?? linkLinear(gl);
        gl.useProgram(lp);
        if (!linearConfigured) {
          linearConfigured = true;
          gl.uniform1i(gl.getUniformLocation(lp, 'u_color'), 0);
        }
        const on = enabled() ? 1 : 0;
        if (on !== linearGradeOn) { linearGradeOn = on; gl.uniform3f(uLinearGrade, GRADE_EXPOSURE, GRADE_SATURATION, on); } // only when the `grade` effect flips
        gl.bindTexture(gl.TEXTURE_2D, c.color);
        c.drawFullscreen();
        return;
      }
      const prog = program ?? link(gl); // a chain always calls `prepare` first; a caller that drives `render` itself still gets a program (and a throw on a failed link)
      gl.useProgram(prog);
      if (!configured) {
        configured = true;
        gl.uniform1i(gl.getUniformLocation(prog, 'u_color'), 0); // once: the program keeps them (nothing is looked up per frame)
        gl.uniform2f(gl.getUniformLocation(prog, 'u_grade'), GRADE_EXPOSURE, GRADE_SATURATION);
      }
      gl.bindTexture(gl.TEXTURE_2D, c.color);
      c.drawFullscreen();
    },
    contextLost(): void { program = null; linearProgram = null; uLinearGrade = null; configured = false; linearConfigured = false; failure = null; linearFailure = null; },
    release(): void {
      if (program !== null) owner?.deleteProgram(program);
      if (linearProgram !== null) owner?.deleteProgram(linearProgram);
      program = null; linearProgram = null; uLinearGrade = null; configured = false; linearConfigured = false;
    },
  };
}
