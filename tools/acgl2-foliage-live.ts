/**
 * acgl2-foliage-live: the live check of the `foliage` effect (alpha-to-coverage on the clip pass, coverage-preserving alpha mips): ONE login, ONE build, the same pose, the effect on and off.
 *
 *   sim submit --class batch --no-page --budget 40m --source commit:<sha> --repo dreamweave-web --label e9-foliage --pull runs-acgl2 -- \
 *     bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-foliage-live.ts --scenario holtburg-town-view --out runs-acgl2/foliage
 *
 * Per heading (default 135, the scenario's own, and 315) it takes a full-frame PNG with the effect OFF and one with it ON, then a 2x crop (nearest-neighbour) of the same window of both: the
 * 160x120 window whose on-vs-off pixels differ most, so the crop is where the difference is, not where the author looked. It records `acDebug.acgl2Info().foliage` before and after each shot:
 * ON must show `a2cLists` rising and `lastSamples` >= 2 (the target is multisampled), OFF must show it frozen. Then the cost: `--reps` interleaved rounds (off, on, off, on ...) of `--secs`
 * seconds of the page's own frames, reading each frame's acgl2 CPU (`stats.cullMs + stats.submitMs`) and the rAF interval (total); sync = total - CPU, a GPU PROXY (what the frame waits
 * for beyond the CPU work), not a GPU time. Medians and p95s per side, and the paired difference.
 *
 * Exit: 0 every step done, 4 the ON shots did not show the effect running (the check itself failed), 3 the page did not load or has no acgl2, 2 usage. Never reads or logs `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import { LIVE_VIEWPORT, ablateGameUrl, defaultDeps } from './perf-ablate.ts';
import type { PerfScenario } from './lib/perf-scenario.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { pinWorldLook } from './lib/acgl2-verify-run.ts';
import { ObjectDescriptionFlag } from '@ac/shared';
import { FX_JS, otherPlayersJs, waitForNoOtherPlayers, crop2x, densestWindow, differingShare, median, noiseMask, p95, r2, sameFx, waitForQuietFx, type FxState } from './lib/foliage-live-lib.ts';
import { acHeadingToYaw } from '../packages/renderer/src/scene/AcHeading.ts';

interface FoliageBooks { a2cLists: number; noSamples: number; probes: number; lastSamples: number; coverageMips: boolean; cutoutLayers: number; coverageQueued: number; coverageBuilt: number; coverageFlipped: number; coverageTooBig: number }

const SET_JS = (on: boolean): string => `(() => { window.__ac.gfx.setEffects({ foliage: ${on} }, { persist: false }); return window.__ac.gfx.get().effects.foliage; })()`;
const BOOKS_JS = `(() => { const i = window.acDebug.acgl2Info(); return i && i.foliage ? i.foliage : null; })()`;
/** One round of frames: per frame the rAF interval and acgl2's cull + submit ms (the page keeps drawing on its own; this only reads). */
const SAMPLE_JS = (ms: number): string => `(async () => {
  const dts = [], cpu = []; let prev = performance.now(); const t0 = prev;
  await new Promise((res) => { const f = () => { const now = performance.now(); dts.push(now - prev); prev = now; const s = window.__ac.acgl2.stats; cpu.push(s ? s.cullMs + s.submitMs : 0); if (now - t0 < ${ms}) requestAnimationFrame(f); else res(null); }; requestAnimationFrame(f); });
  return { dts: dts.slice(3), cpu: cpu.slice(3) };
})()`;

async function main(argv: string[]): Promise<number> {
  const flag = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--') ? argv[i + 1]! : d; };
  const log = (s: string): void => { console.error(redactAll(s)); };
  const scenarioName = flag('scenario', 'holtburg-town-view'), out = resolve(flag('out', 'runs-acgl2/foliage'));
  const headings = flag('headings', '315,135,45,225').split(',').map(Number).filter(Number.isFinite);
  const reps = Number(flag('reps', '8')), secs = Number(flag('secs', '4'));
  const base = process.env.AC_BASE;
  if (!base) { log('[foliage] AC_BASE is not set: run this through tools/acgl2-live-twin.sh'); return 2; }
  if (!process.env.AC_ACCOUNT) { log('[foliage] AC_ACCOUNT is not set (the sim job gives it)'); return 2; }
  const deps = defaultDeps(log, { argv, attended: false });
  mkdirSync(out, { recursive: true });
  const b = deps.loadScenario(scenarioName);
  const env: NodeJS.ProcessEnv = { ...process.env, AC_BASE: base };
  delete env.AC_URL;
  const url = await ablateGameUrl(b.pins, env, argv);
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'foliage', needsStaff: true, timing: true, viewport: LIVE_VIEWPORT, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
  const report: Record<string, unknown> = { scenario: scenarioName, headings, shots: [] as unknown[] };
  let exit = 0;
  const run = async (): Promise<void> => {
    const sc: PerfScenario = { ...b, name: `foliage-${scenarioName}`, measure: { ...b.measure, settleMs: 5000 } };
    const went = await deps.goto(pp, sc);
    if (!went.arrived) throw new Error('the teleport did not arrive');
    await pinWorldLook({ ...pp, front: async () => undefined, close: async () => undefined }, 2500, { timeOfDay: b.pins.timeOfDay, dayGroup: b.pins.dayGroup });
    if (!(await page.evaluate(`!!(window.acDebug && window.acDebug.acgl2Info && window.__ac && window.__ac.gfx && window.__ac.acgl2)`))) throw new Error('no acgl2 contract on the page');
    const OTHERS_JS = otherPlayersJs(ObjectDescriptionFlag.Player as number);
    const gate = await waitForNoOtherPlayers(page, OTHERS_JS);
    report.otherPlayersWait = { ...gate, how: 'acDebug-free page task: the host object map holds no player object but the own character (objectDescFlags Player bit, ownGuids), 3 consecutive 1 s polls; re-checked before and after every heading and the heading is retaken when one appeared' };
    log(`[foliage] other-players wait: ${JSON.stringify(report.otherPlayersWait)}`);
    if (!gate.clear) { exit = 3; throw new Error('another player stayed in the scene: the shots would carry their login/logout swirl'); }
    const quiet = await waitForQuietFx(page);
    report.loginFxWait = { ...quiet, how: 'fxState() books (emitters, scripts, detached) identical for 8 consecutive 1 s samples after at least 10 s from the arrival; no masking of the swirl' };
    log(`[foliage] login-effect wait: ${JSON.stringify(report.loginFxWait)}`);
    if (!quiet.quiet) { exit = 3; throw new Error('the login effect never went quiet (fxState kept moving): the shots would be particle noise'); }
    const shots = report.shots as Array<Record<string, unknown>>;
    for (const h of headings) {
      await page.evaluate(`window.acDebug.setPlayerYaw(${acHeadingToYaw((-h * Math.PI) / 180)})`);
      await page.waitForTimeout(3000);
      for (let attempt = 1; attempt <= 3; attempt++) {
      const hgate = await waitForNoOtherPlayers(page, OTHERS_JS, { maxMs: 60000 });
      if (!hgate.clear) { exit = 3; throw new Error(`h${h}: another player stayed in the scene for 60 s (attempt ${attempt})`); }
      const fxBefore = await page.evaluate(FX_JS) as FxState | null;
      const png: Record<string, PNG> = {};
      const books: Record<string, { before: FoliageBooks | null; after: FoliageBooks | null; effect: boolean }> = {};
      for (const side of ['off', 'on', 'off2'] as const) {
        const effect = await page.evaluate(SET_JS(side === 'on')) as boolean; // off2 is a second shot of the OFF side: the noise control
        await page.waitForTimeout(6000); // the coverage mips are built at 4 ms a frame: give a tree-heavy view time to finish
        const before = await page.evaluate(BOOKS_JS) as FoliageBooks | null;
        await page.screenshot({ path: join(out, `h${h}-${side}.png`) });
        await page.waitForTimeout(500);
        const after = await page.evaluate(BOOKS_JS) as FoliageBooks | null;
        books[side] = { before, after, effect };
        png[side] = PNG.sync.read((await import('node:fs')).readFileSync(join(out, `h${h}-${side}.png`)));
        log(`[foliage] h${h} ${side}: effect=${String(effect)} books=${JSON.stringify(after)}`);
      }
      // The control: pixels that moved between the two OFF shots (the idle player, water, wind) are not the effect; read the difference only where the control is still.
      const still = noiseMask(png.off!, png.off2!);
      const stillShare = still.reduce((n, v) => n + (v === 0 ? 1 : 0), 0) / still.length;
      const fxAfter = await page.evaluate(FX_JS) as FxState | null;
      const fxStill = sameFx(fxBefore, fxAfter);
      const othersAfter = await page.evaluate(OTHERS_JS) as { count: number; nearest: number | null } | null;
      if (!fxStill || othersAfter === null || othersAfter.count !== 0) {
        log(`[foliage] h${h} attempt ${attempt}: dirty (script player books ${JSON.stringify(fxBefore)} -> ${JSON.stringify(fxAfter)}, other players after: ${JSON.stringify(othersAfter)}); ${attempt < 3 ? 'retaking the heading' : 'out of attempts: untrusted'}`);
        if (attempt < 3) continue;
        exit = exit || 3;
      }
      const win = densestWindow(png.off!, png.on!, 160, 120, 8, still);
      writeFileSync(join(out, `h${h}-crop-off.png`), PNG.sync.write(crop2x(png.off!, win.x, win.y, 160, 120)));
      writeFileSync(join(out, `h${h}-crop-on.png`), PNG.sync.write(crop2x(png.on!, win.x, win.y, 160, 120)));
      const share = differingShare(png.off!, png.on!, 8), controlShare = differingShare(png.off!, png.off2!);
      const onRan = books.on!.after !== null && books.off!.after !== null && books.on!.after.a2cLists > books.on!.before!.a2cLists && books.on!.after.lastSamples >= 2;
      const offFrozen = books.off!.after !== null && books.off!.after.a2cLists === books.off!.before!.a2cLists;
      shots.push({ heading: h, attempt, otherPlayersAfter: othersAfter, fxStill, fxBefore, fxAfter, crop: win, differingSharePct: r2(share * 100), controlOffVsOff2Pct: r2(controlShare * 100), stillSharePct: r2(stillShare * 100), onRan, offFrozen, books });
      log(`[foliage] h${h}: crop window ${JSON.stringify(win)}, ${(share * 100).toFixed(3)}% of ALL pixels differ on vs off (the crop is the window where the off-vs-off control is still; off vs off2 control: ${(controlShare * 100).toFixed(3)}% of all pixels, ${(stillShare * 100).toFixed(1)}% still), onRan=${String(onRan)} offFrozen=${String(offFrozen)}`);
      if (!onRan || !offFrozen) exit = 4;
      break;
      }
    }
    // the cost: interleaved off/on rounds (the other-players count is read at both ends: a swirl would add particle cost to whichever side it fell on)
    const othersCostBefore = await page.evaluate(OTHERS_JS);
    const side = { off: { cpu: [] as number[], total: [] as number[] }, on: { cpu: [] as number[], total: [] as number[] } };
    for (let r = 0; r < reps; r++) {
      for (const s of (r % 2 === 0 ? ['off', 'on'] : ['on', 'off']) as Array<'off' | 'on'>) {
        await page.evaluate(SET_JS(s === 'on'));
        await page.waitForTimeout(1500);
        const got = await page.evaluate(SAMPLE_JS(secs * 1000)) as { dts: number[]; cpu: number[] };
        side[s].cpu.push(...got.cpu); side[s].total.push(...got.dts);
      }
    }
    const sum = (s: 'off' | 'on') => {
      const cpu = side[s].cpu, total = side[s].total, sync = total.map((t, i) => t - (cpu[i] ?? 0));
      return { frames: total.length, cpuMedian: r2(median(cpu)), cpuP95: r2(p95(cpu)), totalMedian: r2(median(total)), totalP95: r2(p95(total)), syncProxyMedian: r2(median(sync)), syncProxyP95: r2(p95(sync)) };
    };
    report.costOtherPlayers = { before: othersCostBefore, after: await page.evaluate(OTHERS_JS) };
    report.cost = { reps, secs, off: sum('off'), on: sum('on'), note: 'CPU = acgl2 cull + submit ms per frame; total = rAF interval (vsync-bound: a floor); sync proxy = total - CPU, a GPU proxy, not a GPU time' };
    log(`[foliage] COST ${JSON.stringify(report.cost)}`);
    await page.evaluate(SET_JS(true));
    writeFileSync(join(out, 'foliage.json'), JSON.stringify(report, null, 1));
  };
  try { await deps.runLive(async () => { await run(); return exit; }); } catch (e) { log(`[foliage] FAILED ${redactAll((e as Error).message).slice(0, 400)}`); exit = exit || 3; } finally { await deps.closeOwnPages(); writeFileSync(join(out, 'foliage.json'), JSON.stringify(report, null, 1)); }
  console.log(`FOLIAGE_LIVE dir=${out} exit=${exit}`);
  return exit;
}

if (process.argv[1] && /acgl2-foliage-live\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[foliage] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
