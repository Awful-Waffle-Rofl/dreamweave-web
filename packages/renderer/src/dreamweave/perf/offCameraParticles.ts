/**
 * DreamWeave perf (off-camera particles, `?offcameraparticles=0` off): an emitter whose particles cannot be in view is stepped but not moved and not laid out.
 *
 * Every drawn emitter used to have each particle's position, rotation, scale and opacity worked out by ParticleSystem.update and laid out by acgl2 (degrade level, billboard,
 * box), and only then did acgl2 find the emitter off screen. Now `update` keeps retail's part (clock, kill, emission, caps) and marks the outputs stale; acgl2's layout tests a
 * sphere the simulation keeps as particles are born and die (`ParticleEmitterSim.boundInto`) against the frame's own frustum, and works the outputs out only when it passes.
 *
 * The picture does not change: a position is a closed form of the particle's age, so an emitter that turns into view is laid out at exactly the place it would have had, on
 * that same frame (the layout runs with the camera it draws with: no margin for a turn). The sphere is never too small (positionOf's terms, each at its largest over the
 * particle's life). Two differences: an emitter whose old sphere touched the view while no particle of it did is left out (nothing to see), and a particle's memory of its last
 * degrade level (the character-anchored band, distance rule P7) is not refreshed off camera. A particle that turns into view within that band (FX_GAP_M, 5 m, past a boundary
 * of its detail chain) can therefore show at another level than before, up to being drawn where it would have been past its last level, or the reverse, until it leaves the band
 * or dies. Keeping the memory would need the per-particle walk this switch removes.
 *
 * Emitters acgl2 does not adopt (sky passes, a bare emitter) and the viewport layers are worked out in full as before. Everything that reads a particle's place goes through
 * `ParticleSystem.positionAt` and its siblings, which work a stale emitter out on the spot.
 *
 * Measured in a fight with 48 monsters, 30 player look-alikes and 11,000 particles: 3.4 ms a frame facing away, nothing facing the fight.
 */
import { pagePerfSwitch } from './perfSwitch.js';

export const OFF_CAMERA_PARTICLES_DREAMWEAVE_DEFAULT = true;
const page: () => boolean = pagePerfSwitch('offcameraparticles', OFF_CAMERA_PARTICLES_DREAMWEAVE_DEFAULT);
let override: boolean | null = null;

/** acDebug live toggle: true / false force the switch, null hands it back to the page switch. */
export function setOffCameraParticlesOverride(on: boolean | null): void { override = on; }
export function offCameraParticlesOverride(): boolean | null { return override; }
export function offCameraParticlesOn(): boolean { return override ?? page(); }
