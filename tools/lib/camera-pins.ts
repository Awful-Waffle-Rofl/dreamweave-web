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
 * `exact`: after the whole notches, keep stepping by FRACTIONAL notches (zoomBy takes a fraction of a tick, halving on a refusal) until the boom is at or past `distance`. A notch scales the
 * boom by 1 + CAMERA_MOUSELOOK_INC * speed / fps (RetailCamera.zoomStepFactor), so with whole notches only the landing depends on the frame rate the page happens to have at that moment: a boom
 * of 9.36 m was reached or missed (9.34, 8.86) by load alone. A trackpad's fractional zoom is a real player path, and it can only land at or below the far limit, never past it.
 */
export function cameraZoomToJs(distance: number, pitchRad?: number, opts: { exact?: boolean } = {}): string {
  return '(() => { const c = window.__ac && window.__ac.cameraController; if (!c) return null;'
    + ' c.resetZoom();'
    + (pitchRad === undefined ? '' : ` c.pitch = Math.max(c.minPitch, Math.min(c.maxPitch, ${JSON.stringify(pitchRad)}));`)
    + ` for (let i = 0; i < 200 && c.cameraDistance < ${distance}; i++) {`
    + ' const before = c.cameraDistance; c.zoomBy(1); if (c.cameraDistance === before) break; }'
    + (opts.exact ? ` for (let f = 0.5, n = 0; n < 200 && f > 1e-4 && c.cameraDistance < ${distance}; n++) { const b = c.cameraDistance; c.zoomBy(f); if (c.cameraDistance === b) f /= 2; }` : '')
    + ' return c.cameraDistance; })()';
}

/** Page JS: back to retail's default boom ("Move camera to default"). */
export const CAMERA_RESET_JS = '(() => { const c = window.__ac && window.__ac.cameraController; if (c) c.resetZoom(); })()';
