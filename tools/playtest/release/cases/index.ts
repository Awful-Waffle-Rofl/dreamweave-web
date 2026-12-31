/**
 * Release check: the case registry. Adding a case is one new file beside this one plus one import line and one list line here, both kept
 * sorted by case id so that branches adding cases at once merge cleanly.
 */
import type { ReleaseCase } from '../lib.ts';
import { b15 } from './b15.ts';
import { c2 } from './c2.ts';
import { i1 } from './i1.ts';
import { i2 } from './i2.ts';
import { k1 } from './k1.ts';
import { k2 } from './k2.ts';
import { k3 } from './k3.ts';
import { k4 } from './k4.ts';
import { k5 } from './k5.ts';
import { q6 } from './q6.ts';
import { q7 } from './q7.ts';

export const CASES: readonly ReleaseCase[] = [
  b15,
  c2,
  i1,
  i2,
  k1,
  k2,
  k3,
  k4,
  k5,
  q6,
  q7,
];
