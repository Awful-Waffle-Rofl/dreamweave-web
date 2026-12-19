/**
 * A door Setup's geometry for the closed-door gate rule (closedDoorGates.ts), three-free: the box of its parts at the Resting placement in the root's local frame (the renderer's Y-up
 * axes, ObjScale 1), and whether any drawn surface lets the scene behind it show. Read from the dats through lookups the host injects, so a test hands in plain tables.
 *
 * The Resting placement is the closed door's pose: a door at rest in Off stands at the frame the Setup builds it at (the swing is the link animation to On and back). A door whose
 * closed pose differs from Resting only makes the box a worse fit, which can only make the coverage test fail (the gate stays open), never block a doorway it does not fill.
 */
import type { Out } from './math/types.js';
import { box3 } from './math/index.js';
import { acFrameMatrixInto } from './acFrame.js';
import { PLACEMENT_RESTING } from './SetupModelGroup.js';
import { resolveSetupParts, type SetupPartsSource } from './setupParts.js';
import { surfaceSeeThrough, type DoorGeometry } from './closedDoorGates.js';

/** What the resolver reads of the dats. A lookup that cannot read its file (a streamed-DAT miss) answers null; the resolver then answers null and is asked again later. */
export interface DoorGeometrySource {
  /** The Setup's parts and placement frames, or null when it is not readable. */
  setupOf(setupId: number): SetupPartsSource | null;
  /** Writes a GfxObj's local vertex box ([minX, minY, minZ, maxX, maxY, maxZ], the geometry's own Y-up axes) to `out`: true; false when it draws nothing; null when it is not readable. */
  gfxBox(gfxObjId: number, out: Out): boolean | null;
  /** The surface ids (0x08xxxxxx) the GfxObj draws with, or null when it is not readable. */
  gfxSurfaces(gfxObjId: number): readonly number[] | null;
  /** A surface's SurfaceType bits, or null when it is not readable. */
  surfaceType(surfaceId: number): number | null;
}

const partM = new Float64Array(16);
const local = new Float64Array(6);
const part = new Float64Array(6);

/**
 * The door Setup's geometry, or null when it cannot be known yet (the Setup, a part's GfxObj or one of its surfaces is unreadable, or no part draws anything): a door with no geometry
 * never blocks.
 */
export function resolveDoorGeometry(setupId: number, src: DoorGeometrySource): DoorGeometry | null {
  const setup = src.setupOf(setupId);
  if (!setup) return null;
  const acc = box3.makeEmpty(new Float64Array(6));
  let any = false;
  let seeThrough = false;
  const seen = new Set<number>();
  for (const p of resolveSetupParts(setup, PLACEMENT_RESTING)) {
    const has = src.gfxBox(p.gfxObjId, local);
    if (has === null) return null;
    if (!has) continue; // a part with no triangles draws nothing
    acFrameMatrixInto(partM, p.frame.origin, p.frame.orientation, p.scale);
    box3.applyMatrix4(part, local, partM);
    for (let i = 0; i < 3; i++) { if (part[i] < acc[i]) acc[i] = part[i]; if (part[3 + i] > acc[3 + i]) acc[3 + i] = part[3 + i]; }
    any = true;
    const surfaces = src.gfxSurfaces(p.gfxObjId);
    if (surfaces === null) return null;
    for (const sid of surfaces) {
      if (sid === 0 || seen.has(sid)) continue;
      seen.add(sid);
      const t = src.surfaceType(sid);
      if (t === null) return null;
      if (surfaceSeeThrough(t)) seeThrough = true;
    }
  }
  if (!any) return null;
  return { box: acc, seeThrough };
}
