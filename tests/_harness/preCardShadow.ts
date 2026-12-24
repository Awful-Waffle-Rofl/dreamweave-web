/**
 * The `grassCard` VERTEX stage with the footprint shadow average undone (shaders/shadow.ts GLSL_SHADOW_RECEIVE_GRASS_CARD: several taps over the tuft in place of the one tap at its root), for the
 * tests that pin the receiver-ON grass text to an earlier value (tests/verify-acgl2-grass-shadow-card.ts). Only the card vertex built WITH the receiver carries the edit; the receiver-less text and the
 * other three programs never had it. Apply it before the older `pre*` helpers. Shared so a later intentional edit is named once, here, instead of re-hashing the pins.
 *
 * Each deviation is undone by one guarded replacement (it must match exactly once, so any OTHER change to the source still fails the caller's comparison):
 *   1. GLSL_SHADOW_RECEIVE_GRASS_CARD, after the shared grass receiver;
 *   2. the call: `grassShadowVisCard` for `grassShadowVis`, and its third argument (the footprint radius).
 */
import { expect } from 'vitest';
import { GLSL_SHADOW_RECEIVE_GRASS_CARD } from '../../packages/acgl2/src/shaders/shadow.js';

export const preCardShadow = (vertex: string): string => {
  let v = vertex;
  const sub = (piece: string, to: string): void => { expect(v.split(piece).length - 1, `exactly one ${JSON.stringify(piece.slice(0, 70))}`).toBe(1); v = v.replace(piece, to); };
  sub(GLSL_SHADOW_RECEIVE_GRASS_CARD, '');
  sub('grassShadowVisCard(vec3(', 'grassShadowVis(vec3(');
  sub(', relCam.y), nrm, 0.5 * W + 0.07));', ', relCam.y), nrm));');
  return v;
};
