/**
 * The jump bench's report: rows in, markdown out. Pure (no clock, no files): tools/playtest/jump-bench.ts writes what this returns.
 *
 * Per skill and mode: how many jumps passed, and the mean and the worst of the touchdown error and the peak error. The slide is its own
 * table, per mode and launch speed: it is measured, never graded. Every failed jump lists the term of the formulas it points at.
 */
import { BODY_HEIGHT_M, DEFAULT_TOLERANCES, TERM_HELP, modeFromKey, type BenchRow, type BenchTolerances } from './jumpBench.js';
import { coastDistance } from '../player/LandingCoast.js';

export interface ReportMeta {
  label: string;
  startedAt: string;
  /** Where the bench stood and which way it faced (config text, never product code). */
  pad: string;
  headingDeg: number;
  character: string | null;
  tol?: BenchTolerances;
  /** The run ended early: why. */
  aborted?: string | null;
  skillBefore?: number | null;
  skillRestoredTo?: number | null;
  /** The standing bonus on the Jump skill (current - base): the bench sets the base to the cell's skill minus it. */
  skillBonus?: number | null;
  /** The restore could not be verified: why (the character owes `owedDelta` of Jump skill). */
  restoreError?: string | null;
  owedDelta?: number;
  /** Set when the matrix was cut down (a quick round). */
  preset?: string | null;
}

export interface Stat { n: number; mean: number | null; max: number | null }

export function statOf(values: readonly number[]): Stat {
  if (values.length === 0) return { n: 0, mean: null, max: null };
  return { n: values.length, mean: values.reduce((a, b) => a + b, 0) / values.length, max: Math.max(...values) };
}

export interface Cell {
  skill: number;
  mode: string;
  /** Jumps judged (pass + fail). */
  judged: number;
  passed: number;
  errors: number;
  skipped: number;
  touch: Stat;
  /** |peak error|, m. */
  peak: Stat;
  slide: Stat;
  speedMps: number | null;
}

/** One cell per skill x mode, skills ascending and modes in first-seen order. */
export function summarize(rows: readonly BenchRow[]): Cell[] {
  const order: string[] = [];
  const by = new Map<string, BenchRow[]>();
  for (const r of rows) {
    const k = `${r.skill}|${r.mode}`;
    if (!by.has(k)) { by.set(k, []); order.push(k); }
    by.get(k)!.push(r);
  }
  const cells = order.map((k): Cell => {
    const rs = by.get(k)!;
    const judged = rs.filter((r) => r.status === 'pass' || r.status === 'fail');
    const nums = (f: (r: BenchRow) => number | null): number[] => judged.map(f).filter((v): v is number => v !== null);
    const speeds = rs.map((r) => r.speedMps).filter((v): v is number => v !== null);
    return {
      skill: rs[0]!.skill, mode: rs[0]!.mode, judged: judged.length, passed: judged.filter((r) => r.status === 'pass').length,
      errors: rs.filter((r) => r.status === 'error').length, skipped: rs.filter((r) => r.status === 'skipped').length,
      touch: statOf(nums((r) => r.touchErrM)), peak: statOf(nums((r) => (r.peakErrM === null ? null : Math.abs(r.peakErrM)))),
      slide: statOf(nums((r) => r.slideM)), speedMps: speeds.length ? speeds.reduce((a, b) => a + b, 0) / speeds.length : null,
    };
  });
  // Stable: skills ascending, the modes keep the order they ran in.
  return cells.map((c, i) => ({ c, i })).sort((a, b) => a.c.skill - b.c.skill || a.i - b.i).map((x) => x.c);
}

const f2 = (v: number | null): string => (v === null ? '-' : v.toFixed(2));
const pct = (n: number, d: number): string => (d === 0 ? '-' : `${Math.round((100 * n) / d)}%`);

export function renderReport(rows: readonly BenchRow[], meta: ReportMeta): string {
  const tol = meta.tol ?? DEFAULT_TOLERANCES;
  const L: string[] = [];
  const judged = rows.filter((r) => r.status === 'pass' || r.status === 'fail');
  const count = (s: BenchRow['status']): number => rows.filter((r) => r.status === s).length;
  L.push(`# Jump bench: ${meta.label}`);
  L.push('');
  L.push(`- Started ${meta.startedAt}${meta.character ? `, character ${meta.character}` : ''}${meta.preset ? `, preset ${meta.preset}` : ''}.`);
  L.push(`- Pad ${meta.pad}, facing ${meta.headingDeg} degrees. Every jump starts from the same spot and heading.`);
  L.push(`- A jump passes when the FIRST ground contact is within ${tol.touchdownM} m horizontally of the planned touchdown, the peak is within ${tol.peakM} m of the planned peak, and the charge was standing. The slide to rest is measured, never graded.`);
  L.push('- Sampling bias, NOT yet measured (the first watched round should read it per mode): the plan lands on the analytic 2 up / g and the client records the touchdown on a rendered frame, so a contact reads late by up to speed x dt (about 0.2 m at 12 m/s and 60 fps, 0.4 m at 30 fps); the peak is the highest frame sample, low by up to g dt^2 / 8, and the integrator may add up to v dt / 2 (about 0.13 m at 15 m/s). Each is a large part of the tolerance, so read a systematic offset in the error columns as this bias before reading it as a formula error.');
  L.push('- The plan flies along the heading the body was measured facing at the release (each row records it), not the nominal pad heading.');
  L.push(`- Rows: ${rows.length} (${count('pass')} pass, ${count('fail')} fail, ${count('error')} error, ${count('skipped')} skipped). Pass rate of judged jumps: ${pct(count('pass'), judged.length)}.`);
  if (meta.skillBonus !== undefined && meta.skillBonus !== null) L.push(`- Standing Jump bonus (gear, augmentations): ${meta.skillBonus >= 0 ? '+' : ''}${meta.skillBonus}. Each cell's skill is the CURRENT skill the launch reads; the base was set to the cell's skill minus ${meta.skillBonus}, and the run stops if the bonus changes.`);
  const stuck = rows.filter((r) => r.flags?.includes('anim-stuck')).length;
  L.push(`- Rows with the animation stuck in the air at rest (flag anim-stuck, never failed): ${stuck}${stuck ? ` (${rows.filter((r) => r.flags?.includes('anim-stuck')).map((r) => r.key).join(', ')})` : ''}.`);
  if (meta.skillBefore !== undefined && meta.skillBefore !== null) {
    if (meta.restoreError) L.push(`- **SKILL RESTORE OWED.** The BASE Jump skill was ${meta.skillBefore} before the run and the restore is not verified: ${meta.restoreError}. Apply \`@modifyskill Jump ${meta.owedDelta ?? '?'}\` as the character, then read the base back.`);
    else L.push(`- The BASE Jump skill was ${meta.skillBefore} before the run; ${meta.skillRestoredTo === null || meta.skillRestoredTo === undefined ? 'it was already right at the end' : `it was put back to ${meta.skillRestoredTo} and verified by a read-back`}.`);
  }
  if (meta.aborted) L.push(`- **The run ended early: ${meta.aborted}.** Resume it with --resume <this directory>.`);
  L.push('');

  L.push('## Per skill and mode');
  L.push('');
  L.push('| skill | mode | judged | pass | pass rate | touchdown err mean (m) | touchdown err max (m) | peak err mean (m) | peak err max (m) | mean slide (m) | errors | skipped |');
  L.push('|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const c of summarize(rows)) {
    L.push(`| ${c.skill} | ${c.mode} | ${c.judged} | ${c.passed} | ${pct(c.passed, c.judged)} | ${f2(c.touch.mean)} | ${f2(c.touch.max)} | ${f2(c.peak.mean)} | ${f2(c.peak.max)} | ${f2(c.slide.mean)} | ${c.errors} | ${c.skipped} |`);
  }
  L.push('');

  // Slide: per mode and launch speed over every skill (the speed does not depend on the skill).
  L.push('## Slide to rest (measured, not graded)');
  L.push('');
  L.push('| mode | launch speed (m/s) | jumps | mean slide (m) | max slide (m) | coast formula, speed / ln 20 (m) |');
  L.push('|---|---:|---:|---:|---:|---:|');
  const modes = [...new Set(rows.map((r) => r.mode))];
  for (const m of modes) {
    const rs = judged.filter((r) => r.mode === m && r.slideM !== null);
    if (rs.length === 0) continue;
    const speed = rs.map((r) => r.speedMps).filter((v): v is number => v !== null);
    const sp = speed.length ? speed.reduce((a, b) => a + b, 0) / speed.length : null;
    const st = statOf(rs.map((r) => r.slideM!));
    L.push(`| ${m} | ${f2(sp)} | ${st.n} | ${f2(st.mean)} | ${f2(st.max)} | ${sp === null ? '-' : coastDistance(sp).toFixed(2)} |`);
  }
  L.push('');

  // Failures, by the term they point at.
  const failed = rows.filter((r) => r.status === 'fail');
  L.push('## Failures by term');
  L.push('');
  if (failed.length === 0) L.push('No failed jumps.');
  else {
    const byTerm = new Map<string, number>();
    for (const r of failed) for (const t of r.terms) byTerm.set(t, (byTerm.get(t) ?? 0) + 1);
    for (const [t, n] of [...byTerm].sort((a, b) => b[1] - a[1])) L.push(`- **${t}**: ${n} - ${TERM_HELP[t] ?? ''}`);
    L.push('');
    L.push('| skill | mode | power | terms | touchdown err (m) | peak err (m) | power used | why |');
    L.push('|---:|---|---:|---|---:|---:|---:|---|');
    for (const r of failed.slice(0, 400)) {
      L.push(`| ${r.skill} | ${r.mode} | ${r.power.toFixed(2)} | ${r.terms.join(', ')} | ${f2(r.touchErrM)} | ${r.peakErrM === null ? '-' : (r.peakErrM >= 0 ? '+' : '') + r.peakErrM.toFixed(2)} | ${r.powerUsed === null ? '-' : r.powerUsed.toFixed(3)} | ${r.reasons.slice(0, 2).join('; ').replace(/\|/g, '/')} |`);
    }
    if (failed.length > 400) L.push(`| ... | | | | | | | ${failed.length - 400} more in rows.jsonl |`);
  }
  L.push('');

  const bad = rows.filter((r) => r.status === 'error' || r.status === 'skipped');
  L.push('## Errors and skipped rows');
  L.push('');
  L.push('An error is a row with no usable record (a timeout, a refused jump, a body that would not settle): it is not a failure of the formulas. A skipped row is a plan that would leave the pad or touch its ceiling.');
  L.push('');
  if (bad.length === 0) L.push('None.');
  else for (const r of bad.slice(0, 200)) L.push(`- ${r.status} ${r.skill} ${r.mode} ${r.power.toFixed(2)}: ${r.reasons[0] ?? ''}`);
  if (bad.length > 200) L.push(`- ... ${bad.length - 200} more in rows.jsonl`);
  L.push('');
  L.push(`Body height used for ceiling checks: ${BODY_HEIGHT_M} m. Peak heights are read from the frames the drive saw, so a slow frame rate reads them a little low (up to g dt^2 / 8).`);
  L.push('');
  // Keep the modes list honest: a mode key the matrix cannot name is a typo in rows.jsonl.
  const unknown = modes.filter((m) => !modeFromKey(m));
  if (unknown.length) L.push(`Unknown mode keys in the rows: ${unknown.join(', ')}.`, '');
  return L.join('\n');
}
