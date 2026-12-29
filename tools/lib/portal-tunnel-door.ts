/**
 * portal-tunnel-proof `--door <seconds>`: the front door path, which a URL login skips. The page opens the door, signs in, waits on character select and presses Play
 * (game-session.ts `driveDoor`); this file holds the page probe, what is read from it, and the driver calls for a page that has only `evaluate` (Firefox over BiDi).
 */

/**
 * Installed before the page's scripts, on a door page only: every `linkProgram` with its time and whether its canvas is in the document (the game's is; the door's
 * character preview draws on one that is not), every gap between two animation frames over 33 ms, and every time a zero timer came back late by as much. Epoch ms.
 */
export const DOOR_PROBE = `(() => {
  if (window.top !== window || window.__tpd || !new URLSearchParams(location.search).has('frontDoor')) return;
  const epoch = () => performance.timeOrigin + performance.now();
  const D = window.__tpd = { links: [], frames: [], blocks: [] };
  const proto = window.WebGL2RenderingContext.prototype, link = proto.linkProgram;
  proto.linkProgram = function (program) { D.links.push([epoch(), !!(this.canvas && this.canvas.isConnected)]); return link.call(this, program); };
  let framed = epoch();
  const frame = () => { const t = epoch(); if (t - framed > 33) D.frames.push([framed, t]); framed = t; requestAnimationFrame(frame); };
  requestAnimationFrame(frame);
  let beaten = epoch();
  const beat = () => { const t = epoch(); if (t - beaten > 33) D.blocks.push([beaten, t]); beaten = t; setTimeout(beat, 0); };
  setTimeout(beat, 0);
})()`;

export interface DoorProbe { links: Array<[number, boolean]>; frames: Array<[number, number]>; blocks: Array<[number, number]> }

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
