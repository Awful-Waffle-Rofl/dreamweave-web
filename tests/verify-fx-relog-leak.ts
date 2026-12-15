/**
 * FX.relog-leak (2026-11-28, prod trace 958ed4d12205f16e). One long-lived tab that ran the
 * automation routine and relogged every ~6 h without a reload: renderer.info geometries
 * 12k → 17k → 20k → 23k and the frame's 'fx' phase 33 → 63 ms. The lead's local relog probe:
 * +60 geometries exactly per relog. The leak shapes found and closed here:
 *
 *  1. The world teardown removed the local player's model from the scene without freeing its
 *     parts (the +60 geometries) and stopped scripts on the model only, not on its held items'
 *     copies (each its own script anchor: a wand's looping DefaultScript kept running on a tree
 *     nothing draws). A re-sent own CreateObject's old model had the same gap (geometry).
 *  2. Every held copy taken off a holder (a weapon swap, the Wielder = 0 drop on a creature's
 *     death, Creature_Death.cs; a refreshed copy) was removed without freeing its geometry.
 *  3. A DAT static that only animated (a DefaultAnimation, no DefaultScript) was never stopped
 *     when its block unloaded: its SetOmega spin / UV scroll / ramps stayed in the script
 *     player, walked every frame, one more per reload. (C3-z: such a static now runs on a
 *     node-less record the driver releases with it; the test follows that shape.)
 *  4. A persistent emitter whose parent left the scene while it was degraded out (far from the
 *     viewer) froze its particles forever (birth reset every tick), so it never finished and was
 *     updated every frame for the rest of the page.
 *
 * Every test drives the shipped modules (PhysicsScriptPlayer, SpellEffects, ParticleSystem,
 * StaticScriptDriver / StaticAnimationDriver, the own object's teardown, WorldReporter, the bridge's
 * sanitizer). Retail: ~CPhysicsObj takes the object's script manager, hook list and particle
 * manager with it (CPhysicsObj::unparent_children for the held children).
 */
import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { ParticleSystem } from '../packages/renderer/src/effects/ParticleSystem.js';
import { fallbackParticleGfx } from '../packages/renderer/src/effects/ParticleGfx.js';
import { SpellEffects } from '../packages/renderer/src/effects/SpellEffects.js';
import { makeEmitterFrameSource } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { unlinkPartRecord } from '../packages/renderer/src/models/PartRecordLink.js';
import { OwnObject } from '../packages/renderer/src/world/OwnObject.js';
import { dropHeldCopy, dropHeldRecordsOf, fileHeldCopy, findHeldCopy } from '../packages/renderer/src/models/HeldRecords.js';
import { StaticAnimationDriver } from '../packages/renderer/src/world/StaticAnimationDriver.js';
import { StaticAnchorRecords } from '../packages/renderer/src/world/StaticAnchorRecords.js';
import { StaticScriptDriver, tagStaticScriptAnchor } from '../packages/renderer/src/world/StaticScriptDriver.js';
import { WorldReporter, type FirstMinuteEvent, type WorldEvent } from '../packages/renderer/src/telemetry/WorldReporter.js';
import { FRAME_PHASES } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { sanitizeClientWorld } from '../services/ws-tcp-bridge/src/clientWorld.js';
import { AnimationHookType } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import type { AnimationHook } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import type { Animation } from '../packages/dat-parser/src/file-types/Animation.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import type { PhysicsScript } from '../packages/dat-parser/src/file-types/PhysicsScript.js';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { scriptAnchor } from '../packages/renderer/src/effects/ScriptAnchors.js';

/** A held copy as the host leaves it once it composed the pose (these tests run no host): a script on a copy with no pose has no place, and its hooks that need one are skipped. */
const fileCopy: typeof fileHeldCopy = (...a) => { const c = fileHeldCopy(...a); c.partFrameStamp = 1; return c; };

function emitterInfo(over: Partial<ParticleEmitterInfo> = {}): ParticleEmitterInfo {
  return {
    id: 0x32000001, emitterType: 1, particleType: 1, gfxObjId: 0, hwGfxObjId: 0x01000001,
    birthrate: 0.1, maxParticles: 20, initialParticles: 2, totalParticles: 0, totalSeconds: 0,
    lifespan: 1, lifespanRand: 0, offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0,
    a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0,
    c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0, startScale: 1, finalScale: 1, scaleRand: 0,
    startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0,
    ...over,
  } as ParticleEmitterInfo;
}
/** A HW GfxObj without a degrade chain: degrade distance 100 m. */
const sprite = () => ({ gfx: { ...fallbackParticleGfx(1), degrades: [] } });

const ORIGIN = { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } };
const createHook = (emitterId: number) => ({
  hookType: AnimationHookType.CreateParticle, direction: 0, emitterInfoId: 0x32000001,
  partIndex: 0xffffffff, offset: ORIGIN, emitterId,
});
/** A held item's looping DefaultScript (an enchanted wand's glow): an endless emitter, then CallPES itself after 2 s. */
const GLOW_ID = 0x33000501;
const GLOW: PhysicsScript = {
  id: GLOW_ID,
  steps: [
    { startTime: 0, hook: createHook(0x10) as never },
    { startTime: 2, hook: { hookType: AnimationHookType.CallPES, direction: 0, pes: GLOW_ID, pause: 0 } as never },
  ],
} as never;

function rig() {
  const scene = new THREE.Scene();
  const effects = new SpellEffects();
  const player = new PhysicsScriptPlayer({
    spellEffects: effects,
    soundPlayer: { playPositionalSound: vi.fn().mockResolvedValue(undefined) } as never,
    loadEmitterInfo: () => emitterInfo(),
    getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
    loadScript: (id) => (id === GLOW_ID ? GLOW : null),
    resolveEmitterSprite: () => sprite() as never,
  });
  return { scene, effects, player };
}

/** A drawn object: a group with `n` parts, each holding one mesh with its own geometry. */
function model(name: string, n = 3): { root: THREE.Group; geometries: THREE.BufferGeometry[] } {
  const root = new THREE.Group();
  root.name = name;
  const geometries: THREE.BufferGeometry[] = [];
  for (let i = 0; i < n; i++) {
    const part = new THREE.Group();
    part.name = `part_${i}`;
    const geo = new THREE.BufferGeometry();
    geometries.push(geo);
    part.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial()));
    root.add(part);
  }
  return { root, geometries };
}
function disposedCount(geos: THREE.BufferGeometry[]): () => number {
  let n = 0;
  for (const g of geos) g.addEventListener('dispose', () => { n++; });
  return () => n;
}

describe('FX.relog-leak 1 — the local player model is destroyed with its held items at teardown', () => {
  function playerWithWand() {
    const r = rig();
    const player = model('player', 4);
    r.scene.add(player.root);
    const wand = model('wand', 2); // the wand's own parts: the feed draws it from its record now, so only its geometry is shared here
    const holder = scriptAnchor(player.root);
    const copy = fileCopy(holder, 0x80001234, 1, NaN, undefined);
    // InitDefaults on the held copy (main.ts heldCopyScripts.start) and on the model.
    r.player.play(GLOW, copy);
    r.player.play(GLOW, holder);
    r.player.update(0.5);
    return { scene: r.scene, effects: r.effects, psp: r.player, model: player.root, holder, copy, geos: [...player.geometries, ...wand.geometries] };
  }

  it('the old teardown (stopForAnchor on the model, then remove) left the wand\'s loop running on a copy nothing draws', () => {
    const { psp, effects, model: player, holder, copy } = playerWithWand();
    expect(effects.activeCount).toBe(2);
    psp.stopForAnchor(holder);
    player.removeFromParent();
    // The copy's record is still on the holder's list: its loop runs on, one script re-queuing itself.
    expect(psp.queuedScripts(copy)).toHaveLength(1);
    for (let i = 0; i < 30; i++) psp.update(0.5); // the loop keeps re-queuing itself
    expect(psp.queuedScripts(copy)).toHaveLength(1);
    expect(psp.fxState().scripts).toBeGreaterThan(0);
  });

  it('the teardown drops the held copies (scripts stopped while the record is theirs), then stops the player\'s anchor and takes it out of the scene', () => {
    const { psp, effects, scene, model: player, holder, copy } = playerWithWand();
    const other = model('npc', 1);
    scene.add(other.root);
    psp.play(GLOW, scriptAnchor(other.root)); // a live object beside us keeps its effects
    expect(effects.activeCount).toBe(3);
    const stopped: Array<{ rec: unknown; held: number }> = [];
    const release = (c: typeof copy): void => { stopped.push({ rec: c, held: c.heldGuid }); psp.stopForAnchor(c); };
    dropHeldRecordsOf(holder, release);
    // main.ts's session-end teardown of the own object, the module's own `end` (what main.ts calls): the held copies go first (above), then its scripts and emitters stop through the anchor, the node leaves the scene, the link to the self record goes.
    const own = new OwnObject();
    own.ensureAnchor(() => player);
    let defaultsReset = 0;
    own.end({ stopForNode: (n) => psp.stopForNode(n), record: holder, releaseHeld: release, resetDefaults: () => { defaultsReset++; } });
    expect(defaultsReset).toBe(1);
    expect(own.anchor).toBeNull();
    expect(player.parent).toBeNull();
    expect(stopped).toEqual([{ rec: copy, held: 0x80001234 }]); // stopped while it was still the copy's, once
    expect(psp.queuedScripts(copy)).toHaveLength(0);
    expect(psp.queuedScripts(holder)).toHaveLength(0);
    expect(psp.detachedAnchorCount()).toBe(0);
    expect(effects.activeCount).toBe(1); // only the NPC's glow
    for (let i = 0; i < 30; i++) psp.update(0.5);
    expect(effects.activeCount).toBe(1);
    expect(psp.queuedScripts(scriptAnchor(other.root))).toHaveLength(1);
  });

  it('relog after relog comes back to the same counts', () => {
    const { scene, effects, player: psp } = rig();
    const counts: Array<{ emitters: number; scripts: number; detached: number }> = [];
    for (let relog = 0; relog < 4; relog++) {
      const p = model('player', 4);
      scene.add(p.root);
      const holder = scriptAnchor(p.root);
      const copy = fileCopy(holder, 0x80001234, 1, NaN, undefined);
      psp.play(GLOW, copy);
      for (let i = 0; i < 10; i++) { psp.update(0.5); effects.update(0.5); }
      counts.push(psp.fxState());
      dropHeldRecordsOf(holder, (c) => psp.stopForAnchor(c));
      psp.stopForNode(p.root);
      p.root.parent?.remove(p.root);
      unlinkPartRecord(p.root);
    }
    expect(counts.every((c) => c.emitters === counts[0].emitters && c.scripts === counts[0].scripts)).toBe(true);
    expect(counts[0].detached).toBe(0);
    expect(psp.fxState()).toEqual({ emitters: 0, scripts: 0, detached: 0 });
  });
});

describe('FX.relog-leak 2 - a held copy taken off its holder stops its scripts and goes back to the pool', () => {
  it('a replaced copy is stopped before its record is pooled; its sibling (the dart beside the atlatl) is left running', () => {
    const { scene, effects, player: psp } = rig();
    const creature = model('drudge', 3);
    scene.add(creature.root);
    const holder = scriptAnchor(creature.root);
    const stop = (c: ObjectRecord): void => psp.stopForAnchor(c);
    const atlatl = fileCopy(holder, 0x800000aa, 1, NaN, undefined);
    const dart = fileCopy(holder, 0x800000bb, 1, NaN, undefined); // the dart is the atlatl's SIBLING on the holder (no nesting)
    psp.play(GLOW, atlatl);
    psp.play(GLOW, dart);
    expect(effects.activeCount).toBe(2);
    // A refreshed copy of the atlatl replaces it (main.ts fileWieldedCopy).
    const atlatlEpoch = atlatl.epoch;
    const fresh = fileCopy(holder, 0x800000aa, 1, NaN, undefined, stop);
    expect(fresh.epoch).not.toBe(atlatlEpoch); // the old record went to the pool (LIFO: the new copy may be handed the same one) and is a new incarnation
    expect(effects.activeCount).toBe(1); // the atlatl's glow stopped, the dart's runs on
    expect(psp.queuedScripts(dart)).toHaveLength(1);
    expect(psp.detachedAnchorCount()).toBe(0);
    expect(holder.held).toEqual([dart, fresh]);
    expect(findHeldCopy(holder, 0x800000aa)).toBe(fresh);
    dropHeldRecordsOf(holder, stop);
  });

  it('telemetry: a copy on its holder\'s list is attached (detached 0) while its script runs; a copy dropped WITHOUT stopping its script is the leak shape (detached 1)', () => {
    const { scene, player: psp } = rig();
    const creature = model('drudge', 3);
    scene.add(creature.root);
    const holder = scriptAnchor(creature.root);
    const club = fileCopy(holder, 0x800000dd, 1, NaN, undefined);
    psp.play(GLOW, club);
    psp.update(0.5);
    expect(psp.detachedAnchorCount()).toBe(0); // a held copy has no node: it is attached while it is on its holder's list
    dropHeldCopy(club); // no release callback: the script is left running on a record that is no copy
    expect(psp.detachedAnchorCount()).toBe(1);
    psp.stopForAnchor(club);
    expect(psp.detachedAnchorCount()).toBe(0);
  });

  it('a kill\'s Wielder = 0 drop (detach by guid) stops the weapon copy; the creature keeps its parts and its own script', () => {
    const { scene, effects, player: psp } = rig();
    const creature = model('drudge', 3);
    scene.add(creature.root);
    const holder = scriptAnchor(creature.root);
    const club = fileCopy(holder, 0x800000cc, 1, NaN, undefined);
    psp.play(GLOW, club);
    psp.play(GLOW, holder);
    const kept = disposedCount(creature.geometries);
    const found = findHeldCopy(holder, 0x800000cc)!;
    expect(found).toBe(club);
    dropHeldCopy(found, (c) => psp.stopForAnchor(c));
    expect(kept()).toBe(0);
    expect(holder.held).toHaveLength(0);
    expect(effects.activeCount).toBe(1);
    expect(psp.queuedScripts(holder)).toHaveLength(1);
    expect(creature.root.parent).toBe(scene);
  });
});

describe('FX.relog-leak 3 - an animated-only DAT static is stopped when its block unloads', () => {
  const ID = { w: 1, x: 0, y: 0, z: 0 };
  /** A 1-part loop whose frame 0 carries the hooks (a sound, a spin: SetOmega is acgl2's, the driver does not forward it). */
  function hookedAnim(hooks: object[]): Animation {
    const partFrames = Array.from({ length: 4 }, (_, f) => ({
      frames: [{ origin: { x: 0, y: 0, z: 0 }, orientation: ID }],
      hooks: f === 0 ? hooks as AnimationHook[] : [],
    }));
    return { id: 0x03000001, flags: 0, numParts: 1, numFrames: 4, posFrames: [], partFrames } as unknown as Animation;
  }
  function staticObj(): THREE.Group {
    const g = new THREE.Group();
    const p = new THREE.Group();
    p.name = 'part_0';
    p.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ map: new THREE.Texture() })));
    g.add(p);
    return g;
  }
  const SOUND = { hookType: AnimationHookType.SoundTweaked, direction: 0, soundId: 1, priority: 1, probability: 1, volume: 1 };
  const SPIN = { hookType: AnimationHookType.SetOmega, direction: 0, axis: { x: 0, y: 0, z: 1 } };
  const POSE = [1, 2, 3, 0, 0, 0, 1, 1];

  function drivers(anim: Animation) {
    const r = rig();
    const records = new StaticAnchorRecords();
    const hooks: Array<[number, unknown]> = [];
    const anims = new StaticAnimationDriver({
      loadAnimation: () => anim,
      onHook: (h, rec) => { hooks.push([h.hookType, rec]); r.player.executeHook(h, rec); },
      acquirePlain: (pose, setup) => records.acquirePlain(pose, setup),
      releasePlain: (rec) => { records.releasePlain(rec); },
    });
    const stop = vi.fn((a: unknown) => r.player.stopForAnchor(scriptAnchor(a as THREE.Object3D)));
    const scripts = new StaticScriptDriver({
      play: (_id, a) => r.player.play(GLOW, scriptAnchor(a as THREE.Object3D)), stop,
      setParticlesVisible: (a, v) => r.player.setAnchorParticlesVisible(scriptAnchor(a as THREE.Object3D), v),
    });
    return { ...r, anims, scripts, stop, records, hooks };
  }

  it('each unload / reload left one more looping anchor behind; now none (a node-less record is released with its static, SetOmega never reaches the player)', () => {
    const { player: psp, anims, records, hooks } = drivers(hookedAnim([SOUND, SPIN]));
    for (let reload = 0; reload < 5; reload++) {
      const h = anims.add({ animId: 0x03000001, anchor: null, pose: POSE, setup: null });
      expect(records.plainSize).toBe(1);
      anims.update(1 / 30);
      // LandblockObjectStreamer.unloadBlock: the block's animation hosts go.
      anims.remove(h);
      expect(records.plainSize).toBe(0);
      expect(records.store.size).toBe(0);
      expect(psp.detachedAnchorCount()).toBe(0);
    }
    expect(hooks.map((x) => x[0])).toEqual(Array(5).fill(AnimationHookType.SoundTweaked)); // the sound each time; no spin
  });

  it('a static that both animates and runs a DefaultScript is stopped once; one still loaded keeps looping', () => {
    const { scene, effects, anims, scripts, stop } = drivers(hookedAnim([SOUND]));
    const both = staticObj();
    tagStaticScriptAnchor(both, 0x02000001, GLOW_ID);
    const live = staticObj();
    scene.add(both, live);
    scripts.attach(both);
    const hBoth = anims.add({ animId: 0x03000001, anchor: scriptAnchor(both), pose: POSE, setup: null });
    anims.add({ animId: 0x03000001, anchor: scriptAnchor(live), pose: POSE, setup: null });
    scripts.sync();
    anims.update(1 / 30);
    expect(effects.activeCount).toBe(1);
    scripts.detach(both);
    anims.remove(hBoth);
    scene.remove(both);
    expect(stop.mock.calls.filter((c) => c[0] === both)).toHaveLength(1);
    expect(stop.mock.calls.filter((c) => c[0] === live)).toHaveLength(0);
    expect(effects.activeCount).toBe(0);
    expect(anims.isAnimating(scriptAnchor(both))).toBe(false);
    expect(anims.isAnimating(scriptAnchor(live))).toBe(true); // the static still loaded is untouched
  });

  it('a tree with no scripted statics stops nothing', () => {
    const { scripts, stop } = drivers(hookedAnim([SPIN]));
    scripts.detach(staticObj());
    expect(stop).not.toHaveBeenCalled();
  });
});

describe('FX.relog-leak 4 — a persistent emitter whose parent left the scene far from the viewer finishes', () => {
  const far = { viewer: new THREE.Vector3(1000, 0, 0) };
  const near = { viewer: new THREE.Vector3(1, 0, 0) };

  function worldEmitter() {
    const scene = new THREE.Scene();
    const parent = new THREE.Object3D();
    scene.add(parent);
    const sys = new ParticleSystem(emitterInfo({ initialParticles: 3, lifespan: 1, birthrate: 0.01 }), 0xffffff,
      sprite(), makeEmitterFrameSource(parent, { x: 0, y: 0, z: 0 }));
    sys.setView(near);
    sys.update(0.2);
    return { scene, parent, sys };
  }

  it('degraded out with its parent gone: done on the next update (it froze forever before)', () => {
    const { parent, sys } = worldEmitter();
    expect(sys.activeCount).toBeGreaterThan(0);
    sys.setView(far);
    parent.removeFromParent();
    sys.update(0.1);
    expect(sys.isDone).toBe(true);
    sys.dispose();
  });

  it('SpellEffects drops it, so the frame loop stops updating it', () => {
    const scene = new THREE.Scene();
    const effects = new SpellEffects();
    const parent = new THREE.Object3D();
    scene.add(parent);
    effects.setParticleView(near);
    effects.spawnParticleEffect(emitterInfo({ initialParticles: 3, lifespan: 1, birthrate: 0.01 }), { x: 0, y: 0, z: 0 },
      undefined, sprite(), { frameSource: makeEmitterFrameSource(parent, { x: 0, y: 0, z: 0 }) });
    effects.update(0.2);
    effects.setParticleView(far);
    parent.removeFromParent();
    for (let i = 0; i < 3; i++) effects.update(0.1);
    expect(effects.activeCount).toBe(0);
  });

  it('inverse: a live parent out of range still freezes (retail), and a gone parent in range plays its particles out', () => {
    const a = worldEmitter();
    a.sys.setView(far);
    for (let i = 0; i < 50; i++) a.sys.update(0.1);
    expect(a.sys.isDone).toBe(false);
    expect(a.sys.activeCount).toBeGreaterThan(0);
    a.sys.dispose();

    const b = worldEmitter();
    b.parent.removeFromParent();
    b.sys.update(0.1);
    expect(b.sys.isStopped).toBe(true);
    expect(b.sys.isDone).toBe(false); // still drawn: the live ones age out
    expect(b.sys.activeCount).toBeGreaterThan(0);
    for (let i = 0; i < 12; i++) b.sys.update(0.1);
    expect(b.sys.isDone).toBe(true);
    b.sys.dispose();
  });
});

describe('FX.relog-leak telemetry — first_minute carries the fx counts', () => {
  it('fxEmitters / fxScripts / fxDetached ride the event and pass the bridge sanitizer; absent sources read null', () => {
    const run = (fxState?: () => { emitters: number; scripts: number; detached: number } | null) => {
      const events: WorldEvent[] = [];
      const clock = { t: 0 };
      const r = new WorldReporter({
        endpoint: 'http://x/client-preworld', build: 'b', trace: 'feedc0de12345678', era: () => 'eor', server: () => null,
        now: () => clock.t, send: (_u, b) => { events.push(JSON.parse(b) as WorldEvent); },
      });
      r.setSources({ screen: () => 'world', ...(fxState ? { fxState } : {}) });
      r.enteredWorld();
      const ph = new Float64Array(FRAME_PHASES.length);
      for (let i = 0; i < 70; i++) { clock.t += 1000; r.frame(clock.t, true, 5, ph); r.tick(); }
      return events.find((e) => e.outcome === 'first_minute') as FirstMinuteEvent;
    };
    const ev = run(() => ({ emitters: 75, scripts: 37, detached: 2 }));
    expect(ev).toMatchObject({ fxEmitters: 75, fxScripts: 37, fxDetached: 2 });
    expect(sanitizeClientWorld(ev)).toMatchObject({ fxEmitters: 75, fxScripts: 37, fxDetached: 2 });
    expect(sanitizeClientWorld({ ...ev, fxEmitters: -1, fxScripts: 1.5, fxDetached: 'x' })).toMatchObject({ fxEmitters: null, fxScripts: null, fxDetached: null });
    expect(run()).toMatchObject({ fxEmitters: null, fxScripts: null, fxDetached: null });
  });

  it('a real PhysicsScriptPlayer reports its live counts', () => {
    const { scene, player: psp } = rig();
    const obj = new THREE.Object3D();
    scene.add(obj);
    psp.play(GLOW, scriptAnchor(obj));
    expect(psp.fxState()).toEqual({ emitters: 1, scripts: 1, detached: 0 });
    psp.stopForAnchor(scriptAnchor(obj));
    expect(psp.fxState()).toEqual({ emitters: 0, scripts: 0, detached: 0 });
  });
});
