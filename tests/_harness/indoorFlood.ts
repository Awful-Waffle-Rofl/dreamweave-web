/**
 * The portal flood and the gate view on a THREE camera, for tests whose fixtures still build one: the camera goes through the host's own seam (CellCameraArrays, the arrays the cell feed
 * reads) and the shipped three-free code runs on the arrays (@ac/world-geom records/cellVisibility.ts floodIndoorClips, writeGateView). Replaces the three-camera wrappers of the
 * renderer's scene/IndoorView.ts (deleted in C3-z). This file imports no three itself (tests/verify-three-import-ratchet).
 */
import { CellCameraArrays } from '../../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { floodIndoorClips, writeGateView } from '@ac/world-geom/records/cellVisibility.js';
import type { SurfaceView } from '@ac/world-geom/buildingGates.js';
import type { ClipRect, PortalGraph } from '@ac/world-geom/portalFlood.js';

/** The camera type the host's seam reads (a THREE.Camera). */
export type FixtureCamera = Parameters<CellCameraArrays['write']>[0];

const arrays = new CellCameraArrays();

/** The camera as the arrays the cell feed carries (valid until the next call). */
export const cellArraysOf = (cam: FixtureCamera) => arrays.write(cam);

/** PView::ConstructView (CEnvCell) as rectangles from a camera: the old `floodIndoorView(viewerCell, graph, camera, out)`. `out` is cleared first and returned (empty when the graph lacks the viewer's cell). */
export function floodFromCamera(viewerCell: number, graph: PortalGraph, cam: FixtureCamera, out: Map<number, ClipRect>): Map<number, ClipRect> {
  out.clear();
  return floodIndoorClips({ viewerCell, portalGraph: graph }, arrays.write(cam), out) ?? out;
}

/** The gate rule's view of a camera: the old `cameraGateView(camera, out)`. */
export function gateViewOf(cam: FixtureCamera, out: SurfaceView = { viewpoints: [], frustum: [] }): SurfaceView {
  writeGateView(arrays.write(cam), out);
  return out;
}
