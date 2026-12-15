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
  let loc: WebGLUniformLocation | null = null;
  return {
    id: IDENTITY_STAGE_ID,
    order: 0,
    enabled,
    render(c: PostStageContext): void {
      const gl = c.gl;
      if (program === null) { owner = gl; program = compilePostProgram(gl, POST_COPY_FRAGMENT); loc = gl.getUniformLocation(program, 'u_color'); }
      gl.useProgram(program);
      gl.bindTexture(gl.TEXTURE_2D, c.color);
      gl.uniform1i(loc, 0);
      c.drawFullscreen();
    },
    contextLost(): void { program = null; loc = null; },
    release(): void { if (program !== null) owner?.deleteProgram(program); program = null; loc = null; },
  };
}
