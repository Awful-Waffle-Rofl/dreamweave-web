import { describe, expect, it } from 'vitest';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { testCamera } from './_harness/worldCameraMatrices.js';
import { nametagHeight } from '../packages/renderer/src/scene/Nametags.js';
import { headLiftM, projectToScreen, firstPersonAnchor, type ScreenPoint } from '../packages/renderer/src/dreamweave/combat/headAnchor.js';
import { resolveCombatTarget } from '../packages/renderer/src/dreamweave/combat/nameResolver.js';
import type { NamedObject } from '../packages/renderer/src/dreamweave/combat/types.js';

const camera = () => testCamera({ fovDeg: 60, aspect: 1.25 });

const me = { x: 0, y: 0, z: 0 };
const obj = (guid: number, name: string, dist: number, itemType = 0x10): NamedObject =>
  ({ guid, name, itemType, x: dist, y: 0, z: 0 });

describe('combat head anchor', () => {
  it('lift matches nametags', () => {
    expect(headLiftM(2, 1.5, 8)).toBe(nametagHeight(2, 8));
    expect(headLiftM(2, 1.5, 8)).toBeCloseTo(1.31 * 2, 9);
  });

  it('projection centre and behind', () => {
    const cam = camera();
    const scratch = { x: 0, y: 0, z: 0 };
    const out: ScreenPoint = { x: 0, y: 0, visible: false };
    expect(projectToScreen({ x: 0, y: 0, z: -10 }, cam, 1000, 800, scratch, out)).toBe(true);
    expect(out.x).toBeCloseTo(500, 6);
    expect(out.y).toBeCloseTo(400, 6);
    expect(out.visible).toBe(true);
    expect(projectToScreen({ x: 0, y: 0, z: 10 }, cam, 1000, 800, scratch, out)).toBe(false);
    expect(out.visible).toBe(false);
  });

  it('projection allocates nothing', () => {
    const cam = camera();
    const scratch = { x: 0, y: 0, z: 0 };
    const out: ScreenPoint = { x: 0, y: 0, visible: false };
    const p = { x: 1, y: 1, z: -10 };
    const step = (): void => { projectToScreen(p, cam, 1000, 800, scratch, out); };
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });

  it('first person', () => {
    const out: ScreenPoint = { x: 0, y: 0, visible: false };
    firstPersonAnchor(1000, 800, out);
    expect(out.x).toBe(500);
    expect(out.y).toBe(320);
    expect(out.visible).toBe(true);
  });
});

describe('combat name resolver', () => {
  it('selection wins when its name matches, even at 80 m', () => {
    const objs = [obj(5, 'Drudge', 80), obj(6, 'Drudge', 10)];
    expect(resolveCombatTarget('Drudge', 5, 1, me, objs)).toBe(5);
  });

  it('signed guids compare as unsigned', () => {
    const S = 0x80000001;
    expect(resolveCombatTarget('Drudge', S | 0, 1, me, [obj(S, 'Drudge', 80), obj(6, 'Drudge', 10)])).toBe(S);
    expect(resolveCombatTarget('Drudge', 0, S | 0, me, [obj(S, 'Drudge', 5), obj(6, 'Drudge', 10)])).toBe(6);
  });

  it('nearest same-named creature within 60 m', () => {
    expect(resolveCombatTarget('Drudge', 0, 1, me, [obj(5, 'Drudge', 20), obj(6, 'Drudge', 10)])).toBe(6);
    expect(resolveCombatTarget('Drudge', 0, 1, me, [obj(5, 'Drudge', 61)])).toBeNull();
  });

  it('non-creatures and self never match', () => {
    expect(resolveCombatTarget('Drudge', 0, 1, me, [obj(5, 'Drudge', 5, 0x1)])).toBeNull();
    expect(resolveCombatTarget('Drudge', 0, 1, me, [obj(1, 'Drudge', 5)])).toBeNull();
    expect(resolveCombatTarget('Drudge', 1, 1, me, [obj(1, 'Drudge', 5)])).toBeNull();
  });

  it('selection that does not match falls back; wrong name never matches', () => {
    expect(resolveCombatTarget('Drudge', 7, 1, me, [obj(7, 'Banderling', 5), obj(6, 'Drudge', 10)])).toBe(6);
    expect(resolveCombatTarget('Drudge', 0, 1, me, [obj(6, 'drudge', 10)])).toBeNull();
  });
});
