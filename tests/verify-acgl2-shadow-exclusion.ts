/**
 * acgl2 host tax: the sun shadow pass leaves the ported roots out of its maps while acgl2 draws them.
 *
 * Two halves. (1) The REAL ShadowFrame (gfx/shadows/pass.ts drawMaps) brackets BOTH cascades with `casterExclusion.begin` / `end` (gfx/shadows/live.ts);
 * the stub renderer's `shadowMap.render` walks the scene the way three's caster renderer does (an object with `visible` false, and its subtree, is
 * skipped), so what it records is what would reach the map. (2) The acgl2 install (dreamweave/acgl2/install.ts) claims the exclusion only while
 * acgl2 draws the frame, hides exactly the visible ported roots, gives them back through the quiet setter, and lets go on every way out.
 */
import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import type { Acgl2Dats, Acgl2Health, FrameStats } from '../packages/acgl2/src/index.ts';
import { casterExclusion, sunShadowsLive } from '../packages/renderer/src/dreamweave/gfx/shadows/live.ts';
import { ShadowFrame } from '../packages/renderer/src/dreamweave/gfx/shadows/pass.ts';
import { NO_EFFECTS, type GfxEffects } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.ts';
import { installAcgl2, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';
import { Acgl2FeedHub } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';
import { mirrorCameraX } from '../packages/renderer/src/scene/WorldMirror.ts';
import { legacyInstall } from './_harness/acgl2LegacyInstall.ts';

afterEach(() => { casterExclusion.begin = null; casterExclusion.end = null; sunShadowsLive.on = false; });

const SHADOWS_ON: GfxEffects = { ...NO_EFFECTS, shadows: true };

function caster(name: string, parent: THREE.Object3D): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(5, 5, 5), new THREE.MeshLambertMaterial());
  m.name = name; m.castShadow = true;
  parent.add(m);
  return m;
}

/** A shadow-pass renderer stub: the caster renderer walks `world` skipping invisible objects and records the cascade and the casters it saw. */
function stubRenderer(world: THREE.Scene) {
  const r = {
    shadowMap: {
      enabled: false, type: THREE.PCFShadowMap,
      render(lights: THREE.Light[], ..._rest: unknown[]) {
        if (!r.shadowMap.enabled || lights.length === 0) return;
        if (r.boom) throw new Error('caster boom');
        const seen: string[] = [];
        world.traverseVisible((o) => { if ((o as THREE.Mesh).isMesh && o.castShadow && o.name) seen.push(o.name); });
        r.seen.push({ light: lights[0].name, seen });
        for (const l of lights as THREE.DirectionalLight[]) {
          const s = l.shadow;
          if (!s.map) { s.map = new THREE.WebGLRenderTarget(s.mapSize.x, s.mapSize.y); s.map.depthTexture = new THREE.DepthTexture(s.mapSize.x, s.mapSize.y); }
          s.updateMatrices(l);
        }
      },
    },
    info: { render: { calls: 0, triangles: 0 } },
    autoClear: true, target: null as THREE.WebGLRenderTarget | null, clear: new THREE.Color(0.2, 0.3, 0.4), alpha: 0.5,
    seen: [] as Array<{ light: string; seen: string[] }>, boom: false,
    getRenderTarget() { return r.target; },
    setRenderTarget(t: THREE.WebGLRenderTarget | null) { r.target = t; },
    render(scene: THREE.Scene, camera: THREE.Camera) { r.shadowMap.render([], scene, camera); (scene.onAfterRender as (...a: unknown[]) => void)(r, scene, camera, r.target); },
    getClearColor(c: THREE.Color) { return c.copy(r.clear); },
    getClearAlpha() { return r.alpha; },
    setClearColor(c: THREE.Color, a: number) { r.clear.copy(c); r.alpha = a; },
  };
  return r;
}

function sun(): THREE.DirectionalLight {
  const s = new THREE.DirectionalLight(0xffffff, 1);
  s.position.set(Math.sqrt(1 - 0.8 * 0.8) * 200, 0.8 * 200, 0);
  return s;
}

function passRig() {
  const scene = new THREE.Scene();
  const scenery = new THREE.Group(); scenery.name = 'scenery-root'; scene.add(scenery);
  const tree = caster('tree', scenery);
  const building = new THREE.Group(); building.name = 'building-root'; scene.add(building);
  const wall = caster('wall', building);
  const npc = new THREE.Group(); npc.name = 'npc-root'; scene.add(npc);
  const body = caster('npc_body', npc);
  return { scene, scenery, building, npc, tree, wall, body };
}

function runPass(rg: ReturnType<typeof passRig>, r: ReturnType<typeof stubRenderer>): void {
  sunShadowsLive.on = true;
  new ShadowFrame().render({ renderer: r as never, scene: rg.scene, camera: new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000), effects: SHADOWS_ON, env: { ...NULL_ENV, sun: () => sun() }, frame: 1 });
}

describe('the real ShadowFrame with casterExclusion', () => {
  it('without an exclusion every caster reaches both cascades (the control: the stub sees what the pass hands it)', () => {
    const rg = passRig();
    const r = stubRenderer(rg.scene);
    runPass(rg, r);
    expect(r.seen.map((s) => s.light)).toEqual(['dwShadow.near', 'dwShadow.far']);
    for (const s of r.seen) expect(s.seen.sort()).toEqual(['npc_body', 'tree', 'wall']);
  });

  it('with the ported roots excluded, neither cascade sees them (their subtrees are skipped), the others still cast, and they are shown again after', () => {
    const rg = passRig();
    const r = stubRenderer(rg.scene);
    const hidden: THREE.Object3D[] = [];
    casterExclusion.begin = () => { for (const o of [rg.scenery, rg.building]) { hidden.push(o); o.visible = false; } };
    casterExclusion.end = () => { for (const o of hidden) o.visible = true; hidden.length = 0; };
    runPass(rg, r);
    expect(r.seen.map((s) => s.light)).toEqual(['dwShadow.near', 'dwShadow.far']);
    for (const s of r.seen) expect(s.seen).toEqual(['npc_body']);
    expect(rg.scenery.visible && rg.building.visible).toBe(true);
  });

  it('begin runs once per pass and before the near cascade, end once and after the far one (both cascades are inside the bracket)', () => {
    const rg = passRig();
    const r = stubRenderer(rg.scene);
    const order: string[] = [];
    const realRender = r.shadowMap.render;
    r.shadowMap.render = (l: THREE.Light[]) => { if (l.length > 0 && r.shadowMap.enabled) order.push(l[0].name); realRender(l); };
    casterExclusion.begin = () => { order.push('begin'); };
    casterExclusion.end = () => { order.push('end'); };
    runPass(rg, r);
    expect(order).toEqual(['begin', 'dwShadow.near', 'dwShadow.far', 'end']);
  });

  it('end still runs when the caster renderer throws, and the throw reaches the caller', () => {
    const rg = passRig();
    const r = stubRenderer(rg.scene);
    r.boom = true;
    let ended = 0;
    casterExclusion.begin = () => { rg.scenery.visible = false; };
    casterExclusion.end = () => { ended++; rg.scenery.visible = true; };
    expect(() => runPass(rg, r)).toThrow('caster boom');
    expect(ended).toBe(1);
    expect(rg.scenery.visible).toBe(true);
  });

  it('a begin that throws still runs end, and the error surfaces', () => {
    const rg = passRig();
    const r = stubRenderer(rg.scene);
    let ended = 0;
    casterExclusion.begin = () => { throw new Error('begin boom'); };
    casterExclusion.end = () => { ended++; };
    expect(() => runPass(rg, r)).toThrow('begin boom');
    expect(ended).toBe(1);
  });
});

const STATS: FrameStats = { draws: 1, glCalls: 1, programSwitches: 1, textureBinds: 1, triangles: 1, partsTested: 1, partsDrawn: 1, cullMs: 0, submitMs: 0, blocksLoaded: 0, blocksCapacity: 0, blocksRefused: 0, blocksEvicted: 0 };
const FAKE_DATS = { cell: { getFileData: () => null }, portal: { getFileData: () => null, hasFile: () => false }, region: {} } as unknown as Acgl2Dats;

function fakeAcgl2(opts: { throwIn?: 'drawOpaque' | null } = {}): Acgl2Instance {
  const health: Acgl2Health = { ok: true };
  return {
    health, programsReady: () => true, finishPrograms: () => null, stats: STATS, profile: false, dispose: () => undefined,
    invalidateGlState: () => undefined, beginFrame: () => undefined,
    drawOpaque: () => { if (opts.throwIn === 'drawOpaque') throw new Error('opaque broke'); }, drawAlpha: () => undefined,
    attachDats: () => null, loadBlock: () => true, setFocus: () => undefined, unloadBlock: () => undefined, setObjectsLoaded: () => undefined, restoreContext: () => undefined,
  };
}

function installRig(opts: { outdoors?: boolean; unmirrored?: boolean; quiet?: (o: THREE.Object3D, v: boolean) => void; acgl2?: Acgl2Instance } = {}) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  if (!opts.unmirrored) mirrorCameraX(camera);
  const sky = new THREE.Mesh(); scene.add(sky);
  const land = new THREE.Mesh(); land.name = 'land'; scene.add(land);
  const bldg = new THREE.Mesh(); bldg.name = 'bldg'; scene.add(bldg);
  const npc = new THREE.Mesh(); npc.name = 'npc'; scene.add(npc);
  const sunLight = new THREE.DirectionalLight(); scene.add(sunLight);
  const gl = { FRAMEBUFFER_BINDING: 1, getParameter: () => null };
  const renderer = {
    autoClear: true, info: { autoReset: true, reset() {} }, resetState() {}, getRenderTarget: () => null, setRenderTarget() {}, render() {},
    getDrawingBufferSize: (t: THREE.Vector2) => t.set(100, 50), getContext: () => gl, domElement: new EventTarget(),
  };
  const host: Acgl2SceneHost = { scene, camera, renderer: renderer as unknown as THREE.WebGLRenderer, worldDrawHook: null };
  const state = { outdoors: opts.outdoors ?? true };
  const quietLog: string[] = [];
  const a = opts.acgl2 ?? fakeAcgl2();
  const inst = installAcgl2({
    host, search: '', ...legacyInstall(''), debugBag: () => ({}), hub: new Acgl2FeedHub(),
    roots: { sky: () => [sky], ported: () => [land, bldg] },
    sources: { sun: sunLight, ambient: new THREE.AmbientLight(), objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 },
    dats: () => FAKE_DATS, outdoors: () => state.outdoors,
    setVisible: (o, v) => { quietLog.push(`${o.name || 'sky'}=${v}`); (opts.quiet ?? ((x, y) => { x.visible = y; }))(o, v); },
    load: () => Promise.resolve(() => a), log: () => undefined, now: () => 0,
  });
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));
  const enable = async (): Promise<boolean> => { inst.setEnabled(true); await settle(); return inst.handle.enabled; };
  /** The shadow pass's exclusion for one frame: what is hidden while the maps draw. */
  const during = (): string[] => {
    casterExclusion.begin?.();
    const hiddenNow = [land, bldg, npc].filter((o) => !o.visible).map((o) => o.name);
    casterExclusion.end?.();
    return hiddenNow;
  };
  return { inst, host, land, bldg, npc, state, quietLog, enable, settle, during, camera };
}

describe('the acgl2 install claims the caster exclusion', () => {
  it('nothing is claimed until acgl2 is on; once drawing, exactly the ported roots are hidden for the maps and shown again through the quiet setter', async () => {
    const r = installRig();
    expect(casterExclusion.begin).toBeNull();
    expect(await r.enable()).toBe(true);
    expect(casterExclusion.begin).not.toBeNull();
    expect(r.during()).toEqual(['land', 'bldg']);
    expect(r.land.visible && r.bldg.visible && r.npc.visible).toBe(true);
    expect(r.quietLog).toEqual(['bldg=true', 'land=true']); // given back through setVisible (HiddenSubtreeMatrixSkip's quiet one), in reverse
  });

  it('a root that was already hidden is neither hidden again nor shown by the exclusion', async () => {
    const r = installRig();
    await r.enable();
    r.land.visible = false;
    expect(r.during()).toEqual(['land', 'bldg']); // land was already hidden; bldg is hidden for the maps
    expect(r.land.visible).toBe(false);
    expect(r.bldg.visible).toBe(true);
  });

  it('indoors, with an unmirrored camera, with the noPorted or keepShadowCasters knob, or after switching off: the maps keep every caster', async () => {
    const r = installRig();
    await r.enable();
    r.state.outdoors = false;
    expect(r.during()).toEqual([]);
    r.state.outdoors = true;
    r.inst.handle.knobs.keepShadowCasters = true;
    expect(r.during()).toEqual([]);
    r.inst.handle.knobs.keepShadowCasters = false;
    r.inst.handle.knobs.noPorted = true; // three draws the ported roots itself, so their shadows are wanted
    expect(r.during()).toEqual([]);
    r.inst.handle.knobs.noPorted = false;
    expect(r.during()).toEqual(['land', 'bldg']);
    r.inst.setEnabled(false);
    expect(casterExclusion.begin).toBeNull();
    expect(casterExclusion.end).toBeNull();
    const m = installRig({ unmirrored: true });
    await m.enable();
    expect(m.during()).toEqual([]);
  });

  it('an acgl2 that throws mid-frame fails to three: the claim is released and a hide in flight is undone', async () => {
    const r = installRig({ acgl2: fakeAcgl2({ throwIn: 'drawOpaque' }) });
    await r.enable();
    casterExclusion.begin?.(); // a shadow pass is between its begin and end when the frame fails
    expect(r.land.visible).toBe(false);
    r.host.worldDrawHook!(r.host.renderer!, r.host.scene, r.host.camera, () => undefined); // drawOpaque throws: fail()
    expect(r.inst.handle.enabled).toBe(false);
    expect(casterExclusion.begin).toBeNull();
    expect(r.land.visible && r.bldg.visible).toBe(true);
  });

  it('dispose releases the claim; a claim held by someone else is left alone', async () => {
    const r = installRig();
    await r.enable();
    r.inst.dispose();
    expect(casterExclusion.begin).toBeNull();
    const other = (): void => undefined;
    casterExclusion.begin = other;
    const r2 = installRig();
    await r2.enable(); // claims over `other`
    casterExclusion.begin = other; // someone else took it back
    r2.inst.setEnabled(false);
    expect(casterExclusion.begin).toBe(other);
  });
});
