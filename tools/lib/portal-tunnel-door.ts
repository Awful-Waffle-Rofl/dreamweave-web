/**
 * portal-tunnel-proof `--door <seconds>`: the front door path, which a URL login skips. The page opens the door, signs in, waits on character select and presses Play
 * (game-session.ts `driveDoor`); this file holds the page probe, what is read from it, and the driver calls for a page that has only `evaluate` (Firefox over BiDi).
 */

/**
 * Installed before the page's scripts, on a door page only: every `linkProgram` with its time and whether its canvas is in the document (the game's is; the door's
 * character preview draws on one that is not), every gap between two animation frames over 33 ms, and every time a zero timer came back late by as much. Also
 * when the account field and the first character card were first in the page, every picture the character preview put on its visible 2D canvas, and every
 * WebGL2 call or preview copy that held the page 25 ms or more (the call it waited in). Epoch ms.
 */
export const DOOR_PROBE = `(() => {
  if (window.top !== window || window.__tpd || !new URLSearchParams(location.search).has('frontDoor')) return;
  const epoch = () => performance.timeOrigin + performance.now();
  const D = window.__tpd = { links: [], frames: [], blocks: [], acctAt: null, cardsAt: null, preview: [], slow: [], chip: [], linkDur: [] };
  // each link of the game's canvas from linkProgram until its fence answers (the link queue waits with one), with the shaders' lengths as its name
  const lens = new WeakMap(), sigs = new WeakMap();
  const pends = new WeakMap();
  let chipOn = false;
  const SLOW = 25;
  const timed = (name, f, self, a) => {
    const s = performance.now();
    try { return f.apply(self, a); } finally { const ms = performance.now() - s; if (ms >= SLOW) D.slow.push([performance.timeOrigin + s, Math.round(ms), name + (self.canvas && self.canvas.isConnected ? ' page canvas' : ' hidden canvas')]); }
  };
  const C2 = window.CanvasRenderingContext2D;
  if (C2) for (const name of ['drawImage', 'putImageData']) {
    const put = C2.prototype[name];
    C2.prototype[name] = function (...a) {
      const c = this.canvas;
      if (c && c.classList && c.classList.contains('dwfs-canvas')) { const t = epoch(); if (!(t - D.preview[D.preview.length - 1] < 2)) D.preview.push(t); }
      return c && c.classList && c.classList.contains('dwfs-canvas') ? timed(name, put, this, a) : put.apply(this, a);
    };
  }
  const seen = () => {
    const d = window.document;
    if (!d || !d.querySelector) return;
    const chip = d.querySelector('.dwfs-chip'), on = !!chip && !chip.hidden && chip.textContent === 'Loading game assets';
    if (on !== chipOn) { chipOn = on; D.chip.push([epoch(), on]); }
    if (D.acctAt === null && d.querySelector('#dwfd-acct')) D.acctAt = epoch();
    if (D.cardsAt === null && d.querySelector('[data-dw-test="select-card"]')) D.cardsAt = epoch();
  };
  const proto = window.WebGL2RenderingContext.prototype, link = proto.linkProgram;
  proto.linkProgram = function (program) { D.links.push([epoch(), !!(this.canvas && this.canvas.isConnected)]); return timed('linkProgram', link, this, [program]); };
  const after = (name, f) => { const base = proto[name]; if (base) proto[name] = function (...a) { const r = base.apply(this, a); f(this, a, r); return r; }; };
  after('linkProgram', (gl, a) => { pends.set(gl, { t: epoch(), sig: typeof a[0] === 'object' ? sigs.get(a[0]) || '?' : '?', sync: null }); });
  for (const name of Object.getOwnPropertyNames(proto)) {
    const d = Object.getOwnPropertyDescriptor(proto, name);
    if (name === 'constructor' || name === 'linkProgram' || !d || typeof d.value !== 'function') continue;
    proto[name] = function (...a) { return timed(name, d.value, this, a); };
  }
  after('shaderSource', (gl, a) => { lens.set(a[0], a[1].length); });
  after('attachShader', (gl, a) => { sigs.set(a[0], (sigs.has(a[0]) ? sigs.get(a[0]) + '+' : '') + lens.get(a[1])); });
  after('fenceSync', (gl, a, r) => { const p = pends.get(gl); if (p && !p.sync) p.sync = r; });
  after('clientWaitSync', (gl, a, r) => { const p = pends.get(gl); if (p && p.sync === a[0] && r !== 37147) { D.linkDur.push([p.t, Math.round(epoch() - p.t), p.sig, !!(gl.canvas && gl.canvas.isConnected)]); pends.delete(gl); } });
  let framed = epoch();
  const frame = () => { seen(); const t = epoch(); if (t - framed > 33) D.frames.push([framed, t]); framed = t; requestAnimationFrame(frame); };
  requestAnimationFrame(frame);
  let beaten = epoch();
  const beat = () => { const t = epoch(); if (t - beaten > 33) D.blocks.push([beaten, t]); beaten = t; setTimeout(beat, 0); };
  setTimeout(beat, 0);
})()`;

export interface DoorProbe {
  links: Array<[number, boolean]>; frames: Array<[number, number]>; blocks: Array<[number, number]>;
  acctAt?: number | null; cardsAt?: number | null; preview?: number[]; slow?: Array<[number, number, string]>;
  chip?: Array<[number, boolean]>; linkDur?: Array<[number, number, string, boolean?]>;
}

/** One trusted input, from the moment the tool sends it: until the browser answered (the page handled it) and until a frame after that. */
export interface InputSample { at: number; kind: 'key' | 'click'; actMs: number; frameMs: number }

export interface DoorFacts {
  /** Programs linked on the game's canvas before and after the Play click. */
  linkedBeforePlay: number;
  linkedAfterPlay: number;
  /** Programs linked on other canvases (the door's character preview). */
  previewLinks: number;
  /** The longest gap between two door frames while the player sat on character select (0: none over 33 ms). */
  selectFrameGapMs: number;
  /** The same from the first link on the game's canvas (or character select, if later) to Play: what the early links did to the door. */
  doorFrameGapMs: number;
  /** The longest page block between that moment and Play. */
  doorBlockMs: number;
  /** The longest page block from Play to `until`. */
  playBlockMs: number;
}

/** The longest of the gaps that overlap [from, to], ms. */
const longest = (gaps: ReadonlyArray<[number, number]>, from: number, to: number): number => Math.round(gaps.reduce((n, [a, b]) => (b > from && a < to ? Math.max(n, b - a) : n), 0));

/** `playAt`: the Play click; `dwellMs`: how long the player sat on character select before it; `until`: where the measurement of the arrival ends. */
export function doorFacts(probe: DoorProbe, playAt: number, dwellMs: number, until: number): DoorFacts {
  const game = probe.links.filter(([, inPage]) => inPage).map(([t]) => t);
  const select = playAt - dwellMs;
  const from = Math.min(select, ...game.filter((t) => t < playAt));
  return {
    linkedBeforePlay: game.filter((t) => t < playAt).length,
    linkedAfterPlay: game.filter((t) => t >= playAt).length,
    previewLinks: probe.links.length - game.length,
    selectFrameGapMs: longest(probe.frames, select, playAt),
    doorFrameGapMs: longest(probe.frames, from, playAt),
    doorBlockMs: longest(probe.blocks, from, playAt),
    playBlockMs: longest(probe.blocks, playAt, until),
  };
}

/**
 * The control: with `?earlyprograms=0` the game's canvas must link fewer programs before Play, and more after it, than the default arm. Otherwise the early links did not
 * happen (or were never off) and the numbers compare nothing.
 */
export function doorControlHolds(early: Pick<DoorFacts, 'linkedBeforePlay' | 'linkedAfterPlay'>, off: Pick<DoorFacts, 'linkedBeforePlay' | 'linkedAfterPlay'>): boolean {
  return early.linkedBeforePlay > off.linkedBeforePlay && early.linkedAfterPlay < off.linkedAfterPlay;
}

/** The lab account of a tool's login URL (`perfLoginUrl`), with `AC_PASSWORD` over the URL's. Throws, naming no value, when either is missing. */
export function doorCredentials(loginUrl: string, env: Readonly<Record<string, string | undefined>>): { account: string; password: string } {
  const q = new URL(loginUrl).searchParams;
  const account = q.get('account') ?? '', password = env.AC_PASSWORD || q.get('password') || '';
  if (!account || !password) throw new Error('--door needs a lab account: none in the login URL, or no password in it or in AC_PASSWORD');
  return { account, password };
}

export interface EvaluatingPage { evaluate(js: string): Promise<unknown>; waitForTimeout(ms: number): Promise<unknown> }

/** The page calls `driveDoor` makes, for a page that only evaluates (the events are not trusted ones; the door needs none). */
export function doorPage(page: EvaluatingPage) {
  const q = JSON.stringify;
  const must = async (selector: string, js: string): Promise<void> => {
    if (!(await page.evaluate(js))) throw new Error(`the door page has no ${selector}`);
  };
  return {
    evaluate: (js: string) => page.evaluate(js),
    waitForTimeout: (ms: number) => page.waitForTimeout(ms),
    fill: (selector: string, value: string) => must(selector, `(() => { const e = document.querySelector(${q(selector)}); if (!e) return false; e.focus(); e.value = ${q(value)}; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`),
    click: (selector: string) => must(selector, `(() => { const e = document.querySelector(${q(selector)}); if (!e) return false; e.click(); return true; })()`),
    waitForFunction: async (js: string, _arg?: unknown, o: { timeout?: number; polling?: number } = {}): Promise<void> => {
      for (let left = o.timeout ?? 30_000; ; left -= o.polling ?? 250) {
        if (await page.evaluate(js)) return;
        if (left <= 0) throw new Error('waiting on the door page timed out');
        await page.waitForTimeout(o.polling ?? 250);
      }
    },
  };
}

/** What the door's screens and the arrival measured, past `DoorFacts`. Screens: sign-in is account field to first card, select is first card to Play. */
export interface DoorMore {
  signinMs: number | null; cardsToPlayMs: number | null;
  signinFrameGapMs: number; signinBlockMs: number; signinFreezeMs: number;
  selectFrameGapMs2: number; selectBlockMs: number; selectFreezeMs: number;
  /** First card to the preview's first picture (null: it never drew); the longest gap between two preview pictures before Play, and how many gaps passed 100 ms. */
  previewShownMs: number | null; previewGapMs: number; previewGaps100: number; previewPictures: number;
  /** The first and the last link on the game's canvas before the world, against the first card (negative: before it). */
  firstLinkMs: number | null; lastLinkMs: number | null;
  /** Every link on the game's canvas, ms against the Play click. */
  linkAtMs: number[];
  /** Every gap over 100 ms between two preview pictures before Play: [start against the first card, length]. */
  previewStalls: Array<[number, number]>;
  /** Play to the tunnel's end (state 6); the longest page block and picture stop from Play to 5 s past it; Play to the end of the last picture stop of 250 ms or more in that span. */
  playToWorldMs: number | null; playBlock5Ms: number | null; playFreeze5Ms: number | null; playToMovingMs: number | null;
  /** The first 4 s of the select screen, both arms alike: preview pictures put up, the longest gap between two, the longest frame gap and picture stop. */
  first4sPreviewPictures: number; first4sPreviewGapMs: number; first4sFrameGapMs: number; first4sFreezeMs: number;
  /** While the game's programs link before Play (first link to 1 s past the last): how long, preview pictures per second, longest preview gap. Null: no link. */
  linkingMs: number | null; linkingPreviewPerS: number | null; linkingPreviewGapMs: number | null;
  /** "Loading game assets" against the first card: came up, left (null: never), how long; the preview's pictures while it was up. */
  textOnMs: number | null; textOffMs: number | null; textMs: number; drawsWhileText: number;
  /** When the figure starts to move (first of five pictures under 50 ms apart); the longest gap and the gaps over 100 ms from then, or from the text leaving if later, to Play. */
  moveMs: number | null; movingGapMs: number; movingGaps100: number;
  /** Page blocks over 150 ms from the account field to Play: [against the first card, length]. */
  longBlocks: Array<[number, number]>;
  /** The game's links until their fences answered: [against Play, ms, shader lengths]. */
  linkDurMs: Array<[number, number, string]>;
  /** The same for the preview's own context (a canvas that is not in the page). */
  previewLinkDurMs: Array<[number, number, string]>;
  /** Play to the tunnel's first state, and the longest page block and picture stop in between (the select screen is still up then). */
  playToTunnelMs: number | null; preTunnelBlockMs: number; preTunnelFreezeMs: number;
  /** Calls before Play that held the page 25 ms or more: by call, [count, total ms, longest ms]. `copyMaxMs`: the longest preview copy among them. */
  slow: Record<string, [number, number, number]>; copyMaxMs: number;
  /** The same from Play to 5 s past the arrival. */
  slowAfterPlay: Record<string, [number, number, number]>;
}

const MOVING_STOP_MS = 250;

/** `selectEnd`: where the select screen's numbers stop (before the tool's own still of it; default Play). */
export function doorMore(probe: DoorProbe, pictures: ReadonlyArray<{ t: number }>, playAt: number, trans: ReadonlyArray<[number, number]>, selectEnd: number = playAt): DoorMore {
  const acct = probe.acctAt ?? null, cards = probe.cardsAt ?? null;
  const stops = pictures.slice(1).map((p, i): [number, number] => [pictures[i]!.t, p.t]);
  // clipped to the window: a still screen before it is not the window's stop
  const clipped = (gaps: ReadonlyArray<[number, number]>, from: number, to: number): number => Math.round(gaps.reduce((n, [a, b]) => Math.max(n, Math.min(b, to) - Math.max(a, from)), 0));
  const signin = acct !== null && cards !== null ? [acct, cards] as const : null;
  const select = cards !== null ? [cards, selectEnd] as const : null;
  const preview = (probe.preview ?? []).filter((t) => t < selectEnd);
  const gaps = preview.slice(1).map((t, i) => t - preview[i]!);
  const game = probe.links.filter(([, inPage]) => inPage).map(([t]) => t);
  const world = trans.find(([t, s]) => t > playAt && s === 6)?.[0] ?? null;
  const end = world === null ? null : world + 5000;
  const late = end === null || world === null ? [] : stops.filter(([a, b]) => b > world && a < end && b - a >= MOVING_STOP_MS);
  const moving = world === null ? null : late.length ? late.at(-1)![1] : pictures.find((p) => p.t >= world)?.t ?? null;
  // the longest preview gap inside [from, to], its two ends counted as pictures: a preview that stops and never draws again is a gap too
  const previewGapIn = (from: number, to: number): number => { const at = [from, ...preview.filter((t) => t > from && t < to), to]; return Math.round(Math.max(...at.slice(1).map((t, i) => t - at[i]!))); };
  const first4 = cards === null ? null : [cards, Math.min(cards + 4000, selectEnd)] as const;
  const early = game.filter((t) => t < playAt);
  const linking = early.length ? [early[0]!, Math.min(early.at(-1)! + 1000, selectEnd)] as const : null;
  const linkingMs = linking && linking[1] > linking[0] ? linking[1] - linking[0] : null;
  const calls = (from: number, to: number): Record<string, [number, number, number]> => {
    const out: Record<string, [number, number, number]> = {};
    for (const [t, ms, name] of probe.slow ?? []) if (t >= from && t < to) { const e = out[name] ??= [0, 0, 0]; e[0]++; e[1] += ms; e[2] = Math.max(e[2], ms); }
    return out;
  };
  const slow = calls(0, playAt);
  const textOn = (probe.chip ?? []).find(([t, on]) => on && t < playAt)?.[0] ?? null;
  const textOff = textOn === null ? null : (probe.chip ?? []).find(([t, on]) => !on && t > textOn && t < playAt)?.[0] ?? null;
  const moveAt = preview.find((t, i) => i + 5 < preview.length && [1, 2, 3, 4, 5].every((k) => preview[i + k]! - preview[i + k - 1]! < 50)) ?? null;
  const settled = moveAt === null ? null : Math.max(moveAt, textOff ?? moveAt);
  const moving_ = settled === null ? [] : [...preview.filter((t) => t >= settled), selectEnd];
  const movingGaps = moving_.slice(1).map((t, i) => t - moving_[i]!);
  const rel = (t: number | null): number | null => (t === null || cards === null ? null : Math.round(t - cards));
  const tunnel = trans.find(([t, s]) => t > playAt && s >= 2 && s <= 5)?.[0] ?? null;
  return {
    textOnMs: rel(textOn), textOffMs: rel(textOff), textMs: textOn === null ? 0 : Math.round((textOff ?? playAt) - textOn),
    drawsWhileText: textOn === null ? 0 : preview.filter((t) => t >= textOn && t < (textOff ?? playAt)).length,
    moveMs: rel(moveAt), movingGapMs: Math.round(Math.max(0, ...movingGaps)), movingGaps100: movingGaps.filter((g) => g > 100).length,
    longBlocks: probe.blocks.filter(([a, b]) => b - a > 150 && b > (acct ?? 0) && a < playAt).map(([a, b]): [number, number] => [Math.round(a - (cards ?? a)), Math.round(b - a)]),
    linkDurMs: (probe.linkDur ?? []).flatMap(([t, ms, sig, inPage]): Array<[number, number, string]> => (inPage === false ? [] : [[Math.round(t - playAt), ms, sig]])),
    previewLinkDurMs: (probe.linkDur ?? []).flatMap(([t, ms, sig, inPage]): Array<[number, number, string]> => (inPage === false ? [[Math.round(t - playAt), ms, sig]] : [])),
    playToTunnelMs: tunnel === null ? null : Math.round(tunnel - playAt), preTunnelBlockMs: tunnel === null ? 0 : clipped(probe.blocks, playAt, tunnel), preTunnelFreezeMs: tunnel === null ? 0 : clipped(stops, playAt, tunnel),
    first4sPreviewPictures: first4 ? preview.filter((t) => t >= first4[0] && t < first4[1]).length : 0,
    first4sPreviewGapMs: first4 ? previewGapIn(...first4) : 0, first4sFrameGapMs: first4 ? clipped(probe.frames, ...first4) : 0, first4sFreezeMs: first4 ? clipped(stops, ...first4) : 0,
    linkingMs: linkingMs === null ? null : Math.round(linkingMs),
    linkingPreviewPerS: linking && linkingMs !== null && cards !== null && linking[0] >= cards ? Math.round(preview.filter((t) => t >= linking[0] && t < linking[1]).length / linkingMs * 1000) : null,
    linkingPreviewGapMs: linking && linkingMs !== null && cards !== null && linking[0] >= cards ? previewGapIn(...linking) : null,
    slow, copyMaxMs: Math.max(0, ...Object.entries(slow).filter(([k]) => /^(drawImage|putImageData) /.test(k)).map(([, v]) => v[2])),
    slowAfterPlay: end === null ? {} : calls(playAt, end),
    signinMs: signin ? Math.round(signin[1] - signin[0]) : null, cardsToPlayMs: cards === null ? null : Math.round(playAt - cards),
    signinFrameGapMs: signin ? clipped(probe.frames, ...signin) : 0, signinBlockMs: signin ? clipped(probe.blocks, ...signin) : 0, signinFreezeMs: signin ? clipped(stops, ...signin) : 0,
    selectFrameGapMs2: select ? clipped(probe.frames, ...select) : 0, selectBlockMs: select ? clipped(probe.blocks, ...select) : 0, selectFreezeMs: select ? clipped(stops, ...select) : 0,
    previewShownMs: preview.length && cards !== null ? Math.round(preview[0]! - cards) : null, previewGapMs: Math.round(Math.max(0, ...gaps)), previewGaps100: gaps.filter((g) => g > 100).length, previewPictures: preview.length,
    previewStalls: cards === null ? [] : gaps.flatMap((g, i): Array<[number, number]> => (g > 100 ? [[Math.round(preview[i]! - cards), Math.round(g)]] : [])),
    linkAtMs: game.map((t) => Math.round(t - playAt)), firstLinkMs: game.length && cards !== null ? Math.round(game[0]! - cards) : null, lastLinkMs: game.length && cards !== null ? Math.round(game.at(-1)! - cards) : null,
    playToWorldMs: world === null ? null : Math.round(world - playAt), playBlock5Ms: end === null ? null : clipped(probe.blocks, playAt, end),
    playFreeze5Ms: end === null ? null : clipped(stops, playAt, end), playToMovingMs: moving === null ? null : Math.round(moving - playAt),
  };
}

/** A trusted keyboard and mouse: Playwright's on Edge, BiDi `input.performActions` on Firefox. */
export interface TrustedInput { key(ch: string): Promise<unknown>; click(x: number, y: number): Promise<unknown> }

/** The BiDi form of `TrustedInput`, on one browsing context. */
export function bidiInput(send: (method: string, params: object) => Promise<unknown>, context: string): TrustedInput {
  const act = (actions: object): Promise<unknown> => send('input.performActions', { context, actions: [actions] });
  return {
    key: (ch) => act({ type: 'key', id: 'tp-keys', actions: [{ type: 'keyDown', value: ch }, { type: 'keyUp', value: ch }] }),
    click: (x, y) => act({ type: 'pointer', id: 'tp-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', x: Math.round(x), y: Math.round(y) }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }),
  };
}

const NEXT_FRAME = 'new Promise((done) => requestAnimationFrame(() => setTimeout(() => done(true), 0)))';

/** Send one input and time it: `actMs` until the browser answered, `frameMs` until a frame after that. `at` is the page's clock at the send. */
export async function timedInput(page: EvaluatingPage, kind: InputSample['kind'], act: () => Promise<unknown>, now: () => number = () => performance.now()): Promise<InputSample> {
  const at = await page.evaluate('performance.timeOrigin + performance.now()') as number;
  const from = now();
  await act();
  const actMs = Math.round(now() - from);
  await page.evaluate(NEXT_FRAME);
  return { at, kind, actMs, frameMs: Math.round(now() - from) };
}

/** The centre of the n-th element of `selector`, CSS px. */
const centre = (page: EvaluatingPage, selector: string, n: number): Promise<{ x: number; y: number } | null> =>
  page.evaluate(`(() => { const e = document.querySelectorAll(${JSON.stringify(selector)})[${n}]; if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`) as Promise<{ x: number; y: number } | null>;

/** A player typing into the account field: a click into it, then `count` keys 150 ms apart. `typed`: how many the field took. */
export async function typingProbe(page: EvaluatingPage, input: TrustedInput, selector: string, count = 8): Promise<{ samples: InputSample[]; typed: number }> {
  const at = await centre(page, selector, 0);
  if (!at) throw new Error(`the door page has no ${selector}`);
  await input.click(at.x, at.y);
  const before = await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).value.length`) as number;
  const samples: InputSample[] = [];
  for (let i = 0; i < count; i++) {
    samples.push(await timedInput(page, 'key', () => input.key('a')));
    await page.waitForTimeout(150);
  }
  return { samples, typed: (await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).value.length`) as number) - before };
}

/**
 * A player clicking through the character cards: `count` clicks, each on another card than the selected one, then back on the one that was selected.
 * `took`: how many of the clicks left their card selected. With one card only, the clicks are on that card and `cards` says so.
 */
export async function clickProbe(page: EvaluatingPage, input: TrustedInput, selector: string, count = 4): Promise<{ samples: InputSample[]; cards: number; took: number }> {
  const flags = (): Promise<boolean[]> => page.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((b) => b.getAttribute('aria-checked') === 'true')`) as Promise<boolean[]>;
  const first = await flags(), home = Math.max(0, first.indexOf(true)), cards = first.length;
  const others = first.map((_, i) => i).filter((i) => i !== home);
  const samples: InputSample[] = [];
  let took = 0;
  for (let i = 0; i <= count; i++) {
    const n = i === count || !others.length ? home : others[i % others.length]!;
    const at = await centre(page, selector, n);
    if (!at) throw new Error(`the door page has no card ${n}`);
    samples.push(await timedInput(page, 'click', () => input.click(at.x, at.y)));
    if ((await flags())[n]) took++;
    await page.waitForTimeout(300);
  }
  return { samples, cards, took };
}
