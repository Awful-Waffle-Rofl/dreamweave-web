/**
 * Hand-built inputs for the planner core's hermetic tests (no dats): a small dungeon graph and a graph loader that reads a script
 * of ids through the source it is given, reports a miss as an incomplete graph, and so drives the core's miss loop the way
 * cellPath.loadCellGraph does over a real landblock (one dependency level deeper per round).
 */
import type { CellDoor, CellGraph, FloorPoly, Vec3 } from '../../packages/renderer/src/agent/cellPath.ts';
import type { GraphLoader } from '../../packages/renderer/src/dreamweave/autoplay/planner/plannerCore.ts';

export const cellOf = (lb: number, n: number): number => ((lb | (0x100 + n)) >>> 0);

const square = (x0: number, y0: number, s: number): FloorPoly => ({
  pts: [{ x: x0, y: y0, z: 0 }, { x: x0 + s, y: y0, z: 0 }, { x: x0 + s, y: y0 + s, z: 0 }, { x: x0, y: y0 + s, z: 0 }],
  n: { x: 0, y: 0, z: 1 }, d: 0,
});

/**
 * A corridor of 6 cells of 20 m (start in the first): a tour of at least 2 points, and routable legs. `withExits`: an `exitFloors`
 * Map keyed by two of its door OBJECTS (as cellPath's groundExits builds it), which only a single structured clone keeps intact.
 */
export function smallGraph(lb: number, complete = true, withExits = false): CellGraph {
  const doors = new Map<number, CellDoor[]>();
  const floors = new Map<number, FloorPoly[]>();
  const centers = new Map<number, Vec3>();
  const N = 6;
  for (let i = 0; i < N; i++) { doors.set(cellOf(lb, i), []); floors.set(cellOf(lb, i), [square(i * 20, 0, 20)]); centers.set(cellOf(lb, i), { x: i * 20 + 10, y: 5, z: 1 }); }
  for (let i = 1; i < N; i++) {
    const a = cellOf(lb, i - 1), b = cellOf(lb, i), x = i * 20;
    doors.get(a)!.push({ a, b, at: { x, y: 5, z: 1.5 }, normal: { x: 1, y: 0, z: 0 }, height: 3, bottom: 0 });
    doors.get(b)!.push({ a: b, b: a, at: { x, y: 5, z: 1.5 }, normal: { x: -1, y: 0, z: 0 }, height: 3, bottom: 0 });
  }
  const g: CellGraph = { landblock: lb, doors, floors, centers, complete };
  if (withExits) {
    g.exitFloors = new Map();
    for (const d of [doors.get(cellOf(lb, 0))![0], doors.get(cellOf(lb, 3))![0]]) g.exitFloors.set(d, [square(d.at.x, d.at.y, 4), square(d.at.x + 4, d.at.y, 4)]);
  }
  return g;
}

/** The bytes the fake dats hold for an id (a recognisable copy per id). */
export const fakeBytes = (id: number): ArrayBuffer => new Uint8Array([id & 255, (id >>> 8) & 255, 7, 7]).buffer;

export interface Stage { cell?: number[]; portal?: number[] }

export interface ScriptedLoader {
  load: GraphLoader;
  /** Every call: the landblock, whether a LandHeightTable came, and what each stage read (bytes seen by id, null for a miss). */
  calls: Array<{ lb: number; table: boolean; stagesComplete: number }>;
  /** What the loader was handed for each id, in order of first sight (for "the bytes arrived intact" checks). */
  seen: Map<number, ArrayBuffer | null>;
}

/**
 * A loader over `stages`: stage k's ids are read only when stages 0..k-1 were all found (like environments after cells, gfxobjs
 * after setups). Every id of a stage is read before it stops on a miss (like the real loader's pass over the cells). The graph is
 * `graphFor(lb)` with `complete` false until every stage is found.
 */
export function scriptedLoader(stages: (lb: number) => Stage[], graphFor: (lb: number, complete: boolean) => CellGraph = smallGraph): ScriptedLoader {
  const calls: ScriptedLoader['calls'] = [];
  const seen = new Map<number, ArrayBuffer | null>();
  const load: GraphLoader = (cellDat, portalDat, lb, opts) => {
    let ok = true, done = 0;
    for (const st of stages(lb)) {
      let stageOk = true;
      for (const id of st.cell ?? []) { const b = cellDat.getFileData(id); seen.set(id, b); if (!b) stageOk = false; }
      for (const id of st.portal ?? []) { const b = portalDat.getFileData(id); seen.set(id, b); if (!b) stageOk = false; }
      if (!stageOk) { ok = false; break; }
      done++;
    }
    calls.push({ lb, table: !!opts?.landHeightTable, stagesComplete: done });
    return graphFor(lb, ok);
  };
  return { load, calls, seen };
}
