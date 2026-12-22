/**
 * Distance rule P7: the effects (particles, glow lights, contact shadows) decide by the CHARACTER's distance with a band, never the camera's.
 * One shared number so the three consumers and their tests agree: an effect comes in (or gets finer) exactly where the plain rule says, and goes out (or gets coarser)
 * only this many metres further. Pure data; the rule's shape lives in `distanceAnchor.ts` (`band`, `levelWithBand`).
 */

/** The gap (metres) of every effect band, owner-ruled 2026-12-21: particles, glow lights, contact shadows. */
export const FX_GAP_M = 5;
