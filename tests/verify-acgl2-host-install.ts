/**
 * acgl2 host bridge (dreamweave/acgl2/install.ts, switch.ts, feed.ts): the URL switch, the live toggle, the `__ac.acgl2` handle
 * shape, the unhealthy / throwing / indoor fallbacks, and the world feed (tee, replay, terrain observer).
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { Acgl2Health, FrameStats } from '../packages/acgl2/src/index.ts';
import { ACGL2_STAT_KEYS, acgl2Requested, createAcgl2Handle } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { Acgl2FeedHub, landblockObserverFor, teeBlockPool, type Acgl2WorldFeed } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';
import { installAcgl2, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';

describe('acgl2 URL switch', () => {
  it.each([
    ['?acgl2=1', true], ['?acgl2=true', true], ['?acgl2=ON', true], ['?x=1&acgl2=yes', true],
    ['', false], ['?acgl2=0', false], ['?acgl2=', false], ['?acgl2=off', false], ['?acgl2=2', false], ['?other=1', false],
  ])('%s -> %s', (search, want) => { expect(acgl2Requested(search)).toBe(want); });
});

describe('__ac.acgl2 handle', () => {
  it('has exactly enabled, frameMs and stats with the nine agreed counters, all zero at start', () => {
    const h = createAcgl2Handle();
    expect(Object.keys(h).sort()).toEqual(['enabled', 'frameMs', 'stats']);
    expect(Object.keys(h.stats).sort()).toEqual([...ACGL2_STAT_KEYS].sort());
    expect([...ACGL2_STAT_KEYS].sort()).toEqual(['cullMs', 'draws', 'glCalls', 'partsDrawn', 'partsTested', 'programSwitches', 'submitMs', 'textureBinds', 'triangles']);
    expect(h.enabled).toBe(false);
    expect(h.frameMs).toBe(0);
    expect(Object.values(h.stats).every((v) => v === 0)).toBe(true);
  });
});

const STATS: FrameStats = { draws: 41, glCalls: 101, programSwitches: 3, textureBinds: 9, triangles: 5000, partsTested: 70, partsDrawn: 60, cullMs: 0.5, submitMs: 1.5 };

function fakeAcgl2(opts: { health?: Acgl2Health; linkFail?: string | null; throwIn?: 'drawOpaque' | 'drawAlpha' | null; world?: boolean } = {}) {
  const calls: string[] = [];
  const feedCalls: string[] = [];
  const a: Acgl2Instance & { calls: string[]; feedCalls: string[] } = {
    calls, feedCalls,
    health: opts.health ?? { ok: true },
    programsReady: () => true,
    finishPrograms: () => opts.linkFail ?? null,
    stats: STATS,
    dispose: () => { calls.push('dispose'); },
    invalidateGlState: () => { calls.push('invalidate'); },
    beginFrame: () => { calls.push('begin'); },
    drawOpaque: () => { calls.push('opaque'); if (opts.throwIn === 'drawOpaque') throw new Error('not implemented'); },
    drawAlpha: () => { calls.push('alpha'); if (opts.throwIn === 'drawAlpha') throw new Error('alpha broke'); },
  };
  if (opts.world) {
    a.loadLandblock = (id) => { feedCalls.push(`load ${id}`); };
    a.unloadLandblock = (id) => { feedCalls.push(`unload ${id}`); };
    a.setStatics = (k, kind, o) => { feedCalls.push(`set ${k} ${kind} ${o.length}`); };
    a.clearStatics = (k, kind) => { feedCalls.push(`clear ${k} ${kind}`); };
  }
  return a;
}

function rig(opts: { search?: string; acgl2?: ReturnType<typeof fakeAcgl2>; outdoors?: boolean; hub?: Acgl2FeedHub; loadFails?: boolean } = {}) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const sky = new THREE.Mesh(); scene.add(sky);
  const land = new THREE.Mesh(); scene.add(land);
  const sun = new THREE.DirectionalLight(); scene.add(sun);
  const renders: string[] = [];
  const gl = { FRAMEBUFFER_BINDING: 1, getParameter: () => null };
  const renderer = {
    autoClear: true, info: { autoReset: true, reset() {} },
    resetState() {}, getRenderTarget: () => null, setRenderTarget() {},
    render(s: THREE.Object3D) { renders.push(s === scene ? scene.children.filter((c) => (c as THREE.Mesh).isMesh && c.visible).length + ' meshes' : 'empty'); },
    getDrawingBufferSize: (t: THREE.Vector2) => t.set(100, 50), getContext: () => gl,
  };
  const host: Acgl2SceneHost = { scene, camera, renderer: renderer as unknown as THREE.WebGLRenderer, worldDrawHook: null };
  const a = opts.acgl2 ?? fakeAcgl2();
  const bag: Record<string, unknown> = {};
  const logs: string[] = [];
  const hub = opts.hub ?? new Acgl2FeedHub();
  const state = { outdoors: opts.outdoors ?? true };
  const inst = installAcgl2({
    host, search: opts.search ?? '', debugBag: bag, hub,
    roots: { sky: () => [sky], ported: () => [land] },
    sources: { sun, ambient: new THREE.AmbientLight(), objectAmbientScale: () => 1, degMul: () => 0 },
    outdoors: () => state.outdoors,
    load: opts.loadFails ? () => Promise.reject(new Error('chunk 404')) : () => Promise.resolve(() => a),
    log: (m) => { logs.push(m); },
    now: (() => { let t = 0; return () => (t += 0.5); })(),
  });
  /** What SceneManager.drawWorld does with the hook. */
  const frame = () => {
    const plain = () => { renders.push('plain'); };
    if (host.worldDrawHook) host.worldDrawHook(renderer as unknown as THREE.WebGLRenderer, scene, camera, plain); else plain();
  };
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));
  return { inst, host, a, bag, logs, renders, frame, settle, state, hub, land, sky };
}

describe('acgl2 install / switch', () => {
  it('is off by default: the handle exists and reads off, nothing is built, no hook, the frame is the plain one', async () => {
    const r = rig();
    await r.settle();
    expect(r.bag.acgl2).toBe(r.inst.handle);
    expect(r.inst.handle.enabled).toBe(false);
    expect(r.host.worldDrawHook).toBeNull();
    expect(r.inst.info().built).toBe(false);
    r.frame();
    expect(r.renders).toEqual(['plain']);
    expect(r.a.calls).toEqual([]);
  });

  it('?acgl2=1 turns it on once the module has loaded, and fills the handle from the frame', async () => {
    const r = rig({ search: '?acgl2=1' });
    expect(r.inst.handle.enabled).toBe(false); // the module is still arriving
    await r.settle();
    expect(r.inst.handle.enabled).toBe(true);
    expect(r.host.worldDrawHook).not.toBeNull();
    r.frame();
    expect(r.a.calls).toEqual(['invalidate', 'begin', 'opaque', 'invalidate', 'alpha']);
    expect(r.inst.handle.frameMs).toBe(1.0); // two timed spans (beginFrame+drawOpaque, drawAlpha) of 0.5 ms each on the fake clock
    expect(r.inst.handle.stats).toEqual(STATS);
    expect(r.inst.handle.stats).not.toBe(STATS); // a copy: the page holds this object
  });

  it('setEnabled toggles live in both directions; off restores the plain frame and zeroes the handle', async () => {
    const r = rig();
    await r.settle();
    expect(r.inst.setEnabled(true)).toBe(true);
    r.frame();
    expect(r.renders).toContain('1 meshes'); // main pass: sky and ported hidden, nothing else visible
    expect(r.inst.handle.stats.draws).toBe(41);
    r.renders.length = 0;
    expect(r.inst.setEnabled(false)).toBe(false);
    expect(r.host.worldDrawHook).toBeNull();
    expect(r.inst.handle.enabled).toBe(false);
    expect(r.inst.handle.frameMs).toBe(0);
    expect(r.inst.handle.stats.draws).toBe(0);
    r.frame();
    expect(r.renders).toEqual(['plain']);
    expect(r.inst.setEnabled(true)).toBe(true);
    expect(r.host.worldDrawHook).not.toBeNull();
  });

  it('a toggle before the module loads is applied when it arrives', async () => {
    const r = rig();
    expect(r.inst.setEnabled(true)).toBe(false);
    await r.settle();
    expect(r.inst.handle.enabled).toBe(true);
  });

  it('an unhealthy acgl2 is logged once and the page stays on three, with no hook', async () => {
    const r = rig({ acgl2: fakeAcgl2({ health: { ok: false, reason: 'self-check: depth' } }) });
    await r.settle();
    expect(r.inst.setEnabled(true)).toBe(false);
    expect(r.inst.setEnabled(true)).toBe(false);
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toContain('self-check: depth');
    expect(r.inst.handle.enabled).toBe(false);
    expect(r.host.worldDrawHook).toBeNull();
    expect(r.a.calls).toContain('dispose');
    expect(r.inst.info().failure).toContain('self-check: depth');
  });

  it('a program link failure is the same: logged once, three stays', async () => {
    const r = rig({ acgl2: fakeAcgl2({ linkFail: 'land: link failed' }) });
    await r.settle();
    expect(r.inst.setEnabled(true)).toBe(false);
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toContain('land: link failed');
  });

  it('a module that cannot load is logged once and leaves the switch off', async () => {
    const r = rig({ loadFails: true });
    await r.settle();
    r.inst.setEnabled(true);
    await r.settle();
    expect(r.inst.handle.enabled).toBe(false);
    expect(r.logs.length).toBeGreaterThanOrEqual(1);
    expect(r.logs[0]).toContain('chunk 404');
  });

  it('indoors / dungeon (outdoors() false): the WHOLE frame is three\'s plain pass and the handle reads zero for it', async () => {
    const r = rig();
    await r.settle();
    r.inst.setEnabled(true);
    r.frame();
    expect(r.inst.handle.stats.draws).toBe(41);
    r.a.calls.length = 0; r.renders.length = 0;
    r.state.outdoors = false;
    r.frame();
    expect(r.renders).toEqual(['plain']);
    expect(r.a.calls).toEqual([]);
    expect(r.inst.handle.enabled).toBe(true); // the switch is still on
    expect(r.inst.handle.frameMs).toBe(0);
    expect(r.inst.handle.stats.draws).toBe(0);
    r.state.outdoors = true;
    r.frame();
    expect(r.inst.handle.stats.draws).toBe(41);
  });

  it('acgl2 throwing in drawOpaque (the not-implemented state of the core today): one log, the switch turns itself off, three redraws THIS frame', async () => {
    const r = rig({ acgl2: fakeAcgl2({ throwIn: 'drawOpaque' }) });
    await r.settle();
    r.inst.setEnabled(true);
    r.frame();
    expect(r.renders[r.renders.length - 1]).toBe('plain');
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toContain('drawOpaque');
    expect(r.inst.handle.enabled).toBe(false);
    expect(r.host.worldDrawHook).toBeNull();
    expect(r.land.visible).toBe(true);
    expect(r.sky.visible).toBe(true);
    r.renders.length = 0;
    r.frame();
    expect(r.renders).toEqual(['plain']);
    expect(r.logs).toHaveLength(1);
    expect(r.inst.setEnabled(true)).toBe(false); // a failed session does not retry on its own
  });

  it('acgl2 throwing in drawAlpha: three\'s main pass already drew, so it is NOT redrawn', async () => {
    const r = rig({ acgl2: fakeAcgl2({ throwIn: 'drawAlpha' }) });
    await r.settle();
    r.inst.setEnabled(true);
    r.frame();
    expect(r.renders).not.toContain('plain');
    expect(r.inst.handle.enabled).toBe(false);
  });

  it('dispose removes the hook and the handle', async () => {
    const r = rig({ search: '?acgl2=1' });
    await r.settle();
    r.inst.dispose();
    expect(r.host.worldDrawHook).toBeNull();
    expect(r.bag.acgl2).toBeUndefined();
    expect(r.a.calls).toContain('dispose');
  });
});

describe('acgl2 world feed', () => {
  const collect = () => {
    const calls: string[] = [];
    const feed: Acgl2WorldFeed = {
      loadLandblock: (id) => { calls.push(`load ${id.toString(16)}`); },
      unloadLandblock: (id) => { calls.push(`unload ${id.toString(16)}`); },
      setStatics: (k, kind, o) => { calls.push(`set ${k} ${kind} ${o.length}`); },
      clearStatics: (k, kind) => { calls.push(`clear ${k} ${kind}`); },
    };
    return { calls, feed };
  };

  it('replays everything loaded before acgl2 existed when it attaches, then forwards live', () => {
    const hub = new Acgl2FeedHub();
    const { calls, feed } = collect();
    hub.loadLandblock(0xa9b4ffff); hub.loadLandblock(0xa9b5ffff); hub.unloadLandblock(0xa9b5ffff);
    hub.setStatics(7, 'static', [{ objId: 1, m: new Float64Array(16) }]);
    hub.setStatics(8, 'scenery', [{ objId: 2, m: new Float64Array(16) }, { objId: 3, m: new Float64Array(16) }]);
    hub.clearStatics(7, 'static');
    expect(hub.counts).toEqual({ landblocks: 1, scenery: 1, static: 0, building: 0 });
    hub.attach(feed);
    expect(calls).toEqual(['load a9b4ffff', 'set 8 scenery 2']);
    hub.loadLandblock(0xa9b6ffff);
    expect(calls[calls.length - 1]).toBe('load a9b6ffff');
  });

  it('a feed that throws is reported and never reaches the caller; the hub still records', () => {
    const errors: string[] = [];
    const hub = new Acgl2FeedHub((where) => { errors.push(where); });
    hub.attach({ loadLandblock() { throw new Error('x'); }, unloadLandblock() {}, setStatics() {}, clearStatics() {} });
    expect(() => hub.loadLandblock(1)).not.toThrow();
    expect(errors).toEqual(['loadLandblock']);
    expect(hub.counts.landblocks).toBe(1);
  });

  it('teeBlockPool runs the real pool first, passes f64 world matrices and the kind, and forwards visibility', () => {
    const log: string[] = [];
    const pool = {
      addBlock: (k: number, e: unknown[]) => { log.push(`pool add ${k} ${e.length}`); },
      removeBlock: (k: number) => { log.push(`pool remove ${k}`); },
      setVisible: (v: boolean) => { log.push(`pool visible ${v}`); },
    };
    const seen: Array<{ kind: string; m: Float64Array; id: number }> = [];
    const hub = new Acgl2FeedHub();
    hub.attach({
      loadLandblock() {}, unloadLandblock() {},
      setStatics: (k, kind, o) => { log.push(`feed set ${k} ${kind}`); for (const x of o) seen.push({ kind, m: x.m, id: x.objId }); },
      clearStatics: (k, kind) => { log.push(`feed clear ${k} ${kind}`); },
    });
    const tee = teeBlockPool(pool, 'building', hub);
    const m = new THREE.Matrix4().makeTranslation(1234567.125, 2, 3);
    tee.addBlock(9, [{ objId: 0x01000010, matrix: m }]);
    tee.removeBlock(9);
    tee.setVisible(false);
    expect(log).toEqual(['pool add 9 1', 'feed set 9 building', 'pool remove 9', 'feed clear 9 building', 'pool visible false']);
    expect(seen[0].id).toBe(0x01000010);
    expect(seen[0].m).toBeInstanceOf(Float64Array);
    expect(seen[0].m[12]).toBe(1234567.125);
    m.makeTranslation(0, 0, 0);
    expect(seen[0].m[12]).toBe(1234567.125); // a copy, not the pool's matrix
  });

  it('the terrain observer unloads before it loads, so a reloaded id ends loaded', () => {
    const { calls, feed } = collect();
    landblockObserverFor(feed)([0x10, 0x20], [0x20, 0x30]);
    expect(calls).toEqual(['unload 20', 'unload 30', 'load 10', 'load 20']);
  });

  it('install attaches the world methods of the acgl2 instance to the hub, and reports when it has none', async () => {
    const hub = new Acgl2FeedHub();
    hub.loadLandblock(0x77);
    hub.setStatics(1, 'scenery', []);
    const withWorld = rig({ acgl2: fakeAcgl2({ world: true }), hub });
    await withWorld.settle();
    withWorld.inst.setEnabled(true);
    expect(withWorld.a.feedCalls).toEqual(['load 119', 'set 1 scenery 0']);
    expect(withWorld.inst.info().worldFeed).toBe('attached');
    const without = rig({ acgl2: fakeAcgl2() });
    await without.settle();
    without.inst.setEnabled(true);
    expect(without.inst.info().worldFeed).toBe('unavailable');
  });
});
