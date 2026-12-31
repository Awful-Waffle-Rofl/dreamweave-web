/**
 * DreamWeave quest stamp rewards: the pure model over the quest tracker's kind 4 Stamps state.
 *
 * `waitingRewards` is the one rule for what Deed-Counter Watari Jun holds for the player; `buildStampsView` turns the
 * state into what the Stamps tab draws (StampsTab.ts). No DOM here.
 */
import type { StampLadderRow, StampsState } from './questTracker.js';

export interface StampReward { threshold: number; kind: 'gem' | 'crate' | 'pack'; name: string }

/** How many rungs ahead of the player the list shows until "Show the rest". */
const AHEAD_SHOWN = 5;
/** A reward list names this many groups; a longer one names one fewer and ends in "and more". */
const NAMED_GROUPS = 4;
const GEM_PREFIX = 'Portal gem: ';
const CRATE_NAMES = ['Low crate', 'Medium crate', 'High crate'] as const;
const KIND_ORDER: Record<StampReward['kind'], number> = { gem: 0, crate: 1, pack: 2 };

/** 1234567 -> "1,234,567" (locale independent). */
export function groupDigits(n: number): string {
  return String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

const labelParts = (row: StampLadderRow): string[] => row.label.split(/,\s*/).filter((part) => part !== '');

/** The rewards this rung pays at Watari Jun, each with whether it was collected. */
function payouts(row: StampLadderRow): Array<StampReward & { claimed: boolean }> {
  const { threshold } = row;
  const out: Array<StampReward & { claimed: boolean }> = [];
  if (row.gem) {
    const place = labelParts(row).find((part) => part.startsWith(GEM_PREFIX))?.slice(GEM_PREFIX.length);
    out.push({ threshold, kind: 'gem', name: place ? `${place} gem` : 'Portal gem', claimed: row.gemClaimed });
  }
  if (row.crate !== 0) out.push({ threshold, kind: 'crate', name: CRATE_NAMES[row.crate - 1], claimed: row.crateClaimed });
  if (row.pack) out.push({ threshold, kind: 'pack', name: 'Drift Pack', claimed: row.packClaimed });
  return out;
}

/** The server lets a gem be claimed only while the account total itself (not the best) covers the rung. */
const gemOutOfReach = (s: StampsState, row: StampLadderRow): boolean => row.gem && !row.gemClaimed && s.accountTotal < row.threshold;

/** A gem goes by the account total; a crate and a pack by the rung's Reached bit. */
function waitingOn(s: StampsState, row: StampLadderRow): StampReward[] {
  return payouts(row)
    .filter((p) => !p.claimed && (p.kind === 'gem' ? !gemOutOfReach(s, row) : row.reached))
    .map(({ threshold, kind, name }) => ({ threshold, kind, name }));
}

const sortedRows = (s: StampsState): StampLadderRow[] => [...s.rows].sort((a, b) => a.threshold - b.threshold);

export function waitingRewards(s: StampsState | null): StampReward[] {
  if (!s || !s.enabled) return [];
  return sortedRows(s).flatMap((row) => waitingOn(s, row));
}

/** "Drift gem, 2 Low crates": gems, then crates, then packs, equal names counted. */
export function rewardList(r: readonly StampReward[]): string {
  const counts = new Map<string, number>();
  for (const x of [...r].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind])) counts.set(x.name, (counts.get(x.name) ?? 0) + 1);
  const groups = Array.from(counts, ([name, n]) => (n > 1 ? `${n} ${name}s` : name));
  return groups.length > NAMED_GROUPS ? `${groups.slice(0, NAMED_GROUPS - 1).join(', ')} and more` : groups.join(', ');
}

export function waitingText(n: number): string {
  return `${n} ${n === 1 ? 'reward' : 'rewards'} waiting at Watari Jun`;
}

export interface StampNotice { threshold: number; rewards: StampReward[] }

/**
 * What started waiting because the best count passed its rung. The first enabled state (after `reset`, no state or the
 * system off) is the baseline, so a login or a switch turned on announces nothing.
 */
export class StampNotices {
  private best: number | null = null;

  next(s: StampsState | null): StampNotice | null {
    const before = this.best;
    this.best = s && s.enabled ? s.highWater : null;
    if (before === null || !s || !s.enabled) return null;
    const rewards = waitingRewards(s).filter((r) => r.threshold > before && r.threshold <= s.highWater);
    return rewards.length > 0 ? { threshold: rewards[rewards.length - 1].threshold, rewards } : null;
  }

  reset(): void { this.best = null; }
}

export interface StampRow {
  /** The rung's stamp count, or "You". */
  n: string;
  what: string;
  /** The small second line; empty when there is none. */
  muted: string;
  tag: string;
  /** `next`: the first rung ahead, and the next one Watari pays. */
  tone: 'ready' | 'passed' | 'next' | 'ahead' | 'you';
  /** A diamond is paid by Watari, a circle applies by itself, the bar is the player. */
  shape: 'diamond' | 'circle' | 'bar';
  /** Everything this rung pays was collected. */
  collected: boolean;
}

export interface StampsView {
  total: string;
  totalLabel: string;
  /** Muted line shown when the account's best count is above the current total. */
  bestNote: string | null;
  /** From the last payout to the next one, 0..100. */
  barPct: number;
  payGap: string;
  payWhat: string;
  /** What the "Ready at Watari Jun" box names, or null for no box. */
  ready: string | null;
  earlierText: string | null;
  rows: StampRow[];
  laterText: string | null;
}

export function buildStampsView(s: StampsState, open: { earlier: boolean; later: boolean }): StampsView {
  const rows = sortedRows(s);
  // The best count places the player and every distance, as the server's ladder does.
  const best = s.highWater;
  const passed = rows.filter((r) => r.threshold <= best);
  const ahead = rows.filter((r) => r.threshold > best);
  const nextPay = ahead.find((r) => payouts(r).length > 0);
  const lastPay = [...passed].reverse().find((r) => payouts(r).length > 0)?.threshold ?? 0;

  const rungRow = (row: StampLadderRow): StampRow => {
    const isPassed = row.threshold <= best;
    const all = payouts(row);
    const perk = labelParts(row).filter((part) => !part.startsWith(GEM_PREFIX)).join(', ');
    const waiting = isPassed ? waitingOn(s, row) : [];
    const collected = all.length > 0 && all.every((p) => p.claimed);
    const gemIn = isPassed && gemOutOfReach(s, row) ? `Gem in ${groupDigits(row.threshold - s.accountTotal)}` : '';
    // A passed rung names what is still to collect; what was collected goes under it.
    const due = isPassed ? all.filter((p) => !p.claimed) : all;
    // A ready row keeps to what Watari holds now.
    const main = waiting.length > 0 ? waiting : due.length > 0 ? due : all;
    const taken = due.length > 0 ? all.filter((p) => p.claimed) : [];
    const muted = [
      taken.length > 0 ? `${taken.map((p) => p.name).join(', ')} collected` : '',
      waiting.length > 0 ? gemIn : '',
      all.length > 0 ? perk : '',
    ].filter((line) => line !== '').join(', ');
    const next = !isPassed && (row === ahead[0] || row === nextPay);
    return {
      n: groupDigits(row.threshold),
      what: all.length > 0 ? main.map((p) => p.name).join(', ') : perk,
      muted,
      tag: waiting.length > 0 ? 'Ready'
        : !isPassed ? `in ${groupDigits(row.threshold - best)}`
        : gemIn !== '' ? gemIn : collected ? 'Collected' : '',
      tone: waiting.length > 0 ? 'ready' : isPassed ? 'passed' : next ? 'next' : 'ahead',
      shape: all.length > 0 ? 'diamond' : 'circle',
      collected,
    };
  };

  const you: StampRow = {
    n: 'You',
    what: groupDigits(best),
    muted: ahead.length === 0 ? 'Every milestone reached' : '',
    tag: ahead.length > 0 ? `${groupDigits(ahead[0].threshold - best)} to the next one` : '',
    tone: 'you',
    shape: 'bar',
    collected: false,
  };

  // Passed rungs shown unasked: the ones with something to collect, and the last one.
  const kept = passed.filter((r, i) => i === passed.length - 1 || waitingOn(s, r).length > 0);
  const hidden = passed.length - kept.length;
  const waiting = waitingRewards(s);
  return {
    total: groupDigits(s.accountTotal),
    totalLabel: `${s.accountTotal === 1 ? 'stamp' : 'stamps'} on this account`,
    bestNote: best > s.accountTotal ? `Milestones count your best: ${groupDigits(best)}` : null,
    barPct: nextPay ? Math.max(0, Math.min(100, Math.round((100 * (best - lastPay)) / (nextPay.threshold - lastPay)))) : 100,
    payGap: nextPay ? `${groupDigits(nextPay.threshold - best)} to the next payout:` : 'Every payout reached',
    payWhat: nextPay ? rewardList(payouts(nextPay)) : '',
    ready: waiting.length > 0 ? rewardList(waiting) : null,
    earlierText: hidden === 0 ? null
      : open.earlier ? 'Hide earlier milestones' : `Show ${hidden} earlier ${hidden === 1 ? 'milestone' : 'milestones'}`,
    rows: [...(open.earlier ? passed : kept).map(rungRow), you, ...(open.later ? ahead : ahead.slice(0, AHEAD_SHOWN)).map(rungRow)],
    laterText: ahead.length <= AHEAD_SHOWN ? null
      : open.later ? 'Show fewer' : `Show the rest, up to ${groupDigits(rows[rows.length - 1].threshold)}`,
  };
}
