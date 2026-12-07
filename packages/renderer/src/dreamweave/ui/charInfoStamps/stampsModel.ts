/**
 * DreamWeave Character Information "Quest Stamps" section: the pure model.
 *
 * `buildStampsView` turns the quest tracker's kind 4 Stamps state into what the section shows: the account and
 * character totals, the next milestone and its progress, the rewards received so far (summed by name), the portal
 * gem tally and the ladder. No DOM here; stampsPanel.ts draws it.
 */
import type { StampLadderRow, StampsState } from '../../quests/questTracker.js';

export const STAMPS_COLORS = {
  bg: '#16140a',
  border: '#c9a04a',
  title: '#e4cc83',
  text: '#e9e1c8',
  muted: '#b9ae8a',
  green: '#7fc47f',
  gold: '#ffd24a',
  divider: '#2a2614',
} as const;

export const STAMPS_DISABLED_TEXT = 'Quest stamp milestones are turned off on this server.';
export const STAMPS_FOOTER = 'Stamps count across your whole account. Same summary in chat: /quests';
export const STAMPS_WAITING_PLACE = 'Deed-Counter Watari Jun';

export type LadderState = 'received' | 'next' | 'later';
export interface LadderRowView { threshold: string; label: string; state: LadderState; tag: string }
export interface NextMilestoneView {
  title: string;
  /** Progress from the previous rung (or 0) to this one, 0..1. */
  fraction: number;
  reward: string;
}
export interface StampsView {
  enabled: boolean;
  accountTotal: string;
  own: string;
  /** Muted line shown when the account high-water mark is above the current total; else null. */
  bestNote: string | null;
  /** null when every milestone is reached (or there are none). */
  next: NextMilestoneView | null;
  allReached: boolean;
  /** Aggregated reward lines, in first-seen order, then the gem tally last. */
  rewards: string[];
  /** Reached portal gem rows not yet claimed. */
  waiting: number;
  waitingText: string | null;
  ladder: LadderRowView[];
}

/** 1234567 -> "1,234,567" (locale independent). */
export function groupDigits(n: number): string {
  const neg = n < 0;
  const s = String(Math.trunc(Math.abs(n)));
  const out = s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return neg ? `-${out}` : out;
}

const LABEL_RE = /^(.+?)\s*\+(\d+(?:\.\d+)?)(%?)$/;

interface Agg { name: string; unit: string; sum: number; decimals: boolean }

function formatAmount(a: Agg): string {
  const v = Math.round(a.sum * 100) / 100;
  if (a.decimals) {
    const [i, f] = v.toFixed(2).split('.');
    return `+${groupDigits(Number(i))}.${f}${a.unit}`;
  }
  return `+${groupDigits(v)}${a.unit}`;
}

/** Sum "<Name> +<n>[%]" labels by name and unit; anything else is kept verbatim. "Portal gem: ..." parts are the gem tally's, not rewards. */
export function aggregateRewards(labels: string[]): string[] {
  const order: Array<Agg | string> = [];
  const byKey = new Map<string, Agg>();
  // A ladder row can carry several rewards ("Pickup speed cap +0.25, Buff duration +5%"): each part counts on its own.
  for (const label of labels.flatMap((l) => l.split(/,\s*/)).filter((part) => !part.startsWith('Portal gem:'))) {
    const m = LABEL_RE.exec(label.trim());
    if (!m) { order.push(label); continue; }
    const key = `${m[1]}\u0000${m[3]}`;
    let a = byKey.get(key);
    if (!a) { a = { name: m[1], unit: m[3], sum: 0, decimals: false }; byKey.set(key, a); order.push(a); }
    a.sum += Number(m[2]);
    if (m[2].includes('.')) a.decimals = true;
  }
  return order.map((o) => (typeof o === 'string' ? o : `${o.name} ${formatAmount(o)}`));
}

export function buildStampsView(s: StampsState): StampsView {
  const rows: StampLadderRow[] = [...s.rows].sort((a, b) => a.threshold - b.threshold);
  const base: StampsView = {
    enabled: s.enabled, accountTotal: groupDigits(s.accountTotal), own: groupDigits(s.ownCount), bestNote: null,
    next: null, allReached: false, rewards: [], waiting: 0, waitingText: null, ladder: [],
  };
  if (!s.enabled) return base;
  if (s.highWater > s.accountTotal) base.bestNote = `Milestones count your best: ${groupDigits(s.highWater)}`;

  const nextIdx = rows.findIndex((r) => !r.reached);
  if (nextIdx < 0) {
    base.allReached = rows.length > 0;
  } else {
    const r = rows[nextIdx];
    const prev = nextIdx > 0 ? rows[nextIdx - 1].threshold : 0;
    const span = r.threshold - prev;
    const frac = span > 0 ? (s.highWater - prev) / span : 0;
    base.next = {
      title: `Next milestone: ${groupDigits(r.threshold)}   ${groupDigits(Math.max(0, r.threshold - s.highWater))} to go`,
      fraction: Math.max(0, Math.min(1, frac)),
      reward: r.label,
    };
  }

  const reached = rows.filter((r) => r.reached);
  // Every reached row counts, gem rows too: a gem row can carry an effect ("Portal gem: Drift, Pickup speed cap +0.10").
  base.rewards = aggregateRewards(reached.map((r) => r.label));
  const gems = reached.filter((r) => r.gem);
  if (gems.length > 0) base.rewards.push(`Portal gems  ${gems.filter((r) => r.gemClaimed).length} of ${gems.length} claimed`);
  // The server lets a gem be claimed only while the account total itself (not the high-water mark) covers the rung.
  base.waiting = gems.filter((r) => !r.gemClaimed && s.accountTotal >= r.threshold).length;
  if (base.waiting > 0) {
    base.waitingText = `${base.waiting} portal ${base.waiting === 1 ? 'gem' : 'gems'} waiting at ${STAMPS_WAITING_PLACE}`;
  }

  base.ladder = rows.map((r, i) => {
    const state: LadderState = r.reached ? 'received' : i === nextIdx ? 'next' : 'later';
    const tag = state === 'received' ? 'received' : state === 'next' ? `${groupDigits(Math.max(0, r.threshold - s.highWater))} to go` : '';
    return { threshold: groupDigits(r.threshold), label: r.label, state, tag };
  });
  return base;
}
