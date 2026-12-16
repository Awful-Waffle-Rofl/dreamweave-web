/**
 * acgl2-live-detail-fade: the live "a degrade-level switch cross-fades instead of popping" check for V4 (debug build, Enhanced preset, holtburg-town-view by default).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-detail-fade.ts --scenario holtburg-town-view --label v4 --runs-dir runs-acgl2 [--heading 135] [--walk-ms 25000]
 *
 * One session. The world's `cull` is wrapped in the page (a debug hook on the acgl2 instance, the shipped code is untouched) to count, per real frame, the records the frame draws, the
 * parts that are cross-fading and the old-level records the fade adds. Arm A (fade ON, the scenario's Enhanced preset): the player walks forward (toward what the heading faces) until a
 * fade is in flight; the wrapper then HOLDS the fade clock at 0.1 s into the fade (step 12 of 32), so the mid-fade frame is the one the screenshot sees; the player stops. `shot-on.png`.
 * The same spot with the wrapper's off switch (`detailFade` forced false, the real clock back): `shot-off.png`, the retail pop (the new level alone). Arm B: teleport back, walk the same
 * time with the fade OFF, and report the same counters: the records a walk costs with and without the fade.
 *
 * Pixel-comparison rule (12-15): another player's portal swirl in view between the two shots is a retake (at most 2); the check is the server-object count and the drawn count read
 * before and after each capture (an object that appeared or vanished in the window). A shot that still differs after 2 retakes is kept and flagged in the report.
 *
 * Output: `<runs-dir>/<label>/detail-fade.json`, `shot-on.png`, `shot-off.png`, `crop-on.png` / `crop-off.png` (2x, around the region the two shots differ most, when they differ).
 * Exit 0 when a fade was caught and the shots differ where the part sits, 4 when no fade was seen in the walk, 3 when the page did not load or has no acgl2 contract.
 * Never reads `location.search`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS } from './lib/acgl2-live-read.ts';
import { teleport } from './lib/acgl2-live-drive.ts';
import { yawOfCompass } from './acgl2-milestone-shots.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';

/** Install the cull wrapper once; returns whether the hook is in. No backtick may appear in this string. */
export const HOOK_JS = `(() => {
  const h = window.__ac && window.__ac.acgl2, inst = h && typeof h.debugInstance === 'function' ? h.debugInstance() : null, w = inst && inst.world;
  if (!w) return false;
  if (w.__v4) return true;
  const orig = w.cull.bind(w);
  const S = w.__v4 = { mode: 'on', frames: 0, fadeFrames: 0, maxFading: 0, recSum: 0, recMax: 0, fadeRowsSum: 0, fadeRowsMax: 0, freezeArm: false, frozen: false, tFreeze: 0, hold: 0.1, fadingAtFreeze: 0, rowsAtFreeze: 0, minRad: 0, radAtFreeze: 0 };
  w.cull = function (f) {
    let g = f;
    if (S.mode === 'off') { g = Object.create(f); g.detailFade = false; }
    else if (S.frozen) { g = Object.create(f); g.timeSec = S.tFreeze; }
    orig(g);
    const rec = w.opaqueCount + w.alphaCount, fp = w.fadingParts, fr = w.listStats.fadeRows;
    S.frames++; S.recSum += rec; if (rec > S.recMax) S.recMax = rec;
    if (fp > 0) { S.fadeFrames++; S.fadeRowsSum += fr; if (fr > S.fadeRowsMax) S.fadeRowsMax = fr; }
    if (fp > S.maxFading) S.maxFading = fp;
    if (S.freezeArm && !S.frozen && fp > 0 && typeof f.timeSec === 'number') {
      // the freeze waits for a fading part at least S.minRad m in radius (a building or a tree, not a lily pad): the dither has to be big enough to see
      let mr = 0;
      for (let i = 0, n = w.partLimit; i < n; i++) if (w.alive[i] === 1 && w.fadeFrom[i] !== 255 && w.rad[i] > mr) mr = w.rad[i];
      if (mr >= S.minRad) { S.frozen = true; S.tFreeze = f.timeSec + S.hold; S.fadingAtFreeze = fp; S.rowsAtFreeze = fr; S.radAtFreeze = mr; }
    }
  };
  return true;
})()`;

export const RESET_JS = `(() => { const S = window.__ac.acgl2.debugInstance().world.__v4; S.frames = 0; S.fadeFrames = 0; S.maxFading = 0; S.recSum = 0; S.recMax = 0; S.fadeRowsSum = 0; S.fadeRowsMax = 0; S.freezeArm = false; S.frozen = false; return true; })()`;
export const READ_JS = `(() => { const S = window.__ac.acgl2.debugInstance().world.__v4; return { ...S }; })()`;
export const SET_JS = (patch: string): string => `(() => { Object.assign(window.__ac.acgl2.debugInstance().world.__v4, ${patch}); return true; })()`;
/** How many server objects exist and how many of them are drawn: a swirl check (a player logging in or out changes the first). Plain numbers only. */
export const SWIRL_JS = `(() => { const all = window.__ac.serverObjectManager.getAllObjects(); let n = 0, d = 0; for (const o of all.values()) { n++; if (o.record && o.record.drawn) d++; } return { n, d }; })()`;

interface Counters { frames: number; fadeFrames: number; maxFading: number; recSum: number; recMax: number; fadeRowsSum: number; fadeRowsMax: number; frozen: boolean; fadingAtFreeze: number; rowsAtFreeze: number; tFreeze: number }

/** The bounding box (px) of the pixels whose summed RGB differs by more than `thr`, a mean absolute difference over the whole frame, and the count. */
export function diffRegion(a: PNG, b: PNG, thr = 24): { box: [number, number, number, number] | null; changed: number; mean: number } {
  if (a.width !== b.width || a.height !== b.height) return { box: null, changed: -1, mean: NaN };
  let x0 = a.width, y0 = a.height, x1 = -1, y1 = -1, changed = 0, sum = 0;
  for (let y = 0; y < a.height; y++) for (let x = 0; x < a.width; x++) {
    const o = (y * a.width + x) * 4;
    const d = Math.abs(a.data[o]! - b.data[o]!) + Math.abs(a.data[o + 1]! - b.data[o + 1]!) + Math.abs(a.data[o + 2]! - b.data[o + 2]!);
    sum += d;
    if (d > thr) { changed++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  return { box: x1 >= 0 ? [x0, y0, x1, y1] : null, changed, mean: sum / (a.width * a.height * 3) };
}

/** A nearest-neighbour crop of the (2 * half)-square around (cx, cy), scaled `scale` times (default 2, half 80: the old crop2x). */
export function cropAt(src: PNG, cx: number, cy: number, half = 80, scale = 2): PNG {
  const x0 = Math.max(0, Math.min(src.width - 2 * half, cx - half)), y0 = Math.max(0, Math.min(src.height - 2 * half, cy - half));
  const w = Math.min(2 * half, src.width - x0), h = Math.min(2 * half, src.height - y0);
  const out = new PNG({ width: w * scale, height: h * scale });
  for (let y = 0; y < h * scale; y++) for (let x = 0; x < w * scale; x++) {
    const s = ((y0 + Math.floor(y / scale)) * src.width + x0 + Math.floor(x / scale)) * 4, d = (y * w * scale + x) * 4;
    out.data[d] = src.data[s]!; out.data[d + 1] = src.data[s + 1]!; out.data[d + 2] = src.data[s + 2]!; out.data[d + 3] = 255;
  }
  return out;
}
export function crop2x(src: PNG, box: [number, number, number, number]): PNG { return cropAt(src, (box[0] + box[2]) >> 1, (box[1] + box[3]) >> 1); }

/**
 * Where the fade is: the `n` non-overlapping `win`-px windows holding the most pixels that differ between the held mid-fade shot and the fade-off shot (`thr`), MINUS the pixels that also
 * differ between two fade-off shots taken back to back (`off2`: water, animation, glow flicker). What is left is the dither of the fading parts. Centres, densest first.
 */
export function ditherWindows(on: PNG, off: PNG, off2: PNG, win = 96, n = 2, thr = 24): { cx: number; cy: number; count: number }[] {
  const W = on.width, H = on.height;
  if (off.width !== W || off.height !== H || off2.width !== W || off2.height !== H) return [];
  const ii = new Int32Array((W + 1) * (H + 1));
  const sum3 = (a: PNG, b: PNG, o: number): number => Math.abs(a.data[o]! - b.data[o]!) + Math.abs(a.data[o + 1]! - b.data[o + 1]!) + Math.abs(a.data[o + 2]! - b.data[o + 2]!);
  for (let y = 0; y < H; y++) {
    let row = 0;
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      if (sum3(on, off, o) > thr && sum3(off, off2, o) <= 8) row++;
      ii[(y + 1) * (W + 1) + x + 1] = ii[y * (W + 1) + x + 1]! + row;
    }
  }
  const at = (x: number, y: number): number => ii[y * (W + 1) + x]!;
  const out: { cx: number; cy: number; count: number }[] = [];
  for (let k = 0; k < n; k++) {
    let best = -1, bx = 0, by = 0;
    for (let y = 0; y + win <= H; y += 8) for (let x = 0; x + win <= W; x += 8) {
      if (out.some((q) => Math.abs(q.cx - (x + win / 2)) < win && Math.abs(q.cy - (y + win / 2)) < win)) continue;
      const c = at(x + win, y + win) - at(x, y + win) - at(x + win, y) + at(x, y);
      if (c > best) { best = c; bx = x; by = y; }
    }
    if (best <= 0) break;
    out.push({ cx: bx + win / 2, cy: by + win / 2, count: best });
  }
  return out;
}

async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(redactAll(s)); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'holtburg-town-view'), label = flag('label', 'v4'), runsDir = flag('runs-dir', DEFAULT_RUNS_DIR);
  const settleMs = Number(flag('settle-ms', '15000')), walkMs = Number(flag('walk-ms', '25000')), heading = Number(flag('heading', 'NaN'));
  if (!/^[A-Za-z0-9._-]+$/.test(label)) { log('[v4-live] --label may hold letters, digits, dot, underscore and hyphen only'); return 2; }
  const deps = defaultDeps(log, { argv });
  const base = deps.loadScenario(scenarioName);
  const tele = flag('teleport', '');
  const degrade = flag('degrade-distance', '');
  const scenario = { ...base, ...(tele !== '' ? { teleport: tele } : {}), ...(degrade !== '' ? { tier: { ...base.tier, degradeDistance: Number(degrade) } } : {}) };
  const yaw = yawOfCompass(Number.isFinite(heading) ? heading : scenario.heading ?? 0);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const key = async (down: boolean): Promise<void> => {
      await page.evaluate(down ? `window.__ac.cameraController.handleKeyDown('KeyW', false, false, true)` : `window.__ac.cameraController.handleKeyUp('KeyW', true)`);
    };
    const shot = async (name: string): Promise<{ ok: boolean; swirl: boolean }> => {
      const before = await page.evaluate(SWIRL_JS) as { n: number; d: number };
      const cap = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null; lit: number };
      const after = await page.evaluate(SWIRL_JS) as { n: number; d: number };
      const ok = typeof cap.url === 'string' && cap.url.startsWith('data:image/png;base64,');
      if (ok) writeFileSync(join(dir, name), Buffer.from((cap.url as string).slice(22), 'base64'));
      return { ok, swirl: before.n !== after.n || before.d !== after.d };
    };
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[v4-live] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.acDebug && window.__ac && window.__ac.acgl2)`);
      if (!has || !(await page.evaluate(HOOK_JS))) { log('[v4-live] the page has no acgl2 world to hook (a player build, or acgl2 did not install)'); return 3; }
      await page.evaluate(`window.acDebug.setPlayerYaw(${yaw})`);
      await page.waitForTimeout(1500);

      // Stats: the same timed walk with the fade ON and then OFF (the counters of a full walk-in, not of the few frames before a freeze).
      const statMs = Number(flag('stat-ms', '6000'));
      const walkStats = async (mode: 'on' | 'off'): Promise<Counters> => {
        await teleport(page, scenario.teleport, 9000);
        await page.evaluate(`window.acDebug.setPlayerYaw(${yaw})`);
        await page.waitForTimeout(1500);
        await page.evaluate(RESET_JS);
        await page.evaluate(SET_JS(`{ mode: '${mode}' }`));
        await key(true);
        await page.waitForTimeout(statMs);
        await key(false);
        return await page.evaluate(READ_JS) as Counters;
      };
      const statOn = await walkStats('on');
      const statOff = await walkStats('off');
      log(`[v4-live] stat walk ${statMs} ms: ON ${statOn.frames} frames, fade frames ${statOn.fadeFrames}, max fading ${statOn.maxFading}, records mean ${(statOn.recSum / Math.max(1, statOn.frames)).toFixed(1)}; OFF ${statOff.frames} frames, records mean ${(statOff.recSum / Math.max(1, statOff.frames)).toFixed(1)}`);
      await teleport(page, scenario.teleport, 9000);
      await page.evaluate(`window.acDebug.setPlayerYaw(${yaw})`);
      await page.waitForTimeout(1500);

      // Arm A: walk until a fade is in flight, freeze its clock mid-fade, stop.
      await page.evaluate(RESET_JS);
      await page.evaluate(SET_JS(`{ mode: 'on', freezeArm: true, minRad: ${Number(flag('min-rad', '2.5'))} }`));
      const t0 = Date.now();
      await key(true);
      let c = await page.evaluate(READ_JS) as Counters;
      while (!c.frozen && Date.now() - t0 < walkMs) { await page.waitForTimeout(100); c = await page.evaluate(READ_JS) as Counters; }
      await key(false);
      const walkedMs = Date.now() - t0;
      const armA: Counters = c;
      log(`[v4-live] arm A: ${armA.frames} frames in ${walkedMs} ms, fade frames ${armA.fadeFrames}, max parts fading ${armA.maxFading}, frozen ${armA.frozen}`);
      if (!armA.frozen) {
        writeFileSync(join(dir, 'detail-fade.json'), JSON.stringify({ scenario: scenarioName, caught: false, armA }, null, 2) + '\n');
        log('[v4-live] no fade was seen in the walk');
        return 4;
      }
      await page.waitForTimeout(2500); // the player has stopped and the camera has come to rest; the held clock keeps every fade at its step
      let retakes = 0, swirl = false;
      for (let k = 0; k <= 2; k++) {
        const on = await shot('shot-on.png');
        await page.evaluate(SET_JS(`{ mode: 'off', frozen: false }`));
        await page.waitForTimeout(400);
        const off = await shot('shot-off.png');
        await page.waitForTimeout(300);
        const off2 = await shot('shot-off2.png'); // a second fade-off shot: what differs between the two is noise (water, animation), not the fade
        swirl = on.swirl || off.swirl || off2.swirl;
        retakes = k;
        if (!swirl || k === 2) break;
        log('[v4-live] another player appeared or vanished in the capture window: retake');
        await page.evaluate(SET_JS(`{ mode: 'on', frozen: true }`));
        await page.waitForTimeout(400);
      }
      const rowsHeld = await page.evaluate(`(() => { const w = window.__ac.acgl2.debugInstance().world; return { fadingParts: w.fadingParts, fadeRows: w.listStats.fadeRows }; })()`) as { fadingParts: number; fadeRows: number };

      const a = PNG.sync.read(readFileSync(join(dir, 'shot-on.png')));
      const b = PNG.sync.read(readFileSync(join(dir, 'shot-off.png')));
      const reg = diffRegion(a, b);
      if (reg.box) { writeFileSync(join(dir, 'crop-on.png'), PNG.sync.write(crop2x(a, reg.box))); writeFileSync(join(dir, 'crop-off.png'), PNG.sync.write(crop2x(b, reg.box))); }
      // Aimed crops: the densest dither windows (on vs off, noise removed by the off/off2 pair), 4x, one pair per window: `dither-<k>-on.png` / `dither-<k>-off.png`.
      const b2 = PNG.sync.read(readFileSync(join(dir, 'shot-off2.png')));
      const wins = ditherWindows(a, b, b2);
      wins.forEach((q, k) => { writeFileSync(join(dir, `dither-${k}-on.png`), PNG.sync.write(cropAt(a, q.cx, q.cy, 48, 4))); writeFileSync(join(dir, `dither-${k}-off.png`), PNG.sync.write(cropAt(b, q.cx, q.cy, 48, 4))); });
      const out = {
        scenario: scenarioName, caught: true, walkedMs, retakes, swirlInFinalShot: swirl,
        statWalkMs: statMs, statOn: { ...statOn, meanRecords: statOn.recSum / Math.max(1, statOn.frames) }, statOff: { ...statOff, meanRecords: statOff.recSum / Math.max(1, statOff.frames) }, armA,
        fadeHeld: { fadingAtFreeze: armA.fadingAtFreeze, rowsAtFreeze: armA.rowsAtFreeze, nowFadingParts: rowsHeld.fadingParts, nowFadeRows: rowsHeld.fadeRows },
        diff: reg, ditherWindows: wins,
      };
      writeFileSync(join(dir, 'detail-fade.json'), JSON.stringify(out, null, 2) + '\n');
      log(`[v4-live] on ${armA.fadingAtFreeze} parts / ${armA.rowsAtFreeze} old-level records fading at the held frame; shots differ in ${reg.changed} px (mean ${reg.mean.toFixed(3)}), box ${JSON.stringify(reg.box)}`);
      return reg.changed > 0 ? 0 : 4;
    } finally {
      try { await key(false); } catch { /* the page is gone */ }
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-detail-fade\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[v4-live] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then((code) => { process.exit(code); });
}
