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

/** What the probe draws: the sky layers the frame draws, and the lights the sky materials read. */
export interface HazeSkySources {
  /** Sky layers in the scene (gradient sphere, sky-object group, the Veil root); nulls are skipped. */
  readonly layers: ReadonlyArray<THREE.Object3D | null>;
  readonly ambient: THREE.AmbientLight | null;
  readonly sun: THREE.DirectionalLight | null;
}

/**
 * The probe's root: proxy copies of the sky's ambient light and sun (its own children), plus the frame's sky layers
 * BORROWED for one call: they are listed in `children` without being reparented (their `parent` stays the scene),
 * so they draw with their scene matrices and sort together exactly as in the frame (one render list: the Veil and the
 * clouds keep their renderOrder relative to each other). `withSky` always takes them out again.
 *
 * Point sprites (`THREE.Points`, the Veil's stars) are hidden for the call and put back after. Their `gl_PointSize` is in
 * frame device pixels (a few to tens of pixels), so in a 16 px cube face each star covers a large share of the face, and
 * the stars' additive blend saturated the night probe to near white: measured 2026-12-02 at far-hill, night, High, the side
 * faces' horizon rows read about (245, 240, 247) with the stars and about (27..40, 26..38, 46..54) without them, against a
 * fog colour of (23, 23, 35). That lit the far terrain pale at night. At the frame's own scale a star is a few pixels of a
 * wide sky and adds almost nothing to the horizon colour, so the probe leaves them out.
 */
export class HazeSkyView {
  readonly root = new THREE.Object3D();
  private readonly ambient = new THREE.AmbientLight(0x000000, 0);
  private readonly sun = new THREE.DirectionalLight(0x000000, 0);
  private readonly sunPos = new THREE.Vector3();
  private readonly targetPos = new THREE.Vector3();

  constructor() {
    this.root.name = 'dw_haze_sky_view';
    this.ambient.castShadow = false;
    this.sun.castShadow = false;
    this.root.add(this.ambient, this.sun);
  }

  /** Run `fn(root)` with the proxies copied from `src` and the layers borrowed; returns the layers drawn. */
  withSky(src: HazeSkySources, fn: (root: THREE.Object3D) => void): number {
    this.ambient.visible = src.ambient !== null && src.ambient.visible;
    if (src.ambient) { this.ambient.color.copy(src.ambient.color); this.ambient.intensity = src.ambient.intensity; }
    this.sun.visible = src.sun !== null && src.sun.visible;
    if (src.sun) {
      this.sun.color.copy(src.sun.color);
      this.sun.intensity = src.sun.intensity;
      // WebGLLights: direction = light world position - target world position (the proxy's target stays at the origin).
      this.sunPos.setFromMatrixPosition(src.sun.matrixWorld);
      this.targetPos.setFromMatrixPosition(src.sun.target.matrixWorld);
      this.sun.position.copy(this.sunPos.sub(this.targetPos));
    }
    const own = this.root.children.length;
    let n = 0;
    const hidden: THREE.Object3D[] = [];
    try {
      for (const l of src.layers) if (l && !this.root.children.includes(l)) { this.root.children.push(l); n++; }
      for (const l of src.layers) l?.traverse((o) => { if ((o as THREE.Points).isPoints === true && o.visible) { o.visible = false; hidden.push(o); } });
      fn(this.root);
    } finally {
      for (const o of hidden) o.visible = true;
      this.root.children.length = own;
    }
    return n;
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
