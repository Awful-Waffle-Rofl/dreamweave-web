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

/**
 * `params` (W1, vividGrade) is read once a frame while the stage draws: six numbers (shaders/gradeMath.ts GRADE_PARAM_*) turn the vivid grade on, null leaves the plain grade (the program's
 * u_vivA.w stays 0). They upload only when they change, so a steady frame makes no uniform call; the locations are looked up once, at configure.
 */
export function createGradeStage(enabled: () => boolean, params: () => ArrayLike<number> | null = () => null): PostStage {
  let owner: WebGL2RenderingContext | null = null;
  let program: WebGLProgram | null = null;
  let configured = false;
  let locA: WebGLUniformLocation | null = null, locB: WebGLUniformLocation | null = null;
  /** What the program holds in u_vivA / u_vivB (8 numbers) and whether it is the vivid grade; compared before an upload. */
  const sent = new Float32Array(8);
  let sentOn = false;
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
        locA = gl.getUniformLocation(prog, 'u_vivA'); locB = gl.getUniformLocation(prog, 'u_vivB');
        sent.fill(0); sentOn = false; // a fresh program holds zeros: the plain grade
      }
      const p = params();
      if (p !== null && p.length >= 6) {
        if (!sentOn || sent[0] !== Math.fround(p[0]) || sent[1] !== Math.fround(p[1]) || sent[2] !== Math.fround(p[2]) || sent[4] !== Math.fround(p[3]) || sent[5] !== Math.fround(p[4]) || sent[6] !== Math.fround(p[5])) {
          sent[0] = p[0]; sent[1] = p[1]; sent[2] = p[2]; sent[3] = 1; sent[4] = p[3]; sent[5] = p[4]; sent[6] = p[5]; sentOn = true;
          gl.uniform4f(locA, sent[0], sent[1], sent[2], 1); gl.uniform4f(locB, sent[4], sent[5], sent[6], 0);
        }
      } else if (sentOn) {
        sent.fill(0); sentOn = false;
        gl.uniform4f(locA, 0, 0, 0, 0); gl.uniform4f(locB, 0, 0, 0, 0);
      }
      gl.bindTexture(gl.TEXTURE_2D, c.color);
      c.drawFullscreen();
    },
    contextLost(): void { program = null; configured = false; failure = null; },
    release(): void { if (program !== null) owner?.deleteProgram(program); program = null; configured = false; },
  };
}
