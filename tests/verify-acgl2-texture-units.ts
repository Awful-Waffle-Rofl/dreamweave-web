/**
 * Guard: no two acgl2 texture units share a slot.
 *
 * A merge once auto-combined two TEX_UNIT_* constants at the same unit with no git conflict and no
 * failing test. WebGL2 guarantees only 16 fragment texture units, so every unit must be unique and
 * within 0..15.
 */
import { describe, expect, it } from 'vitest';
import * as Units from '../packages/acgl2/src/gl/Units.ts';

const MAX_UNITS = 16;

const units: Array<[string, number]> = Object.entries(Units as Record<string, unknown>)
  .filter(([name, value]) => name.startsWith('TEX_UNIT_') && typeof value === 'number')
  .map(([name, value]) => [name, value as number]);

describe('acgl2 texture units', () => {
  it('finds the TEX_UNIT_ exports (positive control)', () => {
    expect(units.length).toBeGreaterThanOrEqual(5);
  });

  it('gives every unit a unique slot', () => {
    const byValue = new Map<number, string[]>();
    for (const [name, value] of units) byValue.set(value, [...(byValue.get(value) ?? []), name]);
    const dupes = [...byValue.entries()]
      .filter(([, names]) => names.length > 1)
      .map(([value, names]) => `unit ${value}: ${names.join(', ')}`);
    expect(dupes, `texture units sharing a slot: ${dupes.join('; ')}`).toEqual([]);
  });

  it('keeps every unit an integer within 0..15', () => {
    const bad = units
      .filter(([, value]) => !Number.isInteger(value) || value < 0 || value >= MAX_UNITS)
      .map(([name, value]) => `${name}=${value}`);
    expect(bad, `texture units outside 0..${MAX_UNITS - 1}: ${bad.join(', ')}`).toEqual([]);
  });
});
