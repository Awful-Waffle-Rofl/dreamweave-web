/**
 * BUG.self-heritage-effects (Levistras, 2026-10-21) — "Shadow/Undead player
 * characters' smoke bodies/flaming heads don't show to yourself, only others."
 *
 * Those effects are the heritage Setup's DefaultScript (portal.dat: Undead
 * male 0x02001A0E → 0x33001280, five CreateParticle hooks on part 16;
 * Umbraen 0x0200196F → 0x33001256; Penumbraen 0x0200196E → 0x33001255;
 * Empyrean 0x02001A16 → 0x33001285). Retail plays it for EVERY object,
 * ours included: CPartArray::SetSetupID → CPhysicsObj::InitDefaults
 * @ 005139d0 → play_script_internal. ACE sends nothing for them ("Shadow
 * crown and Undead flames are handled by client", Player_Character.cs
 * FinishBarber).
 *
 * Our client builds the local player's model apart from
 * ServerObjectManager (createObject returns null for our guid), and that
 * path never played the Setup DefaultScript that onObjectCreated plays for
 * other objects. Both paths now go through world/LocalPlayerObject's
 * initSetupDefaults; these tests build our character and another player
 * from the same CreateObject data and require the same emitters on both.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { LocalPlayerDefaults, fileSelfParts, initLocalPlayerObject, type SetupDefaultsDeps } from '../packages/renderer/src/world/LocalPlayerObject.js';
import { fakeSetup } from './_harness/somFixture.js';
import { playCreationDefaultScript } from '../packages/renderer/src/effects/PlayScriptResolve.js';
import { AnimationHookType } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import { PhysicsScript, SetupModel, CharacterGenerator, type DatDatabase } from '../packages/dat-parser/src/index.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';

const SELF = 0x50000001;
const OTHER = 0x50000002;

function playerCreate(guid: number, setupId: number, over: Record<string, unknown> = {}) {
  return {
    guid, name: guid === SELF ? 'Me' : 'Them', weenieClassId: 1, itemType: 0x10, setupId,
    position: { landblock: 0xA9B40021, x: 10, y: 10, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 },
    motionTableId: 0, iconId: 0, physicsState: 0, objectDescFlags: 0x8, radarColor: 0, radarBehavior: 0,
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], containerId: 0,
    wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, validLocations: 0, stackSize: 0,
    maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 0, velocityX: 0, velocityY: 0,
    velocityZ: 0, soundTableId: 0x20000001, objScale: 1, translucency: 0, defaultScript: 0,
    defaultScriptIntensity: 0, iconOverlayId: 0, iconUnderlayId: 0,
    ...over,
  };
}

interface Loaders {
  setup(id: number): { defaultScript: number; lights: Map<number, unknown>; cylSpheres: unknown[]; spheres: unknown[]; radius: number; height: number } | null;
  script(id: number): PhysicsScript | null;
}

/**
 * main.ts's wiring: the real ServerObjectManager (other objects), the real
 * PhysicsScriptPlayer, and the InitDefaults deps both paths share. Counts
 * the emitters each anchor's scripts create.
 */
function rig(load: Loaders) {
  const scene = new THREE.Scene();
  const smr = {
    createSetupMeshWithOverrides: () => new THREE.Group(),
    loadSetupModel: (id: number) => { const su = load.setup(id); return su ? { ...fakeSetup(1), ...su } : su; },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const som = new ServerObjectManager(smr as any, { loadPaletteColors: () => null } as any);
  som.setPlayerGuid(SELF);
  let spawned = 0;
  const player = new PhysicsScriptPlayer({
    spellEffects: {
      spawnParticleEffect: () => { spawned++; return { handle: new THREE.Object3D(), stop() {}, isDone: false, isDisposed: false }; },
      removeParticleSystem: () => {},
    } as never,
    soundPlayer: { playPositionalSound: async () => {} } as never,
    loadEmitterInfo: (id: number) => ({ id, hwGfxObjId: 0x01000001, lifespan: 1, lifespanRand: 0, totalSeconds: 0, totalParticles: 0 } as never),
    getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
  });
  const deps: SetupDefaultsDeps = {
    setupDefaultScript: (id) => load.setup(id)?.defaultScript,
    loadScript: (id) => load.script(id),
    play: (script, anchor) => player.play(script, anchor),
  };
  som.onObjectCreated = (obj) => { if (obj.record?.geometry) playCreationDefaultScript(obj.record, deps.setupDefaultScript(obj.setupId), deps.loadScript, deps.play); };
  /** Emitters created by building `build`'s object. */
  const emittersOf = (build: () => void): number => { const before = spawned; build(); return spawned - before; };
  const selfDefaults = new LocalPlayerDefaults(() => deps);
  /**
   * Our own CreateObject, as main.ts takes it: ServerObjectManager leaves it
   * alone, the objectCreate handler builds the model (built), the frame
   * loop positions it (placed).
   */
  const buildSelf = (setupId: number, over: Record<string, unknown> = {}): ObjectRecord => {
    const data = playerCreate(SELF, setupId, over);
    expect(som.createObject(data as never)).toBeNull();
    const rec = new ObjectRecord();
    const anchor = new THREE.Object3D(); // the script anchor main.ts makes (a childless node linked to the self record)
    scene.add(anchor);
    initLocalPlayerObject(anchor, data as never, rec);
    selfDefaults.built(rec, setupId);
    rec.pos[0] = 10; rec.pos[2] = 10;
    selfDefaults.placed();
    return rec;
  };
  const buildOther = (setupId: number) => som.createObject(playerCreate(OTHER, setupId) as never)!;
  return { som, scene, player, emittersOf, buildSelf, buildOther, selfDefaults, deps };
}

/** A heritage-like DefaultScript: endless emitters on the head (part 16) and body. */
function smokeScript(id: number, emitters: number): PhysicsScript {
  const s = new PhysicsScript();
  s.id = id;
  for (let i = 0; i < emitters; i++) {
    s.steps.push({ startTime: 0, hook: { hookType: AnimationHookType.CreateParticle, direction: 0, emitterInfoId: 0x320009CF + i, partIndex: i === emitters - 1 ? 0 : 16, offset: { origin: { x: 0, y: 0, z: 0 } }, emitterId: 0 } as never });
  }
  return s;
}

describe('BUG.self-heritage-effects — our own character plays its Setup DefaultScript (no DATs)', () => {
  const SCRIPTED = 0x0200196F;
  const PLAIN = 0x02000001;
  const fake: Loaders = {
    setup: (id) => ({ defaultScript: id === SCRIPTED ? 0x33001256 : 0, lights: new Map(), cylSpheres: [], spheres: [], radius: 0.5, height: 1.8 }),
    script: (id) => (id === 0x33001256 ? smokeScript(id, 5) : null),
  };

  it('self and another player built from the same CreateObject get the same emitters', () => {
    const r = rig(fake);
    const selfEmitters = r.emittersOf(() => { r.buildSelf(SCRIPTED); });
    const otherEmitters = r.emittersOf(() => { r.buildOther(SCRIPTED); });
    expect(otherEmitters).toBe(5);
    expect(selfEmitters).toBe(otherEmitters);
  });

  it('our script starts once the frame loop has placed the model, once per built model', () => {
    const r = rig(fake);
    const rec = new ObjectRecord();
    const anchor = new THREE.Object3D();
    r.scene.add(anchor);
    initLocalPlayerObject(anchor, playerCreate(SELF, SCRIPTED) as never, rec);
    expect(r.emittersOf(() => r.selfDefaults.built(rec, SCRIPTED))).toBe(0);
    expect(r.emittersOf(() => r.selfDefaults.placed())).toBe(5);
    expect(r.emittersOf(() => r.selfDefaults.placed())).toBe(0); // every later frame
    // A re-sent own CreateObject makes a new object: it plays again.
    r.selfDefaults.built(rec, SCRIPTED);
    expect(r.emittersOf(() => r.selfDefaults.placed())).toBe(5);
    // A session that ends before the player is placed plays nothing.
    r.selfDefaults.built(rec, SCRIPTED);
    r.selfDefaults.reset();
    expect(r.emittersOf(() => r.selfDefaults.placed())).toBe(0);
    // Nothing built yet: nothing to play.
    expect(r.emittersOf(() => r.selfDefaults.placed())).toBe(0);
  });

  it('a Setup without a DefaultScript (every human, every era) plays nothing on either', () => {
    const r = rig(fake);
    expect(r.emittersOf(() => r.buildSelf(PLAIN))).toBe(0);
    expect(r.emittersOf(() => r.buildOther(PLAIN))).toBe(0);
  });

  it('the rest of our object is made as before: never degraded, ObjScale (on its record)', () => {
    const r = rig(fake);
    const plain = r.buildSelf(PLAIN);
    expect(plain.noDegrade).toBe(true);
    expect(plain.objScale).toBe(1);
    const big = r.buildSelf(PLAIN, { objScale: 1.5, soundTableId: 0 });
    expect(big.objScale).toBe(1.5);
  });
});

/** Every CharGen heritage/sex Setup (plus hair-style alternates) of a portal DAT. */
function chargenSetups(db: DatDatabase): Map<number, string> {
  const cg = new CharacterGenerator(db.getReader(0x0E000002));
  const out = new Map<number, string>();
  for (const h of cg.heritageGroups.values()) {
    for (const s of h.genders.values()) {
      out.set(s.setupId, h.name);
      for (const hs of s.hairStyleList) if (hs.alternateSetup) out.set(hs.alternateSetup, h.name);
    }
  }
  return out;
}

function datLoaders(db: DatDatabase): Loaders {
  return {
    setup: (id) => { try { return new SetupModel(db.getReader(id)) as never; } catch { return null; } },
    script: (id) => { try { return PhysicsScript.read(db.getReader(id)); } catch { return null; } },
  };
}

describe.skipIf(!existsSync(DAT_PATHS.portal))('BUG.self-heritage-effects — real heritage Setups (end of retail portal.dat)', () => {
  let db: DatDatabase;
  let setups: Map<number, string>;
  beforeAll(() => { db = openDat(DAT_PATHS.portal); setups = chargenSetups(db); });

  it('Undead, Umbraen, Penumbraen and Empyrean draw their DefaultScript emitters on our own character as on others', () => {
    const r = rig(datLoaders(db));
    const scripted = new Set<string>();
    for (const [setupId, heritage] of setups) {
      const other = r.emittersOf(() => r.buildOther(setupId));
      const self = r.emittersOf(() => r.buildSelf(setupId));
      expect(self, `${heritage} 0x${setupId.toString(16)}`).toBe(other);
      if (self > 0) scripted.add(heritage);
    }
    expect([...scripted].sort()).toEqual(['Empyrean', 'Penumbraen', 'Umbraen', 'Undead']);
  });

  it('the Undead male flaming skull: 0x02001A0E → 0x33001280, five emitters', () => {
    const r = rig(datLoaders(db));
    expect(new SetupModel(db.getReader(0x02001A0E)).defaultScript).toBe(0x33001280);
    expect(r.emittersOf(() => r.buildSelf(0x02001A0E))).toBe(5);
  });
});

const DM_PORTAL = 'dat-sets/classic-dereth-1.1/client_portal.dat';
const AC1999_PORTAL = 'dat-sets/ac1999-retail/portal.dat';

describe.skipIf(!existsSync(DM_PORTAL) || !existsSync(AC1999_PORTAL))('BUG.self-heritage-effects — other eras: self rendering unchanged', () => {
  let dm: DatDatabase;
  let ac1999: DatDatabase;
  beforeAll(() => { dm = openDat(DM_PORTAL); ac1999 = openDat(AC1999_PORTAL); });

  it('AC1999: the human Setups have no DefaultScript, so our character gets no emitters (as before)', () => {
    const r = rig(datLoaders(ac1999));
    for (const id of [0x02000001, 0x0200004E]) {
      expect(new SetupModel(ac1999.getReader(id)).defaultScript).toBe(0);
      expect(r.emittersOf(() => r.buildSelf(id))).toBe(0);
    }
  });

  it('Dark Majesty: the classic human Setups play nothing; any heritage its DAT carries matches others', () => {
    const r = rig(datLoaders(dm));
    for (const id of [0x02000001, 0x0200004E]) expect(r.emittersOf(() => r.buildSelf(id))).toBe(0);
    for (const id of chargenSetups(dm).keys()) {
      expect(r.emittersOf(() => r.buildSelf(id))).toBe(r.emittersOf(() => r.buildOther(id)));
    }
  });
});

describe('C1b-3e-3 - the self record holds the player\'s parts exactly while the own object is made (what the feed, the own find and the viewer light read as "the player exists")', () => {
  const id = { origin: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } };
  /** A Setup with `n` parts at the Resting placement (a SetupPartsSource: parts, placement frames and nothing else the resolution reads). */
  const setup = (n: number) => ({
    parts: Array.from({ length: n }, (_, i) => 0x01000000 + i), parentIndex: [] as number[], defaultScale: [] as never[],
    placementFrames: new Map([[0x65, { frames: Array.from({ length: n }, () => id) }]]), holdingLocations: new Map(), connectionPoints: new Map(),
  });
  it('fileSelfParts files every Setup part on the self record (partCount > 0, the slots live) and clearParts (session end) takes them off', () => {
    const rec = new ObjectRecord();
    expect(rec.partCount).toBe(0); // before the own object is made: no player
    expect(fileSelfParts(rec, setup(5) as never, 0x65)).toBe(5);
    expect(rec.partCount).toBe(5);
    for (let i = 0; i < 5; i++) expect(rec.partLive[i]).toBe(1);
    initLocalPlayerObject(new THREE.Object3D(), { name: 'Self', setupId: 0x02000001, objScale: 1.25 }, rec);
    expect(rec.objScale).toBe(1.25); // the ObjScale readers (step-down height, step sequence) take from the record
    expect(rec.partCount).toBe(5); // making the object does not unfile its parts
    rec.clearParts();
    expect(rec.partCount).toBe(0);
  });
  it('filing again (a re-sent own CreateObject) resets the slots: a script value left on a part does not survive', () => {
    const rec = new ObjectRecord();
    fileSelfParts(rec, setup(3) as never, 0x65);
    rec.setPart(1, 400000, false, 0.5, NaN);
    rec.liveTranslucency = 0.4; // the object's own fade a script left
    rec.translucencyOriginal = 0.3; // the floor an earlier object left (#679)
    expect(fileSelfParts(rec, setup(3) as never, 0x65)).toBe(3);
    expect(Number.isNaN(rec.liveTranslucency)).toBe(true);
    expect(rec.translucencyOriginal).toBe(0);
    expect(rec.translucencyQ[1]).toBe(0);
    expect(Number.isNaN(rec.luminous[1])).toBe(true);
  });
  it('a Setup with no parts files nothing (the player is not built)', () => {
    const rec = new ObjectRecord();
    expect(fileSelfParts(rec, setup(0) as never, 0x65)).toBe(0);
    expect(rec.partCount).toBe(0);
  });
});
