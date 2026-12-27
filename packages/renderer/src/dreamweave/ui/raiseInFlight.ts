/**
 * The one XP raise (attribute, vital or skill) the server has not answered yet.
 *
 * A raise sends an XP amount, not a rank, and the server spends whatever it is told. It answers with the smaller XP
 * pool first and the raised stat's record second. Retail's guard (m_bAwaitingRaise, gmStatManagementUI::
 * ListenToElementMessage @ 004efbe0) ends on the first quality change of any kind, so a fast second press could go out
 * priced from the old rank and leave part of the next rank paid for. DreamWeave holds the guard until the raised stat's
 * own record shows the XP that was sent. A press before that buys nothing.
 */
export type RaiseKind = 'attribute' | 'vital' | 'skill';

/** A raise the server refuses gets no record update, so the guard gives up after this long. */
export const RAISE_GIVE_UP_MS = 10_000;

export class RaiseInFlight {
  private want: { kind: RaiseKind; id: number; spent: number } | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly onGiveUp: () => void) {}

  get pending(): boolean { return this.want !== null; }

  /** A raise of `cost` XP went out for a stat whose record held `spent`. */
  sent(kind: RaiseKind, id: number, spent: number, cost: number): void {
    this.clear();
    this.want = { kind, id, spent: spent + cost };
    this.timer = setTimeout(() => { this.clear(); this.onGiveUp(); }, RAISE_GIVE_UP_MS);
  }

  /** True once: the raised stat's record now holds the XP that was sent (XP earned by use may add to it). */
  landed(spentOn: (kind: RaiseKind, id: number) => number | undefined): boolean {
    if (!this.want) return false;
    const now = spentOn(this.want.kind, this.want.id);
    if (now === undefined || now < this.want.spent) return false;
    this.clear();
    return true;
  }

  private clear(): void {
    clearTimeout(this.timer);
    this.want = null;
  }
}
