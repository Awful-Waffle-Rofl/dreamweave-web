/**
 * acgl2-live-pulse: the live "a TransparentPart static pulses" check (debug build, C3-z). Landblock statics of Setup 0x020011c3 and cell stabs of Setups 0x020010e3 / e5 / e6 and
 * 0x020011b9 / b8 carry an animation whose TransparentPart hook fades part 0 in and out over its loop (retail: an FPHook of the object). It boots a scenario at a spot beside one
 * (`--teleloc`, `--heading`, validated like a scenario's own) and prints one verdict line per stage:
 *
 *   HELD    `acDebug.acgl2Info().statics`: `needsHost` stays 0 (the layer no longer refuses the hook) and `held` is above 0
 *   RAMPED  `statics.ramped` (TransparentPart hooks that started a ramp) rises over the run: the pulse is running on the held statics
 *   SHOTS   `--shots` canvas captures `--gap-ms` apart (about the loop's 8 s in all): the most different pair differs in at least `--min-diff` pixels; read the PNGs, the pulse is the
 *           part appearing and disappearing, the same view at two phases of the loop
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-pulse.ts --scenario eastham-square --label c3z-pulse-lb --teleloc "@teleloc 0x316a0026 [104 126 299] 1 0 0 0" --heading 90 [--runs-dir runs-acgl2]
 *
 * Output: `<runs-dir>/<label>/pulse.json` and `shot-<n>.png`. Exit 0 when every stage passed, 4 when one failed, 3 when the page did not load or has no acgl2.
 * Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText, validateScenario, type PerfScenario } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS } from './lib/acgl2-live-read.ts';
import { diffPixels } from './acgl2-live-cell-stab-anim.ts';

const decode = (url: string): Buffer => Buffer.from(url.slice(22), 'base64');

interface Info { built?: boolean; healthOk?: boolean | null; statics?: Record<string, number> | null }
const INFO_JS = `(() => { const i = window.acDebug && window.acDebug.acgl2Info && window.acDebug.acgl2Info(); return i ? { built: i.built, healthOk: i.healthOk, statics: i.statics || null } : null; })()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'acgl2-pulse');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '10000')), gapMs = Number(flag('gap-ms', '1400'));
  const shots = Number(flag('shots', '7')), minDiff = Number(flag('min-diff', '50')), teleloc = flag('teleloc', ''), heading = flag('heading', '');
  const deps = defaultDeps(log, { argv });
  let scenario: PerfScenario = deps.loadScenario(scenarioName);
  if (teleloc) {
    scenario = { ...scenario, teleport: teleloc, ...(heading ? { heading: Number(heading) } : {}) };
    const bad = validateScenario(scenario);
    if (bad.length > 0) { log(`[pulse] the teleport override is not a valid scenario: ${bad.join('; ')}`); return 2; }
  }
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[pulse] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      let info: Info | null = null;
      for (let i = 0; i < 40; i++) {
        info = await page.evaluate(INFO_JS) as Info | null;
        if (info && info.built && info.healthOk) break;
        await page.waitForTimeout(1000);
      }
      if (!info || !info.built || !info.healthOk) { log('[pulse] acgl2 did not build (or the page is a player build without acDebug)'); return 3; }
      await page.waitForTimeout(4000);
      const first = await page.evaluate(INFO_JS) as Info;
      const urls: Array<string | null> = [];
      const reads: Array<Record<string, number> | null> = [];
      for (let n = 0; n < shots; n++) {
        const c = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null; lit: number };
        urls.push(typeof c.url === 'string' && c.url.startsWith('data:image/png;base64,') ? c.url : null);
        reads.push(((await page.evaluate(INFO_JS)) as Info).statics ?? null);
        if (urls[n]) writeFileSync(join(dir, `shot-${n}.png`), decode(urls[n] as string));
        if (n < shots - 1) await page.waitForTimeout(gapMs);
      }
      const s0 = first.statics, sN = reads[reads.length - 1];
      const heldOk = !!sN && sN.held > 0 && sN.needsHost === 0;
      log(`[pulse] HELD held=${sN?.held} heldCells=${sN?.heldCells} needsHost=${sN?.needsHost} refused=${sN?.refused} noAnimation=${sN?.noAnimation} -> ${heldOk ? 'OK' : 'NOT OK'}`);
      const ramped = s0 && sN ? (sN.ramped ?? 0) - (s0.ramped ?? 0) : -1;
      const rampedOk = ramped > 0;
      log(`[pulse] RAMPED ${s0?.ramped} -> ${sN?.ramped} over ${shots} shots, ${gapMs} ms apart (+${ramped}) -> ${rampedOk ? 'OK' : 'NOT OK'}`);
      let best = { a: -1, b: -1, diff: -1 };
      for (let a = 0; a < urls.length; a++) for (let b = a + 1; b < urls.length; b++) {
        if (!urls[a] || !urls[b]) continue;
        const d = diffPixels(decode(urls[a] as string), decode(urls[b] as string));
        if (d.diff > best.diff) best = { a, b, diff: d.diff };
      }
      const shotsOk = best.diff >= minDiff;
      log(`[pulse] SHOTS most different pair: shot-${best.a}.png vs shot-${best.b}.png, ${best.diff} differing pixels (min ${minDiff}) -> ${shotsOk ? 'OK (look at the two PNGs)' : 'NOT OK'}`);
      const ok = heldOk && rampedOk && shotsOk;
      writeFileSync(join(dir, 'pulse.json'), JSON.stringify({ scenario: scenarioName, teleport: scenario.teleport, heading: scenario.heading, first: s0, reads, best, ok }, null, 2) + '\n');
      return ok ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-pulse\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[pulse] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    process.exit(code);
  });
}
