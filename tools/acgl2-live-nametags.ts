/**
 * acgl2-live-nametags: the live "Nametags draw over objects" check (debug build). It boots a scenario (default: Eastham square), takes a baseline page screenshot, turns on
 * `acDebug.nametagsProbe` (UB's default Nametags settings, no plugin window needed), waits for the 4 Hz chooser and takes a second screenshot. The tags are items in the marker
 * record that acgl2 draws, so the second canvas frame differs by their text. Reads back how many tags the chooser kept and the marker pass's item count.
 * Also the live boot smoke for a main.ts edit: it needs the page to log in, build acgl2 and reach window.__ac.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-nametags.ts --label c6-nt-nametags --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/nametags.json`, `without.png`, `with.png`. Exit 0 when the chooser kept every probe tag, the marker pass queued and DREW items (acgl2Info().markers: queued, items, draws), and the near tag's colour reaches full strength (max R >= 240 among #ffff00 pixels), 4 when not (a scenario with no
 * tagged object in range shows 0 tags: pick another with --scenario), 3 when the page did not load. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS } from './lib/acgl2-live-read.ts';

/** Page task: the canvas as RGBA bytes (a PNG round trip through a 2D canvas, one animation frame after the call). */
const PIXELS_JS = `(async () => {
  const gl = window.__ac.sceneManager.renderer.getContext(), c = gl.canvas;
  await new Promise((r) => requestAnimationFrame(() => r(null)));
  const img = new Image(); img.src = c.toDataURL('image/png'); await img.decode();
  const k = document.createElement('canvas'); k.width = img.width; k.height = img.height;
  const x = k.getContext('2d'); x.drawImage(img, 0, 0);
  return x.getImageData(0, 0, k.width, k.height).data;
})()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square-classic'), label = flag('label', 'acgl2-nametags');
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
      if (!went.arrived) { log(`[nametags] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.acgl2Info === 'function' && typeof window.acDebug.nametagsProbe === 'function' && window.__ac && window.__ac.acgl2)`);
      if (!has) { log('[nametags] the page has no acgl2 contract or no nametagsProbe (a player build, or acgl2 did not install)'); return 3; }
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
        if (!built) await page.waitForTimeout(1000);
      }
      await page.waitForTimeout(6000);
      // The WebGL canvas (the world, with the tags or the beam); the page has no screenshot seam, so DOM overlays are read back as numbers instead.
      const shot = async (name: string): Promise<boolean> => {
        const r = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null };
        if (typeof r.url !== 'string' || !r.url.startsWith('data:image/png;base64,')) return false;
        writeFileSync(join(dir, name), Buffer.from(r.url.slice(22), 'base64'));
        return true;
      };
      const shot1 = await shot('without.png');
      await page.evaluate(`(async () => { window.__nametagBase = await (${PIXELS_JS}); })()`);
      // The probe also puts two synthetic tagged spots on the ground ahead of the camera (--ahead 3,25), so tags are in frame at known ranges whatever the scenario's NPCs do.
      const ahead = flag('ahead', '3,25').split(',').map(Number).filter((n) => Number.isFinite(n) && n > 0);
      const spots = await page.evaluate(`window.acDebug.nametagsProbe(true, { ahead: ${JSON.stringify(ahead)} })`) as Array<{ name: string; ahead: number }> | null;
      await page.waitForTimeout(2500);
      const shot2 = await shot('with.png');
      const info = await page.evaluate(`window.acDebug.nametagsInfo()`) as { on: boolean; tags: number; probeSpots: number };
      // The marker pass's books through acgl2Info().markers: `queued` = items the adopter handed over, `items`/`draws` = what the pass drew on its last frame.
      const mk = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return i && i.markers ? i.markers : null; })()`) as { items: number; draws: number; queued: number; skipped: number; textures: number } | null;
      // Colour at near range: the brightest red among yellow-ish pixels (the Npc tag colour, #ffff00) of the canvas capture; a full-strength tag reaches 240+.
      const colour = await page.evaluate(`(async () => {
        const d = await (${PIXELS_JS});
        const b = window.__nametagBase;
        let maxR = 0, n = 0;
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i], g = d[i + 1], bl = d[i + 2];
          // Only pixels the tags changed (the baseline frame is the same world without them), so grass or a torch cannot pass for a tag.
          if (Math.abs(r - b[i]) + Math.abs(g - b[i + 1]) + Math.abs(bl - b[i + 2]) < 150) continue;
          if (r > 120 && g > 0.85 * r && bl < 0.45 * r) { n++; if (r > maxR) maxR = r; }
        }
        return { yellowPixels: n, maxR };
      })()`) as { yellowPixels: number; maxR: number };
      const msgs = await page.evaluate(`(window.__acgl2ProbeMsgs || []).filter((m) => m.type !== 'log').slice(0, 5)`);
      await page.evaluate(`window.acDebug.nametagsProbe(false)`);
      const ok = built && info.on && info.tags >= ahead.length && shot1 && shot2 && (mk?.draws ?? 0) > 0 && (mk?.queued ?? 0) >= ahead.length && colour.maxR >= 240;
      writeFileSync(join(dir, 'nametags.json'), JSON.stringify({ scenario: scenarioName, built, info, spots, markerStats: mk, colour, errors: msgs, screenshots: shot1 && shot2, ok }, null, 2) + '\n');
      log(`[nametags] built=${built} on=${info.on} tags=${info.tags} markers=${JSON.stringify(mk)} colour=${JSON.stringify(colour)} errors=${JSON.stringify(msgs)} screenshots=${shot1 && shot2} -> ${ok ? 'OK (look at with.png vs without.png)' : 'NOT OK'}`);
      return ok ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-nametags\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[nametags] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    process.exit(code);
  });
}
