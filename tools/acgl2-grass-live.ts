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
 *
 * `--styles 0,1,...,7` (the DEV look options, packages/acgl2/src/grass/contract.ts GRASS_STYLES): per scene and time it takes OFF, then one ON shot per style (the grass effect on and `knobs.grassStyle` = n,
 * set in the page, no reload), then OFF again (the control): <scene>-<time>-s<n>.png. After the shots, for the FIRST time of each scene it records a ROUGH per-style cost (`--cost-frames`, default 120 per
 * style, in 4 interleaved chunks with OFF; 0 skips): the rAF interval and acgl2's own frame ms over consecutive live frames. NOT the paired A/B of tools/gfx-ab.ts: one page, one machine, a software
 * rasteriser, whatever else the sim runs. Each ON shot waits until the books report the style drawing (the styled programs compile on first use) and records the soft-edge resolve it got
 * (`a2c` when the frame target is multisampled, else `dither`) and the target's sample count.
 * `--placement`: the before/after of the grass placement (shaders/grassGround.ts): arms off, old (`knobs.grassGround = false` and `knobs.grass = 2.2`: the bilinear corner-density placement at the old density), new (the shipped
 * placement at density 1.1), prev (the terrain and drawn-ground placement without the covered mask: `knobs.grassCover = false`), new and off2; writes <scene>-<time>-<off|old|prev|new|off2>.png. `--times` takes noon, dusk and night (Clear, 0.97).
 * `--receiver`: the before/after of the grass sun-shadow receiver (GrassInput.receiveShadow): arms off, on (grass on, `knobs.grassShadow` false: compiled WITHOUT the receiver), after (grass on, the knob true: WITH it) and off2,
 * shadows on in every arm (the scenario's High preset); the log line gives the share of pixels that differ between `on` and `after`.
 * Writes <out>/<scene>-<time>-<off|on|off2>.png (with --styles: off, s<n>, off2) and <out>/grass-live.json. Exit: 0 every shot taken, 3 the page did not load, the teleport did not arrive or there is no acgl2 / gfx contract, 2 usage.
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
import { GRASS_STYLES, GRASS_STYLE_COUNT } from '../packages/acgl2/src/grass/contract.ts';
import { DUSK_DAY_GROUP, DUSK_TOD } from './acgl2-live-haze.ts';
import { FX_JS, captureWithRetakes, differingShare, otherPlayersJs, r2, waitForQuietFx, windowDisturbed, type FxState } from './lib/foliage-live-lib.ts';

export const DEFAULT_SCENES = ['grass-holtburg-field', 'grass-holtburg-edge', 'grass-holtburg-road'];
export type TimeName = 'noon' | 'dusk' | 'night';
/** Dusk: the haze tool's own pin (its main only runs when it is the entry point). */
export const DUSK = { timeOfDay: DUSK_TOD, dayGroup: DUSK_DAY_GROUP };
/** Night: the same Clear day group at 0.97 (the owner's grass reports are from night views). */
export const NIGHT = { timeOfDay: 0.97, dayGroup: DUSK_DAY_GROUP };

const SET_JS = (on: boolean): string => `(() => { window.__ac.gfx.setEffects({ grass: ${on} }, { persist: false }); return window.__ac.gfx.get().effects.grass; })()`;
/** The runtime form of the URL knob: acgl2 reads `knobs.grass` every frame (install.ts), so setting it in the page is the same as `?acgl2grass=<q>` without a reload (tools/acgl2-shadow-probe.ts sets `knobs.shadow` the same way). */
const KNOB_JS = (v: boolean | number | null): string => `(() => { const a = window.__ac && window.__ac.acgl2; if (!a || !a.knobs) return 'no knobs'; a.knobs.grass = ${JSON.stringify(v)}; return a.knobs.grass; })()`;
/** `--knob acgl2grass=14` -> 14 (a density), `acgl2grass=1` -> true; anything but a valid `acgl2grass` value throws. A leading `?` is allowed. */
export function parseKnob(q: string): boolean | number {
  const v = acgl2GrassFromSearch(q.trim().replace(/^\?/, ''));
  if (v === null || typeof v === 'boolean' && !v) throw new Error(`--knob takes acgl2grass=1 or acgl2grass=<density above 0>, got '${q.slice(0, 40)}'`);
  return v;
}
/** The runtime form of `?acgl2grassshadow` (null: follow the `shadows` effect): acgl2's host reads `knobs.grassShadow` every frame. */
/** The runtime form of the placement look: `old` = the placement before it followed the drawn ground at the lattice density 2.2 the shipped look had (`knobs.grassGround = false`, `knobs.grass = 2.2`); else the shipped state. */
const PLACE_JS = (old: boolean, noCover = false): string => `(() => { const a = window.__ac && window.__ac.acgl2; if (!a || !a.knobs) return 'no knobs'; a.knobs.grassGround = ${old ? 'false' : 'null'}; a.knobs.grass = ${old ? '2.2' : 'null'}; a.knobs.grassCover = ${noCover ? 'false' : 'null'}; return [a.knobs.grassGround, a.knobs.grass, a.knobs.grassCover]; })()`;
const RECV_JS = (v: boolean | null): string => `(() => { const a = window.__ac && window.__ac.acgl2; if (!a || !a.knobs) return 'no knobs'; a.knobs.grassShadow = ${JSON.stringify(v)}; return a.knobs.grassShadow; })()`;
/** The runtime form of `?acgl2grassstyle=N` (null clears it): acgl2 reads `knobs.grassStyle` every frame. */
const STYLE_JS = (v: number | null): string => `(() => { const a = window.__ac && window.__ac.acgl2; if (!a || !a.knobs) return 'no knobs'; a.knobs.grassStyle = ${JSON.stringify(v)}; return a.knobs.grassStyle; })()`;
/** Rough cost sampler, in the page: `n` consecutive live frames after `warm`, the rAF interval (ms) and acgl2's own frame ms (CPU, handle.frameMs) of each. A promise (Playwright awaits it); gives up after 90 s. */
const SAMPLE_JS = (warm: number, n: number): string => `new Promise((resolve) => {
  const dt = [], fm = []; let last = performance.now(), i = 0;
  const to = setTimeout(() => resolve({ dt, fm, timedOut: true }), 90000);
  const step = () => {
    const now = performance.now(); const a = window.__ac && window.__ac.acgl2;
    if (i >= ${warm}) { dt.push(now - last); fm.push(a && typeof a.frameMs === 'number' ? a.frameMs : 0); }
    last = now; i++;
    if (i < ${warm + n}) requestAnimationFrame(step); else { clearTimeout(to); resolve({ dt, fm, timedOut: false }); }
  };
  requestAnimationFrame(step);
})`;
const BOOKS_JS = `(() => { const i = window.acDebug.acgl2Info(); return i && i.grass ? i.grass : null; })()`;

/** The least share (percent of pixels) an ON shot must differ from OFF by: the larger of 3 x the OFF-vs-OFF2 control and this floor. */
export const MIN_DIFF_PCT = 0.5;

export interface ShotVerdict { ok: boolean; reasons: string[]; draws: number | 'unknown' }

/**
 * The pass / fail of one scene and time. The ON shot must differ from OFF by MORE than max(3 x control, MIN_DIFF_PCT) percent of the pixels, and when the build reports
 * `acgl2Info().grass` its `draws` must be 1 on the ON shot (one grass draw per frame). A missing `grass` books, or one without a numeric `draws`, reports draws 'unknown' and does not fail.
 */
export function shotVerdict(differingSharePct: number, controlPct: number, onBooks: unknown, expectDraws = 1): ShotVerdict {
  const reasons: string[] = [];
  const bar = Math.max(3 * controlPct, MIN_DIFF_PCT);
  if (!(differingSharePct > bar)) reasons.push(`ON differs from OFF by ${differingSharePct}% of pixels, not above the bar ${r2(bar)}% (max of 3 x the ${controlPct}% control and ${MIN_DIFF_PCT}%)`);
  const d = onBooks !== null && typeof onBooks === 'object' ? (onBooks as { draws?: unknown }).draws : undefined;
  const draws: number | 'unknown' = typeof d === 'number' ? d : 'unknown';
  if (typeof d === 'number' && d !== expectDraws) reasons.push(`grass draws is ${d} on the ON shot, not ${expectDraws}`);
  return { ok: reasons.length === 0, reasons, draws };
}

export function parseTimes(v: string): TimeName[] {
  const t = v.split(',').map((s) => s.trim()).filter(Boolean);
  const bad = t.filter((x) => x !== 'noon' && x !== 'dusk' && x !== 'night');
  if (!t.length || bad.length) throw new Error(`--times is a list of noon,dusk,night, got '${v}'`);
  return t as TimeName[];
}

/** `--styles 0,1,2`: whole numbers from 0 to the last style, no repeats. */
export function parseStyles(v: string): number[] {
  const t = v.split(',').map((x) => x.trim()).filter(Boolean);
  const n = t.map((x) => (/^[0-9]{1,2}$/.test(x) ? Number(x) : NaN));
  if (!t.length || n.some((x) => !(x >= 0 && x < GRASS_STYLE_COUNT)) || new Set(n).size !== n.length) throw new Error(`--styles is a list of distinct numbers 0..${GRASS_STYLE_COUNT - 1}, got '${v.slice(0, 40)}'`);
  return n;
}
/** Draw calls the books should report for a style: 2 for a style with a second layer (the hybrid), else 1. */
export function expectedDraws(style: number): number { return GRASS_STYLES[style]!.layer2Style >= 0 ? 2 : 1; }

/** The median and the 95th percentile of a list (nearest rank); NaN for an empty one. */
export function quantile(xs: readonly number[], q: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
}

async function main(argv: string[]): Promise<number> {
  const flag = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--') ? argv[i + 1]! : d; };
  const log = (s: string): void => { console.error(redactAll(s)); };
  const scenes = flag('scenes', DEFAULT_SCENES.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
  let times: TimeName[];
  try { times = parseTimes(flag('times', 'noon,dusk')); } catch (e) { log(`[grass] ${(e as Error).message}`); return 2; }
  let knob: boolean | number | null = null;
  try { const kq = flag('knob', ''); if (kq) knob = parseKnob(kq); } catch (e) { log(`[grass] ${(e as Error).message}`); return 2; }
  let styles: number[] | null = null;
  try { const sq = flag('styles', ''); if (sq) styles = parseStyles(sq); } catch (e) { log(`[grass] ${(e as Error).message}`); return 2; }
  const recvMode = argv.includes('--receiver'); // OFF, ON with the grass NOT receiving the sun shadow (`on`: before), ON receiving it (`after`), OFF again: the before / after of the shadow receiver, shadows on in every arm
  const placeMode = argv.includes('--placement'); // OFF, OLD (the placement before it followed the drawn ground, density 2.2), NEW (the shipped one), OFF again: the before / after of the grass placement
  const costFrames = Math.max(0, Math.floor(Number(flag('cost-frames', styles ? '120' : '0'))) || 0);
  const costBudgetS = Math.max(30, Number(flag('cost-budget-s', '300')) || 300);
  const out = resolve(flag('out', 'runs-acgl2/grass'));
  const base = process.env.AC_BASE;
  if (!base) { log('[grass] AC_BASE is not set: run this through tools/acgl2-live-twin.sh'); return 2; }
  if (!process.env.AC_ACCOUNT) { log('[grass] AC_ACCOUNT is not set (the sim job gives it)'); return 2; }
  const deps = defaultDeps(log, { argv, attended: false });
  mkdirSync(out, { recursive: true });
  const loaded: PerfScenario[] = [];
  try { for (const n of scenes) loaded.push(deps.loadScenario(n)); } catch (e) { log(`[grass] ${(e as Error).message}`); return 2; }
  const report: Record<string, unknown> = { scenes, times, knob, styles, shots: [] as unknown[], cost: [] as unknown[] };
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
    /** ROUGH per-style cost at the current pose: `costFrames` live frames per style in 4 interleaved chunks with OFF (the order rotates per chunk). Not the paired A/B: one page, one machine. */
    const costSample = async (scene: string, time: string): Promise<void> => {
      const ids: Array<{ id: string; on: boolean; style: number | null }> = [{ id: 'off', on: false, style: null }, ...styles!.map((n) => ({ id: `s${n}`, on: true, style: n }))];
      const reps = 4, per = Math.max(1, Math.floor(costFrames / reps));
      const acc: Record<string, { dt: number[]; fm: number[]; timedOut: boolean }> = {};
      for (const a of ids) acc[a.id] = { dt: [], fm: [], timedOut: false };
      const t0 = Date.now();
      let repsDone = 0;
      for (let rep = 0; rep < reps; rep++) {
        if ((Date.now() - t0) / 1000 > costBudgetS) { log(`[grass] cost ${scene} ${time}: budget ${costBudgetS}s reached after ${repsDone} of ${reps} chunks`); break; }
        const k = rep % ids.length;
        for (const a of [...ids.slice(k), ...ids.slice(0, k)]) {
          await page.evaluate(SET_JS(a.on));
          await page.evaluate(STYLE_JS(a.style));
          await page.waitForTimeout(1500);
          const r = await page.evaluate(SAMPLE_JS(5, per)) as { dt: number[]; fm: number[]; timedOut: boolean };
          acc[a.id]!.dt.push(...r.dt); acc[a.id]!.fm.push(...r.fm); acc[a.id]!.timedOut = acc[a.id]!.timedOut || r.timedOut;
        }
        repsDone++;
      }
      await page.evaluate(SET_JS(false)); await page.evaluate(STYLE_JS(null));
      const offMed = quantile(acc.off!.dt, 0.5);
      const perStyle = ids.map((a) => {
        const x = acc[a.id]!;
        const med = quantile(x.dt, 0.5);
        return { id: a.id, style: a.style, name: a.style === null ? 'off' : GRASS_STYLES[a.style]!.name, frames: x.dt.length, medianFrameIntervalMs: r2(med), p95FrameIntervalMs: r2(quantile(x.dt, 0.95)),
          meanAcgl2FrameMs: r2(x.fm.reduce((p, c) => p + c, 0) / Math.max(1, x.fm.length)), medianVsOffMs: r2(med - offMed), timedOut: x.timedOut };
      });
      (report.cost as unknown[]).push({ scene, time, label: 'ROUGH: rAF interval and acgl2 CPU frame ms of live frames, 4 interleaved chunks per arm, one page on a software rasteriser; NOT the paired A/B (tools/gfx-ab.ts)', chunks: repsDone, framesPerChunk: per, perStyle });
      log(`[grass] cost ${scene} ${time}: ${JSON.stringify(perStyle.map((x) => [x.id, x.medianFrameIntervalMs, x.meanAcgl2FrameMs]))}`);
    };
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
        const look = t === 'noon' ? { timeOfDay: b.pins.timeOfDay, dayGroup: b.pins.dayGroup } : t === 'night' ? NIGHT : DUSK;
        await pinWorldLook(bp, 2500, look);
        if (!(await page.evaluate(HIDE_SKY_PARTICLES_JS))) log(`[grass] ${b.name} ${t}: no acgl2 sky particles to hide`);
        const png: Record<string, PNG> = {};
        const books: Record<string, unknown> = {};
        const taken: Record<string, { attempts: number; flagged: boolean; unknown: boolean }> = {};
        const arms: Array<{ id: string; on: boolean; style: number | null; recv?: boolean | null; old?: boolean; noCover?: boolean }> = placeMode
          ? [{ id: 'off', on: false, style: null }, { id: 'old', on: true, style: null, old: true }, { id: 'prev', on: true, style: null, old: false, noCover: true }, { id: 'new', on: true, style: null, old: false }, { id: 'off2', on: false, style: null }]
          : recvMode
          ? [{ id: 'off', on: false, style: null, recv: null }, { id: 'on', on: true, style: null, recv: false }, { id: 'after', on: true, style: null, recv: true }, { id: 'off2', on: false, style: null, recv: null }]
          : styles === null
          ? [{ id: 'off', on: false, style: null }, { id: 'on', on: true, style: null }, { id: 'off2', on: false, style: null }]
          : [{ id: 'off', on: false, style: null }, ...styles.map((n) => ({ id: `s${n}`, on: true, style: n })), { id: 'off2', on: false, style: null }];
        for (const arm of arms) {
          const side = arm.id;
          const file = join(out, `${b.name}-${t}-${side}.png`);
          const res = await captureWithRetakes(async (n) => {
            const playersBefore = await page.evaluate(OTHERS_JS) as number[] | null, fxBefore = await page.evaluate(FX_JS) as FxState | null;
            const effect = await page.evaluate(SET_JS(arm.on)) as boolean;
            await page.evaluate(STYLE_JS(arm.style));
            if (recvMode) await page.evaluate(RECV_JS(arm.recv ?? null));
            if (placeMode) await page.evaluate(PLACE_JS(arm.old === true, arm.noCover === true));
            if (knob !== null) await page.evaluate(KNOB_JS(arm.on ? knob : null)); // the ON arm only; OFF and OFF2 run with no knob
            await page.waitForTimeout(6000); // the field builds over frames after the switch: give a grass-heavy view time to fill
            if (arm.style !== null) { // the styled programs compile on first use: wait (up to 60 s) for the books to say this style is drawing
              for (let w = 0; w < 30; w++) {
                const bk = await page.evaluate(BOOKS_JS) as { drawing?: boolean; style?: number } | null;
                if (bk && bk.drawing === true && bk.style === arm.style) break;
                await page.waitForTimeout(2000);
              }
              await page.waitForTimeout(1500);
            }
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
        await page.evaluate(STYLE_JS(null));
        const onIds = placeMode ? ['old', 'prev', 'new'] : recvMode ? ['on', 'after'] : styles === null ? ['on'] : styles.map((n) => `s${n}`);
        if (recvMode) log(`[grass] ${b.name} ${t}: after (receiver) vs on (no receiver) ${(differingShare(png.on!, png.after!, 8) * 100).toFixed(3)}% of pixels differ`);
        const control = differingShare(png.off!, png.off2!);
        for (const id of onIds) {
          const sn = styles === null || recvMode || placeMode ? null : Number(id.slice(1));
          const share = differingShare(png.off!, png[id]!, 8);
          const onBooks = (books[id] as { books?: unknown } | undefined)?.books;
          const verdict = shotVerdict(r2(share * 100), r2(control * 100), onBooks, sn === null ? 1 : expectedDraws(sn));
          const styleSeen = onBooks !== null && typeof onBooks === 'object' ? (onBooks as { style?: unknown }).style : undefined;
          if (sn !== null && typeof styleSeen === 'number' && styleSeen !== sn) { verdict.ok = false; verdict.reasons.push(`books report style ${styleSeen}, not ${sn}`); }
          shots.push({ scene: b.name, time: t, shot: id, style: sn, styleName: sn === null ? null : GRASS_STYLES[sn]!.name, look, differingSharePct: r2(share * 100), controlOffVsOff2Pct: r2(control * 100), verdict, taken, books });
          if (!verdict.ok) { exit = 1; log(`[grass] FAIL ${b.name} ${t} ${id}: ${verdict.reasons.join('; ')}`); }
          log(`[grass] ${b.name} ${t} ${id}: ${(share * 100).toFixed(3)}% of pixels differ ON vs OFF; OFF vs OFF2 control ${(control * 100).toFixed(3)}%`);
        }
        if (styles !== null && costFrames > 0 && t === times[0]) await costSample(b.name, t);
      }
    }
    report.flaggedShots = flagged;
    if (flagged.length) log(`[grass] FLAGGED (still disturbed after 2 retakes, kept): ${flagged.join(', ')}`);
    await page.evaluate(SET_JS(false));
    if (recvMode) await page.evaluate(RECV_JS(null));
    if (placeMode) await page.evaluate(PLACE_JS(false));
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
