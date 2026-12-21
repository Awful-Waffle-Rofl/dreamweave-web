/**
 * DreamWeave perf (W3, owner decision 2026-12-19): the closed-door gate rule. When every door standing in a building doorway is closed and opaque, the rooms behind that doorway are not
 * drawn from outside; the doorway's punch, the door's own parts and the entry cell(s) directly behind the doorway stay.
 *
 * The decision is world-geom's (closedDoorGates.ts: door state, pairing, coverage, hysteresis) and the gate rule is applySurfaceCellVisibility's (`SurfaceView.closedDoorGates`: a blocked
 * gate contributes only its entry cells, another open gate keeps what it reaches). This module is the host side: it reads the doors from ServerObjectManager, resolves a door Setup's box
 * and see-through flag from the dats, owns the tracker and hands the pass the blocked set. It acts at the GATE level, like the far-interior rule, and uses nothing of the per-part doorway
 * cull (doorwayCull.ts, `?doorwaycull=`) or its flood: the cull can be off and this rule still holds.
 *
 * `?doorclose=` : on by default in the DreamWeave edition (it only removes draws behind a door that is shut); `?doorclose=0` turns it off; `=1` is honoured only where URL overrides are.
 */
import type { SurfaceCellBlock, BuildingGate } from '@ac/world-geom/buildingGates.js';
import { DoorTracker, gateFootprint, type DoorGeometry, type DoorProbe, type DoorStats } from '@ac/world-geom/closedDoorGates.js';
import { resolveDoorGeometry, type DoorGeometrySource } from '@ac/world-geom/doorGeometry.js';
import { pagePerfSwitch } from '../perf/perfSwitch.js';

/** The DreamWeave edition's default for `?doorclose=`. */
export const CLOSED_DOOR_DREAMWEAVE_DEFAULT = true;

/** `?doorclose=`: a doorway whose doors are all closed and opaque draws nothing but its entry cells behind it. */
export const closedDoorOn: () => boolean = pagePerfSwitch('doorclose', CLOSED_DOOR_DREAMWEAVE_DEFAULT);

/** A door whose Setup could not be read yet is asked again after this many updates. */
const GEOMETRY_RETRY_FRAMES = 60;

/** What the host wiring needs. */
export interface ClosedDoorDeps {
  /** ServerObjectManager.collectDoors. */
  collectDoors(out: DoorProbe[], geometryOf: (setupId: number) => DoorGeometry | null): void;
  /** The dat lookups the door Setups are read through. */
  source: DoorGeometrySource;
}

/** A gate's footprint: only a gate whose punch covers every doorway polygon is ever paired (an incomplete punch cannot vouch that the doors fill the whole doorway). */
export function gateFootprintOf(g: BuildingGate) {
  return g.punchComplete === true ? gateFootprint(g, g.punch?.tris) : null;
}

export class ClosedDoorGates {
  private readonly tracker = new DoorTracker<BuildingGate>();
  private readonly probes: DoorProbe[] = [];
  private readonly geometry = new Map<number, { geom: DoorGeometry | null; retryAt: number }>();
  private updates = 0;
  /** Debug (the twin's bisect): only the first `limit` blocked gates take effect. Infinity = all. */
  limit = Infinity;
  private gateSource: Map<number, SurfaceCellBlock> | null = null;
  private readonly geometryOf = (setupId: number): DoorGeometry | null => {
    let e = this.geometry.get(setupId);
    if (!e || (e.geom === null && this.updates >= e.retryAt)) {
      e = { geom: resolveDoorGeometry(setupId, this.deps.source), retryAt: this.updates + GEOMETRY_RETRY_FRAMES };
      this.geometry.set(setupId, e);
    }
    return e.geom;
  };
  private readonly gatesOf = (): Iterable<BuildingGate> => {
    const out: BuildingGate[] = [];
    if (this.gateSource) for (const b of this.gateSource.values()) if (b.gates) out.push(...b.gates);
    return out;
  };

  constructor(private readonly deps: ClosedDoorDeps) {}

  /** The latest update's counters (`blockedGates` is the gates the rule blocked). */
  get stats(): Readonly<DoorStats> { return this.tracker.stats; }

  /**
   * One update per surface-cell pass: read the doors, run the tracker over the loaded blocks' gates and return the blocked set (the tracker's own, valid until the next call).
   * `generation` changes when the loaded blocks' gates change (the door pairing is cached per generation).
   */
  update(blocks: Map<number, SurfaceCellBlock>, generation: number): ReadonlySet<object> {
    this.updates++;
    this.gateSource = blocks;
    this.deps.collectDoors(this.probes, this.geometryOf);
    this.tracker.update(this.probes, this.gatesOf, generation, gateFootprintOf);
    this.gateSource = null;
    const blocked = this.tracker.blocked;
    if (this.limit >= blocked.size) return blocked;
    const some = new Set<object>(); let n = 0;
    for (const g of blocked) { if (n++ >= this.limit) break; some.add(g); }
    return some;
  }

  /** The gates blocked by the latest update, in the order `limit` takes them: their punch centre (renderer frame), cell counts and the worst door gap (m). For the live reports. */
  describeBlocked(): { index: number; centre: number[]; cells: number; entryCells: number; gap: number }[] {
    const out: { index: number; centre: number[]; cells: number; entryCells: number; gap: number }[] = [];
    let i = 0;
    for (const g of this.tracker.blocked) {
      const t = g.punch?.tris; let cx = 0, cy = 0, cz = 0, n = 0;
      if (t) for (let k = 0; k + 2 < t.length; k += 3) { cx += t[k]; cy += t[k + 1]; cz += t[k + 2]; n++; }
      out.push({ index: i++, centre: n ? [cx / n, cy / n, cz / n].map((v) => Math.round(v * 100) / 100) : [], cells: g.cells.length, entryCells: g.entryCells?.length ?? 0, gap: Math.round((this.tracker.gaps.get(g) ?? 0) * 1000) / 1000 });
    }
    return out;
  }

  /** The rule is off: forget the doors (a door must read closed again for the hysteresis once the rule is back on) and the blocked set. */
  clear(): void { this.tracker.clear(); this.probes.length = 0; }
}
