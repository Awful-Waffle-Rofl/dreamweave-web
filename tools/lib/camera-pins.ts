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
 * `exact`: LAND on `distance`. A tick scales the boom by 1 + k * n (n = the notch fraction, k = CAMERA_MOUSELOOK_INC * speed / fps, RetailCamera.zoomStepFactor), so whole notches alone land wherever the
 * frame rate at that moment puts them (a 9.36 m pin read 9.34, 8.86, or overshot to 10.3 by load alone). The exact path measures k with a tiny probe tick, then steps whole notches while the remaining
 * ratio allows one, ends with the computed final fraction (n = (distance / boom - 1) / k, never past the target), and corrects the last digits from the live boom (a closer fraction if it overshot) until
 * the boom is within 1e-9 of `distance` (a tick under retail's F_EPSILON = 0.0002 s is refused, so a correction finer than that is an overshoot by a minimal tick plus a closer one). A trackpad's fractional zoom is a real player path. A target beyond the far limit is refused by the controller: the boom then stops short and the pin fails with 'far-limit'.
 */
export function cameraZoomToJs(distance: number, pitchRad?: number, opts: { exact?: boolean } = {}): string {
  return '(() => { const c = window.__ac && window.__ac.cameraController; if (!c) return null;'
    + ' c.resetZoom();'
    + (pitchRad === undefined ? '' : ` c.pitch = Math.max(c.minPitch, Math.min(c.maxPitch, ${JSON.stringify(pitchRad)}));`)
    + (opts.exact
      ? ` const D = ${distance}; const b0 = c.cameraDistance; if (b0 < D) { c.zoomBy(0.1); const k = (c.cameraDistance / b0 - 1) / 0.1;`
        // k = the factor per notch fraction; a tick under F_EPSILON (0.0002 s) is refused, so n >= nmin: a correction smaller than that overshoots by 2 * nmin and comes back with a closer tick.
        + ' if (k > 0 && isFinite(k)) { const fr = c.frameRate && c.frameRate.fps > 0 ? c.frameRate.fps : 8 / k; const nmin = 2.1e-4 * fr;'
        + ' for (let i = 0; i < 80; i++) { const b = c.cameraDistance; if (Math.abs(b - D) < 1e-9) break; const r = D / b; let n;'
        + ' if (r > 1) { const x = (r - 1) / k; n = r >= 1 + k ? 1 : (x >= nmin ? x : 2 * nmin); } else { const y = (1 - r) / k; n = y >= nmin ? -Math.min(1, y) : 2 * nmin; }'
        + ' c.zoomBy(n); if (c.cameraDistance === b) break; } } }'
      : ` for (let i = 0; i < 200 && c.cameraDistance < ${distance}; i++) {`
        + ' const before = c.cameraDistance; c.zoomBy(1); if (c.cameraDistance === before) break; }')
    + ' return c.cameraDistance; })()';
}

/** Page JS: back to retail's default boom ("Move camera to default"). */
export const CAMERA_RESET_JS = '(() => { const c = window.__ac && window.__ac.cameraController; if (c) c.resetZoom(); })()';
