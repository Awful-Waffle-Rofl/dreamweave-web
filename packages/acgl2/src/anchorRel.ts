/**
 * The character relative to the camera, for the shaders that fade by distance (grass, water ripples and foam): "decide on far-distance rendering based on character location and not camera
 * location" (the distance rule). The chase camera sits on a boom up to 10 m behind the character (level; about 100 m at full zoom-out pitched steeply down), so a fade keyed to the camera changes while the player only turns; keyed to the character it
 * cannot. A fade measures from the character's position, which a camera-relative shader gets as the vector `character - camera` (this file writes it).
 *
 * No anchor (`FrameInput.anchorChar` absent: before login, after logout, in Map View) writes zeros, so the shader's distance is measured from the camera exactly as it was.
 *
 * Allocation: none. Arrays in, arrays out (no double crosses a call; acgl2/README.md number-passing rules).
 */

/**
 * The farthest the anchor is placed from the camera, metres: a character farther than this is measured from the point this far out on the line from the camera to the character (the offset is CLAMPED, not
 * dropped). The consumers' margins (the fog's far plane and horizon ring reach, the grass window) are written for an offset of at most this much.
 */
export const ANCHOR_REL_MAX_M = 64;
/**
 * The farthest the character may be from the camera for the anchor to count at all, metres. The chase boom is CAMERA_FAR_LIMIT (10 m) / cos(elevation) long, and the steepest pitch the camera allows
 * (CAMERA_MAX_ELEVATION, 84.3 degrees) makes that about 101 m, so a player who zooms all the way out and pitches past about 81 degrees puts the camera MORE than ANCHOR_REL_MAX_M from the character with
 * nothing wrong (renderer ViewerBoom.ts `MAX_VIEWER_PATH`). That is a normal frame and must not pop. Beyond this bound the anchor is a real frame mismatch (a dungeon frame feeds the anchor in the stream-offset
 * frame the terrain streamer uses, not the camera's, so measuring from the "character" would put the fade on the wrong side of the world) and the frame measures from the camera, as with no anchor.
 */
export const ANCHOR_MISMATCH_MAX_M = 128;
const MAX_SQ = ANCHOR_REL_MAX_M * ANCHOR_REL_MAX_M;
const MISMATCH_SQ = ANCHOR_MISMATCH_MAX_M * ANCHOR_MISMATCH_MAX_M;
/*
 * Continuity: within ANCHOR_REL_MAX_M the offset is the character's exactly. From there to ANCHOR_MISMATCH_MAX_M it is ANCHOR_REL_MAX_M long and only the VERTICAL part is shortened: the horizontal offset (dx, dz) stays
 * the character's exactly and dy becomes sign(dy) * sqrt(64^2 - h^2), h the horizontal offset. The boom's horizontal part rotates with the yaw (turning in place swings the camera around the character) and its vertical
 * part does not, so this keeps the rule exact in the band: turning moves nothing (a proportional clamp scaled the rotating horizontal part too and swung the origin by several metres with the yaw). It is continuous at
 * 64 m by construction (|offset| is 64 there, so sqrt(64^2 - h^2) = |dy|), and a hard switch there (the first revision) made every consumer pop by up to 64 m in one frame at full zoom-out. A character whose horizontal
 * offset alone is 64 m or more cannot be a boom (the horizontal boom is at most 10 m): only a frame mismatch gets there, and it takes the proportional clamp (same direction, 64 m long), which has no right answer anyway.
 * Only the mismatch bound is a plain threshold with no latch: a frame mismatch has no right answer, and a latch would need state in a function that allocates nothing and is called with arrays only.
 */

/**
 * Write the character's offset from the camera (x, y, z) into `out[o..o + 2]` and return true: `char - cam` when it is within ANCHOR_REL_MAX_M; when it is farther but within ANCHOR_MISMATCH_MAX_M, the same
 * horizontal offset with the vertical part shortened until the vector is ANCHOR_REL_MAX_M long (or, for a horizontal offset of ANCHOR_REL_MAX_M or more, the whole vector scaled down to that length); or write zeros and return false when `char` is absent, not finite, or not within ANCHOR_MISMATCH_MAX_M of the camera.
 * `char` is `FrameInput.anchorChar`, `cam` is `FrameInput.cameraPos`.
 */
export function writeAnchorRel(char: ArrayLike<number> | undefined, cam: ArrayLike<number>, out: { [i: number]: number }, o: number): boolean {
  if (char !== undefined) {
    const dx = char[0] - cam[0], dy = char[1] - cam[1], dz = char[2] - cam[2];
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 <= MAX_SQ) { out[o] = dx; out[o + 1] = dy; out[o + 2] = dz; return true; }
    if (d2 <= MISMATCH_SQ) {
      const h2 = dx * dx + dz * dz;
      if (h2 < MAX_SQ) { out[o] = dx; out[o + 1] = dy < 0 ? -Math.sqrt(MAX_SQ - h2) : Math.sqrt(MAX_SQ - h2); out[o + 2] = dz; return true; }
      const k = ANCHOR_REL_MAX_M / Math.sqrt(d2); out[o] = dx * k; out[o + 1] = dy * k; out[o + 2] = dz * k; return true;
    }
  }
  out[o] = 0; out[o + 1] = 0; out[o + 2] = 0;
  return false;
}
