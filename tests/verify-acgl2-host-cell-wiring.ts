/**
 * acgl2 host: the env-cell wiring (M2, A2.5): the install attaches the cell hub to an instance that takes the cell feed, acgl2 then draws EVERY frame (outdoors,
 * indoor view, dungeon), the hub's snapshot reaches acgl2 BEFORE its frame begins, three's main pass skips exactly the drawables of the cells acgl2 drew, and an
 * instance without the cell feed keeps three drawing the non-outdoor frames as before.
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { Acgl2Dats, FrameStats } from '../packages/acgl2/src/index.ts';
import { mirrorCameraX } from '../packages/renderer/src/scene/WorldMirror.ts';
import { Acgl2FeedHub } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';
import { Acgl2CellFeedHub, type CellFrame, type CellFrameSources } from '../packages/renderer/src/dreamweave/acgl2/cellFeed.ts';
import { createAcgl2CellDrawables } from '../packages/renderer/src/dreamweave/acgl2/roots.ts';
import { installAcgl2, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';
import { STATIC_ANIM_KEY } from '../packages/renderer/src/world/StaticAnimationDriver.ts';

const STATS: FrameStats = { draws: 7, glCalls: 9, programSwitches: 1, textureBinds: 1, triangles: 10, partsTested: 3, partsDrawn: 3, cullMs: 0, submitMs: 0, blocksLoaded: 1, blocksCapacity: 10, blocksRefused: 0, blocksEvicted: 0 };
const FAKE_DATS = { cell: { getFileData: () => null }, portal: { getFileData: () => null, hasFile: () => false }, region: {} } as unknown as Acgl2Dats;

function fakeAcgl2(withCells: boolean, withViewer = false) {
  const calls: string[] = [];
  const frames: Array<{ mode: number; drawn: number[] }> = [];
  const a: Acgl2Instance & { calls: string[]; frames: typeof frames } = {
    calls, frames,
    health: { ok: true }, programsReady: () => true, finishPrograms: () => null, stats: STATS, profile: false,
    dispose: () => { calls.push('dispose'); }, invalidateGlState: () => {},
    beginFrame: () => { calls.push('begin'); }, drawOpaque: () => { calls.push('opaque'); }, drawAlpha: () => { calls.push('alpha'); },
    attachDats: () => null, loadBlock: () => true, unloadBlock: () => {}, setObjectsLoaded: () => {}, restoreContext: () => {},
  };
  if (withCells) {
    a.loadCell = (id) => { calls.push(`loadCell ${id.toString(16)}`); return true; };
    a.unloadCell = (id) => { calls.push(`unloadCell ${id.toString(16)}`); };
    if (withViewer) a.setViewerLight = (on, x, y, z, r, g, b, i, f) => { calls.push(`viewer ${on} ${[x, y, z, r, g, b, i, f].join(',')}`); };
    a.setCellFrame = (f: CellFrame) => { calls.push('setCellFrame'); frames.push({ mode: f.mode, drawn: Array.from(f.drawn.ids.subarray(0, f.drawn.count)) }); };
  }
  return a;
}

/** A cell group the way EnvCellRenderer builds one: cell geometry mesh, an instanced furniture pool mesh, per-object stab groups (one animated), an anchor with a light. */
function cellGroup() {
  const g = new THREE.Group();
  const geom = new THREE.Mesh(); geom.userData.cellGeometry = true;
  const pool = new THREE.Mesh(); pool.name = 'envfurninst';
  const plain = new THREE.Group(); const plainMesh = new THREE.Mesh(); const plainLight = new THREE.PointLight(); plain.add(plainMesh, plainLight);
  const animated = new THREE.Group(); animated.userData[STATIC_ANIM_KEY] = 5; const animMesh = new THREE.Mesh(); animated.add(animMesh);
  const anchor = new THREE.Object3D(); const anchorLight = new THREE.PointLight(); anchor.add(anchorLight);
  g.add(geom, pool, plain, animated, anchor);
  return { g, geom, pool, plain, plainMesh, plainLight, animated, animMesh, anchor, anchorLight };
}

describe('acgl2 cell drawables: what three skips for a cell acgl2 drew', () => {
  it('the cell mesh, the instanced pool and the non-animated stab meshes; never the group, the lights, the anchors or an animated stab', () => {
    const c = cellGroup();
    const draw = createAcgl2CellDrawables({ surface: () => undefined, dungeon: (id) => (id === 0x59500101 ? c.g : undefined) });
    const out: THREE.Object3D[] = [];
    draw({ drawn: { ids: Uint32Array.from([0x59500101, 0x59500102]), count: 2 } }, out);
    expect(new Set(out)).toEqual(new Set([c.geom, c.pool, c.plainMesh]));
    expect(out).not.toContain(c.g); expect(out).not.toContain(c.plain); expect(out).not.toContain(c.plainLight);
    expect(out).not.toContain(c.animMesh); expect(out).not.toContain(c.anchorLight);
  });

  it('only the drawn ids, surface cells by (block key, index), and an already hidden mesh is not listed', () => {
    const a = cellGroup(), b = cellGroup();
    b.geom.visible = false;
    const draw = createAcgl2CellDrawables({
      surface: (blockKey, index) => (blockKey === 0xa9b4 && index === 0x101 ? a.g : blockKey === 0xa9b4 && index === 0x102 ? b.g : undefined),
      dungeon: () => undefined,
    });
    const out: THREE.Object3D[] = [];
    draw({ drawn: { ids: Uint32Array.from([0xa9b40101, 0xa9b40102, 0xa9b40103]), count: 2 } }, out); // the third id is past `count`
    expect(out).toContain(a.geom); expect(out).toContain(b.pool);
    expect(out).not.toContain(b.geom);
    expect(out.length).toBe(3 + 2);
  });
});

function rig(withCells: boolean, outdoors: boolean, viewer: { on: boolean } | null = null) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(); mirrorCameraX(camera);
  const sky = new THREE.Mesh(); scene.add(sky);
  const land = new THREE.Mesh(); scene.add(land);
  const sun = new THREE.DirectionalLight(); scene.add(sun);
  const c = cellGroup(); scene.add(c.g);
  const renders: string[] = [];
  const gl = { FRAMEBUFFER_BINDING: 1, getParameter: () => null };
  const hiddenAtRender: THREE.Object3D[] = [];
  const renderer = {
    autoClear: true, info: { autoReset: true, reset() {} }, resetState() {}, getRenderTarget: () => null, setRenderTarget() {},
    render(s: THREE.Object3D) {
      if (s !== scene) { renders.push('empty'); return; }
      renders.push('main');
      hiddenAtRender.length = 0;
      for (const o of [c.geom, c.pool, c.plainMesh, c.animMesh, land]) if (!o.visible) hiddenAtRender.push(o);
    },
    getDrawingBufferSize: (t: THREE.Vector2) => t.set(100, 50), getContext: () => gl, domElement: new EventTarget(),
  };
  const host: Acgl2SceneHost = { scene, camera, renderer: renderer as unknown as THREE.WebGLRenderer, worldDrawHook: null };
  const a = fakeAcgl2(withCells, viewer !== null);
  const cellHub = new Acgl2CellFeedHub();
  const cellsMap = new Map<number, { visible: boolean }>([[0x59500101, { visible: true }]]);
  const sources: CellFrameSources = {
    surface: () => new Map(), indoorView: () => null, indoorClip: () => null, landscape: () => false,
    dungeon: { active: () => true, cells: () => cellsMap, drawnCells: () => null },
  };
  const state = { outdoors };
  const inst = installAcgl2({
    host, search: '', debugBag: () => ({}), hub: new Acgl2FeedHub(),
    roots: { sky: () => [sky], ported: () => [land] },
    sources: { sun, ambient: new THREE.AmbientLight(), objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 },
    dats: () => FAKE_DATS, outdoors: () => state.outdoors,
    cells: {
      hub: cellHub, sources, drawables: createAcgl2CellDrawables({ surface: () => undefined, dungeon: (id) => (id === 0x59500101 ? c.g : undefined) }),
      ...(viewer ? { viewerLight: (out: Float64Array) => { out.set([1, 2, 3, 1, 1, 1, 2.25, 10]); return viewer.on; } } : {}),
    },
    load: () => Promise.resolve(() => a), log: () => {}, now: (() => { let t = 0; return () => (t += 0.5); })(),
  });
  const frame = () => {
    const plain = () => { renders.push('plain'); };
    if (host.worldDrawHook) host.worldDrawHook(renderer as unknown as THREE.WebGLRenderer, scene, camera, plain); else plain();
  };
  const enable = async (): Promise<boolean> => { inst.setEnabled(true); await new Promise<void>((r) => setTimeout(r, 0)); return inst.handle.enabled; };
  return { inst, a, frame, enable, renders, hiddenAtRender, cellHub, c, land, state };
}

describe('acgl2 install with the cell feed', () => {
  it('a dungeon frame (outdoors() false) is acgl2\'s: the cell hub is attached, loads the cell, hands acgl2 the snapshot BEFORE beginFrame, then three\'s main pass skips the ported root and the cell drawables only', async () => {
    const r = rig(true, false);
    expect(await r.enable()).toBe(true);
    expect(r.inst.info().cellFeed).toBe('attached');
    r.frame();
    expect(r.a.calls).toEqual(['loadCell 59500101', 'setCellFrame', 'begin', 'opaque', 'alpha']);
    expect(r.a.frames).toEqual([{ mode: 2, drawn: [0x59500101] }]);
    expect(new Set(r.hiddenAtRender)).toEqual(new Set([r.land, r.c.geom, r.c.pool, r.c.plainMesh])); // the animated stab's mesh stays
    expect([r.land, r.c.geom, r.c.pool, r.c.plainMesh, r.c.animMesh].every((o) => o.visible)).toBe(true); // restored
    expect(r.renders).toContain('main');
    expect(r.inst.handle.stats.draws).toBe(7);
  });

  it('the viewer light is read from the host and handed to acgl2 after the cell frame and before the frame begins; off when the host says so; a host without it hands nothing', async () => {
    const on = rig(true, false, { on: true });
    expect(await on.enable()).toBe(true);
    on.frame();
    expect(on.a.calls).toEqual(['loadCell 59500101', 'setCellFrame', 'viewer true 1,2,3,1,1,1,2.25,10', 'begin', 'opaque', 'alpha']);
    const off = rig(true, false, { on: false });
    expect(await off.enable()).toBe(true);
    off.frame();
    expect(off.a.calls[2]).toBe('viewer false 1,2,3,1,1,1,2.25,10');
    const none = rig(true, false);
    expect(await none.enable()).toBe(true);
    none.frame();
    expect(none.a.calls.some((c) => c.startsWith('viewer'))).toBe(false);
  });

  it('an instance without the cell feed leaves the cell hub detached and a non-outdoor frame three\'s, exactly as before', async () => {
    const r = rig(false, false);
    expect(await r.enable()).toBe(true);
    expect(r.inst.info().cellFeed).toBe('none');
    expect(r.cellHub.attached).toBe(false);
    r.frame();
    expect(r.renders).toEqual(['plain']);
    expect(r.a.calls).toEqual([]);
    r.state.outdoors = true;
    r.frame();
    expect(r.a.calls).toEqual(['begin', 'opaque', 'alpha']); // outdoors: acgl2 draws, no cell frame is made
    expect(r.hiddenAtRender).toEqual([r.land]);
  });

  it('dispose detaches the cell hub', async () => {
    const r = rig(true, false);
    await r.enable();
    r.frame();
    expect(r.cellHub.attached).toBe(true);
    r.inst.dispose();
    expect(r.cellHub.attached).toBe(false);
  });
});
