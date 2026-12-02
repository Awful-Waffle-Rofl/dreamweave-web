/**
 * DreamWeave perf (HUD build split, PR 2): build the gameplay UI (the HUD)
 * before startGame instead of inside it.
 *
 * Today the login's player CreateObject runs startGame as one synchronous
 * task, and inside it `gameplayUi.enter()` > GameUI.showGame > renderHUD
 * builds the whole HUD (a median 481 ms profiled at a 4x CPU throttle, 28-35%
 * of that frame). With the switch on, the session gate (GatedEventQueue)
 * holds that CreateObject, and every event after it, for a short time:
 *
 *   1. `gateFor` opens the login tunnel the way the streaming gate does
 *      (main.ts: showPortalSpace + tunnelOpenedByGate), so startGame's
 *      showArrivalTunnel skips its own;
 *   2. the build runs after the next paint (never synchronously inside
 *      gateFor, so the tunnel's first frame is drawn before the HUD's cost);
 *   3. the hold resolves when the build is done. The gate then dispatches the
 *      CreateObject, startGame runs, and its `gameplayUi.enter()` is a no-op.
 *
 * The hook sits at the two `return null` exits of main.ts's gateFor (no
 * streamed DATs; destination already resident), so the streaming hold keeps
 * priority: when it holds, its own `gameplayUi.enterWhen` shows the HUD.
 *
 * Safety (the arrival ring's #64 lesson: never strand the player in portal
 * space):
 *   - HUD_BUILD_DEADLINE_MS after the hold began, whatever is left of the
 *     build runs synchronously and the hold resolves. This also covers a
 *     hidden tab, where requestAnimationFrame pauses (each frame wait races a
 *     setTimeout of HUD_FRAME_FALLBACK_MS as well).
 *   - A throw in the build is logged and the hold still resolves.
 *   - A gate clear() (disconnect) or a newer hold ends the build without
 *     running it (`stillWanted`): nothing is built for a dropped session.
 *
 * OFF BY DEFAULT (HUD_FIRST_DREAMWEAVE_DEFAULT) until the measurement PR.
 * `?hudfirst=0` turns it off on every build; `?hudfirst=1` turns it on only
 * where URL overrides are honoured, in either edition.
 */
import { isDreamWeave } from '../edition.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';

/** The DreamWeave edition's default: off until measured (design PR 4). `?hudfirst=0` is the kill switch. */
export const HUD_FIRST_DREAMWEAVE_DEFAULT = false;
/** From the hold's start, the build is finished synchronously at the latest after this long, ms. */
export const HUD_BUILD_DEADLINE_MS = 1500;
/** A frame wait gives up on requestAnimationFrame after this long (a hidden tab), ms. */
export const HUD_FRAME_FALLBACK_MS = 250;

/** The values of `?hudfirst=` that turn it off / on (compared lower-cased). */
const SWITCH_OFF = new Set(['0', 'false', 'off', 'no']);
const SWITCH_ON = new Set(['1', 'true', 'on', 'yes']);

export interface HudFirstInputs {
  /** The page URL's query string. */
  search: string;
  /** isDreamWeave(). */
  dreamWeave: boolean;
  /** urlOverridesEnabled(): a dev server or a VITE_ACJS_URL_OVERRIDES=1 build. */
  urlOverrides: boolean;
  /** The DreamWeave edition's default (HUD_FIRST_DREAMWEAVE_DEFAULT). */
  dreamWeaveDefault?: boolean;
}

/**
 * The switch (the same shape as ArrivalRing's arrivalSliceOn). `?hudfirst=0`
 * (or false/off/no) turns it off on every build. `?hudfirst=1` (or
 * true/on/yes) turns it on only where URL overrides are honoured (either
 * edition). Otherwise: the DreamWeave edition's default, and off upstream.
 */
export function hudFirstOn(i: HudFirstInputs): boolean {
  const raw = new URLSearchParams(i.search).get('hudfirst');
  const v = raw === null ? null : raw.toLowerCase();
  if (v !== null && SWITCH_OFF.has(v)) return false;
  if (v !== null && SWITCH_ON.has(v) && i.urlOverrides) return true;
  return i.dreamWeave ? (i.dreamWeaveDefault ?? HUD_FIRST_DREAMWEAVE_DEFAULT) : false;
}

/**
 * What `window.__ac.hudBuild` reports about the last HUD-first build (the
 * perf tools read this exact shape). Times are performance.now() ms. Before
 * any build: steps / slices / maxSliceMs / buildMs 0, deadlineFired false,
 * startedAt / endedAt null.
 */
export interface HudBuildReadings {
  /** 'off': the switch is off; 'unsliced': the build runs in one task; 'sliced': in budgeted frame slices. */
  mode: 'off' | 'unsliced' | 'sliced';
  /** Build steps run (a step is the code between two yields; an unsliced build is 1). */
  steps: number;
  /** Tasks the steps ran in (frame slices, plus the deadline's drain if it fired). */
  slices: number;
  /** The longest slice, ms. */
  maxSliceMs: number;
  /** From the first step's start to the last step's end, ms (frames between slices included). */
  buildMs: number;
  /** The deadline ran what was left of the build synchronously. */
  deadlineFired: boolean;
  /** When the first step started, or null. */
  startedAt: number | null;
  /** When the build ended (done, or stopped by a throw), or null. */
  endedAt: number | null;
}

export interface HudFirstDeps<E> {
  /** The switch, read once per hold (hudFirstOn in main.ts). */
  on: () => boolean;
  /** `e` is our player's login CreateObject (objectCreate and arrivalCellOf(...) !== null). */
  isLoginArrival: (e: E) => boolean;
  /** gameplayUi.isShown: the HUD is already up (an in-world re-creation, or a streaming hold showed it). */
  isShown: () => boolean;
  /** The gate still holds this event (sessionEventGate.isHolding): false after a clear(). */
  stillWanted: () => boolean;
  /** Open the login tunnel as the gate does (showPortalSpace; tunnelOpenedByGate = true). */
  openTunnel: () => void;
  /** Build the HUD (gameplayUi.enter()). */
  build: () => void;
  /** Clock, ms (performance.now). */
  now?: () => number;
  /** requestAnimationFrame; returns a cancel function. */
  requestFrame?: (cb: () => void) => () => void;
  /** setTimeout; returns a cancel function. */
  setTimer?: (cb: () => void, ms: number) => () => void;
  log?: (msg: string) => void;
  warn?: (msg: string, err: unknown) => void;
}

const defaultNow = (): number => performance.now();
const defaultRequestFrame = (cb: () => void): (() => void) => {
  if (typeof requestAnimationFrame !== 'function') return defaultSetTimer(cb, 16);
  const id = requestAnimationFrame(() => cb());
  return () => cancelAnimationFrame(id);
};
const defaultSetTimer = (cb: () => void, ms: number): (() => void) => {
  const id = setTimeout(cb, ms);
  return () => clearTimeout(id);
};

function emptyReadings(mode: HudBuildReadings['mode']): HudBuildReadings {
  return { mode, steps: 0, slices: 0, maxSliceMs: 0, buildMs: 0, deadlineFired: false, startedAt: null, endedAt: null };
}

/** The HUD-first hold (see the file comment). One per page; main.ts's gateFor calls `gateFor`. */
export class HudFirstBuild<E> {
  /** Bumped by every hold: a callback from an older hold does nothing. */
  private generation = 0;
  private readings: HudBuildReadings | null = null;
  private readonly now: () => number;
  private readonly requestFrame: (cb: () => void) => () => void;
  private readonly setTimer: (cb: () => void, ms: number) => () => void;

  constructor(private readonly deps: HudFirstDeps<E>) {
    this.now = deps.now ?? defaultNow;
    this.requestFrame = deps.requestFrame ?? defaultRequestFrame;
    this.setTimer = deps.setTimer ?? defaultSetTimer;
  }

  /** `window.__ac.hudBuild`: the last build's readings (a copy). */
  get debugReadings(): HudBuildReadings {
    if (this.readings) return { ...this.readings };
    let on = false;
    try { on = this.deps.on(); } catch { /* off */ }
    return emptyReadings(on ? 'unsliced' : 'off');
  }

  /**
   * The gate hook: a promise to hold `e` (and everything after it) until the
   * HUD is built, or null. Never throws, and never builds synchronously.
   */
  gateFor(e: E): Promise<void> | null {
    try {
      if (!this.deps.on() || this.deps.isShown() || !this.deps.isLoginArrival(e)) return null;
      // No tunnel, no hold: startGame then opens its own and builds the HUD as before.
      this.deps.openTunnel();
    } catch (err) {
      this.warn('HUD-first hold: not holding (the check or the tunnel threw)', err);
      return null;
    }
    const generation = ++this.generation;
    this.readings = emptyReadings('unsliced');
    this.log('[AC] HUD-first hold: building the gameplay UI under the login tunnel');
    return new Promise<void>((resolve) => this.run(generation, resolve));
  }

  private run(generation: number, resolve: () => void): void {
    let settled = false;
    let cancelFrame: (() => void) | null = null;
    let cancelDeadline: (() => void) | null = null;
    const r = this.readings!;
    const stop = (): void => {
      settled = true;
      try { cancelFrame?.(); } catch { /* ignore */ }
      try { cancelDeadline?.(); } catch { /* ignore */ }
      cancelFrame = cancelDeadline = null;
    };
    const finish = (): void => {
      if (settled) return;
      stop();
      resolve();
    };
    /** False (and stops) when this hold is gone: a newer hold, or the gate dropped it. */
    const current = (): boolean => {
      if (settled) return false;
      if (generation !== this.generation) { stop(); return false; } // superseded: the gate holds a newer event
      let wanted = false;
      try { wanted = this.deps.stillWanted(); } catch { wanted = false; }
      if (!wanted) { this.log('[AC] HUD-first hold: dropped before the build (session ended)'); finish(); return false; }
      return true;
    };
    const build = (byDeadline: boolean): void => {
      if (!current()) return;
      const t0 = this.now();
      r.startedAt = t0;
      r.deadlineFired = byDeadline;
      try {
        this.deps.build();
      } catch (err) {
        this.warn('HUD-first hold: the HUD build threw; releasing the login with what was built', err);
      } finally {
        const t1 = this.now();
        r.steps = 1;
        r.slices = 1;
        r.maxSliceMs = t1 - t0;
        r.endedAt = t1;
        r.buildMs = t1 - t0;
        this.log(`[AC] HUD-first hold: built in ${Math.round(r.buildMs)} ms${byDeadline ? ' (deadline)' : ''}`);
        finish();
      }
    };
    /** One frame wait: requestAnimationFrame, or the fallback timer in a hidden tab (whichever first). */
    const nextFrame = (cb: () => void): void => {
      let fired = false;
      const once = (): void => {
        if (fired) return;
        fired = true;
        try { cancelRaf(); } catch { /* ignore */ }
        try { cancelTimer(); } catch { /* ignore */ }
        cb();
      };
      const cancelRaf = this.requestFrame(once);
      const cancelTimer = this.setTimer(once, HUD_FRAME_FALLBACK_MS);
      cancelFrame = () => { fired = true; cancelRaf(); cancelTimer(); };
    };
    try {
      cancelDeadline = this.setTimer(() => { cancelDeadline = null; build(true); }, HUD_BUILD_DEADLINE_MS);
      // Frame 1 paints the tunnel; the build runs in the next frame's callback.
      nextFrame(() => { if (current()) nextFrame(() => build(false)); });
    } catch (err) {
      // Scheduling itself failed: build now rather than hold forever.
      this.warn('HUD-first hold: could not schedule the build; building now', err);
      build(false);
    }
  }

  private log(msg: string): void {
    try { (this.deps.log ?? console.log)(msg); } catch { /* ignore */ }
  }

  private warn(msg: string, err: unknown): void {
    try { (this.deps.warn ?? console.warn)(`[AC] ${msg}`, err); } catch { /* ignore */ }
  }
}

/** The page's instance (main.ts): the switch read from the URL and edition once. */
export function createHudFirstBuild<E>(deps: Omit<HudFirstDeps<E>, 'on'>): HudFirstBuild<E> {
  let on: boolean | null = null;
  return new HudFirstBuild<E>({
    ...deps,
    on: () => {
      on ??= hudFirstOn({
        search: typeof location !== 'undefined' ? location.search : '',
        dreamWeave: isDreamWeave(),
        urlOverrides: urlOverridesEnabled(),
      });
      return on;
    },
  });
}
