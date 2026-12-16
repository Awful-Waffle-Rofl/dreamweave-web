/**
 * The surface gate's view of the world camera (three-free: the camera record's position and frustum planes only). It lives apart from IndoorView.ts, which still imports three for its
 * indoor-view helpers, so a test of the gate can run with three unavailable. IndoorView re-exports it.
 */
import type { CameraRecord } from '@ac/world-geom/records/camera.js';
import type { SurfaceView } from '../world/buildingCells.js';

/**
 * The building-portal gates' view for this frame (applySurfaceCellVisibility):
 * the camera's position and frustum, AC world coordinates (three (X, Y, Z) =
 * AC (x, z, y)). The CAMERA alone, as retail: PView::ConstructView
 * (CBldPortal) @ 005a59a0 tests Render::FrameCurrent->viewer against the
 * portal plane, so a doorway's stab cells and its punch (PortalPunch.ts)
 * draw only from its open side for the camera.
 * BUG.doorway-pvs-over-terrain - the player was a second viewpoint: while
 * the camera trailed through a doorway with the player already out (or in),
 * the doorway's punch drew from its closed side. Its mark pass covered the
 * doorway seen from inside, so the road / blend overlays outside the door
 * skipped those pixels (the cobblestones flashed out and in at the
 * threshold), and its erase pass wrote far depth over the terrain there
 * (what lies past the hill showed through it). `out` keeps its viewpoint and
 * plane objects; its first viewpoint is set and the list cut to one.
 */
export function cameraGateView(camera: CameraRecord, out: SurfaceView): SurfaceView {
  const pos = camera.pos;
  const vp = out.viewpoints[0] ?? { x: 0, y: 0, z: 0 };
  vp.x = pos[0]; vp.y = pos[2]; vp.z = pos[1];
  out.viewpoints.length = 0;
  out.viewpoints.push(vp);
  // The camera record's frustum is three's Frustum.setFromProjectionMatrix of the view-projection: four floats per plane, nx, ny, nz, d.
  const f = camera.frustum;
  for (let i = 0; i < 6; i++) {
    const fp = out.frustum[i] ?? (out.frustum[i] = { nx: 0, ny: 0, nz: 0, d: 0 });
    fp.nx = f[i * 4]; fp.ny = f[i * 4 + 2]; fp.nz = f[i * 4 + 1]; fp.d = f[i * 4 + 3];
  }
  return out;
}
