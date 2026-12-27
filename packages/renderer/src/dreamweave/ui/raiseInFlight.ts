/**
 * The one XP raise (attribute, vital or skill) the server has not answered yet.
 *
 * A raise sends an XP amount, not a rank, and the server spends whatever it is told. Retail's guard (m_bAwaitingRaise,
 * gmStatManagementUI::ListenToElementMessage @ 004efbe0) ends on the first quality change of any kind, so a fast second
 * press could go out priced from the old rank and leave part of the next rank paid for.
 *
 * The server answers a raise with the smaller XP pool, then the raised stat's record (ACE SpendXP, then the
 * HandleActionRaise* handler). DreamWeave waits for both: a pool drop of exactly the price, then a record that holds it.
 * Kills only add to the pool, and using a skill moves both by its own amount, so neither ends the wait early.
 */
export type RaiseKind = 'attribute' | 'vital' | 'skill';

/** A refused raise gets no answer, so the wait ends by itself. Long, because a late answer after it could still double up. */
export const RAISE_GIVE_UP_MS = 30_000;

export class RaiseInFlight {
  /** `seen`: the stat's spent XP at the last sync. `target`: what it must reach, known once the pool shows the payment. */
  private want: { kind: RaiseKind; id: number; cost: number; seen: number; target: number | null } | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly onGiveUp: () => void) {}

  get pending(): boolean { return this.want !== null; }

  /** A raise of `cost` XP went out for a stat whose record held `spent`. */
  sent(kind: RaiseKind, id: number, spent: number, cost: number): void {
    this.clear();
    this.want = { kind, id, cost, seen: spent, target: null };
    this.timer = setTimeout(() => { this.clear(); this.onGiveUp(); }, RAISE_GIVE_UP_MS);
  }

  /** Every sync, with how far the unassigned XP fell since the last one: true once, when the raise is paid for and shown. */
  landed(poolDrop: number, spentOn: (kind: RaiseKind, id: number) => number | undefined): boolean {
    const w = this.want;
    const now = w ? spentOn(w.kind, w.id) : undefined;
    if (!w || now === undefined) return false;
    if (w.target === null && poolDrop === w.cost) w.target = w.seen + w.cost;
    w.seen = now;
    if (w.target === null || now < w.target) return false;
    this.clear();
    return true;
  }

  private clear(): void {
    clearTimeout(this.timer);
    this.want = null;
  }
}
