/**
 * acgl2-live-backdrop: the live check of the indoor view's landscape backdrop clip (packages/acgl2/src/world/BackdropClip.ts). One boot, one scenario (an indoor spot with an
 * outside view), the world look pinned, and at each of N headings the SAME frame is read with the clip off, off again (the noise control: what two unclipped frames differ by),
 * and on:
 *
 *   COUNTS   draw records (opaque + alpha), parts drawn, GPU draws (`stats.draws`) off and on per heading, and what the clip bounded (openings, parts and blocks hidden)
 *   PIXELS   the on-frame against the first off-frame, per pixel, with the off-vs-off noise next to it; a diff image per heading (red = differs by more than the tolerance)
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-backdrop.ts --scenario inn-a9b4-classic --label backdrop-inn --runs-dir runs-acgl2
 *
 * The clip is flipped through `Acgl2.setBackdropClip` on the page's own instance (`__ac.acgl2.debugInstance()`): no host knob exists. Output: `<runs-dir>/<label>/backdrop.json`,
 * `heading-<deg>-{off,on,diff}.png`. Verdict lines: BACKDROP_COUNTS and BACKDROP_PIXELS. Exit 0 when no heading drew MORE with the clip and the pixels are within the noise
 * (or the tolerance), 4 when a verdict failed, 3 when the page did not load or has no acgl2. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS } from './lib/acgl2-live-read.ts';
import { pinWorldLook } from './lib/acgl2-verify-run.ts';

const WORLD_JS = `(() => {
  const a = window.__ac && window.__ac.acgl2, i = a && a.debugInstance ? a.debugInstance() : null, w = i && i.world;
  if (!w) return null;
  const b = w.backdrop;
  return { records: w.opaqueCount + w.alphaCount, opaque: w.opaqueCount, alpha: w.alphaCount, partsDrawn: w.stats.partsDrawn, blocksDrawn: w.stats.blocksDrawn, partsTested: w.stats.partsTested,
    mode: w.cellFrameMode, landscape: w.landscapeDraws, draws: a.stats ? a.stats.draws : null,
    clip: { enabled: b.enabled, active: b.active, unbounded: b.stats.unbounded, openings: b.stats.openings, raw: b.stats.openingsRaw, backPortals: b.stats.backPortalsSkipped,
      partsTested: b.stats.partsTested, partsCulled: b.stats.partsCulled, blocksTested: b.stats.blocksTested, blocksCulled: b.stats.blocksCulled } };
})()`;

interface Count { records: number; opaque: number; alpha: number; partsDrawn: number; blocksDrawn: number; partsTested: number; mode: number; landscape: boolean; draws: number | null; clip: Record<string, unknown> & { active: boolean; openings: number; partsCulled: number; blocksCulled: number; unbounded: string } }

const TOL = 2;

function decode(url: string): PNG { return PNG.sync.read(Buffer.from(url.slice(22), 'base64')); }

/** Pixels whose RGB differs by more than TOL, the largest delta, and a diff image (grey frame, red where it differs). */
function compare(a: PNG, b: PNG): { n: number; max: number; total: number; img: PNG } {
  const img = new PNG({ width: a.width, height: a.height });
  let n = 0, max = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    let d = 0;
    for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(a.data[i + k] - b.data[i + k]));
    const g = (a.data[i] + a.data[i + 1] + a.data[i + 2]) / 3 >> 2;
    if (d > TOL) { n++; if (d > max) max = d; img.data[i] = 255; img.data[i + 1] = 0; img.data[i + 2] = 0; } else { img.data[i] = g; img.data[i + 1] = g; img.data[i + 2] = g; }
    img.data[i + 3] = 255;
  }
  return { n, max, total: a.width * a.height, img };
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'inn-a9b4-classic'), label = flag('label', 'backdrop');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '12000')), headings = Number(flag('headings', '12'));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[backdrop] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.__ac && window.__ac.acgl2 && window.__ac.acgl2.debugInstance && window.__ac.acgl2.debugInstance())`);
      if (!has) { log('[backdrop] the page has no acgl2 instance'); return 3; }
      await pinWorldLook(page as never, 1500);
      const set = async (on: boolean): Promise<void> => { await page.evaluate(`window.__ac.acgl2.debugInstance().setBackdropClip(${on})`); await page.waitForTimeout(700); };
      const shot = async (): Promise<PNG> => {
        const cap = await page.evaluate(CAPTURE_LIT_JS(20)) as { url: string | null };
        if (!cap.url || !cap.url.startsWith('data:image/png;base64,')) throw new Error('no capture');
        return decode(cap.url);
      };
      const rows: unknown[] = [];
      let moreDrawn = 0, framesBounded = 0, worstPx = 0, worstNoise = 0, saved = 0;
      for (let k = 0; k < headings; k++) {
        const yaw = Math.round((360 / headings) * k);
        await page.evaluate(`window.acDebug.setPlayerYaw(${yaw})`);
        await page.waitForTimeout(1500);
        await set(false);
        const off = await page.evaluate(WORLD_JS) as Count | null;
        const off1 = await shot();
        await page.waitForTimeout(300);
        const off2 = await shot();
        await set(true);
        const on = await page.evaluate(WORLD_JS) as Count | null;
        const onShot = await shot();
        if (!off || !on) { log('[backdrop] no world'); return 3; }
        const vs = compare(off1, onShot), noise = compare(off1, off2);
        if (on.records > off.records) moreDrawn++;
        if (on.clip.active) framesBounded++;
        saved += off.records - on.records;
        worstPx = Math.max(worstPx, vs.n); worstNoise = Math.max(worstNoise, noise.n);
        writeFileSync(join(dir, `heading-${yaw}-off.png`), PNG.sync.write(off1));
        writeFileSync(join(dir, `heading-${yaw}-on.png`), PNG.sync.write(onShot));
        writeFileSync(join(dir, `heading-${yaw}-diff.png`), PNG.sync.write(vs.img));
        rows.push({ yaw, off, on, pixels: { onVsOff: { n: vs.n, max: vs.max }, offVsOff: { n: noise.n, max: noise.max }, total: vs.total } });
        console.log(`BACKDROP_HEADING yaw=${yaw} mode=${on.mode} records off=${off.records} on=${on.records} partsDrawn off=${off.partsDrawn} on=${on.partsDrawn} draws off=${off.draws} on=${on.draws} clip=${on.clip.active ? `bounded openings=${on.clip.openings} partsCulled=${on.clip.partsCulled} blocksCulled=${on.clip.blocksCulled}` : `unbounded(${on.clip.unbounded})`} px onVsOff=${vs.n}(max ${vs.max}) offVsOff=${noise.n}`);
      }
      const countsOk = moreDrawn === 0;
      const pixelsOk = worstPx <= Math.max(worstNoise, 0);
      console.log(`BACKDROP_COUNTS=${countsOk ? 'PASS' : 'FAIL'} headings=${headings} bounded=${framesBounded} recordsSavedTotal=${saved} headingsDrawingMore=${moreDrawn}`);
      console.log(`BACKDROP_PIXELS=${pixelsOk ? 'PASS' : 'DIFFERS'} worstOnVsOff=${worstPx} worstOffVsOff=${worstNoise} tolerance=${TOL}/255`);
      writeFileSync(join(dir, 'backdrop.json'), JSON.stringify({ scenario: scenarioName, headings, rows }, null, 2) + '\n');
      return countsOk && pixelsOk ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-backdrop\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[backdrop] ${(e as Error).stack ?? String(e)}`); return 1; }).then((code) => { process.exit(code); });
}
