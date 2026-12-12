/**
 * perf-browser-pair-lib - pure comparison of one Edge perf-ab result with one Firefox perf-ab result (Firefox lane design, Step 7).
 *
 * Each browser is judged ONLY against its own floor: the verdict in each file already says whether that browser's delta cleared that browser's A/A floor. This file
 * reads two verdicts per scenario and names the pairing. It never subtracts, divides or otherwise compares an Edge ms number with a Firefox ms number (their absolute costs
 * differ by roughly 2x per draw and so does their noise); each side's deltaMs and minDetectableMs are carried through unchanged, side by side.
 *
 * Nothing here touches a file or a browser.
 */

export type PairClass =
  | 'firefox-only regression'
  | 'edge-only regression'
  | 'both regressed'
  | 'both improved'
  | 'firefox-only improvement'
  | 'edge-only improvement'
  | 'agree neutral'
  | 'edge-only pixel change'
  | 'firefox-only pixel change'
  | 'both pixels-changed'
  | 'not-comparable';

/** The slice of a perf-ab result.json this tool reads (extra keys are ignored). A file with no `browser` key is an Edge run (perf-ab's resultFile). */
export interface PairInput {
  kind?: unknown;
  base?: unknown;
  cand?: unknown;
  browser?: { name?: unknown; version?: unknown };
  scenarios?: Record<string, { verdict?: unknown; frame?: { deltaMs?: unknown }; minDetectableMs?: unknown } | undefined>;
}

export interface SideReading { verdict: string; deltaMs: number | null; minDetectableMs: number | null }

export interface PairRow {
  scenario: string;
  class: PairClass;
  /** Why, for not-comparable; empty otherwise. */
  why: string;
  edge: SideReading | null;
  firefox: SideReading | null;
}

export interface PairReport {
  base: { edge: string | null; firefox: string | null };
  cand: { edge: string | null; firefox: string | null };
  browsers: { edge: string | null; firefox: string | null };
  /** Set when the files as a whole cannot be compared (sha mismatch, wrong browser, scenario sets differ): every row is then not-comparable with this reason. */
  fileProblems: string[];
  rows: PairRow[];
  /** True when any row is a firefox-only or edge-only regression. */
  browserOnlyRegression: boolean;
  /** True when any row has `pixels-changed` on exactly one side and a decided verdict on the other. */
  browserOnlyPixelChange: boolean;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The browser a file claims: an absent `browser` key is Edge (an Edge run's result.json is unchanged from before the Firefox lane). */
function browserOf(f: PairInput): { name: string | null; version: string | null } {
  if (f.browser === undefined) return { name: 'edge', version: null };
  return { name: str(f.browser?.name), version: str(f.browser?.version) };
}

function reading(f: PairInput, scenario: string): SideReading | null {
  const s = f.scenarios?.[scenario];
  if (!s || typeof s !== 'object') return null;
  return { verdict: str(s.verdict) ?? '(missing)', deltaMs: num(s.frame?.deltaMs), minDetectableMs: num(s.minDetectableMs) };
}

const DECIDED = new Set(['improved', 'neutral', 'regressed']);

/** The pairing of two decided verdicts. Edge first, Firefox second. */
export function classify(edge: 'improved' | 'neutral' | 'regressed', firefox: 'improved' | 'neutral' | 'regressed'): PairClass {
  if (edge === 'regressed' && firefox === 'regressed') return 'both regressed';
  if (edge === 'improved' && firefox === 'improved') return 'both improved';
  if (edge === 'neutral' && firefox === 'neutral') return 'agree neutral';
  if (firefox === 'regressed' && edge !== 'regressed') return 'firefox-only regression'; // edge neutral or improved
  if (edge === 'regressed' && firefox !== 'regressed') return 'edge-only regression';
  if (firefox === 'improved') return 'firefox-only improvement'; // edge neutral (the other cases are taken above)
  return 'edge-only improvement'; // edge improved, firefox neutral
}

/** Throws (the CLI exits 2) when a file is not a perf-ab A/B result: a perf-ablate or aa.json file must not be read as one. */
function requireAb(f: PairInput, slot: string): void {
  if (f.kind !== 'ab') throw new Error(`the --${slot} file is not a perf-ab A/B result (kind: ${typeof f.kind === 'string' ? f.kind : 'absent'}, expected ab)`);
}

export function pair(edge: PairInput, firefox: PairInput): PairReport {
  requireAb(edge, 'edge');
  requireAb(firefox, 'firefox');
  const eb = browserOf(edge);
  const fb = browserOf(firefox);
  const problems: string[] = [];
  if (eb.name !== 'edge') problems.push(`the --edge file is not an Edge run (browser: ${eb.name ?? 'unreadable'})`);
  if (fb.name !== 'firefox') problems.push(`the --firefox file is not a Firefox run (browser: ${fb.name ?? 'unreadable'})`);
  const eBase = str(edge.base), fBase = str(firefox.base), eCand = str(edge.cand), fCand = str(firefox.cand);
  if (!eBase || !fBase || !eCand || !fCand) problems.push('a file has no base or cand sha');
  else {
    if (eBase !== fBase) problems.push(`base differs (edge ${eBase}, firefox ${fBase})`);
    if (eCand !== fCand) problems.push(`cand differs (edge ${eCand}, firefox ${fCand})`);
  }
  const eNames = Object.keys(edge.scenarios ?? {}).sort();
  const fNames = Object.keys(firefox.scenarios ?? {}).sort();
  const names = [...new Set([...eNames, ...fNames])].sort();
  const rows: PairRow[] = names.map((scenario) => {
    const e = reading(edge, scenario);
    const f = reading(firefox, scenario);
    const row = (cls: PairClass, why: string): PairRow => ({ scenario, class: cls, why, edge: e, firefox: f });
    if (problems.length) return row('not-comparable', problems.join('; '));
    if (!e || !f) return row('not-comparable', `not-comparable (only in ${e ? 'edge' : 'firefox'})`);
    if (e.verdict === 'pixels-changed' && f.verdict === 'pixels-changed') return row('both pixels-changed', '');
    if (e.verdict === 'pixels-changed' && DECIDED.has(f.verdict)) return row('edge-only pixel change', '');
    if (f.verdict === 'pixels-changed' && DECIDED.has(e.verdict)) return row('firefox-only pixel change', '');
    if (!DECIDED.has(e.verdict)) return row('not-comparable', `edge verdict is ${e.verdict}`);
    if (!DECIDED.has(f.verdict)) return row('not-comparable', `firefox verdict is ${f.verdict}`);
    return row(classify(e.verdict as 'improved', f.verdict as 'improved'), '');
  });
  return {
    base: { edge: eBase, firefox: fBase },
    cand: { edge: eCand, firefox: fCand },
    browsers: { edge: eb.version, firefox: fb.version },
    fileProblems: problems,
    rows,
    browserOnlyPixelChange: rows.some((r) => r.class === 'edge-only pixel change' || r.class === 'firefox-only pixel change'),
    browserOnlyRegression: rows.some((r) => r.class === 'firefox-only regression' || r.class === 'edge-only regression'),
  };
}

const ms = (v: number | null): string => (v === null ? 'n/a' : `${v >= 0 ? '+' : ''}${v.toFixed(3)} ms`);
const floor = (v: number | null): string => (v === null ? 'n/a' : `${v.toFixed(3)} ms`);
const side = (s: SideReading | null): string => (s ? `${s.verdict} (delta ${ms(s.deltaMs)}, minDetectable ${floor(s.minDetectableMs)})` : 'absent');

/** The human table: one block per scenario, each browser's own delta and floor on its own line (never merged into one number). */
export function formatPair(r: PairReport): string[] {
  const out: string[] = [];
  out.push(`perf-browser-pair  base ${r.base.edge ?? '?'} -> cand ${r.cand.edge ?? '?'}  (edge ${r.browsers.edge ?? 'version unrecorded'}; firefox ${r.browsers.firefox ?? '?'})`);
  for (const p of r.fileProblems) out.push(`  NOT COMPARABLE: ${p}`);
  for (const row of r.rows) {
    out.push(`${row.scenario}: ${row.class}${row.why && !r.fileProblems.length ? ` - ${row.why}` : ''}`);
    out.push(`    edge:    ${side(row.edge)}`);
    out.push(`    firefox: ${side(row.firefox)}`);
  }
  out.push('Each browser is judged against its own floor; the ms figures are never compared across browsers.');
  return out;
}
