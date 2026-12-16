/**
 * acgl2-live-foliage-sway: the live check of the foliage wind sway (V5, docs/acgl2-dropped-enhanced.md section 9). One session on one scenario (default holtburg-town-view, the High preset):
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-foliage-sway.ts --scenario holtburg-town-view --label sway --runs-dir runs-acgl2
 *
 * For each ARM (`foliage` on, `foliage` off; the effect is flipped through `__ac.gfx.setEffects`, never persisted) the scene is captured twice, 0.5 s apart, with the camera held (the scenario is
 * still): frame A, wait, frame B. And for each `shadows` state (on: the High preset; off) the same pair, so the shadow's own motion is separable:
 *   - ON A vs B: the trees moved (pixels that differ, their box, a diff image);  OFF A vs B: the control (what the scene moves by with no sway: creatures, particles);
 *   - the shadows-on pair's EXTRA differing pixels over the shadows-off pair are the ground the shadow moved over (a shadow caster that did not follow the crown would leave them at the OFF count);
 *   - 2x crops of the box where the crowns moved, from A and B, on and off.
 * Capture rule (the 2026-12-15 portal-swirl rule): after each capture, if the page's tracked-object count changed during it, or a bright magenta share above 0.1 percent is in the frame, the shot is
 * retaken (at most 2 retakes), else kept and flagged `swirl: true`. Nothing is masked.
 * Output `<runs-dir>/<label>/foliage-sway.json` (numbers and effect states only) and PNGs. The PNGs show the world and the HUD: they stay in the gitignored runs dir.
 * Exit 0 done, 3 the page did not load or has no acgl2. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS } from './lib/acgl2-live-read.ts';
import { pinWorldLook } from './lib/acgl2-verify-run.ts';

/** Page-side: set the effects named. No backtick in this string. */
export const SET_EFFECTS_JS = (e: Record<string, boolean>): string => `(() => { const g = window.__ac.gfx; g.setEffects(${JSON.stringify(e)}, { persist: false }); const f = g.get().effects; return { foliage: f.foliage, shadows: f.shadows, preset: g.get().active }; })()`;
/** Page-side: how many objects acgl2's host tracks right now (another player's login or logout moves it). */
export const TRACKED_JS = `(() => { try { const i = window.acDebug.acgl2Info(); return i && i.objects ? i.objects.tracked : -1; } catch (e) { return -1; } })()`;

const TOL = 2;
const decode = (url: string): PNG => PNG.sync.read(Buffer.from(url.slice(22), 'base64'));

export interface Diff { n: number; max: number; total: number; box: [number, number, number, number] | null; img: PNG }
/** Pixels whose RGB differs by more than TOL, the largest delta, the box they sit in (x0, y0, x1, y1; y down) and a diff image (grey frame, red where it differs). */
export function compare(a: PNG, b: PNG): Diff {
  const img = new PNG({ width: a.width, height: a.height });
  let n = 0, max = 0, x0 = a.width, y0 = a.height, x1 = -1, y1 = -1;
  for (let i = 0; i < a.data.length; i += 4) {
    let d = 0;
    for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(a.data[i + k]! - b.data[i + k]!));
    const g = (a.data[i]! + a.data[i + 1]! + a.data[i + 2]!) / 3 >> 2;
    if (d > TOL) {
      n++; if (d > max) max = d;
      const p = i >> 2, x = p % a.width, y = (p / a.width) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      img.data[i] = 255; img.data[i + 1] = 0; img.data[i + 2] = 0;
    } else { img.data[i] = g; img.data[i + 1] = g; img.data[i + 2] = g; }
    img.data[i + 3] = 255;
  }
  return { n, max, total: a.width * a.height, box: x1 < 0 ? null : [x0, y0, x1, y1], img };
}

/** Share of pixels that are bright magenta (a portal swirl's colour): r and b high, g low. */
export function magentaShare(p: PNG): number {
  let n = 0;
  for (let i = 0; i < p.data.length; i += 4) if (p.data[i]! > 170 && p.data[i + 2]! > 170 && p.data[i + 1]! < 90) n++;
  return n / (p.data.length / 4);
}

/** The region [x0, y0, x1, y1] of `p` scaled 2x (nearest) into a new PNG. */
export function crop2x(p: PNG, box: [number, number, number, number]): PNG {
  const w = box[2] - box[0] + 1, h = box[3] - box[1] + 1;
  const out = new PNG({ width: w * 2, height: h * 2 });
  for (let y = 0; y < h * 2; y++) for (let x = 0; x < w * 2; x++) {
    const s = ((box[1] + (y >> 1)) * p.width + box[0] + (x >> 1)) * 4, d = (y * w * 2 + x) * 4;
    out.data[d] = p.data[s]!; out.data[d + 1] = p.data[s + 1]!; out.data[d + 2] = p.data[s + 2]!; out.data[d + 3] = 255;
  }
  return out;
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'holtburg-town-view'), label = flag('label', 'foliage-sway');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '12000')), gapMs = Number(flag('gap-ms', '500'));
  if (!/^[A-Za-z0-9._-]+$/.test(label)) { log('[sway] --label may hold letters, digits, dot, underscore and hyphen only'); return 2; }
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[sway] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      if (!(await page.evaluate(`!!(window.__ac && window.__ac.acgl2 && window.__ac.acgl2.debugInstance && window.__ac.acgl2.debugInstance())`))) { log('[sway] the page has no acgl2 instance'); return 3; }
      await pinWorldLook(page as never, 1500);

      const result: Record<string, unknown> = { scenario: scenarioName, gapMs };
      /** One capture with the swirl rule: returns the PNG and the notes. */
      const shot = async (): Promise<{ png: PNG; retakes: number; swirl: boolean; magenta: number }> => {
        let retakes = 0;
        for (;;) {
          const before = await page.evaluate(TRACKED_JS) as number;
          const cap = await page.evaluate(CAPTURE_LIT_JS(20)) as { url: string | null };
          const after = await page.evaluate(TRACKED_JS) as number;
          if (!cap.url || !cap.url.startsWith('data:image/png;base64,')) throw new Error('no capture');
          const png = decode(cap.url), magenta = magentaShare(png);
          const swirl = before !== after || magenta > 0.001;
          if (!swirl || retakes >= 2) return { png, retakes, swirl, magenta };
          retakes++;
        }
      };
      const pair = async (name: string, effects: Record<string, boolean>): Promise<{ a: PNG; b: PNG; notes: unknown }> => {
        const state = await page.evaluate(SET_EFFECTS_JS(effects));
        await page.waitForTimeout(1500);
        const a = await shot();
        await page.waitForTimeout(gapMs);
        const b = await shot();
        writeFileSync(join(dir, `${name}-A.png`), PNG.sync.write(a.png));
        writeFileSync(join(dir, `${name}-B.png`), PNG.sync.write(b.png));
        log(`[sway] ${name}: effects ${JSON.stringify(state)} retakes ${a.retakes}/${b.retakes} swirl ${a.swirl}/${b.swirl}`);
        return { a: a.png, b: b.png, notes: { state, retakes: [a.retakes, b.retakes], swirl: [a.swirl, b.swirl], magenta: [+a.magenta.toFixed(5), +b.magenta.toFixed(5)] } };
      };

      // High preset: shadows on. foliage on vs off, then the same with shadows off.
      const onSh = await pair('foliage-on-shadows-on', { foliage: true, shadows: true });
      const offSh = await pair('foliage-off-shadows-on', { foliage: false, shadows: true });
      const onNo = await pair('foliage-on-shadows-off', { foliage: true, shadows: false });
      const offNo = await pair('foliage-off-shadows-off', { foliage: false, shadows: false });
      const row = (d: Diff) => ({ differing: d.n, share: +(d.n / d.total).toFixed(5), max: d.max, box: d.box });
      const dOnSh = compare(onSh.a, onSh.b), dOffSh = compare(offSh.a, offSh.b), dOnNo = compare(onNo.a, onNo.b), dOffNo = compare(offNo.a, offNo.b);
      writeFileSync(join(dir, 'diff-on-shadows-on.png'), PNG.sync.write(dOnSh.img));
      writeFileSync(join(dir, 'diff-off-shadows-on.png'), PNG.sync.write(dOffSh.img));
      writeFileSync(join(dir, 'diff-on-shadows-off.png'), PNG.sync.write(dOnNo.img));
      const cross = compare(onSh.a, offSh.a);
      result.pairs = { onShadowsOn: row(dOnSh), offShadowsOn: row(dOffSh), onShadowsOff: row(dOnNo), offShadowsOff: row(dOffNo), onVsOffFirstFrames: row(cross) };
      result.notes = { onShadowsOn: onSh.notes, offShadowsOn: offSh.notes, onShadowsOff: onNo.notes, offShadowsOff: offNo.notes };
      result.shadowExtraDiffering = dOnSh.n - dOnNo.n; // the ground the shadows moved over, on top of what the crowns moved over
      // 2x crops of the box where the crowns moved (the shadows-off pair, so the box is the crowns alone), from A and B, on and off
      const box = dOnNo.box;
      if (box) {
        const pad = 24, b: [number, number, number, number] = [Math.max(0, box[0] - pad), Math.max(0, box[1] - pad), Math.min(onNo.a.width - 1, box[2] + pad), Math.min(onNo.a.height - 1, box[3] + pad)];
        // keep the crop at most 640 x 360 source pixels (a 2x image of 1280 x 720)
        if (b[2] - b[0] > 639) b[2] = b[0] + 639;
        if (b[3] - b[1] > 359) b[3] = b[1] + 359;
        writeFileSync(join(dir, 'crop2x-on-A.png'), PNG.sync.write(crop2x(onNo.a, b)));
        writeFileSync(join(dir, 'crop2x-on-B.png'), PNG.sync.write(crop2x(onNo.b, b)));
        writeFileSync(join(dir, 'crop2x-off-A.png'), PNG.sync.write(crop2x(offNo.a, b)));
        writeFileSync(join(dir, 'crop2x-off-B.png'), PNG.sync.write(crop2x(offNo.b, b)));
        result.cropBox = b;
      }
      console.log(`SWAY_PAIRS onShadowsOn=${dOnSh.n} offShadowsOn=${dOffSh.n} onShadowsOff=${dOnNo.n} offShadowsOff=${dOffNo.n} shadowExtra=${dOnSh.n - dOnNo.n} total=${dOnSh.total}`);
      await page.evaluate(SET_EFFECTS_JS({ foliage: true, shadows: true }));
      writeFileSync(join(dir, 'foliage-sway.json'), JSON.stringify(result, null, 1) + '\n');
      return 0;
    } finally { try { await session.close(); } finally { await deps.closeOwnPages(); } }
  });
}

if (process.argv[1] && /acgl2-live-foliage-sway\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[sway] ${(e as Error).message}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
