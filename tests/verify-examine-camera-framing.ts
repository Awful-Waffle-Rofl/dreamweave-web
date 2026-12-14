/**
 * BasicCreatureExamineUI::Init @ 004ab9c0 - the examine portrait's camera: set_heading(191.3679), the headed figure's bounding box (seeded at the origin) fitted
 * x1.2071068 (0x3f9a827a) + depth/2, looking +y at CreatureMode's 45 degree vertical FOV. Pure math in AC axes (a z-up pinhole looking +y, screen-right = +x);
 * acgl2's creature view draws from the position `examineCameraPosition` returns. Ported from verify-core18f-ui-3d-view-mirror, whose three.js camera
 * projections went with the three.js draw.
 */
import { describe, it, expect } from 'vitest';
import {
  CREATURE_MODE_FOV_DEGREES, EXAMINE_FIT_FACTOR, EXAMINE_HEADING_DEG, examineCameraPosition, headingToModelYaw, type AcVec3,
} from '../packages/renderer/src/ui/CreatureViewCamera.js';

function project(p: AcVec3, cam: AcVec3, w: number, h: number): { x: number; y: number } {
  const depth = p[1] - cam[1];
  const f = (h / 2) / Math.tan((CREATURE_MODE_FOV_DEGREES * Math.PI) / 360);
  return { x: w / 2 + ((p[0] - cam[0]) / depth) * f, y: h / 2 - ((p[2] - cam[2]) / depth) * f };
}

describe('examine portrait camera (BasicCreatureExamineUI::Init)', () => {
  it('the box\'s front face fills the vertical FOV exactly, camera at the box centre', () => {
    const min: AcVec3 = [-0.3, -0.2, 0], max: AcVec3 = [0.3, 0.2, 1.8];
    const w = 120, h = 140;
    const pos = examineCameraPosition(min, max, w, h);
    expect(pos[0]).toBeCloseTo(0, 9);
    expect(pos[2]).toBeCloseTo(0.9, 9);
    expect(pos[1]).toBeCloseTo(-(1.8 * EXAMINE_FIT_FACTOR + 0.2), 9);
    expect(project([0, -0.2, 1.8], pos, w, h).y).toBeCloseTo(0, 2);
    expect(project([0, -0.2, 0], pos, w, h).y).toBeCloseTo(h, 2);
  });

  it('a wide, squat box is fitted by its width scaled to the viewport aspect', () => {
    const w = 120, h = 140;
    const wide = examineCameraPosition([-1, -0.5, 0], [1, 0.5, 0.5], w, h);
    expect(wide[1]).toBeCloseTo(-(2 * (h / w) * EXAMINE_FIT_FACTOR + 0.5), 9);
  });

  it('the heading is 191.3679 degrees, as a model yaw in radians', () => {
    expect(EXAMINE_HEADING_DEG).toBe(191.3679);
    expect(headingToModelYaw(180)).toBeCloseTo(Math.PI, 12);
    expect(headingToModelYaw(EXAMINE_HEADING_DEG)).toBeCloseTo(Math.PI + (11.3679 * Math.PI) / 180, 9);
  });
});
