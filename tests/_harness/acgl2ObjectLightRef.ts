/**
 * Reference for retail's per-object light choice, written from the decompiled client and NOT from acgl2's own code, so a golden built on it can disagree with
 * the renderer. Retail build 11.4186, cited as `Name @ addr`:
 *
 * - `RenderDeviceD3D::DrawMeshInternal @ 0059f360` calls `Render::minimize_object_lighting @ 0054d480` for every part drawn while `Render::useSunlight` is 0, which
 *   is every draw after `PView::DrawCells @ 005a4840` calls `Render::useSunlightSet(0)` (the objects in the cells the player sees). The landscape draw runs under
 *   `useSunlightSet(1)` (`SmartBox::RenderNormalMode @ 00453aa0`, `PView::DrawCells`), where the sun is the only active light.
 * - The test is per PART: `Render::viewconeCheck @ 0054c250` (from `RenderDeviceD3D::DrawMesh @ 005a0860`) sets `local_object_center` / `local_object_radius` to the
 *   part's `CGfxObj::drawing_sphere` (the root sphere of the DRAWING BSP, `CGfxObj::Serialize @ 00534970`) times `object_scale`, moved through the part's frame. The GfxObj is the one
 *   DRAWN (a part with degrade info draws a level's own GfxObj: level 0 at close range, and its sphere differs from the part's own, 0.1937 against 0.1868 for human part 11):
 *   the caller's `gfxOf` returns it.
 * - Dynamic lights first, in the order of `world_lights.sorted_dynamic_lights` (nearest the player first, `Render::insert_light @ 0054d1b0`), each taken while fewer
 *   than 8 are chosen and `Render::remove_object_light @ 0054c1b0` says it reaches (`d^2 - (falloff + radius)^2 < 0.0002`; a non-point light always does).
 *   Then the static lights (`sorted_static_lights`, same order rule) by the same reach test while fewer than 8 are chosen in total.
 * - `0.0002` is read from the instruction stream of 0054d480: `0.0002 <= d2 - (falloff + r)^2` means "not used".
 */
import type { SetupModel } from '../../packages/dat-parser/src/file-types/SetupModel.js';
import type { GfxObj } from '../../packages/dat-parser/src/file-types/GfxObj.js';
import { resolveSetupParts } from '../../packages/world-geom/src/index.js';

export type V3 = [number, number, number];
export interface RefLight { pos: V3; rgb: V3; intensity: number; falloff: number }
export const REACH_EPS = 0.0002;
export const HW_LIGHTS = 8;

export const dist2 = (a: V3, b: V3): number => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

/** `remove_object_light` negated: the light is kept for a part whose drawing sphere is (c, r). */
export function reachesPart(l: RefLight, c: V3, r: number): boolean {
  const f = l.falloff + r;
  return !(REACH_EPS <= dist2(l.pos, c) - f * f);
}

/** `insert_light`: ascending distance to the player, a later light after an equal one, a full list drops the farthest (the new one when it is the farthest). */
export function sortedPool(lights: readonly RefLight[], player: V3, cap: number): RefLight[] {
  const out: Array<{ l: RefLight; d: number }> = [];
  for (const l of lights) {
    const d = dist2(l.pos, player);
    let i = 0;
    while (i < out.length && !(d < out[i].d)) i++;
    if (out.length === cap && i === out.length) continue;
    out.splice(i, 0, { l, d });
    if (out.length > cap) out.pop();
  }
  return out.map((e) => e.l);
}

/** `minimize_object_lighting`: indices (into the two sorted lists) of the lights one part draws with. */
export function pickForPart(dyn: readonly RefLight[], stat: readonly RefLight[], c: V3, r: number): { dyn: number[]; stat: number[] } {
  const d: number[] = [], s: number[] = [];
  let used = 0;
  for (let i = 0; i < dyn.length; i++) if (used < HW_LIGHTS && reachesPart(dyn[i], c, r)) { d.push(i); used++; }
  for (let i = 0; i < stat.length; i++) if (used < HW_LIGHTS && reachesPart(stat[i], c, r)) { s.push(i); used++; }
  return { dyn: d, stat: s };
}

/** Rotate `v` by the quaternion (w, x, y, z) with the textbook matrix. */
export function rotateQ(q: { w: number; x: number; y: number; z: number }, v: V3): V3 {
  const n = Math.hypot(q.w, q.x, q.y, q.z) || 1;
  const a = q.w / n, b = q.x / n, c = q.y / n, d = q.z / n;
  return [
    (1 - 2 * (c * c + d * d)) * v[0] + 2 * (b * c - a * d) * v[1] + 2 * (b * d + a * c) * v[2],
    2 * (b * c + a * d) * v[0] + (1 - 2 * (b * b + d * d)) * v[1] + 2 * (c * d - a * b) * v[2],
    2 * (b * d - a * c) * v[0] + 2 * (c * d + a * b) * v[1] + (1 - 2 * (b * b + c * c)) * v[2],
  ];
}

export interface PartSphere { partIndex: number; gfxId: number; centre: V3; radius: number }

/**
 * The drawing sphere of every part of `setupId` that has a drawing BSP, at the Resting placement, for an object whose frame is `pos` (render axes, Y up) turned by
 * `yaw` radians about +Y, with no ObjScale. AC (x, y, z) is render (x, z, y).
 */
export function partSpheres(setup: SetupModel, gfxOf: (id: number) => GfxObj | null, pos: V3, yaw: number): PartSphere[] {
  const out: PartSphere[] = [];
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  for (const p of resolveSetupParts(setup)) {
    const g = gfxOf(p.gfxObjId);
    const s = (g?.drawingBSP?.rootNode as { sphere?: { origin: { x: number; y: number; z: number }; radius: number } } | undefined)?.sphere;
    if (!s) continue;
    const sc = p.scale ?? { x: 1, y: 1, z: 1 };
    const local: V3 = [s.origin.x * sc.x, s.origin.y * sc.y, s.origin.z * sc.z];
    const r = rotateQ(p.frame.orientation, local);
    const ac: V3 = [p.frame.origin.x + r[0], p.frame.origin.y + r[1], p.frame.origin.z + r[2]];
    const rx = ac[0], ry = ac[2], rz = ac[1]; // render axes
    const centre: V3 = [pos[0] + cy * rx + sy * rz, pos[1] + ry, pos[2] - sy * rx + cy * rz]; // yaw about +Y
    out.push({ partIndex: p.partIndex, gfxId: p.gfxObjId, centre, radius: s.radius * Math.max(sc.x, sc.y, sc.z) });
  }
  return out;
}
