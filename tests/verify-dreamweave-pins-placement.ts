/**
 * DreamWeave world pins: pure placement and distance text (dreamweave/pins/pinPlacement).
 */
import { describe, expect, it } from 'vitest';
import { PinFlag, type PinEntry } from '../packages/renderer/src/dreamweave/pins/pinWire.js';
import {
  PIN_COLORS, PIN_FAR_DISTANCE, beamPlacement, beamVisible, bearing8, formatPinDistance, pinWorld,
} from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import { serverPositionToWorld } from '../packages/renderer/src/world/PositionCorrection.js';

const pin = (over: Partial<PinEntry> = {}): PinEntry => ({
  slot: 1, flags: 0, cellId: 0xa9b4ffff, x: 10, y: 20, z: 30, realmId: 0, label: 'p', place: '', ...over,
});

describe('pinPlacement', () => {
  it('pinWorld_matchesServerPositionToWorld', () => {
    const e = pin();
    const w = serverPositionToWorld(e.cellId, e.x, e.y);
    expect(pinWorld(e)).toEqual({ x: w.worldX, y: 30, z: w.worldZ });
  });

  it('pinWorld_literalValues', () => {
    const w = pinWorld(pin({ cellId: 0xa9b4ffff, x: 10, y: 20 }));
    expect(w.x).toBe(32458);
    expect(w.z).toBe(34580);
  });

  it('PIN_COLORS_slotsOneToFive', () => {
    expect(PIN_COLORS).toEqual(['#ff4a4a', '#4a9bff', '#46e07a', '#ffc23a', '#b46bff']);
    expect(PIN_FAR_DISTANCE).toBe(1500);
  });

  it('beamVisible_hiddenIndoorOtherRealm_false', () => {
    expect(beamVisible(pin(), false)).toBe(true);
    expect(beamVisible(pin({ flags: PinFlag.Quest }), false)).toBe(true);
    expect(beamVisible(pin({ flags: PinFlag.Hidden }), false)).toBe(false);
    expect(beamVisible(pin({ flags: PinFlag.Indoor }), false)).toBe(false);
    expect(beamVisible(pin({ flags: PinFlag.OtherRealm }), false)).toBe(false);
  });

  it('beamVisible_viewerIndoors_false', () => {
    expect(beamVisible(pin(), true)).toBe(false);
  });

  it('beamPlacement_nearPin_truePosition', () => {
    const r = beamPlacement({ x: 0, y: 0, z: 0 }, { x: 300, y: 40, z: 400 }, 5000);
    expect(r).toMatchObject({ x: 300, y: 40, z: 400, far: false });
    expect(r.distance).toBeCloseTo(Math.hypot(300, 40, 400), 6);
  });

  it('beamPlacement_farPin_clampedInsideCameraFar', () => {
    const viewer = { x: 100, y: 5, z: 200 };
    const r = beamPlacement(viewer, { x: 100 + 18000, y: 77, z: 200 + 24000 }, 900);
    expect(r.far).toBe(true);
    expect(Math.hypot(r.x - viewer.x, r.z - viewer.z)).toBeCloseTo(720, 6);
    expect(r.x - viewer.x).toBeCloseTo(432, 6);
    expect(r.z - viewer.z).toBeCloseTo(576, 6);
    expect(r.y).toBe(77);
    expect(r.distance).toBeCloseTo(Math.hypot(18000, 72, 24000), 3);
  });

  it('beamPlacement_largeCameraFar_clampsAtPinFarDistance', () => {
    const r = beamPlacement({ x: 0, y: 0, z: 0 }, { x: 30000, y: 0, z: 0 }, 100000);
    expect(r.far).toBe(true);
    expect(r.x).toBeCloseTo(PIN_FAR_DISTANCE, 6);
  });

  it('formatPinDistance_cases', () => {
    expect(formatPinDistance(0)).toBe('0 m');
    expect(formatPinDistance(312.4)).toBe('312 m');
    expect(formatPinDistance(999)).toBe('999 m');
    expect(formatPinDistance(999.6)).toBe('1.0 km');
    expect(formatPinDistance(1000)).toBe('1.0 km');
    expect(formatPinDistance(1400)).toBe('1.4 km');
    expect(formatPinDistance(12300)).toBe('12.3 km');
    expect(formatPinDistance(1049.6)).toBe('1.1 km');
    expect(formatPinDistance(1150)).toBe('1.2 km');
    expect(formatPinDistance(1450)).toBe('1.5 km');
    expect(formatPinDistance(1950)).toBe('2.0 km');
    expect(formatPinDistance(9950)).toBe('10.0 km');
  });

  it('bearing8_cardinalsAndDiagonals', () => {
    expect(bearing8(0, -10)).toBe('N');
    expect(bearing8(10, -10)).toBe('NE');
    expect(bearing8(10, 0)).toBe('E');
    expect(bearing8(10, 10)).toBe('SE');
    expect(bearing8(0, 10)).toBe('S');
    expect(bearing8(-10, 10)).toBe('SW');
    expect(bearing8(-10, 0)).toBe('W');
    expect(bearing8(-10, -10)).toBe('NW');
  });
});
