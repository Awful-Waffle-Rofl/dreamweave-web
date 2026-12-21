/**
 * Creature animation runs at the full frame rate by default: with no knob touched, an entity that is NOT the own character (everyFrame false)
 * recomposes its pose on every update, 1/60 s apart, the way the own character does. The 30 Hz quantum (H8) is opt-in (`?animquantum=1`).
 * This file never calls a setter, so it reads the module default.
 */
import { describe, expect, it } from 'vitest';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import { AnimatedEntity, animQuantumEnabled, animQuantumAll, animQuantumBlend } from '../packages/renderer/src/animation/AnimatedEntity.js';

function frame(x: number): Frame {
  return { origin: { x, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } };
}

describe('animation every frame by default', () => {
  it('the quantum, its own-character knob and its blend knob are all off in a fresh module', () => {
    expect(animQuantumEnabled()).toBe(false);
    expect(animQuantumAll()).toBe(false);
    expect(animQuantumBlend()).toBe(false);
  });

  it('a non-own entity poses on every frame: the pose changes between two updates 1/60 s apart', () => {
    const e = new AnimatedEntity({} as DatDatabase);
    e.everyFrame = false; // another object, the one the 30 Hz path used to take
    const pose = { x: 0 };
    Object.assign(e.motionManager, {
      update: () => {},
      getPartTransforms: () => [frame(pose.x)],
      getKeyframePose: () => [frame(Math.floor(pose.x))],
    });
    const seen: number[] = [];
    for (let i = 1; i <= 6; i++) {
      pose.x = i;
      e.update(1 / 60);
      seen.push(e.posedFrames()[0].origin.x);
    }
    expect(seen).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
