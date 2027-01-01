/**
 * Release check: the case registry. Adding a case is one new file beside this one plus one import line and one list line here, both kept
 * sorted by case id so that branches adding cases at once merge cleanly.
 */
import type { ReleaseCase } from '../lib.ts';
import { b15 } from './b15.ts';
import { c2 } from './c2.ts';
import { i1 } from './i1.ts';
import { i2 } from './i2.ts';
import { i5 } from './i5.ts';
import { i8 } from './i8.ts';
import { k1 } from './k1.ts';
import { k2 } from './k2.ts';
import { k3 } from './k3.ts';
import { k4 } from './k4.ts';
import { k5 } from './k5.ts';
import { m1 } from './m1.ts';
import { m2 } from './m2.ts';
import { m3 } from './m3.ts';
import { m4 } from './m4.ts';
import { m5 } from './m5.ts';
import { m6 } from './m6.ts';
import { m7 } from './m7.ts';
import { m8 } from './m8.ts';
import { m9 } from './m9.ts';
import { m10 } from './m10.ts';
import { q6 } from './q6.ts';
import { q7 } from './q7.ts';

export const CASES: readonly ReleaseCase[] = [
  b15,
  c2,
  i1,
  i2,
  i5,
  i8,
  k1,
  k2,
  k3,
  k4,
  k5,
  m1,
  m2,
  m3,
  m4,
  m5,
  m6,
  m7,
  m8,
  m9,
  m10,
  q6,
  q7,
];
