/**
 * DreamWeave spellbook: a windowed (virtualized) spell list. A filter click, a
 * search keystroke or any panel rebuild builds only the rows near the visible
 * area, so its cost is O(visible rows) instead of O(known spells).
 *
 * GameUI uses this only under isDreamWeave(); the non-DreamWeave editions keep
 * the eager row loop. The row element itself is still built by GameUI's one
 * `buildRow` closure, so there is a single copy of the row code.
 */

/**
 * The slice of rows to render: `first` is the first index (inclusive) and
 * `last` is one past the final index (exclusive), so the rows are
 * `[first, last)`. Both are clamped to [0, count], and `first <= last`. The
 * visible span `[scrollTop, scrollTop + viewportH)` is widened by `overscan`
 * rows on each side.
 */
export function spellbookRowWindow(
  scrollTop: number, viewportH: number, rowH: number, count: number, overscan: number,
): { first: number; last: number } {
  if (!(count > 0) || !(rowH > 0)) return { first: 0, last: 0 };
  const top = Math.max(0, scrollTop || 0);
  const h = Math.max(0, viewportH || 0);
  const clamp = (n: number): number => Math.min(count, Math.max(0, n));
  const first = clamp(Math.floor(top / rowH) - overscan);
  const last = clamp(Math.ceil((top + h) / rowH) + overscan);
  return { first, last: Math.max(first, last) };
}

export interface SpellbookVirtualItem { id: number }

export interface SpellbookVirtualListOptions<T extends SpellbookVirtualItem> {
  /** The scrolling element (overflow: auto). */
  list: HTMLElement;
  rowH: number;
  /** The viewport height now; use `list.clientHeight || <known height>` so a layout-less DOM still renders a first screen. */
  viewportH: () => number;
  overscan: number;
  /** Build one row (its listeners and content); null when it cannot be built. The controller positions it. */
  buildRow: (item: T) => HTMLElement | null;
}

export interface SpellbookVirtualList<T extends SpellbookVirtualItem> {
  /** Replace the items (already filtered and ordered) and render the window. */
  setItems(items: readonly T[]): void;
  /** Render exactly the rows in the current window, reusing built rows by spell id. */
  refresh(): void;
  /** Index of the spell in the current items, or -1. */
  indexOf(spellId: number): number;
  /** ListBox::ScrollToView on the spell: the minimal scroll that shows its row. False when it is not in the items. */
  scrollToShow(spellId: number): boolean;
}

export function createSpellbookVirtualList<T extends SpellbookVirtualItem>(
  opts: SpellbookVirtualListOptions<T>,
): SpellbookVirtualList<T> {
  const { list, rowH, overscan } = opts;
  const doc = list.ownerDocument;
  const sizer = doc.createElement('div');
  Object.assign(sizer.style, { position: 'relative', width: '100%', height: '0px' });
  list.appendChild(sizer);

  let items: readonly T[] = [];
  let index = new Map<number, number>();
  const rendered = new Map<number, HTMLElement>();
  let shown = { first: -1, last: -1 };
  let dirty = true;

  const refresh = (): void => {
    const win = spellbookRowWindow(list.scrollTop, opts.viewportH(), rowH, items.length, overscan);
    if (!dirty && win.first === shown.first && win.last === shown.last) return;
    dirty = false;
    shown = win;
    const want = new Set<number>();
    for (let i = win.first; i < win.last; i++) want.add(items[i].id);
    for (const [id, el] of rendered) {
      if (!want.has(id)) { el.remove(); rendered.delete(id); }
    }
    let cursor: ChildNode | null = sizer.firstChild;
    for (let i = win.first; i < win.last; i++) {
      const item = items[i];
      let el = rendered.get(item.id);
      if (!el) {
        const built = opts.buildRow(item);
        if (!built) continue;
        el = built;
        rendered.set(item.id, el);
      }
      Object.assign(el.style, { position: 'absolute', left: '0', top: `${i * rowH}px` });
      if (el === cursor) cursor = cursor.nextSibling;
      else sizer.insertBefore(el, cursor);
    }
  };

  list.addEventListener('scroll', refresh);

  return {
    setItems(next) {
      items = next;
      index = new Map();
      next.forEach((it, i) => index.set(it.id, i));
      sizer.style.height = `${next.length * rowH}px`;
      dirty = true;
      refresh();
    },
    refresh,
    indexOf: (spellId) => index.get(spellId) ?? -1,
    scrollToShow(spellId) {
      const i = index.get(spellId);
      if (i === undefined) return false;
      const top = i * rowH;
      const bottom = top + rowH;
      const view = opts.viewportH();
      if (top < list.scrollTop) list.scrollTop = top;
      else if (bottom > list.scrollTop + view) list.scrollTop = bottom - view;
      refresh();
      return true;
    },
  };
}
