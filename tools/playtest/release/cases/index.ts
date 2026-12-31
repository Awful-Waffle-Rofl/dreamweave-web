/**
 * Release check: the case registry. Adding a case is one new file beside this one plus one import line and one list line here, both kept
 * sorted by case id so that branches adding cases at once merge cleanly.
 */
import type { ReleaseCase } from '../lib.ts';
import { b15 } from './b15.ts';
import { c1 } from './c1.ts';
import { c2 } from './c2.ts';
import { c3 } from './c3.ts';
import { i1 } from './i1.ts';
import { i2 } from './i2.ts';
import { i6 } from './i6.ts';
import { m11 } from './m11.ts';
import { q1 } from './q1.ts';
import { q2 } from './q2.ts';
import { q3 } from './q3.ts';
import { q4 } from './q4.ts';
import { q5 } from './q5.ts';
import { q6 } from './q6.ts';
import { q7 } from './q7.ts';
import { q8 } from './q8.ts';
import { q9 } from './q9.ts';

export const CASES: readonly ReleaseCase[] = [
  b15,
  c1,
  c2,
  c3,
  i1,
  i2,
  i6,
  m11,
  q1,
  q2,
  q3,
  q4,
  q5,
  q6,
  q7,
  q8,
  q9,
];
