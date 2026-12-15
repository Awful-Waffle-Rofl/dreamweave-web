import { ObjectRecord, ObjectRecordStore } from '@ac/world-geom/records/objectRecord.js';
import type { ParticleSkyPass } from './ParticleSystem.js';
import { markStaticAnchor, unmarkStaticAnchor } from './ScriptAnchors.js';

/**
 * C14z: the script anchor of a SETUP sky object (a Setup in a day group's timeline whose DefaultScript carries the weather sounds and the sky particle spawners). It is an
 * `ObjectRecord` of a private store (so the script player keys its tables by it like any other anchor, and rides its pose, scale and spin on the record: it is marked a static
 * anchor), with this side record holding what only the sky anchors have. There is no three node: SkyboxRenderer creates the anchor when a day group is built, the sky tick writes
 * `info.frame`, and the anchor goes back here when the group is rebuilt (`releaseSkyAnchor`).
 */

/** GameSky::UpdatePosition's frame for one sky object (see SkyboxRenderer `skyObjectFrame`): `cell` is the viewer landblock's world origin, `local` the frame origin inside it. */
export interface SkyAnchorFrame {
  local: { x: number; y: number; z: number; set(x: number, y: number, z: number): unknown };
  cell: { x: number; y: number; z: number; set(x: number, y: number, z: number): unknown };
}

/** What a sky anchor carries beyond its record. */
export interface SkyAnchorInfo {
  /** The carrier's properties (afterWorld = & 1, weather = & 4, & 8): the acgl2 weather emitters rebuild its retail frame from them. */
  readonly props: number;
  /** Enhanced clear nights keeps retail cover on a day group with weather. */
  readonly weather: boolean;
  /** The sky object's physics frame (updated with the viewer). */
  readonly frame: SkyAnchorFrame;
  /** The pass its emitters draw in. */
  readonly pass: ParticleSkyPass;
  /** The anchor's world place (the sky set, a little off the camera): where its scripts fire sounds. */
  readonly position: { x: number; y: number; z: number };
  /** Whether the anchor is still in the sky (false once the group that made it was rebuilt). */
  alive: boolean;
}

const store = new ObjectRecordStore();
const infos = new WeakMap<ObjectRecord, SkyAnchorInfo>();
let nextGuid = 1;

/** A new sky anchor for `info`. */
export function createSkyAnchor(info: SkyAnchorInfo): ObjectRecord {
  const rec = store.acquire(nextGuid++);
  markStaticAnchor(rec);
  infos.set(rec, info);
  return rec;
}

/** The sky data of `rec`, or undefined when it is not a sky anchor (or has been released). */
export function skyAnchorInfo(rec: ObjectRecord): SkyAnchorInfo | undefined {
  return infos.get(rec);
}

/** `rec` is gone from the sky: the script player must have stopped it first (`stopForAnchor`). */
export function releaseSkyAnchor(rec: ObjectRecord): void {
  const info = infos.get(rec);
  if (info === undefined) return;
  info.alive = false;
  infos.delete(rec);
  unmarkStaticAnchor(rec);
  store.remove(rec.guid);
}
