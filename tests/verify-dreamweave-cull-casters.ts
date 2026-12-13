/**
 * Perf-lab candidate doorway-cull-casters: the doorway cull (dreamweave/world/doorwayRectCull.ts, sections 3 and 3b) no longer
 * keeps a clipped furniture mesh or server-object part just because it casts a sun shadow. It hides it for the world draw and
 * lists it in `cullHiddenCasters` (gfx/shadows/live.ts); the REAL ShadowFrame (gfx/shadows/pass.ts drawMaps) shows the list for
 * its cascades and hides it again in a `finally`. The shadow assertions read what the pass hands three's shadow map: the stub
 * renderer's `shadowMap.render` walks the scene with `traverseVisible`, as three's caster renderer does (it skips an object whose
 * `visible` is false), so a caster that is not visible there would drop its shadow.
 *
 * One frame is main.ts's order: cull.update, then the render with the shadow pass inside it ahead of the world draw, then
 * cull.afterRender.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { portalPunchMarkMaterial, setCellStencilClip } from '../packages/renderer/src/world/PortalPunch.js';
import { syncFurnitureClip } from '../packages/renderer/src/dreamweave/world/furnitureClip.js';
import { objectClipRoots, syncObjectClip, type ObjectClipObject } from '../packages/renderer/src/dreamweave/world/objectClip.js';
import {
  DOORWAY_CULLED_KEY, DOORWAY_FLOOD_OFF, DOORWAY_OCCLUSION_OFF, DOORWAY_PLANES_OFF, DoorwayRectCull, cullCastersInput, cullCastersToggle, markWallDrawn, runDoorwayRectCull, type DoorwayCullBlock, type RunDoorwayCullInputs,
} from '../packages/renderer/src/dreamweave/world/doorwayRectCull.js';
import { cullHiddenCasters, sunShadowsLive, threeOffGate } from '../packages/renderer/src/dreamweave/gfx/shadows/live.js';
import { ShadowFrame } from '../packages/renderer/src/dreamweave/gfx/shadows/pass.js';
import { NO_EFFECTS, type GfxEffects } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';

const LB = 0xa9b4;
const shared = new THREE.MeshLambertMaterial();

/** Camera at the origin looking down -Z, 90 degree fov, aspect 1: (x, y) at depth d is NDC (x/d, y/d). */
function cam(): THREE.PerspectiveCamera { const c = new THREE.PerspectiveCamera(90, 1, 0.1, 1000); c.updateMatrixWorld(); return c; }

/** A door punch at depth 10 over NDC [-0.1, 0.1] x [-0.2, 0.2]. */
function door(): THREE.Group {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -2, -10, 1, -2, -10, 1, 2, -10, -1, -2, -10, 1, 2, -10, -1, 2, -10], 3));
  const p = new THREE.Group();
  p.add(new THREE.Mesh(g, portalPunchMarkMaterial()));
  return p;
}

interface Rig {
  reg: Map<number, DoorwayCullBlock>;
  scene: THREE.Scene;
  /** A caster and a non-caster furniture mesh in the clipped cell, both far from the doorway. */
  furnCaster: THREE.Mesh; furnPlain: THREE.Mesh;
  /** A server object whose two parts (caster, non-caster) are held to the punch. */
  obj: ObjectClipObject & { mesh: THREE.Group; parts: THREE.Mesh[] };
  /** The caster and non-caster parts of an object standing IN the doorway: kept by the rectangle rule whatever the caster rule. */
  inDoor: THREE.Mesh;
  casters: THREE.Mesh[];
  plains: THREE.Mesh[];
}

const box = (s: number): THREE.BufferGeometry => new THREE.BoxGeometry(s, s, s);

function rig(opts: { fresh?: boolean } = {}): Rig {
  const cell = new THREE.Group();
  cell.updateMatrixWorld(true);
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), new THREE.MeshLambertMaterial());
  wall.userData.cellGeometry = true;
  const furnCaster = new THREE.Mesh(box(0.2), shared); furnCaster.name = 'furnCaster'; furnCaster.position.set(6, 0, -10);
  const furnPlain = new THREE.Mesh(box(0.2), shared); furnPlain.name = 'furnPlain'; furnPlain.position.set(6, 0.4, -10);
  furnCaster.castShadow = true;
  cell.add(wall, furnCaster, furnPlain);
  cell.updateMatrixWorld(true);
  markWallDrawn(furnCaster); markWallDrawn(furnPlain); markWallDrawn(wall);
  setCellStencilClip(cell, true);
  const reg = new Map<number, DoorwayCullBlock>([[LB, { meshes: new Map([[0x100, cell]]), gates: [{ punch: door() }] }]]);

  const root = new THREE.Group(); root.name = 'server_1';
  const body = new THREE.Mesh(box(0.2), shared); body.name = 'obj_body'; body.castShadow = true;
  const hand = new THREE.Mesh(box(0.1), shared); hand.name = 'obj_hand';
  const arm = new THREE.Group(); arm.position.set(0, 0.3, 0); arm.add(hand);
  root.add(body, arm);
  root.position.set(-6, 0, -10);
  root.userData.objCellId = ((LB << 16) | 0x100) >>> 0;
  root.updateMatrixWorld(true);
  markWallDrawn(body); markWallDrawn(hand);
  // Casters three has never drawn (just built): their first draw uploads them, so the cull keeps them (wallDrawnOnce).
  if (opts.fresh) {
    const f1 = new THREE.Mesh(box(0.2), shared); f1.name = 'fresh_furn'; f1.castShadow = true; f1.position.set(6, 0.8, -10);
    cell.add(f1);
    const f2 = new THREE.Mesh(box(0.2), shared); f2.name = 'fresh_part'; f2.castShadow = true; f2.position.set(0, 0.8, 0);
    root.add(f2);
    cell.updateMatrixWorld(true); root.updateMatrixWorld(true);
  }
  const obj = { guid: 1, mesh: root, parts: [body, hand] };

  const inDoor = new THREE.Mesh(box(0.2), shared); inDoor.name = 'in_door'; inDoor.castShadow = true;
  const doorRoot = new THREE.Group(); doorRoot.name = 'server_2'; doorRoot.add(inDoor);
  doorRoot.position.set(0, 0, -10);
  doorRoot.userData.objCellId = ((LB << 16) | 0x100) >>> 0;
  doorRoot.updateMatrixWorld(true);
  markWallDrawn(inDoor);

  syncFurnitureClip(true, reg);
  syncObjectClip(true, [obj, { guid: 2, mesh: doorRoot }], reg, []);
  const scene = new THREE.Scene();
  scene.add(cell, root, doorRoot);
  return { reg, scene, furnCaster, furnPlain, obj, inDoor, casters: [furnCaster, body], plains: [furnPlain, hand] };
}

interface StubShadowRenderer {
  shadowMap: { enabled: boolean; type: THREE.ShadowMapType; render(lights: THREE.Light[], scene: THREE.Scene, camera: THREE.Camera): void };
  info: { render: { calls: number; triangles: number } };
  autoClear: boolean;
  target: THREE.WebGLRenderTarget | null;
  clear: THREE.Color; alpha: number;
  /** For each shadowMap.render with lights: the cascade's light name and the names three's caster renderer would walk (visible meshes). */
  seen: Array<{ light: string; visible: string[] }>;
  /** Throw from the caster renderer on the next call with lights. */
  boom: boolean;
  getRenderTarget(): THREE.WebGLRenderTarget | null;
  setRenderTarget(t: THREE.WebGLRenderTarget | null): void;
  render(scene: THREE.Scene, camera: THREE.Camera): void;
  getClearColor(c: THREE.Color): THREE.Color;
  getClearAlpha(): number;
  setClearColor(c: THREE.Color, a: number): void;
}

/** The real pass's renderer surface (as tests/verify-dreamweave-gfx-shadows.ts stubRenderer), recording what the caster renderer is handed. */
function stubRenderer(world: THREE.Scene): StubShadowRenderer {
  const r: StubShadowRenderer = {
    shadowMap: {
      enabled: false, type: THREE.PCFShadowMap,
      render(lights) {
        if (!r.shadowMap.enabled || lights.length === 0) return;
        if (r.boom) throw new Error('caster boom');
        const visible: string[] = [];
        world.traverseVisible((o) => { if ((o as THREE.Mesh).isMesh && o.castShadow && o.name) visible.push(o.name); });
        r.seen.push({ light: lights[0].name, visible });
        for (const l of lights as THREE.DirectionalLight[]) {
          const s = l.shadow;
          if (!s.map) { s.map = new THREE.WebGLRenderTarget(s.mapSize.x, s.mapSize.y); s.map.depthTexture = new THREE.DepthTexture(s.mapSize.x, s.mapSize.y); }
          s.updateMatrices(l);
        }
      },
    },
    info: { render: { calls: 0, triangles: 0 } },
    autoClear: true, target: null, clear: new THREE.Color(0.2, 0.3, 0.4), alpha: 0.5, seen: [], boom: false,
    getRenderTarget() { return r.target; },
    setRenderTarget(t) { r.target = t; },
    render(scene, camera) { r.shadowMap.render([], scene, camera); (scene.onAfterRender as (...a: unknown[]) => void)(r, scene, camera, r.target); },
    getClearColor(c) { return c.copy(r.clear); },
    getClearAlpha() { return r.alpha; },
    setClearColor(c, a) { r.clear.copy(c); r.alpha = a; },
  };
  return r;
}

function sun(): THREE.DirectionalLight {
  const s = new THREE.DirectionalLight(0xffffff, 1);
  s.position.set(Math.sqrt(1 - 0.8 * 0.8) * 200, 0.8 * 200, 0);
  return s;
}
const SHADOWS_ON: GfxEffects = { ...NO_EFFECTS, shadows: true };

interface FrameResult {
  /** Visible named casters seen by each cascade's caster renderer. */
  shadow: Array<{ light: string; visible: string[] }>;
  /** Names the world draw would draw (every visible named mesh) after the shadow pass ran. */
  main: string[];
  /** After afterRender. */
  after: string[];
  error: unknown;
}

const names = (o: THREE.Object3D): string[] => { const out: string[] = []; o.traverseVisible((m) => { if ((m as THREE.Mesh).isMesh && m.name) out.push(m.name); }); return out; };

/** One frame in main.ts's order: cull.update, the render (the shadow pass runs inside it, ahead of the world draw), cull.afterRender. */
function frame(cull: DoorwayRectCull, pass: ShadowFrame, r: StubShadowRenderer, rg: Rig, n: number): FrameResult {
  cull.update(rg.reg, cam());
  const ctx: GfxFrameContext = { renderer: r as never, scene: rg.scene, camera: new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000), effects: SHADOWS_ON, env: { ...NULL_ENV, sun: () => sun() }, frame: n };
  r.seen.length = 0;
  let error: unknown = null;
  try { pass.render(ctx); } catch (e) { error = e; }
  const shadow = r.seen.map((x) => ({ ...x }));
  const main = names(rg.scene);
  cull.afterRender();
  return { shadow, main, after: names(rg.scene), error };
}

afterEach(() => {
  syncObjectClip(false, [], new Map(), []);
  syncFurnitureClip(false, new Map());
  sunShadowsLive.on = false;
  threeOffGate.active = null;
  cullHiddenCasters.length = 0;
});

describe('acgl2 threeOff: the cull stops keeping shadow casters for a shadow pass that never runs', () => {
  const culled = (): [number, number] => {
    const rg = rig();
    sunShadowsLive.on = true;
    const cull = new DoorwayRectCull();
    cull.cullCasters = false; // the page switch is off: a caster is kept while a shadow pass is live
    cull.update(rg.reg, cam());
    return [cull.stats.furnitureCulled, cull.stats.objectPartsCulled];
  };

  it('with a live sun shadow and casters kept the held casters stay; under the threeOff gate they are culled like the plain ones', () => {
    expect(culled()).toEqual([1, 1]); // the control: only the two non-casters
    threeOffGate.active = () => true;
    expect(culled()).toEqual([2, 2]);
  });
});

describe('doorway cull casters: culled for the world draw, shown to the shadow pass', () => {
  it('a culled caster is hidden in the main draw, visible inside both cascades the real ShadowFrame draws, hidden again after the pass, and visible after afterRender', () => {
    const rg = rig();
    sunShadowsLive.on = true;
    const cull = new DoorwayRectCull();
    const r = stubRenderer(rg.scene);
    const pass = new ShadowFrame();
    const f = frame(cull, pass, r, rg, 1);
    expect(f.error).toBeNull();
    // Both cascades ran this frame (first frame: near and far), and every caster, held ones included, reached each one.
    expect(f.shadow.map((s) => s.light)).toEqual(['dwShadow.near', 'dwShadow.far']);
    for (const s of f.shadow) expect(s.visible.sort()).toEqual(['furnCaster', 'in_door', 'obj_body']);
    // The world draw loses the two held casters and the two held non-casters; the one in the doorway stays.
    expect(f.main).not.toContain('furnCaster');
    expect(f.main).not.toContain('obj_body');
    expect(f.main).not.toContain('furnPlain');
    expect(f.main).not.toContain('obj_hand');
    expect(f.main).toContain('in_door');
    expect(cull.stats.furnitureCulled).toBe(2);
    expect(cull.stats.objectPartsCulled).toBe(2);
    // Hidden again after the pass, the non-casters were never shown to it, and afterRender gives every mesh back.
    expect(f.after).toEqual(expect.arrayContaining(['furnCaster', 'furnPlain', 'obj_body', 'obj_hand', 'in_door']));
    expect(cullHiddenCasters).toEqual([]);
    expect(rg.casters.concat(rg.plains).every((m) => m.visible)).toBe(true);
    expect(rg.casters.concat(rg.plains).every((m) => m.userData[DOORWAY_CULLED_KEY] === undefined)).toBe(true);
  });

  it('the casters are hidden for the world draw between the pass and afterRender (not left shown by the pass)', () => {
    const rg = rig();
    const cull = new DoorwayRectCull();
    const r = stubRenderer(rg.scene);
    cull.update(rg.reg, cam());
    expect(cullHiddenCasters.slice().sort((a, b) => (a as THREE.Mesh).name.localeCompare((b as THREE.Mesh).name))).toEqual([rg.furnCaster, rg.obj.parts[0]]);
    new ShadowFrame().render({ renderer: r as never, scene: rg.scene, camera: new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000), effects: SHADOWS_ON, env: { ...NULL_ENV, sun: () => sun() }, frame: 1 });
    expect(rg.casters.map((m) => m.visible)).toEqual([false, false]);
    expect(rg.plains.map((m) => m.visible)).toEqual([false, false]);
    cull.afterRender();
    expect(cullHiddenCasters).toEqual([]);
    expect(rg.casters.concat(rg.plains).map((m) => m.visible)).toEqual([true, true, true, true]);
  });

  it('with cullCasters off (?cullcasters=0) the old rule holds: casters stay drawn while the pass can draw, nothing is listed, the pass sees them without any reveal', () => {
    const rg = rig();
    sunShadowsLive.on = true;
    const cull = new DoorwayRectCull();
    cull.cullCasters = false;
    const r = stubRenderer(rg.scene);
    const f = frame(cull, new ShadowFrame(), r, rg, 1);
    expect(f.main).toEqual(expect.arrayContaining(['furnCaster', 'obj_body', 'in_door']));
    expect(f.main).not.toContain('furnPlain');
    expect(f.main).not.toContain('obj_hand');
    for (const s of f.shadow) expect(s.visible.sort()).toEqual(['furnCaster', 'in_door', 'obj_body']);
    expect(cull.stats.furnitureCulled).toBe(1);
    expect(cull.stats.objectPartsCulled).toBe(1);
  });

  it('runDoorwayRectCull carries the switch: either the page switch or the debug toggle off is the old rule, both on culls casters', () => {
    const rg = rig();
    sunShadowsLive.on = true;
    const cull = new DoorwayRectCull();
    const inputs: RunDoorwayCullInputs = {
      pageSwitch: true, debugOn: true, clipEnabled: true, landscapeVisible: true, indoorView: null,
      renderer: { getContext: () => ({ getContextAttributes: () => ({ stencil: true }) }) },
      cullCastersPage: true, cullCastersDebug: true, flood: DOORWAY_FLOOD_OFF, occlusion: DOORWAY_OCCLUSION_OFF, planes: DOORWAY_PLANES_OFF,
    };
    for (const off of [{ cullCastersPage: false }, { cullCastersDebug: false }, { cullCastersPage: false, cullCastersDebug: false }]) {
      runDoorwayRectCull(cull, { ...inputs, ...off }, rg.reg, cam());
      expect([rg.furnCaster.visible, rg.obj.parts[0].visible], JSON.stringify(off)).toEqual([true, true]);
      expect(cullHiddenCasters).toEqual([]);
      cull.afterRender();
    }
    runDoorwayRectCull(cull, inputs, rg.reg, cam());
    expect([rg.furnCaster.visible, rg.obj.parts[0].visible]).toEqual([false, false]);
    expect(cullHiddenCasters.length).toBe(2);
    cull.afterRender();
  });

  it('a throw inside the shadow pass still hides the revealed casters again (and the list is cleared by afterRender)', () => {
    const rg = rig();
    const cull = new DoorwayRectCull();
    const r = stubRenderer(rg.scene);
    r.boom = true;
    cull.update(rg.reg, cam());
    expect(() => new ShadowFrame().render({ renderer: r as never, scene: rg.scene, camera: new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000), effects: SHADOWS_ON, env: { ...NULL_ENV, sun: () => sun() }, frame: 1 })).toThrow('caster boom');
    expect(rg.casters.map((m) => m.visible)).toEqual([false, false]); // not left visible by the aborted pass
    cull.afterRender();
    expect(rg.casters.map((m) => m.visible)).toEqual([true, true]);
    expect(cullHiddenCasters).toEqual([]);
  });

  it('a caster that is already visible when the pass starts is left visible (the pass only hides what it showed)', () => {
    const rg = rig();
    const cull = new DoorwayRectCull();
    const r = stubRenderer(rg.scene);
    cull.update(rg.reg, cam());
    rg.furnCaster.visible = true; // an owner showed it again between the cull and the pass
    new ShadowFrame().render({ renderer: r as never, scene: rg.scene, camera: new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000), effects: SHADOWS_ON, env: { ...NULL_ENV, sun: () => sun() }, frame: 1 });
    expect(rg.furnCaster.visible).toBe(true);
    expect(rg.obj.parts[0].visible).toBe(false);
    cull.afterRender();
  });

  it('release, a cull that did not draw (the next update), and a failed update all empty the list and show the casters', () => {
    const rg = rig();
    const cull = new DoorwayRectCull();
    cull.update(rg.reg, cam());
    expect(cullHiddenCasters.length).toBe(2);
    cull.release();
    expect(cullHiddenCasters).toEqual([]);
    expect(rg.casters.every((m) => m.visible)).toBe(true);

    cull.update(rg.reg, cam());
    expect(cullHiddenCasters.length).toBe(2);
    cull.update(rg.reg, cam()); // the previous draw never happened: its hides and its list entries are dropped, then re-decided
    expect(cullHiddenCasters.length).toBe(2);
    cull.afterRender();

    // A throw after the furniture section has listed its caster: safeFrame shows everything and empties the list.
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const bad = { get visible(): boolean { throw new Error('broken root'); } } as unknown as THREE.Object3D;
    objectClipRoots.push(bad);
    try {
      cull.safeFrame(true, rg.reg, cam());
    } finally { objectClipRoots.pop(); }
    expect(err).toHaveBeenCalledTimes(1);
    err.mockRestore();
    expect(cullHiddenCasters).toEqual([]);
    expect(rg.casters.concat(rg.plains).every((m) => m.visible)).toBe(true);
  });

  it('a caster not yet drawn once is kept, and not listed (the first-draw guard is the same in both sections)', () => {
    const rg = rig({ fresh: true });
    const fresh1 = rg.scene.getObjectByName('fresh_furn')!, fresh2 = rg.scene.getObjectByName('fresh_part')!;
    const cull = new DoorwayRectCull();
    cull.update(rg.reg, cam());
    expect([fresh1.visible, fresh2.visible]).toEqual([true, true]);
    expect(cull.stats.keptFirstDraw).toBe(2);
    expect(cullHiddenCasters).not.toContain(fresh1);
    expect(cullHiddenCasters).not.toContain(fresh2);
    cull.afterRender();
  });
});

describe('doorway cull casters: the main.ts wiring', () => {
  it('cullCastersInput: the page switch and the debug toggle must both be on', () => {
    expect([cullCastersInput(true, true), cullCastersInput(true, false), cullCastersInput(false, true), cullCastersInput(false, false)]).toEqual([true, false, false, false]);
  });

  it('cullCastersToggle (acDebug.setCullCasters): no argument reports only; a value sets the toggle and re-applies at once', () => {
    expect(cullCastersToggle(true, undefined)).toEqual({ next: true, reapply: false });
    expect(cullCastersToggle(false, undefined)).toEqual({ next: false, reapply: false });
    expect(cullCastersToggle(true, false)).toEqual({ next: false, reapply: true });
    expect(cullCastersToggle(false, true)).toEqual({ next: true, reapply: true });
  });

  // main.ts itself cannot be imported, and the hygiene ratchet bans a test that reads it. What pins its call is the type: DoorwayCullInputs makes both
  // cullCasters fields required, so deleting main.ts's line is a tsc error (the PR body records the run). The probe's capture length (a whole number of
  // SH_FAR_EVERY renders) is pinned in tests/verify-probe-doorway-cull-session.ts.
});
