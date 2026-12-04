/**
 * DreamWeave fork, auto-play: stick with one target (owner report 2026-12-04: "fighting switches targets far too
 * often; should stick with 1 target until dead or deemed unhittable/blacklisted").
 *
 * VirindiTank's own pick (combatPlan.candidates) re-sorts every monster in reach at each decision and the "last target"
 * is only one tie-breaker among several, below priority, urgency, a monster on a fellow and TargetLock. Worse, the pool
 * itself changes under the macro: the engage filter (engage.ts: range, line of fire) and SkipUnreachableMonsters drop
 * and restore a monster from one tick to the next, and a monster that falls out of the pool for one tick loses the
 * sticky mark to whichever one was picked meanwhile. Auto-play turns this on (profile.ts sets DreamWeaveStickyTarget);
 * with the setting absent VtMacro plans exactly as upstream VirindiTank does.
 *
 * The rule: once the macro acts on a monster (a swing, a shot, a cast), it is the commitment, and the macro plans
 * against that monster alone until it
 *  - dies or leaves view (it is no longer among the monsters in view),
 *  - is blacklisted, set aside as a ghost, has no line of fire, is stuck, on another floor or chase-blocked (the macro's
 *    own verdicts that it cannot be hit or reached: `excluded`, released at once),
 *  - stays out of the pool (out of range, or no open line) for STICKY_GRACE_MS running, or STICKY_HOLD_CAP_MS in all
 *    (a target that flaps in and out of reach cannot hold the macro still for ever),
 *  - makes no progress (its health does not change and no blow lands) for STICKY_NO_PROGRESS_MS while in the pool and
 *    being acted on: then it is also blacklisted (TargetTracker.stalled), as a target that cannot be hurt. Time the macro
 *    spent on something else (a hand takeover, a heal, a rest, a death) is not counted: the clock restarts after it,
 *  - has nothing to plan against it (its row says leave it alone), or
 *  - is hitting you while it is out of the pool: the macro fights the attacker instead, and the commitment moves to it.
 * The player's own pick (a hand attack or cast) moves the commitment too. A monster nearer, newly aggroed, or of a higher
 * priority never takes the place of the commitment. While the commitment is briefly out of the pool and others are in it
 * (none hitting you), the macro waits for it (hold) rather than turn on them.
 */

/** How long a commitment that is out of the macro's pool (but in view and not excluded) is held for before it is let go (ms). */
export const STICKY_GRACE_MS = 5000;
/**
 * The most a commitment is held for in all, across every time it left the pool (ms). Over twice the grace (owner ruling
 * 2026-12-04: grace 5 s), so one full grace and a second blink fit, while a target flapping in and out of reach cannot hold the
 * macro still for long.
 */
export const STICKY_HOLD_CAP_MS = 12_000;
/** The no-progress clock counts only while the macro acts on the commitment: a gap in its actions longer than this (ms) restarts it. */
export const STICKY_ACT_GAP_MS = 8000;
/** A commitment in the pool whose health never changes and that no blow lands on is let go (and blacklisted) after this long (ms). */
export const STICKY_NO_PROGRESS_MS = 20_000;

/** The auto-play flag, read straight from the settings (any case): VTank's opt() throws for names it does not know. */
export function stickyTargetEnabled(settings: Record<string, string | number | boolean>): boolean {
  return Object.entries(settings).some(([k, v]) => k.toLowerCase() === 'dreamweavestickytarget' && v === true);
}

export type StickyVerdict =
  /** The commitment is in the pool: plan against it alone. */
  | 'use'
  /** The commitment is out of the pool for now but within its grace: do not turn on another monster. */
  | 'hold'
  /** No commitment, or it was just let go: plan against the whole pool. */
  | 'none'
  /** Let go because nothing it was fought with ever touched it: the caller blacklists it. */
  | 'stalled';

export interface StickyAssessInput {
  /** The committed monster is among the monsters in view (alive, not dying). */
  inView: boolean;
  /** The macro has ruled it out for good (blacklisted, ghost, no line of fire for a spell, stuck, another floor, chase-blocked). */
  excluded: boolean;
  /** It is in the macro's pool now (in Monster Range, an open line, allowed by every filter). */
  eligible: boolean;
  /** Its health fraction as last reported, when known. */
  health?: number;
  /** When (the macro's clock) a blow last landed on it, when one has. */
  blowAt?: number;
}

interface Commitment {
  guid: number;
  name: string;
  /** Since when it has been out of the pool, null while in it. */
  outSince: number | null;
  /** Time spent out of the pool in earlier stints (ms). */
  outTotal: number;
  /** Progress: the last time its health changed or a blow landed (shifted forward by time out of the pool). */
  progressAt: number;
  health: number | undefined;
  /** The last time the macro acted on it (or was last idle for another reason: idle()). */
  actedAt: number;
  /** A health has been seen: without one, no progress can be told from none. */
  healthKnown: boolean;
  holdSaid: boolean;
}

export class StickyTarget {
  private target: Commitment | null = null;

  constructor(private readonly now: () => number) {}

  get guid(): number | null { return this.target?.guid ?? null; }
  get name(): string | null { return this.target?.name ?? null; }

  /** The macro acted on this monster (or the player picked it): it is the commitment. Acting again on the same one keeps its clocks. */
  commit(guid: number, name: string): void {
    if (this.target?.guid === guid) { this.target.name = name; return; }
    this.target = { guid, name, outSince: null, outTotal: 0, progressAt: this.now(), actedAt: this.now(), health: undefined, healthKnown: false, holdSaid: false };
  }

  release(): void { this.target = null; }

  /** The macro acted on the commitment (a swing, a shot, a cast; and the end of a swing's wait). */
  acted(): void { if (this.target) this.target.actedAt = this.now(); }

  /** The macro is not acting (a hand takeover, death): the no-progress clock restarts, and counts from the next action. */
  idle(): void {
    const t = this.target;
    if (!t) return;
    t.progressAt = this.now();
    t.actedAt = this.now();
  }

  /** True the first time it is asked for a commitment, so a hold is said once and then stays silent. */
  holdFirstTime(): boolean {
    const t = this.target;
    if (!t || t.holdSaid) return false;
    t.holdSaid = true;
    return true;
  }

  /** What to do with the commitment this pass (see the file header). Lets it go when its grounds are gone. */
  assess(i: StickyAssessInput): StickyVerdict {
    const t = this.target;
    if (!t) return 'none';
    const now = this.now();
    if (!i.inView || i.excluded) { this.target = null; return 'none'; }
    // Not acting on it for a while (a heal run, a rest, a long walk by hand): the no-progress clock starts over.
    if (now - t.actedAt > STICKY_ACT_GAP_MS) { t.progressAt = now; t.actedAt = now; }
    if (i.health !== undefined) {
      if (t.healthKnown && i.health !== t.health) t.progressAt = now;
      t.health = i.health;
      t.healthKnown = true;
    }
    if (i.blowAt !== undefined && i.blowAt > t.progressAt) t.progressAt = i.blowAt;
    if (i.eligible) {
      if (t.outSince !== null) {
        const away = now - t.outSince;
        t.outTotal += away;
        t.progressAt += away;
        t.outSince = null;
      }
      if (t.healthKnown && now - t.progressAt >= STICKY_NO_PROGRESS_MS) { this.target = null; return 'stalled'; }
      return 'use';
    }
    t.outSince ??= now;
    const stint = now - t.outSince;
    if (stint >= STICKY_GRACE_MS || t.outTotal + stint >= STICKY_HOLD_CAP_MS) { this.target = null; return 'none'; }
    return 'hold';
  }
}
