/**
 * C1b-3e-3 (review of #686): the host's own-object state (`world/OwnObject`, what main.ts runs at the own CreateObject and at session end) with the real script player and records.
 * No three: the anchor is a plain node-shaped object.
 */
import { describe, expect, it } from 'vitest';
import { ObjectRecordStore } from '@ac/world-geom/records/objectRecord.js';
import { AnimationHookType } from '@ac/dat-parser';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { linkedRecord, linkPartRecord } from '../packages/renderer/src/models/PartRecordLink.js';
import { fileHeldCopy, findHeldCopy } from '../packages/renderer/src/models/HeldRecords.js';
import { fileSelfParts } from '../packages/renderer/src/world/LocalPlayerObject.js';
import { OwnObject } from '../packages/renderer/src/world/OwnObject.js';

const id = { origin: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } };
const setup = {
  parts: [0x01000000, 0x01000001, 0x01000002], parentIndex: [] as number[], defaultScale: [] as never[],
  placementFrames: new Map([[0x65, { frames: [id, id, id] }]]), holdingLocations: new Map(), connectionPoints: new Map(),
};

function node(): never {
  const n = { name: '', parent: null as { remove(x: unknown): void } | null };
  return n as never;
}

function world() {
  const store = new ObjectRecordStore();
  const record = store.self;
  const psp = new PhysicsScriptPlayer({ spellEffects: {} as never, soundPlayer: { playPositionalSound: async () => {} } as never, loadEmitterInfo: () => null, getListenerPos: () => ({ x: 0, y: 0, z: 0 }) });
  const own = new OwnObject();
  let defaultsReset = 0, released = 0;
  const endDeps = { stopForNode: (n: never) => psp.stopForNode(n), record, releaseHeld: () => { released++; }, resetDefaults: () => { defaultsReset++; } };
  /** The own CreateObject as main.ts runs it: anchor, parts, link, then the host's figure and sound table. */
  const login = (soundTable: number | undefined): void => {
    own.replaced({ stopForNode: endDeps.stopForNode, record, releaseHeld: endDeps.releaseHeld });
    const anchor = own.ensureAnchor(node);
    fileSelfParts(record, setup as never, 0x65);
    linkPartRecord(anchor, record);
    own.made(soundTable);
  };
  return { record, psp, own, login, endDeps, counts: () => ({ defaultsReset, released }) };
}

describe('the own figure serial', () => {
  it('is 0 while there is no own object, and a relog or a character switch never reuses an earlier number', () => {
    const w = world();
    expect(w.own.figure).toBe(0);
    w.login(0x20000001);
    const first = w.own.figure;
    expect(first).toBeGreaterThan(0);
    w.own.end(w.endDeps);
    expect(w.own.figure).toBe(0); // no figure: the paperdoll and the combat overlay see none
    w.login(0x20000002); // the next session's character (or the same one again)
    expect(w.own.figure).not.toBe(first); // a cache keyed on the figure re-measures
    expect(w.own.figure).toBe(first + 1);
    w.own.end(w.endDeps);
    w.login(0x20000003);
    expect(w.own.figure).toBe(first + 2);
    expect(w.own.figureSerial).toBe(w.own.figure);
  });

  it('a re-sent own CreateObject replaces the object: another figure, the same anchor, the held copies and scripts of the old one gone', () => {
    const w = world();
    w.login(1);
    const anchor = w.own.anchor;
    const before = w.own.figure;
    fileHeldCopy(w.record, 0x80001234, 3, 0, { setupId: 5 } as never);
    expect(w.record.held.length).toBe(1);
    w.login(1);
    expect(w.own.anchor).toBe(anchor);
    expect(w.own.figure).toBe(before + 1);
    expect(w.record.held.length).toBe(0);
    expect(w.counts().released).toBe(1);
  });
});

describe('the own sound table', () => {
  it('is the CreateObject\'s, then every SoundTable DID update; the server-sound path gets it only while there is an own object', () => {
    const w = world();
    expect(w.own.serverSoundTable()).toBeNull(); // before the own object: nothing to play it on
    w.login(0x20000001);
    expect(w.own.serverSoundTable()).toBe(0x20000001);
    w.own.soundTable = 0x20000009; // PropertyDataId.SoundTable update (main.ts assigns it)
    expect(w.own.serverSoundTable()).toBe(0x20000009);
    w.login(undefined); // a CreateObject with no table: 0 (set_description copies it for every object)
    expect(w.own.serverSoundTable()).toBe(0);
    w.own.end(w.endDeps);
    expect(w.own.serverSoundTable()).toBeNull();
  });
});

describe('the session-end teardown, as main.ts runs it', () => {
  it('leaves no parts, no link, no scripts or emitters, no anchor; held items are released once, the pending defaults reset', () => {
    const w = world();
    w.login(1);
    const anchor = w.own.anchor!;
    const parent = { removed: 0, remove(_x: unknown) { this.removed++; } };
    (anchor as unknown as { parent: unknown }).parent = parent;
    w.psp.play({ id: 0x33000001, steps: [{ startTime: 0, hook: { hookType: AnimationHookType.Luminous, direction: 0, start: 0.5, end: 0.5, time: 0 } }, { startTime: 100, hook: { hookType: AnimationHookType.NoOp, direction: 0 } }] } as never, w.record);
    expect(w.psp.fxState().scripts).toBeGreaterThan(0);
    fileHeldCopy(w.record, 0x80001234, 3, 0, { setupId: 5 } as never);
    expect(findHeldCopy(w.record, 0x80001234)).toBeDefined();
    expect(linkedRecord(anchor)).toBe(w.record);
    w.own.end(w.endDeps);
    expect(w.own.anchor).toBeNull();
    expect(parent.removed).toBe(1);
    expect(linkedRecord(anchor)).toBeUndefined();
    expect(w.record.partCount).toBe(0);
    expect(w.record.held.length).toBe(0);
    expect(w.counts()).toEqual({ defaultsReset: 1, released: 1 });
    expect(w.psp.fxState().scripts).toBe(0);
    w.own.end(w.endDeps); // a second end (a session that never had an own object) does nothing
    expect(w.counts()).toEqual({ defaultsReset: 1, released: 1 });
  });
});
