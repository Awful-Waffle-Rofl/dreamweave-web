/**
 * The three-free acgl2 verification, pure parts (tools/acgl2-verify-ab.ts is the live tool, tests/verify-acgl2-verify-ab.ts pins this file).
 *
 * The reference here is a BUILD, never three.js: a parent commit and a candidate commit, each served by its own Vite server, each running the
 * `acgl2-threeoff` arm of tools/lib/acgl2-ab-lib.ts, measured interleaved in ONE job on ONE machine. "Candidate is not worse than parent"
 * uses the acgl2 verdict's own t critical value (tCritical95 in acgl2-ab-lib.ts) with a crossover-aware estimate of the mean and its standard error (crossoverEstimate below); the pass rule differs too:
 * the three-vs-acgl2 verdict asks "strictly faster", this one asks "not slower beyond a tolerance", so two identical builds pass.
 *
 * Columns, all candidate - parent per rep (the mean of a chunk's frames):
 *   cpu    - the game loop returned (acgl2-ab-lib's `cpu`)
 *   total  - CPU+sync: after a 1x1 readPixels, which cannot return before the frame is finished (`total`)
 *   gpu    - total - cpu per frame: the time the frame still ran after the CPU was done (a proxy, not a timer query)
 * A column passes when its one-sided 95% upper bound (mean + t * se, the crossover estimate) is at most its tolerance.
 */
import { armOrder, mean, sampleSd, tCritical95, type ChunkRecord } from './acgl2-ab-lib.ts';

export const PARENT = 'parent';
export const CANDIDATE = 'candidate';
export const BUILD_ARMS: readonly string[] = [PARENT, CANDIDATE];
/** The arm both builds run (acgl2-ab-lib's ARM_SPECS name): acgl2 alone, three rendering nothing. */
export const MEASURE_ARM = 'acgl2-threeoff';

export const EXIT_PASS = 0;
export const EXIT_WORSE = 4;
export const EXIT_UNTRUSTED = 3;

export type Column = 'cpu' | 'total' | 'gpu';
export const COLUMNS: readonly Column[] = ['cpu', 'total', 'gpu'];
/**
 * Sized from the A/A demo (identical trees, two accounts, eastham-square frozen): per-rep delta sd 0.326 ms cpu, 0.733 total, 0.458 gpu, pooled over both rounds, so an UPPER bound on the within-round
 * sd the crossover estimator uses. With 96 reps (48 per round) the crossover standard error of the mean is sd / sqrt(96) = 0.033 / 0.075 / 0.047 ms, and an identical pair fails a column when
 * mean + t * se > tolerance. At 0.3 ms that is a false-FAIL of about 1% on the noisiest column (total) and under 0.1% on the others (docs/acgl2-verify.md has the table; the seeded test pins <= 10%).
 */
export const DEFAULT_TOLERANCE_MS = 0.3;
export const DEFAULT_REPS = 96;
/** Fewer paired reps than this has no verdict (a spread from three reps bounds nothing). */
export const MIN_REPS = 6;

export interface ColumnResult { column: Column; reps: number; mean: number; sd: number; se: number; df: number; upper95: number; toleranceMs: number; candidateFaster: number; pass: boolean; roundMeans: number[]; seBasis: 'within' | 'between' }
export interface PerfVerdict { columns: ColumnResult[]; judged: boolean; pass: boolean; reasons: string[] }

export interface PerfVerdictOptions {
  toleranceMs?: Partial<Record<Column, number>>; minReps?: number;
  /** Reps per crossover round (rep r belongs to round floor(r / perRound)). Absent: one group, the plain paired estimate. */
  perRound?: number;
}

/** The gpu column's records: per frame total - cpu, kept in the `cpu` field so the one-field reader below reads it. */
export function gpuRecords(records: readonly ChunkRecord[]): ChunkRecord[] {
  return records.map((r) => ({ rep: r.rep, arm: r.arm, cpu: r.cpu.map((c, i) => (r.total[i] ?? NaN) - c), total: r.total }));
}

/** Candidate - parent per rep, from the chunk means, for the reps that have both arms; keyed by rep. */
export function deltasByRep(records: readonly ChunkRecord[], field: 'cpu' | 'total'): Map<number, number> {
  const byRep = new Map<number, Map<string, number>>();
  for (const c of records) {
    const m = byRep.get(c.rep) ?? new Map<string, number>();
    if (m.has(c.arm)) throw new Error(`duplicate chunk for rep ${c.rep} arm '${c.arm}': the verdict takes one run's records`);
    m.set(c.arm, mean(c[field]));
    byRep.set(c.rep, m);
  }
  const out = new Map<number, number>();
  for (const [rep, m] of byRep) { const x = m.get(PARENT), y = m.get(CANDIDATE); if (x !== undefined && y !== undefined) out.set(rep, y - x); }
  return out;
}

export interface CrossoverEstimate { reps: number; mean: number; sd: number; se: number; df: number; upper95: number; faster: number; roundMeans: number[]; seBasis: 'within' | 'between' }

/**
 * The crossover-aware estimate of mean(candidate - parent). Each round has its own page assignment, so a page offset enters a round's deltas with opposite signs in the two rounds. Pooling every rep
 * into one sample counts that offset as noise (its spread inflates the sd and the bound); the estimator here takes the mean of the ROUND means, so the offset cancels in the mean, and builds the
 * standard error from the within-round variances only: for G groups of n_g reps, weights w = 1/G, se^2 = sum(w^2 s_g^2 / n_g) (for two rounds (se0^2 + se1^2) / 4), with Welch-Satterthwaite
 * degrees of freedom df = se^4 / sum((w^2 s_g^2 / n_g)^2 / (n_g - 1)). One group is the plain paired estimate (df = n - 1). The bound is mean + t95(df) * se. A group under two reps has no variance: NaN.
 *
 * ASSUMPTION at two rounds: the page offset is the same in both rounds, so the mean of the two round means cancels it. Each round is a fresh login, so the offsets are e0 and e1 and the bias (e0 - e1) / 2
 * is not modelled; the round means are returned (and printed) so it can be read, and four or more rounds model it (the parity-class between-round variance below).
 */
export function crossoverEstimate(groups: readonly (readonly number[])[]): CrossoverEstimate {
  const G = groups.length, all = groups.flat();
  const faster = all.filter((v) => v < 0).length;
  const roundMeans = groups.map((g) => (g.length ? mean(g) : NaN));
  if (G === 0 || groups.some((g) => g.length < 2)) return { reps: all.length, mean: all.length ? mean(all) : NaN, sd: NaN, se: NaN, df: NaN, upper95: NaN, faster, roundMeans, seBasis: 'within' };
  const w = 1 / G;
  const m = groups.reduce((a, g) => a + w * mean(g), 0);
  const terms = groups.map((g) => w * w * sampleSd(g) ** 2 / g.length);
  let se2 = terms.reduce((a, b) => a + b, 0);
  let df = se2 === 0 ? Infinity : se2 * se2 / terms.reduce((a, t, i) => a + t * t / (groups[i].length - 1), 0);
  let seBasis: 'within' | 'between' = 'within';
  // Four or more rounds (an even count: each parity class holds half the rounds) can see the login-to-login spread of the page offset. Round g carries the offset with sign (-1)^g, so the rounds of one
  // parity share the sign: their means differ only by the offset's spread plus noise. The mean of the two parity-class means cancels the offset's MEAN; the spread of the offset between logins enters
  // the standard error through the between-round variance inside each class, se^2 = (v_even / n_even + v_odd / n_odd) / 4 with Welch df. The wider of that and the within-round se is used (the between
  // variance already contains the within-round noise, so the two are not added).
  if (G >= 4 && G % 2 === 0) {
    const cls = [roundMeans.filter((_, i) => i % 2 === 0), roundMeans.filter((_, i) => i % 2 === 1)];
    const t2 = cls.map((c) => sampleSd(c) ** 2 / c.length / 4);
    const b2 = t2[0] + t2[1];
    if (b2 > se2) { se2 = b2; df = b2 === 0 ? Infinity : b2 * b2 / t2.reduce((a, t, i) => a + t * t / (cls[i].length - 1), 0); seBasis = 'between'; }
  }
  const se = Math.sqrt(se2);
  // The within-group sd, pooled by group size: what one rep's delta scatters by once the page offset is taken out.
  const sd = Math.sqrt(groups.reduce((a, g) => a + (g.length - 1) * sampleSd(g) ** 2, 0) / groups.reduce((a, g) => a + g.length - 1, 0));
  const t = Number.isFinite(df) ? tCritical95(df) : 1.6448536269514722;
  return { reps: all.length, mean: m, sd, se, df, upper95: se2 === 0 ? m : m + t * se, faster, roundMeans, seBasis };
}

/**
 * Candidate against parent, three columns, the crossover-aware estimate (`perRound` groups the reps by round; absent = one group) and the tolerance rule.
 * Not judged (never a pass) when either arm has no chunk, the paired reps are under `minReps`, a round has under two paired reps, or a chunk holds a non-finite timing.
 */
export function perfVerdict(records: readonly ChunkRecord[], opts: PerfVerdictOptions = {}): PerfVerdict {
  const minReps = opts.minReps ?? MIN_REPS;
  const tol = (c: Column): number => opts.toleranceMs?.[c] ?? DEFAULT_TOLERANCE_MS;
  const reasons: string[] = [];
  for (const arm of BUILD_ARMS) if (!records.some((r) => r.arm === arm)) reasons.push(`no chunk of ${arm}`);
  if (records.some((r) => r.cpu.some((v) => !Number.isFinite(v)) || r.total.some((v) => !Number.isFinite(v)))) reasons.push('a chunk holds a non-finite timing');
  const groupsOf = (d: Map<number, number>): number[][] => {
    const by = new Map<number, number[]>();
    for (const [rep, v] of [...d.entries()].sort((a, b) => a[0] - b[0])) { const g = opts.perRound ? Math.floor(rep / opts.perRound) : 0; (by.get(g) ?? by.set(g, []).get(g)!).push(v); }
    return [...by.keys()].sort((a, b) => a - b).map((k) => by.get(k)!);
  };
  const columns = COLUMNS.map((column): ColumnResult => {
    const d = column === 'gpu' ? deltasByRep(gpuRecords(records), 'cpu') : deltasByRep(records, column);
    const e = crossoverEstimate(groupsOf(d));
    return { column, reps: e.reps, mean: e.mean, sd: e.sd, se: e.se, df: e.df, upper95: e.upper95, toleranceMs: tol(column), candidateFaster: e.faster, pass: Number.isFinite(e.upper95) && e.upper95 <= tol(column), roundMeans: e.roundMeans, seBasis: e.seBasis };
  });
  const reps = Math.min(...columns.map((c) => c.reps));
  if (reps < minReps) reasons.push(`${reps} paired reps, need at least ${minReps}`);
  else if (columns.some((c) => !Number.isFinite(c.se))) reasons.push('a round has fewer than 2 paired reps');
  const judged = reasons.length === 0;
  return { columns, judged, pass: judged && columns.every((c) => c.pass), reasons };
}

export function perfExitCode(v: PerfVerdict): number { return !v.judged ? EXIT_UNTRUSTED : v.pass ? EXIT_PASS : EXIT_WORSE; }

const sign = (x: number): string => (Number.isNaN(x) ? 'n/a' : `${x >= 0 ? '+' : ''}${x.toFixed(3)}`);

export function formatPerfVerdict(v: PerfVerdict, label: string): string {
  const lines = [`| cell | column | reps | delta ms (mean, within-round sd) | round means ms | upper95 ms (se basis) | tolerance ms | candidate faster | result |`, '|---|---|---|---|---|---|---|---|---|'];
  for (const c of v.columns) lines.push(`| ${label} | ${c.column} | ${c.reps} | ${sign(c.mean)}, ${Number.isNaN(c.sd) ? 'n/a' : c.sd.toFixed(3)} | ${c.roundMeans.map(sign).join(' / ')} | ${sign(c.upper95)} (${c.seBasis}) | ${c.toleranceMs} | ${c.candidateFaster}/${c.reps} | ${c.pass ? 'pass' : 'FAIL'} |`);
  lines.push('', `delta = candidate - parent per rep (negative = candidate cheaper). A column passes when its one-sided 95% upper bound (crossover-aware: mean of the round means, se from the within-round variances, Welch df) is at most its tolerance. gpu = CPU+sync - CPU per frame (a proxy, not a timer query).`);
  lines.push(v.judged ? `verdict: ${v.pass ? 'PASS (candidate not worse than parent within noise)' : 'FAIL (candidate worse than parent)'}` : `verdict: NOT JUDGED (${v.reasons.join('; ')})`);
  return lines.join('\n');
}

// ---- the crossover: which page hosts which build ------------------------------------------------------------------------------------------------------

export type Host = 'A' | 'B';
export interface RoundPlan { round: number; host: Record<'parent' | 'candidate', Host>; reps: number[] }

/**
 * Which of the two pages (A, B: two accounts, two logins) hosts which build, per round, and which reps the round measures. Two pages are never identical (a different login, the other
 * character standing in view), so a one-round run folds that difference into the delta. With `rounds` 2 the builds swap pages after the first half, and the page difference cancels in the
 * mean over all reps. `reps` is rounded up to a whole number of reps per round, each an even count (the arm order alternates by rep, so each round is balanced).
 */
export function planRounds(reps: number, rounds: number): RoundPlan[] {
  const per = Math.max(2, Math.ceil(Math.ceil(reps / rounds) / 2) * 2);
  const plan: RoundPlan[] = [];
  for (let r = 0; r < rounds; r++) {
    const swapped = r % 2 === 1;
    plan.push({ round: r, host: swapped ? { parent: 'B', candidate: 'A' } : { parent: 'A', candidate: 'B' }, reps: Array.from({ length: per }, (_, i) => r * per + i) });
  }
  return plan;
}

/** The two builds in the order a rep measures them (alternates parent-first / candidate-first, the Williams square for two arms). */
export function repOrder(rep: number): Array<'parent' | 'candidate'> { return armOrder(rep, BUILD_ARMS) as Array<'parent' | 'candidate'>; }

// ---- pixels -------------------------------------------------------------------------------------------------------------------------------------------

export interface PixelDiff { n: number; maxD: number; bbox: [number, number, number, number] | null }

/** The byte comparison of two RGBA buffers of one size (any of the four bytes counts a pixel). The box is in screen orientation (y down), as the saved PNGs show it. */
export function diffRgba(a: Uint8Array, b: Uint8Array, w: number, h: number): PixelDiff {
  if (a.length !== w * h * 4 || b.length !== w * h * 4) throw new Error(`diffRgba: buffers are ${a.length} and ${b.length} bytes, expected ${w * h * 4} for ${w}x${h}`);
  let n = 0, maxD = 0, x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let p = 0, i = 0, N = w * h; p < N; p++, i += 4) {
    if (a[i] === b[i] && a[i + 1] === b[i + 1] && a[i + 2] === b[i + 2] && a[i + 3] === b[i + 3]) continue;
    n++;
    for (let k = 0; k < 4; k++) { const d = Math.abs(a[i + k] - b[i + k]); if (d > maxD) maxD = d; }
    const x = p % w, y = h - 1 - Math.floor(p / w);
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return n ? { n, maxD, bbox: [x0, y0, x1, y1] } : { n: 0, maxD: 0, bbox: null };
}

/** One captured frame as the page reports it (`out.capture` of chunkTaskJs with `capture: true`). */
export interface Capture { w: number; h: number; same: boolean; /** Pixels over the repeat threshold between the two consecutive renders of the frozen state (the determinism control, counted in the page). Absent in older captures. */ repeatOver?: number; b64: string }
export interface ViewShot { scene: string; view: number; yawRad: number; capture: Capture }
export interface ViewPair { scene: string; view: number; yawRad: number; w: number; h: number; trusted: boolean; diff: PixelDiff; why: string[] }

export function pairViews(parent: readonly ViewShot[], candidate: readonly ViewShot[]): ViewPair[] {
  const out: ViewPair[] = [];
  for (const p of parent) {
    const c = candidate.find((x) => x.scene === p.scene && x.view === p.view);
    const why: string[] = [];
    if (!c) { out.push({ scene: p.scene, view: p.view, yawRad: p.yawRad, w: p.capture.w, h: p.capture.h, trusted: false, diff: { n: 0, maxD: 0, bbox: null }, why: ['the candidate run has no capture of this view'] }); continue; }
    if (!p.capture.same) why.push('parent: two renders of the frozen state differ (not a still frame)');
    if (!c.capture.same) why.push('candidate: two renders of the frozen state differ (not a still frame)');
    if (p.capture.w !== c.capture.w || p.capture.h !== c.capture.h) {
      out.push({ scene: p.scene, view: p.view, yawRad: p.yawRad, w: p.capture.w, h: p.capture.h, trusted: true, diff: { n: Math.max(p.capture.w * p.capture.h, c.capture.w * c.capture.h), maxD: 255, bbox: null }, why: [`frame size differs: ${p.capture.w}x${p.capture.h} vs ${c.capture.w}x${c.capture.h}`] });
      continue;
    }
    const diff = diffRgba(Buffer.from(p.capture.b64, 'base64'), Buffer.from(c.capture.b64, 'base64'), p.capture.w, p.capture.h);
    out.push({ scene: p.scene, view: p.view, yawRad: p.yawRad, w: p.capture.w, h: p.capture.h, trusted: why.length === 0, diff, why });
  }
  return out;
}

export interface PixelVerdict { identical: number; differs: number; untrusted: number; controlObserved: boolean | null; pass: boolean; exitCode: number; summary: string }

/**
 * Parent against candidate, frame by frame. Identical = zero differing pixels (`maxDifferingPixels` 0 by default). The positive control (`controlDiff`: the parent's own view nudged one step, which must change
 * pixels) says the comparison can see a change at all; a run whose control did not differ is untrusted, whatever it found. Exit: 0 all identical and trusted, 4 a trusted view differs, 3 untrusted or empty.
 */
export function pixelVerdict(pairs: readonly ViewPair[], controlDiff: PixelDiff | null, maxDifferingPixels = 0): PixelVerdict {
  const trusted = pairs.filter((p) => p.trusted);
  const differs = trusted.filter((p) => p.diff.n > maxDifferingPixels).length;
  const untrusted = pairs.length - trusted.length;
  const controlObserved = controlDiff === null ? null : controlDiff.n > 0;
  const identical = trusted.length - differs;
  const exitCode = differs > 0 ? EXIT_WORSE : (untrusted > 0 || pairs.length === 0 || controlObserved === false) ? EXIT_UNTRUSTED : EXIT_PASS;
  const summary = pairs.length === 0 ? 'no views compared' : `${pairs.length} views: ${identical} identical, ${differs} differ, ${untrusted} untrusted; positive control ${controlObserved === null ? 'not run' : controlObserved ? 'observed (it differs, as it must)' : 'NOT observed (the control did not change a pixel: the comparison is blind)'}`;
  return { identical, differs, untrusted, controlObserved, pass: exitCode === EXIT_PASS, exitCode, summary };
}

export function formatPixelPairs(pairs: readonly ViewPair[]): string {
  const lines = ['| scene | view | frame | differing px | max channel delta | box | trusted |', '|---|---|---|---|---|---|---|'];
  for (const p of pairs) lines.push(`| ${p.scene} | ${p.view} | ${p.w}x${p.h} | ${p.diff.n} | ${p.diff.maxD} | ${p.diff.bbox ? p.diff.bbox.join(',') : '-'} | ${p.trusted ? 'yes' : `NO (${p.why.join('; ')})`} |`);
  return lines.join('\n');
}

/** The mean of the chunk means of one arm (a small helper for the printed summary). */
export function armMean(records: readonly ChunkRecord[], arm: string, field: 'cpu' | 'total'): number { return mean(records.filter((r) => r.arm === arm).map((r) => mean(r[field]))); }

export { tCritical95 };

/**
 * The tool's exit code after one more result. Pixel results are a GALLERY: they never move the exit code (a cross-renderer pair, or any pair run without an allowed share, docs/acgl2-verify.md), except a blind positive control (exit 3, `pixelFold`). The one exception is
 * `pixel-gate`: a pair judged against an allowed share (`--max-share`, or the calibrated CALIBRATED_MAX_SHARE when its default gate is on), which folds like a perf result (4 over the share, 3 untrusted or blind).
 */
export function foldExit(current: number, code: number, source: 'perf' | 'pixels' | 'pixel-gate'): number {
  if (source === 'pixels') return current;
  return code === EXIT_WORSE || (code === EXIT_UNTRUSTED && current !== EXIT_WORSE) ? code : current;
}

/** The closing line of the pixel output: counts and the controls, labelled as a gallery, never as a pass or a fail. */
export function formatPixelGallery(v: PixelVerdict): string { return `${v.summary}; GALLERY (not a verdict): read the parent, candidate and diff images, this run does not set the exit code`; }
