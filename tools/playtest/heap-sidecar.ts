/**
 * heap-sidecar: a diagnostic that runs ALONGSIDE a playtest run and watches where each game tab's JS heap goes.
 *
 * It attaches to the same browser as the run (AC_ATTACH, a DevTools URL) as a second DevTools client, finds the game tabs, and for each one
 *   - every --every seconds writes `heap.jsonl`: Runtime.getHeapUsage, Memory.getDOMCounters (nodes, listeners, documents) and the tab's own counters;
 *   - starts the sampling heap profiler (HeapProfiler.startSampling) and every --profile-every seconds writes `prof-<tab>-<minute>.json`, the profile of the
 *     objects still ALIVE at that moment, by allocation call stack (the answer to "what is retained, allocated where");
 *   - at the minutes in --snap writes a full heap snapshot of tab 0 (`snap-<minute>.heapsnapshot`). A snapshot holds everything the page holds, tokens
 *     included: keep it out of the repo (the out directory is the caller's, under perf-lab/tmp).
 *
 * Usage: AC_ATTACH=http://127.0.0.1:<port> npx tsx tools/playtest/heap-sidecar.ts --out <dir> [--every 30] [--profile-every 300] [--snap 4,14] [--max-min 60] [--gc] [--shot-every 30]
 * --shot-every <s> asks each game tab for the agent API's screenshot every <s> seconds. A norender page draws the world only for a screenshot, so this
 * makes the on-demand draws a failing guide would (a deliberate load for a before/after comparison). Without it the game is untouched: no input, no
 * navigation. It ends at --max-min, on SIGTERM, or when every tab it watches is gone.
 */
import { createWriteStream, existsSync, mkdirSync, appendFileSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import type { CDPSession, Page } from 'playwright';

interface Args { out: string; everyS: number; profileEveryS: number; snapMin: number[]; maxMin: number; gc: boolean; shotEveryS: number }

export function parseArgs(argv: string[]): Args {
  const a: Args = { out: '', everyS: 30, profileEveryS: 300, snapMin: [], maxMin: 60, gc: false, shotEveryS: 0 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = (): string => { const x = argv[++i]; if (x === undefined) throw new Error(`${k} needs a value`); return x; };
    if (k === '--out') a.out = v();
    else if (k === '--every') a.everyS = Number(v());
    else if (k === '--profile-every') a.profileEveryS = Number(v());
    else if (k === '--snap') a.snapMin = v().split(',').filter(Boolean).map(Number);
    else if (k === '--max-min') a.maxMin = Number(v());
    else if (k === '--gc') a.gc = true;
    else if (k === '--shot-every') a.shotEveryS = Number(v());
    else throw new Error(`unknown argument ${k}`);
  }
  if (!a.out) throw new Error('--out <dir> is required');
  const pos = (name: string, n: number): void => { if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a number above 0`); };
  pos('--every', a.everyS); pos('--profile-every', a.profileEveryS); pos('--max-min', a.maxMin);
  if (!Number.isFinite(a.shotEveryS) || a.shotEveryS < 0) throw new Error('--shot-every must be 0 or a number above 0');
  for (const m of a.snapMin) if (!Number.isFinite(m) || m < 0) throw new Error('--snap takes minutes: a comma list of numbers, 0 or more');
  return a;
}

/** A DevTools call that cannot hang the sampling loop: a tab stuck in a long task, paused in the debugger or crashed ends the call, not the run. */
export function cdpSend(cdp: CDPSession, method: string, params?: object, ms = 60_000): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const p = (cdp.send as (m: string, p?: object) => Promise<unknown>).call(cdp, method, params);
  p.catch(() => undefined);
  return Promise.race([p, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`${method} timed out after ${ms} ms`)), ms); })]).finally(() => clearTimeout(timer));
}

/** Why `out` may not hold this tool's files, or null. Snapshots and profiles can hold session tokens and credentials, so a directory inside a git checkout must be ignored by it. */
export function outDirProblem(out: string, cwd: string = process.cwd()): string | null {
  const abs = resolve(cwd, out);
  let root: string;
  let near = abs; // the directory may not exist yet: ask git from its nearest existing ancestor
  while (!existsSync(near) && dirname(near) !== near) near = dirname(near);
  try { root = execFileSync('git', ['-C', near, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
  const rel = relative(root, abs);
  if (rel.startsWith('..') || isAbsolute(rel)) return null; // outside the checkout
  for (const name of ['x.heapsnapshot', 'prof-0-m000.json', 'heap.jsonl']) {
    const r = spawnSync('git', ['-C', root, 'check-ignore', '-q', '--', join(abs, name)], { stdio: 'ignore' });
    if (r.status !== 0) return `--out ${out} is inside the checkout at ${root} and git does not ignore ${name} there: heap snapshots can hold tokens and passwords. Use a directory outside the repo or an ignored one.`;
  }
  return null;
}

interface Tab { idx: number; page: Page; cdp: CDPSession; gone: boolean }

async function main(): Promise<void> {
  const a = parseArgs(process.argv.slice(2));
  const attach = process.env.AC_ATTACH;
  if (!attach) throw new Error('AC_ATTACH (the browser DevTools URL) is not set');
  const bad = outDirProblem(a.out);
  if (bad) throw new Error(bad);
  mkdirSync(a.out, { recursive: true });
  const { chromium } = await import('playwright');
  const browser = await chromium.connectOverCDP(attach, { timeout: 30_000 });
  const t0 = Date.now();
  const minute = (): number => Math.floor((Date.now() - t0) / 60_000);
  const tabs: Tab[] = [];
  const known = new Set<Page>();
  const log = (s: string): void => { appendFileSync(join(a.out, 'sidecar.log'), `${new Date().toISOString()} ${s}\n`); };
  let stop = false;
  process.on('SIGTERM', () => { stop = true; });
  process.on('SIGINT', () => { stop = true; });

  const discover = async (): Promise<void> => {
    for (const ctx of browser.contexts()) for (const page of ctx.pages()) {
      if (known.has(page)) continue;
      const url = page.url();
      if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(url)) continue; // the game tabs only: an attached Edge also holds its new-tab page
      known.add(page);
      try {
        const cdp = await ctx.newCDPSession(page);
        await cdpSend(cdp, 'HeapProfiler.enable');
        await cdpSend(cdp, 'Memory.getDOMCounters').catch(() => undefined);
        await cdpSend(cdp, 'HeapProfiler.startSampling', { samplingInterval: 32768, includeObjectsCollectedByMajorGC: false, includeObjectsCollectedByMinorGC: false });
        const tab: Tab = { idx: tabs.length, page, cdp, gone: false };
        page.on('close', () => { tab.gone = true; });
        tabs.push(tab);
        log(`tab ${tab.idx} attached: ${url.replace(/[?#].*$/, '')}`);
      } catch (e) { log(`tab attach failed: ${(e as Error).message}`); }
    }
  };

  const sampleTab = async (t: Tab): Promise<void> => {
    try {
      if (a.gc) await cdpSend(t.cdp, 'HeapProfiler.collectGarbage');
      const heap = await cdpSend(t.cdp, 'Runtime.getHeapUsage') as { usedSize: number; totalSize: number };
      const dom = await cdpSend(t.cdp, 'Memory.getDOMCounters') as { documents: number; nodes: number; jsEventListeners: number };
      // The game's own size counters (the `?debug=1` global `__ac`): what the scene holds while the JS heap grows.
      const cs = await cdpSend(t.cdp, 'Runtime.evaluate', { returnByValue: true, expression: `(() => { try { const a = window.__ac; if (!a || !a.contentSize) return null; const c = a.contentSize; const sm = a.serverObjectManager; return { sceneObjects: c.sceneObjects, sceneChildren: c.sceneChildren, shownBlocks: c.shownBlocks, shownModels: c.shownModels, serverObjects: c.serverObjects, textures: c.textures, geometries: c.geometries, programs: c.programs, terrainMeshes: c.terrainMeshes, collisionKeys: c.collisionKeys, objTable: sm && sm.getAllObjects ? sm.getAllObjects().size : null, som: sm ? { animated: sm.animatedObjects && sm.animatedObjects.size, defAnim: sm.defaultAnims && sm.defaultAnims.size, dying: sm.dyingObjects && sm.dyingObjects.size, destr: sm.destructionQueue && sm.destructionQueue.size, pendMotion: sm.pendingMotion && sm.pendingMotion.size, stamps: sm.serverActionStamps && sm.serverActionStamps.size, removals: sm.removals && sm.removals.length, maintRel: sm.maintReleased && sm.maintReleased.size } : null, ob: window.__acObjectBatch ? { frame: window.__acObjectBatch.frameNumber, live: window.__acObjectBatch.live && window.__acObjectBatch.live.size, entries: window.__acObjectBatch.entries && window.__acObjectBatch.entries.size } : null, drawFrame: (a.sceneManager && a.sceneManager.renderer && a.sceneManager.renderer.info) ? a.sceneManager.renderer.info.render.frame : null, noRender: new URLSearchParams(location.search).get('norender'), vis: document.visibilityState, perfMeasures: performance.getEntriesByType('measure').length, perfMarks: performance.getEntriesByType('mark').length, perfRes: performance.getEntriesByType('resource').length }; } catch (e) { return String(e); } })()` }).then((r) => (r as { result?: { value?: unknown } }).result?.value ?? null).catch(() => null);
      const row = { t: Math.round((Date.now() - t0) / 1000), tab: t.idx, usedMb: Math.round(heap.usedSize / 1048576), totalMb: Math.round(heap.totalSize / 1048576), docs: dom.documents, nodes: dom.nodes, listeners: dom.jsEventListeners, gc: a.gc, game: cs };
      appendFileSync(join(a.out, 'heap.jsonl'), JSON.stringify(row) + '\n');
    } catch (e) { if (!t.gone) log(`sample tab ${t.idx} failed: ${(e as Error).message}`); }
  };

  const profileTab = async (t: Tab): Promise<void> => {
    try {
      await cdpSend(t.cdp, 'HeapProfiler.collectGarbage').catch(() => undefined); // only what survives a full collection is retained
      const r = await cdpSend(t.cdp, 'HeapProfiler.getSamplingProfile');
      writeFileSync(join(a.out, `prof-${t.idx}-m${String(minute()).padStart(3, '0')}.json`), JSON.stringify(r));
      log(`profile tab ${t.idx} written`);
    } catch (e) { log(`profile tab ${t.idx} failed: ${(e as Error).message}`); }
  };

  const snapTab = async (t: Tab): Promise<void> => {
    const file = join(a.out, `snap-t${t.idx}-m${String(minute()).padStart(3, '0')}.heapsnapshot`);
    const ws = createWriteStream(file);
    const onChunk = (p: { chunk: string }): void => { ws.write(p.chunk); };
    t.cdp.on('HeapProfiler.addHeapSnapshotChunk', onChunk);
    const s0 = Date.now();
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        t.cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false, captureNumericValue: false }),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('snapshot timed out after 6 min')), 6 * 60_000); }),
      ]).finally(() => clearTimeout(timer));
      log(`snapshot tab ${t.idx} -> ${file} in ${Math.round((Date.now() - s0) / 1000)} s`);
    } catch (e) { log(`snapshot tab ${t.idx} failed: ${(e as Error).message}`); }
    t.cdp.off('HeapProfiler.addHeapSnapshotChunk', onChunk);
    await new Promise<void>((r) => ws.end(r));
  };

  const shoot = async (t: Tab): Promise<void> => {
    const ask = t.page.evaluate('(async () => { const a = window.__acAgent; if (!a || !a.screenshot) return false; try { return !!(await a.screenshot()); } catch (e) { return false; } })()');
    ask.catch(() => undefined);
    const ok = await Promise.race([ask, new Promise<boolean>((r) => setTimeout(() => r(false), 25_000))]).catch(() => false);
    appendFileSync(join(a.out, 'shots.jsonl'), JSON.stringify({ t: Math.round((Date.now() - t0) / 1000), tab: t.idx, ok }) + '\n');
  };
  let lastShot = 0;
  let lastProfile = 0;
  const snapped = new Set<number>();
  log(`sidecar started: every ${a.everyS}s, profile every ${a.profileEveryS}s, snap at ${a.snapMin.join(',') || '-'} min, max ${a.maxMin} min`);
  let everSeen = false;
  while (!stop && minute() < a.maxMin) {
    await discover();
    const live = tabs.filter((t) => !t.gone);
    if (live.length > 0) everSeen = true;
    if (everSeen && live.length === 0) { log('every watched tab is gone; ending'); break; }
    if (a.shotEveryS > 0 && Date.now() - lastShot >= a.shotEveryS * 1000) { lastShot = Date.now(); for (const t of live) await shoot(t); }
    for (const t of live) await sampleTab(t);
    if (Date.now() - lastProfile >= a.profileEveryS * 1000 && live.length > 0) { lastProfile = Date.now(); for (const t of live) await profileTab(t); }
    for (const m of a.snapMin) if (!snapped.has(m) && minute() >= m && live[0]) { snapped.add(m); await snapTab(live[0]); }
    await new Promise((r) => setTimeout(r, a.everyS * 1000));
  }
  for (const t of tabs.filter((x) => !x.gone)) await profileTab(t);
  for (const t of tabs.filter((x) => !x.gone)) await cdpSend(t.cdp, 'HeapProfiler.stopSampling', undefined, 20_000).catch(() => undefined);
  log('sidecar ended');
  // No browser.close(): it is the run's browser; the process ends and the DevTools connection drops with it.
  process.exit(0);
}

if (process.argv[1] && /heap-sidecar\.ts$/.test(process.argv[1])) main().catch((e) => { console.error(String((e as Error).stack ?? e)); process.exit(1); });
