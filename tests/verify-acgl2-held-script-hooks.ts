/**
 * C1b-3d-3: the hooks that name a held item by where it is held, on records.
 *
 * DefaultScriptPartHook::Execute @ 00526c00 -> play_default_script(part) @ 00513300 plays the default script of the CHILD held on that part (the CHILDLIST entry whose part number
 * matches). The copy tree answered it with a node walk under the holder's part; a held item is a record on its holder now, so the part comes from the holder's Setup HoldingLocations
 * (`HeldCopyPoses.copyOnPart`) and the script plays on the COPY's record. Pinned through the real PhysicsScriptPlayer and the real HeldCopyPoses.
 */
import { describe, expect, it } from 'vitest';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { PLACEMENT_RESTING } from '@ac/world-geom/SetupModelGroup.js';
import type { SetupPartsSource } from '@ac/world-geom';
import { AnimationHookType } from '@ac/dat-parser';
import { HeldCopyPoses, type HeldBase, type HeldPoseHost } from '../packages/renderer/src/world/HeldCopyPose.js';
import { dropHeldRecordsOf, fileHeldCopy } from '../packages/renderer/src/models/HeldRecords.js';
import { linkPartRecord, unlinkPartRecord } from '../packages/renderer/src/models/PartRecordLink.js';
import { CELL_LIGHTING_KEY } from '../packages/renderer/src/models/RetailLighting.js';
import { makeRecordEmitterFrameSource, NO_PART } from '../packages/renderer/src/effects/RecordEmitterFrame.js';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';

const HOLDER_SETUP = 0x02000200, ITEM_SETUP = 0x02000100;
const FRAME = { origin: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } };
const RIGHT_HAND = 1, LEFT_HAND = 2, SHIELD = 3;

/** A holder Setup whose holding locations name parts: RightHand and LeftHand on part 4, Shield on part 7. */
const holderSetup = {
  parts: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => 0x01000000 + i), defaultScale: [], parentIndex: [], connectionPoints: new Map(),
  holdingLocations: new Map([[RIGHT_HAND, { partId: 4, frame: FRAME }], [LEFT_HAND, { partId: 4, frame: FRAME }], [SHIELD, { partId: 7, frame: FRAME }]]),
  placementFrames: new Map([[0, { frames: [0, 1, 2, 3, 4, 5, 6, 7].map(() => FRAME) }]]),
} as unknown as SetupPartsSource;
const itemSetup = { parts: [0x01000100], defaultScale: [], parentIndex: [], connectionPoints: new Map(), holdingLocations: new Map(), placementFrames: new Map([[0, { frames: [FRAME] }]]) } as unknown as SetupPartsSource;

function rig() {
  const holder = new ObjectRecord();
  const base: HeldBase = { setupId: HOLDER_SETUP, placement: PLACEMENT_RESTING, frames: [] };
  const host: HeldPoseHost = { baseOf: (h) => (h === holder ? base : null), setupOf: (id) => (id === HOLDER_SETUP ? holderSetup : id === ITEM_SETUP ? itemSetup : null) };
  const poses = new HeldCopyPoses(host);
  const played: ObjectRecord[] = [];
  const player = new PhysicsScriptPlayer({
    spellEffects: {} as never, soundPlayer: {} as never, loadEmitterInfo: () => null, getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
    heldCopyOnPart: (anchor, partIndex) => poses.copyOnPart(anchor, partIndex),
    resolveDefaultScript: (target) => { played.push(target); return null; },
  });
  return { holder, poses, player, played };
}

const partScript = (partIndex: number) => ({ id: 0x33000072, steps: [{ startTime: 0, hook: { hookType: AnimationHookType.DefaultScriptPart, direction: 0, partIndex } }] }) as never;

describe('copyOnPart: the held copy on a holder part, from the holder\'s Setup HoldingLocations', () => {
  it('names the copy whose holding location is on that part; the first filed when two share it (siblings); none for another part', () => {
    const { holder, poses } = rig();
    const sword = fileHeldCopy(holder, 0x80000001, RIGHT_HAND, 0, { setupId: ITEM_SETUP, objScale: 1 });
    const dart = fileHeldCopy(holder, 0x80000002, LEFT_HAND, 0, { setupId: ITEM_SETUP, objScale: 1 }); // the same part as the sword: a sibling, not a child of it
    const shield = fileHeldCopy(holder, 0x80000003, SHIELD, 0, { setupId: ITEM_SETUP, objScale: 1 });
    expect(poses.copyOnPart(holder, 4)).toBe(sword);
    expect(poses.copyOnPart(holder, 7)).toBe(shield);
    expect(poses.copyOnPart(holder, 0)).toBeUndefined();
    dropHeldRecordsOf(holder);
    const lone = fileHeldCopy(holder, 0x80000002, LEFT_HAND, 0, { setupId: ITEM_SETUP, objScale: 1 });
    expect(poses.copyOnPart(holder, 4)).toBe(lone); // with the sword gone the dart is the one on that part
    expect(dart).not.toBe(lone);
    dropHeldRecordsOf(holder);
  });

  it('nothing for a record that is not a known holder, a holder with no copies, or a Setup the host cannot answer', () => {
    const { holder, poses } = rig();
    expect(poses.copyOnPart(holder, 4)).toBeUndefined();
    const stray = new ObjectRecord();
    fileHeldCopy(stray, 0x80000004, RIGHT_HAND, 0, { setupId: ITEM_SETUP, objScale: 1 });
    expect(poses.copyOnPart(stray, 4)).toBeUndefined(); // the host knows no Setup for it
    dropHeldRecordsOf(stray);
  });
});

describe('a DefaultScriptPart hook plays the default script of the copy on that part', () => {
  it('the target is the COPY\'s record, never the holder\'s; another part plays nothing', () => {
    const { holder, player, played } = rig();
    const sword = fileHeldCopy(holder, 0x80000001, RIGHT_HAND, 0, { setupId: ITEM_SETUP, objScale: 1 });
    const shield = fileHeldCopy(holder, 0x80000003, SHIELD, 0, { setupId: ITEM_SETUP, objScale: 1 });
    player.play(partScript(7), holder);
    player.update(0.1);
    expect(played).toEqual([shield]);
    played.length = 0;
    player.play(partScript(4), holder);
    player.update(0.1);
    expect(played).toEqual([sword]);
    played.length = 0;
    player.play(partScript(0), holder);
    player.update(0.1);
    expect(played).toEqual([]);
    expect(played.includes(holder)).toBe(false);
    dropHeldRecordsOf(holder);
  });

  it('a copy filed after the hook was set up is found on the next one; a copy dropped is not', () => {
    const { holder, player, played } = rig();
    player.play(partScript(7), holder);
    player.update(0.1);
    expect(played).toEqual([]);
    const shield = fileHeldCopy(holder, 0x80000003, SHIELD, 0, { setupId: ITEM_SETUP, objScale: 1 });
    player.play(partScript(7), holder);
    player.update(0.1);
    expect(played).toEqual([shield]);
    dropHeldRecordsOf(holder);
    played.length = 0;
    player.play(partScript(7), holder);
    player.update(0.1);
    expect(played).toEqual([]);
  });
});

describe('a held copy\'s emitter reads its cell flags from its holder\'s node as it is now', () => {
  const node = (inCell: boolean) => ({ userData: { [CELL_LIGHTING_KEY]: inCell }, parent: null as null });

  it('the copy has no node: the flag is the holder\'s, and follows the holder\'s mesh when it is rebuilt (a new root linked to the same record)', () => {
    const holder = new ObjectRecord();
    const first = node(true);
    linkPartRecord(first, holder);
    const copy = fileHeldCopy(holder, 0x80000001, RIGHT_HAND, 0, { setupId: ITEM_SETUP, objScale: 1 });
    const src = makeRecordEmitterFrameSource(first, copy, { x: 0, y: 0, z: 0 }, NO_PART);
    expect(src.inCell?.()).toBe(true);
    // The holder's mesh is rebuilt: another root takes the record over, and the old one is never updated again.
    unlinkPartRecord(first);
    const second = node(false);
    linkPartRecord(second, holder);
    expect(src.inCell?.()).toBe(false);
    // The holder leaves with no node at all: no flag (the same answer a loose record gives).
    unlinkPartRecord(second);
    expect(src.inCell?.()).toBe(false);
    src.release?.();
    dropHeldRecordsOf(holder);
  });
});
