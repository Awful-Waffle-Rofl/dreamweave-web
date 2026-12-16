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
import { compilePostProgram } from './shaders.js';
import { GRADE_EXPOSURE, GRADE_FRAGMENT, GRADE_SATURATION } from '../shaders/grade.js';

export const GRADE_STAGE_ID = 'grade';
/** Run order: after every other stage a later effect adds (bloom is below this). */
export const GRADE_STAGE_ORDER = 1000;

export function createGradeStage(enabled: () => boolean): PostStage {
  let owner: WebGL2RenderingContext | null = null;
  let program: WebGLProgram | null = null;
  let configured = false;
  /** The program failed to link: the grade stays off for this context (a context restore forgets it), so a driver that refuses it is asked once, not every frame. */
  let failure: string | null = null;
  const link = (gl: WebGL2RenderingContext): WebGLProgram => { const p = compilePostProgram(gl, GRADE_FRAGMENT); owner = gl; program = p; configured = false; return p; };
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
    contextLost(): void { program = null; configured = false; failure = null; },
    release(): void { if (program !== null) owner?.deleteProgram(program); program = null; configured = false; },
  };
}
