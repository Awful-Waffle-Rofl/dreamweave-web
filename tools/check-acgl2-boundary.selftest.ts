/**
 * Self-test for tools/check-acgl2-boundary.ts (pure path matching on fixture lists built here).
 * Usage: npx tsx tools/check-acgl2-boundary.selftest.ts   (exit 1 on a failed check)
 */
import { boundaryViolations } from './check-acgl2-boundary.ts';

let fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fail++; console.error(`FAIL ${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); } else console.log(`ok   ${name}`);
};

const root = '/work/dw/';
const clean = [
  `${root}node_modules/typescript/lib/lib.es2022.d.ts`,
  `${root}packages/acgl2/src/index.ts`,
  `${root}packages/dat-parser/src/index.ts`,
  `${root}packages/shared/src/index.ts`,
];
eq('clean list passes', boundaryViolations(clean), []);
eq('empty list passes', boundaryViolations([]), []);
eq('three runtime flagged', boundaryViolations([...clean, `${root}node_modules/three/build/three.module.js`]), [`${root}node_modules/three/build/three.module.js`]);
eq('three types flagged', boundaryViolations([...clean, `${root}node_modules/@types/three/index.d.ts`]), [`${root}node_modules/@types/three/index.d.ts`]);
eq('renderer flagged', boundaryViolations([...clean, `${root}packages/renderer/src/index.ts`]), [`${root}packages/renderer/src/index.ts`]);
eq('windows separators flagged', boundaryViolations(['C:\\dw\\packages\\renderer\\src\\a.ts']), ['C:\\dw\\packages\\renderer\\src\\a.ts']);
eq('lookalikes pass', boundaryViolations([`${root}node_modules/three-mesh-bvh/x.d.ts`, `${root}packages/renderer-utils/src/a.ts`, `${root}node_modules/@types/threeish/a.d.ts`]), []);
eq('all offenders kept in order', boundaryViolations([`${root}packages/renderer/a.ts`, ...clean, `${root}node_modules/three/b.js`]).length, 2);

if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
console.log('all checks passed');
