/**
 * The horizon ring record (C4-hz): the Enhanced `horizon` effect's drawn state. The gfx `horizon` feature (dreamweave/gfx/horizon) decides which sectors exist and builds each one's low-poly,
 * vertex-coloured geometry; it writes them here and says, in the before-hook phase of each frame, whether the ring is drawn (`shown`). acgl2's host adopter (dreamweave/acgl2/horizonAdopter.ts)
 * reads the record and mirrors it into acgl2's `HorizonRing`. Three-free: no THREE type, no renderer import.
 *
 * A sector is one fixed-grid cell of the ring: `positions`, `normals` and `colors` are float triples (Y-up world frame, as the renderer builds them) and `indices` are triangles wound for the
 * unmirrored right-handed view (front faces +y; acgl2's ring swaps two indices per triangle). A sector is replaced as a whole (`setHorizonSector` stamps it with a new `version`), never edited in
 * place, and the arrays are owned by the record from then on. `version` on the record is bumped by every change to the set of sectors, so a reader holding the same value has nothing to do.
 *
 * Per frame the writer only flips `shown`; a frame allocates nothing in the record.
 */

export interface HorizonSector {
  readonly key: number;
  /** Stamped by `setHorizonSector` from the record's own counter: unique for the record's lifetime, so a rebuilt sector never matches an older copy. */
  readonly version: number;
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly colors: Float32Array;
  readonly indices: Uint32Array;
}

export interface HorizonRingRecord {
  /** The ring is drawn this frame (the effect is on, the view is outdoors and not the map, an arrival has delivered terrain). False: the ring is absent. */
  shown: boolean;
  /** The sectors by key. Read-only to a reader; the writer uses the functions below. */
  readonly sectors: Map<number, HorizonSector>;
  /** Bumped by every `setHorizonSector`, `removeHorizonSector` and `clearHorizonRing` that changed something. */
  version: number;
  /** Triangles over all sectors. */
  triangles: number;
  /** The last sector stamp handed out. */
  stamp: number;
}

export function createHorizonRingRecord(): HorizonRingRecord {
  return { shown: false, sectors: new Map(), version: 0, triangles: 0, stamp: 0 };
}

/** The shared record the gfx `horizon` feature writes and acgl2's adopter reads. */
export const horizonRing: HorizonRingRecord = createHorizonRingRecord();

/** Put sector `key`'s geometry in the record (replacing any older one). The arrays are kept, not copied. */
export function setHorizonSector(r: HorizonRingRecord, key: number, positions: Float32Array, normals: Float32Array, colors: Float32Array, indices: Uint32Array): void {
  const old = r.sectors.get(key);
  if (old) r.triangles -= old.indices.length / 3;
  r.sectors.set(key, { key, version: ++r.stamp, positions, normals, colors, indices });
  r.triangles += indices.length / 3;
  r.version++;
}

/** Drop sector `key`. False when there was none. */
export function removeHorizonSector(r: HorizonRingRecord, key: number): boolean {
  const old = r.sectors.get(key);
  if (!old) return false;
  r.triangles -= old.indices.length / 3;
  r.sectors.delete(key);
  r.version++;
  return true;
}

/** Drop every sector and stop showing the ring (the effect went off, or a teleport). */
export function clearHorizonRing(r: HorizonRingRecord): void {
  r.shown = false;
  if (r.sectors.size === 0) return;
  r.sectors.clear();
  r.triangles = 0;
  r.version++;
}
