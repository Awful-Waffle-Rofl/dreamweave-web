/**
 * acgl2-live-cell-stab-anim: the live "an animated cell stab draws and loops" check (debug build, C3-an). It boots a scenario (default: the Drift hub, landblock 0x0007), optionally moves
 * the player to a spot beside an animated cell stab (`--teleloc` and `--heading`, validated like a scenario's own), and prints one verdict line per stage:
 *
 *   CELLS   `acDebug.acgl2Info().cells`: animated stabs HELD by the static-animation layer (`animatedHeld`) is above 0, none was skipped (`animatedSkipped` 0: the policy files them) and
 *           none is missing a model (`refused` / `noData` are printed); `statics.held` counts landscape and cell statics together and is at least `animatedHeld`
 *   LOOP    `statics.stepped` rises between two reads `--gap-ms` apart (the layer is stepping what it holds, retail's `animate_static_object`)
 *   SHOTS   two canvas captures `--gap-ms` apart differ in at least `--min-diff` pixels (something moved: the stab, or any other animated thing in the view; read the two PNGs)
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-cell-stab-anim.ts --scenario drift-hub-wall --label c3an-drift [--teleloc "@teleloc 0x... [x y z] qw qx qy qz" --heading 90] [--runs-dir runs-acgl2]
 *
 * Output: `<runs-dir>/<label>/cell-stab-anim.json`, `shot-a.png`, `shot-b.png`. Exit 0 when every stage passed, 4 when one failed, 3 when the page did not load or has no acgl2.
 * Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText, readPinsJs, validateScenario, type PerfScenario, type PinState } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS } from './lib/acgl2-live-read.ts';

const decode = (url: string): Buffer => Buffer.from(url.slice(22), 'base64');

interface Info { built?: boolean; healthOk?: boolean | null; cells?: Record<string, number> | null; statics?: Record<string, number> | null }
const INFO_JS = `(() => { const i = window.acDebug && window.acDebug.acgl2Info && window.acDebug.acgl2Info(); return i ? { built: i.built, healthOk: i.healthOk, cells: i.cells || null, statics: i.statics || null } : null; })()`;

/** Pixels of two equal-size PNGs whose RGB differ by more than `tol` in any channel. */
export function diffPixels(a: Buffer, b: Buffer, tol = 8): { width: number; height: number; diff: number; box: [number, number, number, number] | null } {
  const pa = PNG.sync.read(a), pb = PNG.sync.read(b);
  if (pa.width !== pb.width || pa.height !== pb.height) return { width: pa.width, height: pa.height, diff: -1, box: null };
  let diff = 0, x0 = pa.width, y0 = pa.height, x1 = -1, y1 = -1;
  for (let y = 0; y < pa.height; y++) {
    for (let x = 0; x < pa.width; x++) {
      const i = (y * pa.width + x) * 4;
      if (Math.abs(pa.data[i] - pb.data[i]) > tol || Math.abs(pa.data[i + 1] - pb.data[i + 1]) > tol || Math.abs(pa.data[i + 2] - pb.data[i + 2]) > tol) {
        diff++;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
  }
  return { width: pa.width, height: pa.height, diff, box: diff > 0 ? [x0, y0, x1, y1] : null };
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'drift-hub-wall'), label = flag('label', 'acgl2-cell-stab-anim');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '10000')), gapMs = Number(flag('gap-ms', '1000'));
  const minDiff = Number(flag('min-diff', '50')), teleloc = flag('teleloc', ''), heading = flag('heading', '');
  const deps = defaultDeps(log, { argv });
  let scenario: PerfScenario = deps.loadScenario(scenarioName);
  if (teleloc) {
    scenario = { ...scenario, teleport: teleloc, ...(heading ? { heading: Number(heading) } : {}) };
    const bad = validateScenario(scenario);
    if (bad.length > 0) { log(`[cell-stab-anim] the teleport override is not a valid scenario: ${bad.join('; ')}`); return 2; }
  }
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[cell-stab-anim] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      let info: Info | null = null;
      for (let i = 0; i < 40; i++) {
        info = await page.evaluate(INFO_JS) as Info | null;
        if (info && info.built && info.healthOk) break;
        await page.waitForTimeout(1000);
      }
      if (!info || !info.built || !info.healthOk) { log('[cell-stab-anim] acgl2 did not build (or the page is a player build without acDebug)'); return 3; }
      await page.waitForTimeout(4000);
      const read1 = await page.evaluate(INFO_JS) as Info;
      log(`[cell-stab-anim] POSITION ${JSON.stringify(((await page.evaluate(readPinsJs())) as PinState).position)} (asked for ${scenario.teleport})`);
      const a = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null; lit: number };
      await page.waitForTimeout(gapMs);
      const b = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null; lit: number };
      const read2 = await page.evaluate(INFO_JS) as Info;
      const okA = typeof a.url === 'string' && a.url.startsWith('data:image/png;base64,'), okB = typeof b.url === 'string' && b.url.startsWith('data:image/png;base64,');
      if (okA) writeFileSync(join(dir, 'shot-a.png'), decode(a.url as string));
      if (okB) writeFileSync(join(dir, 'shot-b.png'), decode(b.url as string));
      const c = read2.cells, s1 = read1.statics, s2 = read2.statics;
      const cellsOk = !!c && !!s2 && c.animatedHeld > 0 && c.animatedSkipped === 0 && s2.heldCells > 0; // animatedHeld is cumulative (cells come and go); heldCells is the live count of held cell stabs
      log(`[cell-stab-anim] CELLS cells=${c?.cells} stabs=${c?.stabs} animatedHeld=${c?.animatedHeld} animatedRest=${c?.animatedRest} animatedSeen=${c?.animatedSeen} animatedSkipped=${c?.animatedSkipped} refused=${c?.refused} noData=${c?.noData} staticsHeld=${s2?.held} -> ${cellsOk ? 'OK' : 'NOT OK'}`);
      const stepped = s1 && s2 ? s2.stepped - s1.stepped : -1;
      const loopOk = stepped > 0;
      log(`[cell-stab-anim] LOOP stepped ${s1?.stepped} -> ${s2?.stepped} over ${gapMs} ms (+${stepped}), paced=${s2?.paced} resets=${s2?.resets} needsHost=${s2?.needsHost} noAnimation=${s2?.noAnimation} -> ${loopOk ? 'OK' : 'NOT OK'}`);
      const d = okA && okB ? diffPixels(decode(a.url as string), decode(b.url as string)) : null;
      const shotsOk = !!d && d.diff >= minDiff;
      log(`[cell-stab-anim] SHOTS ${d ? `${d.width}x${d.height} differing pixels ${d.diff} box ${JSON.stringify(d.box)} (min ${minDiff})` : 'no capture'} lit=${a.lit.toFixed(2)}/${b.lit.toFixed(2)} -> ${shotsOk ? 'OK (look at shot-a.png vs shot-b.png)' : 'NOT OK'}`);
      const ok = cellsOk && loopOk && shotsOk;
      writeFileSync(join(dir, 'cell-stab-anim.json'), JSON.stringify({ scenario: scenarioName, teleport: scenario.teleport, heading: scenario.heading, cells: c, statics: s2, stepped, diff: d, ok }, null, 2) + '\n');
      return ok ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-cell-stab-anim\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[cell-stab-anim] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    process.exit(code);
  });
}
