/**
 * Release check: the case registry. Adding a case is one new file beside this one plus one import line and one list line here, both kept
 * sorted by case id so that branches adding cases at once merge cleanly.
 */
import type { ReleaseCase } from '../lib.ts';
import { b1 } from './b1.ts';
import { b15 } from './b15.ts';
import { b2 } from './b2.ts';
import { c2 } from './c2.ts';
import { i1 } from './i1.ts';
import { i2 } from './i2.ts';
import { q6 } from './q6.ts';
import { q7 } from './q7.ts';

export const CASES: readonly ReleaseCase[] = [
  b1,
  b15,
  b2,
  c2,
  i1,
  i2,
  q6,
  q7,
];
