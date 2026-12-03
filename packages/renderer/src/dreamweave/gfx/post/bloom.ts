/**
 * Enhanced Graphics, Phase 2: bloom (Medium preset), ported from the approved spike. Outdoors only:
 * enabled while `effects.bloom && !env.sealedInterior()`.
 *
 * The pass copies its input into the pipeline's output and runs three's UnrealBloomPass additively over
 * that output (read and write buffer the same, as the spike did). The picture itself is not clipped here:
 * the seam composite's light-source restore puts the scene's own colour back where the scene was brighter
 * than any lit surface, so flame cores read exactly Classic and only the halo around them comes from here.
 *
 * What the halo is made of IS capped: the high-pass filter scales each texel down so its LUMINANCE (Rec. 709, the
 * weights three's high pass itself thresholds on) is at most BLOOM_INPUT_CAP (DW_LIGHT_CEILING_HDR, 1.3: the
 * luminance of a white outdoor lit surface at its ceiling; bloom never runs in a sealed interior, where cells keep
 * 1.0). Scaled, not clamped per channel, so a capped orange stays orange. Capping luminance rather than the
 * brightest channel keeps a saturated source above the 0.92 threshold: orange (4, 1.5, 0.2) scales to about
 * (2.68, 1.01, 0.13), luminance 1.3, and keeps a soft halo, where a brightest-channel cap gave (1.3, 0.49, 0.07),
 * luminance 0.63, and no halo at all (GPU, 2026-12-01). Stacked blended layers (a portal's swirl, a flame's
 * particles) sum far above 1 in the HalfFloat target, and three's high pass passes a texel above the threshold
 * through at its full value, so the halo's strength and reach grew with how many layers overlapped. Capped, a
 * light source blooms no harder than a white lit surface at the ceiling; its halo comes from its area. A single
 * channel can still exceed 1.3 (a saturated source's dominant channel). Debug switch `bloomInputCap` (on by
 * default) lifts the cap for gfx-ab A/B captures.
 *
 * The sky is left out of what the halo is made of. A noon sky sits near the 0.92 threshold over most of the frame, and three's
 * composite adds about strength x 3 (0.66) of the blurred high pass back, so with the sky in the input Medium and High washed
 * the whole sky out to a near-white glare and the clouds to a faint lavender (owner report, 2026-12-02). The high pass reads the
 * scene's depth (the pipeline resolves it before any pass runs) and passes nothing where the depth is still the cleared far
 * value, 1.0, AND the texel's raw luminance is at most BLOOM_SKY_CEILING. Depth 1.0 alone is not the sky: every draw that does not
 * write depth leaves it too (blended surfaces, particles, after-sky layers, and the outdoor backdrop an interior view draws before
 * clearing depth), so a flame or portal seen against the sky would lose its halo. The ceiling keeps such a source blooming
 * where it is brighter than the sky gets, which the luminance test reads BEFORE the input cap (the cap would flatten every
 * source to 1.3). Debug switches: `bloomSkyMask` (on by default) puts the sky back in; `bloomSkyCeiling` (on by default) off
 * masks every depth-1.0 texel whatever its luminance, for gfx-ab A/B captures.
 *
 * `hdr: true` (wave B invariant). Uniform names start with `dwB`.
 *
 * UnrealBloomPass state (three 0.186, examples/jsm/postprocessing/UnrealBloomPass.js, `render`): it saves the
 * renderer's clear colour, clear alpha and autoClear on entry and restores them on its last lines, but NOT
 * if it throws, and it leaves the render target on its read buffer. `render` here restores both in a
 * `finally`; the pipeline restores the target.
 */
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import type { GfxPass } from '../GfxPipeline.js';
import { DW_LIGHT_CEILING_HDR, PASS_ORDER } from '../uniforms.js';

export const BLOOM_STRENGTH = 0.22;
/**
 * UnrealBloomPass's radius. 0 makes three's `lerpBloomFactor` the identity, so the composite weighs each blur level by exactly
 * its entry in BLOOM_LEVEL_WEIGHTS (the reach lives there, see below).
 */
export const BLOOM_RADIUS = 0;
/**
 * The halo's reach: the composite's weight for each of UnrealBloomPass's five blur levels, finest first (level i blurs at 1/2^(i+1)
 * of the frame, so each level reaches about twice as far as the one before it).
 *
 * BLOOM_LEVEL_WEIGHTS_WIDE is what the bloom shipped with: three's default factors (1.0, 0.8, 0.6, 0.4, 0.2) at radius 0.3, i.e.
 * 0.36 + 0.4 x factor. Its two widest levels spread any bright source across most of the frame, so a flickering flame, a portal's
 * swirl or the sun behind moving cloud changed the halo under the whole view a little every frame. Far from the source that change
 * is under one 8-bit step, and the output's rounding turned it into +-1 flips that follow the ground texture's detail: the near
 * ground looked like it was shaking while the player stood still (owner report 2026-12-02; measured live: High with the camera
 * still, the bottom-middle of the frame changed about 2,000 pixels per frame, bloom off none). The two widest levels are dropped
 * and the three finer ones keep their weights: live, the same view then changed none (dropping only the widest still left about
 * 900). The glow close to a source stays (20 px out, a flame keeps about 85 percent of its halo and a portal-sized source about
 * 55 percent, tests/verify-dreamweave-gfx-post.ts), and its far reach goes. UnrealBloomPass still renders the two dropped levels.
 */
export const BLOOM_LEVEL_WEIGHTS: readonly number[] = [0.76, 0.68, 0.6, 0, 0];
/** The weights before the reach fix (debug switch `bloomReach` off): 0.36 + 0.4 x three's default factors. */
export const BLOOM_LEVEL_WEIGHTS_WIDE: readonly number[] = [0.76, 0.68, 0.6, 0.52, 0.44];
export const BLOOM_THRESHOLD = 0.92;
/** The high-pass filter's input cap on a texel's luminance: the outdoor lit-surface HDR ceiling (see the header). */
export const BLOOM_INPUT_CAP = DW_LIGHT_CEILING_HDR;
/** The cap while the debug switch is off: the largest half float, i.e. none. */
const NO_CAP = 65504;

/** Anchors in three's LuminosityHighPassShader (three 0.186); if either moves, the filter is left as three ships it. */
export const HIGH_PASS_TEXEL = 'vec4 texel = texture2D( tDiffuse, vUv );';
export const HIGH_PASS_PARS = 'uniform sampler2D tDiffuse;';
/**
 * The cap, after the read. The first min clamps an infinite channel to the largest half float: otherwise its luminance is
 * infinite, the scale 0, and inf * 0 a NaN that the blur would spread.
 */
export const HIGH_PASS_CAP = 'texel.rgb = min( texel.rgb, vec3( 65504.0 ) ); texel.rgb *= min( 1.0, dwBCap / max( dot( texel.rgb, vec3( 0.2126, 0.7152, 0.0722 ) ), 0.0001 ) );';
/** The capped read: three's read, then the cap. */
export const HIGH_PASS_TEXEL_CAPPED = `${HIGH_PASS_TEXEL} ${HIGH_PASS_CAP}`;
/**
 * The sky mask, between the read and the cap: a texel whose scene depth is the cleared far value and whose raw luminance is not
 * above `dwBSkyMax` feeds the halo nothing. Written `!( luminance > max )`, not `luminance <= max`, so a NaN luminance at depth 1.0
 * is masked (every comparison with NaN is false) as it was before the ceiling existed. The luminance is the raw texel's, unclamped:
 * a clamp would put a `min( NaN, x )` in front of the test, which GLSL leaves undefined (a driver may return x and so let the NaN
 * through), and an infinite channel compares above any ceiling as it is. The cap after the mask clamps what passes. `dwBSky` is 0
 * while no depth texture is bound (or the debug switch is off).
 */
export const HIGH_PASS_SKY_MASK = 'if ( dwBSky > 0.5 && !( dot( texel.rgb, vec3( 0.2126, 0.7152, 0.0722 ) ) > dwBSkyMax ) && texture2D( dwBDepth, vUv ).r >= 1.0 ) texel = vec4( 0.0 );';

/**
 * The brightest raw luminance the high pass treats as sky (where the depth is 1.0): just above the measured sky outside the sun's
 * core (Medium, 20 day groups x times 0.3 / 0.5 / 0.7 x 16 views, RTX 4080, 2026-12-02: per-view 99.9th percentile at most 2.05,
 * 99th at most 1.55; the sun's core reaches 3.67 and keeps a small halo). Not a full separation: a source against the sky that
 * is no brighter than this (measured: the Holtburg portal's beams) is still masked. Depth 1.0 is not only the sky either: from
 * inside a building the indoor view draws the outdoor backdrop first and then clears depth (scene/IndoorView.ts, `renderer.clearDepth()`
 * after the backdrop pass), so outdoor scenery seen through a doorway or window reads depth 1.0 too, and loses its bloom wherever it
 * is no brighter than this ceiling: a lit surface reaches at most about 1.3 (DW_LIGHT_CEILING_HDR), so that scenery loses all of it.
 */
export const BLOOM_SKY_CEILING = 2.1;
/** The ceiling while the `bloomSkyCeiling` debug switch is off: the largest half float, so every depth-1.0 texel is masked. */
const NO_SKY_CEILING = 65504;

/** Rec. 709 luminance weights: the high-pass shader's own `luminance()` (three's common chunk) and the cap's. */
export const BLOOM_LUMA = [0.2126, 0.7152, 0.0722] as const;

/**
 * The capped texel's colour, as HIGH_PASS_TEXEL_CAPPED computes it (a CPU model for tests and tools): scaled so its
 * luminance is at most `cap`, which keeps the ratios between channels (the hue). An infinite channel is first
 * clamped to the largest half float, as the shader does.
 */
export function capTexel(rgb: readonly [number, number, number], cap: number): [number, number, number] {
  const c = rgb.map((v) => Math.min(v, NO_CAP)) as [number, number, number];
  const luma = c[0] * BLOOM_LUMA[0] + c[1] * BLOOM_LUMA[1] + c[2] * BLOOM_LUMA[2];
  const k = Math.min(1, cap / Math.max(luma, 0.0001));
  return [c[0] * k, c[1] * k, c[2] * k];
}

const COPY_FRAG = `
precision highp float;
uniform sampler2D dwBTex;
varying vec2 vUv;
void main() { gl_FragColor = texture2D( dwBTex, vUv ); }`;

export interface BloomPass extends GfxPass {
  /** The UnrealBloomPass, or null while none is allocated. */
  readonly bloom: UnrealBloomPass | null;
  /** The `bloomInputCap` debug switch: false lifts the high-pass input cap (the look before the portal-glow fix). */
  setDebugCap(on: boolean): void;
  /** The `bloomSkyMask` debug switch: false lets the sky feed the halo again (the look before the bright-sky fix). */
  setDebugSkyMask(on: boolean): void;
  /** The `bloomSkyCeiling` debug switch: false masks every depth-1.0 texel whatever its luminance (no ceiling). */
  setDebugSkyCeiling(on: boolean): void;
  /** The `bloomReach` debug switch: false restores the wide reach (BLOOM_LEVEL_WEIGHTS_WIDE), for gfx-ab A/B captures. */
  setDebugReach(on: boolean): void;
}

/** The sky mask's uniforms: the scene depth texture and whether the mask applies (see HIGH_PASS_SKY_MASK). */
export interface SkyMaskUniforms {
  dwBDepth: THREE.IUniform<THREE.Texture | null>;
  dwBSky: THREE.IUniform<number>;
  dwBSkyMax: THREE.IUniform<number>;
}

/**
 * Caps the high-pass filter's input at `cap` (uniform `dwBCap`) and, given `sky`, masks the sky out of it (HIGH_PASS_SKY_MASK).
 * Returns false, changing nothing, when the shader
 * is already capped (the capped line still contains three's anchor, so a second pass would stack a second scale
 * and redeclare `dwBCap`), or when three's shader no longer has the anchors (each must appear exactly once).
 */
export function capHighPass(m: THREE.ShaderMaterial, cap: THREE.IUniform<number>, sky?: SkyMaskUniforms): boolean {
  const fs = m.fragmentShader;
  if (fs.includes('uniform float dwBCap;')) {
    console.warn('[gfx] bloom high pass is already capped, the input cap is not applied twice');
    return false;
  }
  const once = (a: string): boolean => fs.indexOf(a) >= 0 && fs.indexOf(a) === fs.lastIndexOf(a);
  if (!once(HIGH_PASS_TEXEL) || !once(HIGH_PASS_PARS)) {
    console.warn('[gfx] bloom high-pass anchor not found once, the input cap is skipped');
    return false;
  }
  m.uniforms.dwBCap = cap;
  if (sky) { m.uniforms.dwBDepth = sky.dwBDepth; m.uniforms.dwBSky = sky.dwBSky; m.uniforms.dwBSkyMax = sky.dwBSkyMax; }
  const pars = sky ? 'uniform float dwBCap;\nuniform sampler2D dwBDepth;\nuniform float dwBSky;\nuniform float dwBSkyMax;' : 'uniform float dwBCap;';
  const texel = sky ? `${HIGH_PASS_TEXEL} ${HIGH_PASS_SKY_MASK} ${HIGH_PASS_CAP}` : HIGH_PASS_TEXEL_CAPPED;
  m.fragmentShader = fs
    .replace(HIGH_PASS_PARS, () => `${HIGH_PASS_PARS}\n${pars}`)
    .replace(HIGH_PASS_TEXEL, () => texel);
  m.needsUpdate = true;
  return true;
}

export function createBloomPass(): BloomPass {
  const copyUniforms: Record<string, THREE.IUniform> = { dwBTex: { value: null } };
  const copy = new FullScreenQuad(new THREE.ShaderMaterial({
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }',
    fragmentShader: COPY_FRAG, uniforms: copyUniforms, depthTest: false, depthWrite: false,
  }));
  let bloom: UnrealBloomPass | null = null;
  // Whether the pass was enabled the last time the pipeline asked (it asks every frame, before it calls `resize`).
  let wanted = false;
  const capUniform: THREE.IUniform<number> = { value: BLOOM_INPUT_CAP };
  const sky: SkyMaskUniforms = { dwBDepth: { value: null }, dwBSky: { value: 0 }, dwBSkyMax: { value: BLOOM_SKY_CEILING } };
  let skyMaskOn = true;
  // The composite's bloomFactors: our own array (never the exported constant), refilled by the switch, so no frame allocates.
  const levelWeights: number[] = [...BLOOM_LEVEL_WEIGHTS];

  const alloc = (width: number, height: number): UnrealBloomPass => {
    if (!bloom) {
      bloom = new UnrealBloomPass(new THREE.Vector2(width, height), BLOOM_STRENGTH, BLOOM_RADIUS, BLOOM_THRESHOLD);
      capHighPass(bloom.materialHighPassFilter, capUniform, sky);
    } else bloom.setSize(width, height);
    return bloom;
  };

  return {
    id: 'bloom',
    order: PASS_ORDER.bloom,
    hdr: true,
    enabled: (effects, env) => (wanted = effects.bloom && !env.sealedInterior()),
    get bloom() { return bloom; },
    setDebugCap(on: boolean) { capUniform.value = on ? BLOOM_INPUT_CAP : NO_CAP; },
    setDebugSkyMask(on: boolean) { skyMaskOn = on; },
    setDebugSkyCeiling(on: boolean) { sky.dwBSkyMax.value = on ? BLOOM_SKY_CEILING : NO_SKY_CEILING; },
    setDebugReach(on: boolean) { (on ? BLOOM_LEVEL_WEIGHTS : BLOOM_LEVEL_WEIGHTS_WIDE).forEach((w, i) => { levelWeights[i] = w; }); },
    // The bloom's mip chain is the costly allocation, so Low (and a sealed interior) never pays for it until
    // the pass first renders; one that holds a bloom follows the size.
    resize(width, height) { if (wanted || bloom) alloc(width, height); },
    render(ctx, input, output) {
      const { renderer } = ctx;
      // Lazy: a frame can arrive before any resize (the pass registered or re-enabled mid-run).
      const b = bloom ?? alloc(ctx.width, ctx.height);
      b.strength = BLOOM_STRENGTH;
      b.radius = BLOOM_RADIUS;
      b.threshold = BLOOM_THRESHOLD;
      b.compositeMaterial.uniforms.bloomFactors.value = levelWeights;
      // The scene depth (resolved by the pipeline before the passes): the sky is where it is still the cleared 1.0 (and no brighter than the ceiling).
      const depth = ctx.sceneTarget?.depthTexture ?? null;
      sky.dwBDepth.value = depth;
      sky.dwBSky.value = skyMaskOn && depth ? 1 : 0;
      copyUniforms.dwBTex.value = input;
      renderer.setRenderTarget(output);
      copy.render(renderer);
      const clear = new THREE.Color();
      renderer.getClearColor(clear);
      const alpha = renderer.getClearAlpha();
      const autoClear = renderer.autoClear;
      try {
        b.render(renderer, output, output, 0, false);
      } finally {
        renderer.setClearColor(clear, alpha);
        renderer.autoClear = autoClear;
      }
    },
    dispose() {
      bloom?.dispose();
      bloom = null;
    },
  };
}
