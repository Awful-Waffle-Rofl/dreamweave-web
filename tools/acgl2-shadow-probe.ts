/**
 * acgl2-shadow-probe: read the M6 lightweight sun shadow's own state in the live client (debug build): the knob, what the caster list held on the last shadow frame,
 * how many parts carry caster bits, and whether three's shadow pass ran. Output: `<runs-dir>/<label>/shadow-probe.json`. Exit 0, or 3 when the page has no acgl2 contract.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-shadow-probe.ts --scenario eastham-square --label shadowprobe --param acgl2shadow=1
 *
 * Under threeOff (the shadow's end state: three draws nothing) add `--param acgl2threeoff=1` and NO shadow parameter: the shadow is on by default there at the High tier (`--param acgl2shadow=0` is
 * the off control). Both shots (shadow on, shadow off) are then acgl2-only frames, `threeShadows.near.renders` must stay 0 (three's shadow pass never ran), `shadowOn.worldShadowCasters` is the
 * caster records acgl2 drew into the map on the last frame (above 0 at High, 0 below it) and `onVsOff.darker` is the shadow's own pixels.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';

const FRAMES_JS = (n: number): string => `(() => { const T = window.__twin; if (!T || typeof T.loop !== 'function') return false; const realRaf = window.requestAnimationFrame;
  for (let i = 0; i < ${n}; i++) { window.requestAnimationFrame = () => 0; try { T.loop(performance.now()); } finally { window.requestAnimationFrame = realRaf; } } return true; })()`;

/** Page task: run `warm` frames of the game loop, keep the last one's pixels in window.__shots[slot] and return it as a PNG data URL (screen orientation). */
const shotTask = (warm: number, slot: string): string => `(() => {
  const T = window.__twin, sm = window.__ac.sceneManager, gl = sm.renderer.getContext();
  if (!T || typeof T.loop !== 'function') return null;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, realRaf = window.requestAnimationFrame;
  const hadOwn = Object.prototype.hasOwnProperty.call(sm, 'render'), prev = sm.render;
  let buf = null;
  sm.render = function () { const r = prev.apply(this, arguments); if (buf) gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf); return r; };
  try {
    for (let i = 0; i <= ${warm}; i++) {
      if (i === ${warm}) buf = new Uint8Array(w * h * 4);
      window.requestAnimationFrame = () => 0;
      try { T.loop(performance.now()); } finally { window.requestAnimationFrame = realRaf; }
    }
  } finally { if (hadOwn) sm.render = prev; else delete sm.render; }
  (window.__shots = window.__shots || {})[${JSON.stringify(slot)}] = { w, h, buf };
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d'), img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) img.data.set(buf.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
  ctx.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
})()`;

/** Pixels of shot `a` darker than shot `b` by more than 10 (sum of channels) and brighter by the same, and the bounding box of the darker ones. */
const compareJs = (a: string, b: string): string => `(() => {
  const A = window.__shots[${JSON.stringify(a)}], B = window.__shots[${JSON.stringify(b)}];
  let darker = 0, brighter = 0, x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
  for (let i = 0; i < A.buf.length; i += 4) {
    const d = (A.buf[i] + A.buf[i + 1] + A.buf[i + 2]) - (B.buf[i] + B.buf[i + 1] + B.buf[i + 2]);
    if (d < -10) { darker++; const p = i / 4, x = p % A.w, y = (p / A.w) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } else if (d > 10) brighter++;
  }
  return { darker, brighter, bbox: darker ? [x0, y0, x1, y1] : null };
})()`;

const READ_JS = `(() => {
  const h = window.__ac.acgl2, inst = h && h.debugInstance && h.debugInstance();
  const gd = (window.__ac && window.__ac.gfxDebug) || window.gfxDebug, g = gd && gd.info ? gd.info() : null;
  if (!inst) return { err: 'no instance', knobs: h ? h.knobs : null };
  const w = inst.world, cf = w ? w.casterFlags : null;
  let near = 0, far = 0, clip = 0, total = 0;
  if (cf && w) for (let i = 0; i < w.partLimit; i++) { const f = cf[i]; if (f) total++; if (f & 1) near++; if (f & 2) far++; if (f & 4) clip++; }
  let dynAlive = 0, dynPosed = 0, dynFlagged = 0, dynListed = 0, dynNoNear = 0;
  if (w && w.dyn) for (let i = 0; i < w.dynCap; i++) {
    if (!w.alive[i]) continue; dynAlive++;
    const posed = w.dyn.isRowPosed(i), f = w.casterFlags[i];
    if (posed) dynPosed++; if (f) dynFlagged++; else if (posed) dynNoNear++;
  }
  const info = window.acDebug && window.acDebug.acgl2Info ? window.acDebug.acgl2Info() : null;
  const cur = w ? w.casters : null; let listed = 0;
  if (cur) { cur.begin(0); for (let i = cur.next(); i >= 0; i = cur.next()) { listed++; if (w && i < w.dynCap) dynListed++; } }
  return { enabled: h.enabled, shadowKnob: h.knobs.shadow, threeOffKnob: h.knobs.threeOff, noPorted: h.knobs.noPorted, worldShadowCasters: w && w.stats ? w.stats.shadowCasters : null, shadowStats: inst.shadowStats ? JSON.parse(JSON.stringify(inst.shadowStats)) : null,
    partLimit: w ? w.partLimit : null, flaggedParts: total, nearParts: near, farParts: far, clipParts: clip, nearListedNow: listed, dyn: { dynCap: w ? w.dynCap : null, alive: dynAlive, posed: dynPosed, flagged: dynFlagged, posedNoCaster: dynNoNear, listedApprox: dynListed }, objects: info ? info.objects : null,
    threeShadows: g && g.shadows ? JSON.parse(JSON.stringify(g.shadows)) : null, hasCasterBitsFn: !!(w && w.store && w.store.casterBits), hasBatchCasterFn: !!(w && w.store && w.store.batchCaster) };
})()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'shadowprobe');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000'));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const out: Record<string, unknown> = { scenario: scenarioName };
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[shadowprobe] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.setAcgl2 === 'function' && window.__ac && window.__ac.acgl2)`);
      if (!has) { log('[shadowprobe] the page has no acgl2 contract'); return 3; }
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[shadowprobe] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) { log('[shadowprobe] the game loop callback was not found'); return 3; }
      out.beforeOn = await page.evaluate(READ_JS);
      await page.evaluate(`window.acDebug.setAcgl2(true)`);
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        await page.waitForTimeout(1000);
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
      }
      out.built = built;
      await page.waitForTimeout(8000);
      await page.evaluate(FRAMES_JS(8));
      out.shadowOn = await page.evaluate(READ_JS);
      const png = (u: unknown): Buffer => Buffer.from(String(u).replace(/^data:image\/png;base64,/, ''), 'base64');
      writeFileSync(join(dir, 'shot-on.png'), png(await page.evaluate(shotTask(6, 'on'))));
      writeFileSync(join(dir, 'shot-on2.png'), png(await page.evaluate(shotTask(6, 'on2'))));
      await page.evaluate(`window.__ac.acgl2.knobs.shadow = false`);
      await page.evaluate(FRAMES_JS(8));
      out.shadowOff = await page.evaluate(READ_JS);
      writeFileSync(join(dir, 'shot-off.png'), png(await page.evaluate(shotTask(6, 'off'))));
      out.onVsOff = await page.evaluate(compareJs('on', 'off'));
      out.onVsOn2 = await page.evaluate(compareJs('on', 'on2')); // the control: the same arm twice (live animation and the clock)
      await page.evaluate(`window.acDebug.setAcgl2(false)`);
      writeFileSync(join(dir, 'shadow-probe.json'), JSON.stringify(out, null, 2) + '\n');
      log(`[shadowprobe] wrote ${join(dir, 'shadow-probe.json')}`);
      console.log(JSON.stringify(out));
      return 0;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-shadow-probe\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[shadowprobe] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
