/**
 * DreamWeave Character Information augmentation list: the one entry GameUI calls (under isDreamWeave()).
 * The retail text drops its luminance and gem lines in this edition (buildCharacterInfoReport's
 * omitAugLines) and this list, appended to the same scrolling viewport, replaces them.
 */
import { gemLines, luminanceLines, type CharacterInfoSource } from '../../../ui/CharacterInfoReport.js';
import { mountAugList, type AugListDeps, type AugListHandle } from './augPanel.js';
import { AUG_GROUPS } from './augTable.js';

export { type AugListHandle } from './augPanel.js';

/** The list belongs to the end-of-retail report only: the 1999 era's text has no augmentation lines at all. */
export function charInfoAugsApply(mode: 'eor' | 'ac1999'): boolean { return mode === 'eor'; }

/** Every PropertyInt id the list shows; the retail text leaves exactly these out in this edition. */
export const AUG_IDS: ReadonlySet<number> = new Set(AUG_GROUPS.flatMap((g) => g.items.map((e) => e.id)));

/**
 * The retail report lines for ONE augmentation property (a luminance aura can give two: base and Seer part),
 * worded by buildCharacterInfoReport's own helpers. [] when the character does not hold it.
 */
export function characterInfoAugLines(s: CharacterInfoSource, id: number): string[] {
  const only: CharacterInfoSource = { ...s, prop: (i) => (i === id ? s.prop(i) : undefined) };
  const out: string[] = [];
  luminanceLines(only, out);
  gemLines(only, out);
  return out;
}

/** True for a PropertyInt id the list shows (its row or count changes with it). */
export function isAugPropertyId(id: number): boolean { return AUG_IDS.has(id); }

export interface CharInfoAugsHost {
  doc: Document;
  source: () => CharacterInfoSource;
  renderText: (text: string, color: string) => HTMLElement;
  measureText: (text: string) => number | null;
  zIndex: string;
  width: number;
  /** World pins hooks (DreamWeave only), passed through to the list. */
  pin?: Pick<AugListDeps, 'pinNpc' | 'isPinnable' | 'viewer'>;
}

/** Build the list and append it to `parent` (the panel's text column). */
export function mountCharInfoAugs(parent: HTMLElement, host: CharInfoAugsHost): AugListHandle {
  const handle = mountAugList({
    doc: host.doc,
    prop: (id) => host.source().prop(id),
    retailLines: (id) => characterInfoAugLines(host.source(), id),
    renderText: host.renderText,
    measureText: host.measureText,
    zIndex: host.zIndex,
    width: host.width,
    ...host.pin,
  });
  parent.appendChild(handle.el);
  return handle;
}
