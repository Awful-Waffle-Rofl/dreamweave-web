/**
 * Release check: the case registry. Adding a case is one new file beside this one plus one import line and one list line here, both kept
 * sorted by case id so that branches adding cases at once merge cleanly.
 */
import type { ReleaseCase } from '../lib.ts';
import { b15 } from './b15.ts';
import { c2 } from './c2.ts';
import { i1 } from './i1.ts';
import { i2 } from './i2.ts';
import { q6 } from './q6.ts';
import { q7 } from './q7.ts';
import { w1 } from './w1.ts';
import { w2 } from './w2.ts';
import { w3 } from './w3.ts';
import { w4 } from './w4.ts';
import { w5 } from './w5.ts';
import { w8 } from './w8.ts';
import { w9 } from './w9.ts';
import { w10 } from './w10.ts';

export const CASES: readonly ReleaseCase[] = [
  b15,
  c2,
  i1,
  i2,
  q6,
  q7,
  w1,
  w2,
  w3,
  w4,
  w5,
  w8,
  w9,
  w10,
];
