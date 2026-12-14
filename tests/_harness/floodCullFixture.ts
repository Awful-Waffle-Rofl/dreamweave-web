import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { ServerObjectManager, type ServerObject } from '../../packages/renderer/src/world/ServerObjectManager.ts';

/** The slice of a scene root the host's cull reads (a three Object3D has all of it; the fixture needs no three). */
export interface RootLike { visible: boolean; userData: Record<string, unknown>; parent: unknown }

/** A ServerObjectManager over `scene` (default: a plain stand-in with `add` / `remove` only); a root counts as a scene child when its `parent` is this scene. */
export function makeSom(scene: { add(...a: never[]): unknown; remove(...a: never[]): unknown } = { add: () => {}, remove: () => {} }): { som: ServerObjectManager; scene: typeof scene } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { som: new ServerObjectManager({} as any, {} as any, scene as any), scene };
}

/** One server object standing in `cell` (a full env-cell id, 0 = outdoors) with a record that starts drawn, as the host leaves a new root. */
export function addObject(som: ServerObjectManager, scene: object, guid: number, cell: number, mesh?: RootLike): ServerObject {
  const root: RootLike = mesh ?? { visible: true, userData: { objCellId: cell }, parent: scene };
  const record = new ObjectRecord();
  record.drawn = true;
  record.geometry = true; // a built root: its build produced parts
  record.cellId = cell | 0;
  const o = {
    guid, name: '', weenieClassId: 0, setupId: 0, iconId: 0, itemType: 0, physicsState: 0, position: null, worldX: 0, worldY: 0, worldZ: 0,
    radarColor: 0, radarBehavior: 0, usable: 0, targetType: 0, useRadius: 0.6, stackSize: 0, mesh: root, record, basePalette: 0,
    subPalettes: [], textureChanges: [], animPartChanges: [], motionTableId: 0, soundTableId: 0, objectDescFlags: 0, wielderId: 0, wieldedLocation: 0,
    parentLocation: 0, collisionRadius: 0, blockRadius: 0, collisionHeight: 0, cellId: cell & 0xffff, objCellId: cell, healthCurrent: 0, healthMax: 0,
    staminaCurrent: 0, staminaMax: 0, manaCurrent: 0, manaMax: 0, lastStateSequence: -1, lastVisualDescSeq: -1,
  } as unknown as ServerObject;
  som.getAllObjects().set(guid, o);
  return o;
}

/** What the host does at the start of a frame before the cull: the record and the culled flag back to a plain drawn object (updateInteriorVisibility's reset). */
export function newFrame(som: ServerObjectManager): void {
  for (const o of som.getAllObjects().values()) { o._culledByCell = false; if (o.record) o.record.drawn = true; }
}
