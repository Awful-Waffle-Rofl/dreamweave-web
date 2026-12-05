/**
 * BUG.released-object-revive-behind-gate - an object ObjectMaint let go of
 * (25 s out of sight) that ACE still counts as known never came back.
 *
 * ACE re-sends no CreateObject for an object it still counts as known
 * (PhysicsObj.handle_visible_obj: prevKnown), and goes on sending its
 * position, movement, state, vector and ObjDesc messages. The record
 * ObjectMaint kept (ServerObjectManager.maintReleased) was meant to re-make
 * the object on the first such message, and main.ts called reviveReleased
 * from each handler. But every one of those handlers sits behind the
 * ObjectBlobGate (SmartBox HandleX -> CObjectMaint::QueueBlobForObject
 * @ 005092d0), which for a guid with no world record queues the message
 * BEFORE the handler runs. So reviveReleased was never reached on the live
 * path: the message waited 25 s for a create that never comes and was
 * dropped, and the object stayed invisible (Claude Bulwark, 8 minutes in
 * Mountain Keep, 2026-10-17: the 10-17 fix landed behind a gate that had
 * been in place since 10-10).
 *
 * The earlier tests called som.reviveReleased directly, so they never saw the
 * gate. These drive the real ServerObjectManager, ObjectBlobGate and
 * PendingPlayScripts with main.ts's create glue mirrored (handleCreate with
 * the parent test, then queue.replayFor).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { PhysicsTimestamp, type CreateObjectData } from '@ac/network';
import { PhysicsState } from '@ac/shared';
import { ServerObjectManager, isSequenceNewer } from '../packages/renderer/src/world/ServerObjectManager.js';
import { createObjectBlobGate, gateObjectHandlers } from '../packages/renderer/src/world/ObjectBlobGate.js';
import { PendingPlayScripts, NONVISIBLE_OBJECT_DESTRUCTION_TIME_MS } from '../packages/renderer/src/effects/PlayScriptResolve.js';

const CELL_ROOM = 0x01D2010C; // where the fellow was when we let him go
const CELL_NEAR = 0x01D20107; // where the server says he is now
const BULWARK = 0x50000777;
const SWORD = 0x80001234;
const OTHER = 0x80002222;

function stamps(over: Partial<Record<keyof typeof PhysicsTimestamp, number>> = {}): number[] {
  const t = new Array(9).fill(1);
  for (const [k, v] of Object.entries(over)) t[PhysicsTimestamp[k as keyof typeof PhysicsTimestamp]] = v;
  return t;
}

function createData(guid: number, over: Partial<CreateObjectData> = {}): CreateObjectData {
  return {
    guid, name: 'Claude Bulwark', weenieClassId: 1, itemType: 0x10,
    position: { landblock: CELL_ROOM, x: 10, y: 12, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 },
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

/** What the observer receives for the handlers, by message kind. */
function posMsg(guid: number, landblock: number, seq: number, instance = 5) {
  return { guid, landblock, x: 20, y: 22, z: 0, rw: 1, rx: 0, ry: 0, rz: 0, flags: 4,
    instanceSequence: instance, positionSequence: seq, teleportSequence: 1, forcePositionSequence: 0, placementId: 0 } as never;
}

/** A client: the real object table, blob gate and queue, with main.ts's wiring mirrored. */
function client() {
  const som = new ServerObjectManager({} as never, {} as never, { add: () => {}, remove: () => {} } as never);
  (som as unknown as { buildMesh: () => THREE.Group }).buildMesh = () => new THREE.Group();
  const queue = new PendingPlayScripts();
  let now = 0;
  const revived: number[] = [];
  /** main.ts knownWithoutWorldRecord: our pack, an open chest's contents. */
  const knownElsewhere = new Set<number>();
  const handleCreate = (data: CreateObjectData): void => {
    if (data.physicsParentId && gate.deferUntilKnown(data.physicsParentId, () => handleCreate(data))) return;
    som.createObject(data);
    queue.replayFor(data.guid, now);
  };
  const gate = createObjectBlobGate({
    queue,
    worldInstance: (guid) => { const o = som.getObject(guid); return o ? o.instanceSequence : null; },
    knownWithoutWorldRecord: (guid) => knownElsewhere.has(guid),
    isNewer: isSequenceNewer,
    now: () => now,
    // main.ts: the same two lines, over its handleObjectCreateOrUpdate.
    reviveReleased: (guid, instanceSequence) => som.reviveReleased(guid, (rec) => { revived.push(rec.guid >>> 0); handleCreate(rec); }, instanceSequence),
    forgetReleased: (guid, instanceSequence) => som.forgetReleased(guid, instanceSequence),
  });
  const applied: string[] = [];
  const handlers = gateObjectHandlers({
    onObjectDelete: (d) => { applied.push(`delete ${d.guid.toString(16)}`); som.deleteObject(d.guid); },
    onUpdatePosition: (d) => { applied.push(`position ${d.guid.toString(16)}`); som.updatePosition(d); },
    onMovementEvent: (d) => { applied.push(`movement ${d.guid.toString(16)}`); som.handleMovementEvent(d); },
    onSetState: (d) => { applied.push(`state ${d.guid.toString(16)}`); som.setPhysicsState(d.guid, d.physicsState, d.stateSequence); },
    onObjDescEvent: (d) => { applied.push(`objdesc ${d.guid.toString(16)}`); som.updateAppearance(d); },
    onVectorUpdate: (d) => { applied.push(`vector ${d.guid.toString(16)}`); som.applyVectorUpdate(d.guid, d.velocity.x, d.velocity.y, d.velocity.z, d.omega.x, d.omega.y, d.omega.z, d.vectorSequence); },
    onParentEvent: (d) => { applied.push(`parent ${d.creatureGuid.toString(16)}`); },
  }, gate);
  const pump = (): void => queue.pump(now, (g) => !!som.getObject(g));
  return {
    som, queue, handlers, handleCreate, applied, revived, pump, knownElsewhere,
    /** ObjectMaint's upkeep at `t` seconds, `loaded` naming the cells in view. */
    maint: (loaded: (cell: number) => boolean, t: number) => { now = t * 1000; som.updateObjectMaint(loaded, t); },
    at: (t: number) => { now = t * 1000; },
  };
}

type Client = ReturnType<typeof client>;

/** The fellow is made, then his cell unloads and 25 s pass: ObjectMaint lets him go. */
function releasedFellow(withSword = false): Client {
  const c = client();
  c.handleCreate(createData(BULWARK));
  if (withSword) {
    c.handleCreate(createData(SWORD, { name: 'Sword', itemType: 1, wielderId: BULWARK, physicsParentId: BULWARK, parentLocation: 1, currentWieldedLocation: 1, position: null }));
  }
  const inView = (cell: number) => (cell >>> 0) === CELL_ROOM;
  c.maint(inView, 0);
  const none = () => false;
  c.maint(none, 1);
  c.maint(none, 1 + NONVISIBLE_OBJECT_DESTRUCTION_TIME_MS / 1000 + 1);
  expect(c.som.getObject(BULWARK)).toBeUndefined();
  expect(c.som.releasedRecordCount).toBe(withSword ? 2 : 1);
  return c;
}

describe('BUG.released-object-revive-behind-gate', () => {
  beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('control: with no revive wired, the gate queues the message and the object stays gone (the live bug)', () => {
    const c = releasedFellow();
    const som = c.som;
    const bare = createObjectBlobGate({
      queue: c.queue, worldInstance: (g) => som.getObject(g)?.instanceSequence ?? null,
      knownWithoutWorldRecord: () => false, isNewer: isSequenceNewer, now: () => 0,
    });
    const h = gateObjectHandlers({ onUpdatePosition: (d) => som.updatePosition(d) }, bare);
    h.onUpdatePosition!(posMsg(BULWARK, CELL_NEAR, 9));
    expect(som.getObject(BULWARK)).toBeUndefined();
    expect(c.queue.size).toBe(1);
  });

  it('an UpdatePosition for a released guid re-makes it, where the server says, and applies', () => {
    const c = releasedFellow();
    c.handlers.onUpdatePosition!(posMsg(BULWARK, CELL_NEAR, 9));
    const back = c.som.getObject(BULWARK);
    expect(back).toBeDefined();
    expect(back!.name).toBe('Claude Bulwark');
    expect(back!.objCellId).toBe(CELL_NEAR);
    expect(c.revived).toEqual([BULWARK]);
    expect(c.applied).toEqual([`position ${BULWARK.toString(16)}`]);
    expect(c.queue.size).toBe(0);
    expect(c.som.releasedRecordCount).toBe(0);
  });

  it.each([
    ['MovementEvent', (c: Client) => c.handlers.onMovementEvent!({ guid: BULWARK, movementData: new Uint8Array(0), instanceSequence: 5 } as never), 'movement'],
    ['SetState', (c: Client) => c.handlers.onSetState!({ guid: BULWARK, physicsState: PhysicsState.LightingOn, instanceSequence: 5, stateSequence: 4 } as never), 'state'],
    ['ObjDescEvent', (c: Client) => c.handlers.onObjDescEvent!({ guid: BULWARK, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], instanceSequence: 5, visualDescSequence: 9 } as never), 'objdesc'],
    ['VectorUpdate', (c: Client) => c.handlers.onVectorUpdate!({ guid: BULWARK, velocity: { x: 0, y: 0, z: 0 }, omega: { x: 0, y: 0, z: 0 }, instanceSequence: 5, vectorSequence: 3 } as never), 'vector'],
  ])('a %s for a released guid re-makes it, then the message applies', (_name, send, tag) => {
    const c = releasedFellow();
    send(c);
    expect(c.som.getObject(BULWARK)).toBeDefined();
    expect(c.revived).toEqual([BULWARK]);
    expect(c.applied).toEqual([`${tag} ${BULWARK.toString(16)}`]);
    expect(c.queue.size).toBe(0);
  });

  it('the state message that re-made him is applied to the new object', () => {
    const c = releasedFellow();
    c.handlers.onSetState!({ guid: BULWARK, physicsState: PhysicsState.LightingOn | PhysicsState.ReportCollisions, instanceSequence: 5, stateSequence: 4 } as never);
    expect(c.som.getObject(BULWARK)!.physicsState).toBe(PhysicsState.LightingOn | PhysicsState.ReportCollisions);
  });

  it('the items he held come back with him, wielder first', () => {
    const c = releasedFellow(true);
    c.handlers.onUpdatePosition!(posMsg(BULWARK, CELL_NEAR, 9));
    expect(c.revived).toEqual([BULWARK, SWORD]);
    expect(c.som.getObject(SWORD)?.wielderId).toBe(BULWARK);
  });

  it('a ParentEvent whose holder was released re-makes the holder; the event waits for its item, as for any new item', () => {
    const c = releasedFellow();
    c.handlers.onParentEvent!({ creatureGuid: BULWARK, wieldedGuid: SWORD, parentLocation: 1, placement: 0, instanceSequence: 5, positionSequence: 2 } as never);
    expect(c.som.getObject(BULWARK)).toBeDefined();
    expect(c.revived).toEqual([BULWARK]);
    expect(c.applied).toEqual([]);
    expect(c.queue.size).toBe(1);
    // ACE sends the item's CreateObject next: the event applies then.
    c.handleCreate(createData(SWORD, { name: 'Sword', itemType: 1, wielderId: BULWARK, physicsParentId: BULWARK, parentLocation: 1, currentWieldedLocation: 1, position: null }));
    expect(c.applied).toEqual([`parent ${BULWARK.toString(16)}`]);
  });

  it('a new item created into a released holder\'s hand re-makes the holder first', () => {
    const c = releasedFellow();
    c.handleCreate(createData(SWORD, { name: 'Sword', itemType: 1, wielderId: BULWARK, physicsParentId: BULWARK, parentLocation: 1, currentWieldedLocation: 1, position: null }));
    expect(c.revived).toEqual([BULWARK]);
    expect(c.som.getObject(BULWARK)).toBeDefined();
    expect(c.som.getObject(SWORD)?.wielderId).toBe(BULWARK);
    expect(c.queue.size).toBe(0);
  });

  it('a guid that was never released is queued as before (a create may be on the way)', () => {
    const c = client();
    c.handlers.onUpdatePosition!(posMsg(OTHER, CELL_NEAR, 9));
    expect(c.som.getObject(OTHER)).toBeUndefined();
    expect(c.queue.size).toBe(1);
    expect(c.revived).toEqual([]);
    c.handleCreate(createData(OTHER, { name: 'Late' }));
    expect(c.applied).toEqual([`position ${OTHER.toString(16)}`]);
  });

  it('a message for an OLDER instance than the released record does not re-make it', () => {
    const c = releasedFellow(); // record instance 5
    c.handlers.onUpdatePosition!(posMsg(BULWARK, CELL_NEAR, 9, 3));
    expect(c.som.getObject(BULWARK)).toBeUndefined();
    expect(c.revived).toEqual([]);
    expect(c.som.releasedRecordCount).toBe(1);
  });

  it('a server DeleteObject for a released guid drops its record, so a later message cannot re-make it', () => {
    const c = releasedFellow();
    c.handlers.onObjectDelete!({ guid: BULWARK, instanceSequence: 5 });
    expect(c.som.releasedRecordCount).toBe(0);
    expect(c.revived).toEqual([]);
    // Deliberate: the delete itself still queues, as retail's QueueBlobForObject does; only the record goes.
    expect(c.queue.size).toBe(1);
    c.handlers.onUpdatePosition!(posMsg(BULWARK, CELL_NEAR, 9));
    expect(c.som.getObject(BULWARK)).toBeUndefined();
    expect(c.revived).toEqual([]);
  });

  it('a DeleteObject of an OLDER instance keeps the newer record; one of its own instance drops it', () => {
    const c = releasedFellow(); // record instance 5
    c.handlers.onObjectDelete!({ guid: BULWARK, instanceSequence: 3 });
    expect(c.som.releasedRecordCount).toBe(1);
    c.handlers.onObjectDelete!({ guid: BULWARK, instanceSequence: 5 });
    expect(c.som.releasedRecordCount).toBe(0);
  });

  it('a message for a NEWER instance than the record queues for that instance\'s create and keeps the record (no stale ghost)', () => {
    const c = releasedFellow(); // record instance 5
    c.handlers.onUpdatePosition!(posMsg(BULWARK, CELL_NEAR, 9, 6));
    expect(c.som.getObject(BULWARK)).toBeUndefined();
    expect(c.revived).toEqual([]);
    expect(c.queue.size).toBe(1);
    expect(c.som.releasedRecordCount).toBe(1);
    // its own create arrives: the queued position applies to the new instance, and the old record goes
    c.handleCreate(createData(BULWARK, { name: 'Claude Bulwark', timestamps: stamps({ Instance: 6 }) }));
    expect(c.som.getObject(BULWARK)?.instanceSequence).toBe(6);
    expect(c.applied).toEqual([`position ${BULWARK.toString(16)}`]);
    expect(c.som.releasedRecordCount).toBe(0);
  });

  it('an object the client knows without a world record is not revived from a stale record', () => {
    const c = releasedFellow();
    c.knownElsewhere.add(BULWARK);
    c.handlers.onUpdatePosition!(posMsg(BULWARK, CELL_NEAR, 9));
    expect(c.revived).toEqual([]);
    expect(c.som.getObject(BULWARK)).toBeUndefined();
    expect(c.som.releasedRecordCount).toBe(1);
    expect(c.applied).toEqual([`position ${BULWARK.toString(16)}`]); // applied as for any known-elsewhere guid
  });

  it('a ParentEvent with both the holder\'s and the item\'s records kept re-makes the item once, with the holder', () => {
    const c = releasedFellow(true);
    c.handlers.onParentEvent!({ creatureGuid: BULWARK, wieldedGuid: SWORD, parentLocation: 1, placement: 0, instanceSequence: 5, positionSequence: 2 } as never);
    expect(c.revived).toEqual([BULWARK, SWORD]);
    expect(c.applied).toEqual([`parent ${BULWARK.toString(16)}`]);
    expect([...c.som.getAllObjects().keys()].sort()).toEqual([BULWARK, SWORD].sort());
    expect(c.som.getObject(SWORD)?.wielderId).toBe(BULWARK);
    expect(c.som.releasedRecordCount).toBe(0);
    expect(c.queue.size).toBe(0);
  });

  it('a position, then a delete: re-made, then removed, in arrival order', () => {
    const c = releasedFellow();
    c.handlers.onUpdatePosition!(posMsg(BULWARK, CELL_NEAR, 9));
    c.handlers.onObjectDelete!({ guid: BULWARK, instanceSequence: 5 });
    expect(c.som.getObject(BULWARK)).toBeUndefined();
    expect(c.applied).toEqual([`position ${BULWARK.toString(16)}`, `delete ${BULWARK.toString(16)}`]);
  });

  it('a monster that died out of sight (the server never speaks of it again) stays gone', () => {
    const c = releasedFellow();
    c.at(200);
    c.pump();
    expect(c.som.getObject(BULWARK)).toBeUndefined();
    expect(c.queue.size).toBe(0);
  });
});
