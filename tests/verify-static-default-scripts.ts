/**
 * VISUAL.dat-static-default-scripts — DAT static objects (LandBlockInfo
 * objects, EnvCell stabs) run their Setup's DefaultScript.
 *
 * Retail: CPartArray::InitDefaults @ 00518980 → CPhysicsObj::InitDefaults
 * @ 005139d0 → play_script_internal(setup->default_script_id) for EVERY
 * physics object, statics included. The Holtburg Dungeon (0x01F6) wall
 * sconces 0x020001eb carry DefaultScript 0x3300000b: flame emitter
 * 0x3200002f at (0, -0.11, 0.40), glow 0x32000141 at t=1, then the
 * 0x330003cc crackle loop — all offsets in the sconce's own frame.
 *
 * Pins: the StaticScriptDriver starts each tagged static once it is in the
 * scene (from the frame loop), stops it when its tree is detached, and keeps
 * its emitters drawn exactly while the static is (hidden cell / ring block /
 * tree removed from the scene); PhysicsScriptPlayer composes emitter offsets
 * with the anchor's orientation and hides emitters born on a hidden anchor;
 * EnvCellRenderer tags the real Holtburg Dungeon sconce stabs (DAT).
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import * as THREE from 'three';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { StaticScriptDriver, tagStaticScriptAnchor, STATIC_SCRIPT_KEY, staticScriptStartBudget, STATIC_SCRIPT_START_BUDGET_MS, STATIC_SCRIPT_MIN_STARTS, type StaticScriptStartBudget } from '../packages/renderer/src/world/StaticScriptDriver.js';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { AnimationHookType } from '@ac/dat-parser';
import type { PhysicsScript } from '@ac/dat-parser';
import { openDat } from './_harness/dat.js';
import { scriptAnchor } from '../packages/renderer/src/effects/ScriptAnchors.js';

function makeDriver() {
  const play = vi.fn();
  const stop = vi.fn();
  const setParticlesVisible = vi.fn();
  return { driver: new StaticScriptDriver({ play, stop, setParticlesVisible }), play, stop, setParticlesVisible };
}

/**
 * Counts the world-position reads the nearest-first order makes: the driver reads a node's world matrix (`updateWorldMatrix(true, false)`, which three also forwards to each parent,
 * so the scene is left out of the count): one read per anchor sorted.
 */
function watchWorldReads(): { readonly count: number; clear(): void; restore(): void } {
  const real = THREE.Object3D.prototype.updateWorldMatrix;
  let n = 0;
  const spy = vi.spyOn(THREE.Object3D.prototype, 'updateWorldMatrix').mockImplementation(function (this: THREE.Object3D, updateParents?: boolean, updateChildren?: boolean) {
    if (!(this as THREE.Object3D & { isScene?: boolean }).isScene) n++;
    real.call(this, updateParents as boolean, updateChildren as boolean);
  });
  return { get count() { return n; }, clear() { n = 0; }, restore() { spy.mockRestore(); } };
}

/**
 * PERF.static-script-stagger (live, 2026-12-03): a block crossing in Patriarch valley attached about 250 snow-pine
 * script anchors at once and the next frame started every DefaultScript together (fx +84-131 ms at a 4x CPU throttle).
 * With a budget the burst starts over several frames, nearest to the player first; nothing is lost or doubled.
 */
describe('PERF.static-script-stagger - budgeted DefaultScript starts', () => {
  /** n anchors in a row along +x at x = 10, 20, ... (attached in REVERSE so arrival order is far-first). */
  function row(n: number) {
    const scene = new THREE.Scene();
    const anchors: THREE.Object3D[] = [];
    for (let i = n; i >= 1; i--) {
      const a = new THREE.Object3D();
      a.name = `a${i}`;
      a.position.set(i * 10, 0, 0);
      tagStaticScriptAnchor(a, 0x02000407, 0x33000400 + i);
      scene.add(a);
      anchors.unshift(a);
    }
    return { scene, anchors };
  }
  /** A budget whose clock advances `costMs` per read, i.e. per started script after the first read. */
  function budget(minStarts: number, budgetMs: number, costMs: number, viewer: { x: number; z: number } | null = { x: 0, z: 0 }): StaticScriptStartBudget {
    let t = 0;
    return { minStarts, budgetMs, viewer, now: () => (t += costMs) };
  }
  const startedNames = (play: ReturnType<typeof vi.fn>) => play.mock.calls.map(c => (c[1] as THREE.Object3D).name);

  it('a burst over the budget starts over several frames, nearest first, every script exactly once', () => {
    const { driver, play } = makeDriver();
    const { scene, anchors } = row(40);
    for (const a of [...anchors].reverse()) driver.attach(a); // far first, as a streamer might
    void scene;
    const perFrame: number[] = [];
    for (let f = 0; f < 10 && driver.pendingCount > 0; f++) {
      const n0 = play.mock.calls.length;
      driver.sync(budget(8, 1, 0.1)); // 8 guaranteed, then until 1 ms of 0.1 ms reads
      perFrame.push(play.mock.calls.length - n0);
    }
    expect(perFrame.length).toBeGreaterThan(1);
    expect(perFrame[0]).toBeLessThan(40);
    expect(startedNames(play)).toEqual(anchors.map(a => a.name)); // nearest (x=10) first, each once
    expect(new Set(play.mock.calls.map(c => c[1])).size).toBe(40);
    expect(driver.count).toBe(40);
    expect(driver.pendingCount).toBe(0);
    driver.sync(budget(8, 1, 0.1));
    expect(play).toHaveBeenCalledTimes(40);
  });

  it('minStarts start even when the clock is already past the budget (a slow machine still drains)', () => {
    const { driver, play } = makeDriver();
    const { anchors } = row(30);
    for (const a of anchors) driver.attach(a);
    driver.sync(budget(5, 1, 100)); // every read is 100 ms past
    expect(play).toHaveBeenCalledTimes(5);
    driver.sync(budget(5, 1, 100));
    expect(play).toHaveBeenCalledTimes(10);
  });

  it('carried-over anchors start on later frames; one detached before its turn never starts', () => {
    const { driver, play, stop } = makeDriver();
    const { anchors } = row(20);
    for (const a of anchors) driver.attach(a);
    driver.sync(budget(4, 0, 1)); // 4 a frame
    expect(startedNames(play)).toEqual(['a1', 'a2', 'a3', 'a4']);
    const gone = anchors[10]; // a11: still pending
    expect(driver.owns(gone)).toBe(true);
    driver.detach(gone);
    expect(driver.owns(gone)).toBe(false);
    for (let f = 0; f < 10; f++) driver.sync(budget(4, 0, 1));
    expect(play.mock.calls.map(c => c[1])).not.toContain(gone);
    expect(play).toHaveBeenCalledTimes(19);
    expect(stop).not.toHaveBeenCalledWith(gone); // never started, nothing to stop
  });

  it('a re-attach (block shown -> hidden -> shown) while pending or running never doubles a start', () => {
    const { driver, play } = makeDriver();
    const { anchors } = row(10);
    for (const a of anchors) driver.attach(a);
    driver.sync(budget(3, 0, 1));
    for (const a of anchors) driver.attach(a); // attach again: 3 running, 7 pending
    for (let f = 0; f < 10; f++) driver.sync(budget(3, 0, 1));
    expect(play).toHaveBeenCalledTimes(10);
    expect(new Set(play.mock.calls.map(c => c[1])).size).toBe(10);
  });

  it('a newly attached near anchor overtakes far ones still waiting', () => {
    const { driver, play } = makeDriver();
    const { scene, anchors } = row(12);
    for (const a of anchors.slice(4)) driver.attach(a); // a5..a12 (far ones)
    driver.sync(budget(2, 0, 1)); // a5, a6
    const near = new THREE.Object3D(); near.name = 'near'; near.position.set(1, 0, 1);
    tagStaticScriptAnchor(near, 0x02000407, 0x33000999);
    scene.add(near);
    driver.attach(near);
    driver.sync(budget(2, 0, 1));
    expect(startedNames(play).slice(2, 4)).toEqual(['near', 'a7']);
  });

  it('nearest-first uses world position (an anchor under a moved parent)', () => {
    const { driver, play } = makeDriver();
    const scene = new THREE.Scene();
    const far = new THREE.Group(); far.position.set(1000, 0, 0); scene.add(far);
    const close = new THREE.Group(); close.position.set(-5, 0, 0); scene.add(close);
    const names: THREE.Object3D[] = [];
    for (let i = 0; i < 6; i++) {
      const a = new THREE.Object3D(); a.name = `f${i}`; a.position.set(i, 0, 0); tagStaticScriptAnchor(a, 1, 2); far.add(a); names.push(a);
    }
    const c = new THREE.Object3D(); c.name = 'close'; tagStaticScriptAnchor(c, 1, 2); close.add(c);
    driver.attach(far); driver.attach(close);
    driver.sync(budget(1, 0, 1));
    expect(startedNames(play)).toEqual(['close']);
  });

  it('the nearest-first order is kept across frames: no re-sort while the set and the viewer stay put, one when either changes', () => {
    const { driver } = makeDriver();
    const { scene, anchors } = row(100);
    for (const a of anchors) driver.attach(a);
    const reads = watchWorldReads();
    try {
      driver.sync(budget(10, 0, 1)); // first frame: one sort, one position read per pending anchor
      expect(reads.count).toBe(100);
      reads.clear();
      driver.sync(budget(10, 0, 1));
      driver.sync(budget(10, 0, 1, { x: 9, z: 0 })); // moved 9 m: within STATIC_SCRIPT_RESORT_DISTANCE
      expect(reads.count).toBe(0);
      driver.sync(budget(10, 0, 1, { x: 40, z: 0 })); // moved 40 m: re-sorted for the 70 still pending
      expect(reads.count).toBe(70);
      reads.clear();
      const late = new THREE.Object3D(); tagStaticScriptAnchor(late, 1, 2); scene.add(late);
      driver.attach(late); // the set changed: re-sorted once
      driver.sync(budget(10, 0, 1, { x: 40, z: 0 }));
      expect(reads.count).toBe(61); // 60 left + the new one
      reads.clear();
      driver.sync(budget(10, 0, 1, { x: 40, z: 0 }));
      expect(reads.count).toBe(0);
    } finally {
      reads.restore();
    }
  });

  it('no more than minStarts pending: no sort at all (everything starts this frame)', () => {
    const { driver, play } = makeDriver();
    const { anchors } = row(10);
    for (const a of anchors) driver.attach(a);
    const reads = watchWorldReads();
    try {
      driver.sync(budget(16, 0, 1));
      expect(reads.count).toBe(0);
      expect(play).toHaveBeenCalledTimes(10);
    } finally {
      reads.restore();
    }
  });

  it('streamed scripts under a budget: each arrived anchor plays once, scriptPending is not asked again, one detached while waiting never starts', async () => {
    const play = vi.fn(), stop = vi.fn(), setParticlesVisible = vi.fn();
    const gates: Array<() => void> = [];
    const scriptPending = vi.fn(() => new Promise<void>(res => { gates.push(res); }));
    const driver = new StaticScriptDriver({ play, stop, setParticlesVisible, scriptPending });
    const { anchors } = row(4);
    for (const a of anchors) driver.attach(a);
    driver.sync(budget(1, 0, 1)); // every one waits for its files (a wait is not a start)
    expect(play).not.toHaveBeenCalled();
    expect(scriptPending).toHaveBeenCalledTimes(4);
    const gone = anchors[3];
    driver.detach(gone);
    for (const g of gates) g();
    await new Promise(r => setTimeout(r, 0));
    const perFrame: number[] = [];
    for (let f = 0; f < 5; f++) { const n0 = play.mock.calls.length; driver.sync(budget(1, 0, 1)); perFrame.push(play.mock.calls.length - n0); }
    expect(perFrame).toEqual([1, 1, 1, 0, 0]); // minStarts 1, budget spent: one a frame
    expect(play).toHaveBeenCalledTimes(3);
    expect(play.mock.calls.map(c => c[1])).toEqual(anchors.slice(0, 3)); // nearest first
    expect(play.mock.calls.map(c => c[1])).not.toContain(gone);
    expect(scriptPending).toHaveBeenCalledTimes(4); // not asked again for the arrived ones
    expect(driver.pendingCount).toBe(0);
  });

  it('no budget (null) keeps the old behaviour: everything pending starts this sync', () => {
    const { driver, play } = makeDriver();
    const { anchors } = row(300);
    for (const a of anchors) driver.attach(a);
    driver.sync(null);
    expect(play).toHaveBeenCalledTimes(300);
  });

  it('staticScriptStartBudget: none under the portal cover (an arrival starts all at once), the per-frame budget otherwise', () => {
    expect(staticScriptStartBudget(true, 1, 2)).toBeNull();
    expect(staticScriptStartBudget(false, 1, 2)).toEqual({
      budgetMs: STATIC_SCRIPT_START_BUDGET_MS, minStarts: STATIC_SCRIPT_MIN_STARTS, viewer: { x: 1, z: 2 },
    });
  });
});

describe('StaticScriptDriver — lifecycle', () => {
  it('starts every tagged static in an attached tree on the next sync, once', () => {
    const { driver, play } = makeDriver();
    const scene = new THREE.Scene();
    const cell = new THREE.Group();
    const torch = new THREE.Object3D();
    const chair = new THREE.Object3D();
    tagStaticScriptAnchor(torch, 0x020001eb, 0x3300000b);
    cell.add(torch, chair);
    scene.add(cell);
    driver.attach(cell);
    expect(play).not.toHaveBeenCalled(); // not inside the time-budgeted load step
    driver.sync();
    expect(play).toHaveBeenCalledTimes(1);
    expect(play).toHaveBeenCalledWith(0x3300000b, torch);
    expect(torch.userData.setupId).toBe(0x020001eb);
    expect(driver.count).toBe(1);
    expect(driver.owns(torch)).toBe(true);
    expect(driver.owns(chair)).toBe(false);
    driver.attach(cell);
    driver.sync();
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('detach stops running statics and drops ones that never started', () => {
    const { driver, play, stop } = makeDriver();
    const scene = new THREE.Scene();
    const a = new THREE.Object3D(); tagStaticScriptAnchor(a, 0x02000001, 0x33000001);
    const b = new THREE.Object3D(); tagStaticScriptAnchor(b, 0x02000002, 0x33000002);
    scene.add(a, b);
    driver.attach(a);
    driver.sync();
    driver.attach(b);
    driver.detach(a);
    driver.detach(b);
    driver.sync();
    expect(play).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith(a);
    expect(driver.count).toBe(0);
  });

  it("emitters follow the static's effective visibility: hidden cell, then a tree off the scene", () => {
    const { driver, setParticlesVisible } = makeDriver();
    const scene = new THREE.Scene();
    const cell = new THREE.Group();
    const torch = new THREE.Object3D();
    tagStaticScriptAnchor(torch, 0x020001eb, 0x3300000b);
    cell.add(torch);
    scene.add(cell);
    driver.attach(cell);
    driver.sync();
    expect(setParticlesVisible).not.toHaveBeenCalled();
    cell.visible = false; // portal / PVS gated
    driver.sync();
    expect(setParticlesVisible).toHaveBeenLastCalledWith(torch, false);
    driver.sync();
    expect(setParticlesVisible).toHaveBeenCalledTimes(1); // only on change
    cell.visible = true;
    driver.sync();
    expect(setParticlesVisible).toHaveBeenLastCalledWith(torch, true);
    scene.remove(cell); // e.g. the dungeon group leaving the scene
    driver.sync();
    expect(setParticlesVisible).toHaveBeenLastCalledWith(torch, false);
  });

  it('a static starting hidden starts with hidden emitters', () => {
    const { driver, play, setParticlesVisible } = makeDriver();
    const scene = new THREE.Scene();
    const cell = new THREE.Group();
    cell.visible = false;
    const torch = new THREE.Object3D();
    tagStaticScriptAnchor(torch, 0x020001eb, 0x3300000b);
    cell.add(torch);
    scene.add(cell);
    driver.attach(cell);
    driver.sync();
    expect(play).toHaveBeenCalledTimes(1);
    expect(setParticlesVisible).toHaveBeenCalledWith(torch, false);
  });
});

function makeScript(id: number, steps: Array<{ t: number; hook: object }>): PhysicsScript {
  return { id, steps: steps.map(s => ({ startTime: s.t, hook: s.hook as never })) } as never;
}

function makePlayer() {
  const systems: Array<{ object3D: THREE.Object3D; pos: { x: number; y: number; z: number } }> = [];
  const spawnParticleEffect = vi.fn((_info: unknown, pos: { x: number; y: number; z: number }) => {
    const s = { object3D: new THREE.Object3D(), pos };
    systems.push(s);
    return s;
  });
  const removeParticleSystem = vi.fn();
  const player = new PhysicsScriptPlayer({
    spellEffects: { spawnParticleEffect, removeParticleSystem } as never,
    soundPlayer: { playPositionalSound: vi.fn().mockResolvedValue(undefined) } as never,
    // Endless (the torch flame 0x3200002f: totalSeconds 0, totalParticles 0).
    loadEmitterInfo: (id: number) => ({ id, hwGfxObjId: 0x01000001, lifespan: 2, lifespanRand: 0, totalSeconds: 0, totalParticles: 0 } as never),
    getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
  });
  return { player, systems, removeParticleSystem };
}

const flame = (t: number, x: number, y: number, z: number) => ({
  t,
  hook: {
    hookType: AnimationHookType.CreateParticle, direction: 0, emitterInfoId: 0x3200002f, partIndex: 0,
    offset: { origin: { x, y, z }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, emitterId: 0,
  },
});

describe('FX.static-script-never-retried — a streamed DefaultScript starts on arrival', () => {
  const flush = () => new Promise<void>(r => setTimeout(r, 0));

  it('a static whose script is not resident waits, then plays once it lands', async () => {
    const play = vi.fn();
    let arrive!: () => void;
    const scriptPending = vi.fn((): Promise<void> | null => new Promise<void>(r => { arrive = r; }));
    const driver = new StaticScriptDriver({ play, stop: vi.fn(), setParticlesVisible: vi.fn(), scriptPending });
    const scene = new THREE.Scene();
    const torch = new THREE.Object3D(); tagStaticScriptAnchor(torch, 0x020001eb, 0x3300000b);
    scene.add(torch);
    driver.attach(torch);
    driver.sync();
    expect(scriptPending).toHaveBeenCalledWith(0x3300000b);
    expect(play).not.toHaveBeenCalled(); // nothing to play yet
    expect(driver.owns(torch)).toBe(true);
    expect(driver.count).toBe(0);
    arrive();
    await flush();
    driver.sync();
    expect(play).toHaveBeenCalledTimes(1);
    expect(play).toHaveBeenCalledWith(0x3300000b, torch);
    expect(driver.count).toBe(1);
    expect(scriptPending).toHaveBeenCalledTimes(1); // not asked again after arrival
  });

  it('a static that left the scene while waiting does not start', async () => {
    const play = vi.fn();
    let arrive!: () => void;
    const driver = new StaticScriptDriver({
      play, stop: vi.fn(), setParticlesVisible: vi.fn(),
      scriptPending: () => new Promise<void>(r => { arrive = r; }),
    });
    const torch = new THREE.Object3D(); tagStaticScriptAnchor(torch, 0x020001eb, 0x3300000b);
    driver.attach(torch);
    driver.sync();
    driver.detach(torch);
    arrive();
    await flush();
    driver.sync();
    expect(play).not.toHaveBeenCalled();
    expect(driver.owns(torch)).toBe(false);
  });

  it('a failed fetch falls through to one plain play', async () => {
    const play = vi.fn();
    const scriptPending = vi.fn(() => Promise.reject(new Error('fetch failed')));
    const driver = new StaticScriptDriver({ play, stop: vi.fn(), setParticlesVisible: vi.fn(), scriptPending });
    const torch = new THREE.Object3D(); tagStaticScriptAnchor(torch, 0x020001eb, 0x3300000b);
    driver.attach(torch);
    driver.sync();
    await flush();
    driver.sync();
    expect(play).toHaveBeenCalledTimes(1);
    expect(scriptPending).toHaveBeenCalledTimes(1);
  });
});

describe('PhysicsScriptPlayer — emitter offsets live in the object frame', () => {
  it("rotates the sconce flame's (0, -0.11, 0.40) offset by the anchor's yaw", () => {
    const { player, systems } = makePlayer();
    const anchor = new THREE.Object3D();
    anchor.position.set(10, 2, 20);
    // AC 90° yaw about z (w = z = √½) → three (-x, -z, -y, w).
    anchor.quaternion.set(0, -Math.SQRT1_2, 0, Math.SQRT1_2);
    anchor.updateMatrixWorld(true);
    player.play(makeScript(0x3300000b, [flame(0, 0, -0.11, 0.4)]), scriptAnchor(anchor));
    expect(systems).toHaveLength(1);
    const p = systems[0].pos;
    // AC offset (0, -0.11) yawed 90° CCW → (+0.11, 0); three x = AC x, three z = AC y.
    expect(p.x).toBeCloseTo(10.11, 5);
    expect(p.y).toBeCloseTo(2.4, 5);
    expect(p.z).toBeCloseTo(20, 5);
  });

  it('an unrotated anchor keeps the plain swizzled offset', () => {
    const { player, systems } = makePlayer();
    const anchor = new THREE.Object3D();
    anchor.position.set(1, 2, 3);
    player.play(makeScript(1, [flame(0, 0.5, -0.25, 0.4)]), scriptAnchor(anchor));
    expect(systems[0].pos.x).toBeCloseTo(1.5, 5);
    expect(systems[0].pos.y).toBeCloseTo(2.4, 5);
    expect(systems[0].pos.z).toBeCloseTo(2.75, 5);
  });
});

describe('PhysicsScriptPlayer — hidden anchors draw no particles', () => {
  it('toggles the endless emitters and hides ones born while hidden', () => {
    const { player, systems } = makePlayer();
    const anchor = new THREE.Object3D();
    player.play(makeScript(0x3300000b, [flame(0, 0, 0, 0.4), flame(1, 0, 0, 0.45)]), scriptAnchor(anchor));
    expect(systems).toHaveLength(1);
    player.setAnchorParticlesVisible(scriptAnchor(anchor), false);
    expect(systems[0].object3D.visible).toBe(false);
    player.update(1.1); // the glow emitter (t=1) is born while hidden
    expect(systems).toHaveLength(2);
    expect(systems[1].object3D.visible).toBe(false);
    player.setAnchorParticlesVisible(scriptAnchor(anchor), true);
    expect(systems.every(s => s.object3D.visible)).toBe(true);
  });

  it('countActive filters the running scripts by anchor', () => {
    const { player } = makePlayer();
    const a = new THREE.Object3D();
    const b = new THREE.Object3D();
    player.play(makeScript(1, [flame(0, 0, 0, 0), flame(5, 0, 0, 0)]), scriptAnchor(a));
    player.play(makeScript(2, [flame(0, 0, 0, 0), flame(5, 0, 0, 0)]), scriptAnchor(b));
    expect(player.activeCount).toBe(2);
    expect(player.countActive(x => x !== scriptAnchor(a))).toBe(1);
  });
});

const REPO = resolve(__dirname, '..');
const PORTAL_DAT = resolve(REPO, 'dat/client_portal.dat');
const CELL_DAT = resolve(REPO, 'dat/client_cell_1.dat');
const datPresent = existsSync(PORTAL_DAT) && existsSync(CELL_DAT);

describe.skipIf(!datPresent)('EnvCellRenderer — Holtburg Dungeon sconces are script anchors (needs DAT files)', () => {
  let cellMesh: THREE.Group | null = null;
  let cellId = 0;
  let sconceCount = 0;

  beforeAll(async () => {
    const { DatDatabase } = await import('../packages/dat-parser/src/DatDatabase.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const { EnvCell } = await import('../packages/dat-parser/src/file-types/EnvCell.js');
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
    const portalDb = openDat(PORTAL_DAT);
    const cellDb = openDat(CELL_DAT);
    // The first 0x01F6 cell holding a 0x020001eb wall sconce.
    for (let idx = 0x100; idx < 0x100 + 429 && !cellId; idx++) {
      const data = cellDb.getFileData((0x01f60000 | idx) >>> 0);
      if (!data) continue;
      const n = new EnvCell(new DatReader(data)).staticObjects.filter(s => s.id === 0x020001eb).length;
      if (n > 0) { cellId = (0x01f60000 | idx) >>> 0; sconceCount = n; }
    }
    const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
    const mr = new ModelRenderer(portalDb, mf);
    const sr = new SetupModelRenderer(portalDb, mr);
    cellMesh = new EnvCellRenderer(portalDb, cellDb, mf, sr, mr).createCellAnchors(cellId);
  });

  it('tags each 0x020001eb stab with DefaultScript 0x3300000b and the driver starts it in the scene', () => {
    expect(cellId).not.toBe(0);
    expect(cellMesh).not.toBeNull();
    const anchors: THREE.Object3D[] = [];
    cellMesh!.traverse(n => { if (n.userData[STATIC_SCRIPT_KEY] && n.userData.setupId === 0x020001eb) anchors.push(n); });
    expect(anchors).toHaveLength(sconceCount);
    for (const a of anchors) expect(a.userData[STATIC_SCRIPT_KEY]).toBe(0x3300000b);
    const play = vi.fn();
    const driver = new StaticScriptDriver({ play, stop: vi.fn(), setParticlesVisible: vi.fn() });
    const scene = new THREE.Scene();
    scene.add(cellMesh!);
    driver.attach(cellMesh!);
    driver.sync();
    expect(play.mock.calls.filter(c => c[0] === 0x3300000b)).toHaveLength(sconceCount);
  });
});
