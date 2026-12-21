/**
 * TEST-ONLY fast boot for the URL-login path (`?ace&bridge=..&account=..`).
 *
 * The test tooling (`npm run test-play`, the probes) logs in straight from the page URL, and wants the world as soon as
 * it can be had. Three things a player's boot does are not needed there:
 *
 *   1. the wait for the splash art's byte-range read (a cosmetic wait: the splash is built from the whole portal.dat later anyway);
 *   2. the per-boot DAT revalidation (a HEAD per DAT plus a manifest check) when the browser's file cache already holds a
 *      complete copy: the DATs never change under the test tooling (owner ruling, 2026-12-21);
 *   3. rendering character select when the page is going to enter a character at once.
 *
 * Every decision lives here as a pure function so a unit test can prove the player's path is untouched. The gate is
 * `urlOverridesEnabled()` (config/urlOverrides.ts: the Vite dev server, or a VITE_ACJS_URL_OVERRIDES=1 build, never deployed)
 * AND a URL login (resolveUrlLogin gives one only when overrides are on and `?account=` is present), so a player's page
 * can never turn this on from a link.
 */

import { resolveUrlLogin } from '../launcher/urlLogin.js';

/**
 * The fast test boot is on: URL overrides enabled and a URL login present. `optedOut` is `?fastboot=0` (read only where
 * overrides are on): the same build then boots as a player's does, so a paired A/B can interleave both arms in one job.
 */
export function fastTestBoot(overridesEnabled: boolean, hasUrlLogin: boolean, optedOut = false): boolean {
  return overridesEnabled && hasUrlLogin && !optedOut;
}

/**
 * What main.ts asks once at module load: the page's `search` and `urlOverridesEnabled()`. A URL login exists only through
 * resolveUrlLogin (overrides on and `?account=`), so a deployed page's link can never switch this on.
 */
export function fastBootFor(search: string, overridesEnabled: boolean): boolean {
  return fastTestBoot(
    overridesEnabled,
    resolveUrlLogin(search, overridesEnabled).autoLogin !== null,
    overridesEnabled && new URLSearchParams(search).get('fastboot') === '0',
  );
}

/**
 * Whether this boot reads the player's own game files from the browser's private storage (the DreamWeave edition's way: the boot
 * gate with its first-run "game files" screen, then local sources and local dat streaming). The fast test boot does not: it reads
 * the dev server's `dat/` over HTTP exactly as the plain dev edition does, so a fresh origin, port or profile needs no import, no
 * prompt and no permission step. Everything else of the DreamWeave edition (title, branding, HUD, graphics) is unchanged.
 */
export function useLocalGameFiles(dreamweave: boolean, fast: boolean): boolean {
  return dreamweave && !fast;
}

/** The pieces of the patch plan this module changes (ui/PatchScreen.ts PatchBootPlan has more). */
export interface RangedSplashPlan {
  rangedSplash: boolean;
  waitForRangedSplash: boolean;
}

/**
 * The patch plan for this boot: with the fast boot the splash art is not read by byte range ahead of the whole portal.dat
 * and nothing waits for it. The splash is still drawn, from the whole portal.dat, once it is loaded.
 */
export function withFastSplashPlan<P extends RangedSplashPlan>(plan: P, fast: boolean): P {
  return fast ? { ...plan, rangedSplash: false, waitForRangedSplash: false } : plan;
}

/** The cosmetic settle delay between two boot steps: `normalMs` for a player; the fast boot still yields once (0 ms). */
export function bootSettleMs(fast: boolean, normalMs: number): number {
  return fast ? 0 : normalMs;
}

/** What the file cache knows about one DAT (the manifest entry's size, and the stored file's real size when it can be read). */
export interface WarmCopyFacts {
  /** The manifest's byte length for the DAT, null when it has no entry. */
  manifestSize: number | null;
  /** The stored file's byte length, null when the store cannot tell or the file is missing. */
  storedSize: number | null;
}

/**
 * Whether a cached DAT is a complete copy that may be used without asking the network: the manifest has an entry (written
 * only after the whole file was stored), the stored file is really there, and its size equals the entry's. A missing entry,
 * a missing file, a store that cannot report the size, or a short or long file is NOT trusted: the normal check runs and
 * the copy step follows for a cold cache.
 */
export function isCompleteWarmCopy(facts: WarmCopyFacts): boolean {
  const { manifestSize, storedSize } = facts;
  return manifestSize !== null && storedSize !== null && manifestSize > 0 && storedSize === manifestSize;
}

/** Where the character list found the page. */
export interface CharListFacts {
  fast: boolean;
  /** The slot the auto-enter policy picked (SessionLifecycle.pickAutoEnterSlot), if any. */
  hasAutoSlot: boolean;
  /** The list is the session's first (not a repeat of a list a chargen or a world resume already met). */
  firstList: boolean;
  /** A drop's resume is under way (SessionLifecycle.resumingAfterDrop, read before the list ends it). A deliberate logout gives no auto-enter slot. */
  resumingAfterDrop: boolean;
  charSelectResume: boolean;
  chargenResume: boolean;
  /** A chargen draft decision other than 'none' (a draft offer, a created character). */
  chargenDraftPending: boolean;
  /** `?autoenter=false` (or no URL login). */
  autoEnterOff: boolean;
}

/**
 * Enter the picked character at once, without building character select or waiting out the 500 ms auto-enter timer.
 * Only on the fast boot, and only for a plain first list with an auto-enter slot: a resume after a drop, a deliberate
 * logout (pickAutoEnterSlot gives no slot), `?autoenter=false`, and a `?character=` that matches nothing (no slot) stay
 * at character select exactly as before.
 */
export function enterAtOnce(f: CharListFacts): boolean {
  return f.fast && f.hasAutoSlot && f.firstList && !f.resumingAfterDrop && !f.charSelectResume && !f.chargenResume
    && !f.chargenDraftPending && !f.autoEnterOff;
}

/** The character-list handler's own values, mapped to CharListFacts (the front door's list returns before this is asked). */
export function charListFactsFor(i: {
  fast: boolean;
  autoSlot: unknown | null;
  /** characterListRole(...): 'first' for the session's first list. */
  listRole: string;
  /** sessionLifecycle.resumingAfterDrop, read before takeListResume. */
  doorResuming: boolean;
  charSelectResume: boolean;
  chargenResume: boolean;
  /** decideChargenDraft's kind. */
  draftKind: string;
  /** urlLogin.autoLogin !== null && ?autoenter !== 'false'. */
  autoEnter: boolean;
}): CharListFacts {
  return {
    fast: i.fast, hasAutoSlot: i.autoSlot !== null && i.autoSlot !== undefined, firstList: i.listRole === 'first',
    resumingAfterDrop: i.doorResuming, charSelectResume: i.charSelectResume, chargenResume: i.chargenResume,
    chargenDraftPending: i.draftKind !== 'none', autoEnterOff: !i.autoEnter,
  };
}

/**
 * Whether the fast test boot entered a character from the connecting screen and the enter is still unanswered. Set when it
 * enters; cleared when the world arrives (playerCreate), when the session ends, and at the top of a character list that is
 * not entered at once, so a later in-world CharacterError (a Logoff, a Delete) never opens character select over the world.
 */
export class FastEnterState {
  private pending = false;
  get isPending(): boolean { return this.pending; }
  entered(): void { this.pending = true; }
  clear(): void { this.pending = false; }
  /**
   * `connecting` for characterErrorRoute: the connecting screen is up (GameUI.connectingScreenShown) AND no fast enter is
   * under way. A refused fast enter has a character list behind it, so it takes the char-select dialog route, not the
   * account refusal that ends the session.
   */
  connectingFor(connectingScreenShown: boolean): boolean { return connectingScreenShown && !this.pending; }
}

/** One mark on the boot timeline. */
export interface BootMark { name: string; ms: number }

/**
 * Where the boot spent its time: named marks in page milliseconds (performance.now(), which counts from navigation start).
 * Recorded on every boot (a few strings); only a page with URL overrides on prints or exposes it.
 */
export class BootTimeline {
  private readonly marks: BootMark[] = [];
  constructor(private readonly now: () => number) {}

  mark(name: string): number {
    const ms = Math.round(this.now());
    this.marks.push({ name, ms });
    return ms;
  }

  /** The marks in order, each with the time since the previous one. */
  list(): Array<BootMark & { deltaMs: number }> {
    let prev = 0;
    return this.marks.map((m) => { const row = { ...m, deltaMs: m.ms - prev }; prev = m.ms; return row; });
  }
}
