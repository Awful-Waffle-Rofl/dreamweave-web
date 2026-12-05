/**
 * DreamWeave Character Information augmentation list: the view model (no DOM).
 *
 * Turns the static table plus the character's PropertyInt counts into the rows, group and section
 * headers and tooltip the panel draws. The fold state of the groups lives here for the session (in memory).
 */
import { AUG_GROUPS, type AugEntry, type AugGroup, type AugNpc } from './augTable.js';

export const AUG_COLORS = {
  dotOwned: '#5fcf6a',
  dotUnowned: '#6a665c',
  textOwned: '#9fe8a6',
  textUnowned: '#8a8578',
  sectionTitle: '#f3d48a',
  dim: '#a8a08c',
} as const;

export const SECTION_TITLES = { xp: 'Experience Augmentations', lum: 'Luminance Augmentations' } as const;

/** The character's count for a PropertyInt id; undefined when the server never sent it. */
export type AugPropReader = (id: number) => number | undefined;

export interface AugRowView {
  id: number;
  name: string;
  have: number;
  owned: boolean;
  /** Right-hand text: "have/max" when max > 1, "x<have>" when uncapped (blank at 0), else ''. */
  countText: string;
  dotColor: string;
  textColor: string;
}

export interface AugGroupView {
  /** Fold key: section title + group name. */
  key: string;
  name: string;
  open: boolean;
  tally: string;
  rows: AugRowView[];
}

export interface AugSectionView {
  title: string;
  tally: string;
  groups: AugGroupView[];
}

const folded = new Set<string>();

/** Fold state for the session: true while the group is folded shut. */
export function isAugGroupFolded(key: string): boolean { return folded.has(key); }

/** Fold or unfold one group; returns true when it is now folded. */
export function toggleAugGroup(key: string): boolean {
  if (folded.has(key)) { folded.delete(key); return false; }
  folded.add(key);
  return true;
}

/** Test hook: every group back to expanded. */
export function resetAugFolds(): void { folded.clear(); }

export function augGroupKey(group: AugGroup): string { return `${SECTION_TITLES[group.kind]}${group.name}`; }

export function augCountText(have: number, max: number): string {
  if (max > 1) return `${have}/${max}`;
  if (max === 0) return have > 0 ? `x${have}` : '';
  return '';
}

function rowView(entry: AugEntry, prop: AugPropReader): AugRowView {
  const have = prop(entry.id) ?? 0;
  const owned = have > 0;
  return {
    id: entry.id,
    name: entry.name,
    have,
    owned,
    countText: augCountText(have, entry.max),
    dotColor: owned ? AUG_COLORS.dotOwned : AUG_COLORS.dotUnowned,
    textColor: owned ? AUG_COLORS.textOwned : AUG_COLORS.textUnowned,
  };
}

/** The two sections (Experience, then Luminance) with their groups and rows. */
export function buildAugSections(prop: AugPropReader): AugSectionView[] {
  const sections: AugSectionView[] = [];
  for (const kind of ['xp', 'lum'] as const) {
    let got = 0;
    let total = 0;
    const groups: AugGroupView[] = [];
    for (const g of AUG_GROUPS) {
      if (g.kind !== kind) continue;
      const rows = g.items.map((e) => rowView(e, prop));
      const have = rows.filter((r) => r.owned).length;
      got += have;
      total += rows.length;
      const key = augGroupKey(g);
      groups.push({ key, name: g.name, open: !isAugGroupFolded(key), tally: `${have}/${rows.length}`, rows });
    }
    sections.push({ title: SECTION_TITLES[kind], tally: `${got} of ${total}`, groups });
  }
  return sections;
}

export function findAugEntry(id: number): AugEntry | undefined {
  for (const g of AUG_GROUPS) for (const e of g.items) if (e.id === id) return e;
  return undefined;
}

export function augStatus(have: number, max: number): string {
  const owned = have > 0;
  if (max === 0) return owned ? `Earned ${have} ${have === 1 ? 'time' : 'times'} (no cap)` : 'Not earned (no cap)';
  if (max > 1) return owned ? `Earned ${have} of ${max}` : `Not earned (0 of ${max})`;
  return owned ? 'Earned' : 'Not earned';
}

export interface AugTooltipNpc { name: string; note: string; where: string }

export interface AugTooltipView {
  name: string;
  owned: boolean;
  dotColor: string;
  status: string;
  statusColor: string;
  desc: string;
  /** The retail Character Information line(s) for an owned luminance or gem augmentation. */
  retailLines: string[];
  cost: string | null;
  npcs: AugTooltipNpc[];
}

function npcWhere(n: AugNpc): string {
  return n.coords ? `${n.town} \u00b7 ${n.approx ? 'about ' : ''}${n.coords}` : n.town;
}

/** The tooltip for one row. `retailLines` is what the retail report says about it (shown only when owned). */
export function buildAugTooltip(entry: AugEntry, have: number, retailLines: readonly string[]): AugTooltipView {
  const owned = have > 0;
  return {
    name: entry.name,
    owned,
    dotColor: owned ? AUG_COLORS.dotOwned : AUG_COLORS.dotUnowned,
    status: augStatus(have, entry.max),
    statusColor: owned ? AUG_COLORS.dotOwned : AUG_COLORS.dim,
    desc: entry.desc,
    retailLines: owned ? [...retailLines] : [],
    cost: entry.cost,
    npcs: entry.npcs.map((n) => ({ name: n.name, note: n.note, where: npcWhere(n) })),
  };
}
