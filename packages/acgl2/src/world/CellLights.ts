/**
 * The DAT lights of the env cells (M2, A2.5): where retail's static light pool comes from, and what one frame of it feeds.
 *
 * A cell stab whose Setup has LightInfo entries (torch sconces, braziers, lamps) is a STATIC point light source (`CPartArray::InitLights` @ 00518c00: a stab is a
 * static physics object). `CellLoader` computes each stab's lights ONCE at load, in the renderer's world frame (f64), and files them per cell in a `CellLightStore`:
 * eight numbers per light, x y z (world, render axes), r g b (the raw DAT colour bytes / 255), intensity, falloff. The light's position is the object frame applied to the
 * LightInfo offset only (the deleted three.js path, `EnvCellRenderer.attachDatLights`, ignored the LightInfo orientation too).
 *
 * Per frame `CellLightGather.gather` takes the cells the host says count (`CellFrame.pool`), keeps the nearest `cap` lights to the camera (retail:
 * `Render::insert_light` keeps the nearest `max_static_lights`, 40 at deg_mul 0 up to 60; here the camera stands for the player), nearest first, into the
 * `StaticLightPool` that `CellBakeCache` bakes against and `Acgl2` also feeds to the Lights block for the cells' objects.
 */
import { MAX_STATIC_LIGHTS, STATIC_LIGHT_STRIDE, type StaticLightPool } from './CellBake.js';
import type { LightList } from './ObjectLights.js';

/** Floats per light in a store entry: x, y, z, r, g, b, intensity, falloff (the `StaticLightPool.add` order). */
export const CELL_LIGHT_FLOATS = STATIC_LIGHT_STRIDE;

export class CellLightStore {
  private readonly byCell = new Map<number, Float64Array>();
  /** Set a cell's lights (a flat array of CELL_LIGHT_FLOATS per light); an empty or null entry removes it. */
  set(cellId: number, lights: Float64Array | null): void {
    if (lights && lights.length > 0) this.byCell.set(cellId | 0, lights); else this.byCell.delete(cellId | 0);
  }
  delete(cellId: number): void { this.byCell.delete(cellId | 0); }
  /** Keyed by the id as an int32: an id above 2^31 read from a Uint32Array is a double, and a double Map key boxes a heap number per lookup. */
  get(cellId: number): Float64Array | undefined { return this.byCell.get(cellId | 0); }
  get size(): number { return this.byCell.size; }
}

export class CellLightGather {
  private readonly bestD = new Float64Array(MAX_STATIC_LIGHTS);
  private readonly bestArr: Array<Float64Array | null> = new Array(MAX_STATIC_LIGHTS).fill(null);
  private readonly bestOff = new Int32Array(MAX_STATIC_LIGHTS);

  constructor(readonly store: CellLightStore) {}

  /**
   * Fill `out` (cleared first) with the nearest `cap` lights (cap <= MAX_STATIC_LIGHTS) of the cells `ids[0 .. count)` to `cam`, nearest first; equal distances keep
   * the order they were met in. Allocates nothing. Returns the number of lights taken.
   */
  gather(ids: ArrayLike<number>, count: number, cam: ArrayLike<number>, cap: number, out: StaticLightPool, extra: LightList | null = null): number {
    out.clear();
    const limit = cap < MAX_STATIC_LIGHTS ? (cap < 0 ? 0 : cap) : MAX_STATIC_LIGHTS;
    if (limit === 0) return 0;
    const cx = cam[0], cy = cam[1], cz = cam[2];
    const bd = this.bestD, ba = this.bestArr, bo = this.bestOff;
    let n = 0;
    for (let c = 0; c <= count; c++) {
      // `extra` (the static lights of server objects standing in the pool cells, A3.4) is met last, as one more source of the same records.
      const arr = c < count ? this.store.get(ids[c]) : extra !== null && extra.count > 0 ? extra.data : undefined;
      if (!arr) continue;
      const end = c < count ? arr.length : extra!.count * CELL_LIGHT_FLOATS;
      for (let o = 0; o + CELL_LIGHT_FLOATS <= end; o += CELL_LIGHT_FLOATS) {
        const dx = arr[o] - cx, dy = arr[o + 1] - cy, dz = arr[o + 2] - cz;
        const d = dx * dx + dy * dy + dz * dz;
        if (n === limit && !(d < bd[n - 1])) continue;
        let j = n < limit ? n++ : n - 1;
        while (j > 0 && bd[j - 1] > d) { bd[j] = bd[j - 1]; ba[j] = ba[j - 1]; bo[j] = bo[j - 1]; j--; }
        bd[j] = d; ba[j] = arr; bo[j] = o;
      }
    }
    for (let i = 0; i < n; i++) {
      const a = ba[i]!, o = bo[i];
      out.add(a[o], a[o + 1], a[o + 2], a[o + 3], a[o + 4], a[o + 5], a[o + 6], a[o + 7]);
      ba[i] = null;
    }
    return n;
  }
}
