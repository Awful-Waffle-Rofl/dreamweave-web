import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';

/**
 * CORE.18.b.a - the camera's translucency on the player's own model
 * (CameraSet::UpdateCamera -> CPhysicsObj::SetTranslucencyHierarchical; see
 * RetailCamera.cameraPlayerTranslucency). 0 = opaque, 1 = invisible.
 *
 * The fade is state on the player's record (`viewerFadeQ`, millionths): acgl2's object feed reads it and draws the model faded. Calls with an unchanged value do
 * nothing, like retail's "only when t changes" guard. C1b-3e-3: the player has no three model, so the record is all there is (the root `visible` and `setObjectNoDraw`
 * writes it used to make had no reader: the player's script anchor has no mesh to hide and its emitters follow the record).
 */

/** The fade level (millionths) a full fade is. */
export const VIEWER_FADE_FULL_Q = 1000000;

export function applyViewerFade(rec: ObjectRecord, translucency: number): void {
  const t = Math.max(0, Math.min(1, translucency));
  const q = Math.round(t * 1e6);
  if (rec.viewerFadeQ === q) return;
  rec.viewerFadeQ = q;
}

/** The fade level last applied to the record (0 when never faded). */
export function viewerFadeLevel(rec: ObjectRecord): number {
  return rec.viewerFadeQ / 1e6;
}
