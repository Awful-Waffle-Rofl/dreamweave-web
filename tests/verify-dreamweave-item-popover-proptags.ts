/** Item hover popover property-tag numbers (dreamweave/ui/itemPopover/propTags.ts): presence, absence and number formatting. */
import { describe, it, expect } from 'vitest';
import { propTagNumbers, trimNumber } from '../packages/renderer/src/dreamweave/ui/itemPopover/propTags.js';

const floats = (o: Record<number, number>) => ({ propertiesFloat: new Map(Object.entries(o).map(([k, v]) => [Number(k), v])) });
const none = () => undefined;

describe('Biting Strike (Float 147)', () => {
  it('prints the crit chance as a percent', () => {
    expect(propTagNumbers(floats({ 147: 0.15 }), none)['Biting Strike']).toBe('15%');
    expect(propTagNumbers(floats({ 147: 0.1 }), none)['Biting Strike']).toBe('10%');
    expect(propTagNumbers(floats({ 147: 0.075 }), none)['Biting Strike']).toBe('7.5%');
    expect(propTagNumbers(floats({ 147: 0.3333 }), none)['Biting Strike']).toBe('33.33%');
  });
  it('is absent without the property', () => {
    expect(propTagNumbers(floats({}), none)['Biting Strike']).toBeUndefined();
    expect(propTagNumbers({}, none)).toEqual({});
  });
});

describe('Crushing Blow (Float 136)', () => {
  it('prints the total crit multiplier x(1+v)', () => {
    expect(propTagNumbers(floats({ 136: 2.0 }), none)['Crushing Blow']).toBe('x3');
    expect(propTagNumbers(floats({ 136: 0.25 }), none)['Crushing Blow']).toBe('x1.25');
    expect(propTagNumbers(floats({ 136: 1.5 }), none)['Crushing Blow']).toBe('x2.5');
  });
  it('is absent without the property', () => {
    expect(propTagNumbers(floats({ 147: 0.1 }), none)['Crushing Blow']).toBeUndefined();
  });
});

describe('Resistance Cleaving (Float 157)', () => {
  it('prints x(1+v)', () => {
    expect(propTagNumbers(floats({ 157: 1.0 }), none)['Resistance Cleaving']).toBe('x2');
    expect(propTagNumbers(floats({ 157: 0.5 }), none)['Resistance Cleaving']).toBe('x1.5');
  });
  it('is absent without the property', () => {
    expect(propTagNumbers(floats({ 136: 1 }), none)['Resistance Cleaving']).toBeUndefined();
  });
});

describe('Cast on Strike (DID 55)', () => {
  const did = (id: number) => ({ propertiesDataID: new Map([[55, id]]) });
  it('shows the resolved spell name', () => {
    expect(propTagNumbers(did(2155), id => (id === 2155 ? 'Flame Bolt VII' : undefined))['Cast on Strike']).toBe('Flame Bolt VII');
  });
  it('is absent when the name does not resolve, or the id is absent', () => {
    expect(propTagNumbers(did(2155), none)['Cast on Strike']).toBeUndefined();
    expect(propTagNumbers(did(2155), () => '')['Cast on Strike']).toBeUndefined();
    expect(propTagNumbers({ propertiesDataID: new Map() }, () => 'x')['Cast on Strike']).toBeUndefined();
  });
});

describe('32-bit float noise from the wire', () => {
  const f = Math.fround;
  it('does not leak float32 digits', () => {
    expect(propTagNumbers(floats({ 147: f(0.15) }), none)['Biting Strike']).toBe('15%');
    expect(propTagNumbers(floats({ 136: f(0.1) }), none)['Crushing Blow']).toBe('x1.1');
    expect(propTagNumbers(floats({ 157: f(0.25) }), none)['Resistance Cleaving']).toBe('x1.25');
  });
});

describe('formatting', () => {
  it('up to 2 decimals, trailing zeros trimmed', () => {
    expect(trimNumber(3)).toBe('3');
    expect(trimNumber(1.25)).toBe('1.25');
    expect(trimNumber(1.5)).toBe('1.5');
    expect(trimNumber(0.1 + 0.2)).toBe('0.3');
    expect(trimNumber(1.005 * 1000)).toBe('1005');
  });
  it('ignores non-finite floats', () => {
    expect(propTagNumbers(floats({ 136: NaN, 147: Infinity }), none)).toEqual({});
  });
  it('all four tags together', () => {
    const data = { ...floats({ 136: 2, 147: 0.1, 157: 0.25 }), propertiesDataID: new Map([[55, 7]]) };
    expect(propTagNumbers(data, () => 'Spark')).toEqual({
      'Crushing Blow': 'x3', 'Biting Strike': '10%', 'Resistance Cleaving': 'x1.25', 'Cast on Strike': 'Spark',
    });
  });
});
