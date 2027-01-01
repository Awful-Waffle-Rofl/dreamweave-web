/**
 * Guides & news under the character list (design: SelectNew.html, SelectVeteran.html). An account whose best character
 * is below level 20 gets "Your next guide" for the selected character until it is hidden; every other account gets one
 * line for a new patch until it is opened or dismissed. With the levels not known, neither.
 *
 * While a download runs, an account whose best level is 1 at most gets the Start screen's video in the card's place
 * (startGuide.ts, compact): a new player is signed in before they have seen it there.
 */
import { NEW_PLAYER_BELOW_LEVEL, guideForLevel, videoLength, type GuideList, type GuideVideo } from './contract.js';
import { GUIDES_COPY as C } from './copy.js';
import { createThumbs, type GuideSource } from './guideList.js';
import { createStartGuide, type StartGuide, type StartGuideDeps } from './startGuide.js';
import { cardHidden, hideCard, markPatchSeen, onPatchSeen, patchDate, patchForLine } from './seen.js';

export interface SelectGuidesDeps {
  doc: Document;
  source: GuideSource;
  /** The clip set, for the video beside a download; absent = no video here. */
  clips?: StartGuideDeps['clips'];
  /** "All guides" under the video. */
  openAll?: StartGuideDeps['openAll'];
  /** The panel on its Patch notes tab; `returnFocus` is the line, `onClosed` runs once it has closed. */
  openPatches(returnFocus: HTMLElement, onClosed: () => void): void;
  /** The card or line was closed and took the focus with it. */
  focusList?(): void;
  now?: () => Date;
}
export interface SelectLevels {
  /** The selected character's level. */
  level: number | null;
  /** The account's highest level; null = no summaries. */
  best: number | null;
  /** Every playable character's level is known. */
  allKnown: boolean;
  /** A mirror download is running. */
  downloading?: boolean;
}
export interface SelectGuides { el: HTMLElement; update(l: SelectLevels): void; dispose(): void }

const CROSS = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M6 6l12 12M18 6L6 18"></path></svg>';
const PLAY = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"></path></svg>';

export function createSelectGuides(d: SelectGuidesDeps): SelectGuides {
  const { doc } = d;
  const thumbs = createThumbs(d.source);
  const el = doc.createElement('div');
  el.className = 'dwfs-guides';
  let list: GuideList | null = d.source.cached();
  let levels: SelectLevels = { level: null, best: null, allKnown: false };
  let key = '';
  let gone = false;
  /** The line's own panel is open: the line stays until it closes, so the focus has somewhere to return to. */
  let opened = false;

  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] => {
    const e = doc.createElement(tag);
    e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const closer = (label: string, onClick: () => void): HTMLButtonElement => {
    const b = make('button', 'dwfs-guides-x');
    b.type = 'button';
    b.setAttribute('aria-label', label);
    b.innerHTML = CROSS;
    b.addEventListener('click', () => { onClick(); render(); d.focusList?.(); });
    return b;
  };

  function card(v: GuideVideo): HTMLElement {
    const img = make('img', '');
    img.alt = '';
    thumbs.into(img, v);
    const shot = make('span', 'dwfs-next-shot');
    shot.append(img, make('span', 'dwfs-next-len', videoLength(v.seconds)));
    const watch = make('span', 'dwfs-next-watch');
    watch.innerHTML = PLAY;
    watch.append(C.watch);
    const words = make('span', 'dwfs-next-words');
    words.append(
      make('span', 'dwfs-next-name', C.levelRange.replace('{min}', String(v.levelMin)).replace('{max}', String(v.levelMax))),
      make('span', 'dwfs-next-sub', v.title), watch);
    const a = make('a', 'dwfs-next-link');
    a.href = v.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.append(shot, words);
    const head = make('div', 'dwfs-next-head');
    head.append(make('span', 'dwfs-next-title', C.nextGuide), closer(C.hideGuides, hideCard));
    const box = make('div', 'dwfs-next');
    box.append(head, a);
    return box;
  }

  function line(v: GuideVideo): HTMLElement {
    const open = make('button', 'dwfs-patch-open', C.patchLine.replace('{date}', patchDate(v.date)));
    open.type = 'button';
    open.addEventListener('click', () => {
      opened = true;
      d.openPatches(open, () => {
        opened = false;
        const held = el.contains(doc.activeElement);
        render();
        if (held && !el.contains(doc.activeElement)) d.focusList?.();
      });
      markPatchSeen(v.id);
    });
    const box = make('div', 'dwfs-patch');
    box.append(make('span', 'dwfs-patch-dot'), open, closer(C.dismiss, () => markPatchSeen(v.id)));
    return box;
  }

  let block: StartGuide | null = null;
  const dropBlock = (): void => { block?.dispose(); block?.el.remove(); block = null; key = ''; };

  /** The video's turn: true when it has the slot, and nothing else goes there. */
  function video(): boolean {
    const wanted = !!d.clips && levels.best !== null && levels.best <= 1 && levels.allKnown && !cardHidden();
    // A video the player started stays after the download, until it ends.
    // With nothing to show (no clip set, no Level 0 video) the normal card has the slot.
    if (block && !cardHidden() && (block.holding() || (wanted && levels.downloading))) return !block.empty;
    if (block) dropBlock();
    if (!wanted || !levels.downloading) return false;
    block = createStartGuide({
      doc, source: d.source, clips: d.clips!, openAll: (link) => d.openAll?.(link),
      compact: true, onClose: () => { hideCard(); render(); d.focusList?.(); },
    });
    const made = block;
    made.onEnded = () => {
      if (levels.downloading) return;
      const held = made.el.contains(doc.activeElement);
      dropBlock();
      render();
      if (held) d.focusList?.();
    };
    made.onEmpty = () => { key = ''; render(); };
    key = '';
    el.replaceChildren(made.el);
    return true;
  }

  function render(): void {
    // The line's own panel is open: nothing here changes under it (a download tick, a re-list).
    if (gone || opened) return;
    if (video()) return;
    let guide: GuideVideo | null = null;
    let patch: GuideVideo | null = null;
    if (list && levels.best !== null) {
      if (levels.best >= NEW_PLAYER_BELOW_LEVEL) patch = patchForLine(list, (d.now ?? (() => new Date()))());
      else if (levels.allKnown && levels.level !== null && !cardHidden()) guide = guideForLevel(list, levels.level);
    }
    const next = JSON.stringify([guide, patch && [patch.id, patch.date]]);
    if (next === key) return;
    key = next;
    el.replaceChildren(...(guide ? [card(guide)] : patch ? [line(patch)] : []));
  }

  // Seen from anywhere (the header's panel, its Patch notes tab): the line goes.
  const unsubscribe = onPatchSeen(() => render());
  void d.source.load().then((loaded) => { list = loaded ?? list; render(); });

  return {
    el,
    update(l) { levels = l; render(); },
    dispose() { gone = true; dropBlock(); unsubscribe(); thumbs.dispose(); },
  };
}
