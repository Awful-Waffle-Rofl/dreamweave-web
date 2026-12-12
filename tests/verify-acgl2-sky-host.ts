/**
 * acgl2 sky (A4.5), the host frame (dreamweave/acgl2/frame.ts): where the sky sits in the frame when acgl2 draws it. Pass 0 comes after the clear and before the
 * world, pass 1 after the opaque world, before the alpha list; three's pre-pass no longer sees the sky objects' pivots (it keeps the clear, the gradient and the script anchors); the FrameInput
 * carries the sky only when acgl2 draws it; and without pivots the frame is exactly the old one. A recording fake renderer and fake Acgl2, as verify-acgl2-host-frame.ts.
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { drawAcgl2Frame, type Acgl2FrameApi, type FrameRenderer } from '../packages/renderer/src/dreamweave/acgl2/frame.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { skyDrawnByAcgl2, skyFrameSource } from '../packages/renderer/src/dreamweave/acgl2/skySource.ts';

function rig(opts: { throwInSky?: boolean } = {}) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const mk = (name: string): THREE.Mesh => { const m = new THREE.Mesh(); m.name = name; scene.add(m); return m; };
  const gradient = mk('gradient');
  const group = new THREE.Group(); group.name = 'skyGroup'; scene.add(group);
  const pivot = new THREE.Group(); pivot.name = 'pivot'; group.add(pivot);
  const anchor = new THREE.Group(); anchor.name = 'anchor'; group.add(anchor);
  const terrain = mk('terrain');
  const sun = new THREE.DirectionalLight(); scene.add(sun);
  const skyScene = new THREE.Scene();
  const log: string[] = [];
  const seen = (): string => [pivot, anchor, gradient].filter((o) => o.visible).map((o) => o.name).join(',');
  const renderer: FrameRenderer = {
    autoClear: true, info: { autoReset: true, reset: () => { log.push('info.reset'); } },
    resetState: () => { log.push('resetState'); }, getRenderTarget: () => null, setRenderTarget: () => { log.push('setRenderTarget'); },
    render: (s) => { log.push(s === skyScene ? `render(prepass sees=${seen()})` : `render(${s === scene ? 'main' : 'empty'} pivot=${pivot.visible ? 1 : 0})`); },
    getDrawingBufferSize: (t) => t.set(800, 600),
  };
  let sawSky: unknown = 'unset';
  const acgl2: Acgl2FrameApi = {
    beginFrame: (f) => { log.push('beginFrame'); sawSky = f.sky; },
    drawSky: (_t, pass) => { log.push(`drawSky(${pass})`); if (opts.throwInSky) throw new Error('boom sky'); return 0; },
    drawOpaque: () => { log.push('drawOpaque'); },
    drawAlpha: () => { log.push('drawAlpha'); },
    invalidateGlState: () => { log.push('invalidateGlState'); },
  };
  const clock = { currentTimeOfDay: 0.4, dayGroupIndex: 3, isWeatherEnabled: true, isPlayerOutside: true, isFogOverrideActive: false, cloudTime: 9 };
  const builder = new FrameInputBuilder({
    scene, camera, sun, ambient: new THREE.AmbientLight(), objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1,
    sky: skyFrameSource(clock, () => true),
  });
  const run = (pivots: readonly THREE.Object3D[] | null) => drawAcgl2Frame({
    renderer, scene, camera, acgl2, sky: [gradient, group], skyScene, acglSkyPivots: pivots, ported: [terrain],
    input: (srgb, sky) => builder.build(srgb, sky),
    readFramebuffer: () => null, emptyScene: new THREE.Scene(), now: () => 0,
  });
  return { run, log, pivot, anchor, sawSky: () => sawSky };
}

describe('acgl2 sky in the host frame', () => {
  it('sky pass 0 after the clearing pre-pass and before the world; pass 1 after the opaque world and the three.js main pass but BEFORE the alpha list (retail: GameSky::Draw(sky, 1) ends LScape::draw, FlushAlphaList follows); the pre-pass does not see the pivots but keeps the anchors', () => {
    const r = rig();
    r.run([r.pivot]);
    expect(r.log).toEqual([
      'info.reset',
      'render(prepass sees=anchor,gradient)',
      'resetState', 'setRenderTarget', 'invalidateGlState', 'beginFrame', 'drawSky(0)', 'drawOpaque',
      'resetState', 'setRenderTarget', 'render(main pivot=1)',
      'resetState', 'setRenderTarget', 'invalidateGlState', 'drawSky(1)', 'drawAlpha',
      'resetState', 'setRenderTarget',
    ]);
  });

  it('the FrameInput carries the sky state exactly when acgl2 draws it', () => {
    const r = rig();
    r.run([r.pivot]);
    expect(r.sawSky()).toEqual({ dayGroup: 3, timeOfDay: 0.4, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 9, follow: true });
    const r2 = rig();
    r2.run(null);
    expect(r2.sawSky()).toBeUndefined();
  });

  it('without pivots (three draws the sky: the Enhanced layers, the A/B arm) the frame is the old one: no sky pass, the pre-pass sees every sky root', () => {
    const r = rig();
    r.run(null);
    expect(r.log).toEqual([
      'info.reset',
      'render(prepass sees=pivot,anchor,gradient)',
      'resetState', 'setRenderTarget', 'invalidateGlState', 'beginFrame', 'drawOpaque',
      'resetState', 'setRenderTarget', 'render(main pivot=1)',
      'resetState', 'setRenderTarget', 'invalidateGlState', 'drawAlpha',
      'resetState', 'setRenderTarget',
    ]);
  });

  it('the pivot is visible again after the frame, and after a throw in the sky pass', () => {
    const r = rig();
    r.run([r.pivot]);
    expect(r.pivot.visible).toBe(true);
    const bad = rig({ throwInSky: true });
    expect(() => bad.run([bad.pivot])).toThrow(/boom sky/);
    expect(bad.pivot.visible).toBe(true);
  });
});

describe('which renderer draws the sky objects (skyDrawnByAcgl2)', () => {
  const off = { sky: false, clouds: false, skydetail: false };
  it('acgl2 only while no Enhanced sky layer is on (those patch three\'s sky meshes in place); no graphics state yet counts as all off', () => {
    expect(skyDrawnByAcgl2(off)).toBe(true);
    expect(skyDrawnByAcgl2(undefined)).toBe(true);
    expect(skyDrawnByAcgl2(null)).toBe(true);
    expect(skyDrawnByAcgl2({ ...off, sky: true })).toBe(false);
    expect(skyDrawnByAcgl2({ ...off, clouds: true })).toBe(false);
    expect(skyDrawnByAcgl2({ ...off, skydetail: true })).toBe(false);
  });

  it('the sky input carries the host\'s follow switch (the DreamWeave edition: owner ruling 2026-12-02), read each frame; retail anchors the sky at the landblock corner (GameSky::UpdatePosition @ 00506dd0)', () => {
    const clock = { currentTimeOfDay: 0.1, dayGroupIndex: 0, isWeatherEnabled: true, isPlayerOutside: true, isFogOverrideActive: false, cloudTime: 1 };
    let dw = true;
    const src = skyFrameSource(clock, () => dw);
    expect(src().follow).toBe(true);
    dw = false;
    expect(src().follow).toBe(false);
  });
});
});
