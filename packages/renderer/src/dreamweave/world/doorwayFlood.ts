/**
 * DreamWeave perf (outdoor doorway walk; design: docs/superpowers/specs/2026-12-06-outdoor-doorway-walk-design.md): the retail portal walk
 * behind an OUTDOOR viewer's doorway, as screen rectangles per room. The walk and its rules (seeds, walk, through-halls, near-plane
 * fallback) are three-free and live in @ac/world-geom doorwayFlood.ts, shared with the acgl2 renderer; this file keeps the one camera read,
 * `floodViewOf`, and re-exports the rest so every existing importer is unchanged.
 */
import type { CameraRecord } from '@ac/world-geom/records/camera.js';
import type { FloodEye, FloodView } from '@ac/world-geom/portalFlood.js';

// Everything but the camera read is three-free and lives in @ac/world-geom (shared with the acgl2 renderer); it stays importable from here.
export * from '@ac/world-geom/doorwayFlood.js';
export type { FloodEye, FloodView } from '@ac/world-geom/portalFlood.js';

/** The camera record's view for a flood: its view-projection elements (read in place) and its position in AC coordinates. */
export function floodViewOf(camera: CameraRecord, eyeOut: FloodEye): FloodView {
  const p = camera.pos;
  eyeOut.x = p[0]; eyeOut.y = p[2]; eyeOut.z = p[1]; // three world (X, Y, Z) = AC (x, z, y)
  return { e: camera.viewProj, eye: eyeOut };
}
