/**
 * Spent projectiles (dreamweave/world/spentMissiles.ts): a hit spell projectile is dropped once it has nothing left to show, ahead of the server's
 * DeleteObject 5 s later, and the server's late messages for it queue nothing.
 *
 * Drives the real ServerObjectManager, PhysicsScriptPlayer, ParticleSystem, object blob gate and PendingPlayScripts, wired by the shipped
 * wireSpentMissiles. No delays: every step is a frame of a given length.
 */
import { describe, it, expect } from 'vitest';
import { PhysicsState } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import { PhysicsTimestamp } from '@ac/network';
import { ServerObjectManager, isSequenceNewer } from '../packages/renderer/src/world/ServerObjectManager.js';
import { createObjectBlobGate, gateObjectHandlers } from '../packages/renderer/src/world/ObjectBlobGate.js';
import { PendingPlayScripts, playScriptTypeInOrder, type PlayScriptSink } from '../packages/renderer/src/effects/PlayScriptResolve.js';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { ParticleSystem, type ParticleFrameSource } from '../packages/renderer/src/effects/ParticleSystem.js';
import { droppedByUsGate, installSpentMissiles, wireSpentMissiles, DROPPED_REMEMBER_S } from '../packages/renderer/src/dreamweave/world/spentMissiles.js';
import { fileHeldCopy, dropHeldRecordsOf } from '../packages/renderer/src/models/HeldRecords.js';
import { AnimatedEntity } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { WeaponGlowAdopter, type WeaponGlowFeed, type WeaponGlowTarget } from '../packages/renderer/src/dreamweave/acgl2/weaponGlow.js';
import { UI_EFFECTS_FIRE } from '../packages/renderer/src/dreamweave/gfx/lights/elementLight.js';
import { createGlowRecord } from '@ac/world-geom/records/glow.js';
import { AnimationHookType } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import { EmitterType, type ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import type { ServerMessageHandlers } from '../packages/renderer/src/network/ServerMessageHandler.js';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { fakeSetup } from './_harness/somFixture.js';

/** The flags ACE sends for a bolt in flight, and in the SetState on impact. */
const BOLT_STATE = 0x28b48;
const IMPACT_STATE = 0x128374;
const BOLT = 0x80001441;
const FRAME = 0.05;

/** An emitter of particle type Still with no bound of its own unless `over` gives one. */
function emitterInfo(over: Partial<ParticleEmitterInfo>): ParticleEmitterInfo {
  const zero = { x: 0, y: 0, z: 0 };
  return {
    id: 0x32000001, emitterType: EmitterType.BirthratePerSec, particleType: 1, gfxObjId: 0, hwGfxObjId: 0x010016c8,
    birthrate: 0.1, maxParticles: 8, initialParticles: 1, totalParticles: 0, totalSeconds: 0, lifespan: 0.3, lifespanRand: 0,
    offsetDir: zero, minOffset: 0, maxOffset: 0, a: zero, minA: 1, maxA: 1, b: zero, minB: 1, maxB: 1, c: zero, minC: 1, maxC: 1,
    startScale: 1, finalScale: 1, scaleRand: 0, startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0, ...over,
  } as unknown as ParticleEmitterInfo;
}

const particleHook = (emitterId: number) => ({
  hookType: AnimationHookType.CreateParticle, direction: 0, emitterInfoId: 0x32000001, partIndex: 0xffffffff,
  offset: { origin: { x: 0, y: 0, z: 0 } }, emitterId,
});
const script = (...steps: Array<{ startTime: number; hook: unknown }>) => ({ id: 0x33000001, steps }) as never;

interface World {
  som: ServerObjectManager;
  player: PhysicsScriptPlayer;
  queue: PendingPlayScripts;
  messages: ServerMessageHandlers;
  sink: PlayScriptSink<ObjectRecord>;
  systems: ParticleSystem[];
  /** What the host's handlers saw, in order. */
  seen: string[];
  deleted: number[];
  removed: Array<Array<{ reason: string }>>;
  selection: { id: number; target: number | null };
  /** Set: the next emitters wait for `arrive()`. */
  streaming: { on: boolean; arrive: () => void };
  step(seconds: number, frame?: number): void;
  play(s: unknown, guid?: number): void;
}

function world(opts: { info?: ParticleEmitterInfo; on?: boolean; lights?: boolean } = {}): World {
  const setup = { ...fakeSetup(1), spheres: [{ origin: { x: 0, y: 0, z: 0 }, radius: 0.2 }], lights: opts.lights ? new Map([[0, {}]]) : new Map() };
  const som = new ServerObjectManager({ loadSetupModel: () => setup } as never, {} as never);
  installSpentMissiles(som, opts.on ?? true);
  const systems: ParticleSystem[] = [];
  const live = new Set<ParticleSystem>();
  const resolvers: Array<() => void> = [];
  const streaming = { on: false, arrive: () => { for (const r of resolvers.splice(0)) r(); } };
  const player = new PhysicsScriptPlayer({
    spellEffects: {
      spawnParticleEffect: (info: ParticleEmitterInfo, _p: unknown, _c: unknown, _s: unknown, o: { frameSource?: ParticleFrameSource }) => {
        const s = new ParticleSystem(info, 0xffffff, undefined, o.frameSource);
        systems.push(s);
        live.add(s);
        return s;
      },
      removeParticleSystem: (s: ParticleSystem) => { live.delete(s); s.dispose(); },
    },
    soundPlayer: { playPositionalSound: () => Promise.resolve() },
    loadEmitterInfo: () => opts.info ?? emitterInfo({}),
    emitterPending: () => (streaming.on ? new Promise<void>((r) => { resolvers.push(r); }) : null),
    getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
  } as never);
  const queue = new PendingPlayScripts();
  const selection: { id: number; target: number | null } = { id: 0, target: null };
  wireSpentMissiles({ objects: som, scripts: player, messages: queue, selected: () => selection.id, target: () => selection.target });
  const deleted: number[] = [];
  som.onObjectDeleted = (o) => { deleted.push(o.guid); player.stopForAnchor(o.record!); };
  const removed: Array<Array<{ reason: string }>> = [];
  som.onBulkRemoval = (r) => { removed.push(r); };
  let now = 0;
  const seen: string[] = [];
  // The gate over the handlers, as main.ts wires them.
  const gate = createObjectBlobGate({
    queue,
    worldInstance: (g) => { const o = som.getObject(g); return o ? o.instanceSequence : null; },
    knownWithoutWorldRecord: () => false,
    reviveReleased: () => { seen.push('revive'); return false; },
    droppedByUs: droppedByUsGate(() => som),
    isNewer: isSequenceNewer,
    now: () => now,
  });
  const messages = gateObjectHandlers({
    onSetState: (d) => { seen.push('state'); som.setPhysicsState(d.guid, d.physicsState, d.stateSequence); },
    onVectorUpdate: (d) => { seen.push('vector'); som.applyVectorUpdate(d.guid, d.velocity.x, d.velocity.y, d.velocity.z, d.omega.x, d.omega.y, d.omega.z); },
    onObjectDelete: (d) => { seen.push('delete'); som.deleteObject(d.guid); },
    onUpdatePosition: () => { seen.push('position'); },
    onMovementEvent: () => { seen.push('movement'); },
    onPickupEvent: () => { seen.push('pickup'); },
    onObjDescEvent: () => { seen.push('objdesc'); },
    onParentEvent: () => { seen.push('parent'); },
  }, gate);
  const sink: PlayScriptSink<ObjectRecord> = {
    target: (g) => { const o = som.getObject(g); return o?.record ? { anchor: o.record, peTableId: 1, setupId: o.setupId } : null; },
    loadTable: () => ({ scripts: new Map([[4, [{ mod: 10, scriptId: 0x33000001 }]]]) }) as never,
    setupScriptTable: () => 0,
    loadScript: () => script({ startTime: 0, hook: particleHook(0) }),
    play: (s, a) => player.play(s, a),
  };
  const step = (seconds: number, frame = FRAME): void => {
    for (let i = 0, n = Math.round(seconds / frame); i < n; i++) {
      now += frame * 1000;
      som.updateAnimations(frame);
      player.update(frame);
      for (const s of live) s.update(frame);
    }
  };
  const play = (s: unknown, guid = BOLT): void => player.play(s as never, som.getObject(guid)!.record!);
  return { som, player, queue, messages, sink, systems, seen, deleted, removed, selection, streaming, step, play };
}

function boltData(over: Partial<CreateObjectData> = {}, instance = 5): CreateObjectData {
  const timestamps: number[] = [];
  timestamps[PhysicsTimestamp.Instance] = instance;
  return {
    guid: BOLT, name: 'Flame Bolt', weenieClassId: 1636, itemType: 0, setupId: 0x02000123, motionTableId: 0, iconId: 0, physicsState: BOLT_STATE,
    objectDescFlags: 0, position: { landblock: 0xaab40021, x: 50, y: 60, z: 30, rw: 1, rx: 0, ry: 0, rz: 0 }, velocityX: 0, velocityY: 15, velocityZ: 0,
    omegaX: 0, omegaY: 0, omegaZ: 0, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], containerId: 0, wielderId: 0,
    parentLocation: 0, radarColor: 0, radarBehavior: 0, usable: 0, uiEffects: 0, objScale: 1, translucency: 0, soundTableId: 0,
    defaultScript: 0, defaultScriptIntensity: 0, timestamps, ...over,
  } as unknown as CreateObjectData;
}

const vector = (guid = BOLT, instanceSequence = 5, x = 0, omegaZ = 0) => ({
  guid, velocity: { x, y: 0, z: 0 }, omega: { x: 0, y: 0, z: omegaZ }, instanceSequence, vectorSequence: 1,
});

/** What ACE sends on impact, less the Explode script. */
function hit(w: World, omegaZ = 0, state = IMPACT_STATE): void {
  w.messages.onSetState!({ guid: BOLT, physicsState: state, instanceSequence: 5, stateSequence: 1 });
  w.messages.onVectorUpdate!(vector(BOLT, 5, 0, omegaZ));
}

/** A hit bolt in a world, nothing attached to it. */
function hitBolt(opts: Parameters<typeof world>[0] = {}, data: Partial<CreateObjectData> = {}): World {
  const w = world(opts);
  w.som.createObject(boltData(data));
  hit(w);
  return w;
}
const present = (w: World): boolean => w.som.getObject(BOLT) !== undefined;

/** Every kind of server message for `guid`. */
function everyMessage(w: World, guid: number, instanceSequence = 5): void {
  const m = w.messages as unknown as Record<string, (d: unknown) => void>;
  m.onSetState({ guid, physicsState: IMPACT_STATE, instanceSequence, stateSequence: 2 });
  m.onVectorUpdate(vector(guid, instanceSequence));
  m.onUpdatePosition({ guid, instanceSequence });
  m.onMovementEvent({ guid, instanceSequence });
  m.onPickupEvent({ guid, instanceSequence });
  m.onObjDescEvent({ guid, instanceSequence });
  m.onParentEvent({ creatureGuid: guid, wieldedGuid: 0x70000001, instanceSequence });
  m.onParentEvent({ creatureGuid: 0x70000002, wieldedGuid: guid, instanceSequence: 5 }); // the holder's instance stamp
}

describe('a spent projectile is dropped', () => {
  it('after 1 s of frame time with no effects, through the removal path, and not in the bulk-removal report', () => {
    const w = hitBolt();
    w.step(0.9);
    expect(present(w)).toBe(true);
    w.step(0.5);
    expect(present(w)).toBe(false);
    expect(w.deleted).toEqual([BOLT]);
    expect(w.som.isProjectile(BOLT)).toBe(false);
    expect([w.som.droppedMissiles.drops, w.som.droppedMissiles.remembered]).toEqual([1, 1]);
  });

  it('six drops in one pass report nothing; six server deletes do (control)', () => {
    const w = world();
    const six = [1, 2, 3, 4, 5, 6].map((i) => BOLT + i);
    for (const guid of six) {
      w.som.createObject(boltData({ guid }));
      w.som.setPhysicsState(guid, IMPACT_STATE);
      w.som.applyVectorUpdate(guid, 0, 0, 0);
    }
    w.step(1.4);
    expect(w.som.droppedMissiles.drops).toBe(6);
    w.som.updateObjectMaint(() => true, 2);
    expect(w.removed).toEqual([]);
    for (const guid of six) w.som.createObject(boltData({ guid }));
    for (const guid of six) w.som.deleteObject(guid);
    w.som.updateObjectMaint(() => true, 3);
    expect(w.removed.map((r) => r.map((x) => x.reason))).toEqual([Array(6).fill('server')]);
  });

  it('not while a particle lives', () => {
    const w = hitBolt({ info: emitterInfo({ totalParticles: 1, lifespan: 3 }) });
    w.play(script({ startTime: 0, hook: particleHook(0) }));
    w.step(2.5);
    expect(w.systems[0].activeCount).toBe(1);
    expect(present(w)).toBe(true);
    w.step(1.2);
    expect(present(w)).toBe(false);
  });

  it('not while a script is queued', () => {
    const w = hitBolt();
    w.play(script({ startTime: 0, hook: { hookType: 0 } }, { startTime: 4, hook: { hookType: 0 } }));
    w.step(3.5);
    expect(present(w)).toBe(true);
    w.step(1);
    expect(present(w)).toBe(false);
  });

  it('not while an emitter (with no emitter id) waits for its files', async () => {
    const w = hitBolt({ info: emitterInfo({ totalParticles: 1, lifespan: 0.2 }) });
    w.streaming.on = true;
    w.play(script({ startTime: 0, hook: particleHook(0) }));
    w.step(3);
    expect(w.systems).toHaveLength(0);
    expect(present(w)).toBe(true);
    w.streaming.arrive();
    await Promise.resolve();
    expect(w.systems).toHaveLength(1);
    w.step(1);
    expect(present(w)).toBe(false);
  });

  it('not with an unstopped per-second emitter, even between two particles', () => {
    const w = hitBolt({ info: emitterInfo({ birthrate: 60, lifespan: 0.2 }) });
    w.play(script({ startTime: 0, hook: particleHook(1) }));
    w.step(4);
    expect([w.systems[0].activeCount, w.systems[0].isStopped]).toEqual([0, false]);
    expect(present(w)).toBe(true);
  });

  /** A trail: one particle per metre moved, never stopped. */
  const trail = () => emitterInfo({ emitterType: EmitterType.BirthratePerMeter, birthrate: 0.5, initialParticles: 0, lifespan: 0.3 });

  it('with an unstopped per-metre emitter and no particles: a standing object never emits from it again', () => {
    const w = world({ info: trail() });
    w.som.createObject(boltData());
    w.play(script({ startTime: 0, hook: particleHook(1) }));
    w.step(1);
    const s = w.systems[0];
    expect(s.totalEmittedCount).toBeGreaterThan(3); // it was a live trail in flight
    hit(w);
    w.step(0.9);
    expect([s.activeCount, s.isStopped, present(w)]).toEqual([0, false, true]);
    w.step(0.6);
    expect(present(w)).toBe(false);
  });

  it('not with an unstopped per-metre emitter on an object still turning', () => {
    const w = world({ info: trail() });
    w.som.createObject(boltData());
    w.play(script({ startTime: 0, hook: particleHook(1) }));
    w.step(1);
    hit(w, 3);
    w.step(3);
    expect(present(w)).toBe(true);
  });

  it('a per-metre emitter that has not yet answered a move can still emit', () => {
    let x = 0;
    const s = new ParticleSystem(trail(), 0xffffff, undefined, {
      kind: 'record', offset: { x: 0, y: 0, z: 0 },
      getFrame(p, q) { p.x = x; p.y = 0; p.z = 0; q.x = 0; q.y = 0; q.z = 0; q.w = 1; return true; },
    });
    for (let i = 0; i < 10; i++) s.update(0.1);
    expect([s.activeCount, s.isQuietAtRest]).toEqual([0, true]);
    x = 2;
    s.update(0); // the frame is read and the move answered with one particle
    for (let i = 0; i < 10; i++) s.update(0.1);
    expect([s.activeCount, s.isQuietAtRest]).toEqual([0, true]);
  });

  it('never while flying, drawn or moving', () => {
    const flying = world();
    flying.som.createObject(boltData());
    const drawn = world();
    drawn.som.createObject(boltData());
    drawn.som.setPhysicsState(BOLT, IMPACT_STATE & ~PhysicsState.NoDraw);
    drawn.som.applyVectorUpdate(BOLT, 0, 0, 0);
    const solid = world();
    solid.som.createObject(boltData());
    solid.som.setPhysicsState(BOLT, IMPACT_STATE & ~PhysicsState.Ethereal);
    solid.som.applyVectorUpdate(BOLT, 0, 0, 0);
    const moving = world();
    moving.som.createObject(boltData());
    moving.som.setPhysicsState(BOLT, IMPACT_STATE);
    const up = world(); // an arc flying straight up: no horizontal velocity, but drawn and solid
    up.som.createObject(boltData({ physicsState: BOLT_STATE | PhysicsState.Gravity, velocityY: 0, velocityZ: 15 }));
    const rising = world(); // hit, but still climbing and with no Gravity to explain it
    rising.som.createObject(boltData());
    rising.som.setPhysicsState(BOLT, IMPACT_STATE);
    rising.som.applyVectorUpdate(BOLT, 0, 0, 5);
    for (const w of [flying, drawn, solid, moving, up, rising]) {
      w.step(3);
      expect(present(w)).toBe(true);
      expect(w.som.droppedMissiles.drops).toBe(0);
    }
  });

  it('the 1 s starts again when it stops being spent', () => {
    const w = hitBolt();
    w.step(0.8);
    w.som.applyVectorUpdate(BOLT, 1, 0, 0);
    w.step(0.1);
    w.som.applyVectorUpdate(BOLT, 0, 0, 0);
    w.step(0.8);
    expect(present(w)).toBe(true);
    w.step(0.6);
    expect(present(w)).toBe(false);
  });

  it('a light does not hold it back: a lit Setup light, an elemental glow', () => {
    const lit = hitBolt({ lights: true });
    lit.som.setLights(BOLT, true);
    const glowing = hitBolt({}, { uiEffects: UI_EFFECTS_FIRE });
    for (const w of [lit, glowing]) {
      w.step(1.4);
      expect(present(w)).toBe(false);
    }
  });

  it('not while it is the current target', () => {
    const w = hitBolt();
    w.selection.target = BOLT;
    w.step(3);
    expect(present(w)).toBe(true);
    w.selection.target = null;
    w.step(0.5);
    expect(present(w)).toBe(false);
  });

  it('not while it holds an item', () => {
    const w = hitBolt();
    const record = w.som.getObject(BOLT)!.record!;
    fileHeldCopy(record, 0x80000044, 1, 0, { setupId: 0x02000123, objScale: 1 });
    w.step(3);
    expect(present(w)).toBe(true);
    dropHeldRecordsOf(record);
    w.step(0.5);
    expect(present(w)).toBe(false);
  });

  it('not while a motion table animates it', () => {
    const w = hitBolt();
    w.som.registerAnimatedEntity(BOLT, new AnimatedEntity({ getFileData: () => null } as never));
    w.step(3);
    expect(present(w)).toBe(true);
    (w.som as unknown as { animatedObjects: Map<number, unknown> }).animatedObjects.delete(BOLT);
    w.step(0.5);
    expect(present(w)).toBe(false);
  });

  it('not while it is the selection', () => {
    const w = hitBolt();
    w.selection.id = BOLT;
    w.step(3);
    expect(present(w)).toBe(true);
    w.selection.id = 0;
    w.step(0.5);
    expect(present(w)).toBe(false);
  });

  it('not while a message for it is still queued', () => {
    const w = hitBolt();
    w.messages.onObjDescEvent!({ guid: BOLT, instanceSequence: 6 } as never); // a newer instance: waits
    w.step(3);
    expect(present(w)).toBe(true);
  });

  it('not while its default animation has hooks (they may sound); one with none does not hold it', () => {
    for (const hooked of [true, false]) {
      // A one-frame DAT Animation: id, flags, parts, frames, the part's Frame, the hook count, then a Sound hook.
      const words = [0x03000001, 0, 1, 1];
      const frame = [0, 0, 0, 1, 0, 0, 0];
      const hooks = hooked ? [1, AnimationHookType.Sound, 0, 0x0a000001] : [0];
      const bytes = new DataView(new ArrayBuffer((words.length + frame.length + hooks.length) * 4));
      words.forEach((v, i) => bytes.setUint32(i * 4, v, true));
      frame.forEach((v, i) => bytes.setFloat32((words.length + i) * 4, v, true));
      hooks.forEach((v, i) => bytes.setUint32((words.length + frame.length + i) * 4, v, true));
      const w = world();
      (w.som as unknown as { setupModelRenderer: unknown }).setupModelRenderer = { loadSetupModel: () => ({ ...fakeSetup(1), defaultAnimation: 0x03000001 }) };
      w.som.setPortalDb({ getFileData: () => bytes.buffer } as never);
      w.som.createObject(boltData());
      expect(w.som.defaultAnimationFrame(BOLT)).not.toBeNull();
      hit(w);
      w.step(3);
      expect(present(w)).toBe(hooked);
    }
  });
});

/** An arc: the server stops it like a bolt, but the Gravity bit stays and this client's fall goes on. */
describe('a spent arc (Gravity)', () => {
  const ARC_IMPACT = IMPACT_STATE | PhysicsState.Gravity;
  function arc(w: World): void {
    w.som.createObject(boltData({ physicsState: BOLT_STATE | PhysicsState.Gravity }));
  }

  it('with no emitters is dropped after 1 s, still falling', () => {
    const w = world();
    arc(w);
    hit(w, 0, ARC_IMPACT);
    w.step(0.9);
    expect(present(w)).toBe(true);
    expect(w.som.getMissileBody(BOLT)!.vel.z).toBeLessThan(-5); // the fall itself is untouched
    w.step(0.5);
    expect(present(w)).toBe(false);
  });

  it('keeps an unstopped per-metre emitter while it falls, and lets it go once the body rests on the ground', () => {
    // One particle at the start, the next only after 100 m: while it falls this one is empty and unstopped.
    const w = world({ info: emitterInfo({ emitterType: EmitterType.BirthratePerMeter, birthrate: 100, initialParticles: 0, lifespan: 0.3 }) });
    // A floor 12 m under the launch point: an Inelastic contact stops the body there (AC axes, z up).
    const FLOOR = 18;
    w.som.missileEnvironmentSweep = (from, to) => (to.z < FLOOR ? { t: Math.max(0, (from.z - FLOOR) / (from.z - to.z)), normal: { x: 0, y: 0, z: 1 } } : null);
    arc(w);
    w.play(script({ startTime: 0, hook: particleHook(1) }));
    w.step(0.2);
    hit(w, 0, ARC_IMPACT);
    w.step(1.3); // spent for over 1 s, still above the floor
    expect(w.som.getMissileBody(BOLT)!.pos.z).toBeGreaterThan(FLOOR);
    expect([w.systems[0].totalEmittedCount, w.systems[0].activeCount, w.systems[0].isStopped, present(w)]).toEqual([1, 0, false, true]);
    w.step(2.5); // landed
    expect(w.som.getObject(BOLT)).toBeUndefined();
  });

  it.each([0, 1])('at rest, a look that always lands on the frame with a step of gravity does not keep it (stopped %i frame after the state)', (later) => {
    // Four frames to a look: resting bodies alternate between vel.z = 0 and one step of gravity, so every look sees the same one of the two.
    const QUARTER = 0.0625;
    const w = world({ info: emitterInfo({ emitterType: EmitterType.BirthratePerMeter, birthrate: 100, initialParticles: 0, lifespan: 0.3 }) });
    w.som.missileEnvironmentSweep = (from, to) => (to.z < from.z ? { t: 0, normal: { x: 0, y: 0, z: 1 } } : null);
    arc(w);
    w.play(script({ startTime: 0, hook: particleHook(1) }));
    w.step(0.25, QUARTER);
    w.messages.onSetState!({ guid: BOLT, physicsState: ARC_IMPACT, instanceSequence: 5, stateSequence: 1 });
    w.step(later * QUARTER, QUARTER);
    w.messages.onVectorUpdate!(vector());
    w.step(0.75, QUARTER);
    expect([w.systems[0].isStopped, present(w)]).toEqual([false, true]);
    w.step(1.5, QUARTER);
    expect(present(w)).toBe(false);
  });

  it('the 1 s does not start again while vel.z comes and goes on the ground', () => {
    const w = world();
    w.som.missileEnvironmentSweep = (from, to) => (to.z < from.z ? { t: 0, normal: { x: 0, y: 0, z: 1 } } : null);
    arc(w);
    hit(w, 0, ARC_IMPACT);
    w.step(1.4);
    expect(present(w)).toBe(false);
  });
});

describe('a projectile\'s glow light', () => {
  /** The real adopter over the real list, into a target that keeps which handles are lit. */
  function glow(w: World) {
    const lit = new Set<number>();
    const target: WeaponGlowTarget = { setGlow: (h, def) => { if (def) lit.add(h); else lit.delete(h); return true; } };
    const feed: WeaponGlowFeed = { forEachHeldCopy: () => {}, handleOf: () => 21 };
    const record = createGlowRecord();
    record.weaponGain = 0.8;
    const adopter = new WeaponGlowAdopter({ ownItemUiEffects: () => undefined, objectOf: () => undefined, liveProjectiles: () => w.som.liveProjectileObjects() }, record);
    let n = 0;
    return { lit: (): number => { w.step(FRAME); adopter.frame(target, feed, ++n); return lit.size; } };
  }

  it('is lit in flight, out on the frame after the impact state, and back if NoDraw is cleared; the switch does not matter', () => {
    for (const on of [true, false]) {
      const w = world({ on });
      w.som.createObject(boltData({ uiEffects: UI_EFFECTS_FIRE }));
      const g = glow(w);
      expect(g.lit()).toBe(1);
      hit(w);
      expect(g.lit()).toBe(0);
      w.messages.onSetState!({ guid: BOLT, physicsState: BOLT_STATE, instanceSequence: 5, stateSequence: 2 });
      expect(g.lit()).toBe(1);
    }
  });
});

describe('a dropped projectile', () => {
  const dropped = (): World => {
    const w = hitBolt();
    w.step(1.5);
    w.seen.length = 0;
    expect(present(w)).toBe(false);
    return w;
  };

  it('every late message is applied to nothing: none queued, none handled, no revive', () => {
    const w = dropped();
    w.som.createObject(boltData({ guid: 0x70000002 })); // the holder the last ParentEvent names is known
    w.seen.length = 0;
    everyMessage(w, BOLT);
    expect(w.queue.size).toBe(0);
    expect(w.seen).toEqual([]);
    everyMessage(w, 0x80009999); // control: the same messages for an unknown guid queue
    expect(w.queue.size).toBe(8);
  });

  it('a late play-script or sound queues nothing', () => {
    const w = dropped();
    const r = playScriptTypeInOrder(w.queue, w.sink, BOLT, 4, 1, 0);
    expect(r).toMatchObject({ played: false });
    w.queue.inOrder(BOLT, () => ({ played: false, reason: 'no-object' }), 0);
    expect(w.queue.size).toBe(0);
    expect(playScriptTypeInOrder(w.queue, w.sink, 0x80009999, 4, 1, 0)).toEqual({ queued: true }); // control
  });

  it('the late server delete queues nothing, still runs its handler, and ends the memory', () => {
    const w = dropped();
    w.messages.onObjectDelete!({ guid: BOLT, instanceSequence: 5 });
    expect(w.seen).toEqual(['delete']);
    expect(w.queue.size).toBe(0);
    expect(w.deleted).toEqual([BOLT]);
    expect(w.som.droppedMissiles.remembered).toBe(0);
  });

  it('a new CreateObject for the guid makes the object, and its messages apply again', () => {
    const w = dropped();
    w.som.createObject(boltData());
    expect(present(w)).toBe(true);
    expect(w.som.droppedMissiles.remembered).toBe(0);
    w.messages.onSetState!({ guid: BOLT, physicsState: IMPACT_STATE, instanceSequence: 5, stateSequence: 9 });
    expect(w.seen).toEqual(['state']);
  });

  it('a message for a newer instance still waits for its CreateObject', () => {
    const w = dropped();
    w.messages.onSetState!({ guid: BOLT, physicsState: IMPACT_STATE, instanceSequence: 6, stateSequence: 9 });
    w.messages.onObjectDelete!({ guid: BOLT, instanceSequence: 6 });
    expect(w.queue.size).toBe(2);
    expect(w.seen).not.toContain('state');
    w.som.createObject(boltData({}, 6));
    w.queue.replayFor(BOLT, 0);
    expect(w.seen.slice(-2)).toEqual(['state', 'delete']);
  });

  it('is forgotten after 60 s', () => {
    const w = dropped();
    w.step(DROPPED_REMEMBER_S - 2);
    expect(w.som.droppedMissiles.remembered).toBe(1);
    w.step(3);
    expect(w.som.droppedMissiles.remembered).toBe(0);
    everyMessage(w, BOLT);
    expect(w.queue.size).toBeGreaterThan(0);
  });

  it('is forgotten on clear()', () => {
    const w = dropped();
    w.som.clear();
    expect(w.som.droppedMissiles.remembered).toBe(0);
  });
});

describe('the switch', () => {
  it('off: nothing is dropped and the server delete removes it as before', () => {
    const w = hitBolt({ on: false });
    w.step(4.5);
    expect(present(w)).toBe(true);
    w.messages.onObjectDelete!({ guid: BOLT, instanceSequence: 5 });
    expect(present(w)).toBe(false);
    expect([w.som.droppedMissiles.drops, w.som.droppedMissiles.remembered, w.queue.size]).toEqual([0, 0, 0]);
  });

  it('turned off live: no further drops, and what was dropped stays remembered', () => {
    const w = hitBolt();
    w.step(1.5);
    expect(installSpentMissiles(w.som, false)).toBe(false);
    w.messages.onVectorUpdate!(vector());
    expect([w.queue.size, w.som.droppedMissiles.remembered]).toEqual([0, 1]);
    w.som.createObject(boltData());
    hit(w);
    w.step(3);
    expect(present(w)).toBe(true);
  });
});
