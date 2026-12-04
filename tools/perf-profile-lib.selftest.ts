/**
 * Self-test for tools/lib/perf-profile-lib.ts. A small source is minified with esbuild (names mangled, source map generated), run
 * under node's own V8 CPU profiler so the call frames carry the columns V8 really reports, and the frames must symbolicate back to
 * the original `fn src/fix.ts:line`. Shapes: a function calling another, one whose parameter shares a name with another function,
 * a class method, a const arrow, an object method, an anonymous callback.
 * Mutation: PERF_SELFTEST_DROP_MAP=1 withholds the .map; the symbolication checks must then FAIL.
 * Usage: npx tsx tools/perf-profile-lib.selftest.ts   (exit 1 on a failed check)
 */
import { Session } from 'node:inspector';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInThisContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { Symbolicator, inclusiveMsPerFrame, profileDiff, selfMsPerFrame, type CpuProfile } from './lib/perf-profile-lib.ts';

let fail = 0;
const eq = (name: string, got: unknown, want: unknown): void => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w) { fail++; console.error(`FAIL ${name}\n  got  ${g}\n  want ${w}`); } else console.log(`ok   ${name}`);
};

// One construct per line. `alpha` takes a parameter named like another function (`spin`), the trap for a token search near the column.
const SRC = [
  'export function spin(ms) { const end = performance.now() + ms; while (performance.now() < end); }', // 1
  'export function alpha(spin2) { spin(spin2); }',                                                    // 2
  'export function runAll(alpha2) { alpha(alpha2); }',                                                // 3
  'export class Thing { tick(ms) { spin(ms); } }',                                                    // 4
  'export const arrow = (ms) => { spin(ms); };',                                                      // 5
  'export const obj = { method(ms) { spin(ms); } };',                                                  // 6
  'export function withCb(ms) { [1].forEach(() => { spin(ms); }); }',                                 // 7
  'globalThis.go = (ms) => { runAll(ms); new Thing().tick(ms); arrow(ms); obj.method(ms); withCb(ms); };', // 8
].join('\n');
const built = buildSync({ stdin: { contents: SRC, sourcefile: 'src/fix.ts', loader: 'js' }, bundle: true, minify: true, sourcemap: 'external', format: 'iife', write: false, outfile: 'fix.js' });
const code = built.outputFiles.find((f) => f.path.endsWith('.js'))!.text, mapText = built.outputFiles.find((f) => f.path.endsWith('.map'))!.text;
const dir = mkdtempSync(join(tmpdir(), 'perf-profile-selftest-'));
mkdirSync(join(dir, 'assets'));
writeFileSync(join(dir, 'assets/fix.js'), code);
if (!process.env.PERF_SELFTEST_DROP_MAP) writeFileSync(join(dir, 'assets/fix.js.map'), mapText);

const session = new Session(); session.connect();
const post = (m: string, p?: object): Promise<any> => new Promise((res, rej) => session.post(m, p ?? {}, (e, r) => (e ? rej(e) : res(r))));
await post('Profiler.enable'); await post('Profiler.setSamplingInterval', { interval: 100 }); await post('Profiler.start');
runInThisContext(code, { filename: 'https://stage.example/assets/fix.js' });
(globalThis as unknown as { go: (ms: number) => void }).go(25);
const { profile } = await post('Profiler.stop') as { profile: CpuProfile };
session.disconnect();

const sym = Symbolicator.fromDir(dir);
const self = inclusiveMsPerFrame(profile, 1, { symbolicator: sym });  // inclusive: alpha / runAll hold no self time
const keys = [...self.keys()].filter((k) => !k.startsWith('(') && /fix\.ts|fix\.js/.test(k));
const at = (line: number): string[] => keys.filter((k) => k.endsWith(`:${line}`));
eq('spin keeps its own name', at(1).map((k) => k.split(' ')[0]).includes('spin') && at(1).every((k) => k === 'spin src/fix.ts:1'), true);
eq('alpha (parameter named like a callee)', at(2), ['alpha src/fix.ts:2']);
eq('runAll (calls alpha)', at(3), ['runAll src/fix.ts:3']);
for (const [what, line] of [['class method', 4], ['const arrow', 5], ['object method', 6], ['anonymous callback', 7], ['top arrow', 8]] as const) {
  // The map may carry no name for these: then the minified name stays, but the file:line must be the construct's own line.
  const ks = at(line);
  eq(`${what}: lands on its own source line and borrows no other function's name`, [ks.length > 0, ks.every((k) => !/^(spin|alpha|runAll) /.test(k))], [true, true]);
}
// Pinned current behaviour (N1): esbuild drops the parens of a single-parameter arrow, so V8's column lands on the parameter and the map
// names IT. The file:line is the authoritative part; a change to these two keys must be deliberate.
eq('const arrow with one parameter is keyed by its parameter name, on its own line', at(5), ['ms src/fix.ts:5']);
eq('top-level arrow with one parameter is keyed by its parameter name, on its own line', at(8), ['ms src/fix.ts:8']);
eq('no key falls back to the minified script', keys.some((k) => k.includes('fix.js:')), false);

// Arithmetic on a hand-built profile (symbolicator-free keys).
const hand: CpuProfile = {
  nodes: [
    { id: 1, callFrame: { functionName: '(root)' }, children: [2, 5] },
    { id: 2, callFrame: { functionName: 'a', url: 'x/index-FIX.js', lineNumber: 0, columnNumber: 0 }, parent: 1, children: [3] },
    { id: 3, callFrame: { functionName: 'b', url: 'x/index-FIX.js', lineNumber: 0, columnNumber: 17 }, parent: 2 },
    { id: 5, callFrame: { functionName: '(idle)' }, parent: 1 },
  ],
  samples: [2, 3, 3, 5], timeDeltas: [0, 1000, 2000, 4000],
};
const hs = selfMsPerFrame(hand, 2), hi = inclusiveMsPerFrame(hand, 2);
eq('self ms per frame (a=1ms/2, b=(2+4)ms/2; idle dropped)', [hs.get('a index-FIX.js:1'), hs.get('b index-FIX.js:1'), hs.has('(idle)')], [0.5, 3, false]);
eq('inclusive: a covers b', [hi.get('a index-FIX.js:1'), hi.get('b index-FIX.js:1')], [3.5, 3]);

const d = profileDiff([new Map([['x', 1], ['y', 5]]), new Map([['x', 3], ['y', 5]])], [new Map([['x', 2], ['y', 5], ['z', 4]]), new Map([['x', 2], ['y', 5], ['z', 4]])], 1);
eq('profileDiff: sorted by |delta|, missing = 0, floor flag', d.map((r) => [r.key, r.delta, r.aboveFloor]), [['z', 4, true], ['x', 0, false], ['y', 0, false]]);
eq('profileDiff keeps the per-profile values for perf-stats', [d[1].aVals, d[1].bVals], [[1, 3], [2, 2]]);
rmSync(dir, { recursive: true, force: true });
if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
console.log('all checks passed');
