/**
 * portal-tunnel-proof - does the portal tunnel's PICTURE keep moving while the main thread is busy? (`?portalworker=`)
 *
 * The pictures are read from OUTSIDE the page, so a worker that counts frames nobody sees cannot pass: Edge's DevTools screencast (`Page.startScreencast`,
 * browser side), or with `--browser firefox` the Gecko profiler's compositor screenshots (`moz:profiler.start`). A "picture freeze" is the time from one picture's first appearance to the next DIFFERENT picture's. Three arms, interleaved page by page:
 *   off   `?portalworker=0`, today's tunnel;
 *   on    `?portalworker=1`;
 *   early `?portalworker=1&proofearly=1`, the positive control of the hand-over pictures (below).
 * HAND-OVER PICTURES (tools/lib/portal-tunnel-pictures.ts): every picture from a tunnel's start until 500 ms after the hand-over is judged for black, white and
 * stale frames - the login tunnel of each page load, a first and a second tunnel, the hops after them and the logoff. The `early` arm is the positive control:
 * `on` with the overlay forced into view before the worker's first frame, which must FAIL that check.
 * The `on` arm also teleports again during a tunnel's exit, and (Edge) loses the WebGL context in the page and then in the worker.
 *
 * Each page hops to two towns and back (first visits, then a return). `off` and `on` then run the positive control: the main thread is blocked for 200 ms in
 * state 4 and again in state 5. The `on` arm also takes one pair of stills at the hand-over, main against worker, with both clocks frozen at one reading.
 *
 * Run it through the queue on a machine with a real GPU: `sim submit --class exclusive --machine alt --source commit:<sha> --pull runs-out --
 * npx tsx tools/portal-tunnel-proof.ts --label <l>`. Firefox runs on the main PC (the lab Firefox): `--class batch --machine main`, the command wrapped in
 * `perf-firefox.ts start` / `stop`, with `--browser firefox`. Exit 0: every check held and the control failed; 1: a check failed, or the control passed; 2: it
 * could not measure.
 *
 * `--door <seconds>`: the FRONT DOOR path instead (a URL login skips the door, so none of the above sees it; tools/lib/portal-tunnel-door.ts). Two arms, `early` (no
 * switch named) and `early-off` (`?earlyprograms=0`), `--logins N` page loads of each (default 1), in turn: open the door, sign in with the lab account, pick
 * `--character` (default the perf character), wait that long on character select, press Play, record the tunnel. Per load: programs linked on the game's canvas before
 * and after Play, the longest page block at the door and after Play, the longest gap between door frames, the tunnel's length and its longest picture freeze. The
 * game files are those of the first (URL login) load of the same browser profile. Exit 1: the `early-off` control did not differ.
 *
 * MAGENTA (tools/lib/portal-tunnel-hooks.ts): at the end of every tunnel the worker's canvas is painted magenta. Any magenta picture anywhere in any recording
 * is a canvas shown with an earlier tunnel's picture, however short or similar; the run also reads what the hidden overlay canvas holds after each case.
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
import { stopProfile } from './lib/firefox-profile.ts';
import { PAGE_WORKER_HOOK } from './lib/portal-tunnel-hooks.ts';
import { MAGENTA_FRACTION, caseWrong, judgePictures, pictureStat, proofVerdict, type CaseResult, type Judged, type PictureStat, canvasHolds, unknownFlags } from './lib/portal-tunnel-pictures.ts';

const REPO = resolve(fileURLToPath(new URL('..', import.meta.url)));
const argv = process.argv.slice(2);
const arg = (name: string, dflt: string): string => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };

/** What the hidden overlay canvas holds, as one averaged pixel (null: no overlay canvas). */
const HOLDS = `(() => { const c = document.getElementById('portal-tunnel-overlay'); if (!c) return null; try { const o = document.createElement('canvas'); o.width = 1; o.height = 1; const x = o.getContext('2d'); x.drawImage(c, 0, 0, 1, 1); return Array.from(x.getImageData(0, 0, 1, 1).data).join(','); } catch (e) { return e.name; } })()`;

/**
 * Page hooks: state changes, main-thread blocks, the injected block, the hand-over. Installed by a preload script as soon as the page has a tunnel, already
 * recording, so the login tunnel is in. `?proofearly=1` puts the overlay into view while the main thread still
 * draws: whatever the canvas still holds is then on screen (nothing, with the clear). Times are epoch ms.
 */
const HOOKS = `(() => {
  if (window.top !== window || window.__tpTimer) return;
  const epoch = () => performance.timeOrigin + performance.now();
  const install = () => {
    const ac = window.__ac, ui = ac && ac.gameUI, pt = ui && ui.uiHost && ui.uiHost.portalTunnel;
    if (!pt || window.__tp) return !!window.__tp;
    const early = new URLSearchParams(location.search).has('proofearly');
    const up = (s) => s >= 2 && s <= 5;
    const H = window.__tp = { pt, trans: [], blocks: [], state: ui.portalSpaceState, inject: null, injected: [], on: true, upAt: null, workerAt: null };
    if (up(H.state)) { H.upAt = epoch(); H.trans.push([H.upAt, H.state]); }
    H.built = [];
    const builtBeat = () => {
      if (H.on) {
        const a = ac.acgl2, feed = a && a.objectFeed && a.objectFeed();
        let n = 0;
        if (feed && feed.recs) for (const r of feed.recs.values()) if (r && r.h >= 0) n++;
        const pacing = !!(a && a.coverLoad && a.coverLoad.pacing), last = H.built[H.built.length - 1];
        if (!last || last[1] !== n || last[2] !== pacing) H.built.push([epoch(), n, pacing]);
      }
      requestAnimationFrame(builtBeat);
    };
    requestAnimationFrame(builtBeat);
    const tick = ui.teleportTick;
    ui.teleportTick = function (...a) {
      const r = tick.apply(this, a); const s = ui.portalSpaceState;
      if (s !== H.state) { H.state = s; if (H.on) H.trans.push([epoch(), s]); if (H.on && H.upAt === null && up(s)) H.upAt = epoch(); }
      return r;
    };
    const draw = pt.draw;
    pt.draw = function (...a) {
      const i = H.inject;
      if (H.on && H.upAt !== null && H.workerAt === null && pt.drawer === 'worker') H.workerAt = epoch();
      // not before the tunnel has been up 150 ms: a block before the worker's first frame is the start of a tunnel, which the main thread draws (reported as handOverMs)
      if (i && ui.portalSpaceState === i.state && H.upAt !== null && epoch() - H.upAt >= 150) { H.inject = null; const s = epoch(); const from = performance.now(); while (performance.now() - from < i.ms) { /* positive control */ } H.injected.push({ state: i.state, from: s, to: epoch(), drawer: pt.drawer || 'main' }); }
      const drew = draw.apply(this, a);
      if (early && pt.isOpen && pt.drawer !== 'worker' && pt.canvas) { pt.canvas.style.display = 'block'; pt.canvas.style.opacity = '1'; }
      return drew;
    };
    let last = epoch();
    const beat = () => { const t = epoch(); if (H.on && t - last > 33) H.blocks.push([last, t]); last = t; setTimeout(beat, 0); };
    setTimeout(beat, 0);
    return true;
  };
  window.__tpTimer = setInterval(() => { if (install()) clearInterval(window.__tpTimer); }, 4);
})()`;

/** `?proofgl=1`: every WebGL2 call timed, and each main-thread block over half a second kept with the calls that filled it. */
const GL_PROFILE = `(() => {
  if (window.top !== window || window.__glp || !new URLSearchParams(location.search).has('proofgl')) return;
  const P = window.__glp = { blocks: [] };
  let spent = new Map();
  const proto = WebGL2RenderingContext.prototype;
  for (const name of Object.getOwnPropertyNames(proto)) {
    const d = Object.getOwnPropertyDescriptor(proto, name);
    if (name === 'constructor' || typeof d.value !== 'function') continue;
    proto[name] = function (...a) {
      const s = performance.now();
      try { return d.value.apply(this, a); } finally { const e = spent.get(name) || [0, 0, 0]; const ms = performance.now() - s; e[0]++; e[1] += ms; e[2] = Math.max(e[2], ms); spent.set(name, e); }
    };
  }
  let last = performance.now();
  const beat = () => {
    const t = performance.now();
    if (t - last > 500) {
      const calls = [...spent].sort((a, b) => b[1][1] - a[1][1]);
      P.blocks.push({ at: Math.round(last), ms: Math.round(t - last), glMs: Math.round(calls.reduce((n, c) => n + c[1][1], 0)), top: calls.slice(0, 5).map(([n, c]) => n + ' x' + c[0] + ' ' + Math.round(c[1]) + ' ms (longest ' + Math.round(c[2]) + ')') });
    }
    spent = new Map(); last = t; setTimeout(beat, 0);
  };
  setTimeout(beat, 0);
})()`;

const START = `(() => { const H = window.__tp, pt = H.pt; H.trans = []; H.blocks = []; H.injected = []; H.built = []; H.upAt = null; H.workerAt = null; H.on = true; return { workerFrames: pt.workerFrames || 0, mainFrames: pt.drawCount }; })()`;
const STOP = `(() => { const H = window.__tp, pt = H.pt; H.on = false; return { built: H.built, upAt: H.upAt, workerAt: H.workerAt, trans: H.trans, blocks: H.blocks, injected: H.injected, handOverMs: H.workerAt === null || H.upAt === null ? null : H.workerAt - H.upAt, arrival: window.__ac.arrival || null, gate: window.__ac.worldReadyGate ? window.__ac.worldReadyGate.readings : null, search: location.search, workerFrames: pt.workerFrames || 0, mainFrames: pt.drawCount }; })()`;

interface Picture { t: number; hash: string; data: string }
interface Window_ { state: number; from: number; to: number }
/** What STOP hands back. */
interface Stopped {
  trans: Array<[number, number]>; blocks: Array<[number, number]>; injected: Array<{ state: number; from: number; to: number; drawer: string }>;
  built: Array<[number, number, boolean]>; workerFrames: number; mainFrames: number; upAt: number | null; workerAt: number | null; handOverMs: number | null; arrival: Hop['arrival']; gate: Parameters<typeof arrivalTimes>[0]; search: string;
}
/** The hand-over pictures of one case: the required window (tunnel start to 500 ms past the hand-over) and, for information, the whole tunnel. */
interface Seen { arm: string; page: number; case: string; handOverMs: number | null; start: Judged; whole: Judged; magenta: number; holds: unknown }
interface ArrivalTimes { linkQueue: boolean | null; loginToRevealMs: number | null; armToRevealMs: number | null; armToReleaseMs: number | null; programsAfterArmMs: Record<string, number> }

/** The gate's readings as durations; a program already usable before the arrival reads negative. */
function arrivalTimes(g: { loginAt: number | null; armedAt: number | null; releasedAt: number | null; revealedAt: number | null; linkQueue: boolean | null; programs: Record<string, number> } | null): ArrivalTimes | null {
  if (!g) return null;
  const since = (from: number | null, to: number | null): number | null => (from === null || to === null ? null : Math.round(to - from));
  return {
    linkQueue: g.linkQueue, loginToRevealMs: since(g.loginAt, g.revealedAt), armToRevealMs: since(g.armedAt, g.revealedAt), armToReleaseMs: since(g.armedAt, g.releasedAt),
    programsAfterArmMs: Object.fromEntries(Object.entries(g.programs).map(([name, at]) => [name, Math.round(at - (g.armedAt ?? 0))])),
  };
}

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
  /** From Play or login, and from the arrival, to the world showing and to each program becoming usable (`__ac.worldReadyGate.readings`). */
  times?: ArrivalTimes | null;
  injected?: Array<{ state: number; ms: number; drawer: string; freeze: number }>;
  longPictures: number; frozenMs: number;
  after5s?: { freeze: number; block: number };
  /** After the (last) tunnel's end: until the last near object was built, and until covered loading had nothing left, ms (null: no tunnel end seen). */
  builtAfterMs: number | null; loadedAfterMs: number | null;
}

/** One `--door` page load. */
type DoorRow = {
  arm: string; page: number; dwellMs: number; attempts: number; tunnelMs: number | null; tunnelFreezeMs: number;
  /** Trusted inputs sent while the door was up (`--door-inputs`). */
  inputs?: { typed: number; cards: number; took: number; samples: import('./lib/portal-tunnel-door.ts').InputSample[]; keyMaxMs: number; keyMedianMs: number; clickMaxMs: number; clickMedianMs: number };
} & import('./lib/portal-tunnel-door.ts').DoorFacts & Partial<import('./lib/portal-tunnel-door.ts').DoorMore>;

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
  let running = false;
  return {
    start: async () => { await send('moz:profiler.start', { features: ['screenshots'], threads: ['GeckoMain', 'Compositor', 'Renderer'], interval: 10, entries: 8_000_000 }); running = true; },
    take: async () => {
      running = false;
      const { path } = await send('moz:profiler.stop', {}, 120_000) as { path: string };
      const local = path.startsWith('/') ? path : execFileSync('wslpath', ['-u', path]).toString().trim();
      let raw = readFileSync(local);
      if (raw[0] === 0x1f && raw[1] === 0x8b) raw = gunzipSync(raw);
      rmSync(local, { force: true });
      return profileScreenshots(JSON.parse(raw.toString('utf8')));
    },
    // a recording left running (a failed load) would refuse the next run's start; the profile file, which holds page URLs, is removed
    stop: async () => { if (!running) return; running = false; await stopProfile(send).catch(() => undefined); },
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

/** Every option this tool reads. */
const FLAGS = ['--out', '--label', '--rounds', '--measure', '--arms', '--throttle', '--home', '--browser', '--logins', '--profile', '--go-home', '--towns', '--door', '--character', '--door-inputs', '--still', '--signin-wait'];

async function run(): Promise<number> {
  const unknown = unknownFlags(argv, FLAGS);
  if (unknown.length) { console.error(`[proof] unknown option ${unknown.join(' ')}; known: ${FLAGS.join(' ')}`); return 2; }
  const { chatLine, enterWorld, redactSecrets, sessionArgs, waitForWorld } = await import('./lib/game-session.ts');
  const { gotoScenarioTask, loadScenario } = await import('./lib/perf-scenario.ts');
  const { perfLoginUrl } = await import('./lib/perf-login-url.ts');

  const out = resolve(REPO, arg('--out', 'runs-out'), arg('--label', 'portal-tunnel-proof'));
  mkdirSync(out, { recursive: true });
  const T0 = Date.now();
  const log = (s: string): void => console.log(redactSecrets(`[proof +${((Date.now() - T0) / 1000).toFixed(0)}s] ${s}`));
  const rounds = Number(arg('--rounds', argv.includes('--measure') ? '2' : '1'));
  const measure = argv.includes('--measure');
  const only = arg('--arms', measure ? 'off,on' : 'off,on,early,noclear').split(',');
  const logins = Number(arg('--logins', '0'));
  const profiled = Number(arg('--profile', '0'));
  const doorSeconds = argv.includes('--door') ? Number(arg('--door', '')) : null;
  if (doorSeconds !== null && !(doorSeconds >= 0)) { console.error('[proof] --door needs the seconds to wait on character select'); return 2; }
  const throttle = Number(arg('--throttle', '1'));
  const arms: Array<{ name: string; params: Array<[string, string]> }> = [
    { name: 'off', params: [['portalworker', '0']] },
    { name: 'on', params: [['portalworker', '1']] },
    { name: 'default', params: [] }, // no switch named: what a player gets
    { name: 'noqueue', params: [['linkqueue', '0']] }, // the old waiting for shader links: pair it with `default` (`--arms default,noqueue`)
    { name: 'early', params: [['portalworker', '1'], ['proofearly', '1']] },
    { name: 'noclear', params: [['portalworker', '1'], ['proofearly', '1'], ['proofnoclear', '1']] },
    { name: 'profile', params: [['portalworker', '0'], ['proofgl', '1']] }, // `--profile N`: the main thread's long blocks at login, by GL call
  ];
  const urlOf = (arm: (typeof arms)[number]): Promise<string> => perfLoginUrl('perf-event-view', process.env, [['degmul', '1'], ['renderAdapt', '0'], ...arm.params]);
  const home = loadScenario(arg('--home', 'forest-34da-e'));
  const towns = arg('--towns', 'eastham-square,holtburg-town-view').split(',').map((n) => loadScenario(n));
  const result: { gpu?: unknown; hops: Hop[]; seen: Seen[]; cases: Record<string, unknown>; painted: Record<string, number>; cover: Array<{ arm: string; page: number; readings: unknown }>; stills?: unknown; door?: DoorRow[]; errors: string[] } = { hops: [], seen: [], cases: {}, painted: {}, cover: [], errors: [] };
  const note = (s: string): void => { result.errors.push(redactSecrets(s)); };
  const save = (): void => writeFileSync(join(out, 'result.json'), redactSecrets(JSON.stringify(result, null, 2)) + '\n');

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
  edge?.page.on('pageerror', (e) => note(e.message));
  edge?.page.on('console', (m) => { if (/portal tunnel/i.test(m.text())) note(m.text()); });
  try {
    /** Keep a case's hand-over pictures: judged, and the wrong ones written out. */
    /** Count what this page's worker has painted magenta so far into its arm's total. */
    let paintedSeen = 0;
    const countPaint = async (arm: string): Promise<void> => {
      const n = await ev<number>('window.__tpw ? window.__tpw.painted : 0');
      result.painted[arm] = (result.painted[arm] ?? 0) + Math.max(0, n - paintedSeen);
      paintedSeen = n;
    };
    const judge = async (arm: string, pageNo: number, name: string, pictures: Picture[], r: Stopped): Promise<void> => {
      await countPaint(arm);
      const ups = r.trans.filter(([, s]) => s >= 2 && s <= 5);
      if (!ups.length) { note(`${arm} ${name}: no tunnel was seen`); return; }
      const from = ups[0]![0], gone = r.trans.find(([t, s]) => t > from && (s === 6 || s === 0))?.[0] ?? ups.at(-1)![0];
      const stats: PictureStat[] = pictures.map((p) => pictureStat(p.t, p.data));
      const start = judgePictures(stats, from, (r.workerAt ?? from) + 500), whole = judgePictures(stats, from, gone);
      // Magenta is looked for in the whole recording, not only in a window: it must never be seen.
      const magenta = stats.flatMap((s, i) => (s.magenta > MAGENTA_FRACTION ? [i] : []));
      const seen: Seen = { arm, page: pageNo, case: name, handOverMs: r.workerAt === null ? null : Math.round(r.workerAt - from), start, whole, magenta: magenta.length, holds: await ev(HOLDS) };
      result.seen.push(seen);
      for (const i of [...new Set([...magenta.slice(0, 2), ...whole.black, ...whole.white, ...whole.blips, ...start.black, ...start.blips])].slice(0, 6)) {
        for (const k of [i - 1, i, i + 1]) if (pictures[k]) writeFileSync(join(out, `wrong-${arm}-${name}-${i}-${k - i + 1}-${Math.round(pictures[k]!.t - from)}ms.jpg`), Buffer.from(pictures[k]!.data, 'base64'));
      }
      log(`${arm} ${name}: hand-over ${seen.handOverMs} ms; start ${JSON.stringify({ ...start, black: start.black.length, white: start.white.length, blips: start.blips.length })}; whole black ${whole.black.length} white ${whole.white.length} blips ${whole.blips.length} worst ${whole.worstBlip}; magenta ${magenta.length}; canvas holds ${String(seen.holds)}`);
      save();
    };
    let preloaded = false;
    const openArm = async (arm: (typeof arms)[number], pageNo: number): Promise<void> => {
      if (firefox) {
        await fox?.close();
        const { enterWorldFirefox } = await import('./lib/game-session-firefox.ts');
        fox = await enterWorldFirefox({ url: await urlOf(arm), needsStaff: true, viewport, consoleFilter: /portal tunnel/i });
        page = fox.page as unknown as Page;
        const client = (fox.page as unknown as { client: { send(m: string, p: object, t?: number): Promise<unknown> } }).client;
        await client.send('script.addPreloadScript', { functionDeclaration: `() => { ${GL_PROFILE}; ${PAGE_WORKER_HOOK}; ${HOOKS} }` });
        cast = profilerCast((m, p, t) => client.send(m, p, t));
      } else {
        if (!preloaded) await page.addInitScript(`${GL_PROFILE};\n${PAGE_WORKER_HOOK};\n${HOOKS}`);
        preloaded = true;
        await cdp?.detach().catch(() => undefined);
        cdp = await page.context().newCDPSession(page); // a session per arm: its frame listener goes with it
        cast = await screencast(cdp);
      }
      paintedSeen = 0; // a new page counts from nothing
      // The login tunnel: the recording runs across the page load.
      await cast.start();
      await page.goto(await urlOf(arm), { waitUntil: 'domcontentloaded' });
      if (firefox) { for (let i = 0; i < 960 && !(await ev<boolean>('!!window.__tp && window.__tp.upAt !== null')); i++) await page.waitForTimeout(250); }
      else if (!(await waitForWorld(page, { timeoutMs: 240_000, log }))) throw new Error(`arm ${arm.name}: not in the world after loading the page`);
      for (let i = 0; i < 160 && !(await ev<boolean>('!!window.__tp && window.__tp.upAt !== null && window.__ac.gameUI.portalSpaceState === 0')); i++) await page.waitForTimeout(250);
      await page.waitForTimeout(5000); // the world's first 5 s, for the hitch after the login tunnel
      if (await ev<boolean>('!!window.__tp')) { const pictures = await cast.take(), r = await ev<Stopped>(STOP); result.hops.push(row(arm.name, pageNo, 'login', 'login', r, pictures).h); await judge(arm.name, pageNo, 'login', pictures, r); }
      else throw new Error('the page has no portal tunnel seam');
      // `--throttle N`: the page's main thread N times slower (Edge only), for the arrival-budget trade on a slow machine.
      if (throttle > 1 && !firefox) await cdp!.send('Emulation.setCPUThrottlingRate', { rate: throttle });
      const went = await gotoScenarioTask(page, home);
      if (!went.arrived) throw new Error(`goto home failed: ${JSON.stringify(went).slice(0, 300)}`);
      await page.waitForTimeout(8000);
    };
    const settled = async (): Promise<void> => {
      for (let i = 0; i < 120; i++) { if ((await ev<number>('window.__ac.gameUI.portalSpaceState')) === 0) break; await page.waitForTimeout(250); }
      await page.waitForTimeout(1500);
    };
    const row = (arm: string, pageNo: number, dest: string, kind: string, r: Stopped, pictures: Picture[], before = { workerFrames: 0, mainFrames: 0 }, inject?: number): { h: Hop; distinct: Picture[]; end: number } => {
      const distinct = distinctPictures(pictures);
      const windows: Window_[] = r.trans.map(([t, s], i) => ({ state: s, from: t, to: r.trans[i + 1]?.[0] ?? t }));
      const up = r.trans.find(([, s]) => s >= 2 && s <= 5), gone = r.trans.filter(([, s]) => s === 6).at(-1);
      // Built after the tunnel: the last time the count of built objects rose, and the first time covered loading had nothing left.
      const after = gone ? r.built.filter(([t]) => t >= gone[0]) : [];
      const atEnd = gone ? r.built.filter(([t]) => t < gone[0]).at(-1) : undefined;
      let most = atEnd?.[1] ?? 0, builtAt = gone?.[0] ?? 0;
      for (const [t, n] of after) if (n > most) { most = n; builtAt = t; }
      const loaded = !gone ? undefined : atEnd?.[2] === false ? gone[0] : after.find(([, , pacing]) => !pacing)?.[0];
      const end = r.trans.at(-1)?.[0] ?? 0;
      const states: Hop['states'] = {};
      for (const w of windows) {
        if (w.state === 0) continue;
        const to = w.state === 6 ? w.from + 1000 : w.to;
        const had = states[w.state]; // a second portal passes a state twice: the times add up, the worst freeze and block stand
        states[w.state] = {
          ms: (had?.ms ?? 0) + Math.round(to - w.from), freeze: Math.max(had?.freeze ?? 0, Math.round(longestFreeze(distinct, w.from, to, end))),
          block: Math.max(had?.block ?? 0, Math.round(Math.max(0, ...r.blocks.filter(([a, b]) => b > w.from && a < to).map(([a, b]) => b - a)))),
        };
      }
      const injected = r.injected.map((i) => ({ state: i.state, ms: Math.round(i.to - i.from), drawer: i.drawer, freeze: Math.round(longestFreeze(distinct, i.from, i.to, end)) }));
      // Over the whole trip (tunnel up to 1 s past its end): pictures that stayed longer than 50 ms, and the time they stayed above 33 ms.
      const gaps = up && gone ? distinct.map((p, i) => ({ from: p.t, ms: (distinct[i + 1]?.t ?? end) - p.t })).filter((g) => g.from + g.ms > up[0] && g.from < gone[0] + 1000).map((g) => g.ms) : [];
      const h: Hop = {
        longPictures: gaps.filter((ms) => ms > 50).length, frozenMs: Math.round(gaps.reduce((n, ms) => n + Math.max(0, ms - 33), 0)),
        ...(kind === 'login' && gone ? { after5s: { freeze: Math.round(longestFreeze(distinct.filter((p) => p.t >= gone[0]), gone[0], gone[0] + 5000, gone[0] + 5000)), block: Math.round(Math.max(0, ...r.blocks.filter(([a]) => a >= gone[0] && a < gone[0] + 5000).map(([a, b]) => b - a))) } } : {}),
        arm, page: pageNo, dest, kind, tunnelMs: up && gone ? Math.round(gone[0] - up[0]) : null, states,
        workerFrames: r.workerFrames - before.workerFrames, mainFrames: r.mainFrames - before.mainFrames, pictures: pictures.length, distinct: distinct.length,
        handOverMs: r.handOverMs === null ? null : Math.round(r.handOverMs), arrival: r.arrival, times: arrivalTimes(r.gate),
        switches: [...new URLSearchParams(r.search)].filter(([k]) => k === 'portalworker' || k === 'arrivalbudget' || k === 'linkqueue').map(([k, v]) => `${k}=${v}`).join('&'),
        builtAfterMs: gone ? Math.round(builtAt - gone[0]) : null, loadedAfterMs: gone && loaded !== undefined ? Math.round(loaded - gone[0]) : null,
        ...(inject !== undefined ? { injected } : {}),
      };
      return { h, distinct, end };
    };
    const hop = async (arm: string, pageNo: number, scenario: (typeof towns)[number], kind: string, inject?: number, again?: (typeof towns)[number]): Promise<void> => {
      await cast!.start();
      const before = await ev<{ workerFrames: number; mainFrames: number }>(START);
      if (inject !== undefined) await ev(`window.__tp.inject = { state: ${inject}, ms: 200 }`);
      await chatLine(page, scenario.teleport);
      for (let i = 0; i < 80 && (await ev<number>('window.__tp.trans.length')) === 0; i++) await page.waitForTimeout(250);
      if (again) { // a second portal while the first tunnel is on its way out
        for (let i = 0; i < 400 && (await ev<number>('window.__ac.gameUI.portalSpaceState')) !== 5; i++) await page.waitForTimeout(25);
        await chatLine(page, again.teleport);
        await page.waitForTimeout(1500);
      }
      await settled();
      const r = await ev<Stopped>(STOP);
      const pictures = await cast!.take();
      await judge(arm, pageNo, `${kind}-${scenario.name}`, pictures, r);
      const { h, distinct, end } = row(arm, pageNo, scenario.name, kind, r, pictures, before, inject);
      const states = h.states, injected = h.injected ?? [];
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
      if (drawer !== 'worker' || !(await ev<boolean>('!!(window.__tpw && window.__tpw.worker)'))) throw new Error(`stills: the hooked worker is not drawing (drawer ${drawer})`);
      await page.waitForTimeout(2500); // past the first roll segment's start
      const pageOrigin = await ev<number>('performance.timeOrigin');
      const frozen = await ev<number>(`(() => { const ui = window.__ac.gameUI, t = performance.now(); ui.portalClock = () => t / 1000; return t; })()`);
      await ev(`window.__tpw.worker.postMessage({ __proof: 'freeze', pageMs: ${frozen}, pageOrigin: ${pageOrigin} })`);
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
      // Leave the page as it was: the worker's own clock back, and the tunnel closed, which restores the portal clock.
      await ev("window.__tpw.worker.postMessage({ __proof: 'thaw' })");
      await ev('window.__ac.gameUI.hidePortalSpace()');
      await page.waitForTimeout(1000);
    };

    const TUNNEL = 'window.__ac.gameUI.uiHost.portalTunnel';
    const reading = (): Promise<{ state: number; drawer: string | null; workerFrames: number; mainFrames: number }> =>
      ev(`(() => { const p = ${TUNNEL}; return { state: window.__ac.gameUI.portalSpaceState, drawer: p.drawer || null, workerFrames: p.workerFrames || 0, mainFrames: p.drawCount }; })()`);
    const until = async (js: string): Promise<boolean> => {
      for (let i = 0; i < 400; i++) { if (await ev<boolean>(js)) return true; await page.waitForTimeout(25); }
      return false;
    };
    /** A tunnel with something done to it on the way: `act` runs once `when` holds. Records the readings around it and judges the pictures. */
    const liveCase = async (arm: string, pageNo: number, name: string, start: () => Promise<unknown>, when: string, act: () => Promise<unknown>): Promise<void> => {
      await cast!.start();
      await ev(START);
      await start();
      const reached = await until(when);
      const before = await reading();
      if (reached) await act();
      await page.waitForTimeout(300);
      const after = await reading();
      await page.waitForTimeout(400);
      const later = await reading();
      await settled();
      const r = await ev<Stopped>(STOP);
      const pictures = await cast!.take();
      const distinct = distinctPictures(pictures);
      const ups = r.trans.filter(([, s]) => s >= 2 && s <= 5), from = ups[0]?.[0] ?? 0, to = ups.at(-1)?.[0] ?? 0;
      await judge(arm, pageNo, name, pictures, r);
      result.cases[name] = { reached, before, after, later, end: await reading(), states: r.trans.map(([, s]) => s).join(','), longestFreezeMs: Math.round(longestFreeze(distinct, from, to, to)) };
      log(`case ${name}: ${JSON.stringify(result.cases[name])}`);
      save();
    };
    /** A held tunnel whose worker stops reporting for 3 s and then goes on: who draws before, during and after. */
    const quietCase = async (arm: string, pageNo: number): Promise<void> => {
      await cast!.start();
      await ev(START);
      await ev('window.__ac.gameUI.showPortalSpace()');
      const reached = await until(`${TUNNEL}.drawer === 'worker'`);
      await page.waitForTimeout(600);
      const before = await reading();
      await ev("window.__tpw.worker.postMessage({ __proof: 'quiet', ms: 3000 })");
      await page.waitForTimeout(400);
      const early = await reading();
      await page.waitForTimeout(1600);
      const quiet = await reading();
      await page.waitForTimeout(2500);
      const resumed = await reading();
      await ev('window.__ac.gameUI.hidePortalSpace()');
      await page.waitForTimeout(1000);
      const r = await ev<Stopped>(STOP);
      await judge(arm, pageNo, 'quiet-worker', await cast!.take(), r);
      result.cases['quiet-worker'] = { reached, before, at400ms: early, at2000ms: quiet, at4500ms: resumed, workersMade: await ev('window.__tpw.made') };
      log(`case quiet-worker: ${JSON.stringify(result.cases['quiet-worker'])}`);
      save();
    };
    const liveCases = async (arm: string, pageNo: number): Promise<void> => {
      const town = towns[0]!;
      const teleport = (to: (typeof towns)[number]) => (): Promise<unknown> => chatLine(page, to.teleport);
      // A second portal while the first tunnel is on its way out.
      await liveCase(arm, pageNo, 'portal-during-exit', teleport(town), 'window.__ac.gameUI.portalSpaceState === 5', teleport(home));
      await quietCase(arm, pageNo);
      await liveCase(arm, pageNo, 'after-quiet', teleport(town), 'window.__ac.gameUI.portalSpaceState === 3', async () => undefined);
      await liveCase(arm, pageNo, 'page-context-lost', teleport(home), `${TUNNEL}.drawer === 'worker'`, () =>
        ev(`(() => { const e = window.__ac.sceneManager.renderer.getContext().getExtension('WEBGL_lose_context'); e.loseContext(); setTimeout(() => e.restoreContext(), 250); })()`));
      await liveCase(arm, pageNo, 'after-page-restore', teleport(town), 'window.__ac.gameUI.portalSpaceState === 3', async () => undefined);
      // A fresh page: after a restore of the page's context a lost worker is replaced at once, and this case is the other one (the worker's loss alone).
      await cast!.stop();
      await openArm(arms.find((a) => a.name === arm)!, pageNo);
      await liveCase(arm, pageNo, 'worker-context-lost', teleport(town), `${TUNNEL}.drawer === 'worker'`, () => ev("window.__tpw.worker.postMessage({ __proof: 'lose' })"));
      result.cases['worker-context-lost-injected'] = await ev('({ lost: window.__tpw.lost, errors: window.__tpw.errors })');
      await liveCase(arm, pageNo, 'after-worker-loss', teleport(home), 'window.__ac.gameUI.portalSpaceState === 3', async () => undefined);
    };
    /** The logoff's tunnel; the page is at character select afterwards. */
    const logoff = async (arm: string, pageNo: number): Promise<void> => {
      await cast!.start();
      const before = await ev<{ workerFrames: number; mainFrames: number }>(START);
      await ev('window.__ac.gameUI.callbacks.onLogout()');
      await until('window.__tp.trans.some((x) => x[1] >= 2 && x[1] <= 5)');
      await page.waitForTimeout(9000);
      const r = await ev<Stopped>(STOP);
      const pictures = await cast!.take();
      result.hops.push(row(arm, pageNo, 'logoff', 'logoff', r, pictures, before).h);
      await judge(arm, pageNo, 'logoff', pictures, r);
      result.cases[`logoff-${arm}`] = { states: r.trans.map(([, s]) => s).join(','), workerFrames: r.workerFrames, mainFrames: r.mainFrames, end: await reading() };
      log(`case logoff-${arm}: ${JSON.stringify(result.cases[`logoff-${arm}`])}`);
      save();
    };
    let input: import('./lib/portal-tunnel-door.ts').TrustedInput | null = null;
    const stilled = new Set<string>();
    /** `--door`: one page load by the front door, measured from Play. */
    const doorLogin = async (name: string, params: Array<[string, string]>, pageNo: number, dwellMs: number): Promise<DoorRow> => {
      const session = await import('./lib/game-session.ts');
      const { bidiInput, clickProbe, doorCredentials, doorFacts, doorMore, doorPage, typingProbe, DOOR_PROBE } = await import('./lib/portal-tunnel-door.ts');
      const loginUrl = await urlOf(arms.find((a) => a.name === 'default')!);
      const { account, password } = doorCredentials(loginUrl, process.env);
      const bare = session.doorUrl({ door: true, cb: 'portaltunneldoor', params: [] });
      const url = session.doorUrl({ door: true, cb: 'portaltunneldoor', params: session.withToolDiagnostics(bare, [...session.ownFilesBootParams(process.env), ['debug', '1'], ['degmul', '1'], ['renderAdapt', '0'], ...params]) });
      if (firefox) {
        await fox?.close();
        const { enterWorldFirefox } = await import('./lib/game-session-firefox.ts');
        fox = await enterWorldFirefox({ url: loginUrl, needsStaff: true, viewport, consoleFilter: /portal tunnel/i }); // the files and the account, then the door
        page = fox.page as unknown as Page;
        const client = (fox.page as unknown as { client: { send(m: string, p: object, t?: number): Promise<unknown> } }).client;
        await client.send('script.addPreloadScript', { functionDeclaration: `() => { ${DOOR_PROBE}; ${HOOKS} }` });
        cast = profilerCast((m, p, t) => client.send(m, p, t));
        const { context } = fox.page as unknown as { context: string };
        input = bidiInput((m, p) => client.send(m, p), context);
      } else {
        // Edge keeps one page: it is still in the world of the last load (or of the first URL login).
        if (!preloaded) await page.addInitScript(`${DOOR_PROBE};\n${HOOKS}`);
        preloaded = true;
        await cdp?.detach().catch(() => undefined);
        cdp = await page.context().newCDPSession(page);
        cast = await screencast(cdp);
        const edgePage = page;
        input = { key: (ch) => edgePage.keyboard.press(ch), click: (x, y) => edgePage.mouse.click(x, y) };
      }
      // Out of the world first: ACE keeps the URL login's session for a moment, and a refused sign-in would give the door arm time a player does not have.
      const went = await gotoScenarioTask(page, home);
      if (!went.arrived) note(`${name}: not home before the door: ${JSON.stringify(went).slice(0, 200)}`);
      await page.waitForTimeout(3000);
      await page.goto('about:blank', { waitUntil: 'load' });
      await page.waitForTimeout(6000);
      // The recording covers the door and the arrival, in both arms alike.
      await cast.start();
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      const plain = { evaluate: (js: string) => ev(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
      const base = (firefox ? doorPage(plain) : page) as unknown as Page;
      const probing = argv.includes('--door-inputs');
      let typing: Awaited<ReturnType<typeof typingProbe>> | null = null, clicks: Awaited<ReturnType<typeof clickProbe>> | null = null;
      const driver = {
        evaluate: (js: string) => base.evaluate(js),
        waitForTimeout: (ms: number) => base.waitForTimeout(ms),
        click: (selector: string) => base.click(selector),
        fill: async (selector: string, value: string) => {
          if (probing && !typing && selector === session.DOOR_SELECTORS.account) typing = await typingProbe(plain, input!, selector);
          // `--signin-wait <s>`: a player who sits on the sign-in screen that long before signing in
          if (selector === session.DOOR_SELECTORS.account && Number(arg('--signin-wait', '0')) > 0) await page.waitForTimeout(Number(arg('--signin-wait', '0')) * 1000);
          // the browser tool's own error text quotes the value it was filling in: never let the password out in one
          await base.fill(selector, value).catch(() => { throw new Error(`could not fill ${selector}`); });
        },
        waitForFunction: (js: string, a?: unknown, o?: { timeout?: number; polling?: number }) => base.waitForFunction(js, a, o),
      } as unknown as Page;
      let playAt = 0, selectEnd = 0;
      const beforePlay = async (): Promise<void> => {
        // `--still`: the select screen while "Loading game assets" is up, with the figure drawn
        if (arg('--still', '') && !stilled.has(name)) {
          for (let i = 0; i < 100; i++) {
            const [up, drawn, ever] = await ev<[boolean, boolean, boolean]>(`(() => { const D = window.__tpd, c = D.chip; return [!!c.length && c[c.length - 1][1], D.preview.length > 0, c.length > 0]; })()`);
            if (up && drawn) { writeFileSync(join(out, `select-text-${name}.png`), await page.screenshot()); break; }
            if ((ever && !up) || (drawn && !ever && i > 40)) break;
            await page.waitForTimeout(100);
          }
        }
        if (probing) clicks = await clickProbe(plain, input!, session.DOOR_SELECTORS.card);
        // the wait counts from the first card, as a player's does
        const left = await ev<number>(`(window.__tpd.cardsAt ?? (performance.timeOrigin + performance.now())) + ${dwellMs} - (performance.timeOrigin + performance.now())`);
        if (left > 0) await page.waitForTimeout(left);
        // `--still`: also the select screen of each arm's first door login, after its numbers end (`selectEnd`).
        selectEnd = await ev<number>('performance.timeOrigin + performance.now()');
        if (arg('--still', '') && !stilled.has(name)) writeFileSync(join(out, `select-${name}.png`), await page.screenshot());
        playAt = await ev<number>('performance.timeOrigin + performance.now()');
      };
      const drive = await session.driveDoor(driver, { account, password, character: arg('--character', ''), selectDwellMs: 0, beforePlay, log });
      if (!firefox && !(await waitForWorld(page, { timeoutMs: 240_000, log }))) throw new Error(`door arm ${name}: not in the world after Play`);
      for (let i = 0; i < 960 && !(await ev<boolean>('!!window.__tp && window.__tp.upAt !== null && window.__ac.gameUI.portalSpaceState === 0')); i++) await page.waitForTimeout(250);
      await page.waitForTimeout(5000);
      if (!(await ev<boolean>('!!window.__tp && !!window.__tpd'))) throw new Error(`door arm ${name}: the page has no portal tunnel seam or no door probe`);
      const pictures = await cast.take(), r = await ev<Stopped>(STOP);
      await cast.stop();
      cast = null;
      const h = row(name, pageNo, 'door', 'door', r, pictures).h;
      result.hops.push(h);
      const probe = await ev<Parameters<typeof doorFacts>[0]>('window.__tpd');
      const facts = doorFacts(probe, playAt, dwellMs, r.trans.at(-1)?.[0] ?? playAt);
      const more = doorMore(probe, distinctPictures(pictures), playAt, r.trans, selectEnd || playAt);
      const tunnelFreezeMs = Math.max(0, ...Object.entries(h.states).filter(([s]) => Number(s) >= 2 && Number(s) <= 5).map(([, v]) => v.freeze));
      const out_: DoorRow = { arm: name, page: pageNo, dwellMs, attempts: drive.attempts, tunnelMs: h.tunnelMs, tunnelFreezeMs, ...facts, ...more };
      const typed = typing as Awaited<ReturnType<typeof typingProbe>> | null, clicked = clicks as Awaited<ReturnType<typeof clickProbe>> | null;
      if (typed && clicked) {
        const of = (xs: typeof typed.samples): [number, number] => { const v = xs.map((s) => s.frameMs).sort((a, b) => a - b); return [v.at(-1) ?? 0, v[Math.floor(v.length / 2)] ?? 0]; };
        const [keyMaxMs, keyMedianMs] = of(typed.samples), [clickMaxMs, clickMedianMs] = of(clicked.samples);
        out_.inputs = { typed: typed.typed, cards: clicked.cards, took: clicked.took, samples: [...typed.samples, ...clicked.samples], keyMaxMs, keyMedianMs, clickMaxMs, clickMedianMs };
      }
      // `--still <scenario>`: one still of the world for each arm's first door login, by day (the scenario pins the time).
      const still = arg('--still', '');
      if (still && !stilled.has(name)) {
        stilled.add(name);
        const went = await gotoScenarioTask(page, loadScenario(still));
        if (!went.arrived) note(`${name}: not at ${still} for the still: ${JSON.stringify(went).slice(0, 200)}`);
        await page.waitForTimeout(15_000);
        writeFileSync(join(out, `still-${name}-${still}.png`), await page.screenshot());
      }
      return out_;
    };
    if (doorSeconds !== null) {
      const { doorControlHolds } = await import('./lib/portal-tunnel-door.ts');
      const pair: Array<[string, Array<[string, string]>]> = [['early', []], ['early-off', [['earlyprograms', '0']]]];
      const each = Math.max(1, logins);
      // `--arms early` or `--arms early-off`: that arm alone (one freshly started browser per login), and no control check.
      const chosen = argv.includes('--arms') ? pair.filter(([name]) => only.includes(name)) : pair;
      if (!chosen.length) { note('--arms names no door arm (early, early-off)'); return 2; }
      for (let n = 0; n < each * chosen.length; n++) {
        const [name, params] = chosen[(n + (n >> 1)) % chosen.length]!;
        const r = await doorLogin(name, params, n, doorSeconds * 1000).catch(async (e: unknown) => {
          await cast?.stop().catch(() => undefined);
          cast = null;
          throw new Error(`door login ${n} (${name}) failed, run ended: ${(e as Error).message}`);
        });
        (result.door ??= []).push(r);
        log(`door ${JSON.stringify(r)}`);
        save();
      }
      const first = (name: string): DoorRow => result.door!.find((r) => r.arm === name)!;
      // a select screen with no character figure says nothing about the preview, and the run must not read as if it did
      // (a quick player, under 10 s, presses Play before the figure is up: not asked of those runs)
      const bare = doorSeconds >= 10 ? result.door!.filter((r) => !r.previewPictures) : [];
      if (bare.length) { note(`no character figure was drawn on the select screen in ${bare.length} of ${result.door!.length} logins (the page serves no preview set, or the preview failed)`); return 1; }
      if (chosen.length === 1) return 0;
      if (doorControlHolds(first('early'), first('early-off'))) return 0;
      note('the ?earlyprograms=0 control linked no differently from the default arm');
      return 1;
    }
    if (argv.includes('--go-home')) { // only: sign in, go home, leave (to put a character back after a cancelled run)
      await openArm(arms[0]!, 0);
      log(`at home: ${home.name}`);
      return 0;
    }
    if (logins > 0) { // only logins: `--profile N` profiled ones first (worker off), then off and on in turn, all in this browser and profile
      const profile = arms.find((a) => a.name === 'profile')!;
      const pair = arms.filter((a) => only.includes(a.name)); // the first two of `--arms` (default: off and on)
      const order = [...Array.from({ length: profiled }, () => profile), ...Array.from({ length: logins * 2 }, (_, i) => pair[(i + (i >> 1)) % 2]!)];
      for (const [n, arm] of order.entries()) {
        await openArm(arm, n);
        const h = result.hops.filter((q) => q.kind === 'login').at(-1)!;
        const blocks = arm.name === 'profile' ? await ev<unknown>('window.__glp ? window.__glp.blocks : null') : null;
        log(`login ${n} ${arm.name}: tunnel ${h.tunnelMs} ms, after it ${JSON.stringify(h.after5s)}, ${Object.entries(h.states).map(([s, v]) => `${s}: freeze ${v.freeze} block ${v.block}`).join(' | ')}${blocks ? `; blocks ${JSON.stringify(blocks)}` : ''}`);
        log(`login ${n} ${arm.name} times: ${JSON.stringify(h.times ?? null)}`);
        await cast!.stop();
        cast = null;
        save();
      }
      return 0;
    }
    for (let round = 0; round < rounds; round++) {
      const picked = only.map((n) => arms.find((a) => a.name === n)!);
      for (const arm of measure ? [...picked.slice(round % picked.length), ...picked.slice(0, round % picked.length)] : arms.filter((a) => only.includes(a.name))) {
        const n = round * arms.length + arms.indexOf(arm);
        await openArm(arm, n);
        result.gpu ??= await ev(`(() => { const gl = window.__ac.sceneManager.renderer.getContext(); const e = gl.getExtension('WEBGL_debug_renderer_info'); return { gpu: e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : null, canvas: gl.drawingBufferWidth + 'x' + gl.drawingBufferHeight, ua: navigator.userAgent }; })()`);
        if (measure) {
          for (const town of towns) {
            await hop(arm.name, n, town, 'first');
            await hop(arm.name, n, home, 'return');
          }
          for (const town of towns.slice(0, 3)) await hop(arm.name, n, town, 'second', undefined, home);
          if (round === 0) for (const state of [4, 5]) { await hop(arm.name, n, towns[0]!, `control${state}`, state); await hop(arm.name, n, home, 'home'); }
          result.cover.push({ arm: arm.name, page: n, readings: await ev('window.__ac.acgl2.coverLoad ? window.__ac.acgl2.coverLoad.readings : null') });
          save();
          await cast!.stop();
          cast = null;
          continue;
        }
        for (const [i, town] of [towns[0]!, towns[1]!, towns[0]!].entries()) {
          await hop(arm.name, n, town, i < 2 ? 'first' : 'return');
          await hop(arm.name, n, home, 'home');
        }
        if (!measure && round === 0 && (arm.name === 'off' || arm.name === 'on' || arm.name === 'default') && throttle === 1) {
          for (const state of [4, 5]) {
            await hop(arm.name, n, towns[0]!, `control${state}`, state);
            await hop(arm.name, n, home, 'home');
          }
        }
        if (!measure && round === 0 && arm.name === 'on' && throttle === 1) {
          await stills();
          await liveCases(arm.name, n);
        }
        if (throttle > 1 && !firefox) await cdp!.send('Emulation.setCPUThrottlingRate', { rate: 1 });
        // The lost worker context lasts for the session: a fresh page, so the logoff is the worker's again (and a second login is judged).
        if (!measure && round === 0 && arm.name === 'on' && throttle === 1) { await cast!.stop(); await openArm(arm, n); }
        result.cover.push({ arm: arm.name, page: n, readings: await ev('window.__ac.acgl2.coverLoad ? window.__ac.acgl2.coverLoad.readings : null') });
        const went = await gotoScenarioTask(page, home);
        if (!went.arrived) note(`${arm.name}: not home before the logoff`);
        await page.waitForTimeout(3000);
        await logoff(arm.name, n);
        await cast!.stop();
        cast = null;
      }
    }
    const verdict = proofVerdict(casesOf(result.seen), result.painted, !measure);
    return verdict.ok ? 0 : 1;
  } catch (e) {
    note((e as Error).stack ?? String(e));
    log(`FAILED ${(e as Error).message}`);
    return 2;
  } finally {
    save();
    // Home again (each arm ends there before its logoff; a failed run may not have).
    try { if (result.errors.length && (await ev<boolean>('window.__ac.gameUI.portalSpaceState === 0'))) { await chatLine(page, home.teleport); await page.waitForTimeout(8000); } } catch { /* the page is gone or at character select */ }
    summarize(out, redactSecrets);
    await (fox ? fox.close() : edge?.browser.close())?.catch(() => undefined);
  }
}

function casesOf(seen: readonly Seen[]): CaseResult[] {
  return seen.map((s) => ({ arm: s.arm, case: s.case, magenta: s.magenta, wrong: caseWrong(s.start, s.whole, s.magenta) || (s.arm !== 'off' && s.arm !== 'noclear' && canvasHolds(s.holds)) }));
}

function summarize(out: string, redact: (s: string) => string): void {
  const r = JSON.parse(readFileSync(join(out, 'result.json'), 'utf8')) as { gpu?: unknown; hops: Hop[]; seen: Seen[]; cases: Record<string, unknown>; painted: Record<string, number>; cover: Array<{ arm: string; readings: unknown }>; stills?: unknown; door?: DoorRow[]; errors: string[] };
  const range = (xs: number[]): string => (xs.length ? `${[...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]} (${Math.min(...xs)}-${Math.max(...xs)})` : '-');
  console.log(`\nrenderer ${JSON.stringify(r.gpu)}`);
  console.log('arm | hops | tunnel ms median (range) | freeze s3 | freeze s4 | freeze s5 | freeze s6 | block s5 | s4 ms');
  for (const arm of ['off', 'on', 'default', 'early', 'noclear']) {
    for (const kind of ['first', 'return']) {
      const hops = r.hops.filter((h) => h.arm === arm && (kind === 'first' ? h.kind === 'first' : h.kind === 'return' || h.kind === 'home'));
      const of = (s: string, k: 'freeze' | 'block' | 'ms'): string => range(hops.map((h) => h.states[s]?.[k]).filter((v): v is number => v !== undefined));
      console.log(`${arm} ${kind} | ${hops.length} | ${range(hops.map((h) => h.tunnelMs).filter((v): v is number => v !== null))} | ${of('3', 'freeze')} | ${of('4', 'freeze')} | ${of('5', 'freeze')} | ${of('6', 'freeze')} | ${of('5', 'block')} | ${of('4', 'ms')}`);
    }
  }
  console.log('\narrival ring, first visits: arm | switches | state 3 (hold) ms | ring holdMs | deadline flushes | hand-over ms (all hops)');
  for (const arm of ['off', 'on', 'default', 'early', 'noclear']) {
    const all = r.hops.filter((h) => h.arm === arm), first = all.filter((h) => h.kind === 'first');
    console.log(`  ${arm} | ${first[0]?.switches ?? '-'} | ${range(first.map((h) => h.states['3']?.ms).filter((v): v is number => v !== undefined))} | ${range(first.map((h) => h.arrival?.holdMs).filter((v): v is number => typeof v === 'number').map(Math.round))} | ${first.filter((h) => h.arrival?.flushFired).length} | ${range(all.map((h) => h.handOverMs).filter((v): v is number => v !== null))}`);
  }
  console.log('\nthe whole trip, median (min-max): arm | kind | n | trip ms | freeze s2 | s3 | s4 | s5 | s6 | block s2 | s3 | s4 | s5 | s6 | built after tunnel ms | loading done after ms');
  for (const kind of ['login', 'first', 'return', 'second', 'logoff']) {
    for (const arm of ['off', 'on', 'profile']) {
      const all = r.hops.filter((h) => h.arm === arm && (kind === 'return' ? h.kind === 'return' || h.kind === 'home' : h.kind === kind));
      if (!all.length) continue;
      const num = (xs: Array<number | null | undefined>): string => range(xs.filter((v): v is number => typeof v === 'number'));
      const per = (k: 'freeze' | 'block'): string => ['2', '3', '4', '5', '6'].map((s) => num(all.map((h) => h.states[s]?.[k]))).join(' | ');
      console.log(`${arm} | ${kind} | ${all.length} | ${num(all.map((h) => h.tunnelMs))} | ${per('freeze')} | ${per('block')} | ${num(all.map((h) => h.builtAfterMs))} | ${num(all.map((h) => h.loadedAfterMs))}`);
    }
  }
  console.log(`covered loading readings per page: ${JSON.stringify(r.cover)}`);
  console.log('\ncontrol (200 ms block in the tunnel draw):');
  for (const h of r.hops.filter((q) => q.kind.startsWith('control'))) console.log(`  ${h.arm} state ${h.kind.slice(7)}: ${h.injected?.length ? h.injected.map((i) => `block ${i.ms} ms (drawer ${i.drawer}) -> longest picture freeze over it ${i.freeze} ms`).join(', ') : 'NOT SEEN'}`);
  console.log('\nhand-over pictures (tunnel start to hand-over + 500 ms): arm | case | hand-over ms | pictures | luma min-max | black | white | wrong (excursion) | worst');
  for (const s of r.seen) console.log(`  ${s.arm} | ${s.case} | ${s.handOverMs} | ${s.start.pictures} | ${s.start.minLuma}-${s.start.maxLuma} | ${s.start.black.length} | ${s.start.white.length} | ${s.start.blips.length} | ${s.start.worstBlip} (whole tunnel: black ${s.whole.black.length} white ${s.whole.white.length} wrong ${s.whole.blips.length} worst ${s.whole.worstBlip})`);
  console.log('\nmagenta (the worker canvas painted at each tunnel end): arm | case | magenta pictures | overlay canvas holds (rgba) after the case');
  for (const s of r.seen.filter((q) => q.arm !== 'off')) console.log(`  ${s.arm} | ${s.case} | ${s.magenta} | ${String(s.holds)}`);
  for (const line of proofVerdict(casesOf(r.seen), r.painted).lines) console.log(`  HAND-OVER CHECK ${line}`);
  if (r.door?.length) {
    for (const d of r.door) console.log(`  calls of 25 ms or more, ${d.arm} login ${d.page}: before Play ${JSON.stringify(d.slow ?? {})}; after Play ${JSON.stringify(d.slowAfterPlay ?? {})}`);
    console.log('\ndoor: field | arm median (range)');
    const rows = r.door.map((d) => ({ ...d, ...(d.inputs ? { keyMaxMs: d.inputs.keyMaxMs, keyMedianMs: d.inputs.keyMedianMs, clickMaxMs: d.inputs.clickMaxMs, clickMedianMs: d.inputs.clickMedianMs, typed: d.inputs.typed, cards: d.inputs.cards, took: d.inputs.took } : {}) }) as unknown as Record<string, unknown>);
    for (const key of Object.keys(rows[0]!).filter((k) => !['arm', 'page', 'inputs'].includes(k))) {
      console.log(`  ${key} | ${['early', 'early-off'].map((a) => `${a} ${range(rows.filter((q) => q.arm === a).map((q) => q[key]).filter((v): v is number => typeof v === 'number'))}`).join(' | ')}`);
    }
  }
  console.log(`\ncases ${JSON.stringify(r.cases)}`);
  console.log(`\nstills ${JSON.stringify(r.stills ?? null)}`);
  console.log(redact(`errors ${JSON.stringify(r.errors.slice(0, 8))}`));
}

if (process.argv[1] && /portal-tunnel-proof\.ts$/.test(process.argv[1])) {
  void run().catch(async (e: unknown) => {
    const { redactSecrets } = await import('./lib/game-session.ts');
    console.error(redactSecrets(`[proof] ${(e as Error).stack ?? String(e)}`));
    return 2;
  }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
