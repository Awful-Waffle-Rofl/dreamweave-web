/**
 * acgl2-live-boot-check: the live "the default page draws with acgl2" check (debug build). It boots a scenario with NO switch and no URL knob (acgl2 is the only renderer),
 * waits for the world model to be built and fed, captures one frame as a PNG and reads what the page says. It never flips acgl2 off: there is no three.js path to compare against.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-boot-check.ts --scenario eastham-square-classic --label c0-live --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/boot-check.json` and `boot.png`. The verdict is `ok`: acgl2 enabled and built, the instance healthy, `knobs.threeOff` true, and the frame drew objects
 * (`stats.draws` > 0). Exit 0 when ok, 4 when not, 3 when the page did not load or has no acgl2 contract. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, READ_JS } from './acgl2-live-probe.ts';

/** Page task: wait for up to `tries` animation frames and return the first canvas capture that is not (nearly) black as a PNG data URL; the last one when none is. The game loop runs on its own, so a frame the capture misses is just tried again. Needs no twin hook. */
const CAPTURE_JS = (tries: number): string => `(async () => {
  const gl = window.__ac.sceneManager.renderer.getContext(), c = gl.canvas;
  const lit = () => { const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, px = new Uint8Array(4); let n = 0, t = 0;
    for (let y = 2; y < h; y += Math.max(1, h >> 4)) for (let x = 2; x < w; x += Math.max(1, w >> 4)) { gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); t++; if (px[0] + px[1] + px[2] > 12) n++; }
    return n / Math.max(1, t); };
  let best = null, bestLit = -1;
  for (let i = 0; i < ${tries}; i++) {
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    const f = lit(); const url = c.toDataURL('image/png');
    if (f > bestLit) { bestLit = f; best = url; }
    if (f > 0.5) break;
  }
  return { url: best, lit: bestLit };
})()`;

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
      const cap = await page.evaluate(CAPTURE_JS(30)) as { url: string | null; lit: number };
      const url = cap.url;
      const reading = await page.evaluate(READ_JS) as { enabled: boolean | null; threeOff: boolean | null; info: { objects?: { drawn?: number } } | null; stats: { draws?: number } | null };
      const hasPng = typeof url === 'string' && url.startsWith('data:image/png;base64,');
      if (hasPng) writeFileSync(join(dir, 'boot.png'), Buffer.from((url as string).slice(22), 'base64'));
      const drawn = reading.info?.objects?.drawn ?? null;
      const draws = reading.stats?.draws ?? 0;
      const ok = built && reading.enabled === true && reading.threeOff === true && draws > 0 && hasPng;
      const out = { scenario: scenarioName, built, enabled: reading.enabled, threeOff: reading.threeOff, draws, objectsDrawn: drawn, png: hasPng, litFraction: cap.lit, ok, info: reading.info };
      writeFileSync(join(dir, 'boot-check.json'), JSON.stringify(out, null, 2) + '\n');
      log(`[boot-check] acgl2 drew ${draws} draws, ${drawn ?? 'n/a'} objects; built=${built} enabled=${reading.enabled} threeOff=${reading.threeOff} png=${hasPng} -> ${ok ? 'OK' : 'NOT OK'}`);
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
