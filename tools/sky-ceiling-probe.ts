/**
 * sky-ceiling-probe - the survey behind BLOOM_SKY_CEILING (packages/renderer/src/dreamweave/gfx/post/bloom.ts): the brightest SKY
 * texel the bloom's high pass reads, i.e. the raw luminance in the linear HDR scene target (the first HalfFloat render target the
 * frame binds), before the grade and the tone map.
 *
 * What it measures: at Holtburg (the gfx-ab scenes' place), on one preset (default medium, the preset the ceiling was set from),
 * for every day group of the region (20 in the EoL dats; --groups narrows it) x each frozen time of day (--times, default
 * 0.3,0.4,0.5,0.6,0.7) x 16 views (8 azimuths at altitudes 4 and 30 degrees): render the frame and read the scene target, render
 * again with the sky set hidden and read again; a texel is sky where hiding the sky changed it. Per view it reports the max, the
 * 99.9th and the 99th percentile of the Rec. 709 luminance over sky texels (and the RGB of the max), logs the max per group, and
 * writes every view to verification/sky-ceiling/<label>.json. The 2026-12-02 numbers in BLOOM_SKY_CEILING's comment (99.9th
 * percentile at most 2.05, 99th at most 1.55, the sun's core 3.67) came from this tool, Medium, times 0.3 / 0.5 / 0.7.
 * Weather is off; the sky-cell particle emitters are not hidden (they draw in both renders, so the sky test is the sky set only).
 *
 * How to run (a staff account, a live server and a GPU browser, like gfx-ab):
 *
 *   AC_BASE=http://localhost:<vite port>/ AC_BRIDGE=ws://127.0.0.1:9090 AC_DW_FILES_DIR=<dats> \
 *     npx tsx tools/sky-ceiling-probe.ts --attach <cdp url> --label <name> [--groups 0,4,5] [--times 0.3,0.5,0.7] [--preset medium]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { adminCommand, enterWorld, REPO, sessionArgs, waitFor } from './lib/game-session.ts';

(globalThis as unknown as { __name: (f: unknown) => unknown }).__name = (f) => f;
const log = (m: string): void => console.error(`[sky-ceiling] ${m}`);
const arg = (name: string, dflt: string): string => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : dflt; };
const TELEPORT = '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785';

const VIEW_JS = (az: number, alt: number): string => `(() => {
  const ac = window.__ac; const sm = ac.sceneManager; const sky = ac.skybox; const cam = sm.camera; const r = sm.renderer;
  const half = (h) => { const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff; return e === 0 ? s * f * 5.960464477539063e-8 : e === 31 ? (f ? NaN : s * Infinity) : s * Math.pow(2, e - 15) * (1 + f / 1024); };
  const q = cam.quaternion.clone(), fov = cam.fov, up = cam.up.clone();
  const grab = () => {
    let rt = null; const orig = r.setRenderTarget;
    r.setRenderTarget = function (t, ...rest) { if (!rt && t && t.texture && t.texture.type === 1016) rt = t; return orig.call(this, t, ...rest); };
    try { sm.render(); } finally { r.setRenderTarget = orig; }
    if (!rt) return null;
    const px = new Uint16Array(rt.width * rt.height * 4);
    r.readRenderTargetPixels(rt, 0, 0, rt.width, rt.height, px);
    return { px, w: rt.width, h: rt.height };
  };
  try {
    const D = Math.PI / 180, a = ${az} * D, b = ${alt} * D;
    cam.up.set(0, 1, 0);
    cam.lookAt(cam.position.x + Math.sin(a) * Math.cos(b), cam.position.y + Math.sin(b), cam.position.z + Math.cos(a) * Math.cos(b));
    cam.updateMatrixWorld(true);
    sm.render();
    const A = grab(); if (!A) return { err: 'no HalfFloat scene target (preset without hdr?)' };
    const g = sky.skyObjectsGroup, m = sky.skyObject; const gv = g.visible, mv = m.visible;
    g.visible = false; m.visible = false;
    let B; try { B = grab(); } finally { g.visible = gv; m.visible = mv; }
    const lum = []; let n = 0, max = 0, maxRgb = null;
    for (let i = 0; i < A.px.length; i += 4) {
      if (A.px[i] === B.px[i] && A.px[i + 1] === B.px[i + 1] && A.px[i + 2] === B.px[i + 2]) continue;
      const rr = half(A.px[i]), gg = half(A.px[i + 1]), bb = half(A.px[i + 2]);
      const l = 0.2126 * rr + 0.7152 * gg + 0.0722 * bb; n++; lum.push(l);
      if (l > max) { max = l; maxRgb = [rr, gg, bb]; }
    }
    lum.sort((x, y) => x - y);
    return { az: ${az}, alt: ${alt}, skyTexels: n, max, maxRgb, p999: n ? lum[Math.floor(n * 0.999)] : 0, p99: n ? lum[Math.floor(n * 0.99)] : 0, w: A.w, h: A.h };
  } finally { cam.quaternion.copy(q); cam.up.copy(up); cam.fov = fov; cam.updateProjectionMatrix(); cam.updateMatrixWorld(true); }
})()`;

async function main(): Promise<number> {
  const label = arg('--label', `ceiling-${Date.now()}`);
  const preset = arg('--preset', 'medium');
  const times = arg('--times', '0.3,0.4,0.5,0.6,0.7').split(',').map(Number);
  let browser: Browser | null = null; let page: Page | null = null;
  try {
    const entered = await enterWorld({ ...sessionArgs(), gpu: true, timeoutMs: 420_000, settleMs: 5000, role: 'perf', needsStaff: true });
    browser = entered.browser; page = entered.page;
    log('in world');
    const before = (await page.evaluate('window.acDebug.collisionState()')) as { x: number; z: number };
    await adminCommand(page, TELEPORT);
    await waitFor(page, `(() => { const c = window.acDebug.collisionState(); return !!c && (Math.abs(c.x - ${before.x}) > 5 || Math.abs(c.z - ${before.z}) > 5); })()`, { timeoutMs: 30_000, pollMs: 500, reloadEveryMs: 0 });
    await page.waitForTimeout(8000);
    await page.evaluate(`window.__ac.gfx.setPreset(${JSON.stringify(preset)}, { persist: false, clearOverrides: true })`);
    await page.evaluate('window.__ac.skybox.setWeatherEnabled(false)');
    const nGroups = (await page.evaluate('window.__ac.skybox.dayGroups.length')) as number;
    const groups = arg('--groups', '') ? arg('--groups', '').split(',').map(Number) : [...Array(nGroups).keys()];
    const out: unknown[] = [];
    for (const g of groups) {
      await page.evaluate(`window.acDebug.pinDayGroup(${g})`);
      let gmax = 0; let gat: unknown = null;
      for (const t of times) {
        await page.evaluate(`window.acDebug.freezeTimeOfDay(${t})`);
        await page.waitForTimeout(800);
        for (const alt of [4, 30]) for (let az = 0; az < 360; az += 45) {
          const r = (await page.evaluate(VIEW_JS(az, alt))) as { err?: string; max: number; name?: string } & Record<string, unknown>;
          if (r.err) throw new Error(r.err);
          out.push({ group: g, time: t, ...r });
          if (r.max > gmax) { gmax = r.max; gat = { t, ...r }; }
        }
      }
      log(`group ${g}: max sky luminance ${gmax.toFixed(4)} at ${JSON.stringify(gat)}`);
    }
    const dir = join(REPO, 'verification', 'sky-ceiling');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${label}.json`), JSON.stringify(out));
    await page.evaluate('window.acDebug.pinDayGroup(null)');
    return 0;
  } catch (e) {
    log(`error: ${(e as Error).stack ?? e}`);
    return 1;
  } finally {
    if (page) await page.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
}

main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(1); });
