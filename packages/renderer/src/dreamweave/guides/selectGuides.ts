/**
 * Guides & news under the character list (design: SelectNew.html, SelectVeteran.html). An account whose best character
 * is below level 20 gets "Your next guide" for the selected character until it is hidden; every other account gets one
 * line for a new patch until it is opened or dismissed. With the levels not known, neither.
 */
import { NEW_PLAYER_BELOW_LEVEL, guideForLevel, videoLength, type GuideList, type GuideVideo } from './contract.js';
import { GUIDES_COPY as C } from './copy.js';
import { createThumbs, type GuideSource } from './guideList.js';
import { cardHidden, hideCard, markPatchSeen, onPatchSeen, patchDate, patchForLine } from './seen.js';

export interface SelectGuidesDeps {
  doc: Document;
  source: GuideSource;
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

  function render(): void {
    if (gone) return;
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
  const unsubscribe = onPatchSeen(() => { if (!opened) render(); });
  void d.source.load().then((loaded) => { list = loaded ?? list; render(); });

  return {
    el,
    update(l) { levels = l; render(); },
    dispose() { gone = true; unsubscribe(); thumbs.dispose(); },
  };
}
