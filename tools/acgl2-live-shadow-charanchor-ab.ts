/**
 * acgl2-live-shadow-charanchor-ab: the live paired cost of the distance-rule P8 change (sun-shadow casters and the map follow the CHARACTER, not the camera), caster draws and frame time, old rule against new, ONE login.
 *
 * The two arms are one switch apart (`gfxDebug.set('shadowCharAnchor', on)`: off = the camera slice and the map-containment rule of before, on = the shipped rule), so both run in the same page, interleaved in pairs that
 * alternate which arm goes first (ABBA), over the same scene and the same sun. Per slice (`--slice-frames` frames after a short settle) the page task records, per frame, acgl2's shadow stats
 * (`debugInstance().shadowStats`: caster parts walked, parts drawn into the map, caster records, parts left out for distance, parts left out as off screen), acgl2's own frame CPU ms (`__ac.acgl2.frameMs`)
 * and the rAF interval, and the host's fit (radius, texel, anchored). The report is the paired difference (old minus new) per pair with a 95% half-width (Student t over the pairs).
 *
 *   sim submit --class exclusive --machine midrange1 --no-page --scene <realm:0xLLLL> --account simb01 --mem 5 --budget 40m --source commit:<sha> --repo dreamweave-web --pull runs-acgl2 \
 *     -- bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-shadow-charanchor-ab.ts --scenario holtburg-town-view --label p8-town --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/charanchor-ab-<scenario>.json` and a CHARANCHOR_AB line. Exit 0 when the page loaded and both arms ran (a measurement, not a verdict), 3 when it did not.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';

/** Page task: set the arm, let `settle` frames run, then record `frames` frames. Leaves the switch where the arm put it (the caller restores it). */
export const SLICE_JS = (anchored: boolean, settle: number, frames: number): string => `(async () => {
  const ac = window.__ac, g = ac.gfxDebug, inst = ac.acgl2.debugInstance();
  if (g.set('shadowCharAnchor', ${anchored}) !== true) throw new Error('gfxDebug has no shadowCharAnchor switch (the page predates P8)');
  const next = () => new Promise((r) => requestAnimationFrame(r));
  for (let i = 0; i < ${settle}; i++) await next();
  const acc = { casters: 0, inBox: 0, records: 0, excluded: 0, offScreen: 0, frameMs: 0, rafMs: 0, n: 0 };
  let last = performance.now();
  for (let i = 0; i < ${frames}; i++) {
    await next();
    const now = performance.now(), st = inst.shadowStats;
    if (!st) throw new Error('no shadow stats: the shadow pass did not run (shadows off, or the sun is down)');
    acc.casters += st.casters; acc.inBox += st.inBox; acc.records += st.records; acc.excluded += st.excluded; acc.offScreen += st.offScreen || 0;
    acc.frameMs += ac.acgl2.frameMs; acc.rafMs += now - last; last = now; acc.n++;
  }
  const rep = g.info().shadows;
  const k = 1 / acc.n;
  return { casters: acc.casters * k, inBox: acc.inBox * k, records: acc.records * k, excluded: acc.excluded * k, offScreen: acc.offScreen * k, frameMs: acc.frameMs * k, rafMs: acc.rafMs * k, anchored: rep.anchored, radius: rep.radius, texel: rep.texel, active: rep.active };
})()`;

export interface Slice { casters: number; inBox: number; records: number; excluded: number; offScreen: number; frameMs: number; rafMs: number; anchored: boolean; radius: number; texel: number; active: boolean }

/** Two-sided 95% Student t critical values for 1..30 degrees of freedom. */
const T975 = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086, 2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042];

export interface Paired { n: number; old: number; new: number; delta: number; halfWidth: number }

/** The paired difference (old minus new) of one column over the pairs: the means of each arm, the mean difference and its two-sided 95% half-width. */
export function paired(oldV: readonly number[], newV: readonly number[]): Paired {
  const n = Math.min(oldV.length, newV.length);
  const d = oldV.slice(0, n).map((v, i) => v - newV[i]!);
  const mean = (a: readonly number[]): number => a.reduce((s, v) => s + v, 0) / a.length;
  const m = mean(d);
  const sd = n > 1 ? Math.sqrt(d.reduce((s, v) => s + (v - m) * (v - m), 0) / (n - 1)) : NaN;
  const t = n > 1 ? (T975[Math.min(n - 1, T975.length) - 1] ?? 1.96) : NaN;
  return { n, old: mean(oldV.slice(0, n)), new: mean(newV.slice(0, n)), delta: m, halfWidth: t * sd / Math.sqrt(n) };
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(redactAll(s)); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'holtburg-town-view'), label = flag('label', 'p8-charanchor'), runsDir = flag('runs-dir', DEFAULT_RUNS_DIR);
  const pairs = Number(flag('pairs', '8')), sliceFrames = Number(flag('slice-frames', '180')), settle = Number(flag('settle', '12'));
  if (!/^[A-Za-z0-9._-]+$/.test(label) || !(pairs >= 2) || !(sliceFrames >= 30)) { log('[charanchor-ab] --label is letters, digits, dot, underscore, hyphen; --pairs >= 2; --slice-frames >= 30'); return 2; }
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[charanchor-ab] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const has = await page.evaluate(`!!(window.__ac && window.__ac.acgl2 && window.__ac.gfxDebug && window.__ac.acgl2.debugInstance && window.__ac.acgl2.debugInstance().world)`);
      if (!has) { log('[charanchor-ab] the page has no acgl2 contract or no world'); return 3; }
      const oldS: Slice[] = [], newS: Slice[] = [];
      try {
        for (let p = 0; p < pairs; p++) {
          const order = p % 2 === 0 ? [false, true] : [true, false]; // old first, then new first: ABBA
          for (const anchored of order) {
            const s = await page.evaluate(SLICE_JS(anchored, settle, sliceFrames)) as Slice;
            if (!s.active) { log('[charanchor-ab] the shadow gate is off at this spot (no shadow pass): nothing to measure'); return 3; }
            if (s.anchored !== anchored) { log(`[charanchor-ab] the host fit is ${s.anchored ? 'anchored' : 'not anchored'} while the arm asked for ${anchored ? 'anchored' : 'not anchored'} (no distance anchor at this spot?)`); return 3; }
            (anchored ? newS : oldS).push(s);
          }
        }
      } finally { await page.evaluate(`window.__ac.gfxDebug.set('shadowCharAnchor', true)`).catch(() => undefined); }
      const col = (k: keyof Slice): Paired => paired(oldS.map((s) => Number(s[k])), newS.map((s) => Number(s[k])));
      const report = {
        scenario: scenarioName, pairs, sliceFrames,
        columns: Object.fromEntries((['casters', 'inBox', 'records', 'excluded', 'offScreen', 'frameMs', 'rafMs', 'radius', 'texel'] as const).map((k) => [k, col(k)])),
        slices: { old: oldS, new: newS },
      };
      writeFileSync(join(dir, `charanchor-ab-${scenarioName}.json`), JSON.stringify(report, null, 1) + '\n');
      const f = (p: Paired, d = 2): string => `${p.old.toFixed(d)} -> ${p.new.toFixed(d)} (old-new ${p.delta.toFixed(d)} +/- ${p.halfWidth.toFixed(d)})`;
      console.log(`CHARANCHOR_AB scenario=${scenarioName} pairs=${pairs} frames/slice=${sliceFrames}`);
      for (const k of ['casters', 'inBox', 'records', 'frameMs', 'rafMs', 'radius', 'texel'] as const) console.log(`CHARANCHOR_AB ${k}: ${f(report.columns[k], k === 'texel' ? 4 : 2)}`);
      return 0;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-shadow-charanchor-ab\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[charanchor-ab] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
