/**
 * The pure rules of the release check's web client cases (tools/playtest/release/web.ts): material names, the Quest List's amounts and
 * order, and the order of its sections.
 */
import { describe, expect, it } from 'vitest';
import { amountValue, inSectionOrder, materialName, materialNameProblem, orderProblem } from '../tools/playtest/release/web.ts';

describe('material names', () => {
  it('puts the material in front of a name without it', () => {
    expect(materialName('Salvage (100)', 'Green Garnet')).toBe('Green Garnet Salvage (100)');
    expect(materialNameProblem('Green Garnet Salvage (100)', 'Salvage (100)', 'Green Garnet')).toBeNull();
  });
  it('moves a material the name already holds', () => {
    expect(materialName('Salvaged Linen', 'Linen')).toBe('Linen Salvaged');
    expect(materialNameProblem('Linen Salvaged', 'Salvaged Linen', 'Linen')).toBeNull();
  });
  it('refuses a name with no material, the stored name and a doubled material', () => {
    expect(materialNameProblem('Salvage (100)', 'Salvage (100)', 'Green Garnet')).toContain('does not read');
    expect(materialNameProblem('Salvaged Linen', 'Salvaged Linen', 'Linen')).toContain('does not read');
    expect(materialNameProblem('Linen Salvaged Linen', 'Salvaged Linen', 'Linen')).toContain('2 times');
    expect(materialNameProblem('Green Garnet Green Garnet Salvage (100)', 'Salvage (100)', 'Green Garnet')).toContain('2 times');
  });
});

describe('Quest List amounts', () => {
  it('reads the number of each kind of amount', () => {
    expect(amountValue('up to 1.2M XP')).toBe(1_200_000);
    expect(amountValue('3,000M XP')).toBe(3_000_000_000);
    expect(amountValue('750,000 luminance')).toBe(750_000);
    expect(amountValue('1 stamp')).toBe(1);
    expect(amountValue('up to 135 MMDs')).toBe(135);
    expect(amountValue('under 0.1 MMD')).toBe(0.05);
    expect(amountValue(null)).toBeNull();
    expect(amountValue('Ready to start')).toBeNull();
  });
  it('accepts highest first with the unnumbered rows last', () => {
    expect(orderProblem([5, 5, 2, null, null])).toBeNull();
    expect(orderProblem([])).toBeNull();
  });
  it('names a row out of order', () => {
    expect(orderProblem([2, 5])).toContain('5 below 2');
    expect(orderProblem([null, 1])).toContain('below a row with no number');
  });
});

describe('Quest List sections', () => {
  it('keeps the fixed order, with sections left out', () => {
    expect(inSectionOrder(['progress', 'onCooldown', 'notStarted'])).toBe(true);
    expect(inSectionOrder(['onCooldown', 'progress'])).toBe(false);
    expect(inSectionOrder(['progress', 'other'])).toBe(false);
  });
});
