/**
 * DreamWeave perf (outdoor doorway walk; design: docs/superpowers/specs/2026-12-06-outdoor-doorway-walk-design.md): the retail portal walk
 * behind an OUTDOOR viewer's doorway, as screen rectangles per room. The walk and its rules (seeds, walk, through-halls, near-plane
 * fallback) are three-free and live in @ac/world-geom doorwayFlood.ts, shared with the acgl2 renderer; this file keeps the one three
 * read, `floodViewOf`, and re-exports the rest so every existing importer is unchanged.
 */
import * as THREE from 'three';
import type { FloodEye, FloodView } from '@ac/world-geom/portalFlood.js';

// Everything but the three camera read is three-free and lives in @ac/world-geom (shared with the acgl2 renderer); it stays importable from here.
export * from '@ac/world-geom/doorwayFlood.js';
export type { FloodEye, FloodView } from '@ac/world-geom/portalFlood.js';

/** The camera's view for a flood: three's view-projection elements and its position in AC coordinates. */
export function floodViewOf(camera: THREE.Camera, viewProj: THREE.Matrix4, eyeOut: FloodEye): FloodView {
  const p = camera.matrixWorld.elements;
  eyeOut.x = p[12]; eyeOut.y = p[14]; eyeOut.z = p[13]; // three world (X, Y, Z) = AC (x, z, y)
  return { e: viewProj.elements, eye: eyeOut };
}
