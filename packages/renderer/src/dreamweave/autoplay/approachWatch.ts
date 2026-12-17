/**
 * DreamWeave fork, auto-play: notice an approach that is going nowhere, and say what a player would try next (strict playtest 2026-12-17,
 * TrainingAcademy attempt 2: Auto Fight pressed against the Training Master NPC with the Sparring Golem behind him, for minutes).
 *
 * The server's melee approach after an attack request is a straight MoveTo (ACE gives a player's charge no progress give-up), so an NPC or a
 * wall on the straight line holds the character still while the attack order stays "on". AgentApi's own stuck-approach test only fires
 * when the target is more than 4 m away or off the floor, and its 20 s "no swings either way" end just re-arms: the macro, committed to the
 * same target (stickyTarget.ts), sends the attack again, for ever. This watch is the macro's own answer, kept pure so a fake world can drive it.
 *
 * The rule: a committed target that the macro is attacking and whose distance has not dropped by APPROACH_PROGRESS_M, with no blow landed and
 * no change of health, for APPROACH_STALL_MS is a stall. Each stall asks for the next player-like step in APPROACH_LADDER: step aside to the
 * left, step aside to the right, walk it with the walk planner (the way round that it finds), and last give the target up for APPROACH_ASIDE_MS
 * (the pool then fights another of the same kind, if one can be reached). Any progress (nearer, a blow, a health change) starts the ladder over.
 */

/** No nearer, no blow and no health change for this long (ms) is a stall. */
export const APPROACH_STALL_MS = 6000;
/** Nearer than the best distance since the window began by this much (m) is progress. */
export const APPROACH_PROGRESS_M = 0.5;
/** A gap between two readings longer than this (ms) means the macro was busy elsewhere (a heal, a hand walk): the window starts over. */
export const APPROACH_GAP_MS = 3000;
/** How long a strafe key is held for each side step (ms). */
export const APPROACH_SIDESTEP_MS = 900;
/** A walker that has moved this far (m) from where its window began is under way (reading.at). */
export const APPROACH_MOVED_M = 1.5;
/** A target given up is left alone this long (ms). */
export const APPROACH_ASIDE_MS = 60_000;

export type ApproachRecovery = 'sidestep-left' | 'sidestep-right' | 'walk-round' | 'give-up';

/** The step each successive stall of one target asks for; the last one repeats (it is final: the target is set aside). */
export const APPROACH_LADDER: readonly ApproachRecovery[] = ['sidestep-left', 'sidestep-right', 'walk-round', 'give-up'];

export interface ApproachReading {
  /** The committed target. */
  guid: number;
  /** Horizontal distance to it now, metres (AgentObject.dist). */
  dist: number;
  /** Its health fraction when known. */
  health?: number;
  /** When (the macro's clock) a blow last landed on it, when one has. */
  blowAt?: number;
  /**
   * Where the walker stands (global metres). Given by a walk to a place (travelHost.ts): a walker that has moved APPROACH_MOVED_M from where the
   * window began is walking, even when the way round leads away from the goal for a while; only a body held still is a stall.
   */
  at?: { x: number; y: number };
}

interface Window {
  guid: number;
  best: number;
  health: number | undefined;
  progressAt: number;
  anchor: { x: number; y: number } | undefined;
  lastAt: number;
  stalls: number;
}

export class ApproachWatch {
  private w: Window | null = null;

  constructor(private readonly now: () => number) {}

  /** The stalls the current target has had since it last made progress (0 with no window). */
  get stalls(): number { return this.w?.stalls ?? 0; }

  /** Forget the window (the target died, the run stopped, the target was given up). */
  reset(): void { this.w = null; }

  /**
   * One reading of the committed target while the macro attacks it. Null: nothing to do. A recovery: the macro stops its attack and does it,
   * then attacks again; the window restarts from the distance it was at, so the next stall is a full APPROACH_STALL_MS later.
   */
  observe(r: ApproachReading): ApproachRecovery | null {
    const t = this.now();
    let w = this.w;
    if (!w || w.guid !== r.guid || t - w.lastAt > APPROACH_GAP_MS) {
      this.w = w = { guid: r.guid, best: r.dist, health: r.health, progressAt: t, anchor: r.at, lastAt: t, stalls: w && w.guid === r.guid ? w.stalls : 0 };
      return null;
    }
    w.lastAt = t;
    let moved = false;
    if (r.dist <= w.best - APPROACH_PROGRESS_M) moved = true;
    if (r.health !== undefined && w.health !== undefined && r.health !== w.health) moved = true;
    if (r.blowAt !== undefined && r.blowAt > w.progressAt) moved = true;
    if (r.at && w.anchor && Math.hypot(r.at.x - w.anchor.x, r.at.y - w.anchor.y) >= APPROACH_MOVED_M) { moved = true; w.anchor = r.at; }
    w.health = r.health ?? w.health;
    if (moved) {
      w.best = Math.min(w.best, r.dist);
      w.progressAt = t;
      w.anchor = r.at ?? w.anchor;
      w.stalls = 0;
      return null;
    }
    if (t - w.progressAt < APPROACH_STALL_MS) return null;
    // A stall: the next rung of the ladder, then a fresh window from here.
    const step = APPROACH_LADDER[Math.min(w.stalls, APPROACH_LADDER.length - 1)];
    w.stalls++;
    w.best = r.dist;
    w.progressAt = t;
    w.anchor = r.at;
    if (step === 'give-up') this.w = null;
    return step;
  }
}
