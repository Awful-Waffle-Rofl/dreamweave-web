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
      await page.waitForTimeout(8000); // the world feed streams its blocks in over frames
      const cap = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null; lit: number };
      const url = cap.url;
      const reading = await page.evaluate(READ_JS) as { enabled: boolean | null; info: { objects?: { drawn?: number } } | null; stats: { draws?: number } | null };
      const hasPng = typeof url === 'string' && url.startsWith('data:image/png;base64,');
      if (hasPng) writeFileSync(join(dir, 'boot.png'), Buffer.from((url as string).slice(22), 'base64'));
      // The cloud detail the sky pass drew with this frame: `active` is what SkyCloudAdopter.frame set on `taken` (C4-cl: the skyClouds record it mirrors).
      const clouds = await page.evaluate(`(() => { const i = window.__ac.acgl2.debugInstance && window.__ac.acgl2.debugInstance(); const c = i && i.sky && i.sky.cloud; return c ? { taken: c.active === true, hasNoise: c.hasNoise === true, uploads: c.uploads, strength: c.state[1], drift: [c.state[2], c.state[3]] } : null; })()`) as { taken: boolean } | null;
      // The horizon ring acgl2 drew with this frame (C4-hz): `active` is what HorizonAdopter.frame set (the horizon record it mirrors), the stats are acgl2's own, and `gfx` is what the gfx `horizon` feature reported.
      const horizon = await page.evaluate(`(() => { const i = window.__ac.acgl2.debugInstance && window.__ac.acgl2.debugInstance(); const h = i && i.horizon; const g = window.__ac.gfxDebug && window.__ac.gfxDebug.info ? window.__ac.gfxDebug.info() : null; const r = g && g.horizon ? { reason: g.horizon.reason, sectors: g.horizon.sectors, tris: g.horizon.tris, ringOuterM: g.horizon.ringOuterM } : null; return h ? { active: h.active === true, stats: h.stats, gfx: r } : null; })()`) as { active: boolean; stats: { sectors: number; triangles: number; drawnTriangles: number; culledSectors: number }; gfx: { reason: string; sectors: number } | null } | null;
      const drawn = reading.info?.objects?.drawn ?? null;
      const draws = reading.stats?.draws ?? 0;
      const cloudsOk = !presetEffects(scenario.preset).clouds || clouds?.taken === true; // a preset that turns the clouds effect on (High, and Medium and Low) must have its skyClouds record taken by the sky pass
      const horizonOk = !presetEffects(scenario.preset).horizon || (horizon?.active === true && horizon.stats.sectors > 0); // a preset that turns the horizon effect on (Medium and High) must have its ring taken and drawn by acgl2
      const ok = built && reading.enabled === true && draws > 0 && hasPng && cloudsOk && horizonOk;
      const out = { scenario: scenarioName, clouds, horizon, built, enabled: reading.enabled, draws, objectsDrawn: drawn, png: hasPng, litFraction: cap.lit, ok, info: reading.info };
      writeFileSync(join(dir, 'boot-check.json'), JSON.stringify(out, null, 2) + '\n');
      log(`[boot-check] acgl2 drew ${draws} draws, ${drawn ?? 'n/a'} objects; built=${built} enabled=${reading.enabled} png=${hasPng} clouds=${clouds ? (clouds.taken ? 'taken' : 'off') : 'n/a'} horizon=${horizon ? (horizon.active ? 'drawn' : 'off') + `(${horizon.stats.sectors} sectors, ${horizon.stats.drawnTriangles}/${horizon.stats.triangles} tris, ${horizon.stats.culledSectors} culled, gfx ${horizon.gfx?.reason ?? 'n/a'})` : 'n/a'} -> ${ok ? 'OK' : 'NOT OK'}`);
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
