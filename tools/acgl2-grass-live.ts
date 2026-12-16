/**
 * acgl2-grass-live: the live screenshot check of the `grass` Enhanced effect (acgl2 passive-grass PoC): ONE login, ONE build, the same pose, the effect on and off, at High, at noon and at dusk.
 * A screenshot check, not a measurement: the paired frame cost comes from tools/gfx-ab.ts (`--effects grass`).
 *
 *   sim submit --class batch --no-page --budget 40m --source commit:<sha> --repo dreamweave-web --label w4-grass-shots --pull runs-acgl2 -- \
 *     bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-grass-live.ts --scenes grass-holtburg-field,grass-holtburg-edge,grass-holtburg-road --times noon,dusk --out runs-acgl2/grass
 *
 * Per scene and time of day it takes a full-frame PNG with the effect OFF, one ON and a second OFF (the control), at the scenario's own preset (High). The grass effect is an Enhanced effect that is
 * off in every preset, so the OFF shots are High as shipped and the ON shots are High with only `grass` switched on (`gfx.setEffects({ grass }, { persist: false })`, as the foliage check does).
 * Per shot it records `acDebug.acgl2Info().grass` when the build reports one (the books are whatever the renderer exposes: the key is not checked here, a missing one is recorded as null), and the
 * share of pixels that differ ON vs OFF and, as the noise control, OFF vs OFF2. Times: `noon` keeps the scenario's own pin (timeOfDay 0.5, dayGroup 0); `dusk` pins 0.78 with the 'Clear' day group
 * (the dusk shot of tools/acgl2-live-haze.ts: Clear turns pink and violet near 0.78, Sunny stays blue). The sky particles are hidden for determinism. Shared-server disturbance (another job's
 * character logging in or out) is detected and the shot retaken, as in tools/acgl2-foliage-live.ts. Never reads or logs `location.search`.
 *
 * Exit 1 when an ON shot does not clearly differ from OFF (see shotVerdict) or its grass books report draws other than 1.
 * `--knob acgl2grass=<density>` (or `acgl2grass=1`) sets the URL knob's runtime form (`__ac.acgl2.knobs.grass`) on the ON shot only, to compare densities.
 * Writes <out>/<scene>-<time>-<off|on|off2>.png and <out>/grass-live.json. Exit: 0 every shot taken, 3 the page did not load, the teleport did not arrive or there is no acgl2 / gfx contract, 2 usage.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import { LIVE_VIEWPORT, ablateGameUrl, defaultDeps } from './perf-ablate.ts';
import type { PerfScenario } from './lib/perf-scenario.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { HIDE_SKY_PARTICLES_JS, pinWorldLook } from './lib/acgl2-verify-run.ts';
import { ObjectDescriptionFlag } from '@ac/shared';
import { acgl2GrassFromSearch } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { DUSK_DAY_GROUP, DUSK_TOD } from './acgl2-live-haze.ts';
import { FX_JS, captureWithRetakes, differingShare, otherPlayersJs, r2, waitForQuietFx, windowDisturbed, type FxState } from './lib/foliage-live-lib.ts';

export const DEFAULT_SCENES = ['grass-holtburg-field', 'grass-holtburg-edge', 'grass-holtburg-road'];
export type TimeName = 'noon' | 'dusk';
/** Dusk: the haze tool's own pin (its main only runs when it is the entry point). */
export const DUSK = { timeOfDay: DUSK_TOD, dayGroup: DUSK_DAY_GROUP };

const SET_JS = (on: boolean): string => `(() => { window.__ac.gfx.setEffects({ grass: ${on} }, { persist: false }); return window.__ac.gfx.get().effects.grass; })()`;
/** The runtime form of the URL knob: acgl2 reads `knobs.grass` every frame (install.ts), so setting it in the page is the same as `?acgl2grass=<q>` without a reload (tools/acgl2-shadow-probe.ts sets `knobs.shadow` the same way). */
const KNOB_JS = (v: boolean | number | null): string => `(() => { const a = window.__ac && window.__ac.acgl2; if (!a || !a.knobs) return 'no knobs'; a.knobs.grass = ${JSON.stringify(v)}; return a.knobs.grass; })()`;
/** `--knob acgl2grass=14` -> 14 (a density), `acgl2grass=1` -> true; anything but a valid `acgl2grass` value throws. A leading `?` is allowed. */
export function parseKnob(q: string): boolean | number {
  const v = acgl2GrassFromSearch(q.trim().replace(/^\?/, ''));
  if (v === null || typeof v === 'boolean' && !v) throw new Error(`--knob takes acgl2grass=1 or acgl2grass=<density above 0>, got '${q.slice(0, 40)}'`);
  return v;
}
const BOOKS_JS = `(() => { const i = window.acDebug.acgl2Info(); return i && i.grass ? i.grass : null; })()`;

/** The least share (percent of pixels) an ON shot must differ from OFF by: the larger of 3 x the OFF-vs-OFF2 control and this floor. */
export const MIN_DIFF_PCT = 0.5;

export interface ShotVerdict { ok: boolean; reasons: string[]; draws: number | 'unknown' }

/**
 * The pass / fail of one scene and time. The ON shot must differ from OFF by MORE than max(3 x control, MIN_DIFF_PCT) percent of the pixels, and when the build reports
 * `acgl2Info().grass` its `draws` must be 1 on the ON shot (one grass draw per frame). A missing `grass` books, or one without a numeric `draws`, reports draws 'unknown' and does not fail.
 */
export function shotVerdict(differingSharePct: number, controlPct: number, onBooks: unknown): ShotVerdict {
  const reasons: string[] = [];
  const bar = Math.max(3 * controlPct, MIN_DIFF_PCT);
  if (!(differingSharePct > bar)) reasons.push(`ON differs from OFF by ${differingSharePct}% of pixels, not above the bar ${r2(bar)}% (max of 3 x the ${controlPct}% control and ${MIN_DIFF_PCT}%)`);
  const d = onBooks !== null && typeof onBooks === 'object' ? (onBooks as { draws?: unknown }).draws : undefined;
  const draws: number | 'unknown' = typeof d === 'number' ? d : 'unknown';
  if (typeof d === 'number' && d !== 1) reasons.push(`grass draws is ${d} on the ON shot, not 1`);
  return { ok: reasons.length === 0, reasons, draws };
}

export function parseTimes(v: string): TimeName[] {
  const t = v.split(',').map((s) => s.trim()).filter(Boolean);
  const bad = t.filter((x) => x !== 'noon' && x !== 'dusk');
  if (!t.length || bad.length) throw new Error(`--times is a list of noon,dusk, got '${v}'`);
  return t as TimeName[];
}

async function main(argv: string[]): Promise<number> {
  const flag = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--') ? argv[i + 1]! : d; };
  const log = (s: string): void => { console.error(redactAll(s)); };
  const scenes = flag('scenes', DEFAULT_SCENES.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
  let times: TimeName[];
  try { times = parseTimes(flag('times', 'noon,dusk')); } catch (e) { log(`[grass] ${(e as Error).message}`); return 2; }
  let knob: boolean | number | null = null;
  try { const kq = flag('knob', ''); if (kq) knob = parseKnob(kq); } catch (e) { log(`[grass] ${(e as Error).message}`); return 2; }
  const out = resolve(flag('out', 'runs-acgl2/grass'));
  const base = process.env.AC_BASE;
  if (!base) { log('[grass] AC_BASE is not set: run this through tools/acgl2-live-twin.sh'); return 2; }
  if (!process.env.AC_ACCOUNT) { log('[grass] AC_ACCOUNT is not set (the sim job gives it)'); return 2; }
  const deps = defaultDeps(log, { argv, attended: false });
  mkdirSync(out, { recursive: true });
  const loaded: PerfScenario[] = [];
  try { for (const n of scenes) loaded.push(deps.loadScenario(n)); } catch (e) { log(`[grass] ${(e as Error).message}`); return 2; }
  const report: Record<string, unknown> = { scenes, times, knob, shots: [] as unknown[] };
  let exit = 0;
  const env: NodeJS.ProcessEnv = { ...process.env, AC_BASE: base };
  delete env.AC_URL;
  const url = await ablateGameUrl(loaded[0]!.pins, env, argv);
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'grass', needsStaff: true, timing: true, viewport: LIVE_VIEWPORT, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
  const bp = { ...pp, front: async () => undefined, close: async () => undefined };
  const run = async (): Promise<void> => {
    const OTHERS_JS = otherPlayersJs(ObjectDescriptionFlag.Player as number);
    const shots = report.shots as Array<Record<string, unknown>>;
    const flagged: string[] = [];
    let first = true;
    for (const b of loaded) {
      const went = await deps.goto(pp, { ...b, name: `grass-${b.name}`, measure: { ...b.measure, settleMs: 5000 } });
      if (!went.arrived) throw new Error(`${b.name}: the teleport did not arrive`);
      if (!(await page.evaluate(`!!(window.acDebug && window.acDebug.acgl2Info && window.__ac && window.__ac.gfx && window.__ac.acgl2)`))) throw new Error('no acgl2 contract on the page');
      if (first) {
        const quiet = await waitForQuietFx(page);
        report.loginFxWait = quiet;
        log(`[grass] arrival-effect wait: ${JSON.stringify(quiet)}`);
        first = false;
      }
      for (const t of times) {
        const look = t === 'noon' ? { timeOfDay: b.pins.timeOfDay, dayGroup: b.pins.dayGroup } : DUSK;
        await pinWorldLook(bp, 2500, look);
        if (!(await page.evaluate(HIDE_SKY_PARTICLES_JS))) log(`[grass] ${b.name} ${t}: no acgl2 sky particles to hide`);
        const png: Record<string, PNG> = {};
        const books: Record<string, unknown> = {};
        const taken: Record<string, { attempts: number; flagged: boolean; unknown: boolean }> = {};
        for (const side of ['off', 'on', 'off2'] as const) {
          const file = join(out, `${b.name}-${t}-${side}.png`);
          const res = await captureWithRetakes(async (n) => {
            const playersBefore = await page.evaluate(OTHERS_JS) as number[] | null, fxBefore = await page.evaluate(FX_JS) as FxState | null;
            const effect = await page.evaluate(SET_JS(side === 'on')) as boolean;
            if (knob !== null) await page.evaluate(KNOB_JS(side === 'on' ? knob : null)); // the ON arm only; OFF and OFF2 run with no knob
            await page.waitForTimeout(6000); // the field builds over frames after the switch: give a grass-heavy view time to fill
            await page.screenshot({ path: file });
            const after = await page.evaluate(BOOKS_JS);
            const playersAfter = await page.evaluate(OTHERS_JS) as number[] | null, fxAfter = await page.evaluate(FX_JS) as FxState | null;
            const disturbance = windowDisturbed(playersBefore, playersAfter, fxBefore, fxAfter);
            log(`[grass] ${b.name} ${t} ${side} try ${n}: effect=${String(effect)} others=${playersAfter === null ? 'n/a' : playersAfter.length} disturbance=${JSON.stringify(disturbance)} books=${JSON.stringify(after)}`);
            return { value: { effect, books: after }, disturbance };
          }, 2);
          books[side] = res.value;
          taken[side] = { attempts: res.attempts, flagged: res.flagged, unknown: res.unknown };
          if (res.flagged) flagged.push(`${b.name}-${t}-${side}`);
          png[side] = PNG.sync.read(readFileSync(file));
        }
        const share = differingShare(png.off!, png.on!, 8), control = differingShare(png.off!, png.off2!);
        const onBooks = (books.on as { books?: unknown } | undefined)?.books;
        const verdict = shotVerdict(r2(share * 100), r2(control * 100), onBooks);
        shots.push({ scene: b.name, time: t, look, differingSharePct: r2(share * 100), controlOffVsOff2Pct: r2(control * 100), verdict, taken, books });
        if (!verdict.ok) { exit = 1; log(`[grass] FAIL ${b.name} ${t}: ${verdict.reasons.join('; ')}`); }
        log(`[grass] ${b.name} ${t}: ${(share * 100).toFixed(3)}% of pixels differ ON vs OFF; OFF vs OFF2 control ${(control * 100).toFixed(3)}%`);
      }
    }
    report.flaggedShots = flagged;
    if (flagged.length) log(`[grass] FLAGGED (still disturbed after 2 retakes, kept): ${flagged.join(', ')}`);
    await page.evaluate(SET_JS(false));
    if (knob !== null) await page.evaluate(KNOB_JS(null));
  };
  try { await deps.runLive(async () => { await run(); return exit; }); } catch (e) { log(`[grass] FAILED ${redactAll((e as Error).message).slice(0, 400)}`); exit = exit || 3; } finally { await deps.closeOwnPages(); writeFileSync(join(out, 'grass-live.json'), JSON.stringify(report, null, 1)); }
  console.log(`GRASS_LIVE dir=${out} exit=${exit}`);
  return exit;
}

if (process.argv[1] && /acgl2-grass-live\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[grass] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
