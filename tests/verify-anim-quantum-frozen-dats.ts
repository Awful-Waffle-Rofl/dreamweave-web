/**
 * 30 Hz limb posing under a frozen clock: no animation steps, so the pose the quantised path writes is the pose the every-frame path writes. Real
 * AnimatedEntity on the real human motion table (skipped without the dats): a standing creature is updated with a zero step, with the quantum on (another
 * creature) and with it off (the own character / `?animquantum=0`), and its part nodes must be identical. This is the check that a frozen-time frame is
 * unchanged by the knob; the A/B tool's pixel hash cannot make it, because the game state moves between chunks even with the clock pinned.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { AnimatedEntity, setAnimQuantum } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

afterEach(() => { setAnimQuantum(true); });

const hasDat = existsSync(DAT_PATHS.portal);
describe.skipIf(!hasDat)('frozen clock: the knob changes no pose', () => {
  const make = (everyFrame: boolean): AnimatedEntity => {
    const group = new THREE.Group();
    for (let i = 0; i < 34; i++) { const p = new THREE.Object3D(); p.name = `part_${i}`; group.add(p); }
    const e = new AnimatedEntity(group, openDat(DAT_PATHS.portal));
    expect(e.initFromMotionTable(0x09000001)).toBe(true);
    e.everyFrame = everyFrame;
    return e;
  };
  const poseOf = (e: AnimatedEntity) => e.group.children.map((c) => [...c.position.toArray(), ...c.quaternion.toArray()]);

  it('a standing creature updated with a zero step shows the same parts on the 30 Hz path and the every-frame path', () => {
    const every = make(true), hz30 = make(false);
    for (let i = 0; i < 5; i++) { every.update(0); hz30.update(0); }
    expect(poseOf(hz30)).toEqual(poseOf(every));
  });

  it('control: the same comparison does see a moving animation (a step of 0.3 s changes the parts)', () => {
    const e = make(true);
    e.update(0);
    const still = poseOf(e);
    e.update(0.3);
    expect(poseOf(e)).not.toEqual(still);
  });
});
