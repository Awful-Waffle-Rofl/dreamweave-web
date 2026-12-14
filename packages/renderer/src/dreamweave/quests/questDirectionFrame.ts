/**
 * The quest direction marker's two per-frame calls, kept out of main.ts so they are testable: `target` runs with the beam update
 * (early in the frame), `place` after the camera moved and the world rendered.
 */
import type { CameraMatrices } from '@ac/world-geom/cameraMatrices.js';
import type { QuestDirectionMarker } from './QuestDirectionMarker.js';
import type { TrackerPin } from './questTracker.js';
import type { Vec3 } from '../pins/pinPlacement.js';

/**
 * `gateOpen` is the world gate (pinWorldGate.questPin; false hides the marker), `enabled` the Options toggle, `pin` the effective
 * quest pin or null, `viewerCellId` the radar's viewer cell (dungeon landblock id in a dungeon, else the surface cell).
 * Positional so a frame builds no argument object.
 */
export function questDirectionTarget(
  marker: QuestDirectionMarker, gateOpen: boolean, enabled: boolean, pin: TrackerPin | null, viewer: Vec3,
  playerInDungeon: boolean, viewerCellId: number,
): void {
  if (!gateOpen) { marker.hide(); return; }
  marker.setTarget(enabled, pin, viewer, playerInDungeon, viewerCellId);
}

export function questDirectionPlace(marker: QuestDirectionMarker, camera: CameraMatrices, width: number, height: number): void {
  marker.place(camera, width, height);
}
