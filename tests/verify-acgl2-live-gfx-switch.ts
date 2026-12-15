/**
 * tools/acgl2-live-gfx-switch.ts verdicts: a step passes only when the preset took (or was shed under the chosen one), acgl2 is built and
 * healthy, the draw count is non-zero and the frame stats are fresh. Each failing reading fails for exactly its own reason.
 */
import { describe, expect, it } from 'vitest';
import { statsMoved, stepOk } from '../tools/acgl2-live-gfx-switch.ts';

describe('acgl2-live-gfx-switch step verdict', () => {
  it('a step that took, built, healthy, drawing and fresh is ok', () => {
    expect(stepOk('high', 'high', 'high', true, true, 2000, true)).toBe(true);
    expect(stepOk('classic', 'classic', 'classic', true, true, 10, true)).toBe(true);
  });
  it('a preset that did not take fails, and so does a chosen preset that is not the asked one', () => {
    expect(stepOk('high', 'low', 'low', true, true, 2000, true)).toBe(false);
    expect(stepOk('low', 'high', 'high', true, true, 2000, true)).toBe(false);
  });
  it('a shed High (active lower, High still chosen) passes; a shed that fell to classic, or a lower asked preset, does not', () => {
    expect(stepOk('high', 'medium', 'high', true, true, 2000, true)).toBe(true);
    expect(stepOk('high', 'low', 'high', true, true, 2000, true)).toBe(true);
    expect(stepOk('high', 'classic', 'high', true, true, 2000, true)).toBe(false);
    expect(stepOk('medium', 'high', 'medium', true, true, 2000, true)).toBe(false);
  });
  it('not built, unhealthy, no draws and a stale frame each fail on their own', () => {
    expect(stepOk('high', 'high', 'high', false, true, 2000, true)).toBe(false);
    expect(stepOk('high', 'high', 'high', true, false, 2000, true)).toBe(false);
    expect(stepOk('high', 'high', 'high', true, true, 0, true)).toBe(false);
    expect(stepOk('high', 'high', 'high', true, true, 2000, false)).toBe(false);
  });
});

describe('acgl2-live-gfx-switch statsMoved', () => {
  const a = { cullMs: 0.4, submitMs: 1.2, glCalls: 900, draws: 300, triangles: 5000, programSwitches: 12, textureBinds: 40 };
  it('identical reads are a frozen loop, any one moving field is a drawn frame', () => {
    expect(statsMoved(a, { ...a })).toBe(false);
    expect(statsMoved(a, { ...a, submitMs: 1.3 })).toBe(true);
    expect(statsMoved(a, { ...a, glCalls: 901 })).toBe(true);
  });
  it('a missing read is not fresh', () => {
    expect(statsMoved(null, a)).toBe(false);
    expect(statsMoved(a, null)).toBe(false);
  });
});
