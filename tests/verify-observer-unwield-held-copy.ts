/**
 * BUG.observer-unwield-held-copy - an OBSERVER client kept drawing another
 * player's held weapons after that player unequipped them (2026-12-04: claws in
 * both hands and a sword at once, stale copies accumulating, while the
 * wielder's own client showed them gone).
 *
 * Root cause: ACE stamps a held item's CreateObject with the HOLDER's position
 * (Creature_Equipment.cs TrySetChild: `item.Location = Location`), and the new
 * record kept that cell as its own objCellId. ObjectMaint (updateObjectMaint)
 * then judged the item by that cell, not by its holder: once the observer and
 * the wielder had travelled off the cell the wield happened in, the item timed
 * out and was released (record gone) while the holder, and the copy drawn on
 * it, stayed in view. The later unequip - ObjDescEvent, then a DeleteObject
 * for the item (Player_Tracking.cs RemoveTrackedEquippedObject) - found no
 * record, so the ObjectBlobGate queued the delete for an object that never
 * comes back, and the copy stayed in the hand.
 *
 * Retail: a held child sits in its holder's cell (CPhysicsObj::set_parent
 * @ 00515a90 -> change_cell(parent->cell) -> enter_cell @ 00510ed0) and is
 * queued for destruction only with its parent
 * (CPhysicsObj::prepare_to_leave_visibility @ 00511f40). We keep no per-child
 * cell, so a held item's objCellId is 0 and ObjectMaint judges the holder.
 *
 * The replay below drives the real ServerObjectManager, ObjectBlobGate and
 * PendingPlayScripts with ACE's observer message order (wield: ParentEvent,
 * ObjDescEvent, then CreateObject with Parent block + position; unwield:
 * ObjDescEvent, then DeleteObject). Only main.ts's attach / detach glue is
 * mirrored here (attachWieldedToCreature / detachWieldedItemFromAnyWielder),
 * on the real fileHeldCopy / findHeldCopy / dropHeldCopy (a held item is a copy record on its holder's record: C1b-3d-3).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { PhysicsTimestamp, type CreateObjectData } from '@ac/network';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { createObjectBlobGate, gateObjectHandlers } from '../packages/renderer/src/world/ObjectBlobGate.js';
import { PendingPlayScripts } from '../packages/renderer/src/effects/PlayScriptResolve.js';
import { attachOnItemCreate } from '../packages/renderer/src/world/WieldAttach.js';
import { isSequenceNewer } from '../packages/renderer/src/world/ServerObjectManager.js';
import { dropHeldCopy, fileHeldCopy, findHeldCopy } from '../packages/renderer/src/models/HeldRecords.js';

const CELL_A = 0xA9B40017; // where the wield happened
const CELL_B = 0xAAB40017; // where wielder and observer have since walked to
const HOLDER = 0x50000001;
const CLAWS_R = 0x80000010;
const CLAWS_L = 0x80000011;
const SWORD = 0x80000012;

/** timestamps in PhysicsTimestamp order. */
function stamps(over: Partial<Record<keyof typeof PhysicsTimestamp, number>> = {}): number[] {
  const t = new Array(9).fill(1);
  for (const [k, v] of Object.entries(over)) t[PhysicsTimestamp[k as keyof typeof PhysicsTimestamp]] = v;
  return t;
}

function createData(guid: number, over: Partial<CreateObjectData> = {}): CreateObjectData {
  return {
    guid, name: 'x', weenieClassId: 1, itemType: 0x10,
    position: { landblock: CELL_A, x: 100, y: 120, z: 12, rw: 1, rx: 0, ry: 0, rz: 0 },
    setupId: 0x02000181, motionTableId: 0, iconId: 0,
    physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
    containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0,
    validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0,
    uiEffects: 0, usable: 0, useRadius: 0.6,
    velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0,
    objScale: 1.0, translucency: 0, defaultScript: 0, defaultScriptIntensity: 1.0,
    iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0,
    timestamps: stamps({ Instance: 5 }),
    ...over,
  } as CreateObjectData;
}

/** What ACE sends an observer for a held item: Parent block + the holder's position (TrySetChild). */
function heldItemCreate(guid: number, location: number, positionSeq: number): CreateObjectData {
  return createData(guid, {
    itemType: 1, physicsParentId: HOLDER, wielderId: HOLDER, parentLocation: location, currentWieldedLocation: 1,
    timestamps: stamps({ Instance: 1, Position: positionSeq }),
  });
}

/** An observer client: the real object table and blob gate, with main.ts's held-copy glue mirrored. */
function observer() {
  const som = new ServerObjectManager({} as never, {} as never, { add: () => {}, remove: () => {} } as never);
  (som as unknown as { buildMesh: () => THREE.Group }).buildMesh = () => {
    const g = new THREE.Group();
    for (let i = 0; i < 4; i++) { const p = new THREE.Group(); p.name = `part_${i}`; g.add(p); }
    return g;
  };
  const queue = new PendingPlayScripts();
  const gate = createObjectBlobGate({
    queue,
    worldInstance: (guid) => som.getObject(guid)?.instanceSequence ?? null, // main.ts: o ? o.instanceSequence : null
    knownWithoutWorldRecord: () => false,
    isNewer: isSequenceNewer,
    now: () => 0,
  });

  // main.ts attachWieldedToCreature: the item's copy on the holder's holding part.
  const attach = (holder: number, item: number, location: number): void => {
    const creature = som.getObject(holder);
    const part = creature?.mesh?.getObjectByName(`part_${location}`);
    if (!som.getObject(item) || !creature?.mesh || !part) return;
    fileHeldCopy(creature.record!, item, location, NaN, { setupId: 0x02000181, objScale: 1 });
  };
  // main.ts detachWieldedItemFromAnyWielder: every held copy of the guid, off whichever holder wears it.
  const detach = (guid: number): void => {
    for (const so of som.getAllObjects().values()) {
      if (!so.record) continue;
      const found = findHeldCopy(so.record, guid);
      if (found !== undefined) { dropHeldCopy(found); return; }
    }
  };
  const handleCreate = (data: CreateObjectData): void => {
    if (data.physicsParentId && gate.deferUntilKnown(data.physicsParentId, () => handleCreate(data))) return;
    const obj = som.createObject(data);
    const itemAttach = obj ? attachOnItemCreate(data, null) : null;
    if (itemAttach) attach(itemAttach.holder, data.guid, itemAttach.location);
    queue.replayFor(data.guid, 0);
  };
  const handlers = gateObjectHandlers({
    onObjectDelete: (d) => { detach(d.guid); som.deleteObject(d.guid); },
    onParentEvent: (d) => {
      if (!som.parentEvent(d.wieldedGuid, d.creatureGuid, d.parentLocation, d.positionSequence)) return;
      attach(d.creatureGuid, d.wieldedGuid, d.parentLocation);
    },
    onObjDescEvent: (d) => { som.updateAppearance(d); },
  }, gate);

  let visualDescSeq = 10;
  return {
    som,
    create: handleCreate,
    /** ACE TryEquipObjectWithBroadcasting, as an observer receives it. */
    wield: (item: number, location: number, positionSeq: number) => {
      handlers.onParentEvent!({ creatureGuid: HOLDER, wieldedGuid: item, parentLocation: location, placement: 0, instanceSequence: 5, positionSequence: positionSeq });
      handlers.onObjDescEvent!({ guid: HOLDER, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], instanceSequence: 5, visualDescSequence: ++visualDescSeq });
      handleCreate(heldItemCreate(item, location, positionSeq));
    },
    /** ACE TryDequipObjectWithBroadcasting, as an observer receives it: ObjDescEvent, then DeleteObject. */
    unwield: (item: number) => {
      handlers.onObjDescEvent!({ guid: HOLDER, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], instanceSequence: 5, visualDescSequence: ++visualDescSeq });
      handlers.onObjectDelete!({ guid: item, instanceSequence: 1 });
    },
    copies: () => som.getObject(HOLDER)!.record!.held.map((c) => c.heldGuid).sort(),
    moveHolderTo: (landblock: number, seq: number) => {
      som.updatePosition({
        guid: HOLDER, landblock, x: 10, y: 10, z: 10, rw: 1, rx: 0, ry: 0, rz: 0, flags: 4,
        instanceSequence: 5, positionSequence: seq, teleportSequence: 1, forcePositionSequence: 0, placementId: 0,
      } as never);
    },
  };
}

describe('BUG.observer-unwield-held-copy', () => {
  beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('a held item keeps no cell of its own (the holder\'s), whatever position ACE stamps on its create', () => {
    const o = observer();
    o.create(createData(HOLDER));
    o.create(heldItemCreate(SWORD, 1, 7));
    expect(o.som.getObject(SWORD)!.objCellId).toBe(0);
    expect(o.som.getObject(SWORD)!.outOfWorld).toBe(true);
    // a parentless object with a position still enters its cell
    o.create(createData(0x80000099, { itemType: 1 }));
    expect(o.som.getObject(0x80000099)!.objCellId).toBe(CELL_A);
  });

  it('review F5: lighting set on a HELD item (levels only, no node) is cleared by restoreLighting even when the item was unwielded between the two calls', () => {
    const o = observer();
    o.create(createData(HOLDER));
    o.wield(SWORD, 1, 7);
    const sword = o.som.getObject(SWORD)!;
    const levels = { luminosity: 0.7, diffuse: 0.4 };
    expect(o.som.setLighting(SWORD, levels), 'a held item with a copy is lit').toBe(true);
    expect(sword.lightLevels).toBe(levels);
    // control: still held, the restore clears it (the case the old code handled)
    expect(o.som.restoreLighting(SWORD)).toBe(true);
    expect(sword.lightLevels).toBeUndefined();
    // the unwield lands between the set and the restore: wielderId is already 0 and nothing hangs the levels on a node
    expect(o.som.setLighting(SWORD, levels)).toBe(true);
    sword.wielderId = 0;
    expect(o.som.restoreLighting(SWORD), 'the stale levels are cleared, not left lit').toBe(true);
    expect(sword.lightLevels).toBeUndefined();
    // and with nothing to clear it says so
    expect(o.som.restoreLighting(SWORD)).toBe(false);
  });

  it('updateObjectMaint keeps a held item while its holder stays loaded, and releases it with the holder', () => {
    const o = observer();
    o.create(createData(HOLDER));
    o.wield(SWORD, 1, 7);
    o.moveHolderTo(CELL_B, 9);
    const inB = (c: number) => (c >>> 0) === CELL_B;
    o.som.updateObjectMaint(inB, 100);
    o.som.updateObjectMaint(inB, 160); // well past the 25 s destruction time
    expect(o.som.getObject(SWORD)).toBeDefined();
    expect(o.som.getObject(HOLDER)).toBeDefined();
    expect(o.som.getObject(SWORD)!.lostCell).toBeFalsy();

    // the holder's own cell unloads: the item goes with it, at the same time
    o.som.updateObjectMaint(() => false, 200);
    o.som.updateObjectMaint(() => false, 230);
    expect(o.som.getObject(HOLDER)).toBeUndefined();
    expect(o.som.getObject(SWORD)).toBeUndefined();
  });

  it('a held item that does carry a cell of its own (a stale position) is still judged by its holder', () => {
    const o = observer();
    o.create(createData(HOLDER));
    o.wield(SWORD, 1, 7);
    o.moveHolderTo(CELL_B, 9);
    o.som.getObject(SWORD)!.objCellId = CELL_A; // however it got one: an applied position, a stale ParentEvent
    const inB = (c: number) => (c >>> 0) === CELL_B;
    o.som.updateObjectMaint(inB, 100);
    o.som.updateObjectMaint(inB, 160);
    expect(o.som.getObject(SWORD)).toBeDefined();
    expect(o.copies()).toEqual([SWORD]);
  });

  it('claws in both hands and a sword, wielded in cell A, are all gone from the hands after the wielder and observer travel to cell B and unequip', () => {
    const o = observer();
    o.create(createData(HOLDER));
    // the sword is wielded, then swapped for claws (dual claws), as in the owner's report
    o.wield(SWORD, 1, 3);
    o.unwield(SWORD);
    o.wield(SWORD, 1, 5);
    o.wield(CLAWS_R, 1, 7);
    o.wield(CLAWS_L, 2, 8);
    expect(o.copies()).toEqual([CLAWS_R, CLAWS_L, SWORD].sort());

    // both walk on to cell B; the observer's client unloads cell A and runs its object upkeep
    o.moveHolderTo(CELL_B, 20);
    const inB = (c: number) => (c >>> 0) === CELL_B;
    o.som.updateObjectMaint(inB, 100);
    o.som.updateObjectMaint(inB, 140);
    expect(o.copies()).toEqual([CLAWS_R, CLAWS_L, SWORD].sort()); // still in hand, as they should be

    o.unwield(CLAWS_R);
    o.unwield(CLAWS_L);
    o.unwield(SWORD);
    expect(o.copies()).toEqual([]);
    expect(o.som.getObject(CLAWS_R)).toBeUndefined();
    expect(o.som.getObject(CLAWS_L)).toBeUndefined();
    expect(o.som.getObject(SWORD)).toBeUndefined();
  });

  it('end to end with a stale cell forced on each held item (as a stale position could leave it): unequip after travelling still clears the hands', () => {
    const o = observer();
    o.create(createData(HOLDER));
    o.wield(SWORD, 1, 3);
    o.wield(CLAWS_R, 1, 7);
    o.wield(CLAWS_L, 2, 8);
    for (const g of [SWORD, CLAWS_R, CLAWS_L]) o.som.getObject(g)!.objCellId = CELL_A;
    o.moveHolderTo(CELL_B, 20);
    const inB = (c: number) => (c >>> 0) === CELL_B;
    o.som.updateObjectMaint(inB, 100);
    o.som.updateObjectMaint(inB, 140);
    expect(o.copies()).toEqual([CLAWS_R, CLAWS_L, SWORD].sort());
    o.unwield(CLAWS_R);
    o.unwield(CLAWS_L);
    o.unwield(SWORD);
    expect(o.copies()).toEqual([]);
    expect(o.som.getObject(SWORD)).toBeUndefined();
  });

  it('a wield and unwield in the same cell still clean up (the case that always worked)', () => {
    const o = observer();
    o.create(createData(HOLDER));
    o.wield(SWORD, 1, 3);
    expect(o.copies()).toEqual([SWORD]);
    o.unwield(SWORD);
    expect(o.copies()).toEqual([]);
  });
});
