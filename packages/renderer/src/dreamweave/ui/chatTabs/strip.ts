/**
 * Chat tabs - the DOM tab strip (DreamWeave only, behind CHAT_TABS_ENABLED).
 *
 * Mounted by GameUI inside #hud-chat, ABOVE the main chat window frame
 * (top: -CHAT_TAB_STRIP_HEIGHT). Labels are drawn by the caller's bitmap-font
 * renderer (`renderLabel`, GameUI.renderACText) so they match the rest of the
 * HUD. The strip holds no tab state: GameUI owns the model state and hands the
 * strip a `getEntries` snapshot. Redraws are coalesced - any number of
 * `markDirty()` calls inside one animation frame cost one `flush`, and a label
 * canvas is only re-drawn when its text or colour changed.
 */
import {
  tabDisplayName, tabLabel, unseenCount,
  type ChatTabId, type ChatTabLabel, type ChatTabsState,
} from './model.js';

/** Height of the strip (HUD design px). The main chat window may not be moved above it. */
export const CHAT_TAB_STRIP_HEIGHT = 18;

/** Widest one tab label may draw (HUD design px); a longer name is cut with "..." and its full text goes in the tooltip. */
export const CHAT_TAB_LABEL_MAX_WIDTH = 88;
/** Narrowest the labels are cut to when the strip still does not fit the window. */
const CHAT_TAB_LABEL_MIN_WIDTH = 20;
const TAB_PADDING = 8;
const TAB_PADDING_MIN = 2;
/** Left plus right border of a tab, the gap between tabs, the unseen dot with its gap, a tab's minimum width. */
const TAB_BORDER_PX = 2;
const TAB_GAP_PX = 1;
const TAB_DOT_PX = 7;
const TAB_MIN_WIDTH = 22;

export interface ChatTabStripEntry {
  id: ChatTabId;
  /** The tab's display name and the count suffix (" (5)", or "") that make up `label.text`. */
  name: string;
  suffix: string;
  label: ChatTabLabel;
  active: boolean;
  /** Retail window title, shown as the browser tooltip. */
  tooltip: string;
}

export interface ChatTabStripColors {
  normal: string;
  active: string;
  unseen: string;
}

export interface ChatTabStripOptions {
  doc: Document;
  /** Draws one label with the game's bitmap font (falls back to a span without the font). */
  renderLabel: (text: string, color: string) => HTMLElement;
  /** Snapshot of the docked tabs, in strip order; read once per flush. */
  getEntries: () => readonly ChatTabStripEntry[];
  /** Schedules `cb` for the next animation frame. */
  requestFrame: (cb: () => void) => void;
  /** Left click on a tab. */
  onSelect: (id: ChatTabId) => void;
  /** Right click on a tab; the browser menu is always suppressed. */
  onContextMenu?: (id: ChatTabId, clientX: number, clientY: number) => void;
  /** Drawn width of a label text (HUD design px). With `availableWidth` it keeps the strip inside the chat window. */
  measureText?: (text: string) => number;
  /** Width the strip may use: the chat window's width. */
  availableWidth?: () => number;
  colors: ChatTabStripColors;
}

export interface ChatTabStrip {
  readonly el: HTMLElement;
  /** Frames flushed so far (test hook). */
  readonly flushCount: number;
  /** Label canvases drawn so far (test hook). */
  readonly labelDrawCount: number;
  /** Request a redraw; any number of calls before the next frame cost one flush. */
  markDirty(): void;
  /** Redraw now (a click, the first build) and cancel the pending frame's work. */
  flushNow(): void;
  dispose(): void;
}

/** Strip entries for the docked tabs of `state`; `tooltipFor` supplies each retail title. */
export function buildChatTabStripEntries(
  state: ChatTabsState,
  tooltipFor: (id: ChatTabId) => string,
): ChatTabStripEntry[] {
  const out: ChatTabStripEntry[] = [];
  for (const tab of state.tabs) {
    if (tab.poppedOut) continue;
    const active = tab.id === state.activeTab;
    const name = tabDisplayName(tab);
    const label = tabLabel(name, unseenCount(state, tab.id), active);
    out.push({
      id: tab.id,
      name,
      suffix: label.text.slice(name.length),
      label,
      active,
      tooltip: tooltipFor(tab.id),
    });
  }
  return out;
}

export interface ChatTabFit {
  /** What each tab draws, in entry order (a long name cut with "..."). */
  texts: string[];
  /** Whether each text is shorter than the full label. */
  cut: boolean[];
  /** Left and right padding of every tab. */
  padding: number;
}

/**
 * Fit the tab labels to `available` px: every label is capped at CHAT_TAB_LABEL_MAX_WIDTH (the name is cut with
 * "...", the count suffix is kept); when the strip is still wider than the window the padding shrinks, then the cap.
 * Pure: `measure` is the drawn width of a text.
 */
export function fitChatTabLabels(
  items: ReadonlyArray<{ name: string; suffix: string; hasUnseen: boolean }>,
  measure: (text: string) => number,
  available: number,
): ChatTabFit {
  const cutTo = (it: { name: string; suffix: string }, cap: number): string => {
    const full = it.name + it.suffix;
    if (measure(full) <= cap) return full;
    for (let k = it.name.length - 1; k >= 1; k--) {
      const cand = `${it.name.slice(0, k).trimEnd()}...${it.suffix}`;
      if (measure(cand) <= cap) return cand;
    }
    return `${it.name.slice(0, 1)}...${it.suffix}`;
  };
  const widthOf = (texts: string[], pad: number): number => {
    let total = Math.max(0, items.length - 1) * TAB_GAP_PX;
    for (let i = 0; i < items.length; i++) {
      total += Math.max(TAB_MIN_WIDTH, measure(texts[i]) + 2 * pad + TAB_BORDER_PX + (items[i].hasUnseen ? TAB_DOT_PX : 0));
    }
    return total;
  };
  const result = (cap: number, pad: number): ChatTabFit => {
    const texts = items.map((it) => cutTo(it, cap));
    return { texts, cut: texts.map((t, i) => t !== items[i].name + items[i].suffix), padding: pad };
  };
  let cap = CHAT_TAB_LABEL_MAX_WIDTH;
  let fit = result(cap, TAB_PADDING);
  if (!(available > 0)) return fit;
  for (;;) {
    // The cut texts depend on the cap only: compute them once per cap, then try the paddings, widest to
    // narrowest; a narrower cap comes next, at the minimum padding.
    const atCap = cap === CHAT_TAB_LABEL_MAX_WIDTH ? fit : result(cap, TAB_PADDING);
    for (let pad = TAB_PADDING; pad >= TAB_PADDING_MIN; pad--) {
      fit = { texts: atCap.texts, cut: atCap.cut, padding: pad };
      if (widthOf(fit.texts, pad) <= available) return fit;
    }
    if (cap <= CHAT_TAB_LABEL_MIN_WIDTH) return fit;
    cap = Math.max(CHAT_TAB_LABEL_MIN_WIDTH, cap - 4);
  }
}

interface TabView {
  root: HTMLElement;
  labelHost: HTMLElement;
  dot: HTMLElement;
  /** `text|color` of the drawn label; '' = none yet. */
  drawn: string;
  active: boolean | null;
  hasUnseen: boolean | null;
  tooltip: string | null;
  padding: number;
}

const TAB_BORDER = '#6b5330';
const TAB_BG = 'linear-gradient(#4a3a22, #2b2112)';
const TAB_BG_HOVER = 'linear-gradient(#5a4728, #34281a)';
/** The active tab shares the log's backing colour so it reads as one piece with it. */
const TAB_BG_ACTIVE = '#1c160d';
const DOT_COLOR = '#e8c87a';

export function createChatTabStrip(opts: ChatTabStripOptions): ChatTabStrip {
  const { doc } = opts;
  const el = doc.createElement('div');
  el.id = 'chat-tab-strip';
  el.dataset.chatTabStrip = '1';
  Object.assign(el.style, {
    position: 'absolute', top: `${-CHAT_TAB_STRIP_HEIGHT}px`, left: '0',
    height: `${CHAT_TAB_STRIP_HEIGHT}px`, display: 'flex', alignItems: 'flex-end', gap: `${TAB_GAP_PX}px`,
    pointerEvents: 'none', userSelect: 'none',
    // Never wider than the chat window: the fit below keeps the tabs inside, this clips whatever still would not
    // (overflow-x only: the active tab overlaps the strip's bottom edge by one px).
    maxWidth: '100%', overflowX: 'clip',
  } as Partial<CSSStyleDeclaration>);

  const views = new Map<ChatTabId, TabView>();
  let dirty = false;
  let framePending = false;
  let disposed = false;
  let flushCount = 0;
  let labelDrawCount = 0;

  const makeView = (id: ChatTabId): TabView => {
    const root = doc.createElement('div');
    root.dataset.chatTab = String(id);
    Object.assign(root.style, {
      position: 'relative', display: 'flex', alignItems: 'center', gap: '3px', boxSizing: 'border-box',
      padding: `0 ${TAB_PADDING}px`, minWidth: `${TAB_MIN_WIDTH}px`, flex: 'none', cursor: 'pointer', pointerEvents: 'auto',
      border: `1px solid ${TAB_BORDER}`, borderBottom: 'none', borderRadius: '3px 3px 0 0',
    } as Partial<CSSStyleDeclaration>);
    const labelHost = doc.createElement('span');
    labelHost.style.display = 'block';
    const dot = doc.createElement('span');
    dot.dataset.chatTabDot = '1';
    Object.assign(dot.style, {
      display: 'none', width: '4px', height: '4px', borderRadius: '50%',
      background: DOT_COLOR, flex: 'none',
    } as Partial<CSSStyleDeclaration>);
    root.appendChild(labelHost);
    root.appendChild(dot);
    root.addEventListener('click', (e) => { e.stopPropagation(); opts.onSelect(id); });
    // preventDefault keeps the chat entry's focus: a click on a tab must not blur what the player is typing.
    root.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
    root.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      opts.onContextMenu?.(id, e.clientX, e.clientY);
    });
    root.addEventListener('mouseenter', () => { if (!views.get(id)?.active) root.style.background = TAB_BG_HOVER; });
    root.addEventListener('mouseleave', () => { if (!views.get(id)?.active) root.style.background = TAB_BG; });
    return { root, labelHost, dot, drawn: '', active: null, hasUnseen: null, tooltip: null, padding: TAB_PADDING };
  };

  const flush = (): void => {
    dirty = false;
    if (disposed) return;
    flushCount++;
    const entries = opts.getEntries();
    const fit = fitChatTabLabels(entries.map((e) => ({ name: e.name, suffix: e.suffix, hasUnseen: e.label.hasUnseen })), opts.measureText ?? ((t) => t.length * 6), opts.availableWidth?.() ?? 0);
    const keep = new Set<ChatTabId>();
    let prev: HTMLElement | null = null;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      keep.add(entry.id);
      let view = views.get(entry.id);
      if (!view) { view = makeView(entry.id); views.set(entry.id, view); }
      // Strip order = entry order.
      if (view.root.parentElement !== el || (prev ? view.root.previousElementSibling !== prev : el.firstElementChild !== view.root)) {
        if (prev) prev.after(view.root);
        else el.insertBefore(view.root, el.firstChild);
      }
      prev = view.root;

      const color = entry.active ? opts.colors.active : entry.label.hasUnseen ? opts.colors.unseen : opts.colors.normal;
      const shown = fit.texts[i];
      const key = `${shown}|${color}`;
      if (view.drawn !== key) {
        view.drawn = key;
        labelDrawCount++;
        view.labelHost.replaceChildren(opts.renderLabel(shown, color));
      }
      view.root.dataset.chatTabLabel = entry.label.text;
      view.root.dataset.chatTabShown = shown;
      if (view.padding !== fit.padding) {
        view.padding = fit.padding;
        view.root.style.padding = `0 ${fit.padding}px`;
      }
      if (view.active !== entry.active) {
        view.active = entry.active;
        const s = view.root.style;
        s.height = entry.active ? `${CHAT_TAB_STRIP_HEIGHT}px` : `${CHAT_TAB_STRIP_HEIGHT - 3}px`;
        s.background = entry.active ? TAB_BG_ACTIVE : TAB_BG;
        s.zIndex = entry.active ? '1' : '0';
        // The active tab overlaps the strip's bottom edge by one px: merged into the log.
        s.marginBottom = entry.active ? '-1px' : '0';
        view.root.dataset.chatTabActive = entry.active ? '1' : '0';
      }
      if (view.hasUnseen !== entry.label.hasUnseen) {
        view.hasUnseen = entry.label.hasUnseen;
        view.dot.style.display = entry.label.hasUnseen ? 'block' : 'none';
      }
      // A cut label carries its full text in the tooltip.
      const tip = fit.cut[i] ? `${entry.label.text} (${entry.tooltip})` : entry.tooltip;
      if (view.tooltip !== tip) {
        view.tooltip = tip;
        view.root.title = tip;
      }
    }
    for (const [id, view] of [...views]) {
      if (keep.has(id)) continue;
      view.root.remove();
      views.delete(id);
    }
  };

  return {
    el,
    get flushCount() { return flushCount; },
    get labelDrawCount() { return labelDrawCount; },
    markDirty() {
      if (disposed) return;
      dirty = true;
      if (framePending) return;
      framePending = true;
      opts.requestFrame(() => {
        framePending = false;
        if (dirty) flush();
      });
    },
    flushNow() { flush(); },
    dispose() {
      disposed = true;
      el.remove();
      views.clear();
    },
  };
}
