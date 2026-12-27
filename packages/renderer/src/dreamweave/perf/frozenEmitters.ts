/**
 * DreamWeave perf (effects frozen cost, `?effectsfrozen=`, default on in DreamWeave): at a crowded event most particle emitters are frozen (out of view or beyond their
 * degrade distance) or can never draw again, and each still paid for the four per-frame passes. With the switch on:
 *
 *  - a frozen persistent emitter holds its clock in O(1) (ParticleEmitterSim.holdFrozen) instead of moving every particle's birth each frame;
 *  - the acgl2 adopter and the unreached-cell gate skip a frozen emitter after one test: acgl2 already holds `drawn = false` for it;
 *  - an emitter that is stopped, holds no live particle and is not `isDone` (retail's recorded emissions keep num_particles above 0) is REAPED: it leaves SpellEffects'
 *    list and gives up its buffers and part-frame claim. `isDone` and `numParticles` keep retail's meaning, so a blocking create is refused as before.
 *
 * What a frozen emitter still pays is the thaw test itself (parent frame, distance, land cell in view), unchanged: skipping the frame read while the parent had not moved was
 * measured and was slower than reading it.
 *
 * Drawn output does not change, up to float rounding: a particle whose age lands exactly on its lifespan (a step of exactly 0.1 s can) may die one frame apart. Flipping the switch mid-session is safe both ways: the held clock is the same clock (only differences of times are ever read by a
 * persistent emitter), the adopter remembers what it last told acgl2 in both positions, and a reaped emitter stays reaped (it had nothing left to draw).
 * So an on / off comparison inside one page measures too little: after the first "on" slice the reaped emitters are gone from the "off" slices too, unless the tool puts
 * them back. Measured that way in a fight with 48 monsters and 30 player look-alikes: about 0.5 ms a frame, 250 emitters reaped.
 */
import { pagePerfSwitch } from './perfSwitch.js';

export const EFFECTS_FROZEN_CHEAP_DREAMWEAVE_DEFAULT = true;
const effectsFrozenCheapPage: () => boolean = pagePerfSwitch('effectsfrozen', EFFECTS_FROZEN_CHEAP_DREAMWEAVE_DEFAULT);
let override: boolean | null = null;

/** acDebug live toggle: true / false force the switch, null hands it back to the page switch. */
export function setEffectsFrozenCheapOverride(on: boolean | null): void { override = on; }
export function effectsFrozenCheapOverride(): boolean | null { return override; }
export function effectsFrozenCheapOn(): boolean { return override ?? effectsFrozenCheapPage(); }
