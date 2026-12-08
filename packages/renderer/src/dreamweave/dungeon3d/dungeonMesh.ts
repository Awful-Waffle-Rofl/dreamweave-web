/**
 * Dungeon 3D View, Task 4: the dungeon map as scene-space triangles, built in time slices (the biggest dungeon,
 * 0x00D1, has 19,523 polys; one step never runs past its budget by more than one poly). Pure data: no three.js.
 * Each poly is fan-triangulated from its first point (the map's polys are convex; a fan assumes it).
 */
import { SLICE_MIN_REMAINING_MS, type DungeonMap, type DungeonMapCell, type DungeonMapPoly } from '../../ui/maps/dungeonMapModel';
import { toScene, type V3 } from './dungeonFrame';

/** One floor's triangles, scene-space xyz, three floats per vertex. */
export interface DungeonFloorMesh { floor: Float32Array; stairs: Float32Array; walls: Float32Array }
/** `layers` lowest-first; `byLayer` has an entry for each. */
export interface DungeonMeshSet { layers: number[]; byLayer: Map<number, DungeonFloorMesh> }

interface Acc { floor: number[]; stairs: number[]; walls: number[] }

export function createDungeonMeshBuilder(map: DungeonMap): { step(timeRemaining: () => number): DungeonMeshSet | 'pending'; cancel(): void } {
  const layers = [...map.layers.keys()];
  const accs = new Map<number, Acc>(layers.map((l) => [l, { floor: [], stairs: [], walls: [] }]));
  let li = 0; let ci = 0; let pi = 0;
  let cancelled = false;
  let result: DungeonMeshSet | undefined;
  const v: V3 = { x: 0, y: 0, z: 0 };

  const push = (out: number[], p: DungeonMapPoly, i: number): void => {
    toScene(p.pts[i * 2]!, p.pts[i * 2 + 1]!, p.zs[i]!, v);
    out.push(v.x, v.y, v.z);
  };
  const addPoly = (acc: Acc, p: DungeonMapPoly): void => {
    const out = p.kind === 'floor' ? acc.floor : p.kind === 'stairs' ? acc.stairs : acc.walls;
    const n = p.zs.length;
    for (let i = 1; i + 1 < n; i++) { push(out, p, 0); push(out, p, i); push(out, p, i + 1); }
  };
  const cellsOf = (l: number): DungeonMapCell[] => map.layers.get(layers[l]!)!;
  const finish = (): DungeonMeshSet => {
    const byLayer = new Map<number, DungeonFloorMesh>();
    for (const l of layers) {
      const a = accs.get(l)!;
      byLayer.set(l, { floor: new Float32Array(a.floor), stairs: new Float32Array(a.stairs), walls: new Float32Array(a.walls) });
    }
    return { layers, byLayer };
  };

  return {
    step(timeRemaining) {
      if (cancelled) return 'pending';
      if (result) return result;
      while (li < layers.length) {
        const cells = cellsOf(li);
        if (ci >= cells.length) { li++; ci = 0; pi = 0; continue; }
        const polys = cells[ci]!.polys;
        if (pi >= polys.length) { ci++; pi = 0; continue; }
        addPoly(accs.get(layers[li]!)!, polys[pi++]!);
        if (timeRemaining() < SLICE_MIN_REMAINING_MS) break;
      }
      if (li < layers.length) {
        // Skip past trailing empty cells/layers so the last poly's step reports done.
        for (;;) {
          if (li >= layers.length) break;
          const cells = cellsOf(li);
          if (ci >= cells.length) { li++; ci = 0; pi = 0; continue; }
          if (pi >= cells[ci]!.polys.length) { ci++; pi = 0; continue; }
          return 'pending';
        }
      }
      result = finish();
      return result;
    },
    cancel() { cancelled = true; },
  };
}
