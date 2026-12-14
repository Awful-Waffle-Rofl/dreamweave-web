/**
 * The portal flood on a camera-shaped fixture, for tests whose fixtures still build a three camera: the camera's pose and lens become a camera record (tests/_harness/cameraRecordOf.ts
 * recordOfCamera, the record SceneManager publishes) and the shipped three-free code runs on the record's `cellCamera` arrays (@ac/world-geom records/cellVisibility.ts
 * floodIndoorClips, backdropVisible). Replaces the three-camera wrappers of the renderer's scene/IndoorView.ts (deleted in C3-z). This file imports no three itself
 * (tests/verify-three-import-ratchet).
 */
import { floodIndoorClips } from '@ac/world-geom/records/cellVisibility.js';
import type { ClipRect, PortalGraph } from '@ac/world-geom/portalFlood.js';
import { recordOfCamera } from './cameraRecordOf.js';

/** The camera-shaped fixture (a THREE.PerspectiveCamera in the tests that still build one). */
export type FixtureCamera = Parameters<typeof recordOfCamera>[0];

/** The camera as the cell feed's arrays (valid until the next call of anything reading the same record). */
export const cellArraysOf = (cam: FixtureCamera) => recordOfCamera(cam).cellCamera;

/** PView::ConstructView (CEnvCell) as rectangles from a camera: the old `floodIndoorView(viewerCell, graph, camera, out)`. `out` is cleared first and returned (empty when the graph lacks the viewer's cell). */
export function floodFromCamera(viewerCell: number, graph: PortalGraph, cam: FixtureCamera, out: Map<number, ClipRect>): Map<number, ClipRect> {
  out.clear();
  return floodIndoorClips({ viewerCell, portalGraph: graph }, cellArraysOf(cam), out) ?? out;
}
