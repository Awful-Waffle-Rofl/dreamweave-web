/** tools/dump-env-cells.ts refuses a missing, empty, NaN or half-given landblock and x/y (an empty argument read as landblock 0 and dumped nothing, exit 0). */
import { describe, expect, it } from 'vitest';
import { parseDumpEnvCellsArgs } from '../tools/lib/dump-env-cells-args.ts';

describe('parseDumpEnvCellsArgs', () => {
  it('takes a landblock alone, or a landblock with both x and y', () => {
    expect(parseDumpEnvCellsArgs(['0x0007'])).toEqual({ lb: 7, px: null, py: null });
    expect(parseDumpEnvCellsArgs(['0x0007', '130', '-80'])).toEqual({ lb: 7, px: 130, py: -80 });
  });
  it('refuses no argument, an empty one, a non-number and a landblock out of range', () => {
    for (const a of [[], [''], ['  '], ['abc'], ['0x10000'], ['-1'], ['1.5']]) expect(typeof parseDumpEnvCellsArgs(a)).toBe('string');
  });
  it('refuses x without y, an empty or non-finite x/y, and extra arguments', () => {
    for (const a of [['0x0007', '5'], ['0x0007', 'a', 'b'], ['0x0007', '5', 'b'], ['0x0007', '', ''], ['0x0007', 'NaN', '1'], ['0x0007', 'Infinity', '1'], ['0x0007', '1', '2', '3']]) {
      expect(typeof parseDumpEnvCellsArgs(a)).toBe('string');
    }
  });
});
