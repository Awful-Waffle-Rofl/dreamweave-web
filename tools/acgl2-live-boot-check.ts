/**
 * acgl2-live-boot-check: the live "the default page draws with acgl2" check (debug build). It boots a scenario with NO switch and no URL knob (acgl2 is the only renderer),
 * waits for the world model to be built and fed, captures one frame as a PNG and reads what the page says. It never flips acgl2 off: there is no three.js path to compare against.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-boot-check.ts --scenario eastham-square-classic --label c0-live --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/boot-check.json` and `boot.png`. The verdict is `ok`: acgl2 enabled and built, the instance healthy, and the frame drew objects
 * (`stats.draws` > 0). Exit 0 when ok (and, when the scenario preset turns the clouds effect on, the sky pass took the skyClouds record), 4 when not, 3 when the page did not load or has no acgl2 contract. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS, READ_JS } from './lib/acgl2-live-read.ts';


export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square-classic'), label = flag('label', 'acgl2-boot-check');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000'));
  // --sweep N is checked here, before any browser or session opens: a bad value exits 2 without a run (it is used after the capture, below).
  const sweepIx = argv.indexOf('--sweep');
  const sweepN = sweepIx >= 0 ? Math.floor(Number(argv[sweepIx + 1])) : 0;
  if (sweepIx >= 0 && !(Number.isFinite(sweepN) && sweepN >= 1 && sweepN <= 16)) { log('[boot-check] --sweep wants 1..16'); return 2; }
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[boot-check] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.acgl2Info === 'function' && window.__ac && window.__ac.acgl2)`);
      if (!has) { log('[boot-check] the page has no acgl2 contract (a player build, or acgl2 did not install)'); return 3; }
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
        if (!built) await page.waitForTimeout(1000);
      }
      // --gfx-switch name=0|1: a gfx debug switch set before the capture (e.g. clearNights=0 for the retail-cover night A/B of C4-vl); reported in boot-check.json.
      const switches = argv.flatMap((x, i) => (x === '--gfx-switch' && argv[i + 1] ? [argv[i + 1]!] : []));
      const switchResults: Record<string, boolean> = {};
      for (const sw of switches) {
        const m = /^([A-Za-z0-9_]+)=([01])$/.exec(sw);
        if (!m) { log(`[boot-check] --gfx-switch wants name=0|1, got ${sw}`); return 2; }
        switchResults[sw] = await page.evaluate(`!!(window.__ac.gfxDebug && window.__ac.gfxDebug.set(${JSON.stringify(m[1])}, ${m[2] === '1'}))`) as boolean;
      }
      // --absolute-day N: pin skybox.currentAbsoluteDay (the night number clear nights hash; 1000 is a clear night, 1002 partly, 1008 dense), as pinWorldLook does for the milestone comparison.
      const dayIx = argv.indexOf('--absolute-day');
      if (dayIx >= 0) {
        const day = Number(argv[dayIx + 1]);
        if (!Number.isInteger(day) || day < 0) { log('[boot-check] --absolute-day wants a whole number'); return 2; }
        await page.evaluate(`(() => { const k = window.__ac && window.__ac.skybox; if (k) Object.defineProperty(k, 'currentAbsoluteDay', { get() { return ${day}; }, configurable: true }); })()`);
      }
      // --day-group <name|index>: pin the sky's day group (the night scenario's own group carries weather, which clear nights leaves retail; a clear-night look wants a weather-free group such as Sunny).
      const groupIx = argv.indexOf('--day-group');
      if (groupIx >= 0) {
        const g = argv[groupIx + 1] ?? '';
        if (!/^[A-Za-z0-9_ -]+$/.test(g)) { log('[boot-check] --day-group wants a day group name or index'); return 2; }
        await page.evaluate(`window.acDebug.pinDayGroup(${/^\d+$/.test(g) ? g : `'${g}'`})`);
      }
      // --time-of-day <0..1>: freeze the clock (0 = midnight, 0.5 = noon; the moons show from about 0.0 to 0.23, the sun by day). Frozen twice, the first call arms the pin (the way tools/lib/acgl2-verify-run.ts pins it).
      const todIx = argv.indexOf('--time-of-day');
      if (todIx >= 0) {
        const tod = Number(argv[todIx + 1]);
        if (!Number.isFinite(tod) || tod < 0 || tod > 1) { log('[boot-check] --time-of-day wants 0..1'); return 2; }
        await page.evaluate(`window.acDebug.freezeTimeOfDay(${tod})`);
        await page.waitForTimeout(2500);
        await page.evaluate(`window.acDebug.freezeTimeOfDay(${tod})`);
      }
      // --yaw <rad>: the camera yaw (the milestone comparison's view 0 is yaw 0).
      const yawIx = argv.indexOf('--yaw');
      if (yawIx >= 0) {
        const yaw = Number(argv[yawIx + 1]);
        if (!Number.isFinite(yaw)) { log('[boot-check] --yaw wants a number (radians)'); return 2; }
        await page.evaluate(`window.acDebug.setPlayerYaw(${yaw})`);
      }
      // --pitch <rad>: the camera pitch (+ = up), to put the moons and the sun in frame.
      const pitchIx = argv.indexOf('--pitch');
      if (pitchIx >= 0) {
        const pitch = Number(argv[pitchIx + 1]);
        if (!Number.isFinite(pitch)) { log('[boot-check] --pitch wants a number (radians)'); return 2; }
        await page.evaluate(`window.acDebug.setCameraPitch(${pitch})`);
      }
      await page.waitForTimeout(8000); // the world feed streams its blocks in over frames
      // --hide gradient,veil,cloud,detail: a probe, not a feature. Each named acgl2 sky target reports `active` false whatever its adopter writes, so the capture shows the sky without that layer.
      const hideIx = argv.indexOf('--hide');
      if (hideIx >= 0) {
        const names = (argv[hideIx + 1] ?? '').split(',').filter(Boolean);
        if (!names.every((n) => ['gradient', 'veil', 'cloud', 'detail'].includes(n))) { log('[boot-check] --hide takes gradient, veil, cloud, detail'); return 2; }
        await page.evaluate(`(() => { const i = window.__ac.acgl2.debugInstance(); const t = { gradient: i.skyGradient, veil: i.sky && i.sky.veil, cloud: i.sky && i.sky.cloud, detail: i.sky && i.sky.detail }; for (const n of ${JSON.stringify(names)}) { const o = t[n]; if (o) Object.defineProperty(o, 'active', { get() { return false; }, set() {}, configurable: true }); } return true; })()`);
        await page.waitForTimeout(1500);
      }
      const cap = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null; lit: number };
      const url = cap.url;
      const reading = await page.evaluate(READ_JS) as { enabled: boolean | null; info: { objects?: { drawn?: number } } | null; stats: { draws?: number } | null };
      const hasPng = typeof url === 'string' && url.startsWith('data:image/png;base64,');
      if (hasPng) writeFileSync(join(dir, 'boot.png'), Buffer.from((url as string).slice(22), 'base64'));
      // The cloud detail the sky pass drew with this frame: `active` is what SkyCloudAdopter.frame set on `taken` (C4-cl: the skyClouds record it mirrors).
      const clouds = await page.evaluate(`(() => { const i = window.__ac.acgl2.debugInstance && window.__ac.acgl2.debugInstance(); const c = i && i.sky && i.sky.cloud; return c ? { taken: c.active === true, hasNoise: c.hasNoise === true, uploads: c.uploads, strength: c.state[1], drift: [c.state[2], c.state[3]] } : null; })()`) as { taken: boolean } | null;
      // The sky layer state of this frame (C4-vl): the Veil acgl2 draws at the dome's place, clear nights' cloud factor, and what the gfx `sky` and `clearnights` features reported.
      const sky = await page.evaluate(`(() => { const g = window.__ac.gfxDebug && window.__ac.gfxDebug.info ? window.__ac.gfxDebug.info() : null; return g && g.sky ? { veilOn: g.sky.on === true, skyReason: g.sky.lastReason, stars: g.sky.stars, dataVersion: g.sky.dataVersion, clearNights: g.clearNights ? { switch: g.clearNights.switch, reason: g.clearNights.lastReason, night: g.clearNights.night, cover: g.clearNights.cover, scale: g.clearNights.scale } : null } : null; })()`) as { veilOn: boolean; skyReason: string; clearNights: { scale: number; reason: string } | null } | null;
      // The horizon ring acgl2 drew with this frame (C4-hz): `active` is what HorizonAdopter.frame set (the horizon record it mirrors), the stats are acgl2's own, and `gfx` is what the gfx `horizon` feature reported.
      const horizon = await page.evaluate(`(() => { const i = window.__ac.acgl2.debugInstance && window.__ac.acgl2.debugInstance(); const h = i && i.horizon; const g = window.__ac.gfxDebug && window.__ac.gfxDebug.info ? window.__ac.gfxDebug.info() : null; const r = g && g.horizon ? { reason: g.horizon.reason, sectors: g.horizon.sectors, tris: g.horizon.tris, ringOuterM: g.horizon.ringOuterM } : null; return h ? { active: h.active === true, stats: h.stats, gfx: r } : null; })()`) as { active: boolean; stats: { sectors: number; triangles: number; drawnTriangles: number; culledSectors: number }; gfx: { reason: string; sectors: number } | null } | null;
      // The sky detail acgl2 drew with this frame (C4-sd): `active`/`dome` are what SkyDetailAdopter.frame set (the skyDetail record it mirrors), `gfx` is what the gfx `skydetail` feature reports (the sky objects it found and its bakes).
      const skyDetail = await page.evaluate(`(() => { const i = window.__ac.acgl2.debugInstance && window.__ac.acgl2.debugInstance(); const d = i && i.sky && i.sky.detail; const g = window.__ac.gfxDebug && window.__ac.gfxDebug.info ? window.__ac.gfxDebug.info() : null; const f = g && g.skydetail ? g.skydetail : null; return d ? { active: d.active === true, dome: !!(i.sky.dome && i.sky.dome.active), gfx: f ? { wanted: f.wanted === true, reason: f.lastReason, domes: f.domes, moons: f.moons, suns: f.suns, bakes: Array.isArray(f.bakes) ? f.bakes.map((b) => b.gfxId + ':' + b.state) : [] } : null } : null; })()`) as { active: boolean; dome: boolean; gfx: { wanted: boolean; reason: string; domes: number; moons: number; suns: number; bakes: string[] } | null } | null;
      // The sun-shadow state of this frame (D1b): the gfx `shadows` report (the host's gate and fit; acgl2 draws the map from the fit, three has no shadow pass). `fitted` is whether the host fitted the near cascade this frame.
      const shadows = await page.evaluate(`(() => { const g = window.__ac.gfxDebug && window.__ac.gfxDebug.info ? window.__ac.gfxDebug.info() : null; const s = g && g.shadows; return s ? { active: s.active === true, strength: s.strength, fitted: s.fitted, indoorSkip: s.indoorSkip === true, indoorSkipped: s.indoorSkipped } : null; })()`) as { active: boolean; strength: number; fitted: boolean } | null;
      const drawn = reading.info?.objects?.drawn ?? null;
      const draws = reading.stats?.draws ?? 0;
      // A sealed interior (a dungeon: `skybox.isSealedInterior`) draws no sky and no horizon ring, so neither is required there; both reports stay in the JSON and the log line.
      const sealed = await page.evaluate(`!!(window.__ac.skybox && window.__ac.skybox.isSealedInterior)`) as boolean;
      const cloudsOk = sealed || !presetEffects(scenario.preset).clouds || clouds?.taken === true; // a preset that turns the clouds effect on (High, and Medium and Low) must have its skyClouds record taken by the sky pass
      const horizonOk = sealed || !presetEffects(scenario.preset).horizon || (horizon?.active === true && horizon.stats.sectors > 0); // a preset that turns the horizon effect on (Medium and High) must have its ring taken and drawn by acgl2
      // A preset that turns the shadows effect on (High) must keep the host's invariant, at any hour and in any cell: the near cascade is fitted exactly when the gate is open (`fitted === active`), and the gate is open only
      // with a sun strength above 0 (it is also shut in a sealed interior and on an indoor-skipped frame, which this check cannot tell from night, so it does not demand `active`). `active` without `fitted` means acgl2 did not take over the
      // shadow this frame: the takeover knob (`acgl2shadow=0`) is off, or the frame was not acgl2's. The report is written to the JSON either way.
      const shadowsWant = presetEffects(scenario.preset).shadows;
      const shadowsOk = !shadowsWant || (shadows !== null && shadows.fitted === shadows.active && (!shadows.active || shadows.strength > 0));
      const shadowsWhy = shadowsOk ? '' : shadows === null ? 'no gfx shadows report' : shadows.active && !shadows.fitted ? 'the gate is open but no near cascade was fitted (takeover knob acgl2shadow=0, or not an acgl2 frame)' : !shadows.active && shadows.fitted ? 'a cascade was fitted with the gate shut' : 'the gate is open with a sun strength of 0';
      // A preset that turns the skydetail effect on (Low and up) must have its record taken by the sky pass outside a sealed interior: `active` is what SkyDetailAdopter.frame set, and the gfx feature must have found
      // sky objects to describe (domes + moons + suns > 0). `--hide detail` reports `active` false, so it fails this (exit 4).
      const skyDetailWant = presetEffects(scenario.preset).skydetail;
      const skyDetailFound = skyDetail?.gfx ? skyDetail.gfx.domes + skyDetail.gfx.moons + skyDetail.gfx.suns : 0;
      const skyDetailOk = sealed || !skyDetailWant || (skyDetail !== null && skyDetail.active === true && skyDetailFound > 0);
      const ok = built && reading.enabled === true && draws > 0 && hasPng && cloudsOk && horizonOk && shadowsOk && skyDetailOk;
      const out = { scenario: scenarioName, sealed, switches: switchResults, clouds, sky, horizon, skyDetail, skyDetailOk, shadows, shadowsOk, built, enabled: reading.enabled, draws, objectsDrawn: drawn, png: hasPng, litFraction: cap.lit, ok, info: reading.info };
      writeFileSync(join(dir, 'boot-check.json'), JSON.stringify(out, null, 2) + '\n');
      log(`[boot-check] acgl2 drew ${draws} draws, ${drawn ?? 'n/a'} objects; built=${built} enabled=${reading.enabled} png=${hasPng} clouds=${clouds ? (clouds.taken ? 'taken' : 'off') : 'n/a'} veil=${sky ? (sky.veilOn ? 'on' : 'off') + '(' + sky.skyReason + ')' : 'n/a'} clearNights=${sky?.clearNights ? sky.clearNights.reason + ' scale=' + sky.clearNights.scale : 'n/a'} horizon=${horizon ? (horizon.active ? 'drawn' : 'off') + `(${horizon.stats.sectors} sectors, ${horizon.stats.drawnTriangles}/${horizon.stats.triangles} tris, ${horizon.stats.culledSectors} culled, gfx ${horizon.gfx?.reason ?? 'n/a'})` : 'n/a'} skydetail=${skyDetail ? (skyDetail.active ? 'taken' : 'off') + `(dome ${skyDetail.dome ? 'on' : 'off'}, ${skyDetail.gfx ? skyDetail.gfx.domes + ' domes ' + skyDetail.gfx.moons + ' moons ' + skyDetail.gfx.suns + ' suns, bakes ' + skyDetail.gfx.bakes.join(',') : 'no gfx report'})` : 'n/a'} -> ${ok ? 'OK' : 'NOT OK'}`);
      log(`[boot-check] sealed=${sealed} shadows=${JSON.stringify(shadows)} shadowsOk=${shadowsOk} skyDetailOk=${skyDetailOk}${shadowsWhy ? ` (${shadowsWhy})` : ''}`);
      // --sweep N: after the main capture, N more captures at yaws 2*pi*k/N (with --pitch, the sky all round), written as sweep-<k>.png next to boot.png. It runs AFTER every state read above, so the report and the verdict are the --yaw view's, not the last sweep yaw's.
      if (sweepIx >= 0) {
        const n = sweepN;
        for (let k = 0; k < n; k++) {
          await page.evaluate(`window.acDebug.setPlayerYaw(${(2 * Math.PI * k) / n})`);
          await page.waitForTimeout(1500);
          const sw = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null };
          if (typeof sw.url === 'string' && sw.url.startsWith('data:image/png;base64,')) writeFileSync(join(dir, `sweep-${k}.png`), Buffer.from(sw.url.slice(22), 'base64'));
        }
      }
      return ok ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-boot-check\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[boot-check] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    process.exit(code);
  });
}
