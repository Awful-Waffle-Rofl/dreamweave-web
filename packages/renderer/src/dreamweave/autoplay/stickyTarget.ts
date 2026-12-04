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
 *  - is blacklisted, set aside as a ghost, or has no line of fire (the macro's own verdicts that it cannot be hit),
 *  - stays out of the pool (out of reach, no open line, stuck or on another floor) for STICKY_GRACE_MS running, or
 *  - has nothing to plan against it (its row says leave it alone).
 * A monster nearer, newly aggroed, or of a higher priority never takes the place of the commitment. While the
 * commitment is briefly out of the pool and others are in it, the macro waits for it (hold) rather than turn on them.
 */

/** How long a commitment that is out of the macro's pool (but in view and not excluded) is held for before it is let go (ms). */
export const STICKY_GRACE_MS = 3000;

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
  | 'none';

export interface StickyAssessInput {
  /** The committed monster is among the monsters in view (alive, not dying). */
  inView: boolean;
  /** The macro has ruled it out for good (blacklisted, ghost, no line of fire for a spell). */
  excluded: boolean;
  /** It is in the macro's pool now (reachable, an open line, in Monster Range, allowed by every filter). */
  eligible: boolean;
}

export class StickyTarget {
  private target: { guid: number; name: string; lostAt: number | null } | null = null;

  constructor(private readonly now: () => number) {}

  get guid(): number | null { return this.target?.guid ?? null; }
  get name(): string | null { return this.target?.name ?? null; }

  /** The macro acted on this monster: it is the commitment (acting again on the same one keeps its grace clock as it was). */
  commit(guid: number, name: string): void {
    if (this.target?.guid === guid) { this.target.name = name; return; }
    this.target = { guid, name, lostAt: null };
  }

  release(): void { this.target = null; }

  /** What to do with the commitment this pass (see the file header). Lets it go when its grounds are gone. */
  assess(i: StickyAssessInput): StickyVerdict {
    const t = this.target;
    if (!t) return 'none';
    if (!i.inView || i.excluded) { this.target = null; return 'none'; }
    if (i.eligible) { t.lostAt = null; return 'use'; }
    t.lostAt ??= this.now();
    if (this.now() - t.lostAt >= STICKY_GRACE_MS) { this.target = null; return 'none'; }
    return 'hold';
  }
}
