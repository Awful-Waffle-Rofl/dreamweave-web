/**
 * The god rays stage (W4, the `godRays` effect, High): screen-space light shafts from the sun through the trees and buildings that stand between it and the viewer. Three passes (shaders/godRays.ts):
 * a quarter-size mask of the sky around the sun, a quarter-size radial blur of it toward the sun, and a full-size composite that adds the rays, tinted by the sun's colour, to the picture.
 *
 * It declares `needsDepth` (the sky is where the scene depth was never written) and not `hdr`, and it runs at order 900. The grade is not a stage of a frame that has rays: while the stage is enabled and
 * nothing else needs the float picture, the grade stays inline (every scene program grades its own colour, PostChain.active()), so the picture the stage reads is already graded and the rays are added
 * to it in display space. It is not `direct` and not `inlineable`: it is a real stage, so while it is enabled the world draws through the chain (the offscreen RGBA8 scene target, the resolve and the
 * stage passes). The host (dreamweave/acgl2/godRaysHost.ts) enables it only on frames that have rays to draw (the sun on or near the screen, outdoors, the sun disc shown); on every other frame
 * `enabled()` is false and the frame is the canvas frame, so those frames pay nothing for it.
 *
 * Which frames and where the sun is: `PostChain.godRays`, written by the host before `post.active()` and read here through `createGodRaysStage(() => this.post.godRays)` (the grade's `() => post.grade` is
 * the model). The stage owns its two quarter-size targets: made on the first `render` and again when the drawing buffer changes size, freed in `release()` and forgotten in `contextLost()`. Nothing is
 * allocated or looked up per frame: the program locations are read once when the program is first used, and a frame sets numbers.
 *
 * A failed link (or an incomplete target) turns off this stage alone, said once: `prepare` returns false for the rest of the context and the frame carries on without rays.
 */
import type { PostStage, PostStageContext } from './PostStage.js';
import { compilePostProgram, queuePostProgram, type PostLink } from './shaders.js';
import { deferredLinks, linkInFlight } from '../gl/LinkQueue.js';
import { uniformOf } from '../gl/Locations.js';
import {
  GODRAYS_BLUR_FRAGMENT, GODRAYS_COMPOSITE_FRAGMENT, GODRAYS_DECAY, GODRAYS_GAIN, GODRAYS_GAIN_MAX, GODRAYS_GAIN_MIN, GODRAYS_MASK_FRAGMENT, GODRAYS_REACH, GODRAYS_REACH_MAX, GODRAYS_REACH_MIN,
  GODRAYS_SKY_SHARE, GODRAYS_SKY_SHARE_MAX, GODRAYS_SKY_SHARE_MIN, GODRAYS_WINDOW,
} from '../shaders/godRays.js';

export const GODRAYS_STAGE_ID = 'godRays';
/** Run order: before the grade (1000), after nothing else the effects add. */
export const GODRAYS_STAGE_ORDER = 900;
/** The mask and the blur run at the drawing buffer's size divided by this. */
export const GODRAYS_DIVISOR = 4;

/**
 * What the host tells the stage each frame (a plain object the host rewrites in place; no allocation). `strength` 0 = no rays this frame (the stage is off); above 0 the sun's screen position is `x`, `y` (0..1
 * across the picture, y up, may be off-screen), `aspect` the picture's width over its height, `r g b` the ray tint (the sun's colour times its intensity, gamma-space, 0..1).
 */
export interface GodRaysInput {
  strength: number;
  x: number;
  y: number;
  aspect: number;
  r: number;
  g: number;
  b: number;
  /** The live knobs (shaders/godRays.ts): a negative or non-finite number is the shipped value, anything else is clamped to the knob's range (`godRaysKnob`). */
  gain?: number;
  skyShare?: number;
  reach?: number;
}

export function createGodRaysInput(): GodRaysInput { return { strength: 0, x: 0.5, y: 0.5, aspect: 1, r: 1, g: 1, b: 1, gain: -1, skyShare: -1, reach: -1 }; }

/** One knob's value: `dflt` for a missing, negative or non-finite one, else clamped to `min`..`max`. */
export function godRaysKnob(v: number | undefined, dflt: number, min: number, max: number): number {
  return v === undefined || !(v >= 0) || v === Infinity ? dflt : v < min ? min : v > max ? max : v;
}

interface Programs {
  mask: WebGLProgram; blur: WebGLProgram; comp: WebGLProgram;
  /** Locations, read once when the programs are first used (a null for a name a driver optimised away is legal: writing it is a no-op). */
  maskSun: WebGLUniformLocation | null; maskSize: WebGLUniformLocation | null; blurSun: WebGLUniformLocation | null; compTint: WebGLUniformLocation | null;
  maskWindow: WebGLUniformLocation | null; blurDecay: WebGLUniformLocation | null; compSkyShare: WebGLUniformLocation | null;
  /** The samplers are set once, on the first render that uses the program. */
  configured: boolean;
}

interface Targets {
  w: number; h: number; qw: number; qh: number;
  maskTex: WebGLTexture; raysTex: WebGLTexture; maskFb: WebGLFramebuffer; raysFb: WebGLFramebuffer;
}

const FRAMEBUFFER_COMPLETE = 0x8cd5;

export function createGodRaysStage(input: () => Readonly<GodRaysInput>): PostStage {
  let owner: WebGL2RenderingContext | null = null;
  let progs: Programs | null = null;
  let targets: Targets | null = null;
  /** The programs failed to link, or the targets are incomplete: the stage stays off for this context (a restore forgets it), so a driver that refuses it is asked once, not every frame. */
  let failure: string | null = null;
  let logged = false;
  /** The per-frame uniform values, rewritten in place: a double handed to a GL call is boxed (an allocation per number per frame), a typed array is not. */
  const maskSunV = new Float32Array(3), blurSunV = new Float32Array(2), tintV = new Float32Array(3), sizeV = new Float32Array(2);
  const windowV = new Float32Array(1), decayV = new Float32Array(1), skyShareV = new Float32Array(1);

  const link = (gl: WebGL2RenderingContext): Programs => {
    const made: WebGLProgram[] = [];
    try {
      const mask = compilePostProgram(gl, GODRAYS_MASK_FRAGMENT); made.push(mask);
      const blur = compilePostProgram(gl, GODRAYS_BLUR_FRAGMENT); made.push(blur);
      const comp = compilePostProgram(gl, GODRAYS_COMPOSITE_FRAGMENT); made.push(comp);
      owner = gl;
      return {
        mask, blur, comp,
        maskSun: gl.getUniformLocation(mask, 'u_sun'), maskSize: gl.getUniformLocation(mask, 'u_size'), blurSun: gl.getUniformLocation(blur, 'u_sun'), compTint: gl.getUniformLocation(comp, 'u_tint'),
        maskWindow: gl.getUniformLocation(mask, 'u_window'), blurDecay: gl.getUniformLocation(blur, 'u_decay'), compSkyShare: gl.getUniformLocation(comp, 'u_skyShare'),
        configured: false,
      };
    } catch (err) {
      for (const p of made) gl.deleteProgram(p);
      throw err;
    }
  };

  // Queue mode (gl/LinkQueue.ts): the three links on their way; the stage is out of the frame until all have linked.
  let queued: PostLink[] | null = null;
  const onItsWay = (l: PostLink): boolean => l.program === null && l.failure === null;
  const takeQueued = (gl: WebGL2RenderingContext): boolean => {
    const links = deferredLinks(gl)!;
    queued ??= [queuePostProgram(gl, links, 'godraysMask', GODRAYS_MASK_FRAGMENT), queuePostProgram(gl, links, 'godraysBlur', GODRAYS_BLUR_FRAGMENT), queuePostProgram(gl, links, 'godraysComposite', GODRAYS_COMPOSITE_FRAGMENT)];
    const bad = queued.find((l) => l.failure !== null);
    if (bad !== undefined) {
      failure = bad.failure;
      for (const l of queued) l.drop();
      return false;
    }
    if (queued.some((l) => l.program === null)) return false;
    const [mask, blur, comp] = [queued[0]!.program!, queued[1]!.program!, queued[2]!.program!];
    owner = gl;
    progs = {
      mask, blur, comp,
      maskSun: uniformOf(gl, mask, 'u_sun'), maskSize: uniformOf(gl, mask, 'u_size'), blurSun: uniformOf(gl, blur, 'u_sun'), compTint: uniformOf(gl, comp, 'u_tint'),
      maskWindow: uniformOf(gl, mask, 'u_window'), blurDecay: uniformOf(gl, blur, 'u_decay'), compSkyShare: uniformOf(gl, comp, 'u_skyShare'),
      configured: false,
    };
    return true;
  };

  const freeTargets = (): void => {
    const t = targets;
    targets = null;
    const gl = owner;
    if (t === null || gl === null) return;
    gl.deleteFramebuffer(t.maskFb); gl.deleteFramebuffer(t.raysFb); gl.deleteTexture(t.maskTex); gl.deleteTexture(t.raysTex);
  };

  const freePrograms = (): void => {
    const p = progs;
    progs = null;
    if (p === null || owner === null) return;
    owner.deleteProgram(p.mask); owner.deleteProgram(p.blur); owner.deleteProgram(p.comp);
  };

  /** One R8 target of `w` x `h`, linear, clamped: the mask and the rays share the recipe. Returns the texture and its framebuffer (left bound). */
  const makeTarget = (gl: WebGL2RenderingContext, w: number, h: number): { tex: WebGLTexture; fb: WebGLFramebuffer } => {
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fb };
  };

  /** The targets for a `w` x `h` drawing buffer: kept while the size stays, rebuilt when it changes. Null when the driver refuses them (the stage turns itself off). */
  const ensureTargets = (gl: WebGL2RenderingContext, w: number, h: number): Targets | null => {
    if (targets !== null && targets.w === w && targets.h === h) return targets;
    if (linkInFlight(gl)) return null; // the status check below asks the context: the picture passes through until the link is done
    freeTargets();
    const qw = Math.max(1, ((w + GODRAYS_DIVISOR - 1) / GODRAYS_DIVISOR) | 0), qh = Math.max(1, ((h + GODRAYS_DIVISOR - 1) / GODRAYS_DIVISOR) | 0); // `| 0`, not Math.ceil: an int field passed to gl.viewport stays a Smi (a double there is boxed on every call)
    const a = makeTarget(gl, qw, qh), b = makeTarget(gl, qw, qh);
    const bad = [a.fb, b.fb].some((f) => { gl.bindFramebuffer(gl.FRAMEBUFFER, f); return gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== FRAMEBUFFER_COMPLETE; });
    gl.bindTexture(gl.TEXTURE_2D, null);
    if (bad) {
      gl.deleteFramebuffer(a.fb); gl.deleteFramebuffer(b.fb); gl.deleteTexture(a.tex); gl.deleteTexture(b.tex);
      failure = `the ${qw} x ${qh} quarter-size R8 target is incomplete`;
      return null;
    }
    owner = gl;
    return targets = { w, h, qw, qh, maskTex: a.tex, raysTex: b.tex, maskFb: a.fb, raysFb: b.fb };
  };

  return {
    id: GODRAYS_STAGE_ID,
    order: GODRAYS_STAGE_ORDER,
    needsDepth: true,
    enabled(): boolean { return input().strength > 0; },
    /**
     * The link happens here, before the world is drawn: a failed link turns off this stage alone (the chain leaves it out of the frame, so a frame that asked for rays is the frame without them, the inline
     * grade included). Said once; `contextLost` clears the verdict.
     */
    prepare(gl: WebGL2RenderingContext, log: (msg: string) => void): boolean {
      if (failure !== null) return false;
      if (progs !== null) return true;
      if (deferredLinks(gl) !== null) {
        const ready = takeQueued(gl);
        if (failure !== null && !logged) { logged = true; log(`[acgl2] the god rays programs failed to link; the god rays are off (${failure})`); }
        return ready;
      }
      try { progs = link(gl); } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
        progs = null;
        if (!logged) { logged = true; log(`[acgl2] the god rays programs failed to link; the god rays are off (${failure})`); }
        return false;
      }
      return true;
    },
    // Asked of the links themselves: nothing builds `progs` until a frame or `prepare` asks again.
    linking(): boolean { return failure === null && queued !== null && progs === null && (onItsWay(queued[0]!) || onItsWay(queued[1]!) || onItsWay(queued[2]!)); },
    render(c: PostStageContext): void {
      const gl = c.gl;
      const p = progs ??= link(gl); // a chain always calls `prepare` first; a caller that drives `render` itself still gets programs (and a throw on a failed link)
      const inp = input();
      const t = ensureTargets(gl, c.width, c.height);
      if (!p.configured) {
        p.configured = true;
        gl.useProgram(p.mask); gl.uniform1i(uniformOf(gl, p.mask, 'u_depth'), 1);
        gl.useProgram(p.blur); gl.uniform1i(uniformOf(gl, p.blur, 'u_mask'), 0);
        gl.useProgram(p.comp);
        gl.uniform1i(uniformOf(gl, p.comp, 'u_color'), 0); gl.uniform1i(uniformOf(gl, p.comp, 'u_depth'), 1); gl.uniform1i(uniformOf(gl, p.comp, 'u_rays'), 2);
      }
      if (t === null) {
        // The targets are refused: this frame's picture passes through untouched (tint 0), and `prepare` keeps the stage off from the next frame.
        // Deleting the refused target's framebuffer while it was bound rebinds the default one (the canvas), so the stage's own output is bound again before the draw.
        gl.bindFramebuffer(gl.FRAMEBUFFER, c.target);
        gl.viewport(0, 0, c.width, c.height);
        gl.useProgram(p.comp);
        tintV.fill(0);
        gl.uniform3fv(p.compTint, tintV);
        gl.bindTexture(gl.TEXTURE_2D, c.color);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, c.depth);
        gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, c.color);
        c.drawFullscreen();
      } else {
        // 1. the mask, quarter size: sky around the sun.
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.maskFb);
        gl.viewport(0, 0, t.qw, t.qh);
        gl.useProgram(p.mask);
        maskSunV[0] = inp.x; maskSunV[1] = inp.y; maskSunV[2] = inp.aspect;
        gl.uniform3fv(p.maskSun, maskSunV);
        sizeV[0] = t.qw; sizeV[1] = t.qh;
        gl.uniform2fv(p.maskSize, sizeV);
        const reach = godRaysKnob(inp.reach, GODRAYS_REACH, GODRAYS_REACH_MIN, GODRAYS_REACH_MAX);
        windowV[0] = GODRAYS_WINDOW * reach;
        gl.uniform1fv(p.maskWindow, windowV);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, c.depth);
        c.drawFullscreen();
        // 2. the radial blur toward the sun, quarter size.
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.raysFb);
        gl.useProgram(p.blur);
        blurSunV[0] = inp.x; blurSunV[1] = inp.y;
        gl.uniform2fv(p.blurSun, blurSunV);
        decayV[0] = Math.pow(GODRAYS_DECAY, 1 / reach);
        gl.uniform1fv(p.blurDecay, decayV);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, t.maskTex);
        c.drawFullscreen();
        // 3. the composite onto the stage's own output, full size.
        gl.bindFramebuffer(gl.FRAMEBUFFER, c.target);
        gl.viewport(0, 0, c.width, c.height);
        gl.useProgram(p.comp);
        const k = godRaysKnob(inp.gain, GODRAYS_GAIN, GODRAYS_GAIN_MIN, GODRAYS_GAIN_MAX) * inp.strength;
        tintV[0] = inp.r * k; tintV[1] = inp.g * k; tintV[2] = inp.b * k;
        gl.uniform3fv(p.compTint, tintV);
        skyShareV[0] = godRaysKnob(inp.skyShare, GODRAYS_SKY_SHARE, GODRAYS_SKY_SHARE_MIN, GODRAYS_SKY_SHARE_MAX);
        gl.uniform1fv(p.compSkyShare, skyShareV);
        gl.bindTexture(gl.TEXTURE_2D, c.color);
        gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, t.raysTex);
        c.drawFullscreen();
      }
      // Leave the units the way the chain expects them (the next stage binds its input on unit 0) and no texture of ours bound.
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
    },
    contextLost(): void { queued = null; progs = null; targets = null; failure = null; logged = false; },
    release(): void {
      freeTargets();
      if (queued !== null) { for (const l of queued) l.drop(); queued = null; progs = null; } // the links own their programs
      freePrograms();
    },
  };
}
