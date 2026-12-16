/**
 * SetOmega on the script player (three.js renderer, PhysicsScriptPlayer): C3-z left it a MOVER's spin only.
 *
 * Retail: a MOVER's omega is CPhysicsObj::UpdatePhysicsInternal @ 00510700, which grotates by omega * dt and is skipped on a step over HUGE_QUANTUM (2 s).
 * A looping DAT static's spin is a different path, CPhysics::UseTime @ 00509950 -> CPhysicsObj::animate_static_object @ 00513df0 -> Frame::grotate @ 005357a0 with
 * m_omegaVector itself (|omega| radians PER STEP, once per MIN_QUANTUM, a span over HUGE_QUANTUM only resetting the clock). That one now lives only in acgl2
 * (`StaticAnimations`, tests/verify-acgl2-static-anim.ts and -dat.ts, whose spin cases are pinned against the decompiled arithmetic); the script player's old per-static
 * spin branch (keyed on a `userData` tag only the deleted three-mesh driver wrote) is gone, and the StaticAnimationDriver no longer forwards SetOmega.
 */
import { Quat, looseAnchor } from './_harness/testNode.js';
import { markStaticAnchor } from '@ac/renderer/effects/ScriptAnchors.js';
import { describe, it, expect } from 'vitest';
import { AnimationHookType, type AnimationHook } from '@ac/dat-parser/file-types/AnimationHook.js';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';

type V3 = { x: number; y: number; z: number };
const angleOf = (q: Quat): number => 2 * Math.acos(Math.min(1, Math.abs(q.w)));
const same = (a: Quat, b: Quat): void => {
  expect(Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z) + Math.abs(a.w - b.w)).toBeLessThan(1e-9);
};
const setOmega = (axis: V3): AnimationHook => ({ hookType: AnimationHookType.SetOmega, direction: 0, axis }) as unknown as AnimationHook;
const player = (): PhysicsScriptPlayer => new PhysicsScriptPlayer({ getListenerPos: () => ({ x: 0, y: 0, z: 0 }) } as never);

describe('SetOmega on a mover (the script player)', () => {
  it('a spinning anchor record keeps omega * dt every update with the old axis map (UpdatePhysicsInternal @ 00510700 is not changed here)', () => {
    const p = player(), m = looseAnchor();
    markStaticAnchor(m); // C14z: a static's anchor IS its record: the spin turns the record's own quaternion
    const q = (): Quat => new Quat(m.quat[0], m.quat[1], m.quat[2], m.quat[3]);
    const o = { x: 0, y: 0, z: 0.5 };
    p.executeHook(setOmega(o), m);
    p.update(0.001); // no quantum gate below HUGE_QUANTUM
    expect(angleOf(q())).toBeCloseTo(0.5 * 0.001, 9);
    p.update(0.5);
    expect(angleOf(q())).toBeCloseTo(0.5 * 0.501, 9);
    expect(m.quat[1], 'un-negated (x, z, y) axis, as before').toBeGreaterThan(0);
    const before = q();
    p.update(3); // HUGE_QUANTUM: skipped
    same(q(), before);
  });
});
