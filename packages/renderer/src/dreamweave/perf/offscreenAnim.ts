/**
 * DreamWeave perf (`?offscreenanimhz=<n>`): a creature that is off screen steps its animation and its body at most `n` times a second,
 * with the time of the frames in between handed to the step in one piece. On-screen creatures are stepped every frame, as before.
 *
 * Retail steps its objects at most 30 times a second: `CPhysics::UseTime @ 00509950` skips the object-update pass until 1/30 s has passed
 * since the last one (the same gated pass also calls `CPhysicsObj::animate_static_object @ 00513df0`), and `update_object @ 00515d10` then runs
 * `UpdateObjectInternal` with the WHOLE time since the object's last update, in chunks of at most MAX_QUANTUM (0.2 s). So up to 30 Hz this is the retail rate for a creature nobody can see. Below 30 it is a
 * tradeoff the owner allowed (2026-12-10: "an even lower rate of animation for offscreen may even be agreeable"), costed by the
 * `anim.offscreen.hz*` perf-ablate rows.
 *
 * What a throttled creature is. "Off screen" is the verdict offscreenObjects.ts (`isOffscreenSuppressed`) reached on its last `decide`: the
 * same frustum test, with its exemptions (a light carrier, the shadow pass's casters, the indoor view). decide runs after the frame's animation
 * step, so the verdict is the previous frame's; the frame a creature turns up in view, `decide` wakes it and `onWake` (ServerObjectManager.
 * flushThrottledAnimation) takes the owed step at once, before its parts are refreshed or anything draws it: the pose, the position and the
 * hooks are those of a creature stepped every frame, to within the step's own granularity.
 *
 * What a throttled step is. The skipped frames' dt is summed (`throttleStep`) and the creature's ordinary step runs once with the sum: one
 * `MoveTo` tick, one `AnimatedEntity.update(sum, motion)` (the sequence walks every frame it crosses, in order, so each hook fires once and
 * the root motion is the whole interval's), one `body.update(sum, offset)` (the retail quantum), one mesh sync. No time is dropped or
 * invented: the sum of the steps' dt equals the sum of the frames' dt, except that a step over HUGE_QUANTUM (2 s: owed time plus a hitch frame)
 * is dropped, as the frame guard drops a 2 s frame, so its hooks never replay in one burst. A step that ran with more than one frame of time snaps the drawn
 * position to the simulated one (`resetDraw`): the draw-lag smoothing models whole-frame steps for a visible body, and over a long step it
 * would show the creature behind where it is.
 *
 * Never throttled (always a normal step, carrying any owed time): the local player and the player guid, another player, the player's selected
 * or current target (animLodExempt), anything that is not a creature, a creature with motions pending (an attack or a cast: its swing sounds,
 * particles and damage cues must land when they do), holding for an animation, awaiting a streamed animation's retry, dead, holding an
 * ethereal check, or driven by a server MoveTo/TurnTo (its arrival is checked each step, so a throttled mover would overshoot it). A server motion reaches a throttled creature through `applyParsedMotion`, which takes the owed step first, so the new node
 * does not start with the old one's time on it.
 *
 * Switch. `?offscreenanimhz=<n>`: `0` / `off` / `false` / `no` turns it off on every build (every frame, the ablation baseline); a number from
 * 1 to 60 sets the rate and is honoured only where URL overrides are (a dev server or a VITE_ACJS_URL_OVERRIDES=1 build); otherwise the
 * DreamWeave edition's default, and off in the upstream edition. `setOffscreenAnimHzOverride` (acDebug.setOffscreenAnimHz, the perf-lab
 * `anim.offscreen.*` rows) changes the rate live; it is read every frame.
 */
import { isDreamWeave } from '../edition.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';

/**
 * The DreamWeave default rate, Hz. 0 = OFF until the live A/B (perf-lab `anim.offscreen.hz*`) has measured what a rate saves and costs; retail's own
 * cap is 30 and is the likely first value. Opt in with `?offscreenanimhz=<n>` (a dev server or a URL-overrides build).
 */
export const OFFSCREEN_ANIM_DREAMWEAVE_DEFAULT_HZ = 0;
/**
 * The lowest rate the URL lever and `setOffscreenAnimHzOverride` honour. Below 30 Hz the costs grow with the interval (sounds fire in clumps at
 * the step edge, a server-driven mover's body lumps, off-screen part poses go stale): 10 Hz is the floor until live data says a lower rate is
 * safe. The perf-lab rows measure lower rates through the explicit `lab` flag, which reaches OFFSCREEN_ANIM_LAB_MIN_HZ.
 */
export const OFFSCREEN_ANIM_MIN_HZ = 10;
/** The lowest rate the perf-lab `lab` flag reaches (a step stays inside HUGE_QUANTUM, 2 s, for normal frames; a longer one is dropped). */
export const OFFSCREEN_ANIM_LAB_MIN_HZ = 1;
/** The highest rate honoured (a rate at or above the frame rate steps every frame anyway). */
export const OFFSCREEN_ANIM_MAX_HZ = 60;

const SWITCH_OFF = new Set(['0', 'false', 'off', 'no']);

export interface OffscreenAnimInputs {
  /** The page URL's query string. */
  search: string;
  /** isDreamWeave(). */
  dreamWeave: boolean;
  /** urlOverridesEnabled(). */
  urlOverrides: boolean;
}

/** The rate (Hz, 0 = off) a page's URL and edition give. Pure: the tests call it. */
export function parseOffscreenAnimHzParam(i: OffscreenAnimInputs): number {
  const raw = new URLSearchParams(i.search).get('offscreenanimhz');
  const v = raw === null ? null : raw.trim().toLowerCase();
  if (v !== null && SWITCH_OFF.has(v)) return 0;
  if (v !== null && i.urlOverrides) {
    const n = Number(v);
    if (v !== '' && Number.isFinite(n) && n > 0) return clampHz(n);
  }
  return i.dreamWeave ? OFFSCREEN_ANIM_DREAMWEAVE_DEFAULT_HZ : 0;
}

function clampHz(n: number, lab = false): number {
  return Math.min(OFFSCREEN_ANIM_MAX_HZ, Math.max(lab ? OFFSCREEN_ANIM_LAB_MIN_HZ : OFFSCREEN_ANIM_MIN_HZ, n));
}

let page: number | null = null;
let override: number | null = null;

/** The rate in force, Hz; 0 = off. Read once from the URL, unless acDebug overrides it. */
export function offscreenAnimHz(): number {
  if (override !== null) return override;
  page ??= parseOffscreenAnimHzParam({
    search: typeof location !== 'undefined' ? location.search : '',
    dreamWeave: isDreamWeave(),
    urlOverrides: urlOverridesEnabled(),
  });
  return page;
}

/** acDebug / tests: set the rate (Hz; 0 or a non-finite or negative value = off), or null to hand it back to the page. `lab` lowers the floor (perf-lab rows). */
export function setOffscreenAnimHzOverride(hz: number | null, lab = false): void {
  override = hz === null ? null : (Number.isFinite(hz) && hz > 0 ? clampHz(hz, lab) : 0);
}
export function offscreenAnimHzOverride(): number | null { return override; }

/** What the throttle did, for acDebug and the perf-lab control. `throttled` is the last frame's gauge; the rest run since the last read. */
export const offscreenAnimStats = {
  /** Off-screen creatures eligible for the cap on the last frame, stepped or not (counted at rate 0 too). */
  throttled: 0,
  /** Frames in which an eligible creature was not stepped (its time was carried). */
  skipped: 0,
  /** Steps an eligible creature took: one per interval, one per frame at rate 0. */
  steps: 0,
  /** Owed steps taken at a wake or ahead of a server motion (`flushThrottledAnimation`). */
  flushes: 0,
};

/** Read the counters; the running ones are reset by the read, the gauge is not. */
export function readOffscreenAnimStats(): typeof offscreenAnimStats & { hz: number; override: number | null } {
  const out = { ...offscreenAnimStats, hz: offscreenAnimHz(), override };
  offscreenAnimStats.skipped = 0;
  offscreenAnimStats.steps = 0;
  offscreenAnimStats.flushes = 0;
  return out;
}

/** One creature's owed time. */
export interface AnimThrottle {
  /** Seconds of skipped frames not yet stepped. */
  acc: number;
  /** The mesh this record was last registered for (a rebuilt appearance is a new mesh: it registers again). */
  mesh: object | null;
}

/**
 * One frame of one creature. Adds the frame's `dt` to what is owed; when `throttled` and fewer than a rate's interval's worth (less half a
 * frame, so 30 Hz at 60 fps steps every second frame and not every third) has gathered, steps nothing (returns 0 and keeps the time).
 * Otherwise returns everything owed, including this frame, and clears it. So the returned steps always sum to the frames' dt: the time is
 * carried, never dropped.
 */
export function throttleStep(rec: AnimThrottle, dt: number, hz: number, throttled: boolean): number {
  rec.acc += dt;
  if (throttled && hz > 0 && rec.acc + dt * 0.5 < 1 / hz) return 0;
  const s = rec.acc;
  rec.acc = 0;
  return s;
}

/** What the eligibility test reads (ServerObjectManager fills it from one creature, without allocating per frame). */
export interface ThrottleSignals {
  /** The object is off screen: offscreenObjects.ts suppressed it on its last decide. */
  suppressed: boolean;
  /** ItemType Creature. */
  creature: boolean;
  /** The local player or the player guid. */
  self: boolean;
  /** Another player (ObjectDescriptionFlag.Player). */
  player: boolean;
  /** The player's selected or current target. */
  exempt: boolean;
  /** The object has an animation to step. */
  animated: boolean;
  /** Motions pending, holding for an animation, awaiting a streamed animation's retry, or dead. */
  acting: boolean;
  /** The object is holding an ethereal check (UpdateObjectInternal retries it every frame). */
  checkEthereal: boolean;
}

/** Whether a creature's step may be throttled this frame. */
export function offscreenAnimEligible(s: ThrottleSignals): boolean {
  return s.suppressed && s.creature && s.animated && !s.self && !s.player && !s.exempt && !s.acting && !s.checkEthereal;
}
