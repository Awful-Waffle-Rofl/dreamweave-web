/**
 * @ac/world-geom particleKinematics.ts does not touch three.js: `three` is mocked with a factory that throws, so importing it
 * fails loudly if any import path reaches three.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('three', () => { throw new Error('@ac/world-geom must not import three'); });

import { ParticleEmitterSim, isSpinningParticleType } from '@ac/world-geom/particleKinematics.js';

describe('world-geom particleKinematics: three-free', () => {
  it('imports without three, and runs', () => {
    expect(typeof ParticleEmitterSim).toBe('function');
    expect(isSpinningParticleType(4)).toBe(true);
    expect(isSpinningParticleType(2)).toBe(false);
    const info = {
      emitterType: 1, particleType: 2, birthrate: 0.1, maxParticles: 4, initialParticles: 2, totalParticles: 0, totalSeconds: 0,
      lifespan: 5, lifespanRand: 0, offsetDir: { x: 0, y: 0, z: 1 }, minOffset: 0, maxOffset: 0,
      a: { x: 1, y: 0, z: 0 }, minA: 1, maxA: 1, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0, c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0,
      startScale: 1, finalScale: 1, scaleRand: 0, startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0,
    };
    const sim = new ParticleEmitterSim(info, () => 0.5, null);
    sim.burst();
    sim.advance(2);
    sim.stepActive();
    sim.updateOutputs();
    expect(sim.particles.length).toBe(3);
    // The first two particles were born at 0 with A = (1, 0, 0): two seconds on they are 2 m along AC x (three x).
    expect(sim.positions[0]).toBe(2);
    expect(sim.scales[0]).toBe(1);
    expect(sim.alphas[0]).toBe(1);
  });
});
