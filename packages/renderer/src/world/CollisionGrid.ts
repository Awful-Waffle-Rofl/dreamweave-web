/**
 * REND.scenery-collision-never-removed — a uniform XZ hash grid over the
 * collision sources DungeonCollision holds, so a movement / floor query only
 * visits the sources whose footprint can reach the query point instead of
 * every source ever registered.
 *
 * Behaviour-preserving by construction: an entry is filed under every grid
 * cell its (conservative) XZ bounding disc touches, a query collects every
 * entry filed under the cells its own disc/box touches, and the result comes
 * back in REGISTRATION order (`seq`), which is the order the old Map scans
 * visited them in — so the first hit a scan returns is the same hit.
 */
export interface GridEntry {
  /** Registration order (first insert of the key; re-registering a key keeps it, like Map.set). */
  seq: number;
  /** Grid cells this entry is filed under (null = unbounded, always returned). */
  gridCells: number[] | null;
  /** The last queryBox that collected this entry: how one filed under several cells is told apart from a new one. `insert` starts it at 0, queryBox writes it. */
  queryStamp?: number;
}

/** Grid pitch: one outdoor land cell (LandDefs square_length 24 m). */
export const COLLISION_GRID_SIZE = 24;

/** Keeps grid coordinates non-negative for the packed key (world X/Z are 0..49152). */
const KEY_OFFSET = 32768;

function cellKey(ix: number, iz: number): number {
  return (ix + KEY_OFFSET) * 65536 + (iz + KEY_OFFSET);
}

/**
 * The stamp of the latest queryBox, across every grid: a query stamps each entry it collects, and an entry already carrying
 * its stamp is one it has met under another cell. One counter for all grids so an entry filed in two of them is never
 * mistaken for already seen. A query runs start to finish without calling out, so two never overlap.
 */
let latestQueryStamp = 0;

export class CollisionGrid<T extends GridEntry> {
  private readonly grid = new Map<number, Set<T>>();
  private readonly unbounded = new Set<T>();

  constructor(private readonly size = COLLISION_GRID_SIZE) {}

  /** File `entry` under the cells its XZ disc (cx, cz, radius) touches; non-finite discs are unbounded. */
  insert(entry: T, cx: number, cz: number, radius: number): void {
    this.remove(entry);
    // Every entry gets the field here, with the others, so no entry changes shape the first time a query stamps it.
    if (entry.queryStamp === undefined) entry.queryStamp = 0;
    if (!Number.isFinite(cx) || !Number.isFinite(cz) || !Number.isFinite(radius) || radius < 0) {
      entry.gridCells = null;
      this.unbounded.add(entry);
      return;
    }
    const keys: number[] = [];
    const x0 = Math.floor((cx - radius) / this.size);
    const x1 = Math.floor((cx + radius) / this.size);
    const z0 = Math.floor((cz - radius) / this.size);
    const z1 = Math.floor((cz + radius) / this.size);
    for (let ix = x0; ix <= x1; ix++) {
      for (let iz = z0; iz <= z1; iz++) {
        const k = cellKey(ix, iz);
        let set = this.grid.get(k);
        if (!set) { set = new Set(); this.grid.set(k, set); }
        set.add(entry);
        keys.push(k);
      }
    }
    entry.gridCells = keys;
  }

  remove(entry: T): void {
    if (entry.gridCells === null) {
      this.unbounded.delete(entry);
      return;
    }
    for (const k of entry.gridCells) {
      const set = this.grid.get(k);
      if (!set) continue;
      set.delete(entry);
      if (set.size === 0) this.grid.delete(k);
    }
    entry.gridCells = [];
  }

  /**
   * Entries whose cells touch the XZ box [xMin,xMax]×[zMin,zMax], in registration order, each once, in a new array the caller
   * may keep or change (or, with `into`, in that scratch array, which is cleared first).
   *
   * This is the hottest call of a collision query (a Patrol replay spent 21% of its self time here), so it allocates only the
   * answer: no Set, no spread, no comparator closure unless the order needs fixing. It collects in the order the old Set did
   * (the unbounded entries, then each cell's entries in cell order, an entry at its first sighting) and sorts by `seq` only
   * when that order is not already non-decreasing; Array.sort is stable, so equal `seq` keep that collection order either way.
   */
  queryBox(xMin: number, xMax: number, zMin: number, zMax: number, into?: T[]): T[] {
    const stamp = ++latestQueryStamp;
    const out: T[] = into ?? [];
    if (into) out.length = 0;
    for (const e of this.unbounded) { e.queryStamp = stamp; out.push(e); }
    const x0 = Math.floor(xMin / this.size);
    const x1 = Math.floor(xMax / this.size);
    const z0 = Math.floor(zMin / this.size);
    const z1 = Math.floor(zMax / this.size);
    for (let ix = x0; ix <= x1; ix++) {
      for (let iz = z0; iz <= z1; iz++) {
        const set = this.grid.get(cellKey(ix, iz));
        if (set) for (const e of set) if (e.queryStamp !== stamp) { e.queryStamp = stamp; out.push(e); }
      }
    }
    for (let i = 1; i < out.length; i++) {
      if (out[i - 1].seq > out[i].seq) return out.sort((a, b) => a.seq - b.seq);
    }
    return out;
  }

  /**
   * Whether queryDisc(x, z, pad) returns `entry`, which is in this grid under the disc (cx, cz, radius): insert's and
   * queryBox's own cell arithmetic, without running the query (DungeonCollision.sweepListed).
   */
  discQueried(entry: T, cx: number, cz: number, radius: number, x: number, z: number, pad: number): boolean {
    if (entry.gridCells === null) return true;
    const size = this.size;
    return Math.floor((cx - radius) / size) <= Math.floor((x + pad) / size) && Math.floor((cx + radius) / size) >= Math.floor((x - pad) / size)
      && Math.floor((cz - radius) / size) <= Math.floor((z + pad) / size) && Math.floor((cz + radius) / size) >= Math.floor((z - pad) / size);
  }

  /** Entries whose cells touch the XZ disc (x, z, radius), in registration order. `into`: a caller's scratch array, cleared and filled (no allocation per query). */
  queryDisc(x: number, z: number, radius: number, into?: T[]): T[] {
    return this.queryBox(x - radius, x + radius, z - radius, z + radius, into);
  }
}
