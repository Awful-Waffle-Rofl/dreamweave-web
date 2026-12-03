/**
 * Enhanced Graphics: the shared sky capture view. The root a cube capture renders: proxy copies of the sky's ambient
 * light and sun (its own children), plus the frame's sky layers BORROWED for one call: they are listed in `children`
 * without being reparented (their `parent` stays the scene), so they draw with their scene matrices and sort together
 * exactly as in the frame (one render list: the Veil and the clouds keep their renderOrder relative to each other).
 * Lights: three draws only the lights under the root it renders (WebGLRenderer projectObject), and the retail sky
 * materials are Lambert lit by the sky's ambient and sun (RetailLighting's sky kind), hence the proxies; they cast no
 * shadow, so the shadow map returns before touching anything.
 *
 * Users:
 * - Far haze's 16 px probe (haze/probe.ts HazeSkyView): `stars: 'hide'` and no exclusions, its behaviour as it was.
 * - Enhanced water's sky capture (water/skyCapture.ts): the Veil's stars kept at a pixel scale for the cube
 *   (`stars: { pixelRatio }`, through veil.ts swapVeilStarScale, put back in end()), and `exclude` on: weather pivots
 *   (`skyWeather`), script anchors (`skyTracked`), after-world objects (renderOrder >= SKY_CAPTURE_AFTER_WORLD_ORDER) and
 *   any Points that are not the Veil's stars (sky particle emitters) are hidden for the call.
 *
 * Point sprites: `gl_PointSize` is in FRAME device pixels, so in a small cube face each star covers a large share of the
 * face; haze measured the night probe saturating to near white with them (haze/probe.ts). Hiding them, or scaling them
 * to the cube's texel size, is the `stars` option.
 *
 * No allocation per call after construction: the borrowed list is the root's own `children` array, the hidden list is
 * one reused array, and the traversal callback is bound once.
 */
import * as THREE from 'three';
import { swapVeilStarScale, VEIL_ROOT_NAME } from './veil.js';

/** renderOrder from which a sky object draws after the world (SkyboxRenderer: after-sky objects use 1000). */
export const SKY_CAPTURE_AFTER_WORLD_ORDER = 1000;

/** What a capture draws: the sky layers the frame draws, and the lights the sky materials read. */
export interface SkyCaptureSources {
  /** Sky layers in the scene (gradient sphere, sky-object group, the Veil root); nulls are skipped. */
  readonly layers: ReadonlyArray<THREE.Object3D | null>;
  readonly ambient: THREE.AmbientLight | null;
  readonly sun: THREE.DirectionalLight | null;
}

export interface SkyCaptureOptions {
  /** 'hide': every Points object is hidden. `{ pixelRatio }`: the Veil's stars draw with this uVeilPixelRatio. */
  readonly stars: 'hide' | { readonly pixelRatio: number };
  /** Hide weather pivots, skyTracked anchors, after-world objects and non-Veil Points for the call. */
  readonly exclude: boolean;
}

/** Haze's options: no stars, nothing else excluded. */
export const SKY_CAPTURE_HAZE: SkyCaptureOptions = Object.freeze({ stars: 'hide', exclude: false });

const isPoints = (o: THREE.Object3D): boolean => (o as THREE.Points).isPoints === true;

/** True for an object under the Veil root (its parent chain reaches an object named VEIL_ROOT_NAME). */
function inVeil(o: THREE.Object3D): boolean {
  for (let p: THREE.Object3D | null = o; p; p = p.parent) if (p.name === VEIL_ROOT_NAME) return true;
  return false;
}

export class SkyCaptureView {
  readonly root = new THREE.Object3D();
  private readonly ambient = new THREE.AmbientLight(0x000000, 0);
  private readonly sun = new THREE.DirectionalLight(0x000000, 0);
  private readonly sunPos = new THREE.Vector3();
  private readonly targetPos = new THREE.Vector3();
  /** Objects hidden by the current call, shown again by end(). Reused. */
  private readonly hidden: THREE.Object3D[] = [];
  /** Veil star materials whose pixel ratio the current call swapped, and the values to put back. Reused. */
  private readonly swapped: THREE.Points[] = [];
  private readonly swappedPrev: number[] = [];
  private own = 0;
  private opts: SkyCaptureOptions = SKY_CAPTURE_HAZE;
  private open = false;
  /** Bound once: the per-object rule of the current call. */
  private readonly visit = (o: THREE.Object3D): void => {
    if (!o.visible) return;
    const opts = this.opts;
    if (isPoints(o)) {
      const veil = inVeil(o);
      if (opts.stars === 'hide' || (!veil && opts.exclude)) { this.hide(o); return; }
      if (veil) { this.swappedPrev.push(swapVeilStarScale(o as THREE.Points, opts.stars.pixelRatio)); this.swapped.push(o as THREE.Points); }
      return;
    }
    if (!opts.exclude) return;
    const u = o.userData;
    if (u.skyWeather === true || u.skyTracked === true || o.renderOrder >= SKY_CAPTURE_AFTER_WORLD_ORDER) this.hide(o);
  };

  constructor(name = 'dw_sky_capture_view') {
    this.root.name = name;
    this.ambient.castShadow = false;
    this.sun.castShadow = false;
    this.root.add(this.ambient, this.sun);
  }

  private hide(o: THREE.Object3D): void {
    o.visible = false;
    this.hidden.push(o);
  }

  /** Copy the proxies from `src`, borrow its layers and apply `opts`. Returns the layers borrowed. Pair with end(). */
  begin(src: SkyCaptureSources, opts: SkyCaptureOptions = SKY_CAPTURE_HAZE): number {
    if (this.open) this.end();
    this.open = true;
    this.opts = opts;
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
    const kids = this.root.children;
    this.own = kids.length;
    let n = 0;
    const layers = src.layers;
    for (let i = 0; i < layers.length; i++) {
      const l = layers[i];
      if (l && !kids.includes(l)) { kids.push(l); n++; }
    }
    for (let i = this.own; i < kids.length; i++) kids[i].traverse(this.visit);
    return n;
  }

  /** Undo begin(): every hidden object shown, every swapped star scale put back, the borrowed layers released. */
  end(): void {
    if (!this.open) return;
    this.open = false;
    const h = this.hidden;
    for (let i = 0; i < h.length; i++) h[i].visible = true;
    h.length = 0;
    const s = this.swapped, p = this.swappedPrev;
    for (let i = s.length - 1; i >= 0; i--) swapVeilStarScale(s[i], p[i]);
    s.length = 0; p.length = 0;
    this.root.children.length = this.own;
  }

  /** Run `fn(root)` between begin() and end(); end() runs whatever `fn` throws. Returns the layers borrowed. */
  withSky(src: SkyCaptureSources, fn: (root: THREE.Object3D) => void, opts: SkyCaptureOptions = SKY_CAPTURE_HAZE): number {
    const n = this.begin(src, opts);
    try { fn(this.root); } finally { this.end(); }
    return n;
  }
}
