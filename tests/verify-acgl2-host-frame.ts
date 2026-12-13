/**
 * acgl2 host bridge (dreamweave/acgl2/frame.ts): the frame order, the clears, the render-target re-set after every resetState, the
 * hide / autoClear restore when acgl2 throws, and the FrameInput the builder produces. A fake renderer and a fake Acgl2 record
 * every call together with the scene state each one saw, so the assertions are about what each pass SAW, not about call counts.
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { Acgl2FrameError, drawAcgl2Frame, targetIsDisplayEncoded, type Acgl2FrameApi, type FrameRenderer } from '../packages/renderer/src/dreamweave/acgl2/frame.ts';
import { mirrorCameraX } from '../packages/renderer/src/scene/WorldMirror.ts';
import { ObjectLightCarrier } from '../packages/renderer/src/effects/ObjectLights.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';

type Ev = string;

function rig(opts: { rt?: THREE.WebGLRenderTarget | null; throwIn?: 'beginFrame' | 'drawOpaque' | 'drawAlpha' | null; fb?: object | null } = {}) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xc3d0dc); // the live Enhanced scene has a Colour background (the fog grey)
  const camera = new THREE.PerspectiveCamera();
  const mk = (name: string) => { const m = new THREE.Mesh(); m.name = name; scene.add(m); return m; };
  const sky = mk('sky'), skyGroup = mk('skyGroup'), terrain = mk('terrain'), building = mk('building'), punch = mk('punch');
  const player = mk('player'), tree = mk('tree');
  const sun = new THREE.DirectionalLight(); sun.name = 'sun'; scene.add(sun);
  const skyScene = new THREE.Scene();
  const log: Ev[] = [];
  let currentRt: THREE.WebGLRenderTarget | null = opts.rt ?? null;
  let autoClearNow = true;
  const state = () => scene.children.filter((c) => (c as THREE.Mesh).isMesh && c.visible).map((c) => c.name).sort().join(',');
  const renderer: FrameRenderer & { renders: Array<{ visible: string; autoClear: boolean; rt: boolean; bg: boolean }> } = {
    renders: [],
    get autoClear() { return autoClearNow; }, set autoClear(v: boolean) { autoClearNow = v; },
    info: { autoReset: true, reset: () => { log.push('info.reset'); } },
    resetState: () => { currentRt = null; log.push('resetState'); },
    getRenderTarget: () => currentRt,
    setRenderTarget: (rt) => { currentRt = rt; log.push(rt ? 'setRenderTarget(rt)' : 'setRenderTarget(canvas)'); },
    render: (s) => {
      if (s === skyScene) {
        // the sky pre-pass through the private scene: what it holds, and that the WORLD scene's own flags are untouched while it draws
        log.push(`render(skyScene:${s.children.map((c) => c.name).join(',')} world=${state()} autoClear=${autoClearNow} rt=${currentRt ? 1 : 0})`);
        renderer.renders.push({ visible: s.children.map((c) => c.name).join(','), autoClear: autoClearNow, rt: currentRt !== null, bg: (s as THREE.Scene).background !== null });
        return;
      }
      if (s !== scene) { log.push(`render(empty autoClear=${autoClearNow})`); renderer.renders.push({ visible: '', autoClear: autoClearNow, rt: currentRt !== null, bg: (s as THREE.Scene).background !== null }); return; }
      log.push(`render(${state()} autoClear=${autoClearNow} rt=${currentRt ? 1 : 0})`);
      renderer.renders.push({ visible: state(), autoClear: autoClearNow, rt: currentRt !== null, bg: scene.background !== null });
    },
    getDrawingBufferSize: (t) => t.set(800, 600),
    getContext: () => ({ RASTERIZER_DISCARD: 0x8c89, SCISSOR_TEST: 0x0c11, enable: (c: number) => log.push(`gl.enable(${c})`), disable: (c: number) => log.push(`gl.disable(${c})`), scissor: (x: number, y: number, w: number, h: number) => log.push(`gl.scissor(${x},${y},${w},${h})`) }) as unknown as WebGL2RenderingContext,
  };
  const acgl2: Acgl2FrameApi = {
    beginFrame: (f) => { log.push(`beginFrame(srgb=${f.outputSrgb})`); if (opts.throwIn === 'beginFrame') throw new Error('boom beginFrame'); },
    drawOpaque: (t) => { log.push(`drawOpaque(${t.width}x${t.height} fb=${t.framebuffer ? 'rt' : 'null'} visible=${state()} autoClear=${autoClearNow})`); if (opts.throwIn === 'drawOpaque') throw new Error('boom drawOpaque'); },
    drawAlpha: (t) => { log.push(`drawAlpha(${t.width}x${t.height} fb=${t.framebuffer ? 'rt' : 'null'} visible=${state()})`); if (opts.throwIn === 'drawAlpha') throw new Error('boom drawAlpha'); },
    invalidateGlState: () => { log.push('invalidateGlState'); },
  };
  const builder = new FrameInputBuilder({ scene, camera, sun, ambient: new THREE.AmbientLight(), objectAmbientScale: () => 1.25, degMul: () => 0.5, degradeDistance: () => 37, landscapeTexScale: () => 2, anisotropy: () => 1 });
  const run = (o: { skyScene?: boolean; gpuProbe?: 'none' | 'discard' | 'scissor' } = {}) => drawAcgl2Frame({
    ...(o.gpuProbe ? { gpuProbe: o.gpuProbe } : {}),
    renderer, scene, camera, acgl2,
    sky: [sky, skyGroup], ported: [terrain, building, punch], skyScene: o.skyScene ? skyScene : null,
    input: (srgb) => builder.build(srgb),
    readFramebuffer: () => { log.push('readFramebuffer'); return (opts.fb ?? null) as WebGLFramebuffer | null; },
    emptyScene: new THREE.Scene(), now: () => 0,
  });
  const all = [sky, skyGroup, terrain, building, punch, player, tree];
  return { scene, camera, renderer, acgl2, log, run, all, state, autoClear: () => autoClearNow, currentRt: () => currentRt, sky, terrain, skyScene, sun };
}

const CANVAS_FRAME = [
  'readFramebuffer',
  'info.reset',
  'render(sky,skyGroup autoClear=true rt=0)',
  'resetState', 'setRenderTarget(canvas)', 'invalidateGlState', 'beginFrame(srgb=true)',
  'drawOpaque(800x600 fb=null visible=building,player,punch,sky,skyGroup,terrain,tree autoClear=true)',
  'resetState', 'setRenderTarget(canvas)',
  'render(player,tree autoClear=false rt=0)',
  'resetState', 'setRenderTarget(canvas)', 'invalidateGlState',
  'drawAlpha(800x600 fb=null visible=building,player,punch,sky,skyGroup,terrain,tree)',
  'resetState', 'setRenderTarget(canvas)',
];

describe('acgl2 host frame order', () => {
  it('gpuProbe discard wraps acgl2\'s opaque and alpha draws (and only those) in RASTERIZER_DISCARD; scissor in a 1x1 scissor; none touches no GL state', () => {
    const d = rig(); d.run({ gpuProbe: 'discard' });
    const at = (log: string[], k: string): number => log.findIndex((x) => x.startsWith(k));
    expect(d.log.filter((x) => x.startsWith('gl.'))).toEqual(['gl.enable(35977)', 'gl.disable(35977)', 'gl.enable(35977)', 'gl.disable(35977)']);
    expect(at(d.log, 'gl.enable') < at(d.log, 'drawOpaque') && at(d.log, 'drawOpaque') < at(d.log, 'gl.disable')).toBe(true);
    const a = d.log.indexOf(d.log.filter((x) => x.startsWith('drawAlpha'))[0]);
    expect(d.log.indexOf('gl.enable(35977)', at(d.log, 'gl.disable') + 1) < a && a < d.log.lastIndexOf('gl.disable(35977)')).toBe(true);
    const s = rig(); s.run({ gpuProbe: 'scissor' });
    expect(s.log.filter((x) => x.startsWith('gl.'))).toEqual(['gl.enable(3089)', 'gl.scissor(0,0,1,1)', 'gl.disable(3089)', 'gl.enable(3089)', 'gl.scissor(0,0,1,1)', 'gl.disable(3089)']);
    const n = rig(); n.run({ gpuProbe: 'none' });
    expect(n.log.some((x) => x.startsWith('gl.'))).toBe(false);
  });

  it('gpuProbe is turned back off when the probed draw throws', () => {
    const r = rig({ throwIn: 'drawOpaque' });
    expect(() => r.run({ gpuProbe: 'discard' })).toThrow();
    expect(r.log.filter((x) => x.startsWith('gl.'))).toEqual(['gl.enable(35977)', 'gl.disable(35977)']);
  });

  it('draws sky -> acgl2 opaque -> three main (autoClear off, sky and ported hidden) -> acgl2 alpha, resetting state and the target between', () => {
    const r = rig();
    r.run();
    expect(r.log).toEqual(CANVAS_FRAME);
  });

  it('the pre-pass sees only the sky (and lights); the main pass sees neither the sky nor a ported root nor anything else of the ported set', () => {
    const r = rig();
    r.run();
    expect(r.renderer.renders[0].visible).toBe('sky,skyGroup');
    expect(r.renderer.renders[1].visible).toBe('player,tree');
    expect(r.renderer.renders[0].autoClear).toBe(true); // the pre-pass is the clearing pass
    expect(r.renderer.renders[1].autoClear).toBe(false);
  });

  it('three\'s main pass runs with NO scene.background (a Colour background forces three to clear colour and depth, erasing the sky and acgl2\'s pass); the pre-pass keeps it; it is restored', () => {
    const r = rig();
    const bg = r.scene.background;
    r.run();
    expect(r.renderer.renders[0].bg).toBe(true); // the pre-pass is the clearing pass: the background is part of it
    expect(r.renderer.renders[1].bg).toBe(false); // the main pass
    expect(r.scene.background).toBe(bg);
    // and it is restored when the main pass itself throws
    const r2 = rig();
    const bg2 = r2.scene.background;
    const real = r2.renderer.render;
    let n = 0;
    r2.renderer.render = (s, c) => { if (s === r2.scene && ++n === 2) throw new Error('three main pass boom'); return real(s, c); };
    expect(() => r2.run()).toThrow('three main pass boom');
    expect(r2.scene.background).toBe(bg2);
  });

  it('restores every hide, autoClear and info flag after a good frame', () => {
    const r = rig();
    r.renderer.autoClear = true;
    r.run();
    expect(r.state()).toBe('building,player,punch,sky,skyGroup,terrain,tree');
    expect(r.autoClear()).toBe(true);
    expect(r.renderer.info.autoReset).toBe(true);
    // and a caller that had autoClear OFF gets it back OFF (the Enhanced pipeline path may)
    const r2 = rig();
    r2.renderer.autoClear = false;
    r2.run();
    expect(r2.autoClear()).toBe(false);
    expect(r2.renderer.renders[0].autoClear).toBe(false); // the pre-pass keeps the caller's value, it never forces a clear
  });

  it('keeps an object that was already hidden hidden, and does not un-hide it', () => {
    const r = rig();
    r.terrain.visible = false;
    r.sky.visible = false;
    r.run();
    expect(r.terrain.visible).toBe(false);
    expect(r.sky.visible).toBe(false);
  });

  it('draws into a render target: reads its framebuffer once, passes its size, re-sets the target after every resetState', () => {
    const rt = new THREE.WebGLRenderTarget(640, 360);
    const fb = {};
    const r = rig({ rt, fb });
    r.run();
    expect(r.log.filter((e) => e === 'readFramebuffer')).toHaveLength(1);
    expect(r.log.filter((e) => e.startsWith('drawOpaque'))[0]).toContain('640x360 fb=rt');
    expect(r.log.filter((e) => e.startsWith('drawAlpha'))[0]).toContain('640x360 fb=rt');
    // every resetState is followed directly by setRenderTarget(rt)
    r.log.forEach((e, i) => { if (e === 'resetState') expect(r.log[i + 1]).toBe('setRenderTarget(rt)'); });
    expect(r.currentRt()).toBe(rt);
  });

  it('a multisampled target gets an empty three render at the end so three resolves what acgl2 drew; the canvas and a plain target do not', () => {
    const ms = new THREE.WebGLRenderTarget(64, 64, { samples: 4 });
    const a = rig({ rt: ms });
    a.run();
    expect(a.log.slice(-3)).toEqual(['resetState', 'setRenderTarget(rt)', 'render(empty autoClear=false)']);
    expect(a.autoClear()).toBe(true);
    const b = rig({ rt: new THREE.WebGLRenderTarget(64, 64) });
    b.run();
    expect(b.log.some((e) => e.startsWith('render(empty'))).toBe(false);
  });

  it('outputSrgb follows three\'s own output encode: the canvas and the sRGB-tagged XR scene target (8-bit or HalfFloat) are display-encoded, an ordinary target is linear', () => {
    const xr = (type: THREE.TextureDataType): THREE.WebGLRenderTarget => {
      const rt = new THREE.WebGLRenderTarget(4, 4, { type });
      rt.texture.colorSpace = THREE.SRGBColorSpace;
      (rt as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget = true;
      return rt;
    };
    expect(targetIsDisplayEncoded(null)).toBe(true);
    expect(targetIsDisplayEncoded(xr(THREE.UnsignedByteType))).toBe(true);
    expect(targetIsDisplayEncoded(xr(THREE.HalfFloatType))).toBe(true); // GfxPipeline's HDR scene target: still display-encoded
    expect(targetIsDisplayEncoded(new THREE.WebGLRenderTarget(4, 4))).toBe(false);
    expect(targetIsDisplayEncoded(new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType }))).toBe(false);
    const tagged = new THREE.WebGLRenderTarget(4, 4); tagged.texture.colorSpace = THREE.SRGBColorSpace; // sRGB tag without the XR flag: three does not encode
    expect(targetIsDisplayEncoded(tagged)).toBe(false);
    const hdr = rig({ rt: xr(THREE.HalfFloatType) });
    hdr.run();
    expect(hdr.log).toContain('beginFrame(srgb=true)');
    const linear = rig({ rt: new THREE.WebGLRenderTarget(8, 8, { type: THREE.HalfFloatType }) });
    linear.run();
    expect(linear.log).toContain('beginFrame(srgb=false)');
  });

  it.each(['beginFrame', 'drawOpaque', 'drawAlpha'] as const)('restores every hide, autoClear and info flag, resets three and re-sets the target when %s throws', (where) => {
    const r = rig({ throwIn: where });
    let err: unknown;
    try { r.run(); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Acgl2FrameError);
    const fe = err as Acgl2FrameError;
    expect(fe.phase).toBe(where);
    expect(fe.mainPassDone).toBe(where === 'drawAlpha');
    expect(r.state()).toBe('building,player,punch,sky,skyGroup,terrain,tree');
    expect(r.autoClear()).toBe(true);
    expect(r.renderer.info.autoReset).toBe(true);
    expect(r.log.slice(-2)).toEqual(['resetState', 'setRenderTarget(canvas)']);
    // a throw in the opaque phase never reaches three's main pass
    if (where !== 'drawAlpha') expect(r.renderer.renders).toHaveLength(1);
  });

  it('restores everything when three itself throws in the main pass (the hides and autoClear are in finally blocks, not after the render)', () => {
    const r = rig();
    const real = r.renderer.render;
    let n = 0;
    r.renderer.render = (s, c) => { if (++n === 2) throw new Error('three died'); real(s, c); };
    expect(() => r.run()).toThrow('three died');
    expect(r.state()).toBe('building,player,punch,sky,skyGroup,terrain,tree');
    expect(r.autoClear()).toBe(true);
    expect(r.renderer.info.autoReset).toBe(true);
  });

  it('accumulates three\'s info over both passes (autoReset off for the frame, reset once)', () => {
    const r = rig();
    const seen: boolean[] = [];
    const real = r.renderer.render;
    r.renderer.render = (s, c) => { seen.push(r.renderer.info.autoReset); real(s, c); };
    r.run();
    expect(seen).toEqual([false, false]);
    expect(r.log.filter((e) => e === 'info.reset')).toHaveLength(1);
  });
});

describe('acgl2 host frame: the sky pre-pass through a private scene', () => {
  const WORLD = 'building,player,punch,sky,skyGroup,terrain,tree';
  it('renders the lights and the sky roots in a private scene while the world scene is left exactly as it was (nothing hidden, nothing walked)', () => {
    const r = rig();
    r.run({ skyScene: true });
    expect(r.log[2]).toBe('render(skyScene:sun,sky,skyGroup world=' + WORLD + ' autoClear=true rt=0)');
    // the rest of the frame is the legacy frame: opaque, then the main pass without the sky and the ported roots, then alpha
    expect(r.log.slice(0, 2)).toEqual(CANVAS_FRAME.slice(0, 2));
    expect(r.log.slice(3)).toEqual(CANVAS_FRAME.slice(3));
    expect(r.renderer.renders[1].visible).toBe('player,tree');
  });

  it('never reparents: every sky root keeps the world scene as its parent, and the private scene is empty again afterwards', () => {
    const r = rig();
    const seen: Array<{ parentsOk: boolean }> = [];
    const real = r.renderer.render;
    r.renderer.render = (s, c) => { if (s === r.skyScene) seen.push({ parentsOk: r.skyScene.children.every((k) => (k === r.sun ? k.parent === r.scene : k.parent === r.scene)) }); return real(s, c); };
    r.run({ skyScene: true });
    expect(seen).toEqual([{ parentsOk: true }]);
    expect(r.skyScene.children).toHaveLength(0);
    expect(r.all.every((o) => o.parent === r.scene)).toBe(true);
    expect(r.state()).toBe(WORLD);
  });

  it('the pre-pass keeps what the clear and the programs read from the world scene: background, fog, environment (so the sky draws and clears as before)', () => {
    const r = rig();
    r.scene.fog = new THREE.Fog(0x445566, 10, 100);
    r.scene.environment = new THREE.Texture();
    let seen: { bg: unknown; fog: unknown; env: unknown } | null = null;
    const real = r.renderer.render;
    r.renderer.render = (s, c) => { if (s === r.skyScene) seen = { bg: r.skyScene.background, fog: r.skyScene.fog, env: r.skyScene.environment }; return real(s, c); };
    r.run({ skyScene: true });
    expect(seen).toEqual({ bg: r.scene.background, fog: r.scene.fog, env: r.scene.environment });
    expect(r.renderer.renders[0].bg).toBe(true);
    expect(r.renderer.renders[1].bg).toBe(false); // the main pass still runs without the background
  });

  it('empties the private scene and restores everything when the pre-pass render throws', () => {
    const r = rig();
    const real = r.renderer.render;
    r.renderer.render = (s, c) => { if (s === r.skyScene) throw new Error('sky boom'); return real(s, c); };
    expect(() => r.run({ skyScene: true })).toThrow('sky boom');
    expect(r.skyScene.children).toHaveLength(0);
    expect(r.state()).toBe(WORLD);
    expect(r.autoClear()).toBe(true);
    expect(r.renderer.info.autoReset).toBe(true);
  });

  it('a stopAfter of sky returns right after the private pre-pass', () => {
    const r = rig();
    const f = drawAcgl2Frame({
      renderer: r.renderer, scene: r.scene, camera: r.camera, acgl2: r.acgl2, sky: [r.sky], ported: [], skyScene: r.skyScene, stopAfter: 'sky',
      input: () => ({}) as never, readFramebuffer: () => null, emptyScene: new THREE.Scene(), now: () => 0,
    });
    expect(f.frameMs).toBe(0);
    expect(r.log.filter((e) => e.startsWith('render('))).toHaveLength(1);
    expect(r.log.some((e) => e.startsWith('beginFrame'))).toBe(false);
  });

  // The cost this change removes: three keeps ONE lights state per scene, and its version moves whenever the set of lit lights moves. A no-GL
  // model of that: render() does what three's render does first (scene.updateMatrixWorld, which is where an ObjectLightCarrier syncs its
  // visibility from its owner), then counts the lights it can reach through visible nodes and bumps that scene's version when the count changed.
  // The REAL ObjectLightCarrier is used, so a carrier whose owner is hidden during a pass really does switch off.
  function litVersions(skyScene: boolean) {
    const r = rig();
    const owner = r.all.find((o) => o.name === 'player')!; // not ported, not sky: drawn by three's main pass, hidden by the legacy pre-pass
    const carrier = new ObjectLightCarrier(owner);
    carrier.add(new THREE.PointLight());
    r.scene.add(carrier);
    const version = new Map<THREE.Object3D, { n: number; v: number }>();
    const lit = (o: THREE.Object3D): number => (o.visible ? ((o as THREE.Light).isLight ? 1 : 0) + o.children.reduce((a, c) => a + lit(c), 0) : 0);
    const real = r.renderer.render;
    r.renderer.render = (s, c) => {
      s.updateMatrixWorld();
      const n = lit(s);
      const prev = version.get(s);
      version.set(s, { n, v: prev ? prev.v + (prev.n === n ? 0 : 1) : 0 });
      return real(s, c);
    };
    const v = () => ({ world: version.get(r.scene)?.v ?? 0, sky: version.get(r.skyScene)?.v ?? 0 });
    return { r, v, frame: () => r.run({ skyScene }) };
  }

  it('the world scene\'s light-state version stays put across the pre-pass: the carrier of a three-drawn object is not switched off and on again every frame', () => {
    const m = litVersions(true);
    m.frame(); // frame 0 settles the carrier
    const after0 = m.v();
    for (let i = 0; i < 4; i++) m.frame();
    expect(m.v()).toEqual(after0);
    expect(after0.sky).toBe(0); // the private scene sees the same lights every frame too
  });

  it('control: the legacy pre-pass moves the world scene\'s light-state version twice every frame (the model sees the cost this change removes)', () => {
    const m = litVersions(false);
    m.frame();
    const after0 = m.v().world;
    for (let i = 0; i < 4; i++) m.frame();
    expect(m.v().world - after0).toBe(8);
  });

  it('legacy: with no private scene the pre-pass is the old hide-everything render of the world scene', () => {
    const r = rig();
    r.run();
    expect(r.log[2]).toBe('render(sky,skyGroup autoClear=true rt=0)');
  });
});

describe('FrameInputBuilder', () => {
  function world() {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, 2, 0.1, 4000);
    camera.position.set(123456.789, 12.5, -98765.4321);
    camera.rotation.y = 0.7;
    camera.updateMatrixWorld();
    const sun = new THREE.DirectionalLight(); sun.position.set(0, 200, 0); sun.color.setRGB(0.5, 0.25, 1); sun.intensity = 0.8;
    const ambient = new THREE.AmbientLight(); ambient.color.setRGB(0.2, 0.4, 0.6); ambient.intensity = 0.5;
    const b = new FrameInputBuilder({ scene, camera, sun, ambient, objectAmbientScale: () => 1.5, degMul: () => -0.25, degradeDistance: () => 37, landscapeTexScale: () => 2, anisotropy: () => 1 });
    return { scene, camera, sun, ambient, b };
  }

  it('the mirror moves from proj to view: proj is the plain perspective, view has eye-x negated, and proj * view is three\'s own clip transform', () => {
    const { camera, b } = world();
    mirrorCameraX(camera);
    camera.updateProjectionMatrix();
    expect(b.mirrored).toBe(true);
    const f = b.build(true);
    expect(f.cameraPos[0]).toBe(123456.789); // a Float32 would read 123456.7890625
    expect(f.cameraPos[2]).toBe(-98765.4321);
    expect(f.view).toBeInstanceOf(Float64Array);
    const inv = new THREE.Matrix4().copy(camera.matrixWorld).invert().toArray();
    for (let i = 0; i < 16; i++) expect(f.view[i]).toBe(i % 4 === 0 ? -inv[i] : inv[i]);
    const plain = new THREE.PerspectiveCamera(60, 2, 0.1, 4000).projectionMatrix.elements;
    for (let i = 0; i < 16; i++) expect(f.proj[i]).toBeCloseTo(Math.fround(plain[i]), 6); // (a negated zero reads -0)
    // The clip position of points around the camera, camera-relative so f32 precision is not the subject, equals three's.
    const three = new THREE.Matrix4().copy(camera.projectionMatrix).multiply(new THREE.Matrix4().copy(camera.matrixWorld).invert());
    const mine = new THREE.Matrix4().fromArray(Array.from(f.proj)).multiply(new THREE.Matrix4().fromArray(Array.from(f.view)));
    for (const d of [[0, 0, -10], [5, 1, -20], [-7, 2, 3], [100, -3, 40], [-2, 9, -300]]) {
      const w = new THREE.Vector3(camera.position.x + d[0], camera.position.y + d[1], camera.position.z + d[2]);
      const c1 = new THREE.Vector4(w.x, w.y, w.z, 1).applyMatrix4(three);
      const c2 = new THREE.Vector4(w.x, w.y, w.z, 1).applyMatrix4(mine);
      for (const k of ['x', 'y', 'z', 'w'] as const) expect(c2[k]).toBeCloseTo(c1[k], 2);
    }
  });

  it('an unmirrored camera reports mirrored = false (the host keeps such a frame on three)', () => {
    const { b } = world();
    expect(b.mirrored).toBe(false);
  });

  it('sun, ambient and the object ambient scale are the retail values the lights carry', () => {
    const { b } = world();
    const f = b.build(true);
    expect(Array.from(f.env.sunDir)).toEqual([0, 1, 0]);
    expect(Array.from(f.env.sunColor)).toEqual([0.5 * 0.8, 0.25 * 0.8, 1 * 0.8].map(Math.fround));
    expect(Array.from(f.env.ambient)).toEqual([0.2 * 0.5, 0.4 * 0.5, 0.6 * 0.5].map(Math.fround));
    expect(f.env.objectAmbientScale).toBe(1.5);
    expect(f.degMul).toBe(-0.25);
    expect(f.degradeDistance).toBe(37); // Render.DegradeDistance, as the pools select with it
  });

  it('the terrain texture scale and the anisotropy reach FrameInput, re-read on every build (the prefs can change between frames)', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    mirrorCameraX(camera);
    const sun = new THREE.DirectionalLight(); scene.add(sun);
    let texScale = 0.5, aniso = 16;
    const b = new FrameInputBuilder({ scene, camera, sun, ambient: new THREE.AmbientLight(), objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => texScale, anisotropy: () => aniso });
    let f = b.build(true);
    expect(f.landscapeTexScale).toBe(0.5);
    expect(f.anisotropy).toBe(16);
    texScale = 2; aniso = 1;
    f = b.build(true);
    expect(f.landscapeTexScale).toBe(2);
    expect(f.anisotropy).toBe(1);
  });

  it('the graphics option rows (mip filter and bias, environment texture shift, far LOD scheme, the carried flags) reach FrameInput, re-read on every build; a source the host omits is the field default', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    mirrorCameraX(camera);
    const sun = new THREE.DirectionalLight(); scene.add(sun);
    const base = { scene, camera, sun, ambient: new THREE.AmbientLight(), objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 };
    const bare = new FrameInputBuilder(base).build(true);
    expect([bare.mipFilter, bare.mipBias, bare.environmentTextureShift, bare.farLodScheme, bare.detailTexturing, bare.landscapeDetailTextures, bare.multiPassAlpha])
      .toEqual(['linear', 0, 0, 'retail', false, true, false]); // detailTexturing false: what a host that never heard of the option draws
    let n = 0;
    const b = new FrameInputBuilder({
      ...base,
      mipFilter: () => (n === 0 ? 'nearest' : 'none'), mipBias: () => (n === 0 ? -1.4 : 0), environmentTextureShift: () => 2 + n, farLodScheme: () => (n === 0 ? 'high' : 'medium'),
      detailTexturing: () => n === 0, landscapeDetailTextures: () => n === 0, multiPassAlpha: () => n === 0,
    });
    let f = b.build(true);
    expect([f.mipFilter, f.mipBias, f.environmentTextureShift, f.farLodScheme, f.detailTexturing, f.landscapeDetailTextures, f.multiPassAlpha])
      .toEqual(['nearest', -1.4, 2, 'high', true, true, true]);
    n = 1;
    f = b.build(true);
    expect([f.mipFilter, f.mipBias, f.environmentTextureShift, f.farLodScheme, f.detailTexturing, f.landscapeDetailTextures, f.multiPassAlpha])
      .toEqual(['none', 0, 3, 'medium', false, false, false]);
  });

  it('fog is read back as the raw bytes SkyboxRenderer stored through sRGB, and is null when the scene has none', () => {
    const { scene, b } = world();
    expect(b.build(true).env.fog).toBeNull();
    const fog = new THREE.Fog(0xffffff, 10, 900);
    fog.color.setRGB(0.09, 0.09, 0.16, THREE.SRGBColorSpace); // what setSrgbFromRaw does with the raw byte colour
    scene.fog = fog;
    const f = b.build(true);
    expect(f.env.fog!.near).toBe(10);
    expect(f.env.fog!.far).toBe(900);
    // three's sRGB conversion is a 1e-5-accurate pair of functions, so the round trip is not bit-exact
    [0.09, 0.09, 0.16].forEach((v, i) => expect(f.env.fog!.color[i]).toBeCloseTo(v, 4));
    scene.fog = null;
    expect(b.build(false).env.fog).toBeNull();
  });

  it('outputSrgb follows the target and frameNo counts up', () => {
    const { b } = world();
    expect(b.build(true).outputSrgb).toBe(true);
    const second = b.build(false);
    expect(second.outputSrgb).toBe(false);
    expect(second.frameNo).toBe(2);
  });
});
