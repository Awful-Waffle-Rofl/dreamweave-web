/**
 * acgl2-multipass-alpha-live: the live screenshot check of the `multiPassAlpha` effect (retail's Multiple Pass Alpha option): ONE login, the same pose, the effect OFF, ON and OFF again
 * (the noise control), on the High preset, at tree-heavy views. A screenshot check, not a measurement: the paired frame cost comes from tools/gfx-ab.ts (`--effects multiPassAlpha`).
 *
 *   sim submit --class batch --no-page --budget 40m --source commit:<sha> --repo dreamweave-web --label mpa-shots --pull runs-acgl2 -- \
 *     bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-multipass-alpha-live.ts --out runs-acgl2/multipass-alpha
 *
 * Cases (`--cases a,b`; default all) are perf-lab scenarios (pose, camera, pins): the forest of landblock 0x34DA facing north, east and west, and the Holtburg views the other scenes already pin.
 * Per case it takes a full-frame PNG in five arms: OFF, ON, OFF2 (High as shipped, the foliage effect on) and RETAIL-OFF, RETAIL-ON (foliage off, so the pair is exactly retail's option off and on);
 * a side-by-side crop OFF | ON | OFF2 (and one for the retail pair) around the densest cluster of STABLE differences, and the share of pixels that differ ON vs OFF and, as the noise control,
 * OFF vs OFF2. `acgl2.multiPassAlphaStats` is cumulative, so each arm records the DELTA (read once its switch has settled) of its `lists` (world lists drawn with the blended clip table) and `depthPasses` (the depth-only redraws
 * of the clip rows): an OFF arm must show 0 and 0, an ON arm above 0 and above 0, else exit 3. Never reads or logs `location.search`.
 *
 * `--sun-tods 0.78` (comma list; with `--sun-only` it skips the five arms) adds the sun-behind-canopy views: at each time of day the god rays and the sun glare are on, the camera is aimed from the
 * live sun disc (the godrays tool's `horizon` and `sun-low` views), and ONE page task renders multiPassAlpha OFF, ON, OFF. The canopy must still hide the sun with the effect on: the rays and the
 * glare must not show through it. Files `<case>-sun<tod>-<view>-{off,on,off2}.png`; the JSON carries the share of stable pixels that differ and the mean brightness gain ON over OFF.
 *
 * Exit 0 every shot taken, 3 the page did not load / no acgl2 contract / a teleport did not arrive / the ON arm did not draw the blended table, 2 usage. The exit code is not the verdict on the
 * look (the owner reads the pictures; the numbers are in multipass-alpha-live.json).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import { LIVE_VIEWPORT, ablateGameUrl, defaultDeps } from './perf-ablate.ts';
import type { PerfScenario } from './lib/perf-scenario.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { HIDE_SKY_PARTICLES_JS, pinWorldLook } from './lib/acgl2-verify-run.ts';
import { differingShare, r2, waitForQuietFx } from './lib/foliage-live-lib.ts';
import { stableDiff, tripleCrop } from './acgl2-soft-glow-live.ts';
import { SUN_ANGLES_JS, diffShare, meanGain, stableMask, viewsFor } from './acgl2-live-godrays.ts';
import { AIM_CAMERA_JS } from './lib/gfx-ab-lib.ts';

export interface MpaCase { name: string; scene: string; settleMs: number }
export const CASES: readonly MpaCase[] = [
  { name: 'holtburg-field', scene: 'grass-holtburg-field', settleMs: 6000 },
  { name: 'holtburg-away', scene: 'holtburg-away', settleMs: 6000 },
  { name: 'forest-w', scene: 'forest-34da-w', settleMs: 6000 },
  { name: 'forest-n', scene: 'forest-34da-n', settleMs: 6000 },
  { name: 'forest-e', scene: 'forest-34da-e', settleMs: 6000 },
  { name: 'holtburg-town', scene: 'holtburg-town-view', settleMs: 6000 },
];

/**
 * Set the effect (everything else as the High preset has it) and read back what is in force. `foliage` false is the retail-look pair: no alpha-to-coverage edge, no coverage mips, so the two
 * arms are exactly retail's option off and on (the High pair keeps the foliage effect on, which already softens the cut-out edge).
 */
const SET_JS = (on: boolean, foliage = true): string => `(() => { const g = window.__ac.gfx; g.setEffects({ multiPassAlpha: ${on}, foliage: ${foliage}, smoothAlphaTest: false }, { persist: false }); const s = g.get(); return { preset: s.active, multiPassAlpha: s.effects.multiPassAlpha, foliage: s.effects.foliage }; })()`;
/** Hide every element but the world canvas (gfx-ab's trick), so the shots are the world and not the HUD over it. */
const HIDE_HUD_JS = `(() => {
  const c = window.__ac && window.__ac.sceneManager && window.__ac.sceneManager.renderer && window.__ac.sceneManager.renderer.domElement;
  if (!c) return false;
  c.classList.add('dw-mpa-world');
  let st = document.getElementById('dw-mpa-hide');
  if (!st) { st = document.createElement('style'); st.id = 'dw-mpa-hide'; document.head.appendChild(st); }
  st.textContent = 'body *{visibility:hidden !important} canvas.dw-mpa-world{visibility:visible !important}';
  return true;
})()`;
const PRESET_JS = `(() => { const g = window.__ac.gfx; g.setPreset('high', { persist: false, clearOverrides: true }); const s = g.get(); return { preset: s.active, multiPassAlpha: s.effects.multiPassAlpha }; })()`;
const STATS_JS = `(() => { const a = window.__ac && window.__ac.acgl2; const g = a && typeof a.debugInstance === 'function' ? a.debugInstance() : null; return g && g.multiPassAlphaStats ? JSON.parse(JSON.stringify({ stats: g.multiPassAlphaStats, options: g.options })) : null; })()`;

/** The cumulative counter `k` of a STATS_JS answer (-1 when the page answered nothing, which then fails the arm's check). */
const counter = (a: unknown, k: string): number => ((a as { stats?: Record<string, number> } | null)?.stats?.[k] ?? -1);

/**
 * The sun-behind-canopy view: three renders in ONE page task along `look` (the camera put back after) with the god rays AND the sun glare on (High has both): multiPassAlpha OFF, ON, OFF again. With the
 * effect on the canopy must still hide the sun (the world depth buffer keeps it: the depth-only redraw of the clip rows), so the rays and the glare must not show through it.
 */
const SUN_TRIPLE_JS = (look: { az: number; alt: number; hfov: number }): string => `(() => {
  ${AIM_CAMERA_JS}
  const ac = window.__ac, sm = ac.sceneManager, gl = sm.renderer.getContext(), g = ac.gfx;
  const unaim = aimCamera(${JSON.stringify(look)}, gl.drawingBufferWidth, gl.drawingBufferHeight, sm);
  try {
    g.setEffects({ godRays: true, sunGlare: true, foliage: true }, { persist: false });
    const e = g.get().effects;
    if (!e.godRays || !e.sunGlare) throw new Error('godRays / sunGlare did not switch on');
    const grab = (on) => { g.setEffects({ multiPassAlpha: on }, { persist: false }); if (g.get().effects.multiPassAlpha !== on) throw new Error('the multiPassAlpha switch did not take'); sm.render(); sm.render(); return sm.renderer.domElement.toDataURL('image/png'); };
    const st = () => { try { return JSON.parse(JSON.stringify(ac.acgl2.debugInstance().multiPassAlphaStats)); } catch (x) { return null; } };
    const off1 = grab(false);
    const s0 = st();
    const on = grab(true);
    const s1 = st();
    let rays = null; try { rays = ac.gfxDebug.info().godRays; } catch (x) { rays = { error: String(x) }; }
    const off2 = grab(false);
    return { off1, on, off2, rays, onDelta: s0 && s1 ? { lists: s1.lists - s0.lists, depthPasses: s1.depthPasses - s0.depthPasses } : null, effects: { godRays: e.godRays, sunGlare: e.sunGlare } };
  } finally { unaim(); }
})()`;

async function main(argv: string[]): Promise<number> {
  const flag = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--') ? argv[i + 1]! : d; };
  const log = (s: string): void => { console.error(redactAll(s)); };
  const want = flag('cases', CASES.map((c) => c.name).join(',')).split(',').map((s) => s.trim()).filter(Boolean);
  const cases = CASES.filter((c) => want.includes(c.name));
  if (!cases.length || cases.length !== want.length) { log(`[mpa] --cases is a list of ${CASES.map((c) => c.name).join(', ')}, got '${want.join(',').slice(0, 60)}'`); return 2; }
  const out = resolve(flag('out', 'runs-acgl2/multipass-alpha'));
  const sunTods = flag('sun-tods', '').split(',').map((x) => x.trim()).filter(Boolean).map(Number);
  if (sunTods.some((t) => !(t >= 0 && t <= 1))) { log('[mpa] --sun-tods is a list of numbers in 0..1'); return 2; }
  const doArms = !argv.includes('--sun-only');
  const base = process.env.AC_BASE;
  if (!base) { log('[mpa] AC_BASE is not set: run this through tools/acgl2-live-twin.sh'); return 2; }
  if (!process.env.AC_ACCOUNT) { log('[mpa] AC_ACCOUNT is not set (the sim job gives it)'); return 2; }
  const deps = defaultDeps(log, { argv, attended: false });
  mkdirSync(out, { recursive: true });
  const loaded = new Map<string, PerfScenario>();
  try { for (const c of cases) loaded.set(c.name, deps.loadScenario(c.scene)); } catch (e) { log(`[mpa] ${(e as Error).message}`); return 2; }
  const report: Record<string, unknown> = { cases: cases.map((c) => c.name), shots: [] as unknown[] };
  let exit = 0;
  const env: NodeJS.ProcessEnv = { ...process.env, AC_BASE: base };
  delete env.AC_URL;
  const first = loaded.get(cases[0]!.name)!;
  const url = await ablateGameUrl(first.pins, env, argv);
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'mpa', needsStaff: true, timing: true, viewport: LIVE_VIEWPORT, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
  const bp = { ...pp, front: async () => undefined, close: async () => undefined };
  const run = async (): Promise<void> => {
    const shots = report.shots as Array<Record<string, unknown>>;
    let firstCase = true;
    const sunShots: Array<Record<string, unknown>> = [];
    report.sunShots = sunShots;
    for (const c of cases) {
      const b = loaded.get(c.name)!;
      const went = await deps.goto(pp, { ...b, name: `mpa-${c.name}`, measure: { ...b.measure, settleMs: 5000 } });
      if (!went.arrived) throw new Error(`${c.name}: the teleport did not arrive`);
      if (!(await page.evaluate(`!!(window.acDebug && window.acDebug.acgl2Info && window.__ac && window.__ac.gfx && window.__ac.acgl2)`))) throw new Error('no acgl2 contract on the page');
      if (firstCase) { report.loginFxWait = await waitForQuietFx(page); firstCase = false; }
      report.preset = await page.evaluate(PRESET_JS);
      await pinWorldLook(bp, 2500, { timeOfDay: b.pins.timeOfDay, dayGroup: b.pins.dayGroup });
      await page.evaluate(HIDE_SKY_PARTICLES_JS);
      report.hudHidden = await page.evaluate(HIDE_HUD_JS);
      await page.waitForTimeout(c.settleMs);
      if (doArms) {
      const png: Record<string, PNG> = {}, stats: Record<string, unknown> = {}, inForce: Record<string, unknown> = {};
      // `multiPassAlphaStats` is cumulative for the page's life, so each arm's check reads the counters BEFORE the arm's switch and AFTER its shot and judges the delta: an OFF arm must draw no blended
      // list and no depth pass, an ON arm both.
      const delta: Record<string, { lists: number; depthPasses: number }> = {};
      for (const [arm, on, foliage] of [['off', false, true], ['on', true, true], ['off2', false, true], ['retail-off', false, false], ['retail-on', true, false]] as const) {
        inForce[arm] = await page.evaluate(SET_JS(on, foliage));
        await page.waitForTimeout(600); // the switch reaches the frame hook a frame or two later: frames drawn with the PREVIOUS arm's state must not count against this arm
        const before = await page.evaluate(STATS_JS);
        await page.waitForTimeout(1900);
        const file = join(out, `${c.name}-${arm}.png`);
        await page.screenshot({ path: file });
        stats[arm] = await page.evaluate(STATS_JS);
        delta[arm] = { lists: counter(stats[arm], 'lists') - counter(before, 'lists'), depthPasses: counter(stats[arm], 'depthPasses') - counter(before, 'depthPasses') };
        png[arm] = PNG.sync.read(readFileSync(file));
        const wantOn = on;
        if (wantOn ? delta[arm]!.lists <= 0 || delta[arm]!.depthPasses <= 0 : delta[arm]!.lists !== 0 || delta[arm]!.depthPasses !== 0) {
          log(`[mpa] ${c.name}: arm ${arm} (multiPassAlpha ${on}) drew ${delta[arm]!.lists} blended lists and ${delta[arm]!.depthPasses} depth passes`); exit = exit || 3;
        }
      }
      const share = differingShare(png.off!, png.on!, 8), control = differingShare(png.off!, png.off2!, 8);
      const box = stableDiff(png.off!, png.on!, png.off2!, 360, 260);
      if (box) writeFileSync(join(out, `${c.name}-crop-off-on-off2.png`), PNG.sync.write(tripleCrop(png.off!, png.on!, png.off2!, box.x, box.y, 360, 260)));
      // The retail-look pair (foliage off in both arms): the crop is OFF | ON | OFF again at the box where those two differ most (the same pixels the High pair is cropped at when they overlap).
      const rShare = differingShare(png['retail-off']!, png['retail-on']!, 8);
      const rBox = stableDiff(png['retail-off']!, png['retail-on']!, png['retail-off']!, 360, 260);
      if (rBox) writeFileSync(join(out, `${c.name}-retail-crop-off-on.png`), PNG.sync.write(tripleCrop(png['retail-off']!, png['retail-on']!, png['retail-off']!, rBox.x, rBox.y, 360, 260)));
      shots.push({ case: c.name, scene: c.scene, differs: box !== null, differingSharePct: r2(share * 100), controlOffVsOff2Pct: r2(control * 100), box, retailDifferingSharePct: r2(rShare * 100), retailBox: rBox, inForce, multiPassAlphaStats: stats, perArmDelta: delta });
      log(`[mpa] ${c.name}: ${(share * 100).toFixed(3)}% differ ON vs OFF (control ${(control * 100).toFixed(3)}%), per-arm delta ${JSON.stringify(delta)}`);
      }
      // The sun-behind-canopy views (`--sun-tods`): the god rays and the sun glare on, the camera aimed from the live sun disc (the godrays tool's views), multiPassAlpha OFF / ON / OFF.
      for (const tod of sunTods) {
        await pinWorldLook(bp, 2500, { timeOfDay: tod, dayGroup: tod >= 0.7 && tod <= 0.92 ? 'Clear' : b.pins.dayGroup });
        await page.waitForTimeout(3000);
        const sun = await page.evaluate(SUN_ANGLES_JS) as { shown: boolean; az: number; alt: number } | null;
        if (sun === null || !sun.shown) { log(`[mpa] ${c.name} tod ${tod}: no shown sun (${JSON.stringify(sun)})`); continue; }
        for (const v of viewsFor(sun.az, sun.alt, true).filter((x) => x.name === 'horizon' || x.name === 'sun-low')) {
          const r = await page.evaluate(SUN_TRIPLE_JS(v.look)) as { off1: string; on: string; off2: string; rays: unknown; onDelta: { lists: number; depthPasses: number } | null; effects: unknown };
          const tag = `${c.name}-sun${String(tod).replace('.', '_')}-${v.name}`;
          const dec = (u: string): Buffer => Buffer.from(u.slice(u.indexOf(',') + 1), 'base64');
          writeFileSync(join(out, `${tag}-off.png`), dec(r.off1)); writeFileSync(join(out, `${tag}-on.png`), dec(r.on)); writeFileSync(join(out, `${tag}-off2.png`), dec(r.off2));
          const pOff = PNG.sync.read(dec(r.off1)), pOn = PNG.sync.read(dec(r.on)), pOff2 = PNG.sync.read(dec(r.off2));
          const mask = stableMask(pOff, pOff2, 2);
          const d = diffShare(pOn, pOff, 2, mask), gain = meanGain(pOn, pOff, mask);
          const ok = r.onDelta !== null && r.onDelta.lists > 0 && r.onDelta.depthPasses > 0;
          if (!ok) exit = exit || 3;
          sunShots.push({ tag, case: c.name, tod, view: v.name, sun, look: v.look, rays: r.rays, effects: r.effects, onDelta: r.onDelta, differingSharePct: d.pct, meanGain255: gain });
          log(`[mpa] ${tag}: sun ${JSON.stringify(sun)}, ON vs OFF ${d.pct}% of the stable pixels differ, mean gain ${gain}/255, rays ${JSON.stringify(r.rays)}, ON delta ${JSON.stringify(r.onDelta)}`);
        }
      }
      await page.evaluate(SET_JS(false, true));
    }
  };
  try { await deps.runLive(async () => { await run(); return exit; }); } catch (e) { log(`[mpa] FAILED ${redactAll((e as Error).message).slice(0, 400)}`); exit = exit || 3; } finally { await deps.closeOwnPages(); writeFileSync(join(out, 'multipass-alpha-live.json'), JSON.stringify(report, null, 2)); }
  console.log(`MULTIPASS_ALPHA_LIVE dir=${out} exit=${exit}`);
  return exit;
}

if (process.argv[1] && /acgl2-multipass-alpha-live\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[mpa] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
