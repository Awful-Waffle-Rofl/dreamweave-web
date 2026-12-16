/**
 * The built-in colour grade stage (E3): one fullscreen pass, LAST in the chain (after any other stage; bloom, E1, runs before it). It declares `hdr`, so while it is enabled the scene
 * target is RGBA16F when the context can render to float (`EXT_color_buffer_float`) and RGBA8 otherwise; the grade runs on either. The HDR light ceiling (E5, Frame.look.y) is the
 * other half: it lifts the land and mesh light clamp so a sunlit surface can go above 1.0 for this stage's shoulder to roll off; the host only asks for it while the target is float
 * (`frame.ts`), so on RGBA8 the ceiling stays 1.0 and the grade still runs.
 *
 * Which pixels are lit is `enabled`, read once a frame before the world is drawn; the chain registers it with `() => this.grade` and the host writes `PostChain.grade` from the `grade`
 * effect every frame (dreamweave/acgl2/gradeHost.ts).
 *
 * `needsScene`: when the bloom ran first the grade's light-source restore reads the world as it was before the bloom (a second program, GRADE_SCENE_FRAGMENT); the chain keeps that
 * texture intact. Bloom off: the grade is the first stage, `ctx.scene === ctx.color`, and the original program runs exactly as in E5+E3.
 */
import type { PostStage, PostStageContext } from './PostStage.js';
import { compilePostProgram } from './shaders.js';
import { GRADE_EXPOSURE, GRADE_FRAGMENT, GRADE_SATURATION, GRADE_SCENE_FRAGMENT, gradeAddendFragment } from '../shaders/grade.js';

export const GRADE_STAGE_ID = 'grade';
/** Run order: after every other stage a later effect adds (bloom is below this). */
export const GRADE_STAGE_ORDER = 1000;

export function createGradeStage(enabled: () => boolean): PostStage {
  let owner: WebGL2RenderingContext | null = null;
  let program: WebGLProgram | null = null;
  /** The variant for a frame where a stage (the bloom) ran first: it reads the scene for the light-source restore. Compiled the first time such a frame draws; absent while the bloom is off. */
  let sceneProgram: WebGLProgram | null = null;
  /** The variant for a frame where the bloom left its composite to this pass (`ctx.addend`): the level textures are added to the picture before the grade. Compiled on the first such frame, for that many levels. */
  let addendProgram: WebGLProgram | null = null;
  let addendLevels = 0;
  return {
    id: GRADE_STAGE_ID,
    order: GRADE_STAGE_ORDER,
    hdr: true,
    direct: true, // the grade clamps its output to 0..1: it is the last stage and draws onto the canvas itself (PostStage.direct)
    needsScene: true,
    acceptsAddend: true,
    enabled,
    render(c: PostStageContext): void {
      const gl = c.gl;
      const ad = c.addend;
      if (ad.count > 0) {
        // The bloom ran first and drew no picture: the input is the scene, the levels are added to it, and the restore reads the same scene.
        if (addendProgram !== null && addendLevels !== ad.count) { gl.deleteProgram(addendProgram); addendProgram = null; }
        if (addendProgram === null) {
          owner = gl; addendLevels = ad.count; addendProgram = compilePostProgram(gl, gradeAddendFragment(ad.count));
          gl.useProgram(addendProgram);
          gl.uniform1i(gl.getUniformLocation(addendProgram, 'u_color'), 0);
          for (let i = 0; i < ad.count; i++) gl.uniform1i(gl.getUniformLocation(addendProgram, `u_b${i}`), 1 + i);
          gl.uniform4fv(gl.getUniformLocation(addendProgram, 'u_w'), ad.weights);
          gl.uniform2f(gl.getUniformLocation(addendProgram, 'u_grade'), GRADE_EXPOSURE, GRADE_SATURATION);
        }
        gl.useProgram(addendProgram);
        gl.bindTexture(gl.TEXTURE_2D, c.color);
        for (let i = 0; i < ad.count; i++) { gl.activeTexture(gl.TEXTURE0 + 1 + i); gl.bindTexture(gl.TEXTURE_2D, ad.textures[i]); }
        c.drawFullscreen();
        for (let i = 0; i < ad.count; i++) { gl.activeTexture(gl.TEXTURE0 + 1 + i); gl.bindTexture(gl.TEXTURE_2D, null); }
        gl.activeTexture(gl.TEXTURE0);
        return;
      }
      if (c.scene === c.color) {
        // The grade is the first stage (or alone): its input is the scene. The E5+E3 path, call for call.
        if (program === null) {
          owner = gl; program = compilePostProgram(gl, GRADE_FRAGMENT);
          gl.useProgram(program);
          gl.uniform1i(gl.getUniformLocation(program, 'u_color'), 0); // once: the program keeps them (nothing is looked up per frame)
          gl.uniform2f(gl.getUniformLocation(program, 'u_grade'), GRADE_EXPOSURE, GRADE_SATURATION);
        }
        gl.useProgram(program);
        gl.bindTexture(gl.TEXTURE_2D, c.color);
        c.drawFullscreen();
        return;
      }
      if (sceneProgram === null) {
        owner = gl; sceneProgram = compilePostProgram(gl, GRADE_SCENE_FRAGMENT);
        gl.useProgram(sceneProgram);
        gl.uniform1i(gl.getUniformLocation(sceneProgram, 'u_color'), 0);
        gl.uniform1i(gl.getUniformLocation(sceneProgram, 'u_scene'), 1);
        gl.uniform2f(gl.getUniformLocation(sceneProgram, 'u_grade'), GRADE_EXPOSURE, GRADE_SATURATION);
      }
      gl.useProgram(sceneProgram);
      gl.bindTexture(gl.TEXTURE_2D, c.color);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, c.scene);
      c.drawFullscreen();
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
    },
    contextLost(): void { program = null; sceneProgram = null; addendProgram = null; addendLevels = 0; },
    release(): void {
      if (program !== null) owner?.deleteProgram(program);
      if (sceneProgram !== null) owner?.deleteProgram(sceneProgram);
      if (addendProgram !== null) owner?.deleteProgram(addendProgram);
      program = null; sceneProgram = null; addendProgram = null; addendLevels = 0;
    },
  };
}
