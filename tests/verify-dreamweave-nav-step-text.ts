/** Nav step text vectors, identical to the table in the ACE contract doc Docs/WebClient/nav-route-v1.md (String vectors). */
import { describe, expect, it } from 'vitest';
import { formatDistance, stepLine } from '../packages/renderer/src/dreamweave/nav/navStepText.js';

describe('nav step text: formatDistance vectors', () => {
  const cases: Array<[number, string]> = [
    [999.4, '999 m'], [999.5, '1.0 km'], [999.6, '1.0 km'], [1000, '1.0 km'], [1049.99, '1.0 km'],
    [1050, '1.1 km'], [1234.5, '1.2 km'], [1.5, '2 m'], [2.5, '3 m'], [9999.9, '10.0 km'],
  ];
  for (const [input, out] of cases) it(`formatDistance(${input}) = ${out}`, () => expect(formatDistance(input)).toBe(out));
});

describe('nav step text: stepLine vectors', () => {
  it('carries the distance only from 1 m', () => {
    expect(stepLine(1, 4, 'Take Portal to Holtburg', 1234.5)).toBe('2/4 Take Portal to Holtburg (1.2 km)');
    expect(stepLine(0, 3, 'Walk to Pin 2', 4.5)).toBe('1/3 Walk to Pin 2 (5 m)');
    expect(stepLine(0, 3, 'Walk to Pin 2', 0.9)).toBe('1/3 Walk to Pin 2');
  });
});
