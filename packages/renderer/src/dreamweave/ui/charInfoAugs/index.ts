/**
 * DreamWeave Character Information augmentation list: the one entry GameUI calls (under isDreamWeave()).
 * The retail text drops its luminance and gem lines in this edition (buildCharacterInfoReport's
 * omitAugLines) and this list, appended to the same scrolling viewport, replaces them.
 */
import { characterInfoAugLines, type CharacterInfoSource } from '../../../ui/CharacterInfoReport.js';
import { mountAugList, type AugListHandle } from './augPanel.js';
import { AUG_GROUPS } from './augTable.js';

export { type AugListHandle } from './augPanel.js';

/** The list belongs to the end-of-retail report only: the 1999 era's text has no augmentation lines at all. */
export function charInfoAugsApply(mode: 'eor' | 'ac1999'): boolean { return mode === 'eor'; }

const AUG_IDS: ReadonlySet<number> = new Set(AUG_GROUPS.flatMap((g) => g.items.map((e) => e.id)));

/** True for a PropertyInt id the list shows (its row or count changes with it). */
export function isAugPropertyId(id: number): boolean { return AUG_IDS.has(id); }

export interface CharInfoAugsHost {
  doc: Document;
  source: () => CharacterInfoSource;
  renderText: (text: string, color: string) => HTMLElement;
  measureText: (text: string) => number | null;
  zIndex: string;
  width: number;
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
  });
  parent.appendChild(handle.el);
  return handle;
}
