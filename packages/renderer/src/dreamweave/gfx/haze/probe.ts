/**
 * Enhanced Graphics far haze, colour: the sky probe. A 16 px cube of the sky as the frame draws it, around the camera,
 * which haze/shader.ts samples along the view ray at the horizon band.
 *
 * HazeProbe renders ONLY the root it is given (`renderer.render(skyRoot, cubeCamera)`, six faces). three r186 on a
 * root that is not a Scene (WebGLRenderer.render / setProgram, verified in node_modules/three):
 * - the root's world matrices are used (render calls `skyRoot.updateMatrixWorld()`, and each child updates through its
 *   own parent, so a borrowed sky layer keeps its place in the scene);
 * - `scene.background` does not apply (WebGLBackground.getBackground returns null for a non-Scene): each face clears to
 *   the renderer's clear colour, which update() sets to `clear` (the frame's background, the fog colour) for the call;
 * - `scene.fog` does not apply (setProgram swaps in an empty scene): the sky materials are unfogged outside environs
 *   overrides anyway (SkyboxRenderer.setFogOverrideActive), and haze skips the probe while one is active;
 * - LIGHTS ARE ONLY THOSE UNDER THE ROOT (projectObject pushes the lights it traverses). The retail sky materials are
 *   Lambert, lit by the scene's ambient light and the sun (RetailLighting's sky kind), so HazeSkyView carries proxy
 *   copies of both; with none the sky would draw by its emissive alone. The proxies cast no shadow, so the shadow map
 *   returns before touching `needsUpdate` (WebGLShadowMap.render: no shadow lights).
 *
 * Renderer state: CubeCamera.update restores the render target, cube face, mip level and xr.enabled; update() also
 * restores autoClear (and its colour/depth/stencil flags), the clear colour and alpha, and `info.render` (the frame's
 * telemetry counts only the world draw, GfxPipeline's header).
 *
 * The target matches GfxPipeline's scene target: `colorSpace` sRGB, `internalFormat` RGBA8, `isXRRenderTarget`, so the
 * sky programs compile exactly as they do for the frame (display-encoded output, the renderer's tone mapping) and the
 * stored bytes are display-encoded, the space the fog mixes in.
 */
import * as THREE from 'three';
import { SKY_CAPTURE_HAZE, SkyCaptureView, type SkyCaptureSources } from '../sky/capture.js';

export const HAZE_PROBE_SIZE = 16;
/** The probe refreshes at most this often (seconds) while the sky is steady. */
export const HAZE_PROBE_PERIOD_S = 1.0;
/** A time-of-day step larger than this (0..1 of a day) refreshes the probe at once. */
export const HAZE_PROBE_TOD_JUMP = 0.01;

interface InfoRender { calls: number; triangles: number; points: number; lines: number; frame: number }

export class HazeProbe {
  private readonly target: THREE.WebGLCubeRenderTarget;
  private readonly cubeCamera: THREE.CubeCamera;
  private readonly savedClear = new THREE.Color();

  constructor(size = HAZE_PROBE_SIZE) {
    this.target = new THREE.WebGLCubeRenderTarget(size, { depthBuffer: true, generateMipmaps: false });
    this.target.texture.colorSpace = THREE.SRGBColorSpace;
    this.target.texture.internalFormat = 'RGBA8';
    (this.target as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget = true;
    this.cubeCamera = new THREE.CubeCamera(0.1, 1e6, this.target);
  }

  /** Render `skyRoot` into the cube around `at`; each face clears to `clear` (the frame's background) when given. */
  update(renderer: THREE.WebGLRenderer, skyRoot: THREE.Object3D, at: THREE.Vector3, clear: THREE.Color | null = null): void {
    const r = renderer;
    const autoClear = r.autoClear, autoClearColor = r.autoClearColor, autoClearDepth = r.autoClearDepth, autoClearStencil = r.autoClearStencil;
    r.getClearColor(this.savedClear);
    const clearAlpha = r.getClearAlpha();
    const info = r.info.render as InfoRender;
    const counts: InfoRender = { calls: info.calls, triangles: info.triangles, points: info.points, lines: info.lines, frame: info.frame };
    try {
      r.autoClear = true; r.autoClearColor = true; r.autoClearDepth = true; r.autoClearStencil = true;
      if (clear) r.setClearColor(clear, 1);
      this.cubeCamera.position.copy(at);
      this.cubeCamera.updateMatrixWorld();
      this.cubeCamera.update(r, skyRoot as unknown as THREE.Scene);
    } finally {
      r.autoClear = autoClear; r.autoClearColor = autoClearColor; r.autoClearDepth = autoClearDepth; r.autoClearStencil = autoClearStencil;
      r.setClearColor(this.savedClear, clearAlpha);
      info.calls = counts.calls; info.triangles = counts.triangles; info.points = counts.points; info.lines = counts.lines; info.frame = counts.frame;
    }
  }

  get texture(): THREE.CubeTexture {
    return this.target.texture as unknown as THREE.CubeTexture;
  }

  dispose(): void {
    this.target.dispose();
  }
}

/** What the probe draws: the sky layers the frame draws, and the lights the sky materials read (sky/capture.ts). */
export type HazeSkySources = SkyCaptureSources;

/**
 * The probe's root: sky/capture.ts's SkyCaptureView with haze's options (SKY_CAPTURE_HAZE): proxy lights, the frame's
 * sky layers borrowed for one call, and every point sprite (`THREE.Points`, the Veil's stars) hidden for the call and
 * put back after. Their `gl_PointSize` is in frame device pixels (a few to tens of pixels), so in a 16 px cube face each
 * star covers a large share of the face, and the stars' additive blend saturated the night probe to near white: measured
 * 2026-12-02 at far-hill, night, High, the side faces' horizon rows read about (245, 240, 247) with the stars and about
 * (27..40, 26..38, 46..54) without them, against a fog colour of (23, 23, 35). That lit the far terrain pale at night. At
 * the frame's own scale a star is a few pixels of a wide sky and adds almost nothing to the horizon colour, so the probe
 * leaves them out.
 */
export class HazeSkyView extends SkyCaptureView {
  constructor() {
    super('dw_haze_sky_view');
  }

  /** Run `fn(root)` with the proxies copied from `src` and the layers borrowed; returns the layers drawn. */
  override withSky(src: HazeSkySources, fn: (root: THREE.Object3D) => void): number {
    return super.withSky(src, fn, SKY_CAPTURE_HAZE);
  }
}

/** When the probe refreshes: at most every HAZE_PROBE_PERIOD_S, at once on a time-of-day jump or a day-group change. */
export class HazeProbeSchedule {
  private last: { t: number; tod: number; group: number } | null = null;

  /** True when a refresh is due now (and records it as done). */
  due(t: number, tod: number, group: number): boolean {
    const l = this.last;
    const go = l === null || group !== l.group || Math.abs(tod - l.tod) > HAZE_PROBE_TOD_JUMP || t - l.t >= HAZE_PROBE_PERIOD_S || t < l.t;
    if (go) this.last = { t, tod, group };
    return go;
  }

  /** Forget the last refresh (the next call is due). */
  reset(): void { this.last = null; }
}
