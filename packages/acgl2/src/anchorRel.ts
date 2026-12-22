/**
 * The character relative to the camera, for the shaders that fade by distance (grass, water ripples and foam): "decide on far-distance rendering based on character location and not camera
 * location" (the distance rule). The chase camera sits on a boom up to 10 m behind the character, so a fade keyed to the camera changes while the player only turns; keyed to the character it
 * cannot. A fade measures from the character's position, which a camera-relative shader gets as the vector `character - camera` (this file writes it).
 *
 * No anchor (`FrameInput.anchorChar` absent: before login, after logout, in Map View) writes zeros, so the shader's distance is measured from the camera exactly as it was.
 *
 * Allocation: none. Arrays in, arrays out (no double crosses a call; acgl2/README.md number-passing rules).
 */

/**
 * The farthest the character may be from the camera for the anchor to count, metres (squared in the test). The boom is at most 10 m and the pivot a few metres up; anything beyond this is a frame mismatch
 * (a dungeon frame feeds the anchor in the stream-offset frame the terrain streamer uses, not the camera's), where measuring from the "character" would put the fade on the wrong side of the world.
 */
export const ANCHOR_REL_MAX_M = 64;
const MAX_SQ = ANCHOR_REL_MAX_M * ANCHOR_REL_MAX_M;
/*
 * The bound is a plain threshold with no latch: a character that drifts across 64 m from the camera makes the fade pop from the character to the camera for as long as it is out. That is accepted: a boom is
 * at most 10 m, so only a frame mismatch (which has no right answer) gets there, and a latch would need state in a function that allocates nothing and is called with arrays only.
 */

/**
 * Write `char - cam` (x, y, z) into `out[o..o + 2]` and return true; or write zeros and return false when `char` is absent or not within ANCHOR_REL_MAX_M of the camera.
 * `char` is `FrameInput.anchorChar`, `cam` is `FrameInput.cameraPos`.
 */
export function writeAnchorRel(char: ArrayLike<number> | undefined, cam: ArrayLike<number>, out: { [i: number]: number }, o: number): boolean {
  if (char !== undefined) {
    const dx = char[0] - cam[0], dy = char[1] - cam[1], dz = char[2] - cam[2];
    if (dx * dx + dy * dy + dz * dz <= MAX_SQ) { out[o] = dx; out[o + 1] = dy; out[o + 2] = dz; return true; }
  }
  out[o] = 0; out[o + 1] = 0; out[o + 2] = 0;
  return false;
}
