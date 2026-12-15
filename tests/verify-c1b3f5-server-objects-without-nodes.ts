/**
 * C1b-3f-5 - a server object has no scene node. The pins here are for what the record and the layers around it now do in the mesh's place, each read from what the runtime
 * receives (the record's slots, the emitter source's answers, the player's counters), none from the data that configures it:
 *
 *   - a Cloaked object's parts keep what they show when its translucency is written (the check that read the mesh's userData now reads the object's PhysicsState),
 *     at create, on the server's value, and on a script's fade through the player's `isCloaked` dep;
 *   - the cell an emitter on the object sorts by (`inCell`, `emitterCell`, "not a land cell") comes from the record: from createObject / updateInteriorVisibility into the
 *     emitter frame source; a node-owned anchor (the player's model, a static) still reads its node;
 *   - a script, an emitter and a pending CallPES anchored on the object's record run without a node, count as attached while the record has parts, and detach with it;
 *   - which of a Setup's parts are live on the record follows the renderer's answer (`?elideparts=`), an ObjDesc part change re-lives the slots and the others keep their state;
 *   - the record's `drawn` is what the flood cull, the NoDraw / Hidden state and `applyVisibility` write.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PhysicsState } from '@ac/shared';
import { makeSom, fakeSetup } from './_harness/somFixture.js';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { makeRecordEmitterFrameSource, NO_PART } from '../packages/renderer/src/effects/RecordEmitterFrame.js';
import { CELL_LIGHTING_KEY } from '../packages/renderer/src/models/RetailLighting.js';
import { AnimationHookType } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { dropHeldRecordsOf, fileHeldCopy } from '../packages/renderer/src/models/HeldRecords.js';
import { nametagDegrade } from '../packages/renderer/src/scene/NametagHeight.js';
import { setElidePartsOverride } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';

const LAND = 0xA9B40021, ROOM = 0x01D90108;

function create(guid: number, over: Record<string, unknown> = {}): never {
  return {
    guid, name: `obj${guid & 0xff}`, weenieClassId: 1, itemType: 0x10,
    position: { landblock: LAND, x: 10, y: 20, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 },
    setupId: 0x02000123, motionTableId: 0, iconId: 0, physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], containerId: 0, wielderId: 0,
    currentWieldedLocation: 0, parentLocation: 0, validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0,
    uiEffects: 0, usable: 0, useRadius: 0.6, velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0, objScale: 1,
    translucency: 0, defaultScript: 0, defaultScriptIntensity: 1, iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0,
    ...over,
  } as never;
}

function makePlayer(som: ReturnType<typeof makeSom>['som']) {
  const system = { handle: {}, isDone: false, isDisposed: false, stop() {}, rebindParent() {} };
  const player = new PhysicsScriptPlayer({
    spellEffects: { spawnParticleEffect: () => system, removeParticleSystem: () => {} },
    soundPlayer: { playPositionalSound: () => Promise.resolve() },
    loadEmitterInfo: () => ({ hwGfxObjId: 0x01000001, totalSeconds: 0, totalParticles: 0, lifespan: 1, lifespanRand: 0 }),
    getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
    isCloaked: (anchor: ObjectRecord) => { const o = som.objectForRecord(anchor); return o !== undefined && som.isCloaked(o); },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  return { player, system };
}

describe('a Cloaked server object keeps its parts as they are when its translucency is written (CPhysicsPart::SetTranslucency @ 0050e670)', () => {
  it('at create: the object\'s own value and floor are written, no part is', () => {
    const { som } = makeSom({ numParts: 2 });
    const plain = som.createObject(create(0x80000a01, { translucency: 0.4 }))!.record!;
    expect([plain.liveTranslucency, plain.translucencyQ[0], plain.translucencyQ[1]]).toEqual([0.4, 400000, 400000]); // the control: an ordinary object fades every part
    const cloaked = som.createObject(create(0x80000a02, { translucency: 0.4, physicsState: PhysicsState.Cloaked }))!.record!;
    expect(cloaked.translucencyOriginal).toBeCloseTo(0.4, 6);
    expect(cloaked.liveTranslucency).toBeCloseTo(0.4, 6);
    expect([cloaked.translucencyQ[0], cloaked.translucencyQ[1]]).toEqual([0, 0]); // the parts are left as they are
  });

  it('on the server\'s value: the control fades, the cloaked object does not', () => {
    const { som } = makeSom({ numParts: 2 });
    const a = som.createObject(create(0x80000a03))!, b = som.createObject(create(0x80000a04, { physicsState: PhysicsState.Cloaked }))!;
    som.setServerTranslucency(a.guid, 0.6);
    som.setServerTranslucency(b.guid, 0.6);
    expect(a.record!.translucencyQ[0]).toBe(600000);
    expect(b.record!.translucencyQ[0]).toBe(0);
    expect(b.record!.translucencyOriginal).toBeCloseTo(0.6, 6);
  });

  it('on a script\'s fade: the player asks the object\'s state through its isCloaked dep', () => {
    const { som } = makeSom({ numParts: 2 });
    const { player } = makePlayer(som);
    const a = som.createObject(create(0x80000a05))!, b = som.createObject(create(0x80000a06, { physicsState: PhysicsState.Cloaked }))!;
    const fade = { id: 0x33000900, steps: [{ startTime: 0, hook: { hookType: AnimationHookType.Transparent, direction: 0, start: 0.5, end: 0.5, time: 0 } }] } as never;
    player.play(fade, a.record!);
    player.play(fade, b.record!);
    player.update(0.1);
    expect([a.record!.liveTranslucency, a.record!.translucencyQ[0]]).toEqual([0.5, 500000]);
    expect(b.record!.liveTranslucency).toBe(0.5); // the root value is written either way
    expect(b.record!.translucencyQ[0]).toBe(0); // the part is not
  });
});

describe('the cell an object\'s emitters sort by is its record\'s, and reaches the emitter frame source', () => {
  it('createObject into a land cell: not in a cell, a land cell; into an env cell: in a cell, and updateInteriorVisibility files the cell the emitters sort by', () => {
    const { som } = makeSom({ numParts: 1 });
    const outside = som.createObject(create(0x80000b01))!;
    const inside = som.createObject(create(0x80000b02, { position: { landblock: ROOM, x: 10, y: 20, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 } }))!;
    som.updateInteriorVisibility(() => true);
    const out = makeRecordEmitterFrameSource(undefined, outside.record!, { x: 0, y: 0, z: 0 }, NO_PART);
    const inn = makeRecordEmitterFrameSource(undefined, inside.record!, { x: 0, y: 0, z: 0 }, NO_PART);
    expect([out.inCell!(), out.inLandCell!()]).toEqual([false, true]);
    expect(out.ownerCell!()).toBe(LAND);
    expect([inn.inCell!(), inn.inLandCell!()]).toEqual([true, false]);
    expect(inn.ownerCell!()).toBe(ROOM);
  });

  it('a projectile\'s emitters sort by no cell (its flight owns its place)', () => {
    const { som } = makeSom({ numParts: 1 });
    const m = som.createObject(create(0x80000b03, { physicsState: PhysicsState.Missile, velocityX: 5 }))!;
    som.updateInteriorVisibility(() => true);
    expect(makeRecordEmitterFrameSource(undefined, m.record!, { x: 0, y: 0, z: 0 }, NO_PART).ownerCell!()).toBe(0);
  });

  it('an owner that has a node (the player\'s model, a static) still reads its node\'s flags, not the record\'s', () => {
    const rec = new ObjectRecord();
    rec.inCell = false; rec.emitterCell = 0;
    const node = { userData: { [CELL_LIGHTING_KEY]: true, emitterCellId: ROOM }, parent: null };
    const src = makeRecordEmitterFrameSource(node, rec, { x: 0, y: 0, z: 0 }, NO_PART);
    expect(src.inCell!()).toBe(true);
    expect(src.ownerCell!()).toBe(ROOM);
  });
});

describe('what runs on a node-less server object', () => {
  const emit = (partIndex: number) => ({ startTime: 0, hook: { hookType: AnimationHookType.CreateParticle, direction: 0, emitterInfoId: 0x32000001, partIndex, offset: { origin: { x: 0, y: 0, z: 0 } }, emitterId: 7 } });

  it('an emitter on the object\'s record is created, and the object counts as attached while its record has parts and detached when it has none', () => {
    const { som } = makeSom({ numParts: 2 });
    const { player, system } = makePlayer(som);
    const o = som.createObject(create(0x80000c01))!;
    player.play({ id: 0x33000901, steps: [emit(0xFFFFFFFF)] } as never, o.record!);
    expect(player.emittersFor(o.record!).get(7)).toBe(system);
    expect(player.detachedAnchorCount()).toBe(0);
    o.record!.geometry = false; // the object lost its parts: an emitter with nothing to ride is detached
    expect(player.detachedAnchorCount()).toBe(1);
    o.record!.geometry = true;
    player.stopForAnchor(o.record!);
    expect(player.detachedAnchorCount()).toBe(0);
  });

  it('a part emitter rides the record\'s part frame (the record is the anchor, no node)', () => {
    const { som } = makeSom({ numParts: 2 });
    const { player } = makePlayer(som);
    const o = som.createObject(create(0x80000c02))!;
    player.play({ id: 0x33000902, steps: [emit(1)] } as never, o.record!);
    expect(o.record!.wantPartFrames).toBeGreaterThan(0); // the host is asked to write the part frames the emitter follows
  });
});

describe('which parts are live on the record follows the renderer\'s answer', () => {
  function rig() {
    const asked: Array<{ partChanges: Map<number, number> | undefined; elide: boolean }> = [];
    // The renderer elides part 0 unless an ObjDesc swaps it for a drawn GfxObj (the effective GfxObj decides).
    const { som } = makeSom({
      numParts: 3, smr: {
        livePartIndices: (_s: number, _p: number, pc: Map<number, number> | undefined, elide: boolean) => { asked.push({ partChanges: pc, elide }); return elide && !pc?.has(0) ? [1, 2] : [0, 1, 2]; },
      },
    });
    return { som, asked };
  }

  it('an elided part is not live, an ObjDesc that swaps it makes it live, and the other slots keep what a script left on them', async () => {
    const { setElidePartsOverride } = await import('../packages/renderer/src/dreamweave/perf/perfSwitch.js');
    setElidePartsOverride(true);
    try {
      const { som, asked } = rig();
      const o = som.createObject(create(0x80000d01))!;
      const rec = o.record!;
      expect([rec.partLive[0], rec.partLive[1], rec.partLive[2]]).toEqual([0, 1, 1]);
      expect(asked[0].elide).toBe(true);
      rec.translucencyQ[2] = 250000; // what a script left on part 2
      som.updateAppearance({ guid: o.guid, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [{ partIndex: 0, partId: 0x01000555 }], instanceSequence: 0, visualDescSequence: 1 } as never);
      expect([rec.partLive[0], rec.partLive[1], rec.partLive[2]]).toEqual([1, 1, 1]);
      expect(asked[1].partChanges?.get(0)).toBe(0x01000555);
      expect(rec.translucencyQ[2]).toBe(250000);
      som.updateAppearance({ guid: o.guid, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], instanceSequence: 0, visualDescSequence: 2 } as never);
      expect([rec.partLive[0], rec.partLive[1], rec.partLive[2]]).toEqual([0, 1, 1]); // swapped back: the placeholder is dormant again
      expect(rec.translucencyQ[2]).toBe(250000);
    } finally { setElidePartsOverride(null); }
  });

  it('SetupModelRenderer.livePartIndices: never-drawn parts are out, an anchored part (a holding location) stays, a swapped GfxObj is judged by what it becomes', () => {
    const NEVER = 0x010001EC;
    const setup = { ...fakeSetup(4), parts: [NEVER, 0x01000002, NEVER, 0x01000004], holdingLocations: new Map([[1, { partId: 2 }]]), connectionPoints: new Map() };
    const self = {
      loadSetupModel: () => setup,
      degradeLod: { neverDrawn: (id: number) => id === NEVER, chainFor: () => null },
    };
    const live = (pc: Map<number, number> | undefined, elide: boolean): number[] | null => SetupModelRenderer.prototype.livePartIndices.call(self as never, 0x02000001, 0, pc, elide);
    expect(live(undefined, false)).toEqual([0, 1, 2, 3]);
    expect(live(undefined, true)).toEqual([1, 2, 3]); // part 0 dormant, part 2 anchored by the holding location
    expect(live(new Map([[0, 0x01000999]]), true)).toEqual([0, 1, 2, 3]); // part 0 is a drawn part now
    expect(live(new Map([[1, NEVER]]), true)).toEqual([2, 3]); // part 1 became a placeholder
  });
});

describe('applyVisibility writes the record\'s drawn state', () => {
  it('NoDraw and a cell cull take the object out of the draw, and the cull ends with the cell back', () => {
    const { som } = makeSom({ numParts: 1 });
    const o = som.createObject(create(0x80000e01))!;
    expect(o.record!.drawn).toBe(true);
    som.setPhysicsState(o.guid, PhysicsState.NoDraw);
    expect(o.record!.drawn).toBe(false);
    som.setPhysicsState(o.guid, 0);
    expect(o.record!.drawn).toBe(true);
    // a Hidden-only object is drawn (frozen)
    som.setPhysicsState(o.guid, PhysicsState.Hidden);
    expect(o.record!.drawn).toBe(true);
    expect(o.record!.hidden).toBe(true);
  });

  it('a Setup that has no parts is not drawn and not hidden, whatever its state says', () => {
    const { som } = makeSom({ setup: { ...fakeSetup(1), parts: [] } });
    const o = som.createObject(create(0x80000e02))!;
    expect(o.record!.geometry).toBe(false);
    expect(o.record!.drawn).toBe(false);
  });
});

describe('?elideparts= reaches a server object\'s record, and the nametag height follows the same switch', () => {
  function elideRig() {
    let asked = 0;
    const { som } = makeSom({ numParts: 3, smr: { livePartIndices: () => { asked++; return [1, 2]; } } });
    return { som, asked: () => asked };
  }

  it('switch on: the renderer is asked and the elided slot is not live; switch off (?elideparts=0): the renderer is not asked and every placement part is live', () => {
    try {
      setElidePartsOverride(true);
      const on = elideRig();
      const a = on.som.createObject(create(0x80000f01))!;
      expect(on.asked()).toBe(1);
      expect([a.record!.partLive[0], a.record!.partLive[1], a.record!.partLive[2]]).toEqual([0, 1, 1]);
      setElidePartsOverride(false);
      const off = elideRig();
      const b = off.som.createObject(create(0x80000f02))!;
      expect(off.asked()).toBe(0);
      expect([b.record!.partLive[0], b.record!.partLive[1], b.record!.partLive[2]]).toEqual([1, 1, 1]);
    } finally { setElidePartsOverride(null); }
  });

  it('nametagDegrade with no switch argument reads perfSwitch.elidePartsOn at each answer (main.ts passes none)', () => {
    const base = { chainFor: () => null, neverDrawn: (id: number) => id === 7 } as never;
    try {
      const d = nametagDegrade(base);
      setElidePartsOverride(true);
      expect(d.neverDrawn!(7)).toBe(true);
      setElidePartsOverride(false);
      expect(d.neverDrawn!(7)).toBe(false); // elision off: the world draws the placeholder, so the height counts it
      setElidePartsOverride(true);
      expect(d.neverDrawn!(7)).toBe(true);
    } finally { setElidePartsOverride(null); }
  });
});

describe('a Setup whose every part is elided under ?elideparts= is still an object with a model (review of #688, F1)', () => {
  it('creation: geometry, drawn and the creation hook hold with no live part (the node build made the group and recorded the parts dormant)', () => {
    setElidePartsOverride(true);
    try {
      const { som } = makeSom({ numParts: 3, smr: { livePartIndices: () => [] } });
      let created = 0;
      som.onObjectCreated = () => { created++; };
      const o = som.createObject(create(0x80001a01))!;
      const rec = o.record!;
      expect([rec.geometry, rec.drawn, created]).toEqual([true, true, 1]);
      expect([rec.partLive[0] ?? 0, rec.partLive[1] ?? 0, rec.partLive[2] ?? 0]).toEqual([0, 0, 0]);
      expect(som.geometryRecordOf(o.guid)).toBe(rec); // collision, targeting and reach ask this
    } finally { setElidePartsOverride(null); }
  });

  it('control: a Setup that is not resident (null) is still a partless object', () => {
    setElidePartsOverride(true);
    try {
      const { som } = makeSom({ numParts: 3, smr: { livePartIndices: () => null } });
      const rec = som.createObject(create(0x80001a02))!.record!;
      expect([rec.geometry, rec.drawn]).toEqual([false, false]);
    } finally { setElidePartsOverride(null); }
  });

  it('switch off: a Setup that has parts but no placement part still has its model', () => {
    setElidePartsOverride(false);
    try {
      const { som } = makeSom({ numParts: 3, smr: { livePartIndices: () => [0] } });
      const rec = som.createObject(create(0x80001a03))!.record!;
      expect(rec.geometry).toBe(true);
    } finally { setElidePartsOverride(null); }
  });
});

describe('the elision switch\'s page default reaches the object build (review of #688, F4)', () => {
  const NOW = (globalThis as { location?: unknown }).location;
  afterEach(() => { vi.resetModules(); if (NOW === undefined) delete (globalThis as { location?: unknown }).location; else (globalThis as { location?: unknown }).location = NOW; });

  /** A fresh module graph on a page with `search`, in the DreamWeave edition, no override: what the renderer is asked when an object is created. */
  async function askedOnPage(search: string): Promise<boolean[]> {
    vi.resetModules();
    (globalThis as { location?: unknown }).location = { search };
    const { setEdition } = await import('../packages/renderer/src/dreamweave/edition.js');
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const { makeSom: freshMakeSom } = await import('./_harness/somFixture.js');
    const asked: boolean[] = [];
    const { som } = freshMakeSom({ numParts: 3, smr: { livePartIndices: (_s: number, _p: number, _c: unknown, elide: boolean) => { asked.push(elide); return [0, 1]; } } });
    som.createObject(create(0x80001b01));
    return asked;
  }

  it('on by default in DreamWeave (the renderer is asked, elide true) and off with ?elideparts=0 (it is not asked)', async () => {
    expect(await askedOnPage('')).toEqual([true]);
    expect(await askedOnPage('?elideparts=0')).toEqual([]);
  });
});

describe('an appearance change never releases the held copies (C1b-3f-5: nothing is rebuilt, so there is no rebuild that can give no parts)', () => {
  const objdesc = (guid: number, seq: number) => ({ guid, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [{ partIndex: 0, partId: 0x01000999 }], instanceSequence: 0, visualDescSequence: seq } as never);

  for (const [label, live] of [['the Setup no longer resolves (no answer)', null], ['every part is elided (no live part)', [] as number[]]] as const) {
    it(`${label}: the record, its parts flag and its held copies stay`, () => {
      setElidePartsOverride(true);
      try {
        let answer: number[] | null = [0, 1, 2];
        const { som } = makeSom({ numParts: 3, smr: { livePartIndices: () => answer } });
        const holder = som.createObject(create(0x80001001))!;
        const rec = holder.record!, epoch = rec.epoch;
        const copy = fileHeldCopy(rec, 0x80001002, 3, 0, { setupId: 0x02000555, objScale: 1 });
        answer = live;
        som.updateAppearance(objdesc(holder.guid, 1));
        expect(holder.record).toBe(rec);
        expect(rec.epoch).toBe(epoch);
        expect(rec.geometry).toBe(true);
        expect(rec.held).toEqual([copy]); // a failed rebuild used to drop these (dropHeldRecordsOf via onMeshReplaced with no new mesh)
        expect(copy.heldGuid).toBe(0x80001002);
        // `[]` is "resident, every part elided": the slots are cleared (nothing live), not left live from before; null is "no answer": the slots stay
        expect([rec.partLive[0], rec.partLive[1], rec.partLive[2]]).toEqual(live === null ? [1, 1, 1] : [0, 0, 0]);
        dropHeldRecordsOf(rec);
      } finally { setElidePartsOverride(null); }
    });
  }

  it('control: deleting the holder is what releases its copies', () => {
    const { som } = makeSom({ numParts: 3 });
    const holder = som.createObject(create(0x80001003))!;
    const rec = holder.record!;
    fileHeldCopy(rec, 0x80001004, 3, 0, { setupId: 0x02000555, objScale: 1 });
    expect(rec.held.length).toBe(1);
    som.deleteObject(holder.guid);
    expect(rec.held.length).toBe(0);
  });
});

describe('the placement an object stands in is what its record\'s rest part frames are written from (setPlacementFrame has no node to re-pose any more)', () => {
  const frame = (x: number) => ({ origin: { x, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } });
  const setupWithPlacements = () => ({
    ...fakeSetup(2),
    placementFrames: new Map<number, { frames: unknown[] }>([[0x65, { frames: [frame(1), frame(2)] }], [0, { frames: [frame(10), frame(20)] }]]),
  });

  it('a Resting object writes the Resting frames; setPlacementFrame(0) makes the next write the Default frames; a change back returns to Resting', () => {
    const { som } = makeSom({ setup: setupWithPlacements(), numParts: 2 });
    const o = som.createObject(create(0x80001101))!;
    const rec = o.record!;
    rec.wantPartFrames = 1; // an emitter is on it: the record's part frames are written each step
    const partX = (i: number) => rec.partPos[i * 3]; // AC x lands at the record's x (applyPartTransforms: position (x, z, y))
    som.setPlacementFrame(o, 0x65); // a create without an AnimationFrame is built at Default (0); the server's frame is Resting
    som.updateAnimations(1 / 30);
    expect([partX(0), partX(1)]).toEqual([1, 2]);
    som.setPlacementFrame(o, 0);
    som.updateAnimations(1 / 30);
    expect([partX(0), partX(1)]).toEqual([10, 20]);
    som.setPlacementFrame(o, 0x65);
    som.updateAnimations(1 / 30);
    expect([partX(0), partX(1)]).toEqual([1, 2]);
  });
});
