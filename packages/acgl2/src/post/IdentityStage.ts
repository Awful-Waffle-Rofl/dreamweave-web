/**
 * The built-in identity stage: an exact copy of its input into its output, one fullscreen pass. It exists so the chain's own cost and correctness can be measured and tested
 * (the chain registers one, switched on only by `PostChain.debug === 'identity'`); no effect uses it and no player ever enables it.
 */
import type { PostStage, PostStageContext } from './PostStage.js';
import { POST_COPY_FRAGMENT, compilePostProgram } from './shaders.js';

export const IDENTITY_STAGE_ID = 'identity';

export function createIdentityStage(enabled: () => boolean): PostStage {
  let owner: WebGL2RenderingContext | null = null;
  let program: WebGLProgram | null = null;
  return {
    id: IDENTITY_STAGE_ID,
    order: 0,
    enabled,
    render(c: PostStageContext): void {
      const gl = c.gl;
      if (program === null) {
        owner = gl; program = compilePostProgram(gl, POST_COPY_FRAGMENT);
        gl.useProgram(program);
        gl.uniform1i(gl.getUniformLocation(program, 'u_color'), 0); // once: the program keeps it (nothing is looked up per frame)
      }
      gl.useProgram(program);
      gl.bindTexture(gl.TEXTURE_2D, c.color);
      c.drawFullscreen();
    },
    contextLost(): void { program = null; },
    release(): void { if (program !== null) owner?.deleteProgram(program); program = null; },
  };
}
