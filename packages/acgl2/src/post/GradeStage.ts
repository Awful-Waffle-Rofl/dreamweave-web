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
  return {
    id: GRADE_STAGE_ID,
    order: GRADE_STAGE_ORDER,
    hdr: true,
    direct: true, // the grade clamps its output to 0..1: it is the last stage and draws onto the canvas itself (PostStage.direct)
    enabled,
    render(c: PostStageContext): void {
      const gl = c.gl;
      if (program === null) {
        owner = gl; program = compilePostProgram(gl, GRADE_FRAGMENT);
        gl.useProgram(program);
        gl.uniform1i(gl.getUniformLocation(program, 'u_color'), 0); // once: the program keeps them (nothing is looked up per frame)
        gl.uniform2f(gl.getUniformLocation(program, 'u_grade'), GRADE_EXPOSURE, GRADE_SATURATION);
      }
      gl.useProgram(program);
      gl.bindTexture(gl.TEXTURE_2D, c.color);
      c.drawFullscreen();
    },
    contextLost(): void { program = null; },
    release(): void { if (program !== null) owner?.deleteProgram(program); program = null; },
  };
}
