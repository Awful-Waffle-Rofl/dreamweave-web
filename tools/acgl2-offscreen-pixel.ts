/**
 * Pixel proof for the offscreen-held verdict: at one scene (eastham-square High) with `knobs.threeOff` on, is the frame the same with the offscreen-objects feature on (the page default)
 * and forced off? If the two frames differ, a server object the feature holds outside the frustum (or in a cell the flood does not reach) is a visible gap, not a no-pixel one.
 * Frames come from the game loop's own frame (so offscreen-objects' decide and draw run), one synchronous page task per capture, clock and Math.random held:
 *   A  offscreen on, B  offscreen forced off, A2  offscreen on again (the noise control: A and A2 must match, or the proof says nothing).
 * It also reports where the hooked objects (--wcids) project on screen, and how many roots the feature held in the frame.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-offscreen-pixel.ts --scenario eastham-square --wcids 475,412 [--warm 40] [--runs-dir runs-acgl2]
 * Output: <runs-dir>/offscreen-pixel-<scenario>/{offscreen-on.png, offscreen-off.png, offscreen-on-again.png, diff.png, result.json}
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

/** One page task: the three captures and the comparison. No backticks inside. */
const proofJs = (wcids: number[], warm: number, rounds: number): string => `(() => {
  const T = window.__twin, ac = window.__ac, dbg = window.acDebug;
  if (!T || typeof T.loop !== 'function') return { ok: false, why: 'no game loop hook' };
  const sm = ac.sceneManager, gl = sm.renderer.getContext(), kn = ac.acgl2 && ac.acgl2.knobs;
  if (!kn) return { ok: false, why: 'no acgl2 knobs' };
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const realRaf = window.requestAnimationFrame, realRandom = Math.random;
  const keepThreeOff = kn.threeOff;
  let seed = 0x9e3779b9;
  const reseed = () => { seed = 0x9e3779b9; };
  Math.random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const frame = () => { reseed(); window.requestAnimationFrame = () => 0; try { T.loop(0); } finally { window.requestAnimationFrame = realRaf; } };
  const shot = (buf) => { frame(); gl.finish(); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf); };
  const mk = () => new Uint8Array(w * h * 4);
  const out = { ok: true, w, h };
  try {
    dbg.setAcgl2(true);
    kn.threeOff = true;
    const settle = (n) => { for (let i = 0; i < n; i++) frame(); };
    const A = mk(), B = mk(), A2 = mk(), C = mk();
    dbg.setOffscreenObjects(null);
    settle(${warm});
    const sA = dbg.setOffscreenObjects();
    shot(A);
    out.heldOn = { suppressedNow: sA.suppressedNow, on: sA.on };
    // The roots the feature holds in frame A (the mark persists until the next decide), with where they project, and which of them are the wanted wcids.
    const wantSet = new Set(${JSON.stringify(wcids)});
    const markOf = (m) => { for (const sym of Object.getOwnPropertySymbols(m)) { if (String(sym.description) === 'dwOffscreenSuppressed') return m[sym] === true; } return false; };
    const suppressed = [];
    for (const [guid, o] of ac.serverObjectManager.getAllObjects()) {
      if (!o.mesh || !markOf(o.mesh)) continue;
      const p = o.mesh.getWorldPosition(new o.mesh.position.constructor()).project(sm.camera);
      suppressed.push({ guid, wcid: o.weenieClassId, name: String(o.name || ''), target: wantSet.has(o.weenieClassId), ndc: [Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100, Math.round(p.z * 100) / 100], mesh: o.mesh });
    }
    out.suppressed = suppressed.map((e) => ({ guid: e.guid, wcid: e.wcid, name: e.name, target: e.target, ndc: e.ndc }));
    dbg.setOffscreenObjects(false);
    settle(${warm});
    shot(B);
    out.heldOff = { suppressedNow: dbg.setOffscreenObjects().suppressedNow };
    // C: offscreen forced off, but ONLY the wanted suppressed roots locked invisible: B vs C is what those roots draw; C vs A is what the other held roots draw.
    const locked = [];
    for (const e of suppressed) if (e.target) { const m = e.mesh, d = Object.getOwnPropertyDescriptor(m, 'visible'); locked.push([m, d]); Object.defineProperty(m, 'visible', { configurable: true, enumerable: true, get() { return false; }, set() {} }); }
    try { settle(${warm}); shot(C); } finally { for (const [m, d] of locked) { delete m.visible; if (d) Object.defineProperty(m, 'visible', d); else m.visible = true; } }
    out.lockedTargets = locked.length;
    dbg.setOffscreenObjects(null);
    settle(${warm});
    shot(A2);
    const cmp = (X, Y) => { let n = 0, big = 0, max = 0, x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = (y * w + x) * 4, d = Math.max(Math.abs(X[o] - Y[o]), Math.abs(X[o + 1] - Y[o + 1]), Math.abs(X[o + 2] - Y[o + 2])); if (d > 0) { n++; if (d > 8) big++; if (d > max) max = d; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } } return { nDiff: n, nBig: big, maxd: max, bbox: n ? [x0, y0, x1, y1] : null }; };
    // Repeat the on / off comparison: one capture pair can differ from the next by a few edge pixels (a held creature's limb at the frustum edge), so the rounds say how often and where.
    out.rounds = [];
    for (let r = 0; r < ${rounds}; r++) {
      const R1 = mk(), R2 = mk();
      dbg.setOffscreenObjects(null); settle(${warm}); shot(R1);
      dbg.setOffscreenObjects(false); settle(${warm}); shot(R2);
      dbg.setOffscreenObjects(null);
      out.rounds.push(cmp(R1, R2));
    }
    const cam = sm.camera, want = new Set(${JSON.stringify(wcids)});
    out.objects = [];
    const som = ac.serverObjectManager;
    for (const [guid, o] of som.getAllObjects()) {
      if (!o.mesh || !want.has(o.weenieClassId)) continue;
      const p = o.mesh.getWorldPosition(new o.mesh.position.constructor()).project(cam);
      out.objects.push({ guid, wcid: o.weenieClassId, name: String(o.name || ''), ndc: [Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100, Math.round(p.z * 100) / 100], onScreen: p.x >= -1 && p.x <= 1 && p.y >= -1 && p.y <= 1 && p.z >= -1 && p.z <= 1 });
    }
    out.noise = cmp(A, A2);
    out.onVsOff = cmp(A, B);
    out.targetsOnly = cmp(B, C);
    out.othersOnly = cmp(A, C);
    const png = (fill) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const cx = c.getContext('2d'), img = cx.createImageData(w, h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = (y * w + x) * 4, t = ((h - 1 - y) * w + x) * 4, c3 = fill(o); img.data[t] = c3[0]; img.data[t + 1] = c3[1]; img.data[t + 2] = c3[2]; img.data[t + 3] = 255; } cx.putImageData(img, 0, 0); return c.toDataURL('image/png'); };
    out.png = {
      on: png((o) => [A[o], A[o + 1], A[o + 2]]),
      off: png((o) => [B[o], B[o + 1], B[o + 2]]),
      onAgain: png((o) => [A2[o], A2[o + 1], A2[o + 2]]),
      targets: png((o) => { const d = Math.max(Math.abs(B[o] - C[o]), Math.abs(B[o + 1] - C[o + 1]), Math.abs(B[o + 2] - C[o + 2])); return d > 0 ? [255, 0, 0] : [B[o] >> 2, B[o + 1] >> 2, B[o + 2] >> 2]; }),
      diff: png((o) => { const d = Math.max(Math.abs(A[o] - B[o]), Math.abs(A[o + 1] - B[o + 1]), Math.abs(A[o + 2] - B[o + 2])); return d > 0 ? [255, 0, 0] : [A[o] >> 2, A[o + 1] >> 2, A[o + 2] >> 2]; }),
    };
  } finally {
    Math.random = realRandom; window.requestAnimationFrame = realRaf; kn.threeOff = keepThreeOff;
    dbg.setOffscreenObjects(null); dbg.setAcgl2(false);
  }
  return out;
})()`;

async function main(): Promise<number> {
  const scenarioName = arg('scenario', 'eastham-square');
  const wcids = arg('wcids', '475,412').split(',').map(Number);
  const warm = Number(arg('warm', '40'));
  const runsDir = resolve(arg('runs-dir', 'runs-acgl2'));
  const log = (s: string): void => { console.error(s); };
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  const scenario = deps.loadScenario(scenarioName);
  return deps.runLive(async () => {
    let session: Awaited<ReturnType<typeof deps.openSession>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const page = session.page;
      const went = await deps.goto(page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[offscreen-pixel] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[offscreen-pixel] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) { log('[offscreen-pixel] game loop not found'); return 3; }
      if ((await prebuildAcgl2(page, log)) !== 'built') { log('[offscreen-pixel] acgl2 not built'); return 3; }
      const r = await page.evaluate(proofJs(wcids, warm, Number(arg('rounds', '4')))) as { ok: boolean; why?: string; png?: Record<string, string> } & Record<string, unknown>;
      if (!r.ok || !r.png) { log(`[offscreen-pixel] ${r.why ?? 'no result'}`); return 3; }
      const dir = join(runsDir, `offscreen-pixel-${scenarioName}`);
      mkdirSync(dir, { recursive: true });
      const save = (name: string, v: string): void => writeFileSync(join(dir, name), Buffer.from(v.replace(/^data:image\/png;base64,/, ''), 'base64'));
      save('offscreen-on.png', r.png['on']); save('offscreen-off.png', r.png['off']); save('offscreen-on-again.png', r.png['onAgain']); save('diff.png', r.png['diff']); save('diff-targets-only.png', r.png['targets']);
      const { png: _png, ...result } = r;
      writeFileSync(join(dir, 'result.json'), JSON.stringify(result, null, 1) + '\n');
      log(`[offscreen-pixel] ${JSON.stringify(result)}`);
      return 0;
    } finally {
      try { if (session) await session.page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined); } finally {
        try { await session?.close(); } finally { await deps.closeOwnPages(); }
      }
    }
  });
}

void main().catch((e: unknown) => { console.error(`[offscreen-pixel] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
  const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
  await exitAfterClosingOwnPages(code);
});
