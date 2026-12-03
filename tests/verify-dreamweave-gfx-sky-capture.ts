/**
 * Enhanced Graphics: the shared sky capture view (gfx/sky/capture.ts). Haze's probe keeps its behaviour (its own tests in
 * verify-dreamweave-gfx-haze.ts run unchanged); these pin the water options: what is borrowed and hidden, the Veil star
 * scale swap, restore on throw, and no allocation per call.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { SKY_CAPTURE_AFTER_WORLD_ORDER, SKY_CAPTURE_HAZE, SkyCaptureView, type SkyCaptureOptions } from '../packages/renderer/src/dreamweave/gfx/sky/capture.js';
import { createVeilObjects, swapVeilStarScale, VEIL_ROOT_NAME } from '../packages/renderer/src/dreamweave/gfx/sky/veil.js';
import { mathObjectsMadeBy } from './_harness/allocCounter.js';

const WATER: SkyCaptureOptions = { stars: { pixelRatio: 0.25 }, exclude: true };

function veilObjects() {
  const size = 2;
  const faces = Array.from({ length: 6 }, () => new Uint8Array(size * size * 4));
  const stars = { count: 1, dir: new Float32Array([0, 1, 0]), color: new Float32Array([1, 1, 1]), sigma: new Float32Array([1]), halo: new Float32Array([0]) };
  const obj = createVeilObjects(stars, faces, size);
  obj.update({ timeOfDay: 0.02, opacity: 0.8, renderOrder: 3, pixelRatio: 1.5 });
  obj.root.visible = true;
  return obj;
}

/** A sky group as SkyboxRenderer builds it: a base pivot, a cloud, a weather pivot, a tracked anchor, an after-world pivot. */
function skyGroup() {
  const group = new THREE.Group();
  const base = new THREE.Object3D(); base.userData.skyBase = true; base.renderOrder = -50; base.add(new THREE.Mesh());
  const cloud = new THREE.Object3D(); cloud.userData.skyCloud = true; cloud.renderOrder = -49; cloud.add(new THREE.Mesh());
  const weather = new THREE.Object3D(); weather.userData.skyWeather = true; weather.renderOrder = -48;
  const rainMesh = new THREE.Mesh(); weather.add(rainMesh);
  const anchor = new THREE.Object3D(); anchor.userData.skyTracked = true;
  const after = new THREE.Object3D(); after.renderOrder = SKY_CAPTURE_AFTER_WORLD_ORDER;
  const sparks = new THREE.Points(); // a sky particle emitter: not the Veil's stars
  const alreadyHidden = new THREE.Object3D(); alreadyHidden.userData.skyWeather = true; alreadyHidden.visible = false;
  group.add(base, cloud, weather, anchor, after, sparks, alreadyHidden);
  return { group, base, cloud, weather, rainMesh, anchor, after, sparks, alreadyHidden };
}

const starScale = (p: THREE.Points): number => ((p.material as THREE.ShaderMaterial).uniforms.uVeilPixelRatio as { value: number }).value;

describe('sky capture view: water options', () => {
  it('hides weather pivots, skyTracked anchors, after-world objects and non-Veil Points for the call only, and keeps the Veil', () => {
    const scene = new THREE.Scene();
    const s = skyGroup();
    const veil = veilObjects();
    scene.add(s.group, veil.root);
    const view = new SkyCaptureView();
    let during: Record<string, boolean> = {};
    let kids: THREE.Object3D[] = [];
    const n = view.withSky({ layers: [s.group, null, veil.root], ambient: null, sun: null }, (root) => {
      kids = root.children.slice();
      during = {
        base: s.base.visible, cloud: s.cloud.visible, weather: s.weather.visible, anchor: s.anchor.visible, after: s.after.visible,
        sparks: s.sparks.visible, veilSphere: veil.sphere.visible, veilStars: veil.points.visible, alreadyHidden: s.alreadyHidden.visible,
      };
    }, WATER);
    expect(n).toBe(2);
    expect(kids).toEqual(expect.arrayContaining([s.group, veil.root]));
    expect(during).toEqual({ base: true, cloud: true, weather: false, anchor: false, after: false, sparks: false, veilSphere: true, veilStars: true, alreadyHidden: false });
    expect([s.weather, s.anchor, s.after, s.sparks, s.base, s.cloud].map((o) => o.visible)).toEqual([true, true, true, true, true, true]);
    expect(s.alreadyHidden.visible).toBe(false);
    expect(s.rainMesh.visible).toBe(true);
    expect(s.group.parent).toBe(scene);
    expect(view.root.children).toHaveLength(2);
    veil.dispose();
  });

  it('the Veil stars draw at the capture scale during the call, and the frame\'s scale comes back after, even on a throw', () => {
    const veil = veilObjects();
    const view = new SkyCaptureView();
    let during = 0;
    view.withSky({ layers: [veil.root], ambient: null, sun: null }, () => { during = starScale(veil.points); }, WATER);
    expect(during).toBe(0.25);
    expect(starScale(veil.points)).toBe(1.5);
    expect(() => view.withSky({ layers: [veil.root], ambient: null, sun: null }, () => { throw new Error('boom'); }, WATER)).toThrow('boom');
    expect(starScale(veil.points)).toBe(1.5);
    // Haze's options hide the stars and leave their scale alone.
    let hazeDuring: [boolean, number] = [true, 0];
    view.withSky({ layers: [veil.root], ambient: null, sun: null }, () => { hazeDuring = [veil.points.visible, starScale(veil.points)]; }, SKY_CAPTURE_HAZE);
    expect(hazeDuring).toEqual([false, 1.5]);
    veil.dispose();
  });

  it('haze options exclude nothing but the Points (weather, anchors and after-world objects stay drawn)', () => {
    const s = skyGroup();
    const view = new SkyCaptureView();
    let during: boolean[] = [];
    view.withSky({ layers: [s.group], ambient: null, sun: null }, () => { during = [s.weather.visible, s.anchor.visible, s.after.visible, s.sparks.visible]; });
    expect(during).toEqual([true, true, true, false]);
  });

  it('swapVeilStarScale returns the old value and leaves a material without the uniform alone', () => {
    const veil = veilObjects();
    expect(swapVeilStarScale(veil.points, 0.5)).toBe(1.5);
    expect(swapVeilStarScale(veil.points, 1.5)).toBe(0.5);
    expect(Number.isNaN(swapVeilStarScale(new THREE.Points(), 2))).toBe(true);
    expect(veil.root.name).toBe(VEIL_ROOT_NAME);
    veil.dispose();
  });

  it('allocates nothing per call: no Vector3, Color or Matrix4, and the root keeps its own children array', () => {
    const scene = new THREE.Scene();
    const s = skyGroup();
    const veil = veilObjects();
    const sun = new THREE.DirectionalLight(0xffffff, 1); sun.position.set(0, 5, 2);
    const ambient = new THREE.AmbientLight(0x808080, 0.4);
    scene.add(s.group, veil.root, sun, ambient); scene.updateMatrixWorld(true);
    const view = new SkyCaptureView();
    const src = { layers: [s.group, veil.root], ambient, sun };
    const kids = view.root.children;
    const fn = (): void => {};
    view.withSky(src, fn, WATER); // warm
    const made = mathObjectsMadeBy(() => { for (let i = 0; i < 50; i++) { view.begin(src, WATER); fn(); view.end(); } });
    expect(made).toEqual({ vector3: 0, color: 0, matrix4: 0 });
    expect(view.root.children).toBe(kids);
    // The counter itself counts each kind.
    expect(mathObjectsMadeBy(() => { new THREE.Vector3(); new THREE.Color(); new THREE.Matrix4(); })).toEqual({ vector3: 1, color: 1, matrix4: 1 });
    veil.dispose();
  });
});
