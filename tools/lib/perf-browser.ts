/**
 * perf-browser - the `--browser edge|firefox` flag of perf-ablate, perf-ab and gl-call-census (Firefox lane design, Step 4).
 *
 * One place for what every tool needs to agree on, so the three CLIs cannot drift:
 *  - the flag and its environment (`--browser` / `AC_BROWSER`, default edge; `--attach-bidi` / `AC_ATTACH_BIDI`, the lab Firefox's BiDi endpoint);
 *  - the browser identity `{name, version}` recorded in results and (for Firefox only) hashed into the floor key (perf-floor.ts);
 *  - the Firefox lane's limits: no CPU throttle (scenario `measure.throttle > 1` is refused, exit 64), no CPU profile (recorded as
 *    `PROFILE_UNAVAILABLE_FIREFOX`), no GPU timer (the recorder already leaves `gpuMs` absent);
 *  - the timer check: the lab profile turns `privacy.reduceTimerPrecision` off (perf-firefox.ts is the only place the pref list is defined), and a page
 *    whose `performance.now()` step is over 100 us means the profile lost it, so the run is refused (exit 3) instead of measuring with a 1 ms clock.
 *
 * Nothing here opens a browser. (The floor key's Firefox version is the installed firefox.exe's, read before the lock; a BiDi session before the lock could steal the
 * one session from a run in progress, so the lab Firefox's own version is only compared with it inside the first locked session: `sameFirefoxMajor`.)
 *
 * Exit codes are the perf-lab ones and nothing new: 64 a bad flag, an unusable environment value or a scenario the lane cannot run; 3 the timer is too
 * coarse or the lab Firefox does not answer; 10 its one BiDi session is held by another client; 2 anything else.
 */
import { DEFAULT_LAB_BIDI_URL } from '../perf-firefox.ts';
import type { PerfPage, PerfScenario } from './perf-scenario.ts';

export const BROWSER_NAMES = ['edge', 'firefox'] as const;
export type BrowserName = (typeof BROWSER_NAMES)[number];
export const DEFAULT_BROWSER: BrowserName = 'edge';
export const BROWSER_ENV = 'AC_BROWSER';
export const ATTACH_BIDI_ENV = 'AC_ATTACH_BIDI';
/** The lab Firefox's BiDi endpoint: perf-firefox.ts's DEFAULT_LAB_BIDI_URL, defined once there (game-session-firefox re-exports the same value as DEFAULT_ATTACH_BIDI). */
export const DEFAULT_ATTACH_BIDI_URL = DEFAULT_LAB_BIDI_URL;

/** The browser a result was measured in. `version` is undefined only when nothing could say (no floor is then written). */
export interface BrowserIdentity { name: BrowserName; version: string | undefined }

/** A bad `--browser` / `--attach-bidi` / environment value: the tools map it to exit 64. */
export class BrowserArgError extends Error {
  constructor(message: string) { super(message); this.name = 'BrowserArgError'; }
}

/** Shown in a result in place of a CPU profile when the browser cannot take one. */
export const PROFILE_UNAVAILABLE_FIREFOX = 'unavailable (firefox)';

/** The value after `--<name>` in argv: undefined when the flag is absent, null when it is last or followed by another flag. */
function flagValue(argv: readonly string[], name: string): string | null | undefined {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? null : v;
}

/** The browser this run uses: `--browser`, else `AC_BROWSER`, else edge. Throws BrowserArgError for anything but edge or firefox (a typo must not quietly pick Edge). */
export function browserFrom(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): BrowserName {
  const flag = flagValue(argv, 'browser');
  if (flag === null) throw new BrowserArgError(`--browser needs a value (${BROWSER_NAMES.join(' or ')})`);
  const raw = flag ?? (env[BROWSER_ENV] !== undefined && env[BROWSER_ENV] !== '' ? env[BROWSER_ENV]! : undefined);
  if (raw === undefined) return DEFAULT_BROWSER;
  if ((BROWSER_NAMES as readonly string[]).includes(raw)) return raw as BrowserName;
  throw new BrowserArgError(`${flag !== undefined ? '--browser' : BROWSER_ENV} must be ${BROWSER_NAMES.join(' or ')}, got '${raw}'`);
}

function checkBidiUrl(raw: string, where: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { throw new BrowserArgError(`${where} must be a ws:// URL, got '${raw}'`); }
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') throw new BrowserArgError(`${where} must be a ws:// URL, got '${raw}'`);
  return raw;
}

/**
 * The lab Firefox's BiDi endpoint this run was told about: `--attach-bidi <url>`, else `AC_ATTACH_BIDI`; a bare `--attach-bidi` means the lab default; null when nothing says
 * (the Firefox opener then uses the same default). Throws BrowserArgError for a value that is not a ws URL.
 */
export function attachBidiFrom(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): string | null {
  const flag = flagValue(argv, 'attach-bidi');
  if (flag === null) return DEFAULT_ATTACH_BIDI_URL;
  if (flag !== undefined) return checkBidiUrl(flag, '--attach-bidi');
  const e = env[ATTACH_BIDI_ENV];
  return e !== undefined && e !== '' ? checkBidiUrl(e, ATTACH_BIDI_ENV) : null;
}

/** The port of a ws:// or http:// URL string, or null when it does not parse. */
export function portOfUrl(url: string): number | null {
  try {
    const u = new URL(url);
    if (u.port) return Number(u.port);
    return u.protocol === 'wss:' || u.protocol === 'https:' ? 443 : 80;
  } catch { return null; }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * The lab Firefox port this run owns (exempt from the preflight's busy-port list): its attach endpoint's port, the default lab port when nothing is given. Null in an Edge
 * run, and null when the endpoint is not on this machine (`ws://other-host:9346/` must not exempt a local 9346: a local listener there is somebody else's).
 */
export function ownBidiPort(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): number | null {
  if (browserFrom(argv, env) !== 'firefox') return null;
  const url = attachBidiFrom(argv, env) ?? DEFAULT_ATTACH_BIDI_URL;
  let host: string;
  try { host = new URL(url).hostname; } catch { return null; }
  if (!LOOPBACK_HOSTS.has(host)) return null;
  return portOfUrl(url);
}

/** The leading integer of a Firefox version string ("162.0", "162.0.0.8957", "162.0.1"), or null. */
export function firefoxMajor(version: string | undefined | null): number | null {
  const m = /^\s*(\d+)\./.exec(version ?? '');
  return m ? Number(m[1]) : null;
}

/**
 * Whether the lab Firefox that answered `session.new` (`running`) is the install the floor key was built from (`installed`, firefox.exe's ProductVersion): compared by MAJOR
 * version only, because the two strings are not shown to share a format ([?] unobserved live). Unreadable on either side is a mismatch: a floor must not be keyed on a
 * browser that cannot be told from the one that measured.
 */
export function sameFirefoxMajor(running: string | undefined | null, installed: string | undefined | null): boolean {
  const a = firefoxMajor(running), b = firefoxMajor(installed);
  return a !== null && b !== null && a === b;
}

/** Why a scenario cannot run in the Firefox lane, or null. CDP's CPU throttle has no Firefox counterpart, so a scenario asking for one is refused up front (exit 64), never run unthrottled. */
export function firefoxScenarioProblem(scenarios: ReadonlyArray<Pick<PerfScenario, 'name' | 'measure'>>): string | null {
  const bad = scenarios.filter((s) => s.measure.throttle > 1);
  if (bad.length === 0) return null;
  return `--browser firefox cannot run ${bad.map((s) => `${s.name} (throttle ${s.measure.throttle})`).join(', ')}: CPU throttling is CDP-only and the Firefox lane has no equivalent, so a throttled scenario would silently run unthrottled`;
}

// -- the timer check -------------------------------------------------------------------------------------------------

/** The most a Firefox page's performance.now() step may be, in microseconds. Players' Firefox rounds to 1000; the lab profile's pref gives about 20. */
export const TIMER_STEP_MAX_US = 100;
/** How long the page spins reading the clock. The spike found that a 10k-read loop often sees one value at a 1 ms step, so the dependable form is a spin over wall time. */
export const TIMER_SPIN_MS = 150;

/**
 * Page expression: spin for `spinMs` reading performance.now(), and answer the smallest gap between two DISTINCT consecutive values in microseconds (null when the
 * clock never changed in the window) with how many distinct values were seen. JSON-safe (no Infinity).
 */
export function timerStepJs(spinMs: number = TIMER_SPIN_MS): string {
  return `(() => {
    const end = Date.now() + ${spinMs}; // the deadline is wall time: a frozen performance.now() must end the check, not hang the page
    let prev = performance.now(), min = Infinity, transitions = 0;
    while (Date.now() < end) {
      const t = performance.now();
      if (t > prev) { const d = t - prev; if (d < min) min = d; prev = t; transitions++; }
    }
    return { stepUs: Number.isFinite(min) ? min * 1000 : null, transitions };
  })()`;
}

export interface TimerStep { stepUs: number | null; transitions: number }

export async function measureTimerStep(page: PerfPage, spinMs: number = TIMER_SPIN_MS): Promise<TimerStep> {
  const v = (await page.evaluate(timerStepJs(spinMs))) as Partial<TimerStep> | null;
  if (!v || (v.stepUs !== null && typeof v.stepUs !== 'number') || typeof v.transitions !== 'number') throw new Error(`timer check: the page answered ${JSON.stringify(v)?.slice(0, 120)}`);
  return { stepUs: v.stepUs ?? null, transitions: v.transitions };
}

/** Whether the timer is fine enough for the Firefox lane, with the sentence that says why not. */
export function judgeTimerStep(t: TimerStep, maxUs: number = TIMER_STEP_MAX_US): { ok: boolean; why: string | null } {
  if (t.stepUs === null) return { ok: false, why: `performance.now() never changed during the ${TIMER_SPIN_MS} ms check (${t.transitions} transitions): the clock is frozen or far coarser than ${maxUs} us` };
  if (t.stepUs > maxUs) return { ok: false, why: `performance.now() step is ${t.stepUs.toFixed(0)} us, over the ${maxUs} us limit: the lab Firefox profile has lost privacy.reduceTimerPrecision=false (restart it with perf-firefox.ts)` };
  return { ok: true, why: null };
}

/**
 * A failure of the browser session the lab maps to a perf-lab exit code: 3 = the timer is too coarse or the lab Firefox does not answer, 10 = another client holds
 * its one BiDi session, 2 = anything else. The page is already closed when this is thrown.
 */
export class BrowserSessionError extends Error {
  constructor(message: string, readonly exitCode: 2 | 3 | 10) { super(message); this.name = 'BrowserSessionError'; }
}
