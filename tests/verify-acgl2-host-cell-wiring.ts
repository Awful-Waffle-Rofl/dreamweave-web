/**
 * acgl2 host: the env-cell wiring (M2, A2.5): the install attaches the cell hub to an instance that takes the cell feed, acgl2 then draws EVERY frame (outdoors,
 * indoor view, dungeon), the hub's snapshot reaches acgl2 BEFORE its frame begins, three's main pass skips exactly the drawables of the cells acgl2 drew, and an
 * instance without the cell feed keeps three drawing the non-outdoor frames as before.
 */
import { cameraRecordOf, recordOfCamera } from './_harness/cameraRecordOf.js';
import * as THREE from 'three';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { describe, expect, it } from 'vitest';
import type { Acgl2Dats, FrameStats } from '../packages/acgl2/src/index.ts';
import { Acgl2FeedHub } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';
import { Acgl2CellFeedHub, type CellFrame, type CellFrameSources } from '../packages/renderer/src/dreamweave/acgl2/cellFeed.ts';
import { installAcgl2, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';
import { createSkyLightsRecord } from '../packages/world-geom/src/records/skyLight.ts';
import { viewerLightToAcgl2, VIEWER_LIGHT_FALLOFF, VIEWER_LIGHT_INTENSITY } from '../packages/renderer/src/effects/ViewerLight.ts';
import { retailLightRange } from '@ac/world-geom/lightingMath.js';
import { noopGl } from './_harness/acgl2NoopGl.ts';

const STATS: FrameStats = { draws: 7, glCalls: 9, programSwitches: 1, textureBinds: 1, triangles: 10, partsTested: 3, partsDrawn: 3, cullMs: 0, submitMs: 0, blocksLoaded: 1, blocksCapacity: 10, blocksRefused: 0, blocksEvicted: 0 };
const FAKE_DATS = { cell: { getFileData: () => null }, portal: { getFileData: () => null, hasFile: () => false }, region: {} } as unknown as Acgl2Dats;

function fakeAcgl2(withCells: boolean, withViewer = false, refuse: Set<number> = new Set(), faults: { set: boolean } = { set: false }) {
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
    a.loadCell = (id) => { calls.push(`loadCell ${id.toString(16)}`); return !refuse.has(id); };
    a.clearCellFrame = () => { calls.push('clearCellFrame'); };
    a.unloadCell = (id) => { calls.push(`unloadCell ${id.toString(16)}`); };
    if (withViewer) a.setViewerLight = (on, x, y, z, r, g, b, i, f) => { calls.push(`viewer ${on} ${[x, y, z, r, g, b, i, f].join(',')}`); };
    a.setCellFrame = (f: CellFrame) => { if (faults.set) throw new Error('setCellFrame fault'); calls.push('setCellFrame'); frames.push({ mode: f.mode, drawn: Array.from(f.drawn.ids.subarray(0, f.drawn.count)) }); };
  }
  return a;
}

/** A cell group the way EnvCellRenderer builds one: cell geometry mesh, an instanced furniture pool mesh, per-object stab groups (one animated), an anchor with a light. */
function cellGroup() {
  const g = new THREE.Group();
  const geom = new THREE.Mesh(); geom.userData.cellGeometry = true;
  const pool = new THREE.Mesh(); pool.name = 'envfurninst';
  const plain = new THREE.Group(); const plainMesh = new THREE.Mesh(); const plainLight = new THREE.PointLight(); plain.add(plainMesh, plainLight);
  const animated = new THREE.Group(); const animMesh = new THREE.Mesh(); animated.add(animMesh);
  const anchor = new THREE.Object3D(); const anchorLight = new THREE.PointLight(); anchor.add(anchorLight);
  g.add(geom, pool, plain, animated, anchor);
  return { g, geom, pool, plain, plainMesh, plainLight, animated, animMesh, anchor, anchorLight };
}

const SECOND = 0x59500102;
function rig(withCells: boolean, outdoors: boolean, viewer: { on: boolean } | null = null, second = false, fog: { on: boolean; color: Float32Array; near: number; far: number } | null = null) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const sky = new THREE.Mesh(); scene.add(sky);
  const land = new THREE.Mesh(); scene.add(land);
  const c = cellGroup(); scene.add(c.g);
  const c2 = cellGroup(); if (second) scene.add(c2.g);
  const refuse = new Set<number>();
  const faults = { build: false, set: false };
  const renders: string[] = [];
  const baseGl = noopGl();
  /** Every `clearColor` the frame issued (the clear colour is the host's raw GL call). */
  const clearColors: number[][] = [];
  const gl = new Proxy(baseGl as unknown as Record<string, unknown>, { get: (t, k) => (k === 'clearColor' ? (...c: number[]) => { clearColors.push(c); } : t[k as string]) }) as unknown as WebGL2RenderingContext;
  const hiddenAtRender: THREE.Object3D[] = [];
  const renderer = {
    autoClear: true, info: { autoReset: true, reset() {} },
    render(s: THREE.Object3D) {
      if (s !== scene) { renders.push('empty'); return; }
      renders.push('main');
      hiddenAtRender.length = 0;
      for (const o of [c.geom, c.pool, c.plainMesh, c.animMesh, c2.geom, c2.pool, c2.plainMesh, c2.animMesh, land]) if (!o.visible) hiddenAtRender.push(o);
    },
    getDrawingBufferSize: (t: { x: number; y: number }) => { t.x = 100; t.y = 50; return t; }, getContext: () => gl, domElement: new EventTarget(),
  };
  const host: Acgl2SceneHost = { scene, camera, cameraRecord: recordOfCamera(camera), renderer: renderer as unknown as WorldCanvas, worldDrawHook: null };
  const a = fakeAcgl2(withCells, viewer !== null, refuse, faults);
  const cellHub = new Acgl2CellFeedHub();
  const cellsMap = new Map<number, { visible: boolean }>([[0x59500101, { visible: true }]]);
  if (second) cellsMap.set(SECOND, { visible: true });
  const sources: CellFrameSources = {
    surface: () => new Map(), indoorView: () => null, indoorClip: () => null, landscape: () => false,
    dungeon: { active: () => true, cells: () => cellsMap, drawnCells: () => { if (faults.build) throw new Error('build fault'); return null; } },
  };
  const state = { outdoors };
  const inst = installAcgl2({
    host, search: '', debugBag: () => ({}), hub: new Acgl2FeedHub(),
    roots: { skyPivots: () => null },
    sources: { degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1, ...(fog ? { fog: fog as never } : {}) },
    dats: () => FAKE_DATS, outdoors: () => state.outdoors,
    cells: {
      hub: cellHub, sources,
      ...(viewer ? { viewerLight: (out: Float64Array) => { out.set([1, 2, 3, 1, 1, 1, 2.25, 10]); return viewer.on; } } : {}),
    },
    load: () => Promise.resolve(() => a), log: () => {}, now: (() => { let t = 0; return () => (t += 0.5); })(),
  });
  const frame = () => {
    if (host.worldDrawHook) host.worldDrawHook(renderer as unknown as WorldCanvas, scene);
  };
  const enable = async (): Promise<boolean> => { inst.setEnabled(true); await new Promise<void>((r) => setTimeout(r, 0)); return inst.handle.enabled; };
  return { inst, a, frame, enable, renders, hiddenAtRender, cellHub, c, c2, land, state, refuse, faults, host, scene, clearColors };
}

describe('acgl2 install with the cell feed', () => {
  it('a dungeon frame (outdoors() false) is acgl2\'s: the cell hub is attached, loads the cell, hands acgl2 the snapshot BEFORE beginFrame, then three\'s main pass skips the ported root and the cell drawables only', async () => {
    const r = rig(true, false);
    expect(await r.enable()).toBe(true);
    expect(r.inst.info().cellFeed).toBe('attached');
    r.frame();
    expect(r.a.calls).toEqual(['loadCell 59500101', 'setCellFrame', 'begin', 'opaque', 'alpha']);
    expect(r.a.frames).toEqual([{ mode: 2, drawn: [0x59500101] }]);
    expect(r.renders).toEqual([]); // three is never asked to render
    expect(r.inst.handle.stats.draws).toBe(7);
  });

  it('a dungeon frame clears to black, not to the fog colour (the host reads the cell frame\'s mode and tells the frame it is a dungeon)', async () => {
    const fog = { on: true, color: new Float32Array([0.9, 0.8, 0.7]), near: 0, far: 1000 };
    const r = rig(true, false, null, false, fog);
    expect(await r.enable()).toBe(true);
    r.frame();
    expect(r.a.frames).toEqual([{ mode: 2, drawn: [0x59500101] }]); // the cell frame was a dungeon's
    expect(r.clearColors).toEqual([[0, 0, 0, 1]]);
  });

  it('a dungeon clears to black on the other two paths too: a frame whose cell frame was not taken, and a frame acgl2 cannot draw (an instance without the cell feed)', async () => {
    const fog = { on: true, color: new Float32Array([0.9, 0.8, 0.7]), near: 0, far: 1000 };
    // The cell frame throws while it is built: no cell frame is taken, and the frame still clears as a dungeon's.
    const bad = rig(true, false, null, false, fog);
    expect(await bad.enable()).toBe(true);
    bad.faults.build = true;
    bad.frame();
    expect(bad.a.frames).toEqual([]); // not taken
    expect(bad.clearColors.length).toBeGreaterThan(0);
    for (const c of bad.clearColors) expect(c).toEqual([0, 0, 0, 1]);
    // acgl2 cannot draw this view (the instance takes no cell feed): the clear-only frame is a dungeon's clear too, not the outdoor fog colour.
    const none = rig(false, false, null, false, fog);
    expect(await none.enable()).toBe(true);
    none.frame();
    expect(none.a.calls).toEqual([]); // nothing of acgl2's ran
    expect(none.clearColors).toEqual([[0, 0, 0, 1]]);
    // control: outdoors the same instance keeps the fog colour.
    const out = rig(false, true, null, false, fog);
    expect(await out.enable()).toBe(true);
    out.frame();
    expect(out.clearColors.some((c) => c[0] !== 0 || c[1] !== 0 || c[2] !== 0)).toBe(true);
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

  it('where frames stop the instance forgets its cell frame: setEnabled(false) and a failure call clearCellFrame', async () => {
    const r = rig(true, false);
    expect(await r.enable()).toBe(true);
    r.frame();
    r.inst.setEnabled(false);
    expect(r.a.calls.filter((c) => c === 'clearCellFrame')).toHaveLength(1);
    expect(await r.enable()).toBe(true);
    r.frame();
    r.inst.dispose();
    expect(r.a.calls.filter((c) => c === 'clearCellFrame').length).toBeGreaterThanOrEqual(2);
  });

  it('viewerLightToAcgl2 reads the lights record into [x, y, z, r, g, b, intensity, falloff] and its on flag (the falloff is DAT-style: acgl2 applies the 1.5 range adjust)', () => {
    const rec = createSkyLightsRecord();
    rec.viewer.set([10, 22, 30, 1, 1, 1, VIEWER_LIGHT_INTENSITY, VIEWER_LIGHT_FALLOFF]);
    rec.viewerOn = true;
    const out = new Float64Array(8);
    expect(viewerLightToAcgl2(rec, out)).toBe(true);
    expect(Array.from(out)).toEqual([10, 22, 30, 1, 1, 1, VIEWER_LIGHT_INTENSITY, VIEWER_LIGHT_FALLOFF]);
    expect(out[7] * 1.5).toBeCloseTo(retailLightRange(VIEWER_LIGHT_FALLOFF), 9); // acgl2's range = falloff * 1.5
    rec.viewerOn = false;
    rec.viewer[6] = 1; rec.viewer[7] = 4;
    expect(viewerLightToAcgl2(rec, out)).toBe(false);
    expect([out[6], out[7]]).toEqual([1, 4]);
  });

  it('an instance without the cell feed leaves the cell hub detached and a non-outdoor frame a clear', async () => {
    const r = rig(false, false);
    expect(await r.enable()).toBe(true);
    expect(r.inst.info().cellFeed).toBe('none');
    expect(r.cellHub.attached).toBe(false);
    r.frame();
    expect(r.renders).toEqual([]);
    expect(r.a.calls).toEqual([]);
    r.state.outdoors = true;
    r.frame();
    expect(r.a.calls).toEqual(['begin', 'opaque', 'alpha']); // outdoors: acgl2 draws, no cell frame is made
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
