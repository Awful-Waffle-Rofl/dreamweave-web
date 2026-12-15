/**
 * acgl2-sky-probe-view: the live look at the sky probe (F2, packages/acgl2/src/sky/SkyProbe.ts), debug build. The probe has no host consumer, so this tool creates one through
 * `page.evaluate` on the live instance (`__ac.acgl2.debugInstance().createSkyProbe(...)`): a water-config probe (128 px, 0.5 s) runs for a few seconds of real frames, then its six faces are
 * read back into a cube-cross PNG (`probe-cube.png`) and the world frame of the same moment is captured (`world.png`). It measures nothing: the per-frame cost of a face is for the first
 * consumer's PR to measure with tools/gfx-ab.ts (a probe with a zero period draws a face every frame, the worst case).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-sky-probe-view.ts --scenarios eastham-square-classic,eastham-square-night --label f2-view --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/<scenario>/{probe.json,probe-cube.png,world.png}`. Exit 0 when every scenario ran, 3 when the page did not load or has no acgl2 contract. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS } from './lib/acgl2-live-read.ts';

/** Page task: a water probe at its own cadence for `ms` of real frames, then the six faces as a cube cross (row 0 of a face's texels at the top, the way a cube image is stored). */
const effectJs = (ms: number): string => `(async () => {
  const ac = window.__ac, inst = ac.acgl2.debugInstance(), gl = inst.gl;
  const p = inst.createSkyProbe({ size: 128, periodS: 0.5, mipmaps: true, stars: 'scaled', excludeWeather: true });
  if (!p) return { error: 'createSkyProbe returned null' };
  await new Promise((r) => setTimeout(r, ${ms}));
  const state = JSON.parse(JSON.stringify(p.state));
  const S = 128, cv = document.createElement('canvas'); cv.width = S * 4; cv.height = S * 3;
  const c2 = cv.getContext('2d'); c2.fillStyle = '#202020'; c2.fillRect(0, 0, cv.width, cv.height);
  // face order of the GL cube: +X -X +Y -Y +Z -Z; the cross: row 0 +Y, row 1 -X +Z +X -Z, row 2 -Y
  const at = [[2, 1], [0, 1], [1, 0], [1, 2], [1, 1], [3, 1]];
  const fb = gl.createFramebuffer(); const prev = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
  const sums = [];
  for (let f = 0; f < 6; f++) {
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + f, p.texture, 0);
    const buf = new Uint8Array(S * S * 4); gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    let s = 0; for (let i = 0; i < S * S; i++) s += buf[i * 4] + buf[i * 4 + 1] + buf[i * 4 + 2];
    sums.push(Math.round(s / (S * S * 3)));
    const img = new ImageData(new Uint8ClampedArray(buf), S, S); c2.putImageData(img, at[f][0] * S, at[f][1] * S);
  }
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prev); gl.deleteFramebuffer(fb);
  const out = { state, ready: p.ready, meanLevelPerFace: sums, url: cv.toDataURL('image/png') };
  p.dispose();
  return out;
})()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const names = flag('scenarios', 'eastham-square-classic').split(',').filter(Boolean);
  const label = flag('label', 'acgl2-sky-probe-view'), runsDir = flag('runs-dir', DEFAULT_RUNS_DIR);
  const settleMs = Number(flag('settle-ms', '8000')), effectMs = Number(flag('effect-ms', '3500'));
  const deps = defaultDeps(log, { argv });
  const root = join(resolve(runsDir), label);
  mkdirSync(root, { recursive: true });
  return deps.runLive(async () => {
    let code = 0;
    for (const name of names) {
      const scenario = deps.loadScenario(name);
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      const session = await deps.openSession(scenario);
      const page = session.page;
      try {
        const went = await deps.goto(page, scenario);
        if (!went.arrived) { log(`[sky-probe-view] ${name}: ${gotoFailureText(went)}`); code = 3; continue; }
        await page.waitForTimeout(settleMs);
        await page.evaluate(CAPTURE_CONSOLE_JS);
        const has = await page.evaluate(`!!(window.__ac && window.__ac.acgl2 && typeof window.__ac.acgl2.debugInstance === 'function' && window.__ac.sceneManager)`);
        if (!has) { log(`[sky-probe-view] ${name}: the page has no acgl2 contract (a player build, or acgl2 did not install)`); code = 3; continue; }
        let built = false;
        for (let i = 0; i < 40 && !built; i++) {
          built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
          if (!built) await page.waitForTimeout(1000);
        }
        await page.waitForTimeout(8000); // the world feed streams its blocks in over frames
        const sealed = await page.evaluate(`!!(window.__ac.skybox && window.__ac.skybox.isSealedInterior)`) as boolean;
        // the effect: the probe's faces and the world frame of the same moment
        const eff = await page.evaluate(effectJs(effectMs)) as { error?: string; state?: unknown; ready?: boolean; meanLevelPerFace?: number[]; url?: string };
        if (typeof eff.url === 'string' && eff.url.startsWith('data:image/png;base64,')) writeFileSync(join(dir, 'probe-cube.png'), Buffer.from(eff.url.slice(22), 'base64'));
        const cap = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null };
        if (typeof cap.url === 'string' && cap.url.startsWith('data:image/png;base64,')) writeFileSync(join(dir, 'world.png'), Buffer.from(cap.url.slice(22), 'base64'));
        const msgs = await page.evaluate(`(window.__acgl2ProbeMsgs || []).filter((m) => m.type === 'error' || m.type === 'pageerror' || m.type === 'rejection').slice(0, 10)`);
        const out = { scenario: name, sealed, effect: { error: eff.error, state: eff.state, ready: eff.ready, meanLevelPerFace: eff.meanLevelPerFace }, pageErrors: msgs };
        writeFileSync(join(dir, 'probe.json'), JSON.stringify(out, null, 2) + '\n');
        log(`[sky-probe-view] ${name}  effect: ready=${eff.ready} state=${JSON.stringify(eff.state)} mean level per face ${JSON.stringify(eff.meanLevelPerFace)} errors=${JSON.stringify(msgs)}`);
      } finally {
        try { await session.close(); } finally { await deps.closeOwnPages(); }
      }
    }
    return code;
  });
}

if (process.argv[1] && /acgl2-sky-probe-view\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[sky-probe-view] ${(e as Error).stack ?? String(e)}`); return 1; }).then((code) => { process.exit(code); });
}
