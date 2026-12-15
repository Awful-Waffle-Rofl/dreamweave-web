/**
 * three draws a Hidden-only object the way retail does (decomp build 11.4186):
 *  - CPhysicsObj::set_hidden @ 00514c60 sets 0x4000 and no-draws only the CHILDREN (held items); nothing in the draw
 *    path reads 0x4000, so a Hidden-only object is DRAWN. set_nodraw @ 0050fca0 -> CPartArray::SetNoDrawInternal
 *    @ 00518300 no-draws the object's own parts.
 *  - CPhysicsObj::UpdatePositionInternal @ 00512c30 skips CPartArray::Update (the sequence step) while 0x4000 is set.
 *  - CPhysicsPart::Draw @ 0050d7a0 skips a no-draw part, so the select pass cannot find it.
 * Everything here goes through the real ServerObjectManager and the real records: what the runtime receives is the
 * record's `drawn` / `hidden` verdict, whether each held copy is drawn (`heldCopyShown`: a held item is a record on its holder, C1b-3d-3) and the AnimatedEntity.update calls. (The pick result of a Hidden or NoDraw object was three's raycast, deleted with it
 * (P5): acgl2's find answers from the parts it drew, and the object feed's draw verdict for Hidden and NoDraw is pinned in tests/verify-acgl2-object-feed.ts.)
 */
import { describe, it, expect, vi } from 'vitest';
import { PhysicsState } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { fakeSetup } from './_harness/somFixture.js';
import { fileHeldCopy } from '../packages/renderer/src/models/HeldRecords.js';

const HOLDER = 0x50000001;
const SWORD = 0x80000010;
const ARROW = 0x80000011;

function createData(guid: number, physicsState: number): CreateObjectData {
  return {
    guid, name: 'x', weenieClassId: 1, itemType: 0x10,
    position: { landblock: 0x00000001, x: 0, y: 0, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 },
    setupId: 0x02000001, motionTableId: 0, iconId: 0,
    physicsState, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
    containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0,
    validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0,
    uiEffects: 0, usable: 0, useRadius: 0.6,
    velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0,
    objScale: 1.0, translucency: 0, defaultScript: 0, defaultScriptIntensity: 1.0,
    iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0,
  } as CreateObjectData;
}

function rig(physicsState = 0) {
  const som = new ServerObjectManager({ loadSetupModel: () => fakeSetup(1) } as never, {} as never);
  const holder = som.createObject(createData(HOLDER, physicsState))!;
  /** File a held item (a copy record on the holder's record, as main.ts attachWieldedToCreature does) and answer the item as the object manager sees it. */
  const hold = (guid: number): { guid: number; wielderId: number } => {
    fileHeldCopy(holder.record!, guid, 1, 0, { setupId: 0x02000002, objScale: 1 });
    return { guid, wielderId: HOLDER };
  };
  return { som, holder, hold };
}

describe('a Hidden-only root is drawn', () => {
  it('the record stays drawn under Hidden alone (and `hidden` says it is frozen); NoDraw (alone or with Hidden) still hides it', () => {
    const { som, holder } = rig();
    som.setPhysicsState(HOLDER, PhysicsState.Hidden, 1);
    expect(holder.record!.drawn).toBe(true);
    expect(holder.record!.hidden).toBe(true);
    som.setPhysicsState(HOLDER, PhysicsState.NoDraw, 2);
    expect(holder.record!.drawn).toBe(false);
    som.setPhysicsState(HOLDER, PhysicsState.Hidden | PhysicsState.NoDraw, 3);
    expect(holder.record!.drawn).toBe(false);
    som.setPhysicsState(HOLDER, PhysicsState.Hidden, 4);
    expect(holder.record!.drawn).toBe(true);
  });

  it('is created visible, and a frame pass keeps it so', () => {
    const { som, holder } = rig(PhysicsState.Hidden);
    expect(holder.record!.drawn).toBe(true);
    som.updateInteriorVisibility(() => undefined);
    expect(holder.record!.drawn).toBe(true);
  });

  it('is still subject to the cell, out-of-world and lost-cell culls', () => {
    const { som, holder } = rig(PhysicsState.Hidden);
    holder.lostCell = true;
    som.updateInteriorVisibility(() => undefined);
    expect(holder.record!.drawn).toBe(false);
    holder.lostCell = false;
    holder.outOfWorld = true;
    som.updateInteriorVisibility(() => undefined);
    expect(holder.record!.drawn).toBe(false);
    holder.outOfWorld = false;
    som.updateInteriorVisibility(() => undefined);
    expect(holder.record!.drawn).toBe(true);
  });
});

describe('a Hidden holder no-draws only its direct held copies (set_hidden @ 00514c60)', () => {
  const shown = (som: ServerObjectManager, item: { guid: number; wielderId: number }): boolean => som.heldCopyShown(item as never);

  it('hides the held copy, keeps the holder\'s own part, and the copy returns when the bit clears', () => {
    const { som, holder, hold } = rig();
    const sword = hold(SWORD);
    expect(shown(som, sword)).toBe(true);

    som.setPhysicsState(HOLDER, PhysicsState.Hidden, 1);
    expect(holder.record!.drawn).toBe(true);
    expect(holder.record!.partLive[0]).toBe(1); // the holder's own part_0 stays live and drawn
    expect(shown(som, sword)).toBe(false);

    som.setPhysicsState(HOLDER, 0, 2);
    expect(shown(som, sword)).toBe(true);
  });

  it('a copy attached while the holder is Hidden is not drawn (set_parent @ 00515a90)', () => {
    const { som, hold } = rig(PhysicsState.Hidden);
    expect(shown(som, hold(SWORD))).toBe(false);
  });

  it('every copy of the holder goes with it, and a copy of another holder is untouched', () => {
    const { som, hold } = rig();
    const sword = hold(SWORD), arrow = hold(ARROW);
    const OTHER = 0x50000002;
    const other = som.createObject(createData(OTHER, 0))!;
    fileHeldCopy(other.record!, 0x80000012, 1, 0, { setupId: 0x02000002, objScale: 1 });
    som.setPhysicsState(HOLDER, PhysicsState.Hidden, 1);
    expect([shown(som, sword), shown(som, arrow)]).toEqual([false, false]);
    expect(shown(som, { guid: 0x80000012, wielderId: OTHER })).toBe(true);
    som.setPhysicsState(HOLDER, 0, 2);
    expect([shown(som, sword), shown(som, arrow)]).toEqual([true, true]);
  });

  it('a holder that is itself not drawn (NoDraw, culled) draws none of its copies', () => {
    const { som, holder, hold } = rig();
    const sword = hold(SWORD);
    som.setPhysicsState(HOLDER, PhysicsState.NoDraw, 1);
    expect(holder.record!.drawn).toBe(false);
    expect(shown(som, sword)).toBe(false);
  });
});

describe('a Hidden object is frozen (UpdatePositionInternal @ 00512c30 skips CPartArray::Update)', () => {
  function animatedRig(physicsState: number) {
    const r = rig(physicsState);
    const update = vi.fn();
    const mm = {
      activeMotionTable: null, currentStyleId: 0, animationPlayer: undefined, isDead: false, motionsPending: false,
      isHoldingForAnimation: false, animationMissed: false, getKeyframeTransforms: () => null, removeAllLinkAnimations: () => {},
    };
    r.som.registerAnimatedEntity(HOLDER, { motionManager: mm, update, group: {} } as never);
    return { ...r, update };
  }

  it('does not step the sequence while Hidden, steps it again when the bit clears', () => {
    const { som, update } = animatedRig(0);
    som.updateAnimations(1 / 30);
    expect(update).toHaveBeenCalledTimes(1);

    update.mockClear();
    som.setPhysicsState(HOLDER, PhysicsState.Hidden, 1);
    som.updateAnimations(1 / 30);
    som.updateAnimations(1 / 30);
    expect(update).not.toHaveBeenCalled();

    som.setPhysicsState(HOLDER, 0, 2);
    som.updateAnimations(1 / 30);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('a Setup DefaultAnimation loop is frozen too, and resumes when the bit clears', () => {
    const { som } = rig(0);
    const update = vi.fn();
    (som as unknown as { defaultAnims: Map<number, unknown> }).defaultAnims.set(HOLDER, {
      player: { update, getPartTransforms: () => [] },
    });
    som.updateAnimations(1 / 30);
    expect(update).toHaveBeenCalledTimes(1);
    update.mockClear();
    som.setPhysicsState(HOLDER, PhysicsState.Hidden, 1);
    som.updateAnimations(1 / 30);
    expect(update).not.toHaveBeenCalled();
    som.setPhysicsState(HOLDER, 0, 2);
    som.updateAnimations(1 / 30);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('an object created Hidden is never stepped', () => {
    const { som, update } = animatedRig(PhysicsState.Hidden);
    som.updateAnimations(1 / 30);
    expect(update).not.toHaveBeenCalled();
  });
});
