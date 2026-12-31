/**
 * Release check: the case registry. Adding a case is one new file beside this one plus one import line and one list line here, both kept
 * sorted by case id so that branches adding cases at once merge cleanly.
 */
import type { ReleaseCase } from '../lib.ts';
import { b15 } from './b15.ts';
import { c1 } from './c1.ts';
import { c2 } from './c2.ts';
import { i1 } from './i1.ts';
import { i2 } from './i2.ts';
import { i6 } from './i6.ts';
import { q1 } from './q1.ts';
import { q3 } from './q3.ts';
import { q6 } from './q6.ts';
import { q7 } from './q7.ts';

export const CASES: readonly ReleaseCase[] = [
  b15,
  c1,
  c2,
  i1,
  i2,
  i6,
  q1,
  q3,
  q6,
  q7,
];
