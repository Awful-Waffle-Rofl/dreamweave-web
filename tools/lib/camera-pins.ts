/**
 * Camera-distance pins for the world-scene harnesses (capture-ui-screens
 * --scenes, sidebyside.ts, game-session applyWorldPins), as page JS.
 *
 * VISUAL.scorecard-world-town-framing — `CameraController.cameraDistance` is
 * a getter (the retail rig: CORE.18.b), so the old `c.cameraDistance = 18`
 * pin was silently dropped and `world-town-far` came out identical to
 * `world-town-day`. The pin now zooms through the player's own path: wheel
 * notches (`zoomBy`, one CameraSet::Farther tick each) until the boom reaches
 * the asked distance or retail refuses the next tick at CAMERA_FAR_LIMIT,
 * so a "far" scene shows what a retail player can see at full zoom-out and
 * never a boom retail could not reach.
 */

/** Ask for this to mean "as far as retail lets the camera go". */
export const ZOOM_FARTHEST = 1000;

/**
 * Page JS: reset to the default boom, then zoom out notch by notch toward `distance`. Returns the boom length.
 * `pitchRad` (optional) is written after the reset and BEFORE the zoom loop: retail's far limit is `boom * cos(orbitElevation) <= CAMERA_FAR_LIMIT`
 * with orbitElevation = DEFAULT_VIEWER_ELEVATION - pitch (RetailCamera.ts), so the reachable boom depends on the pitch and resetZoom leaves pitch 0
 * (about 10.44 m at most); a view captured at a negative pitch can hold a longer boom.
 */
export function cameraZoomToJs(distance: number, pitchRad?: number): string {
  return '(() => { const c = window.__ac && window.__ac.cameraController; if (!c) return null;'
    + ' c.resetZoom();'
    + (pitchRad === undefined ? '' : ` c.pitch = Math.max(c.minPitch, Math.min(c.maxPitch, ${JSON.stringify(pitchRad)}));`)
    + ` for (let i = 0; i < 200 && c.cameraDistance < ${distance}; i++) {`
    + ' const before = c.cameraDistance; c.zoomBy(1); if (c.cameraDistance === before) break; }'
    + ' return c.cameraDistance; })()';
}

/** Page JS: back to retail's default boom ("Move camera to default"). */
export const CAMERA_RESET_JS = '(() => { const c = window.__ac && window.__ac.cameraController; if (c) c.resetZoom(); })()';
