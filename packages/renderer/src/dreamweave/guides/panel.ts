/**
 * Guides & news: the panel, a modal drawer on the right (design: Panel.html, PanelNews.html). Used by the front door and
 * in the game, so it imports no front-door state and carries its own styles (the door's tokens, scoped to its root).
 * While it is open no keydown reaches the page or the game (webpages/WebPagePanel.ts has the reason for the capture
 * listener); keyup is left alone so a key held when it opened is not left stuck down.
 */
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { guideForLevel, videoLength, type GuideList, type GuideVideo, type SeriesId } from './contract.js';
import { GUIDES_COPY as C } from './copy.js';
import { createThumbs, sharedGuideSource, type GuideSource } from './guideList.js';
import { markPatchSeen, newestPatch, patchDate, patchSeen } from './seen.js';

export const GUIDES_PANEL_ID = 'dw-guides-panel';
export const GUIDES_PANEL_STYLE_ID = 'dw-guides-panel-style';

export interface GuidesPanelOpts {
  /** The character's level, for the "For your level" row; null = not known. */
  level: number | null;
  tab?: SeriesId;
  onClosed?(): void;
  /** Where the list comes from; default: the page's shared source. */
  source?: GuideSource;
  /** Default: the modal tier. The front door passes a higher one. */
  zIndex?: string;
  /** Where focus goes on close; default: whatever had it when the panel opened. */
  returnFocus?: HTMLElement | null;
}

const TABS: ReadonlyArray<readonly [SeriesId, string]> = [['levels', C.tabLevels], ['features', C.tabFeatures], ['patches', C.tabPatches]];

function css(): string {
  const r = `#${GUIDES_PANEL_ID}`;
  return `
${r}{position:fixed;inset:0;background:rgba(5,9,17,.55);color:#edf0f6;font-family:Inter,system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;font-size:16px;line-height:normal;text-align:left}
${r} .dwgp-drawer{position:absolute;top:0;right:0;bottom:0;width:560px;box-sizing:border-box;display:flex;flex-direction:column;background:#101a2c;border-left:1px solid #33496f;box-shadow:-20px 0 50px rgba(0,0,0,.45);outline:none}
@media (max-width:699px){${r} .dwgp-drawer{width:100%;border-left:0}}
${r} .dwgp-head{display:flex;align-items:center;justify-content:space-between;padding:14px 14px 4px 24px}
${r} .dwgp-h{margin:0;font-family:Cinzel,'Trajan Pro',Georgia,serif;font-size:22px;font-weight:600}
${r} .dwgp-x{flex:none;width:44px;height:44px;border:0;border-radius:10px;background:transparent;color:#a7b2c6;display:flex;align-items:center;justify-content:center;padding:0}
${r} .dwgp-tabs{display:flex;flex-wrap:wrap;gap:0 24px;padding:0 24px;border-bottom:1px solid #24365a}
${r} .dwgp-tab{padding:12px 2px;border:0;border-bottom:2px solid transparent;background:transparent;font:inherit;font-size:15px;font-weight:600;color:#b4bfd3}
${r} .dwgp-tab[aria-selected="true"]{color:#ffe3a8;border-bottom-color:#e3b660}
${r} .dwgp-body{flex:1;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:4px;padding:16px;scrollbar-width:thin;scrollbar-color:#33496f transparent}
${r} .dwgp-row{flex:none;display:flex;gap:14px;align-items:center;padding:8px;border-radius:12px;border:1px solid transparent;text-decoration:none;color:#edf0f6}
${r} a.dwgp-row:hover{border-color:#33496f;text-decoration:none}
${r} a.dwgp-row[data-yours="1"]{background:#2a2512;border-color:#e3b660}
${r} .dwgp-thumb{flex:none;width:96px;height:54px;border-radius:6px;object-fit:cover;background:#0c1526}
${r} .dwgp-thumb:not([src]){visibility:hidden}
${r} .dwgp-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
${r} .dwgp-name{font-size:15px;font-weight:600;color:#edf0f6;overflow-wrap:anywhere}
${r} .dwgp-sub{font-size:13px;line-height:1.4;color:#b4bfd3}
${r} .dwgp-yours{font-size:13px;font-weight:600;color:#f2cd7f}
${r} .dwgp-len{flex:none;font-size:13px;color:#b4bfd3}
${r} .dwgp-patch{flex:none;display:flex;gap:16px;padding:14px 8px;border-bottom:1px solid #1d2c48}
${r} .dwgp-patch .dwgp-thumb{width:144px;height:81px;border-radius:8px}
${r} .dwgp-patch .dwgp-text{gap:6px}
${r} .dwgp-date{display:flex;align-items:center;gap:10px;font-size:13px;color:#b4bfd3}
${r} .dwgp-new{padding:2px 8px;border-radius:999px;background:#e3b660;color:#1a1408;font-size:12px;font-weight:700}
${r} .dwgp-patch .dwgp-name{font-size:16px;line-height:1.35}
${r} .dwgp-links{display:flex;gap:20px;font-size:14px;font-weight:600}
${r} .dwgp-line{margin:0;padding:8px;font-size:14px;color:#b4bfd3}
${r} .dwgp-foot{display:flex;flex-wrap:wrap;gap:20px;padding:16px 24px;border-top:1px solid #24365a;font-size:14px}
${r} a{color:#f2cd7f;text-decoration:none}
${r} .dwgp-links a:hover,${r} .dwgp-foot a:hover{color:#ffe3a8;text-decoration:underline;text-underline-offset:4px}
${r} a:focus-visible,${r} button:focus-visible{outline:2px solid #f2cd7f;outline-offset:2px}
/* The engine's window-wide cursor (ui/GlobalCursor.ts) is "html * {cursor: ... !important}"; a hand over the controls wins by specificity. */
html ${r} a[href],html ${r} a[href] *,html ${r} button{cursor:pointer!important}
`;
}

let closeCurrent: (() => void) | null = null;

/** Closes the open panel, if any, and releases its key listener. */
export function closeGuidesPanel(): void { closeCurrent?.(); }

export function openGuidesPanel(doc: Document, host: HTMLElement, opts: GuidesPanelOpts): { close(): void } {
  closeCurrent?.();
  const opener = opts.returnFocus ?? (doc.activeElement as HTMLElement | null);
  const source = opts.source ?? sharedGuideSource();
  const thumbs = createThumbs(source);
  if (!doc.getElementById(GUIDES_PANEL_STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = GUIDES_PANEL_STYLE_ID;
    style.textContent = css();
    (doc.head ?? doc.body).appendChild(style);
  }

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, ...children: (Node | string | null)[]): HTMLElementTagNameMap[K] => {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    for (const c of children) if (c !== null) e.append(c);
    return e;
  };
  const link = (cls: string, href: string, ...children: (Node | string | null)[]): HTMLAnchorElement => {
    const a = el('a', cls, ...children);
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    return a;
  };

  const root = el('div', '');
  root.id = GUIDES_PANEL_ID;
  root.style.zIndex = opts.zIndex ?? zLayer(ZLayer.MODAL_CONTENT);
  const drawer = el('aside', 'dwgp-drawer');
  drawer.setAttribute('role', 'dialog');
  drawer.setAttribute('aria-modal', 'true');
  drawer.setAttribute('aria-labelledby', `${GUIDES_PANEL_ID}-h`);
  drawer.tabIndex = -1;

  const title = el('h2', 'dwgp-h', C.title);
  title.id = `${GUIDES_PANEL_ID}-h`;
  const x = el('button', 'dwgp-x');
  x.type = 'button';
  x.setAttribute('aria-label', C.close);
  x.innerHTML = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M6 6l12 12M18 6L6 18"></path></svg>';

  const tablist = el('div', 'dwgp-tabs');
  tablist.setAttribute('role', 'tablist');
  tablist.setAttribute('aria-label', C.title);
  const body = el('div', 'dwgp-body');
  body.id = `${GUIDES_PANEL_ID}-body`;
  body.setAttribute('role', 'tabpanel');
  const tabs = TABS.map(([id, label]) => {
    const b = el('button', 'dwgp-tab', label);
    b.type = 'button';
    b.id = `${GUIDES_PANEL_ID}-tab-${id}`;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-controls', body.id);
    b.addEventListener('click', () => select(id));
    tablist.append(b);
    return { id, button: b };
  });

  const foot = el('div', 'dwgp-foot',
    link('', C.youtubeHref, C.youtube), link('', C.wikiHref, C.wiki), link('', C.discordHref, C.discord));
  drawer.append(el('div', 'dwgp-head', title, x), tablist, body, foot);
  root.append(drawer);

  let list: GuideList | null = source.cached();
  let settled = false;
  let tab: SeriesId = opts.tab ?? 'levels';
  let open = true;
  /** The patch that was unseen when this panel first showed the tab: its "New" stays for as long as the panel is open. */
  let freshPatch: string | null = null;

  const thumb = (video: GuideVideo): HTMLImageElement => {
    const img = el('img', 'dwgp-thumb');
    img.alt = '';
    thumbs.into(img, video);
    return img;
  };

  const guideRow = (v: GuideVideo, yours: boolean): HTMLElement => {
    const leveled = tab === 'levels' && v.levelMin !== null && v.levelMax !== null;
    const name = leveled
      ? (v.levelMin === v.levelMax ? C.level.replace('{n}', String(v.levelMin)) : C.levelRange.replace('{min}', String(v.levelMin)).replace('{max}', String(v.levelMax)))
      : v.title;
    const words = el('span', 'dwgp-text', el('span', 'dwgp-name', name), leveled ? el('span', 'dwgp-sub', v.title) : null, yours ? el('span', 'dwgp-yours', C.forYourLevel) : null);
    const a = link('dwgp-row', v.url, thumb(v), words, el('span', 'dwgp-len', videoLength(v.seconds)));
    if (yours) a.dataset.yours = '1';
    return a;
  };

  const patchRow = (v: GuideVideo): HTMLElement => {
    const badge = v.id === freshPatch ? el('span', 'dwgp-new', C.newBadge) : null;
    const links = el('span', 'dwgp-links', v.read ? link('', v.read, C.read) : null, link('', v.url, C.watchLength.replace('{length}', videoLength(v.seconds))));
    return el('div', 'dwgp-patch', thumb(v), el('div', 'dwgp-text', el('span', 'dwgp-date', patchDate(v.date), badge), el('span', 'dwgp-name', v.title), links));
  };

  function render(): void {
    for (const t of tabs) {
      const on = t.id === tab;
      t.button.setAttribute('aria-selected', String(on));
      t.button.tabIndex = on ? 0 : -1;
    }
    body.setAttribute('aria-labelledby', `${GUIDES_PANEL_ID}-tab-${tab}`);
    if (!list) {
      body.replaceChildren(el('p', 'dwgp-line', settled ? C.unavailable : C.loading));
      return;
    }
    const videos = list.series.find((s) => s.id === tab)?.videos ?? [];
    if (tab === 'patches') {
      const newest = newestPatch(list);
      if (newest) {
        if (!patchSeen(newest.id)) freshPatch = newest.id;
        markPatchSeen(newest.id);
      }
      body.replaceChildren(...videos.map(patchRow));
      return;
    }
    const yours = tab === 'levels' && opts.level !== null ? guideForLevel(list, opts.level) : null;
    const ordered = tab === 'levels' ? [...videos].sort((a, b) => (a.levelMin ?? Infinity) - (b.levelMin ?? Infinity)) : videos;
    body.replaceChildren(...ordered.map((v) => guideRow(v, v === yours)));
  }

  function select(id: SeriesId): void {
    if (id === tab) return;
    tab = id;
    body.scrollTop = 0;
    render();
  }

  const focusables = (): HTMLElement[] => [...drawer.querySelectorAll<HTMLElement>('button, a[href]')].filter((e) => e.tabIndex !== -1);

  const onKey = (e: Event): void => {
    const k = e as KeyboardEvent;
    e.stopPropagation();
    if (k.key === 'Escape') { k.preventDefault(); close(); return; }
    const active = doc.activeElement as HTMLElement | null;
    if (k.key === 'Tab') {
      const items = focusables();
      const at = active ? items.indexOf(active) : -1;
      const to = k.shiftKey ? (at <= 0 ? items.length - 1 : -1) : (at < 0 || at === items.length - 1 ? 0 : -1);
      if (to >= 0) { k.preventDefault(); items[to]?.focus(); }
      return;
    }
    const at = tabs.findIndex((t) => t.button === active);
    if (at < 0 || k.altKey || k.ctrlKey || k.metaKey) return;
    let to = -1;
    if (k.key === 'ArrowRight') to = (at + 1) % tabs.length;
    else if (k.key === 'ArrowLeft') to = (at + tabs.length - 1) % tabs.length;
    else if (k.key === 'Home') to = 0;
    else if (k.key === 'End') to = tabs.length - 1;
    if (to < 0) return;
    k.preventDefault();
    select(tabs[to].id);
    tabs[to].button.focus();
  };

  function close(): void {
    if (!open) return;
    open = false;
    doc.removeEventListener('keydown', onKey, true);
    root.remove();
    thumbs.dispose();
    if (closeCurrent === close) closeCurrent = null;
    try { if (opener && opener.isConnected) opener.focus(); } catch { /* detached */ }
    opts.onClosed?.();
  }

  x.addEventListener('click', close);
  root.addEventListener('click', (e) => { if (e.target === root) close(); });
  // Presses and clicks end here, so nothing under the panel acts on them. Releases are not stopped (a panel drag ends on
  // a document mouseup).
  for (const type of ['mousedown', 'pointerdown', 'click', 'dblclick', 'wheel'] as const) root.addEventListener(type, (e) => e.stopPropagation());
  root.addEventListener('contextmenu', (e) => e.stopPropagation());
  doc.addEventListener('keydown', onKey, true);
  host.appendChild(root);
  closeCurrent = close;
  render();
  drawer.focus(); // the drawer, not a button: Space on a focused button would press it on keyup
  void source.load().then((loaded) => {
    if (!open) return;
    settled = true;
    // The same list again (the cached one, unchanged) must not redraw under the player's focus and scroll.
    if (loaded && JSON.stringify(loaded) === JSON.stringify(list)) return;
    list = loaded ?? list;
    render();
  });
  return { close };
}
