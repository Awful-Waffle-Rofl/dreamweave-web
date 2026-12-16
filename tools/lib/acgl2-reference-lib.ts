/**
 * The milestone comparison against the pinned pre-acgl2 client (tools/acgl2-verify-ab.ts with `--parent-driver three`): pure parts.
 *
 * The reference build (dreamweave-web fdf0e334, the last main commit merged into acgl2) draws everything with three.js; the candidate is an acgl2 build, which draws the world itself and has no three.js
 * fallback. Both are timed and captured through the same plain page frame: no switch is set on either, and `--parent-driver` / `--candidate-driver` are labels only (what the page must be, whether
 * acgl2 is watched while sampling, what a differing pair means). The two draw with different shading code, so nothing here is a pass/fail identity test:
 *   - perf: candidate - reference per rep, CPU, CPU+sync and GPU (CPU+sync - CPU) with two-sided 95% intervals. A milestone reference, not a not-worse verdict;
 *   - pixels: a per-pixel channel-delta threshold, the share of pixels over it and their box per view, and a gallery (reference, candidate, diff PNGs and an index.html).
 * Two builds of ONE renderer (an A/A pair) go through the same code, which is how the allowed pixel share is calibrated (docs/acgl2-verify.md).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { mean, type ChunkRecord } from './acgl2-ab-lib.ts';
import { COLUMNS, MIN_REPS, crossoverEstimate, deltasByRep, gpuRecords, type Column } from './acgl2-verify-lib.ts';

/** Which renderer family a build is, as the operator labels it: `three` the pinned pre-acgl2 reference client (no acgl2 in the page), `acgl2` an acgl2 build. The label does NOT choose a frame: every build is timed and captured through the same plain page frame (no switch is set). It decides what the page must be (`driverReadiness`), whether acgl2 is watched while sampling, and what a differing pair means (perf a milestone reference table, pixels a gallery). */
export type Driver = 'acgl2' | 'three';

/** What `prebuildAcgl2` found on the page: acgl2 built, acgl2 present but not built in time, or no acgl2 at all. */
export type PrebuildState = 'built' | 'not-built' | 'skipped';

/** The page against its label: an acgl2 build must have built acgl2; a build labelled three must have no acgl2 at all. Throws the refusal text, otherwise returns. */
export function driverReadiness(driver: Driver, built: PrebuildState): void {
  if (driver === 'acgl2' && built !== 'built') throw new Error('acgl2 not built (the build predates acgl2, or it did not finish)');
  if (driver === 'three' && built !== 'skipped') throw new Error('labelled three but the page has acgl2');
}

/** `--time-of-day` / `--day-group` text ('' when the flag is absent) to the look to pin, or null for the default noon Sunny look. Throws on a time outside 0..1 or a day group that is neither a name nor a whole number. */
export function parseWorldLook(timeRaw: string, groupRaw: string, dayRaw = ''): { timeOfDay: number; dayGroup: string | number; absoluteDay?: number } | null {
  if (timeRaw === '' && groupRaw === '' && dayRaw === '') return null;
  if (dayRaw !== '' && !/^\d+$/.test(dayRaw)) throw new Error('--absolute-day is a whole number');
  const timeOfDay = timeRaw === '' ? 0.5 : Number(timeRaw);
  if (!Number.isFinite(timeOfDay) || timeOfDay < 0 || timeOfDay > 1) throw new Error('--time-of-day is a number from 0 to 1');
  if (groupRaw !== '' && !/^[A-Za-z0-9_ -]+$/.test(groupRaw)) throw new Error('--day-group is a day group name or a whole number');
  const dayGroup = groupRaw === '' ? 'Sunny' : /^\d+$/.test(groupRaw) ? Number(groupRaw) : groupRaw;
  return dayRaw === '' ? { timeOfDay, dayGroup } : { timeOfDay, dayGroup, absoluteDay: Number(dayRaw) };
}

export function parseDriver(raw: string, flag: string): Driver {
  if (raw !== 'acgl2' && raw !== 'three') throw new Error(`--${flag} is acgl2 or three`);
  return raw;
}

// ---- perf: reference table ------------------------------------------------------------------------------------------------------------------------------

/** Two-sided 95% critical values of Student's t (one-sided 97.5%) for 1..30 degrees of freedom (standard table). */
const T975 = [
  12.7062, 4.3027, 3.1824, 2.7764, 2.5706, 2.4469, 2.3646, 2.3060, 2.2622, 2.2281,
  2.2010, 2.1788, 2.1604, 2.1448, 2.1314, 2.1199, 2.1098, 2.1009, 2.0930, 2.0860,
  2.0796, 2.0739, 2.0687, 2.0639, 2.0595, 2.0555, 2.0518, 2.0484, 2.0452, 2.0423,
];

/** The two-sided 95% t quantile for `df` degrees of freedom: the table up to 30, then the Cornish-Fisher expansion round the normal quantile 1.95996. NaN for df < 1. */
export function tCritical975(df: number): number {
  if (!(df >= 1)) return NaN;
  const d = Math.floor(df);
  if (d <= 30) return T975[d - 1];
  const z = 1.959963984540054;
  return z + (z ** 3 + z) / (4 * d) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * d * d);
}

export interface ReferenceColumn { column: Column; reps: number; refMean: number; candMean: number; delta: number; sd: number; lo95: number; hi95: number }
export interface ReferenceReport { columns: ReferenceColumn[]; judged: boolean; reasons: string[] }

/**
 * Candidate against reference, three columns: the paired per-rep delta (candidate - reference) of the chunk means with its two-sided 95% interval. Not judged (no table) when an arm has no chunk, a
 * timing is not finite, or fewer than `minReps` reps are paired. Nothing here says pass or fail: a different renderer is expected to differ, and the reader decides.
 */
export function referenceReport(records: readonly ChunkRecord[], minReps = MIN_REPS, perRound?: number): ReferenceReport {
  const reasons: string[] = [];
  for (const arm of ['parent', 'candidate']) if (!records.some((r) => r.arm === arm)) reasons.push(`no chunk of ${arm === 'parent' ? 'reference' : 'candidate'}`);
  if (records.some((r) => r.cpu.some((v) => !Number.isFinite(v)) || r.total.some((v) => !Number.isFinite(v)))) reasons.push('a chunk holds a non-finite timing');
  const g = gpuRecords(records);
  const columns = COLUMNS.map((column): ReferenceColumn => {
    const set = column === 'gpu' ? g : records;
    const field = column === 'total' ? 'total' : 'cpu';
    // The crossover-aware estimate of the verdict (acgl2-verify-lib's crossoverEstimate): the mean of the round means, the standard error from the within-round variances, Welch degrees of freedom.
    const d = deltasByRep(set, field);
    const by = new Map<number, number[]>();
    for (const [rep, v] of [...d.entries()].sort((a, b) => a[0] - b[0])) { const k = perRound ? Math.floor(rep / perRound) : 0; (by.get(k) ?? by.set(k, []).get(k)!).push(v); }
    const e = crossoverEstimate([...by.keys()].sort((a, b) => a - b).map((k) => by.get(k)!));
    const arm = (a: string): number => mean(set.filter((r) => r.arm === a).map((r) => mean(r[field])));
    const half = Number.isFinite(e.se) ? (Number.isFinite(e.df) ? tCritical975(Math.max(1, Math.floor(e.df))) : 1.959963984540054) * e.se : NaN;
    return { column, reps: e.reps, refMean: arm('parent'), candMean: arm('candidate'), delta: e.mean, sd: e.sd, lo95: e.mean - half, hi95: e.mean + half };
  });
  const reps = Math.min(...columns.map((c) => c.reps));
  if (reps < minReps) reasons.push(`${reps} paired reps, need at least ${minReps}`);
  return { columns, judged: reasons.length === 0, reasons };
}

const sg = (x: number, d = 3): string => (Number.isNaN(x) ? 'n/a' : `${x >= 0 ? '+' : ''}${x.toFixed(d)}`);

/** Printed under the reference table and quoted in the docs: the deltas are not a like-for-like cost of the same picture. */
export const REFERENCE_CAVEAT = 'deltas include features the candidate does not yet draw (character shadow, cloud differences); read with the gallery.';

export function formatReferenceReport(r: ReferenceReport, label: string): string {
  const lines = [
    `MILESTONE REFERENCE (reference = pinned three.js client, candidate = acgl2): not a pass/fail gate. ${label}`,
    '| column | reps | reference ms | candidate ms | delta ms (candidate - reference) | 95% interval | sd |', '|---|---|---|---|---|---|---|',
  ];
  for (const c of r.columns) lines.push(`| ${c.column} | ${c.reps} | ${c.refMean.toFixed(3)} | ${c.candMean.toFixed(3)} | ${sg(c.delta)} | [${sg(c.lo95)}, ${sg(c.hi95)}] | ${Number.isNaN(c.sd) ? 'n/a' : c.sd.toFixed(3)} |`);
  lines.push('', 'delta < 0: the candidate is cheaper. gpu = CPU+sync - CPU per frame (a proxy, not a timer query). The interval is the two-sided 95% Student-t interval of the crossover-aware mean paired delta (mean of the round means, se from the within-round variances).');
  lines.push(REFERENCE_CAVEAT);
  lines.push(r.judged ? 'verdict: REPORTED (milestone reference)' : `verdict: NOT JUDGED (${r.reasons.join('; ')})`);
  return lines.join('\n');
}

// ---- pixels: threshold, share, box ---------------------------------------------------------------------------------------------------------------------------

/** The thresholds the per-view curve reports (a pixel counts when its largest RGBA channel delta exceeds the threshold). */
export const PIXEL_CURVE: readonly number[] = [0, 4, 8, 16, 32, 64];
/**
 * The allowed share of pixels over the threshold for a SAME-renderer pair, calibrated from A/A runs. PROVISIONAL: it rests on a handful of A/A login pairs per renderer (see CALIBRATION_RUNS), so a
 * pair's own noise outside what those pairs showed can still cross it; re-run the A/A (docs/acgl2-verify.md) before trusting a new failure. Each constant is the pooled max rounded up with a margin.
 * A cross-renderer pair has no allowed share: it is gallery only.
 */
// STALE on current acgl2 (the sky differs between logins, A/A 1.3 to 12.7%) and UNUSED by default (DEFAULT_SHARE_GATE is false); kept for when the sky is pinned.
export const CALIBRATED_MAX_SHARE: Readonly<Record<Driver, number>> = { acgl2: 0.005, three: 0.006 };
/**
 * Whether a same-renderer pixel pair is judged against the calibrated share by default. OFF (owner ruling 2026-12-14): on current acgl2 the sky differs between two logins of one tree, so an A/A pair
 * measured 1.3 to 12.7% over the threshold against a calibrated 0.5%; the share gate returns once the sky is pinned (C4, the sky record, owns that). Until then the pixel step writes the gallery and the
 * shares as report-only, and `--max-share F` is the only way to a verdict. The constants below stay in code, unused by default.
 */
export const DEFAULT_SHARE_GATE = false;

/** How many A/A login pairs (six yaw views each) back each constant, and the largest view share seen in them (a fraction). */
export const CALIBRATION_RUNS: Readonly<Record<Driver, { pairs: number; maxSeen: number }>> = { acgl2: { pairs: 4, maxSeen: 0.00364 }, three: { pairs: 1, maxSeen: 0.0043 } };

/**
 * The conditions the constants were measured under. Outside them the calibration says nothing, so the tool gates on no share unless `--max-share` is given explicitly.
 * Scenes: every requested scene must be in `scenarios`. Threshold: exactly `pixelThreshold`. Settle: at least `minSettleS`. The clock pinned. The frame: `frame` (the viewport the A/A ran in).
 */
export const CALIBRATION_SCOPE = { scenarios: ['eastham-square'] as readonly string[], pixelThreshold: 16, minSettleS: 30, pinClock: true, frame: { w: 1568, h: 775 } } as const;

/** Why the calibrated share does not apply to a run (empty: it applies). `frame` is checked only when known (after the captures). */
export function calibrationMismatch(run: { scenarios: readonly string[]; pixelThreshold: number; settleS: number; pinClock: boolean; frame?: { w: number; h: number }; lookPinned?: boolean }): string[] {
  const out: string[] = [];
  if (run.lookPinned) out.push('a world look other than the default noon Sunny is pinned (--time-of-day / --day-group; calibrated at noon)');
  const stray = run.scenarios.filter((x) => !CALIBRATION_SCOPE.scenarios.includes(x));
  if (stray.length > 0) out.push(`scenes ${stray.join(',')} were not calibrated (calibrated: ${CALIBRATION_SCOPE.scenarios.join(',')})`);
  if (run.pixelThreshold !== CALIBRATION_SCOPE.pixelThreshold) out.push(`pixel threshold ${run.pixelThreshold} (calibrated at ${CALIBRATION_SCOPE.pixelThreshold})`);
  if (run.settleS < CALIBRATION_SCOPE.minSettleS) out.push(`settle ${run.settleS} s (calibrated with at least ${CALIBRATION_SCOPE.minSettleS} s)`);
  if (!run.pinClock) out.push('--pin-clock is off (calibrated with it on)');
  if (run.frame && (run.frame.w !== CALIBRATION_SCOPE.frame.w || run.frame.h !== CALIBRATION_SCOPE.frame.h)) out.push(`frame ${run.frame.w}x${run.frame.h} (calibrated at ${CALIBRATION_SCOPE.frame.w}x${CALIBRATION_SCOPE.frame.h})`);
  return out;
}

/** The positive control (the parent's view nudged 0.2 rad, diffed at the pixel threshold) must change at least this share of the frame, or the comparison could not tell a real change from noise. A pinned constant, not derived from the A/A share (which is stale and unused by default): the live control read 68.3%, a byte-level or noise-only control reads about 0. */
export const CONTROL_FLOOR_SHARE = 0.1;
export function controlFloor(): number { return CONTROL_FLOOR_SHARE; }
/** Whether the positive control is far enough above the noise. null: no control ran. */
export function controlSeen(control: { share: number } | null): boolean | null { return control === null ? null : control.share >= CONTROL_FLOOR_SHARE; }

export interface PixelDecision { over: number; untrusted: number; controlObserved: boolean | null; code: 0 | 3 | 4 }
/**
 * The exit code of a pixel run. 4 (a trusted view over the allowed share) comes before 3 (untrusted, no views, or a blind control): a real finding must not be hidden behind an untrusted view elsewhere.
 * `maxShare` null: nothing can be over, the code is only 0 or 3 (and the caller reports it without folding it into the tool's exit).
 */
export function pixelDecision(views: ReadonlyArray<{ trusted: boolean; diff: { share: number } | null }>, control: { share: number } | null, maxShare: number | null): PixelDecision {
  const over = views.filter((v) => v.trusted && v.diff !== null && maxShare !== null && v.diff.share > maxShare).length;
  const untrusted = views.filter((v) => !v.trusted).length;
  const controlObserved = controlSeen(control);
  const code = over > 0 ? 4 : (untrusted > 0 || views.length === 0 || controlObserved === false) ? 3 : 0;
  return { over, untrusted, controlObserved, code };
}

/**
 * What a pixel step adds to the tool's exit code. With an allowed share (`--max-share`, or a calibrated one) the whole decision folds like a perf result (4 over, 3 untrusted or blind). Without one
 * the step is report-only EXCEPT a blind positive control: a comparison that could not have seen a difference is not a result, so it exits 3 whatever the share setting (cross-renderer pairs too). A sky particle hide
 * problem exits 3 in the same way (and never lowers a 4).
 */
export function pixelFold(d: PixelDecision, maxShare: number | null, hideProblem: string | null = null): { code: number; source: 'pixels' | 'pixel-gate' } {
  const base = maxShare !== null ? { code: d.code, source: 'pixel-gate' as const } : d.controlObserved === false ? { code: 3, source: 'pixel-gate' as const } : { code: 0, source: 'pixels' as const };
  // A failed or one-sided sky particle hide (`hideProblem`, runPixels) makes the pair not comparable: untrusted (3) whatever the share setting, so report-only runs exit 3 too. A trusted view over the allowed share stays 4.
  return hideProblem && base.code !== 4 ? { code: 3, source: 'pixel-gate' } : base;
}

/** "min 0.144% max 0.232%" of the view shares, or "no views" (never Infinity). */
export function formatShareRange(shares: readonly number[]): string {
  return shares.length === 0 ? 'no views to compare' : `share over it min ${(Math.min(...shares) * 100).toFixed(3)}% max ${(Math.max(...shares) * 100).toFixed(3)}%`;
}

/** The default per-pixel channel-delta threshold (of 255) a pixel must exceed to count as different. */
export const DEFAULT_PIXEL_THRESHOLD = 16;

export interface ThresholdDiff {
  w: number; h: number;
  /** Pixels whose largest channel delta exceeds `threshold`. */
  n: number; share: number; threshold: number;
  /** Box of those pixels, screen orientation (y down), inclusive; null when none. */
  bbox: [number, number, number, number] | null;
  maxD: number;
  /** Counts over PIXEL_CURVE: `curve[i]` pixels exceed `PIXEL_CURVE[i]`. */
  curve: number[];
}

/** Compares two RGBA buffers of one size (GL row order). RGB and alpha both count; the largest channel delta of a pixel is compared with the threshold. */
export function diffThreshold(a: Uint8Array, b: Uint8Array, w: number, h: number, threshold: number): ThresholdDiff {
  if (a.length !== w * h * 4 || b.length !== w * h * 4) throw new Error(`diffThreshold: buffers are ${a.length} and ${b.length} bytes, expected ${w * h * 4} for ${w}x${h}`);
  const hist = new Uint32Array(256);
  let n = 0, maxD = 0, x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let p = 0, i = 0, N = w * h; p < N; p++, i += 4) {
    let d = Math.abs(a[i] - b[i]);
    const d1 = Math.abs(a[i + 1] - b[i + 1]); if (d1 > d) d = d1;
    const d2 = Math.abs(a[i + 2] - b[i + 2]); if (d2 > d) d = d2;
    const d3 = Math.abs(a[i + 3] - b[i + 3]); if (d3 > d) d = d3;
    hist[d]++;
    if (d > maxD) maxD = d;
    if (d <= threshold) continue;
    n++;
    const x = p % w, y = h - 1 - Math.floor(p / w);
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  const curve = PIXEL_CURVE.map((t) => { let c = 0; for (let d = t + 1; d < 256; d++) c += hist[d]; return c; });
  return { w, h, n, share: w * h > 0 ? n / (w * h) : 0, threshold, bbox: n ? [x0, y0, x1, y1] : null, maxD, curve };
}

/** A diff image: pixels over the threshold red, pixels with a smaller nonzero delta dim yellow, the rest the candidate dimmed. RGBA, GL row order like the inputs. */
export function diffImage(a: Uint8Array, b: Uint8Array, threshold: number): Uint8Array {
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]), Math.abs(a[i + 3] - b[i + 3]));
    if (d > threshold) { out[i] = 255; out[i + 1] = 0; out[i + 2] = 0; }
    else if (d > 0) { out[i] = 96 + (b[i] >> 3); out[i + 1] = 96 + (b[i + 1] >> 3); out[i + 2] = b[i + 2] >> 3; }
    else { out[i] = b[i] >> 2; out[i + 1] = b[i + 1] >> 2; out[i + 2] = b[i + 2] >> 2; }
    out[i + 3] = 255;
  }
  return out;
}

export function pngOfRgba(rgba: Uint8Array, w: number, h: number): Buffer {
  const img = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) img.data.set(rgba.subarray(y * w * 4, (y + 1) * w * 4), (h - 1 - y) * w * 4);
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
  return PNG.sync.write(img);
}

/** The determinism control, threshold-based like the comparison: the refusal text when the two consecutive renders of a frozen state differ over the threshold in more than `allowedShare` of the frame, else null. A capture without the count (an older page string) falls back to byte equality. */
export function determinismFailure(side: string, cap: { w: number; h: number; same: boolean; repeatOver?: number }, allowedShare: number): string | null {
  const over = cap.repeatOver === undefined ? (cap.same ? 0 : Infinity) : cap.repeatOver;
  return over / (cap.w * cap.h) > allowedShare ? `${side}: two renders of the frozen state differ over the threshold (${over} px, allowed share ${allowedShare})` : null;
}

// ---- gallery -------------------------------------------------------------------------------------------------------------------------------------------------

export interface GalleryView { scene: string; view: number; yawRad: number; diff: ThresholdDiff | null; trusted: boolean; why: string[] }
export interface GalleryMeta { title: string; reference: string; candidate: string; threshold: number; allowedShare: number | null; summary: string; notes: string[] }

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const galleryStem = (scene: string, view: number): string => `pixels-${scene}-view${view}`;

/** The gallery's index.html: one row per view with the three images (reference, candidate, diff) and the numbers; relative links only, no account, URL or credential. */
export function galleryIndexHtml(views: readonly GalleryView[], meta: GalleryMeta): string {
  const rows = views.map((v) => {
    const stem = galleryStem(v.scene, v.view);
    const d = v.diff;
    const stat = d
      ? `share over ${meta.threshold}: <b>${(d.share * 100).toFixed(3)}%</b> (${d.n} px)<br>max channel delta ${d.maxD}<br>box ${d.bbox ? d.bbox.join(', ') : '-'}<br>curve ${PIXEL_CURVE.map((t, i) => `&gt;${t}: ${d.curve[i]}`).join(' | ')}${meta.allowedShare === null ? '' : `<br>allowed ${(meta.allowedShare * 100).toFixed(3)}%: ${d.share <= meta.allowedShare ? 'within' : '<b>OVER</b>'}`}`
      : 'no comparison';
    const notrust = v.trusted ? '' : `<br><b>untrusted: ${esc(v.why.join('; '))}</b>`;
    return `<section><h2>${esc(v.scene)} view ${v.view} (yaw ${(v.yawRad * 180 / Math.PI).toFixed(0)} deg)</h2><p>${stat}${notrust}</p>`
      + `<div class="row"><figure><img loading="lazy" src="${stem}-parent.png"><figcaption>reference (${esc(meta.reference)})</figcaption></figure>`
      + `<figure><img loading="lazy" src="${stem}-candidate.png"><figcaption>candidate (${esc(meta.candidate)})</figcaption></figure>`
      + `<figure><img loading="lazy" src="${stem}-diff.png"><figcaption>diff: red over ${meta.threshold}, yellow smaller</figcaption></figure></div></section>`;
  }).join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(meta.title)}</title><style>body{font:14px system-ui,sans-serif;margin:16px;background:#111;color:#ddd}.row{display:flex;gap:8px}figure{margin:0;flex:1}img{width:100%;image-rendering:pixelated}figcaption{font-size:12px;color:#999}h2{font-size:15px;margin:18px 0 4px}</style></head><body><h1>${esc(meta.title)}</h1><p>${esc(meta.summary)}</p><ul>${meta.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>\n${rows}\n</body></html>\n`;
}

export function writeGallery(dir: string, views: readonly GalleryView[], meta: GalleryMeta, images: ReadonlyMap<string, { ref: Uint8Array; cand: Uint8Array; w: number; h: number }>): void {
  mkdirSync(dir, { recursive: true });
  for (const v of views) {
    const im = images.get(galleryStem(v.scene, v.view));
    if (!im) continue;
    const stem = galleryStem(v.scene, v.view);
    writeFileSync(join(dir, `${stem}-parent.png`), pngOfRgba(im.ref, im.w, im.h));
    writeFileSync(join(dir, `${stem}-candidate.png`), pngOfRgba(im.cand, im.w, im.h));
    writeFileSync(join(dir, `${stem}-diff.png`), pngOfRgba(diffImage(im.ref, im.cand, meta.threshold), im.w, im.h));
  }
  writeFileSync(join(dir, 'index.html'), galleryIndexHtml(views, meta));
}

// ---- noise probe ---------------------------------------------------------------------------------------------------------------------------------------------

export interface NoiseStep { name: string; a: string; b: string; gapS: number; diff: ThresholdDiff }

export function formatNoise(build: string, driver: Driver, variants: { clock: { n: number[]; maxD: number; thresholds: number[] }; seed: { n: number[]; maxD: number } } | null, steps: readonly NoiseStep[]): string {
  const lines = [`noise probe, ${build} (${driver}): pixels over each threshold (of ${steps[0]?.diff.w ?? 0}x${steps[0]?.diff.h ?? 0})`, `| comparison | gap s | ${PIXEL_CURVE.map((t) => `>${t}`).join(' | ')} | max delta | box (>${DEFAULT_PIXEL_THRESHOLD}) |`, `|---|---|${PIXEL_CURVE.map(() => '---').join('|')}|---|---|`];
  if (variants) {
    for (const k of ['clock', 'seed'] as const) lines.push(`| same task, ${k === 'clock' ? 'clock shifted' : 'Math.random seeded differently'} | 0 | ${variants[k].n.join(' | ')} | ${variants[k].maxD} | - |`);
  }
  for (const s of steps) lines.push(`| ${s.name} | ${s.gapS} | ${s.diff.curve.join(' | ')} | ${s.diff.maxD} | ${s.diff.bbox ? s.diff.bbox.join(',') : '-'} |`);
  return lines.join('\n');
}
