/**
 * acgl2-portal-tunnel-probe (C9): drive the REAL client through portal hops with acgl2 on and MEASURE the tunnel, which acgl2 now draws on the main thread
 * (the three.js tunnel froze 433 ms to 1.9 s on a main-thread stall; the worker tunnel that fixed that is deleted):
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-portal-tunnel-probe.ts [--from a9b4-census] [--to eastham-square] [--hops 3] [--label acgl2-tunnel] [--runs-dir runs-acgl2]
 *
 * Sequence: open the `--from` scenario, switch acgl2 on, wait for it to be built, install a per-frame sampler and a long-task observer in the page, then
 * hop to `--to` and back, `--hops` times in all (each scenario goto is a real teleport: an arrival tunnel). Per hop: the first frame the tunnel was mounted
 * (GameUI), the frames the sampler saw in the tunnel's first TUNNEL_WINDOW_MS, the longest gap between them, the long tasks (>= 50 ms) that started in that
 * window, and how many tunnel frames acgl2 drew (`portalTunnel.drawCount`). A canvas capture is taken ~SHOT_AFTER_MS into the tunnel of each hop
 * (`<label>/tunnel-hop<N>.png`): view it, the verdict does not judge pixels.
 * The probe asks for `?portalworker=0` (the capture is read from the main thread's own `draw`, which a worker's tunnel does not make). With
 * `--param portalworker=1` a worker draws most of the tunnel: its frames are counted too (`portalTunnel.workerFrames`). Per hop the output also has every
 * state up to the world zoom-in (3 to 6): its time, the longest main-thread frame gap, the long tasks that started in it and the worker's frames. These are
 * main-thread readings; whether the PICTURE moved is tools/portal-tunnel-proof.ts.
 * Verdict (exit 0 = pass): every hop mounted a tunnel, acgl2 drew tunnel frames on every hop, and no hop's longest frame gap in the window passed HITCH_MS.
 * Output: `<runs-dir>/<label>/acgl2-tunnel.json`. Run it through tools/acgl2-live-twin.sh so a debug-build Vite is serving the page.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';

/**
 * The tunnel's first seconds are the measured window (the owner's freeze reports were at the hop start). It is also clipped at the first sampler row
 * in TunnelFadeOut or later (TUNNEL_EXIT_STATE): since the portal-space exit stopped padding (PR #853) an arrival's tunnel is only about 1.3 s up, so an
 * unclipped 2 s window would count the zoom-in's world frames as tunnel frames.
 */
const TUNNEL_WINDOW_MS = 2000;
/** TeleportAnimState.TunnelFadeOut: the window ends at the first row in this state or a later one (TunnelFadeOut 5, WorldFadeIn 6). */
const TUNNEL_EXIT_STATE = 5;
/** A frame gap over this in the window fails the run (the brief's "hop hitch over ~100 ms"). */
const HITCH_MS = 100;
/** The screenshot is taken this long after the tunnel mounted: inside the window and before the exit, which since PR #853 starts as little as 0.3 s after the position lands. */
const SHOT_AFTER_MS = 250;

/**
 * The screenshot: the page canvas has no preserved drawing buffer, so the pixels are read in the same call that drew the tunnel (a wrapped `portalTunnel.draw`),
 * on the next draw after `window.__tunWant` is set. Cleared back on `window.__tunShot` as a PNG data URL.
 */
const SHOT_HOOK_JS = `(() => {
  const pt = window.__ac.gameUI.uiHost.portalTunnel, gl = window.__ac.sceneManager.renderer.getContext();
  if (!pt || pt.__shotHooked) return !!pt;
  const orig = pt.draw; window.__tunShot = null; window.__tunWant = false;
  pt.draw = function () {
    const r = orig.apply(this, arguments);
    if (window.__tunWant && r) {
      window.__tunWant = false;
      const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, buf = new Uint8Array(w * h * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const ctx = c.getContext('2d'), img = ctx.createImageData(w, h);
      for (let y = 0; y < h; y++) img.data.set(buf.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
      ctx.putImageData(img, 0, 0);
      window.__tunShot = c.toDataURL('image/png');
    }
    return r;
  };
  pt.__shotHooked = true;
  return true;
})()`;

/** window.__tun: one row per animation frame, the long tasks, and one mark per hop. */
const SAMPLER_JS = `(() => {
  const rows = []; const longTasks = []; const marks = [];
  window.__tun = { rows, longTasks, marks, stop: false };
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) longTasks.push({ start: Math.round(e.startTime), dur: Math.round(e.duration) }); }).observe({ entryTypes: ['longtask'] }); } catch (e) { /* no longtask support */ }
  const tick = () => {
    const ui = window.__ac && window.__ac.gameUI;
    const pt = ui && ui.uiHost && ui.uiHost.portalTunnel;
    rows.push({ t: Math.round(performance.now() * 10) / 10, state: ui ? ui.portalSpaceState : null, mounted: ui ? (ui.tunnelMounted !== undefined ? !!ui.tunnelMounted : !!ui.portalSpaceCovering) : null, open: pt ? !!pt.isOpen : null, draws: pt ? pt.drawCount : null, worker: pt ? pt.workerFrames || 0 : null });
    if (!window.__tun.stop) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return true;
})()`;

export interface Row { t: number; state: number | null; mounted: boolean | null; open: boolean | null; draws: number | null; worker?: number | null }
interface LongTask { start: number; dur: number }

export interface HopStat {
  hop: number;
  to: string;
  mountedAt: number | null;
  frames: number;
  maxGapMs: number;
  meanGapMs: number;
  longTasks: LongTask[];
  drawsInWindow: number;
  /** Frames the worker reported drawn in the window (0 without `?portalworker=1`). */
  workerFramesInWindow: number;
  /** The hop's states 3 to 6, from the sampler rows until the animation is off again. */
  states: Record<number, StateStat>;
  /** Where the longest gap sits: ms after the tunnel mounted, and the teleport state on the frame that ended it (what dominates the hitch). */
  maxGapAtMs: number;
  maxGapState: unknown;
  /** Every gap over 40 ms in the window: [ms after mount, gap ms]. */
  gapsOver40: Array<[number, number]>;
}

/** One teleport state of a hop: how long, the longest main-thread frame gap ending in it, the long tasks that started in it, and the worker's frames. */
export interface StateStat { ms: number; maxGapMs: number; longTasks: number[]; workerFrames: number }

/** Pure: states 3 to 6 of the hop that starts at `rows[from]`. A state ends where the next row's state begins. */
export function stateStats(rows: readonly Row[], longTasks: readonly LongTask[]): Record<number, StateStat> {
  const out: Record<number, StateStat> = {};
  let started = false;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!, s = r.state;
    if (s === null || s === 0) { if (started) break; continue; }
    started = true;
    if (s < 3) continue;
    const next = rows[i + 1], prev = rows[i - 1];
    const st = (out[s] ??= { ms: 0, maxGapMs: 0, longTasks: [], workerFrames: 0 });
    const end = next?.t ?? r.t;
    st.ms = Math.round((st.ms + end - r.t) * 10) / 10;
    if (prev) st.maxGapMs = Math.max(st.maxGapMs, Math.round((r.t - prev.t) * 10) / 10);
    st.workerFrames += Math.max(0, (next?.worker ?? r.worker ?? 0) - (r.worker ?? 0));
    for (const l of longTasks) if (l.start >= r.t && l.start < end) st.longTasks.push(l.dur);
  }
  return out;
}

/** Pure: one hop's numbers from the sampler rows at or after `fromT` (the hop's start). */
export function hopStat(hop: number, to: string, rows: readonly Row[], longTasks: readonly LongTask[], fromT: number): HopStat {
  const after = rows.filter((r) => r.t >= fromT);
  const up = after.find((r) => r.mounted === true);
  if (!up) return { hop, to, mountedAt: null, frames: 0, maxGapMs: 0, meanGapMs: 0, longTasks: [], drawsInWindow: 0, workerFramesInWindow: 0, states: stateStats(after, longTasks), maxGapAtMs: 0, maxGapState: null, gapsOver40: [] };
  const exit = after.find((r) => r.t > up.t && typeof r.state === 'number' && r.state >= TUNNEL_EXIT_STATE);
  const endT = Math.min(up.t + TUNNEL_WINDOW_MS, exit ? exit.t : Infinity);
  const win = after.filter((r) => r.t >= up.t && r.t <= endT && (exit === undefined || r.t < exit.t));
  let max = 0, sum = 0, maxAt = 0, maxState: unknown = null;
  const over: Array<[number, number]> = [];
  for (let i = 1; i < win.length; i++) {
    const g = win[i]!.t - win[i - 1]!.t; sum += g;
    if (g > 40) over.push([Math.round(win[i]!.t - up.t), Math.round(g * 10) / 10]);
    if (g > max) { max = g; maxAt = win[i]!.t - up.t; maxState = win[i]!.state; }
  }
  const first = win[0]?.draws ?? 0, last = win[win.length - 1]?.draws ?? 0;
  return {
    hop, to, mountedAt: up.t, frames: win.length, maxGapMs: Math.round(max * 10) / 10, meanGapMs: win.length > 1 ? Math.round((sum / (win.length - 1)) * 10) / 10 : 0,
    longTasks: longTasks.filter((l) => l.start >= up.t && l.start <= endT), drawsInWindow: last - first,
    workerFramesInWindow: (win[win.length - 1]?.worker ?? 0) - (win[0]?.worker ?? 0), states: stateStats(after, longTasks),
    maxGapAtMs: Math.round(maxAt), maxGapState: maxState, gapsOver40: over,
  };
}

/** What the probe adds to its own command line (the page URL is built from it): the main thread's tunnel, unless the caller names the switch. */
export function probeExtraArgs(argv: readonly string[]): string[] {
  return argv.some((a) => a.startsWith('portalworker=')) ? [] : ['--param', 'portalworker=0'];
}

export async function main(argv: string[]): Promise<number> {
  process.argv.push(...probeExtraArgs(argv));
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const from = flag('from', 'a9b4-census'), to = flag('to', 'eastham-square'), label = flag('label', 'acgl2-tunnel');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '6000')), hops = Number(flag('hops', '3'));
  const baseMode = argv.includes('--base'); // measure a build that still has the worker tunnel (no portalTunnel seam): mounted = portalSpaceCovering, numbers only
  const deps = defaultDeps(log, { argv });
  const fromSc = deps.loadScenario(from), toSc = deps.loadScenario(to);
  for (const sc of [fromSc, toSc]) if (sc.population.spawn?.length || sc.population.fixed?.length || sc.realm !== undefined || sc.prep?.length) { log(`[acgl2-tunnel] ${sc.name}: refused (it spawns, sets a realm or sends prep commands)`); return 3; }
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(fromSc);
    const page = session.page;
    try {
      const went = await deps.goto(page, fromSc);
      if (!went.arrived) { log(`[acgl2-tunnel] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.acgl2Info === 'function' && window.__ac && window.__ac.gameUI)`);
      if (!has) { log('[acgl2-tunnel] the page has no acDebug.acgl2Info / __ac.gameUI (a player build)'); return 3; }
      for (let i = 0; i < 40; i++) { if (await page.evaluate(`!!(window.acDebug.acgl2Info && window.acDebug.acgl2Info().built)`)) break; await page.waitForTimeout(1000); }
      await page.waitForTimeout(settleMs);
      await page.evaluate(SAMPLER_JS);
      if (!baseMode && !(await page.evaluate(SHOT_HOOK_JS))) { log('[acgl2-tunnel] no UIHost.portalTunnel on the page (acgl2 not installed)'); return 3; }
      // Cold login: the session's own login ran a tunnel before this probe held the page, so the host's draw count already says whether acgl2 drew it (the canvas is hidden until the world starts: C9 un-hides it for the tunnel).
      const loginDraws = baseMode ? -1 : await page.evaluate(`window.__ac.gameUI.uiHost.portalTunnel.drawCount + (window.__ac.gameUI.uiHost.portalTunnel.workerFrames || 0)`) as number;
      log(`[acgl2-tunnel] cold login: the tunnel drew ${loginDraws} frames before the first hop`);
      const stats: HopStat[] = [];
      const shots: string[] = [];
      for (let h = 1; h <= hops; h++) {
        const target = h % 2 === 1 ? toSc : fromSc;
        const hopFrom = await page.evaluate(`performance.now()`) as number;
        const gotoP = deps.goto(page, target); // a real teleport: the arrival tunnel
        // The screenshot, SHOT_AFTER_MS into this hop's tunnel (concurrently with the goto's own waiting).
        let shot: string | null = null;
        for (let i = 0; i < 300 && shot === null; i++) {
          const mountedAt = await page.evaluate(`(() => { const r = window.__tun.rows; for (let i = r.length - 1; i >= 0; i--) { if (r[i].t < ${hopFrom}) break; if (r[i].mounted) { let j = i; while (j > 0 && r[j - 1].mounted && r[j - 1].t >= ${hopFrom}) j--; return r[j].t; } } return null; })()`) as number | null;
          const now = await page.evaluate(`performance.now()`) as number;
          if (baseMode) { if (mountedAt !== null && now - mountedAt >= SHOT_AFTER_MS) break; await page.waitForTimeout(50); } // base build (worker tunnel): numbers only
          else if (mountedAt !== null && now - mountedAt >= SHOT_AFTER_MS) {
            await page.evaluate(`window.__tunShot = null; window.__tunWant = true`);
            for (let k = 0; k < 40; k++) {
              const url = await page.evaluate(`window.__tunShot`) as string | null;
              if (typeof url === 'string' && url.startsWith('data:image/png;base64,')) {
                shot = join(dir, `tunnel-hop${h}.png`);
                writeFileSync(shot, Buffer.from(url.slice(22), 'base64'));
                break;
              }
              await page.waitForTimeout(50);
            }
            if (shot === null) break; // the tunnel drew no frame to read: the verdict's draw count says so
          } else await page.waitForTimeout(50);
        }
        if (shot) shots.push(shot);
        const w = await gotoP;
        if (!w.arrived) { log(`[acgl2-tunnel] hop ${h}: ${gotoFailureText(w)}`); return 3; }
        for (let i = 0; i < 40; i++) { if (!(await page.evaluate(`!!(window.__ac.gameUI && window.__ac.gameUI.portalSpaceCovering)`))) break; await page.waitForTimeout(500); }
        await page.waitForTimeout(2000);
        const rows = await page.evaluate(`window.__tun.rows`) as Row[];
        const longTasks = await page.evaluate(`window.__tun.longTasks`) as LongTask[];
        stats.push(hopStat(h, target.name, rows, longTasks, hopFrom));
      }
      await page.evaluate(`window.__tun.stop = true`);
      const failures: string[] = [];
      if (!baseMode && !(loginDraws > 0)) failures.push('cold login: acgl2 drew no tunnel frame during the login (the canvas may still be hidden)');
      for (const s of stats) {
        if (s.mountedAt === null) failures.push(`hop ${s.hop}: no tunnel was mounted`);
        else if (!baseMode && !(s.drawsInWindow + s.workerFramesInWindow > 0)) failures.push(`hop ${s.hop}: acgl2 drew no tunnel frames in the first ${TUNNEL_WINDOW_MS} ms`);
        else if (s.maxGapMs > HITCH_MS) failures.push(`hop ${s.hop}: longest frame gap ${s.maxGapMs} ms in the tunnel's first ${TUNNEL_WINDOW_MS} ms (limit ${HITCH_MS})`);
      }
      const out = { from, to, hops, loginDraws, windowMs: TUNNEL_WINDOW_MS, hitchMs: HITCH_MS, stats, shots, failures };
      writeFileSync(join(dir, 'acgl2-tunnel.json'), JSON.stringify(out, null, 2) + '\n');
      for (const s of stats) log(`[acgl2-tunnel] hop ${s.hop} -> ${s.to}: ${s.frames} frames, max gap ${s.maxGapMs} ms, mean ${s.meanGapMs} ms, at +${s.maxGapAtMs} ms (state ${JSON.stringify(s.maxGapState)}), gaps over 40 ms ${JSON.stringify(s.gapsOver40)}, ${s.longTasks.length} long task(s) ${JSON.stringify(s.longTasks)}, ${s.drawsInWindow} tunnel draws, ${s.workerFramesInWindow} worker frames; states ${JSON.stringify(s.states)}`);
      log(failures.length === 0 ? '[acgl2-tunnel] PASS' : `[acgl2-tunnel] FAIL: ${failures.join('; ')}`);
      return failures.length === 0 ? 0 : 1;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-portal-tunnel-probe\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[acgl2-tunnel] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
