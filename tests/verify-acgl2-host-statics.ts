/**
 * acgl2 host side of the default-animation statics (A4.3): which three.js meshes three's main pass skips (roots.ts `createAcgl2StaticDrawables`),
 * and the install's order of calls (`updateStatics` before `beginFrame`, with the host clock in seconds; the factory told `animatedStatics`).
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { Acgl2Dats, FrameStats } from '../packages/acgl2/src/index.ts';
import { mirrorCameraX } from '../packages/renderer/src/scene/WorldMirror.ts';
import { createAcgl2StaticDrawables } from '../packages/renderer/src/dreamweave/acgl2/roots.ts';
import { Acgl2FeedHub } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';
import { installAcgl2, type Acgl2HeldStatics, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';
import { StaticAnimationDriver, tagStaticDefaultAnimation } from '../packages/renderer/src/world/StaticAnimationDriver.ts';
import { legacyInstall } from './_harness/acgl2LegacyInstall.ts';

/** A looping static as the streamer builds it: a Group at a place with part_N meshes and a DAT light riding it. */
function staticGroup(setupId: number, x: number, y: number, z: number): { g: THREE.Group; meshes: THREE.Mesh[]; light: THREE.PointLight } {
  const g = new THREE.Group();
  g.position.set(x, y, z);
  const meshes = [new THREE.Mesh(), new THREE.Mesh()];
  meshes.forEach((m, i) => { m.name = `part_${i}`; g.add(m); });
  const light = new THREE.PointLight(); g.add(light);
  tagStaticDefaultAnimation(g, setupId, 0x03000001);
  return { g, meshes, light };
}

/** A driver registry with these nodes "running" (the same call shape as StaticAnimationDriver.forEachRunning). */
const running = (nodes: THREE.Object3D[]) => ({ forEachRunning: (visit: (n: THREE.Object3D, frozen: boolean) => void) => { for (const n of nodes) visit(n, false); } });

describe('static drawables: the three.js meshes of the statics acgl2 holds', () => {
  it('only the Meshes of a held static are listed (never its root, never its light); a static acgl2 does not hold is left alone', () => {
    const a = staticGroup(0x02000001, 10, 2, 30), b = staticGroup(0x02000002, 50, 2, 70);
    const draw = createAcgl2StaticDrawables(running([a.g, b.g]));
    const held: Acgl2HeldStatics = { version: 1, holds: (id, x, y, z) => id === 0x02000001 && x === 10 && y === 2 && z === 30 };
    const out: THREE.Object3D[] = [];
    draw(held, out);
    expect(out).toEqual(a.meshes);
    expect(out).not.toContain(a.g);
    expect(out).not.toContain(a.light);
  });

  it('holds() is asked once per object and held-set version, not every frame; a new version asks again (the held set changed)', () => {
    const a = staticGroup(0x02000001, 10, 2, 30);
    const draw = createAcgl2StaticDrawables(running([a.g]));
    let asked = 0;
    const held = { version: 3, holds: () => { asked++; return true; } };
    const out: THREE.Object3D[] = [];
    for (let k = 0; k < 10; k++) { out.length = 0; draw(held, out); expect(out.length).toBe(2); }
    expect(asked).toBe(1);
    const next = { version: 4, holds: () => { asked++; return false; } };
    out.length = 0; draw(next, out);
    expect(asked).toBe(2);
    expect(out.length).toBe(0);
  });

  it('works over the real StaticAnimationDriver registry (a tagged static attached to it is found by forEachRunning)', () => {
    const a = staticGroup(0x02000001, 10, 2, 30);
    const anim = { id: 0x03000001, flags: 0, numParts: 2, numFrames: 2, posFrames: [], partFrames: [0, 1].map(() => ({ frames: [0, 1].map(() => ({ origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } })), hooks: [] })) };
    const driver = new StaticAnimationDriver({ loadAnimation: () => anim as never });
    driver.attach(a.g);
    expect(driver.count).toBe(1);
    const out: THREE.Object3D[] = [];
    createAcgl2StaticDrawables(driver)({ version: 1, holds: () => true }, out);
    expect(out).toEqual(a.meshes);
  });
});

const STATS: FrameStats = { draws: 1, glCalls: 1, programSwitches: 1, textureBinds: 1, triangles: 1, partsTested: 1, partsDrawn: 1, cullMs: 0, submitMs: 0, blocksLoaded: 1, blocksCapacity: 2688, blocksRefused: 0, blocksEvicted: 0 };
const FAKE_DATS = { cell: { getFileData: () => null }, portal: { getFileData: () => null, hasFile: () => false }, region: {} } as unknown as Acgl2Dats;

function rig(opts: { statics?: boolean; updateThrows?: boolean } = {}) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(); mirrorCameraX(camera);
  const sky = new THREE.Mesh(); scene.add(sky);
  const land = new THREE.Mesh(); scene.add(land);
  const sun = new THREE.DirectionalLight(); scene.add(sun);
  const s = staticGroup(0x02000001, 10, 2, 30), other = staticGroup(0x02000002, 90, 2, 90);
  scene.add(s.g); scene.add(other.g);
  const hiddenAtRender: THREE.Object3D[] = [];
  const watch = [land, ...s.meshes, ...other.meshes, s.g];
  const gl = { FRAMEBUFFER_BINDING: 1, getParameter: () => null };
  const renderer = {
    autoClear: true, info: { autoReset: true, reset() {} }, resetState() {}, getRenderTarget: () => null, setRenderTarget() {},
    render(sc: THREE.Object3D) { if (sc === scene) for (const o of watch) if (!o.visible) hiddenAtRender.push(o); },
    getDrawingBufferSize: (t: THREE.Vector2) => t.set(100, 50), getContext: () => gl, domElement: new EventTarget(),
  };
  const host: Acgl2SceneHost = { scene, camera, renderer: renderer as unknown as THREE.WebGLRenderer, worldDrawHook: null };
  const calls: string[] = [];
  const held = { version: 1, holds: (id: number) => id === 0x02000001 };
  const a = {
    calls, health: { ok: true }, programsReady: () => true, finishPrograms: () => null, stats: STATS, profile: false,
    dispose() {}, invalidateGlState() {}, beginFrame: () => { calls.push('begin'); }, drawOpaque() { calls.push('opaque'); }, drawAlpha() { calls.push('alpha'); },
    attachDats: () => null, loadBlock: () => true, setFocus() {}, unloadBlock() {}, setObjectsLoaded() {}, restoreContext() {},
    updateStatics: (t: number) => { calls.push(`statics ${t}`); if (opts.updateThrows) throw new Error('statics broke'); },
    statics: held,
  } as unknown as Acgl2Instance & { calls: string[] };
  const inits: Array<Record<string, unknown>> = [];
  const logs: string[] = [];
  const inst = installAcgl2({
    host, search: '', ...legacyInstall(''), debugBag: () => ({}), hub: new Acgl2FeedHub(),
    roots: { sky: () => [sky], ported: () => [land] },
    sources: { sun, ambient: new THREE.AmbientLight(), objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 },
    dats: () => FAKE_DATS, outdoors: () => true,
    ...(opts.statics === false ? {} : { statics: { drawables: createAcgl2StaticDrawables(running([s.g, other.g])) } }),
    load: () => Promise.resolve((init) => { inits.push(init as unknown as Record<string, unknown>); return a; }),
    log: (m) => { logs.push(m); }, now: (() => { let t = 0; return () => (t += 1500); })(),
  });
  const frame = () => {
    const plain = () => { /* three alone */ };
    if (host.worldDrawHook) host.worldDrawHook(renderer as unknown as THREE.WebGLRenderer, scene, camera, plain);
  };
  const enable = async (): Promise<boolean> => { inst.setEnabled(true); await new Promise<void>((r) => setTimeout(r, 0)); return inst.handle.enabled; };
  return { inst, a, frame, enable, hiddenAtRender, s, other, land, inits, logs };
}

describe('acgl2 install with the default-animation statics', () => {
  it('steps them before beginFrame with the host clock in seconds, and three\'s main pass skips the held static\'s meshes only (and the ported root); all visible again after', async () => {
    const r = rig();
    expect(await r.enable()).toBe(true);
    expect(r.inits[0].animatedStatics).toBe(true);
    r.frame();
    expect(r.a.calls.slice(0, 2)).toEqual(['statics 1.5', 'begin']);
    expect(new Set(r.hiddenAtRender)).toEqual(new Set([r.land, ...r.s.meshes]));
    expect([r.land, ...r.s.meshes, ...r.other.meshes, r.s.g].every((o) => o.visible)).toBe(true);
    r.frame();
    const stat = r.a.calls.filter((c) => c.startsWith('statics'));
    expect(stat.length).toBe(2);
    expect(stat[0]).toBe('statics 1.5');
    expect(Number(stat[1].slice(8))).toBeGreaterThan(1.5); // the host clock is read a few times a frame; it only has to have moved on, in seconds
  });

  it('a host with no statics hook builds the core with animatedStatics false, never steps, and hides no static mesh', async () => {
    const r = rig({ statics: false });
    expect(await r.enable()).toBe(true);
    expect(r.inits[0].animatedStatics).toBe(false);
    r.frame();
    expect(r.a.calls.some((c) => c.startsWith('statics'))).toBe(false);
    expect(new Set(r.hiddenAtRender)).toEqual(new Set([r.land]));
  });

  it('an updateStatics that throws is logged and the frame still draws; acgl2 keeps drawing the held statics at their last pose, so three\'s copies stay hidden (no double draw)', async () => {
    const r = rig({ updateThrows: true });
    expect(await r.enable()).toBe(true);
    r.frame();
    expect(r.logs.some((m) => m.includes('updateStatics threw'))).toBe(true);
    expect(new Set(r.hiddenAtRender)).toEqual(new Set([r.land, ...r.s.meshes]));
    expect([r.land, ...r.s.meshes, r.s.g].every((o) => o.visible), 'all visible again after the frame').toBe(true);
    expect(r.a.calls).toContain('opaque');
  });
});
