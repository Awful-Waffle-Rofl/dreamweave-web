/**
 * Self-test for tools/perf-browser-pair.ts (pure: fixtures built here, no files, no browser).
 * Usage: npx tsx tools/perf-browser-pair.selftest.ts   (exit 1 on a failed check)
 */
import { main } from './perf-browser-pair.ts';
import { classify, formatPair, pair, type PairClass, type PairInput } from './lib/perf-browser-pair-lib.ts';

setTimeout(() => { console.error('selftest watchdog: still running after 30 s'); process.exit(1); }, 30_000).unref();
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) { fail++; console.error(`FAIL ${name} ${detail}`); } else console.log(`ok   ${name} ${detail}`); };

type V = string;
const sc = (verdict: V, deltaMs: number, minDetectableMs: number) => ({ verdict, frame: { deltaMs }, minDetectableMs });
const edgeFile = (scen: Record<string, ReturnType<typeof sc>>, o: Partial<PairInput> = {}): PairInput => ({ kind: 'ab', base: 'aaa', cand: 'bbb', scenarios: scen, ...o });
const ffFile = (scen: Record<string, ReturnType<typeof sc>>, o: Partial<PairInput> = {}): PairInput => ({ kind: 'ab', base: 'aaa', cand: 'bbb', browser: { name: 'firefox', version: '134.0' }, scenarios: scen, ...o });

// --- all 3x3 pairs: [edge, firefox] -> class
const EXPECT: Record<string, PairClass> = {
  'improved/improved': 'both improved', 'improved/neutral': 'edge-only improvement', 'improved/regressed': 'firefox-only regression',
  'neutral/improved': 'firefox-only improvement', 'neutral/neutral': 'agree neutral', 'neutral/regressed': 'firefox-only regression',
  'regressed/improved': 'edge-only regression', 'regressed/neutral': 'edge-only regression', 'regressed/regressed': 'both regressed',
};
for (const [k, want] of Object.entries(EXPECT)) {
  const [e, f] = k.split('/') as [V, V];
  const r = pair(edgeFile({ s: sc(e, -1, 0.5) }), ffFile({ s: sc(f, -3, 1.5) }));
  check(`pair ${k}`, r.rows[0]!.class === want && classify(e as 'improved', f as 'improved') === want, `${r.rows[0]!.class}`);
}

// --- each side keeps its own numbers, nothing combined
{
  const r = pair(edgeFile({ s: sc('neutral', 0.1, 0.4) }), ffFile({ s: sc('regressed', 2.5, 1.2) }));
  const row = r.rows[0]!;
  check('sides carried separately', row.edge?.deltaMs === 0.1 && row.edge?.minDetectableMs === 0.4 && row.firefox?.deltaMs === 2.5 && row.firefox?.minDetectableMs === 1.2);
  check('only per-side keys in a row (no cross-browser number)', Object.keys(row).sort().join() === 'class,edge,firefox,scenario,why');
  check('browserOnlyRegression set', r.browserOnlyRegression === true);
  check('human table prints each side', formatPair(r).some((l) => l.includes('edge:') && l.includes('+0.100 ms')) && formatPair(r).some((l) => l.includes('firefox:') && l.includes('+2.500 ms')));
}
check('both regressed is not a browser-only regression', pair(edgeFile({ s: sc('regressed', 1, 1) }), ffFile({ s: sc('regressed', 2, 1) })).browserOnlyRegression === false);

// --- not-comparable causes
const okE = { s: sc('neutral', 0, 1) };
const cause = (name: string, e: PairInput, f: PairInput, match: RegExp) => {
  const r = pair(e, f);
  check(`not-comparable: ${name}`, r.rows.length > 0 && r.rows.every((x) => x.class === 'not-comparable' && match.test(x.why)), JSON.stringify(r.rows.map((x) => x.why)));
};
for (const v of ['not-comparable', 'undecidable', 'screened-out', 'undecided (budget)']) {
  cause(`edge verdict ${v}`, edgeFile({ s: sc(v, 0, 1) }), ffFile(okE), new RegExp(`edge verdict is ${v.replace(/[()]/g, '\\$&')}`));
  cause(`firefox verdict ${v}`, edgeFile(okE), ffFile({ s: sc(v, 0, 1) }), new RegExp(`firefox verdict is ${v.replace(/[()]/g, '\\$&')}`));
}
cause('base sha differs', edgeFile(okE), ffFile(okE, { base: 'zzz' }), /base differs/);
cause('cand sha differs', edgeFile(okE), ffFile(okE, { cand: 'zzz' }), /cand differs/);
cause('edge file is a firefox run', edgeFile(okE, { browser: { name: 'firefox', version: '1' } }), ffFile(okE), /not an Edge run/);
cause('firefox file has no browser key (an Edge run)', edgeFile(okE), edgeFile(okE), /not a Firefox run/);
cause('firefox file is edge-named', edgeFile(okE), ffFile(okE, { browser: { name: 'edge', version: '1' } }), /not a Firefox run/);
cause('missing sha', edgeFile(okE, { base: undefined }), ffFile(okE), /no base or cand sha/);
{
  const r = pair(edgeFile({ s: sc('improved', -1, 1) }), ffFile({ s: sc('regressed', 1, 1) }, { cand: 'zzz' }));
  check('a sha mismatch never yields a regression', r.rows[0]!.class === 'not-comparable' && !r.browserOnlyRegression);
}
// --- R2: scenario-set mismatch is per row
{
  const r = pair(edgeFile({ s: sc('improved', -1, 1), t: sc('neutral', 0, 1) }), ffFile({ s: sc('regressed', 1, 1), u: sc('neutral', 0, 1) }));
  const by = Object.fromEntries(r.rows.map((x) => [x.scenario, x]));
  check('R2 shared scenario still compared', by.s!.class === 'firefox-only regression' && r.browserOnlyRegression === true);
  check('R2 edge-only scenario', by.t!.class === 'not-comparable' && by.t!.why === 'not-comparable (only in edge)');
  check('R2 firefox-only scenario', by.u!.class === 'not-comparable' && by.u!.why === 'not-comparable (only in firefox)');
  check('R2 no file-level problem for a set mismatch', r.fileProblems.length === 0);
}
{
  const r = pair(edgeFile({ s: sc('neutral', 0, 1) }), ffFile({ s: sc('regressed', 1, 1) }, { base: 'zzz' }));
  check('R2 sha mismatch stays file-level', r.fileProblems.length === 1 && r.rows[0]!.class === 'not-comparable');
}

// --- R1: pixels-changed on one side
for (const other of ['improved', 'neutral', 'regressed']) {
  const a = pair(edgeFile({ s: sc(other, 0, 1) }), ffFile({ s: sc('pixels-changed', 0, 1) }));
  check(`R1 firefox pixels-changed vs edge ${other}`, a.rows[0]!.class === 'firefox-only pixel change' && a.browserOnlyPixelChange === true && a.browserOnlyRegression === false);
  const b = pair(edgeFile({ s: sc('pixels-changed', 0, 1) }), ffFile({ s: sc(other, 0, 1) }));
  check(`R1 edge pixels-changed vs firefox ${other}`, b.rows[0]!.class === 'edge-only pixel change' && b.browserOnlyPixelChange === true && b.browserOnlyRegression === false);
}
{
  const r = pair(edgeFile({ s: sc('pixels-changed', 0, 1) }), ffFile({ s: sc('pixels-changed', 0, 1) }));
  check('R1 both pixels-changed', r.rows[0]!.class === 'both pixels-changed' && r.browserOnlyPixelChange === false);
  cause('R1 pixels-changed vs undecidable is not-comparable', edgeFile({ s: sc('pixels-changed', 0, 1) }), ffFile({ s: sc('undecidable', 0, 1) }), /edge verdict is pixels-changed/);
  check('R1 flag false with no pixel change', pair(edgeFile(okE), ffFile(okE)).browserOnlyPixelChange === false);
}

// --- C1: kind must be ab
for (const k of ['ablate', 'aa', undefined]) {
  let msg = '';
  try { pair(edgeFile(okE, { kind: k }), ffFile(okE)); } catch (e) { msg = (e as Error).message; }
  check(`C1 edge kind ${String(k)} refused`, /not a perf-ab A\/B result/.test(msg) && msg.includes(k ?? 'absent'), msg);
  msg = '';
  try { pair(edgeFile(okE), ffFile(okE, { kind: k })); } catch (e) { msg = (e as Error).message; }
  check(`C1 firefox kind ${String(k)} refused`, /--firefox file is not a perf-ab/.test(msg), msg);
}

// --- CLI exit codes
const io = (files: Record<string, string>) => {
  const out: string[] = [], err: string[] = [];
  return { out, err, deps: { readText: (p: string) => { if (!(p in files)) throw new Error(`ENOENT ${p}`); return files[p]!; }, out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
};
const files = { e: JSON.stringify(edgeFile({ s: sc('neutral', 0, 1) })), f: JSON.stringify(ffFile({ s: sc('regressed', 2, 1) })), bad: '{nope', arr: '[]' };
{
  const t = io(files);
  check('exit 0 even with a regression', main(['--edge', 'e', '--firefox', 'f'], t.deps) === 0 && t.out.join('\n').includes('firefox-only regression'));
}
{
  const t = io(files);
  const code = main(['--edge', 'e', '--firefox', 'f', '--json'], t.deps);
  const j = JSON.parse(t.out.join('\n')) as { rows: { class: string }[]; browserOnlyRegression: boolean };
  check('--json output parses', code === 0 && j.rows[0]!.class === 'firefox-only regression' && j.browserOnlyRegression === true);
}
check('exit 64: no args', main([], io(files).deps) === 64);
check('exit 64: one file', main(['--edge', 'e'], io(files).deps) === 64);
check('exit 64: unknown flag', main(['--edge', 'e', '--firefox', 'f', '--run'], io(files).deps) === 64);
check('exit 64: flag without value', main(['--edge', '--firefox', 'f'], io(files).deps) === 64);
check('exit 2: unreadable file', main(['--edge', 'nope', '--firefox', 'f'], io(files).deps) === 2);
check('exit 2: malformed JSON', main(['--edge', 'bad', '--firefox', 'f'], io(files).deps) === 2);
{
  const t = io({ ...files, abl: JSON.stringify(edgeFile(okE, { kind: 'ablate' })) });
  check('exit 2: kind not ab, message names the kind', main(['--edge', 'abl', '--firefox', 'f'], t.deps) === 2 && t.err.join('\n').includes('kind: ablate'));
}
check('exit 2: not an object', main(['--edge', 'arr', '--firefox', 'f'], io(files).deps) === 2);

if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
console.log('all checks passed');
