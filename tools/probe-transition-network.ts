/**
 * probe-transition-network: drive the REAL client through portal / teleport transitions and record EVERY network request made inside each transition.
 * The rule it enforces: with the game files coming from the player's local folder, a transition makes no HTTP request (the game-server link is a
 * WebSocket). The owner's playtest of acgl2 reported "it seems to be trying to download something" on entering portals.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/probe-transition-network.ts [--hops a9b4-census,eastham-square,dungeon-1,a9b4-census] [--label transition-net] [--runs-dir runs-acgl2] [--allow-dev-modules]
 *
 * Sequence: open the first scenario, let it settle, record an IDLE control window (no hop), then for each following scenario record one window around
 * the hop (the scenario goto is a real teleport: the arrival tunnel) until the tunnel has been gone for AFTER_MS. Every request is recorded with its
 * redacted URL (origin + path, NEVER a query: the sim URL carries a password), type, status, size, worker flag and the initiating script stack (CDP).
 * The page text is watched for words like "download" and Playwright `download` events are counted (a real browser download).
 * Verdict (exit 0 = pass): no hop window made an HTTP request (`--allow-dev-modules` exempts Vite's on-demand module transforms, a dev-server-only
 * behaviour, and prints them separately). Output: `<runs-dir>/<label>/transition-network.json`. The last line is NETPROBE_EXIT=<code>.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { judgeTransition, redactUrl, stackFrames, summarise, classify, type NetRecord } from './lib/transition-network.ts';

/** How long to keep recording after the tunnel has gone, so a request started by the arrival is inside the window. */
const AFTER_MS = 6000;
const IDLE_MS = 6000;

/** Minimal Playwright surfaces this tool touches (the Edge session's rawPage). */
interface PwRequest { url(): string; method(): string; resourceType(): string; frame(): { page(): unknown }; response(): Promise<{ status(): number; fromServiceWorker(): boolean } | null>; sizes(): Promise<{ responseBodySize: number }> }
interface PwContext { on(ev: string, fn: (a: never) => void): void; off?(ev: string, fn: (a: never) => void): void; newCDPSession(p: unknown): Promise<CdpSession> }
interface CdpSession { send(m: string, p?: unknown): Promise<unknown>; on(ev: string, fn: (e: never) => void): void }
interface PwPage { context(): PwContext; on(ev: string, fn: (a: never) => void): void; url(): string }

/** Text-watcher: records any added text matching WATCH_RE (the portal / loading screen strings the player could read as "downloading"). */
const TEXT_WATCH_JS = `(() => {
  const found = []; window.__netTextHits = found; const re = /download|patching|fetching|\\bupdating\\b|% of /i; const seen = new Set();
  const check = (txt) => { if (!txt) return; const t = String(txt).trim(); if (t.length > 0 && t.length < 200 && re.test(t) && !seen.has(t)) { seen.add(t); found.push({ at: Math.round(performance.now()), text: t }); } };
  const mo = new MutationObserver((ms) => { for (const m of ms) { for (const n of m.addedNodes) { check(n.textContent); } if (m.type === 'characterData') check(m.target.textContent); } });
  mo.observe(document.body, { subtree: true, childList: true, characterData: true });
  return true;
})()`;

/** Per-frame sampler: whether the portal tunnel covered the screen, and the power bar's DDD ("Download: n / m") state, so the report says what the player could see. */
const SAMPLER_JS = `(() => {
  const st = { frames: 0, hasUI: false, coverFrames: 0, dddFrames: 0, dddMax: null, firstDddAt: null, modes: {} };
  window.__netState = st; const t0 = performance.now();
  const tick = () => {
    const ui = window.__ac && window.__ac.gameUI; st.frames++;
    if (ui) { st.hasUI = true; if (ui.portalSpaceCovering) st.coverFrames++; const m = String(ui.powerBarMode); st.modes[m] = (st.modes[m] || 0) + 1;
      if (ui.runtimeDDD) { st.dddFrames++; st.dddMax = ui.runtimeDDD; if (st.firstDddAt === null) st.firstDddAt = Math.round(performance.now() - t0); } }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick); return true;
})()`;
const DDD_CONSOLE_RE = /RuntimeDDDStatus|DatStream|LocalDats|download|patch|portal.?space.?gate/i;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const hops = flag('hops', 'a9b4-census,eastham-square,dungeon-1,a9b4-census').split(',').filter((s) => s.length > 0);
  const label = flag('label', 'transition-net');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000'));
  const allowDev = argv.includes('--allow-dev-modules');
  if (hops.length < 2) { log('[netprobe] --hops needs at least two scenarios'); return 64; }
  const deps = defaultDeps(log, { argv });
  const scs = hops.map((h) => deps.loadScenario(h));
  for (const sc of scs) if (sc.population.spawn?.length || sc.population.fixed?.length || sc.realm !== undefined || sc.prep?.length) { log(`[netprobe] ${sc.name}: refused (it spawns, sets a realm or sends prep commands)`); return 3; }
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scs[0]!);
    const page = session.page;
    try {
      const raw = session.rawPage as PwPage | undefined;
      if (!raw) { log('[netprobe] this session has no Playwright page (the Firefox lane): the probe needs request events'); return 3; }
      const went = await deps.goto(page, scs[0]!);
      if (!went.arrived) { log(`[netprobe] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(TEXT_WATCH_JS);
      await page.evaluate(SAMPLER_JS);
      const consoleHits: Array<{ phase: string; text: string }> = [];
      const pageOrigin = new URL(raw.url()).origin; // origin only: never log the URL's query
      // ---- recording ----
      let phase = 'pre';
      let phaseStart = Date.now();
      const records: NetRecord[] = [];
      const downloads: Array<{ phase: string; file: string }> = [];
      const sockets: Array<{ phase: string; url: string }> = [];
      const initiators = new Map<string, string[][]>(); // redacted url -> queued stacks (CDP, main thread)
      const ctx = raw.context();
      const cdp = await ctx.newCDPSession(raw);
      await cdp.send('Network.enable');
      cdp.on('Network.requestWillBeSent', ((e: { request: { url: string }; initiator?: Parameters<typeof stackFrames>[0] }) => {
        const k = redactUrl(e.request.url); const q = initiators.get(k) ?? []; q.push(stackFrames(e.initiator)); initiators.set(k, q);
      }) as never);
      const pending: Array<Promise<void>> = [];
      ctx.on('request', ((r: PwRequest) => {
        if (phase === 'pre') return;
        // The persistent Edge profile has other pages (new-tab content, browser telemetry): only THIS page's frames count. A worker request has no frame here.
        let worker = false;
        try { if (r.frame().page() !== raw) return; } catch { worker = true; }
        const url = redactUrl(r.url());
        // A worker request to another origin is the browser's own page (the Edge profile's new-tab content ran bing fetches through a worker): not the game's.
        if (worker && !url.startsWith(pageOrigin)) return;
        if (url.endsWith('...')) return; // data: / blob: are not network
        const rec: NetRecord = { phase, t: Date.now() - phaseStart, method: r.method(), url, type: r.resourceType(), status: null, bytes: null, fromCache: null, worker, stack: [] };
        const q = initiators.get(url); rec.stack = q && q.length > 0 ? q.shift()! : [];
        records.push(rec);
        pending.push((async () => {
          try { const resp = await r.response(); rec.status = resp ? resp.status() : null; } catch { /* no response */ }
          try { const b = (await r.sizes()).responseBodySize; rec.bytes = b >= 0 ? b : null; } catch { /* unfinished */ }
        })());
      }) as never);
      raw.on('console', ((m: { text(): string }) => { const t = m.text(); if (phase !== 'pre' && DDD_CONSOLE_RE.test(t) && consoleHits.length < 60) consoleHits.push({ phase, text: t.replace(/\?[^\s]*/g, '').slice(0, 200) }); }) as never);
      raw.on('download', ((d: { suggestedFilename(): string }) => { downloads.push({ phase, file: d.suggestedFilename() }); }) as never);
      raw.on('websocket', ((w: { url(): string }) => { sockets.push({ phase, url: redactUrl(w.url()) }); }) as never);

      const windows: Array<{ phase: string; to: string; ms: number; tunnelSeen: boolean }> = [];
      // Control: the same length of time with no hop. Background traffic here is not the transition's.
      phase = 'idle'; phaseStart = Date.now();
      await page.waitForTimeout(IDLE_MS);
      windows.push({ phase: 'idle', to: '-', ms: Date.now() - phaseStart, tunnelSeen: false });
      for (let i = 1; i < scs.length; i++) {
        const sc = scs[i]!;
        phase = `hop${i}-${sc.name}`; phaseStart = Date.now();
        const w2 = await deps.goto(page, sc);
        if (!w2.arrived) { log(`[netprobe] ${phase}: ${gotoFailureText(w2)}`); return 3; }
        let tunnelSeen = false;
        for (let k = 0; k < 40; k++) {
          const cov = await page.evaluate(`!!(window.__ac && window.__ac.gameUI && window.__ac.gameUI.portalSpaceCovering)`) as boolean;
          if (cov) tunnelSeen = true; else if (k > 2) break;
          await page.waitForTimeout(500);
        }
        await page.waitForTimeout(AFTER_MS);
        windows.push({ phase, to: sc.name, ms: Date.now() - phaseStart, tunnelSeen });
      }
      phase = 'post';
      await Promise.allSettled(pending);
      const netState = await page.evaluate(`window.__netState`);
      const textHits = await page.evaluate(`window.__netTextHits || []`) as Array<{ at: number; text: string }>;
      const hopRecords = records.filter((r) => r.phase.startsWith('hop'));
      const idleRecords = records.filter((r) => r.phase === 'idle');
      const verdict = judgeTransition(hopRecords, pageOrigin, { allowDevModules: allowDev });
      const byPhase = windows.map((w) => {
        const rs = records.filter((r) => r.phase === w.phase);
        return { ...w, requests: rs.length, bytes: rs.reduce((n, r) => n + (r.bytes ?? 0), 0), byClass: rs.reduce<Record<string, number>>((m, r) => { const c = classify(r, pageOrigin); m[c] = (m[c] ?? 0) + 1; return m; }, {}) };
      });
      const failures: string[] = [];
      if (verdict.violations.length > 0) failures.push(`${verdict.violations.length} request(s) / ${verdict.violationBytes} bytes during transitions`);
      const ns = netState as { dddFrames?: number; dddMax?: { done: number; total: number } | null } | null;
      if (ns && (ns.dddFrames ?? 0) > 0) failures.push(`the power bar showed its "Download: done / total" caption for ${ns.dddFrames} frame(s) (last ${JSON.stringify(ns.dddMax)})`);
      if (downloads.length > 0) failures.push(`${downloads.length} browser download event(s)`);
      if (textHits.length > 0) failures.push(`page text matched the download watch: ${textHits.map((h) => JSON.stringify(h.text)).join(', ')}`);
      const out = { pageOrigin, hops, byPhase, idleControl: summarise(idleRecords, pageOrigin), transitions: summarise(hopRecords, pageOrigin), downloads, sockets, textHits, consoleHits, netState, failures, records: hopRecords };
      writeFileSync(join(dir, 'transition-network.json'), JSON.stringify(out, null, 2) + '\n');
      for (const p of byPhase) log(`[netprobe] ${p.phase.padEnd(28)} ${String(p.requests).padStart(4)} requests ${String(p.bytes).padStart(10)} bytes  tunnelSeen=${p.tunnelSeen} ${JSON.stringify(p.byClass)}`);
      for (const s of out.transitions.slice(0, 60)) log(`[netprobe]   x${s.count} ${s.cls} ${s.type} ${s.url} ${s.bytes}B  <- ${s.sampleStack.slice(0, 4).join(' <- ') || '(no script stack)'}`);
      log(`[netprobe] sampler ${JSON.stringify(netState)}`);
      for (const c of consoleHits) log(`[netprobe] console ${c.phase}: ${c.text}`);
      log(`[netprobe] sockets ${JSON.stringify(sockets)} downloads ${JSON.stringify(downloads)} textHits ${JSON.stringify(textHits)}`);
      log(failures.length === 0 ? '[netprobe] PASS: no transition made a network request' : `[netprobe] FAIL: ${failures.join('; ')}`);
      return failures.length === 0 ? 0 : 1;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /probe-transition-network\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[netprobe] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    console.log(`NETPROBE_EXIT=${code}`);
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
