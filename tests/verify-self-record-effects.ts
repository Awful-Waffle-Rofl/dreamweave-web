/**
 * C1b-3e-3: the local player's PhysicsScript fade, glow and dimming, on the SELF record.
 *
 * The player has no three model any more (its part nodes were what the script player wrote a part's translucency, luminosity and diffusion on). A script on the self record takes the
 * record path a held copy takes (`models/HeldCopyState`), with three differences this file pins:
 *  - the slots are the Setup's parts filed by `fileSelfParts`, so the first write finds them live (a held copy fills them on first write);
 *  - the object's own floor is 0 (the player's translucencyOriginal is the default), not the item's;
 *  - a Cloaked owner (`PhysicsScriptDeps.selfCloaked`: CPhysicsPart::SetTranslucency @ 0050e670 reads the owner's Cloaked bit) writes no part translucency, but the object's own value is still recorded.
 * And the place of a hook (a sound, an emitter's birth) is the record's pose, since there is no node to ask.
 * No three: the hooks are plain data.
 */
import { describe, expect, it } from 'vitest';
import { ObjectRecord, ObjectRecordStore } from '@ac/world-geom/records/objectRecord.js';
import { AnimationHookType } from '@ac/dat-parser';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { fileSelfParts } from '../packages/renderer/src/world/LocalPlayerObject.js';
import { linkPartRecord } from '../packages/renderer/src/models/PartRecordLink.js';

const PARTS = 5;
const id = { origin: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } };
const setup = {
  parts: Array.from({ length: PARTS }, (_, i) => 0x01000000 + i), parentIndex: [] as number[], defaultScale: [] as never[],
  placementFrames: new Map([[0x65, { frames: Array.from({ length: PARTS }, () => id) }]]), holdingLocations: new Map(), connectionPoints: new Map(),
};

function rig(opts: { cloaked?: () => boolean } = {}) {
  const store = new ObjectRecordStore();
  const self = store.self;
  fileSelfParts(self, setup as never, 0x65);
  const sounds: Array<{ x: number; y: number; z: number }> = [];
  const player = new PhysicsScriptPlayer({
    spellEffects: {} as never,
    soundPlayer: { playPositionalSound: async (_id: number, pos: { x: number; y: number; z: number }) => { sounds.push({ x: pos.x, y: pos.y, z: pos.z }); } } as never,
    loadEmitterInfo: () => null, getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
    selfCloaked: opts.cloaked,
  });
  return { store, self, player, sounds };
}

function scriptOf(steps: ReadonlyArray<{ startTime: number; hook: Record<string, unknown> }>) {
  return {
    id: 0x33000001,
    steps: steps.map((s) => ({ startTime: s.startTime, hook: { ...s.hook, hookType: (AnimationHookType as unknown as Record<string, number>)[s.hook.type as string], direction: 0 } })),
  } as never;
}

describe('a script on the self record writes the record\'s part slots (the feed reads them)', () => {
  it('a part fade lands on that part only, in millionths', () => {
    const { self, player } = rig();
    player.play(scriptOf([{ startTime: 0, hook: { type: 'TransparentPart', part: 2, start: 0.5, end: 0.5, time: 0 } }]), self);
    player.update(0.01);
    expect(self.translucencyQ[2]).toBe(500000);
    for (const p of [0, 1, 3, 4]) expect(self.translucencyQ[p]).toBe(0);
    expect(self.partCount).toBe(PARTS);
  });

  it('an object fade is recorded and given to every part; a part at 1 gets the no-draw bit', () => {
    const { self, player } = rig();
    player.play(scriptOf([{ startTime: 0, hook: { type: 'Transparent', start: 0.25, end: 0.25, time: 0 } }]), self);
    player.update(0.01);
    expect(self.liveTranslucency).toBeCloseTo(0.25, 6);
    for (let p = 0; p < PARTS; p++) expect(self.translucencyQ[p]).toBe(250000);
    player.play(scriptOf([{ startTime: 0, hook: { type: 'TransparentPart', part: 1, start: 1, end: 1, time: 0 } }]), self);
    player.update(0.01);
    expect(self.partHidden[1]).toBe(1);
    expect(self.partHidden[0]).toBe(0);
  });

  it('the object\'s own floor is the record\'s translucencyOriginal: a fade below it is clamped up to it (CPhysicsObj::SetTranslucencyInternal @ 0050f960)', () => {
    const { self, player } = rig();
    self.translucencyOriginal = 0.4;
    player.play(scriptOf([{ startTime: 0, hook: { type: 'Transparent', start: 0.1, end: 0.1, time: 0 } }]), self);
    player.update(0.01);
    expect(self.liveTranslucency).toBeCloseTo(0.4, 6);
    for (let p = 0; p < PARTS; p++) expect(self.translucencyQ[p]).toBe(400000);
  });

  it('a glow and a dimming land on their part; a part with no value stays at none', () => {
    const { self, player } = rig();
    player.play(scriptOf([
      { startTime: 0, hook: { type: 'LuminousPart', part: 3, start: 0.75, end: 0.75, time: 0 } },
      { startTime: 0, hook: { type: 'DiffusePart', part: 3, start: 0.5, end: 0.5, time: 0 } },
    ]), self);
    player.update(0.01);
    expect(self.luminous[3]).toBeCloseTo(0.75, 6);
    expect(self.diffuse[3]).toBeCloseTo(0.5, 6);
    expect(self.luminous[0]).toBeNaN();
    expect(self.diffuse[4]).toBeNaN();
  });

  it('a Cloaked owner takes no part translucency (the object\'s value is still recorded); luminosity is not cloak-gated', () => {
    let cloaked = true;
    const { self, player } = rig({ cloaked: () => cloaked });
    player.play(scriptOf([
      { startTime: 0, hook: { type: 'Transparent', start: 0.6, end: 0.6, time: 0 } },
      { startTime: 0, hook: { type: 'TransparentPart', part: 1, start: 0.9, end: 0.9, time: 0 } },
      { startTime: 0, hook: { type: 'LuminousPart', part: 1, start: 0.5, end: 0.5, time: 0 } },
    ]), self);
    player.update(0.01);
    expect(self.liveTranslucency).toBeCloseTo(0.6, 6);
    for (let p = 0; p < PARTS; p++) expect(self.translucencyQ[p]).toBe(0);
    expect(self.luminous[1]).toBeCloseTo(0.5, 6);
    cloaked = false; // the same script on an uncloaked owner writes the parts
    player.play(scriptOf([{ startTime: 0, hook: { type: 'TransparentPart', part: 1, start: 0.9, end: 0.9, time: 0 } }]), self);
    player.update(0.01);
    expect(self.translucencyQ[1]).toBe(900000);
  });

  it('only the self record takes this path: another record with no nodes writes nothing (it is no held copy, it has no slots to find)', () => {
    const { store, player } = rig();
    const other = store.acquire(7);
    player.play(scriptOf([{ startTime: 0, hook: { type: 'TransparentPart', part: 1, start: 0.5, end: 0.5, time: 0 } }]), other);
    player.update(0.01);
    expect(other.partCount).toBe(0);
  });
});

describe('the self record is where a hook of the player takes place', () => {
  it('a Sound hook plays at the record\'s pose, not at the script anchor node\'s (the node is never posed: it is only the emitters\' flag carrier)', () => {
    const { self, player, sounds } = rig();
    // The script anchor main.ts links to the record: a node nobody poses (here it claims to stand far away, so a read of it shows).
    const stale = { getWorldPosition: (v: { set(x: number, y: number, z: number): unknown }) => { v.set(100, 100, 100); return v; } };
    linkPartRecord(stale, self);
    self.pos[0] = 3; self.pos[1] = 4; self.pos[2] = 5;
    player.play(scriptOf([{ startTime: 0, hook: { type: 'Sound', soundId: 0x0a000001 } }]), self);
    player.update(0.01);
    expect(sounds).toEqual([{ x: 3, y: 4, z: 5 }]);
    self.pos[0] = -8; // it moved: the next hook is at the new place
    player.play(scriptOf([{ startTime: 0, hook: { type: 'Sound', soundId: 0x0a000001 } }]), self);
    player.update(0.01);
    expect(sounds[1]).toEqual({ x: -8, y: 4, z: 5 });
  });
});

describe('a record that is not an ObjectRecordStore self is not treated as the player', () => {
  it('`self` is set by the store only', () => {
    expect(new ObjectRecord().self).toBe(false);
    expect(new ObjectRecordStore().self.self).toBe(true);
  });
});
