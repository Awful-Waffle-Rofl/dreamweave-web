/**
 * Self-test for tools/lib/perf-profile-lib.ts: a tiny minified bundle plus its source map are written to a temp dir (the map is
 * generated here, not committed), a fake CPU profile points into the bundle, and the original function name must come back.
 * Mutation: PERF_SELFTEST_DROP_MAP=1 writes the bundle without its .map; the symbolication checks must then FAIL.
 * Usage: npx tsx tools/perf-profile-lib.selftest.ts   (exit 1 on a failed check)
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SourceMapGenerator } from 'source-map-js';
import { Symbolicator, inclusiveMsPerFrame, profileDiff, selfMsPerFrame, type CpuProfile } from './lib/perf-profile-lib.ts';

let fail = 0;
const eq = (name: string, got: unknown, want: unknown): void => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w) { fail++; console.error(`FAIL ${name}\n  got  ${g}\n  want ${w}`); } else console.log(`ok   ${name}`);
};

// Fixture: one minified line `function a(){b()}function b(){}` ; a = updateAnimations (src/anim/ServerObjectManager.ts:10), b = tick (:20).
const dir = mkdtempSync(join(tmpdir(), 'perf-profile-selftest-'));
mkdirSync(join(dir, 'assets'));
const bundle = 'function a(){b()}function b(){}\n//# sourceMappingURL=index-FIX.js.map\n';
writeFileSync(join(dir, 'assets/index-FIX.js'), bundle);
if (!process.env.PERF_SELFTEST_DROP_MAP) {
  const g = new SourceMapGenerator({ file: 'index-FIX.js' });
  g.addMapping({ generated: { line: 1, column: 9 }, original: { line: 10, column: 9 }, source: 'packages/renderer/src/anim/ServerObjectManager.ts', name: 'updateAnimations' });
  g.addMapping({ generated: { line: 1, column: 26 }, original: { line: 20, column: 9 }, source: 'packages/renderer/src/anim/ServerObjectManager.ts', name: 'tick' });
  writeFileSync(join(dir, 'assets/index-FIX.js.map'), g.toString());
}
const URL_ = 'https://stage.example/assets/index-FIX.js?v=1';
// V8 reports the function START (column 0 for `a`, 17 for `b`): on `function`, not on the name token.
const sym = Symbolicator.fromDir(dir);
const profile: CpuProfile = {
  nodes: [
    { id: 1, callFrame: { functionName: '(root)' }, children: [2, 5] },
    { id: 2, callFrame: { functionName: 'a', url: URL_, lineNumber: 0, columnNumber: 0 }, parent: 1, children: [3] },
    { id: 3, callFrame: { functionName: 'b', url: URL_, lineNumber: 0, columnNumber: 17 }, parent: 2 },
    { id: 5, callFrame: { functionName: '(idle)' }, parent: 1 },
  ],
  // samples: a, b, b, idle ; timeDeltas us: sample i's ms = timeDeltas[i+1]
  samples: [2, 3, 3, 5], timeDeltas: [0, 1000, 2000, 4000],
};
const self = selfMsPerFrame(profile, 2, { symbolicator: sym });
const keyB = 'tick packages/renderer/src/anim/ServerObjectManager.ts:20';
const keyA = 'updateAnimations packages/renderer/src/anim/ServerObjectManager.ts:10';
eq('symbolicated self ms per frame (a=1ms/2, b=(2+4)ms/2; idle dropped)', [self.get(keyA), self.get(keyB), self.has('(idle)')], [0.5, 3, false]);
const inc = inclusiveMsPerFrame(profile, 2, { symbolicator: sym });
eq('inclusive: a covers b (a = 1+2+4 ms... b only 2+4)', [inc.get(keyA), inc.get(keyB)], [3.5, 3]);
eq('unsymbolicated keys keep the minified name', [...selfMsPerFrame(profile, 2).keys()].sort(), ['a index-FIX.js:1', 'b index-FIX.js:1']);

const d = profileDiff([new Map([['x', 1], ['y', 5]]), new Map([['x', 3], ['y', 5]])], [new Map([['x', 2], ['y', 5], ['z', 4]]), new Map([['x', 2], ['y', 5], ['z', 4]])], 1);
eq('profileDiff: sorted by |delta|, missing = 0, floor flag', d.map((r) => [r.key, r.delta, r.aboveFloor]), [['z', 4, true], ['x', 0, false], ['y', 0, false]]);
eq('profileDiff keeps the per-profile values for perf-stats', [d[1].aVals, d[1].bVals], [[1, 3], [2, 2]]);
rmSync(dir, { recursive: true, force: true });
if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
console.log('all checks passed');
