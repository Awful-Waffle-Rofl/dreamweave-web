/**
 * A portal polygon's plane and bounding sphere, three-free: the doorway gate geometry of a building (CBldPortal) and of a
 * cell (CCellPortal), AC world coordinates (x east, y north, z up). Carved out of renderer world/buildingCells.ts (which
 * re-exports it) so the portal flood in portalFlood.ts needs no renderer import.
 */

import type { Vec3Like } from './degrade.js';

// The one Vec3Like (x, y, z) lives in degrade.ts; re-exported so importers of this file keep their name, and the index's two
// `export *` lines then name the same declaration.
export type { Vec3Like };

/** Plane n*p + d, AC world coordinates (x east, y north, z up). */
export interface GatePlane {
  nx: number;
  ny: number;
  nz: number;
  d: number;
}

/** One doorway polygon, world-transformed at load time. */
export interface GatePortalPoly {
  /** polygon plane from the vertex winding (retail CPolygon::make_plane) */
  plane: GatePlane;
  /** true -> viewer must be on the positive side (CBldPortal flags & 0x2) */
  requirePositive: boolean;
  /** bounding sphere of the polygon, for the frustum test */
  center: Vec3Like;
  radius: number;
}

/**
 * Build a gate poly from world-space (AC coords) vertices in polygon
 * winding order. Newell normal reproduces the winding-derived plane the
 * client computes in CPolygon::make_plane. Returns null for degenerate
 * polygons (caller then leaves the gate always open).
 */
export function makeGatePortalPoly(verts: Vec3Like[], portalFlags: number): GatePortalPoly | null {
  if (verts.length < 3) return null;
  let nx = 0, ny = 0, nz = 0;
  let cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % verts.length];
    nx += (a.y - b.y) * (a.z + b.z);
    ny += (a.z - b.z) * (a.x + b.x);
    nz += (a.x - b.x) * (a.y + b.y);
    cx += a.x; cy += a.y; cz += a.z;
  }
  const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (len < 1e-9) return null;
  nx /= len; ny /= len; nz /= len;
  const inv = 1 / verts.length;
  const center = { x: cx * inv, y: cy * inv, z: cz * inv };
  let r2 = 0;
  for (const v of verts) {
    const dx = v.x - center.x, dy = v.y - center.y, dz = v.z - center.z;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 > r2) r2 = d2;
  }
  return {
    plane: { nx, ny, nz, d: -(nx * center.x + ny * center.y + nz * center.z) },
    requirePositive: (portalFlags & 0x2) !== 0,
    center,
    radius: Math.sqrt(r2),
  };
}
