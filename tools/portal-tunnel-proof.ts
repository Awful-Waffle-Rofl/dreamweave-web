/**
 * portal-tunnel-proof - does the portal tunnel's PICTURE keep moving while the main thread is busy? (`?portalworker=`)
 *
 * The pictures are read from OUTSIDE the page, so a worker that counts frames nobody sees cannot pass: Edge's DevTools screencast (`Page.startScreencast`,
 * browser side), or with `--browser firefox` the Gecko profiler's compositor screenshots (`moz:profiler.start`). A "picture freeze" is the time from one picture's first appearance to the next DIFFERENT picture's. Three arms, interleaved page by page:
 *   off   `?portalworker=0`, today's tunnel;
 *   on    `?portalworker=1`;
 *   off40 `?portalworker=0&arrivalbudget=40`, the main-thread tunnel with the 40 ms arrival pump slice it had before.
 * Each page hops to two towns and back (first visits, then a return). `off` and `on` then run the positive control: the main thread is blocked for 200 ms in
 * state 4 and again in state 5. The `on` arm also takes one pair of stills at the hand-over, main against worker, with both clocks frozen at one reading.
 *
 * Run it through the queue on a machine with a real GPU: `sim submit --class exclusive --machine alt --source commit:<sha> --pull runs-out --
 * npx tsx tools/portal-tunnel-proof.ts --label <l>`. Firefox runs on the main PC (the lab Firefox): `--class batch --machine main`, the command wrapped in
 * `perf-firefox.ts start` / `stop`, with `--browser firefox`. Exit 0: it measured (read the numbers); 2: it could not.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import type { CDPSession, Page } from 'playwright';
import { PNG } from 'pngjs';
import type { FirefoxWorld } from './lib/game-session-firefox.ts';

const REPO = resolve(fileURLToPath(new URL('..', import.meta.url)));
const argv = process.argv.slice(2);
const arg = (name: string, dflt: string): string => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };

/** Page hooks, installed once in the world: state changes, main-thread blocks, the injected block, the worker's frame count. Times are epoch ms. */
const HOOKS = `(() => {
  const ac = window.__ac, ui = ac && ac.gameUI, pt = ui && ui.uiHost && ui.uiHost.portalTunnel;
  if (!pt) return false;
  if (window.__tp) return true;
  const epoch = () => performance.timeOrigin + performance.now();
  const H = window.__tp = { trans: [], blocks: [], state: ui.portalSpaceState, inject: null, injected: [], on: false, upAt: null, workerAt: null };
  const tick = ui.teleportTick;
  ui.teleportTick = function (...a) { const r = tick.apply(this, a); const s = ui.portalSpaceState; if (s !== H.state) { H.state = s; if (H.on) H.trans.push([epoch(), s]); if (H.on && H.upAt === null && s >= 2 && s <= 5) H.upAt = epoch(); } return r; };
  const draw = pt.draw;
  pt.draw = function (...a) {
    const i = H.inject;
    if (H.on && H.upAt !== null && H.workerAt === null && pt.drawer === 'worker') H.workerAt = epoch();
    // not before the tunnel has been up 150 ms: a block before the worker's first frame is the start of a tunnel, which the main thread draws (reported as handOverMs)
    if (i && ui.portalSpaceState === i.state && H.upAt !== null && epoch() - H.upAt >= 150) { H.inject = null; const s = epoch(); const from = performance.now(); while (performance.now() - from < i.ms) { /* positive control */ } H.injected.push({ state: i.state, from: s, to: epoch(), drawer: pt.drawer || 'main' }); }
    return draw.apply(this, a);
  };
  let last = epoch();
  const beat = () => { const t = epoch(); if (H.on && t - last > 33) H.blocks.push([last, t]); last = t; setTimeout(beat, 0); };
  setTimeout(beat, 0);
  return true;
})()`;

const START = `(() => { const H = window.__tp, pt = window.__ac.gameUI.uiHost.portalTunnel; H.trans = []; H.blocks = []; H.injected = []; H.upAt = null; H.workerAt = null; H.on = true; return { workerFrames: pt.workerFrames || 0, mainFrames: pt.drawCount }; })()`;
const STOP = `(() => { const H = window.__tp, pt = window.__ac.gameUI.uiHost.portalTunnel; H.on = false; return { trans: H.trans, blocks: H.blocks, injected: H.injected, handOverMs: H.workerAt === null || H.upAt === null ? null : H.workerAt - H.upAt, arrival: window.__ac.arrival || null, search: location.search, workerFrames: pt.workerFrames || 0, mainFrames: pt.drawCount }; })()`;

interface Picture { t: number; hash: string; data: string }
interface Window_ { state: number; from: number; to: number }
interface Hop {
  arm: string; page: number; dest: string; kind: string;
  /** Tunnel up to tunnel gone (first of states 2-5 to state 6), ms. */
  tunnelMs: number | null;
  /** Per state: its duration, the longest picture freeze that touches it, and the longest main-thread block that touches it (ms). */
  states: Record<string, { ms: number; freeze: number; block: number }>;
  workerFrames: number; mainFrames: number; pictures: number; distinct: number;
  /** Tunnel up to the worker's picture taking over (null: never). */
  handOverMs: number | null;
  /** The arrival ring's own reading of this hop, and the arm's URL switches as the page saw them. */
  arrival: { holdMs?: number; flushFired?: boolean } | null; switches: string;
  injected?: Array<{ state: number; ms: number; drawer: string; freeze: number }>;
}

/** The distinct pictures: the first appearance of each run of identical ones. */
export function distinctPictures<T extends { t: number; hash: string }>(pictures: readonly T[]): T[] {
  const out: T[] = [];
  for (const p of pictures) if (out.length === 0 || out[out.length - 1]!.hash !== p.hash) out.push(p);
  return out;
}

/** The longest gap between two different pictures that overlaps [from, to]; the time to `end` counts for the last one. */
export function longestFreeze(distinct: ReadonlyArray<{ t: number }>, from: number, to: number, end: number): number {
  let max = 0;
  for (let i = 0; i < distinct.length; i++) {
    const a = distinct[i]!.t, b = i + 1 < distinct.length ? distinct[i + 1]!.t : end;
    if (b > from && a < to && b - a > max) max = b - a;
  }
  return max;
}

async function screencast(cdp: CDPSession): Promise<Cast> {
  let pictures: Picture[] = [];
  cdp.on('Page.screencastFrame', (f: { data: string; sessionId: number; metadata: { timestamp?: number } }) => {
    pictures.push({ t: (f.metadata.timestamp ?? 0) * 1000, hash: createHash('md5').update(f.data).digest('hex'), data: f.data });
    void cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => undefined);
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 50, maxWidth: 480, maxHeight: 270, everyNthFrame: 1 });
  return {
    start: async () => { pictures = []; },
    take: async () => { const p = pictures; pictures = []; return p.sort((a, b) => a.t - b.t); },
    stop: async () => { await cdp.send('Page.stopScreencast').catch(() => undefined); },
  };
}

/** One picture source: `start` begins a hop's recording, `take` ends it and gives the pictures. */
interface Cast { start(): Promise<void>; take(): Promise<Picture[]>; stop(): Promise<void> }

/** Every compositor screenshot marker of a Gecko profile (all processes), times in epoch ms. */
export function profileScreenshots(profile: unknown): Picture[] {
  const out: Picture[] = [];
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const walk = (p: any): void => {
    for (const th of p.threads ?? []) {
      const strings: string[] = th.stringTable ?? p.shared?.stringArray ?? [];
      const { schema, data } = th.markers;
      for (const m of data) {
        if (strings[m[schema.name]] !== 'CompositorScreenshot') continue;
        const url = m[schema.data]?.url;
        if (url === undefined) continue;
        const image = String(strings[url]);
        out.push({ t: p.meta.startTime + m[schema.startTime], hash: createHash('md5').update(image).digest('hex'), data: image.slice(image.indexOf(',') + 1) });
      }
    }
    for (const sub of p.processes ?? []) walk(sub);
  };
  /* eslint-enable @typescript-eslint/no-explicit-any */
  walk(profile);
  return out.sort((a, b) => a.t - b.t);
}

/** Firefox: the Gecko profiler's compositor screenshots, taken outside the content process's thread (BiDi has no screencast). */
function profilerCast(send: (method: string, params: object, timeoutMs?: number) => Promise<unknown>): Cast {
  return {
    start: async () => { await send('moz:profiler.start', { features: ['screenshots'], threads: ['GeckoMain', 'Compositor', 'Renderer'], interval: 10, entries: 8_000_000 }); },
    take: async () => {
      const { path } = await send('moz:profiler.stop', {}, 120_000) as { path: string };
      const local = path.startsWith('/') ? path : execFileSync('wslpath', ['-u', path]).toString().trim();
      let raw = readFileSync(local);
      if (raw[0] === 0x1f && raw[1] === 0x8b) raw = gunzipSync(raw);
      rmSync(local, { force: true });
      return profileScreenshots(JSON.parse(raw.toString('utf8')));
    },
    stop: async () => undefined,
  };
}

function compare(a: Buffer, b: Buffer, outDiff: string): { pixels: number; differing: number; over8: number; maxDelta: number } {
  const x = PNG.sync.read(a), y = PNG.sync.read(b);
  if (x.width !== y.width || x.height !== y.height) throw new Error('the two stills differ in size');
  const diff = new PNG({ width: x.width, height: x.height });
  let differing = 0, over8 = 0, maxDelta = 0;
  for (let i = 0; i < x.data.length; i += 4) {
    const d = Math.max(Math.abs(x.data[i]! - y.data[i]!), Math.abs(x.data[i + 1]! - y.data[i + 1]!), Math.abs(x.data[i + 2]! - y.data[i + 2]!));
    if (d > 0) differing++;
    if (d > 8) over8++;
    if (d > maxDelta) maxDelta = d;
    diff.data[i] = diff.data[i + 1] = diff.data[i + 2] = Math.min(255, d * 16); diff.data[i + 3] = 255;
  }
  writeFileSync(outDiff, PNG.sync.write(diff));
  return { pixels: x.width * x.height, differing, over8, maxDelta };
}

async function run(): Promise<number> {
  const { chatLine, enterWorld, sessionArgs, waitForWorld } = await import('./lib/game-session.ts');
  const { gotoScenarioTask, loadScenario } = await import('./lib/perf-scenario.ts');
  const { perfLoginUrl } = await import('./lib/perf-login-url.ts');

  const out = resolve(REPO, arg('--out', 'runs-out'), arg('--label', 'portal-tunnel-proof'));
  mkdirSync(out, { recursive: true });
  const T0 = Date.now();
  const log = (s: string): void => console.log(`[proof +${((Date.now() - T0) / 1000).toFixed(0)}s] ${s}`);
  const rounds = Number(arg('--rounds', '2'));
  const only = arg('--arms', 'off,on,off40').split(',');
  const throttle = Number(arg('--throttle', '1'));
  const arms: Array<{ name: string; params: Array<[string, string]> }> = [
    { name: 'off', params: [['portalworker', '0']] },
    { name: 'on', params: [['portalworker', '1']] },
    { name: 'off40', params: [['portalworker', '0'], ['arrivalbudget', '40']] },
  ];
  const urlOf = (arm: (typeof arms)[number]): Promise<string> => perfLoginUrl('perf-event-view', process.env, [['degmul', '1'], ['renderAdapt', '0'], ...arm.params]);
  const home = loadScenario('forest-34da-e');
  const towns = [loadScenario('eastham-square'), loadScenario('holtburg-town-view')];
  const result: { gpu?: unknown; hops: Hop[]; stills?: unknown; errors: string[] } = { hops: [], errors: [] };
  const save = (): void => writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');

  // Edge (attached) by default; `--browser firefox` drives the lab Firefox over BiDi (start it first: tools/perf-firefox.ts), one session per arm.
  const firefox = arg('--browser', 'edge') === 'firefox';
  const viewport = { width: 1920, height: 1080 };
  const edge = firefox ? null : await enterWorld({ ...sessionArgs(), url: await urlOf(arms[0]!), gpu: true, needsStaff: true, viewport });
  let fox: FirefoxWorld | null = null;
  // The calls both browsers' pages answer the same way.
  let page = edge?.page as unknown as Page;
  const ev = <T>(js: string): Promise<T> => page.evaluate(js) as Promise<T>;
  let cdp: CDPSession | null = null;
  let cast: Cast | null = null;
  edge?.page.on('pageerror', (e) => result.errors.push(e.message));
  edge?.page.on('console', (m) => { if (/portal tunnel/i.test(m.text())) result.errors.push(m.text()); });
  try {
    const openArm = async (arm: (typeof arms)[number]): Promise<void> => {
      if (firefox) {
        await fox?.close();
        const { enterWorldFirefox } = await import('./lib/game-session-firefox.ts');
        fox = await enterWorldFirefox({ url: await urlOf(arm), needsStaff: true, viewport, consoleFilter: /portal tunnel/i });
        page = fox.page as unknown as Page;
      } else {
        await page.goto(await urlOf(arm), { waitUntil: 'domcontentloaded' });
        if (!(await waitForWorld(page, { timeoutMs: 240_000, log }))) throw new Error(`arm ${arm.name}: not in the world after loading the page`);
      }
      const went = await gotoScenarioTask(page, home);
      if (!went.arrived) throw new Error(`goto home failed: ${JSON.stringify(went).slice(0, 300)}`);
      await page.waitForTimeout(8000);
      if (!(await ev<boolean>(HOOKS))) throw new Error('the page has no portal tunnel seam');
    };
    const settled = async (): Promise<void> => {
      for (let i = 0; i < 120; i++) { if ((await ev<number>('window.__ac.gameUI.portalSpaceState')) === 0) break; await page.waitForTimeout(250); }
      await page.waitForTimeout(1500);
    };
    const hop = async (arm: string, pageNo: number, scenario: (typeof towns)[number], kind: string, inject?: number): Promise<void> => {
      await cast!.start();
      const before = await ev<{ workerFrames: number; mainFrames: number }>(START);
      if (inject !== undefined) await ev(`window.__tp.inject = { state: ${inject}, ms: 200 }`);
      await chatLine(page, scenario.teleport);
      for (let i = 0; i < 80 && (await ev<number>('window.__tp.trans.length')) === 0; i++) await page.waitForTimeout(250);
      await settled();
      const r = await ev<{ trans: Array<[number, number]>; blocks: Array<[number, number]>; injected: Array<{ state: number; from: number; to: number; drawer: string }>; workerFrames: number; mainFrames: number; handOverMs: number | null; arrival: Hop['arrival']; search: string }>(STOP);
      const pictures = await cast!.take();
      const distinct = distinctPictures(pictures);
      const windows: Window_[] = r.trans.map(([t, s], i) => ({ state: s, from: t, to: r.trans[i + 1]?.[0] ?? t }));
      const up = r.trans.find(([, s]) => s >= 2 && s <= 5), gone = r.trans.find(([, s]) => s === 6);
      const end = r.trans.at(-1)?.[0] ?? 0;
      const states: Hop['states'] = {};
      for (const w of windows) {
        if (w.state === 0) continue;
        const to = w.state === 6 ? w.from + 1000 : w.to;
        states[w.state] = {
          ms: Math.round(to - w.from), freeze: Math.round(longestFreeze(distinct, w.from, to, end)),
          block: Math.round(Math.max(0, ...r.blocks.filter(([a, b]) => b > w.from && a < to).map(([a, b]) => b - a))),
        };
      }
      const injected = r.injected.map((i) => ({ state: i.state, ms: Math.round(i.to - i.from), drawer: i.drawer, freeze: Math.round(longestFreeze(distinct, i.from, i.to, end)) }));
      const h: Hop = {
        arm, page: pageNo, dest: scenario.name, kind, tunnelMs: up && gone ? Math.round(gone[0] - up[0]) : null, states,
        workerFrames: r.workerFrames - before.workerFrames, mainFrames: r.mainFrames - before.mainFrames, pictures: pictures.length, distinct: distinct.length,
        handOverMs: r.handOverMs === null ? null : Math.round(r.handOverMs), arrival: r.arrival,
        switches: [...new URLSearchParams(r.search)].filter(([k]) => k === 'portalworker' || k === 'arrivalbudget').map(([k, v]) => `${k}=${v}`).join('&'),
        ...(inject !== undefined ? { injected } : {}),
      };
      result.hops.push(h);
      save();
      log(`${arm} p${pageNo} ${scenario.name} ${kind}: tunnel ${h.tunnelMs} ms, ${Object.entries(states).map(([s, v]) => `${s}:${v.ms}ms freeze ${v.freeze} block ${v.block}`).join(' | ')}; worker ${h.workerFrames} main ${h.mainFrames}${injected.length ? ` injected ${JSON.stringify(injected)}` : inject !== undefined ? ' INJECT NOT SEEN' : ''}`);
      if (inject !== undefined && injected.length) {
        const at = r.injected[0]!;
        // the evidence: the distinct pictures from 100 ms before the block to 100 ms after it
        distinct.filter((p) => p.t >= at.from - 100 && p.t <= at.to + 100).slice(0, 24).forEach((p, i) => writeFileSync(join(out, `control-${arm}-s${inject}-${i}-${Math.round(p.t - at.from)}ms.jpg`), Buffer.from(p.data, 'base64')));
      }
    };
    /** Both stills with both clocks frozen at one reading: the worker's picture, then the main thread's tunnel drawn under a hidden overlay. */
    const stills = async (): Promise<void> => {
      await ev('window.__ac.gameUI.showPortalSpace()');
      let drawer = '';
      for (let i = 0; i < 80 && drawer !== 'worker'; i++) { await page.waitForTimeout(100); drawer = await ev<string>('window.__ac.gameUI.uiHost.portalTunnel.drawer'); }
      const worker = page.workers().find((w) => /tunnel\.worker/.test(w.url()));
      if (drawer !== 'worker' || !worker) throw new Error(`stills: the worker is not drawing (drawer ${drawer}, workers ${page.workers().map((w) => w.url().split('/').pop()).join(' ')})`);
      await page.waitForTimeout(2500); // past the first roll segment's start
      const pageOrigin = await ev<number>('performance.timeOrigin');
      const frozen = await ev<number>(`(() => { const ui = window.__ac.gameUI, t = performance.now(); ui.portalClock = () => t / 1000; return t; })()`);
      const workerOrigin = await worker.evaluate(() => performance.timeOrigin);
      await worker.evaluate((at) => { performance.now = () => at; }, frozen + pageOrigin - workerOrigin);
      await page.waitForTimeout(500);
      const byWorker = await page.screenshot();
      await ev(`(() => { const pt = window.__ac.gameUI.uiHost.portalTunnel; pt.deps.main.draw(); pt.canvas.style.display = 'none'; })()`);
      await page.waitForTimeout(500);
      const byMain = await page.screenshot();
      writeFileSync(join(out, 'handover-worker.png'), byWorker);
      writeFileSync(join(out, 'handover-main.png'), byMain);
      result.stills = { clockMs: frozen, ...compare(byWorker, byMain, join(out, 'handover-diff-x16.png')) };
      log(`stills: ${JSON.stringify(result.stills)}`);
      save();
    };

    for (let round = 0; round < rounds; round++) {
      for (const arm of arms.filter((a) => only.includes(a.name))) {
        await openArm(arm);
        if (firefox) {
          const client = (fox!.page as unknown as { client: { send(m: string, p: object, t?: number): Promise<unknown> } }).client;
          cast = profilerCast((m, p, t) => client.send(m, p, t));
        } else {
          await cdp?.detach().catch(() => undefined);
          cdp = await page.context().newCDPSession(page); // a session per arm: its frame listener goes with it
          cast = await screencast(cdp);
          // `--throttle N`: the page's main thread N times slower (Edge only), for the arrival-budget trade on a slow machine.
          if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
        }
        result.gpu ??= await ev(`(() => { const gl = window.__ac.sceneManager.renderer.getContext(); const e = gl.getExtension('WEBGL_debug_renderer_info'); return { gpu: e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : null, canvas: gl.drawingBufferWidth + 'x' + gl.drawingBufferHeight, ua: navigator.userAgent }; })()`);
        const n = round * arms.length + arms.indexOf(arm);
        for (const [i, town] of [towns[0]!, towns[1]!, towns[0]!].entries()) {
          await hop(arm.name, n, town, i < 2 ? 'first' : 'return');
          await hop(arm.name, n, home, 'home');
        }
        if (round === 0 && arm.name !== 'off40' && throttle === 1) {
          for (const state of [4, 5]) {
            await hop(arm.name, n, towns[0]!, `control${state}`, state);
            await hop(arm.name, n, home, 'home');
          }
        }
        if (throttle > 1 && !firefox) await cdp!.send('Emulation.setCPUThrottlingRate', { rate: 1 });
        await cast.stop();
        cast = null;
        if (round === 0 && arm.name === 'on' && !firefox) await stills();
      }
    }
    return 0;
  } catch (e) {
    result.errors.push((e as Error).stack ?? String(e));
    log(`FAILED ${(e as Error).message}`);
    return 2;
  } finally {
    save();
    try { await chatLine(page, home.teleport); await page.waitForTimeout(8000); } catch { /* the page is gone */ }
    summarize(out);
    await (fox ? fox.close() : edge?.browser.close())?.catch(() => undefined);
  }
}

function summarize(out: string): void {
  const r = JSON.parse(readFileSync(join(out, 'result.json'), 'utf8')) as { gpu?: unknown; hops: Hop[]; stills?: unknown; errors: string[] };
  const range = (xs: number[]): string => (xs.length ? `${[...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]} (${Math.min(...xs)}-${Math.max(...xs)})` : '-');
  console.log(`\nrenderer ${JSON.stringify(r.gpu)}`);
  console.log('arm | hops | tunnel ms median (range) | freeze s3 | freeze s4 | freeze s5 | freeze s6 | block s5 | s4 ms');
  for (const arm of ['off', 'on', 'off40']) {
    for (const kind of ['first', 'return']) {
      const hops = r.hops.filter((h) => h.arm === arm && (kind === 'first' ? h.kind === 'first' : h.kind === 'return' || h.kind === 'home'));
      const of = (s: string, k: 'freeze' | 'block' | 'ms'): string => range(hops.map((h) => h.states[s]?.[k]).filter((v): v is number => v !== undefined));
      console.log(`${arm} ${kind} | ${hops.length} | ${range(hops.map((h) => h.tunnelMs).filter((v): v is number => v !== null))} | ${of('3', 'freeze')} | ${of('4', 'freeze')} | ${of('5', 'freeze')} | ${of('6', 'freeze')} | ${of('5', 'block')} | ${of('4', 'ms')}`);
    }
  }
  console.log('\narrival ring, first visits: arm | switches | state 3 (hold) ms | ring holdMs | deadline flushes | hand-over ms (all hops)');
  for (const arm of ['off', 'on', 'off40']) {
    const all = r.hops.filter((h) => h.arm === arm), first = all.filter((h) => h.kind === 'first');
    console.log(`  ${arm} | ${first[0]?.switches ?? '-'} | ${range(first.map((h) => h.states['3']?.ms).filter((v): v is number => v !== undefined))} | ${range(first.map((h) => h.arrival?.holdMs).filter((v): v is number => typeof v === 'number').map(Math.round))} | ${first.filter((h) => h.arrival?.flushFired).length} | ${range(all.map((h) => h.handOverMs).filter((v): v is number => v !== null))}`);
  }
  console.log('\ncontrol (200 ms block in the tunnel draw):');
  for (const h of r.hops.filter((q) => q.kind.startsWith('control'))) console.log(`  ${h.arm} state ${h.kind.slice(7)}: ${h.injected?.length ? h.injected.map((i) => `block ${i.ms} ms (drawer ${i.drawer}) -> longest picture freeze over it ${i.freeze} ms`).join(', ') : 'NOT SEEN'}`);
  console.log(`\nstills ${JSON.stringify(r.stills ?? null)}`);
  console.log(`errors ${JSON.stringify(r.errors.slice(0, 8))}`);
}

if (process.argv[1] && /portal-tunnel-proof\.ts$/.test(process.argv[1])) {
  void run().catch((e: unknown) => { console.error(`[proof] ${(e as Error).stack ?? String(e)}`); return 2; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
