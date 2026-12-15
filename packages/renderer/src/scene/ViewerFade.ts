import type * as THREE from 'three';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';

/**
 * CORE.18.b.a - the camera's translucency on the player's own model
 * (CameraSet::UpdateCamera -> CPhysicsObj::SetTranslucencyHierarchical; see
 * RetailCamera.cameraPlayerTranslucency). 0 = opaque, 1 = invisible.
 *
 * The fade is state on the player's record (`viewerFadeQ`, millionths): acgl2's object feed reads it and draws the model faded. Calls with an unchanged value do
 * nothing, like retail's "only when t changes" guard.
 *
 * The three root is touched only for what still walks the scene graph (the root is `visible` only below a full fade) until C1b deletes the mesh. A held torch's lights
 * are acgl2's (ServerObjects keeps a hidden object's lights, C1b-3f-4), not the root's. The per-mesh material clones this used to swap in are gone:
 * nothing draws the player with three any more.
 */

/** The fade level (millionths) a full fade is. */
export const VIEWER_FADE_FULL_Q = 1000000;

export function applyViewerFade(rec: ObjectRecord, root: THREE.Object3D, translucency: number): void {
  const t = Math.max(0, Math.min(1, translucency));
  const q = Math.round(t * 1e6);
  if (rec.viewerFadeQ === q) return;
  rec.viewerFadeQ = q;
  root.visible = q < VIEWER_FADE_FULL_Q;
}

/** The fade level last applied to the record (0 when never faded). */
export function viewerFadeLevel(rec: ObjectRecord): number {
  return rec.viewerFadeQ / 1e6;
}

/**
 * Run `fn` with the player's viewer fade lifted, then put it back. The paperdoll
 * clones the live player model; in first person (or with the camera pulled
 * into the head by walls) that model is hidden and no-draw, and the clone
 * came up blank (Jake, Coldeve 2026-10-10). The doll is retail's own object
 * (gmPaperDollUI::RedressCreature), never the camera's translucency.
 */
export function withoutViewerFade<T>(rec: ObjectRecord, root: THREE.Object3D, fn: () => T): T {
  const q = rec.viewerFadeQ;
  if (q <= 0) return fn();
  applyViewerFade(rec, root, 0);
  try { return fn(); } finally { applyViewerFade(rec, root, q / 1e6); }
}
