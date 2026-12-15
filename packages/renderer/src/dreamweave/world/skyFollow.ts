/**
 * DreamWeave fork: the sky follows the viewer smoothly (every preset, Classic included; owner ruling 2026-12-02).
 *
 * Retail `GameSky::UpdatePosition` @ 00506dd0 anchors every non-weather sky object at (0, 0, 0) of the VIEWER's
 * 192 m landblock (SkyboxRenderer.skyObjectFrame). Crossing a landblock line therefore moves the whole sky set 192 m
 * in one frame: the cloud layers jump, and a third-person camera swinging across a line makes them jump back and forth.
 *
 * In the DreamWeave edition, SkyboxRenderer calls a hook instead:
 *
 * - followViewerFrame: a non-weather sky object takes the viewer's horizontal position (three.js x / z) as its
 *   anchor. The vertical anchor stays world 0, exactly as retail, so a viewer on a high plateau still looks down at
 *   the dome's rim. Weather objects (props & 0x4) already follow the viewer and are left alone. The same frame drives
 *   the Setup sky objects' particle emitters, so their new particles are born around the viewer, not around a
 *   landblock corner that jumps.
 *
 * The cloud layers' counter-scroll (the parallax that keeps the cloud pattern fixed over the world as the dome follows the viewer) is not three's any more
 * (C4-sk layer 2): the cloud layers are not three meshes, and acgl2 draws them with world-geom's `SkyObjectsFrame.scroll` (`fitSkyPlanarUv`, `skyCloudScroll`).
 */
/** A point the frame is written into (a world-geom Vec3 satisfies it). */
export interface FollowPoint { x: number; y: number; z: number; set(x: number, y: number, z: number): unknown }

/** SkyboxRenderer.SkyObjectFrame, structurally (this module must not import SkyboxRenderer: it imports this one). */
export interface FollowFrame {
  local: FollowPoint;
  cell: FollowPoint;
}

/** SkyObject.properties bit 0x4: a weather object (already on the viewer). */
const WEATHER = 0x4;

/** Whether a sky object with these properties follows the viewer here (every non-weather object). */
export function followsViewer(properties: number): boolean {
  return ((properties >>> 0) & WEATHER) === 0;
}

/**
 * Overwrite a retail frame (skyObjectFrame's output) so a non-weather object sits under the viewer horizontally:
 * cell = (viewer.x, 0, viewer.z), local = 0. Weather objects keep the retail frame. Returns the frame.
 */
export function followViewerFrame<F extends FollowFrame>(properties: number, viewer: { readonly x: number; readonly y: number; readonly z: number }, frame: F): F {
  if (!followsViewer(properties)) return frame;
  frame.cell.set(viewer.x, 0, viewer.z);
  frame.local.set(0, 0, 0);
  return frame;
}
