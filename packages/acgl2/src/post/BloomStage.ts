/**
 * The built-in bloom stage (E1): a soft halo around very bright things (flames, spell effects, sun glints) added over the HDR picture, after the HDR ceiling and BEFORE the colour grade
 * (order 500, the grade is 1000). A port of the pre-acgl2 build's `gfx/post/bloom.ts:178` (`createBloomPass`) at 95ea11c5, which ran three's UnrealBloomPass; the shaders and the constants
 * are in `shaders/bloom.ts`. Flame cores themselves stay as the world draws them: the grade's light-source restore reads the scene from before this stage (`needsScene`), so only the
 * halo around a core is new.
 *
 * The mip chain: a half-resolution bright target, then per level a horizontal and a vertical blur target (1/2, 1/4, 1/8 of the frame: only the levels with a weight are made). Allocated
 * the first time the stage renders, resized when the drawing buffer or the scene target's format changes (the mips are RGBA16F when the scene target is, else RGBA8), freed when the stage
 * has been disabled for `idleFrames` frames (a sealed doorway does not reallocate about 15 MB at 1080p on every flip), when the chain frees its targets (`release`), and forgotten on a lost
 * context (`contextLost`). The programs outlive the targets and are deleted by `release`.
 *
 * Zero per-frame allocation: every uniform the stage sets per pass comes from a preallocated Float32Array (`uniform2fv`), the rest are set once at link, and every GL object is made at a
 * (re)build, never in a frame that has the right targets (tests/verify-acgl2-bloom-alloc.ts).
 *
 * Off: not enabled means the chain never calls `render`, and `enabled()` is the stage's only cost (a flag read and a counter).
 */
import { POST_IDLE_FRAMES } from './PostChain.js';
import type { PostStage, PostStageContext } from './PostStage.js';
import { compilePostProgram } from './shaders.js';
import {
  BLOOM_HIGH_FRAGMENT, BLOOM_KERNEL_SIZES, BLOOM_LEVEL_WEIGHTS, bloomBlurFragment, bloomCompositeFragment, bloomCompositeWeight, bloomLevelCount,
} from '../shaders/bloom.js';

export const BLOOM_STAGE_ID = 'bloom';
/** Run order: after the identity stage (0) and before the grade (1000). */
export const BLOOM_STAGE_ORDER = 500;

interface Target { tex: WebGLTexture; fb: WebGLFramebuffer }
interface Level {
  width: number; height: number;
  h: Target; v: Target;
  /** `[1 / width, 0]` and `[0, 1 / height]`: the blur direction times this level's texel size, handed to `uniform2fv` (a preallocated array, not two loose doubles). */
  stepH: Float32Array; stepV: Float32Array;
}
interface Targets {
  width: number; height: number; hdr: boolean;
  bright: Target & { width: number; height: number };
  levels: Level[];
}
interface BlurProgram { program: WebGLProgram; step: WebGLUniformLocation }

export interface BloomStageInfo {
  /** The mip targets exist. */
  allocated: boolean;
  /** The drawing buffer size the targets were made for, and the format (RGBA16F while the scene target is float). */
  width: number; height: number; format: 'rgba8' | 'rgba16f' | null;
  /** Blur levels with a target (3 with the shipped weights) and the size of each. */
  levels: Array<{ width: number; height: number }>;
  /** Textures the stage holds (bright plus a horizontal and a vertical per level). */
  textures: number;
}

export interface BloomStage extends PostStage { info(): BloomStageInfo }

export function createBloomStage(flag: () => boolean, opts: { idleFrames?: number; log?: (msg: string) => void } = {}): BloomStage {
  const log = opts.log ?? ((m: string) => console.warn(m));
  const idleFrames = opts.idleFrames ?? POST_IDLE_FRAMES;
  const nLevels = bloomLevelCount(BLOOM_LEVEL_WEIGHTS);
  let owner: WebGL2RenderingContext | null = null;
  let targets: Targets | null = null;
  let idle = 0;
  /** Setting up the programs or targets threw (a shader that will not compile, a mip framebuffer that is not complete): the stage stays off, logged once, until the context is lost. */
  let failed = false;
  let high: WebGLProgram | null = null;
  let blur: BlurProgram[] | null = null;
  let composite: WebGLProgram | null = null;
  /** The composite weight of each level (`bloomCompositeWeight`): the composite program's `u_w`, and what a fused grade gets in `ctx.addend`. */
  const compositeWeights = new Float32Array(nLevels);
  for (let i = 0; i < nLevels; i++) compositeWeights[i] = bloomCompositeWeight(BLOOM_LEVEL_WEIGHTS[i]);

  const half = (n: number): number => Math.max(1, Math.round(n / 2));

  const freeTarget = (gl: WebGL2RenderingContext, t: Target): void => { gl.deleteFramebuffer(t.fb); gl.deleteTexture(t.tex); };
  const freeTargets = (): void => {
    const t = targets;
    if (t === null) return;
    targets = null;
    const gl = owner;
    if (gl === null) return;
    freeTarget(gl, t.bright);
    for (const l of t.levels) { freeTarget(gl, l.h); freeTarget(gl, l.v); }
  };

  const makeTarget = (gl: WebGL2RenderingContext, w: number, h: number, internal: number): Target => {
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, internal, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); // the blur taps and the composite's upsample are bilinear (RGBA16F filters in core WebGL2)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fb };
  };

  const build = (gl: WebGL2RenderingContext, width: number, height: number, hdr: boolean): Targets => {
    const internal = hdr ? gl.RGBA16F : gl.RGBA8;
    let w = half(width), h = half(height);
    const bright = { ...makeTarget(gl, w, h, internal), width: w, height: h };
    const levels: Level[] = [];
    for (let i = 0; i < nLevels; i++) {
      levels.push({
        width: w, height: h, h: makeTarget(gl, w, h, internal), v: makeTarget(gl, w, h, internal),
        stepH: new Float32Array([1 / w, 0]), stepV: new Float32Array([0, 1 / h]),
      });
      w = half(w); h = half(h);
    }
    const t: Targets = { width, height, hdr, bright, levels };
    // Every target once, here, so a driver that refuses the format fails at the build and not as a black frame.
    const all: Target[] = [bright];
    for (const l of levels) all.push(l.h, l.v);
    for (const x of all) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, x.fb);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== 0x8cd5) {
        targets = t; freeTargets();
        throw new Error(`acgl2 bloom: a mip framebuffer is incomplete (0x${status.toString(16)}, ${hdr ? 'rgba16f' : 'rgba8'}, ${width} x ${height})`);
      }
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
    return t;
  };

  const compile = (gl: WebGL2RenderingContext): void => {
    high = compilePostProgram(gl, BLOOM_HIGH_FRAGMENT);
    gl.useProgram(high);
    gl.uniform1i(gl.getUniformLocation(high, 'u_color'), 0);
    gl.uniform1i(gl.getUniformLocation(high, 'u_depth'), 1);
    const progs: BlurProgram[] = [];
    for (let i = 0; i < nLevels; i++) {
      const program = compilePostProgram(gl, bloomBlurFragment(BLOOM_KERNEL_SIZES[i]));
      gl.useProgram(program);
      gl.uniform1i(gl.getUniformLocation(program, 'u_tex'), 0);
      progs.push({ program, step: gl.getUniformLocation(program, 'u_step')! });
    }
    blur = progs;
    composite = compilePostProgram(gl, bloomCompositeFragment(nLevels));
    gl.useProgram(composite);
    gl.uniform1i(gl.getUniformLocation(composite, 'u_color'), 0);
    for (let i = 0; i < nLevels; i++) gl.uniform1i(gl.getUniformLocation(composite, `u_b${i}`), 1 + i);
    const w = compositeWeights;
    const wLoc = gl.getUniformLocation(composite, 'u_w');
    if (nLevels === 1) gl.uniform1fv(wLoc, w); else if (nLevels === 2) gl.uniform2fv(wLoc, w); else if (nLevels === 3) gl.uniform3fv(wLoc, w); else gl.uniform4fv(wLoc, w);
  };

  /** Bind `tex` on texture unit `unit` and leave unit 0 active again (the chain's contract for a stage). */
  const bindOn = (gl: WebGL2RenderingContext, unit: number, tex: WebGLTexture | null): void => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.activeTexture(gl.TEXTURE0);
  };

  return {
    id: BLOOM_STAGE_ID,
    order: BLOOM_STAGE_ORDER,
    hdr: true,
    needsDepth: true, // the sky mask reads the scene depth
    fuses: true, // with the grade right after it the composite is the grade's (PostStage.fuses): the mips are all this stage draws
    enabled(): boolean {
      if (failed) return false;
      if (flag()) { idle = 0; return true; }
      if (targets !== null && ++idle >= idleFrames) freeTargets();
      return false;
    },
    render(c: PostStageContext): void {
      const gl = c.gl;
      owner = gl;
      try {
        if (high === null) compile(gl);
        if (targets === null || targets.width !== c.width || targets.height !== c.height || targets.hdr !== c.hdr) {
          freeTargets();
          targets = build(gl, c.width, c.height, c.hdr);
        }
      } catch (err) {
        // Nothing has been drawn yet (this frame's output for the bloom's slot is the one frame that is wrong); from the next frame `enabled()` is false and the chain runs without it.
        failed = true;
        freeTargets();
        log(`[acgl2] the bloom could not be set up (${err instanceof Error ? err.message : String(err)}): it is off until the context is rebuilt`);
        return;
      }
      const t = targets, bl = blur!;
      // 1. the bright pass at half resolution: picture on unit 0, scene depth on unit 1
      gl.useProgram(high);
      gl.bindTexture(gl.TEXTURE_2D, c.color);
      bindOn(gl, 1, c.depth);
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.bright.fb);
      gl.viewport(0, 0, t.bright.width, t.bright.height);
      c.drawFullscreen();
      bindOn(gl, 1, null);
      // 2. the mips: each level blurs the one before it, horizontal then vertical
      let src = t.bright.tex;
      for (let i = 0; i < t.levels.length; i++) {
        const l = t.levels[i], p = bl[i];
        gl.useProgram(p.program);
        gl.viewport(0, 0, l.width, l.height);
        gl.bindTexture(gl.TEXTURE_2D, src);
        gl.bindFramebuffer(gl.FRAMEBUFFER, l.h.fb);
        gl.uniform2fv(p.step, l.stepH);
        c.drawFullscreen();
        gl.bindTexture(gl.TEXTURE_2D, l.h.tex);
        gl.bindFramebuffer(gl.FRAMEBUFFER, l.v.fb);
        gl.uniform2fv(p.step, l.stepV);
        c.drawFullscreen();
        src = l.v.tex;
      }
      // 3a. fused: the next stage adds the weighted levels to its own input; hand it the level textures and draw no picture
      if (c.fuse) {
        const a = c.addend;
        a.count = t.levels.length;
        for (let i = 0; i < t.levels.length; i++) { a.textures[i] = t.levels[i].v.tex; a.weights[i] = compositeWeights[i]; }
        return;
      }
      // 3. the composite: the picture plus the weighted levels, into the framebuffer the chain handed this stage
      gl.useProgram(composite);
      gl.bindFramebuffer(gl.FRAMEBUFFER, c.output);
      gl.viewport(0, 0, c.width, c.height);
      gl.bindTexture(gl.TEXTURE_2D, c.color);
      for (let i = 0; i < t.levels.length; i++) bindOn(gl, 1 + i, t.levels[i].v.tex);
      c.drawFullscreen();
      for (let i = 0; i < t.levels.length; i++) bindOn(gl, 1 + i, null);
    },
    contextLost(): void { failed = false; targets = null; high = null; blur = null; composite = null; owner = null; idle = 0; },
    release(): void {
      freeTargets();
      const gl = owner;
      if (gl !== null) {
        if (high !== null) gl.deleteProgram(high);
        if (blur !== null) for (const p of blur) gl.deleteProgram(p.program);
        if (composite !== null) gl.deleteProgram(composite);
      }
      high = null; blur = null; composite = null; idle = 0;
    },
    info(): BloomStageInfo {
      const t = targets;
      return {
        allocated: t !== null, width: t ? t.width : 0, height: t ? t.height : 0, format: t ? (t.hdr ? 'rgba16f' : 'rgba8') : null,
        levels: t ? t.levels.map((l) => ({ width: l.width, height: l.height })) : [], textures: t ? 1 + 2 * t.levels.length : 0,
      };
    },
  };
}
