/**
 * acgl2-live-canvas-check: the live check of the three-free world canvas (C13b, scene/WorldCanvas.ts). It boots a scenario, waits for acgl2 to be built, then reads what the real
 * page's canvas and context are and exercises the paths the canvas owns:
 *
 *   1. context attributes of the live context (alpha, depth, stencil, premultipliedAlpha, preserveDrawingBuffer, powerPreference, failIfMajorPerformanceCaveat) against the values
 *      three r186's WebGLRenderer constructor used (tests/verify-world-canvas.ts pins the same list on a fake);
 *   2. frame pacing: how many world frames the draw hook ran in a fixed window (the hook is wrapped in the page for the count);
 *   3. resize: the viewport changes, the drawing buffer must follow floor(CSS size * pixel ratio) and frames must go on;
 *   4. screenshot / readback: the canvas lights up and encodes to a PNG;
 *   5. context loss and restore (WEBGL_lose_context): loseContext must raise `webglcontextlost` AND restoreContext must bring the context back, which only happens when the lost
 *      event was default-prevented (WorldCanvas does it); after the restore acgl2 must rebuild (built, healthOk) and draw again.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-canvas-check.ts --scenario eastham-square-classic --label c13b-canvas --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/canvas-check.json` and `canvas.png`. Exit 0 all checks passed, 4 a check failed, 3 the page did not load or has no acgl2 contract. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS, READ_JS } from './lib/acgl2-live-read.ts';

/** What three r186's WebGLRenderer constructor asked for (SceneManager passed stencil true); `antialias` is the one attribute that varies with the GPU. */
export const EXPECTED_ATTRIBUTES = {
  alpha: true, depth: true, stencil: true, premultipliedAlpha: true, preserveDrawingBuffer: false, powerPreference: 'default', failIfMajorPerformanceCaveat: false,
} as const;

const COUNT_FRAMES_JS = `(() => {
  const sm = window.__ac.sceneManager;
  if (!window.__c13bWrapped && sm.worldDrawHook) {
    const h = sm.worldDrawHook; window.__c13bFrames = 0; window.__c13bWrapped = true;
    sm.worldDrawHook = function () { window.__c13bFrames++; return h.apply(this, arguments); };
  }
  return window.__c13bWrapped === true;
})()`;

const ATTRS_JS = `(() => {
  const sm = window.__ac.sceneManager, gl = sm.renderer.getContext(), a = gl.getContextAttributes();
  const c = sm.renderer.domElement;
  return { attrs: a, canvas: { width: c.width, height: c.height, clientWidth: c.clientWidth, clientHeight: c.clientHeight }, pixelRatio: sm.renderer.getPixelRatio(),
    drawingBuffer: { w: gl.drawingBufferWidth, h: gl.drawingBufferHeight }, maxAnisotropy: sm.renderer.getMaxAnisotropy(), lost: gl.isContextLost(),
    extensions: ['EXT_color_buffer_float', 'EXT_color_buffer_half_float', 'OES_texture_float_linear', 'WEBGL_lose_context'].map((n) => [n, !!gl.getExtension(n)]) };
})()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square-classic'), label = flag('label', 'c13b-canvas');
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
      if (!went.arrived) { log(`[canvas-check] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.acgl2Info === 'function' && window.__ac && window.__ac.acgl2 && window.__ac.sceneManager)`);
      if (!has) { log('[canvas-check] the page has no acgl2 contract (a player build, or acgl2 did not install)'); return 3; }
      const waitBuilt = async (): Promise<boolean> => {
        for (let i = 0; i < 40; i++) {
          if (await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean) return true;
          await page.waitForTimeout(1000);
        }
        return false;
      };
      const built = await waitBuilt();
      await page.waitForTimeout(4000);
      const checks: Record<string, boolean> = {};
      const out: Record<string, unknown> = { scenario: scenarioName, built };

      // 1. the live context's attributes
      const a = await page.evaluate(ATTRS_JS) as { attrs: Record<string, unknown>; canvas: { width: number; height: number; clientWidth: number; clientHeight: number }; pixelRatio: number; lost: boolean };
      out.context = a;
      checks.attributes = Object.entries(EXPECTED_ATTRIBUTES).every(([k, v]) => a.attrs[k] === v) && typeof a.attrs.antialias === 'boolean';
      checks.bufferMatchesCss = a.canvas.width === Math.floor(a.canvas.clientWidth * a.pixelRatio) && a.canvas.height === Math.floor(a.canvas.clientHeight * a.pixelRatio);

      // 2. frame pacing
      checks.hookWrapped = await page.evaluate(COUNT_FRAMES_JS) as boolean;
      const count = async (ms: number): Promise<number> => {
        const f0 = await page.evaluate(`window.__c13bFrames`) as number;
        await page.waitForTimeout(ms);
        return (await page.evaluate(`window.__c13bFrames`) as number) - f0;
      };
      const frames2s = await count(2000);
      out.pacing = { framesIn2s: frames2s };
      checks.framesRun = frames2s > 5;

      // 3. resize: SceneManager.resize is what the window resize handler calls (the PerfPage seam has no viewport control), so drive it directly: a smaller CSS size, then a pixel ratio change, then back.
      const resized: unknown[] = [];
      const orig = { w: a.canvas.clientWidth, h: a.canvas.clientHeight };
      const steps: Array<{ name: string; js: string; want: (r: { pixelRatio: number }) => [number, number] }> = [
        { name: 'smaller', js: `window.__ac.sceneManager.resize(${Math.max(320, orig.w - 301)}, ${Math.max(200, orig.h - 123)})`, want: (r) => [Math.floor(Math.max(320, orig.w - 301) * r.pixelRatio), Math.floor(Math.max(200, orig.h - 123) * r.pixelRatio)] },
        { name: 'half pixel ratio', js: `window.__ac.sceneManager.renderer.setPixelRatio(0.5)`, want: () => [Math.floor(Math.max(320, orig.w - 301) * 0.5), Math.floor(Math.max(200, orig.h - 123) * 0.5)] },
        { name: 'restored', js: `(() => { window.__ac.sceneManager.renderer.setPixelRatio(${a.pixelRatio}); window.__ac.sceneManager.resize(${orig.w}, ${orig.h}); })()`, want: (r) => [Math.floor(orig.w * r.pixelRatio), Math.floor(orig.h * r.pixelRatio)] },
      ];
      checks.resize = true;
      for (const st of steps) {
        await page.evaluate(st.js);
        await page.waitForTimeout(1200);
        const r = await page.evaluate(ATTRS_JS) as { canvas: { width: number; height: number; clientWidth: number; clientHeight: number }; pixelRatio: number; drawingBuffer: { w: number; h: number } };
        const frames = await count(1000);
        const [ww, hh] = st.want(r);
        const follows = r.canvas.width === ww && r.canvas.height === hh && r.drawingBuffer.w === ww && r.drawingBuffer.h === hh;
        resized.push({ step: st.name, canvas: r.canvas, drawingBuffer: r.drawingBuffer, pixelRatio: r.pixelRatio, want: [ww, hh], follows, framesIn1s: frames });
        if (!follows || frames < 1) checks.resize = false;
      }
      out.resize = resized;

      // 4. screenshot / readback
      const cap = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null; lit: number };
      const hasPng = typeof cap.url === 'string' && cap.url.startsWith('data:image/png;base64,');
      if (hasPng) writeFileSync(join(dir, 'canvas.png'), Buffer.from((cap.url as string).slice(22), 'base64'));
      out.readback = { png: hasPng, litFraction: cap.lit };
      checks.readback = hasPng && cap.lit > 0.2;

      // 5. context loss and restore
      const loss = await page.evaluate(`(async () => {
        const sm = window.__ac.sceneManager, gl = sm.renderer.getContext(), c = sm.renderer.domElement;
        const ext = gl.getExtension('WEBGL_lose_context');
        if (!ext) return { error: 'no WEBGL_lose_context' };
        const ev = []; c.addEventListener('webglcontextlost', (e) => ev.push({ t: 'lost', prevented: e.defaultPrevented })); c.addEventListener('webglcontextrestored', () => ev.push({ t: 'restored' }));
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const f0 = window.__c13bFrames;
        ext.loseContext(); await sleep(800);
        const lostDuring = gl.isContextLost(), framesWhileLost = window.__c13bFrames - f0;
        ext.restoreContext(); await sleep(3000);
        return { ev, lostDuring, framesWhileLost, lostAfter: gl.isContextLost() };
      })()`) as { error?: string; ev?: Array<{ t: string; prevented?: boolean }>; lostDuring?: boolean; framesWhileLost?: number; lostAfter?: boolean };
      const rebuilt = await waitBuilt();
      await page.waitForTimeout(3000);
      const after = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null; lit: number };
      const afterFrames = await count(1500);
      const reading = await page.evaluate(READ_JS) as { enabled: boolean | null; stats: { draws?: number } | null };
      out.contextLoss = { ...loss, rebuilt, litAfterRestore: after.lit, framesAfterRestore: afterFrames, drawsAfterRestore: reading.stats?.draws ?? 0 };
      checks.lossRaised = loss.error === undefined && loss.lostDuring === true && (loss.ev ?? []).some((e) => e.t === 'lost' && e.prevented === true);
      checks.framesGoOnWhileLost = (loss.framesWhileLost ?? 0) > 0; // a lost context makes every frame a clear; the page keeps running
      checks.restored = loss.lostAfter === false && (loss.ev ?? []).some((e) => e.t === 'restored');
      checks.drawsAfterRestore = rebuilt && afterFrames > 5 && after.lit > 0.2 && (reading.stats?.draws ?? 0) > 0 && reading.enabled === true;

      const msgs = await page.evaluate(`(window.__acgl2ProbeMsgs || []).filter((m) => m.type !== 'log').slice(0, 20)`) as Array<{ type: string; text: string }>;
      out.consoleErrors = msgs;
      out.checks = checks;
      const ok = Object.values(checks).every(Boolean);
      out.ok = ok;
      writeFileSync(join(dir, 'canvas-check.json'), JSON.stringify(out, null, 2) + '\n');
      log(`[canvas-check] ok=${ok} checks=${JSON.stringify(checks)} framesIn2s=${frames2s} attrs=${JSON.stringify(a.attrs)}`);
      return ok ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-canvas-check\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[canvas-check] ${(e as Error).stack ?? String(e)}`); return 1; }).then((code) => { process.exit(code); });
}
