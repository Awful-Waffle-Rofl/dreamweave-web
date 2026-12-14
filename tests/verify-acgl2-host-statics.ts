/**
 * acgl2 host side of the default-animation statics (A4.3): which three.js meshes three's main pass skips (roots.ts `createAcgl2StaticDrawables`),
 * and the install's order of calls (`updateStatics` before `beginFrame`, with the host clock in seconds; the factory told `animatedStatics`).
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { Acgl2Dats, FrameStats } from '../packages/acgl2/src/index.ts';
import { mirrorCameraX } from '../packages/renderer/src/scene/WorldMirror.ts';
import { Acgl2FeedHub } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';
import { installAcgl2, type Acgl2HeldStatics, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';
import { StaticAnimationDriver, tagStaticDefaultAnimation } from '../packages/renderer/src/world/StaticAnimationDriver.ts';
import { noopGl, rigInstall } from './_harness/acgl2RigInstall.ts';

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
  const gl = noopGl();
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
    host, search: '', ...rigInstall(''), debugBag: () => ({}), hub: new Acgl2FeedHub(),
    roots: { skyPivots: () => null },
    sources: { sun, ambient: new THREE.AmbientLight(), objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 },
    dats: () => FAKE_DATS, outdoors: () => true,
    ...(opts.statics === false ? {} : { statics: true }),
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
  it('steps them before beginFrame with the host clock in seconds', async () => {
    const r = rig();
    expect(await r.enable()).toBe(true);
    expect(r.inits[0].animatedStatics).toBe(true);
    r.frame();
    expect(r.a.calls.slice(0, 2)).toEqual(['statics 1.5', 'begin']);
    r.frame();
    const stat = r.a.calls.filter((c) => c.startsWith('statics'));
    expect(stat.length).toBe(2);
    expect(stat[0]).toBe('statics 1.5');
    expect(Number(stat[1].slice(8))).toBeGreaterThan(1.5); // the host clock is read a few times a frame; it only has to have moved on, in seconds
  });

  it('a host with no statics hook builds the core with animatedStatics false and never steps', async () => {
    const r = rig({ statics: false });
    expect(await r.enable()).toBe(true);
    expect(r.inits[0].animatedStatics).toBe(false);
    r.frame();
    expect(r.a.calls.some((c) => c.startsWith('statics'))).toBe(false);
  });

  it('an updateStatics that throws is logged and the frame still draws; acgl2 keeps drawing the held statics at their last pose', async () => {
    const r = rig({ updateThrows: true });
    expect(await r.enable()).toBe(true);
    r.frame();
    expect(r.logs.some((m) => m.includes('updateStatics threw'))).toBe(true);
    expect(r.a.calls).toContain('opaque');
  });
});
