/** DreamWeave spellbook: the windowed spell list keeps the DOM bounded and every behavior intact (happy-dom). */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { installDomGlobals, loadDomWindow, restoreDomGlobals } from './_harness/dom.js';
import { withSpellRowTemplate } from './_harness/spell-row-stub.js';
import { resetEdition, resolveEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { spellbookRowWindow } from '../packages/renderer/src/dreamweave/ui/spellbookVirtualList.js';

describe('spellbookRowWindow', () => {
  it('starts at the top with the first screen plus overscan below', () => {
    expect(spellbookRowWindow(0, 224, 32, 1000, 8)).toEqual({ first: 0, last: 15 });
  });
  it('widens a mid-list span by the overscan on both sides', () => {
    // rows 10..17 visible (scrollTop 320, 7 rows tall = 224px) -> [2, 25)
    expect(spellbookRowWindow(320, 224, 32, 1000, 8)).toEqual({ first: 2, last: 25 });
  });
  it('clamps at the end of the list', () => {
    expect(spellbookRowWindow(31776, 224, 32, 1000, 8)).toEqual({ first: 985, last: 1000 });
    expect(spellbookRowWindow(999999, 224, 32, 1000, 8)).toEqual({ first: 1000, last: 1000 });
  });
  it('is empty for an empty list and tolerates junk input', () => {
    expect(spellbookRowWindow(0, 224, 32, 0, 8)).toEqual({ first: 0, last: 0 });
    expect(spellbookRowWindow(-50, 224, 32, 5, 8)).toEqual({ first: 0, last: 5 });
    expect(spellbookRowWindow(NaN, NaN, 32, 5, 8)).toEqual({ first: 0, last: 5 });
  });
  it('never exceeds the visible rows plus two overscans (plus a partial row at each edge)', () => {
    for (const top of [0, 17, 320, 5555, 63000]) {
      const w = spellbookRowWindow(top, 224, 32, 2000, 8);
      expect(w.last - w.first).toBeLessThanOrEqual(Math.ceil(224 / 32) + 1 + 16);
    }
  });
});

describe('GameUI spellbook virtual list (real renderMagicPanel, stub layout, 2000 spells)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let domWindow: any;
  const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'requestAnimationFrame'] as const;
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let GameUICtor: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  let events: string[] = [];

  beforeAll(async () => {
    domWindow = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    GameUICtor = (await import('../packages/renderer/src/ui/GameUI.js')).GameUI;
  });
  afterAll(() => {
    resetEdition();
    restoreDomGlobals(DOM_GLOBALS, saved);
  });

  const N = 2000;
  // School cycles 1..5 so a school filter keeps a fraction; ids are 1..N and the name carries the id.
  const BOOK = Array.from({ length: N }, (_, i) => ({
    id: i + 1, name: `Spell ${String(i + 1).padStart(4, '0')}`, school: (i % 5) + 1, level: 1, power: 1, manaCost: 10,
    difficulty: 50, duration: 0, components: [], targetType: 2,
  }));

  function openBook(dreamweave: boolean): void {
    if (dreamweave) setEdition(resolveEdition({ edition: 'dreamweave' }, null)); else resetEdition();
    domWindow.localStorage.clear();
    domWindow.document.body.innerHTML = '';
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    ui = new GameUICtor(container);
    const IDS = [0x100002a8, 0x100002a9, 0x100002aa, 0x100002ab, 0x100002ac];
    ui.layoutRenderer = {
      renderPanel: (_layoutId: number, parent: HTMLElement) => {
        const wrapper = domWindow.document.createElement('div');
        parent.appendChild(wrapper);
        const root = domWindow.document.createElement('div');
        wrapper.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        for (const id of IDS) { const el = domWindow.document.createElement('div'); root.appendChild(el); elements.set(id, el); }
        return { root, elements, setState: () => {}, setText: () => {}, setInteractive: () => {}, setVisible: () => {}, setTexture: () => {}, onClick: () => {}, close: () => { wrapper.remove(); } };
      },
      render: withSpellRowTemplate((_layoutId: number, parent: HTMLElement) => (ui.layoutRenderer.renderPanel(_layoutId, parent))),
    };
    events = [];
    ui.setSpellCallbacks({ onAddSpellFavorite: (id: number, pos: number, bar: number) => events.push(`add ${id} @${pos} bar${bar}`) });
    ui.setSpellData(BOOK);
    if (!ui.magicVisible) ui.toggleMagicPanel();
  }

  const list = (): HTMLElement => (ui.magicPanel as HTMLElement).querySelector<HTMLElement>('[data-scroll-key="spellbook-list"]')!;
  const rows = (): HTMLElement[] => [...(ui.magicPanel as HTMLElement).querySelectorAll<HTMLElement>('[data-spell-id]')];
  const row = (id: number): HTMLElement | undefined => rows().find((r) => r.dataset.spellId === String(id));
  const searchInput = (): HTMLInputElement => (ui.magicPanel as HTMLElement).querySelector('[data-spellbook-search]')!;
  const type = (text: string): void => {
    const input = searchInput();
    input.value = text;
    input.dispatchEvent(new domWindow.Event('input'));
  };
  const scrollTo = (top: number): void => { list().scrollTop = top; list().dispatchEvent(new domWindow.Event('scroll')); };
  // The most rows any window can hold here: the list's fallback height is well under 400px.
  const BOUND = Math.ceil(400 / 32) + 1 + 16;

  describe('DreamWeave edition', () => {
    beforeEach(() => openBook(true));

    it('holds a bounded number of rows for 2000 spells, in index order, absolutely positioned', () => {
      expect(rows().length).toBeGreaterThan(0);
      expect(rows().length).toBeLessThanOrEqual(BOUND);
      const ids = rows().map((r) => Number(r.dataset.spellId));
      expect(ids).toEqual([...ids].sort((a, b) => a - b));
      expect(rows()[0].dataset.spellId).toBe(String(BOOK[0].id));
      for (const r of rows()) expect(r.style.top).toBe(`${(Number(r.dataset.spellId) - 1) * 32}px`);
    });

    it('scrolling to the end renders the last spell and drops the first', () => {
      scrollTo(N * 32);
      expect(rows().length).toBeLessThanOrEqual(BOUND);
      expect(row(N)).toBeDefined();
      expect(row(1)).toBeUndefined();
    });

    it('a filter toggle keeps the row count bounded and the filter applied', () => {
      // Toggle the Creature bit (0x1; Creature is school 4) off: the rebuilt list is still windowed, and that school is gone from it.
      ui.setSpellbookFilters(0x3fff & ~0x1);
      expect(rows().length).toBeGreaterThan(0);
      expect(rows().length).toBeLessThanOrEqual(BOUND);
      for (const r of rows()) expect(((Number(r.dataset.spellId) - 1) % 5) + 1).not.toBe(4);
    });

    it('a search matching a far spell shows it, and clearing the search restores the full list', () => {
      type('Spell 1500');
      expect(rows().map((r) => r.dataset.spellName)).toEqual(['Spell 1500']);
      type('');
      expect(rows().length).toBeLessThanOrEqual(BOUND);
      expect(row(1)).toBeDefined();
    });

    it('a second search of the same window size replaces the rows of the first', () => {
      type('Spell 1');
      type('Spell 2');
      expect(rows().length).toBeGreaterThan(1);
      // The search matches words anywhere in the name, so 'Spell 2' keeps names that contain a 2.
      for (const r of rows()) expect(r.dataset.spellName!.slice('Spell '.length)).toContain('2');
    });

    it('scrollSpellbookRowIntoView on a far spell moves the list so its row renders', () => {
      expect(row(1500)).toBeUndefined();
      ui.scrollSpellbookRowIntoView(1500);
      expect(list().scrollTop).toBeGreaterThan(0);
      expect(row(1500)).toBeDefined();
      expect(rows().length).toBeLessThanOrEqual(BOUND);
    });

    it('scrollSpellbookRowIntoView leaves a search-excluded spell alone', () => {
      type('Spell 0010');
      list().scrollTop = 0;
      ui.scrollSpellbookRowIntoView(1500);
      expect(list().scrollTop).toBe(0);
    });

    it('a highlighted spell scrolled into view shows its overlay', () => {
      ui.spellbookHighlightedSpellId = 1500;
      ui.scrollSpellbookRowIntoView(1500);
      const overlay = row(1500)!.querySelector<HTMLElement>('[data-element-id="0x10000342"]')!;
      expect(overlay.style.display).toBe('');
      const other = rows().find((r) => r.dataset.spellId !== '1500')!;
      expect(other.querySelector<HTMLElement>('[data-element-id="0x10000342"]')!.style.display).toBe('none');
    });

    it('a click selects the row and a rebuild keeps the scroll offset and renders that window', () => {
      scrollTo(900 * 32);
      expect(row(901)).toBeDefined();
      row(901)!.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
      expect(ui.spellbookSelection).toBe(901);
      ui.setSpellData([...BOOK]);
      expect(list().scrollTop).toBe(900 * 32);
      expect(row(901)).toBeDefined();
      expect(row(1)).toBeUndefined();
      expect(rows().length).toBeLessThanOrEqual(BOUND);
    });

    it('double-clicking a rendered row still appends it to the open bar tab', () => {
      row(3)!.dispatchEvent(new domWindow.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      expect(events).toEqual(['add 3 @1 bar0']);
    });

    it('double-clicking a row reached by scrolling appends that spell', () => {
      scrollTo(1200 * 32);
      row(1201)!.dispatchEvent(new domWindow.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      expect(events).toEqual(['add 1201 @1 bar0']);
    });
  });

  describe('other editions (negative control)', () => {
    beforeEach(() => openBook(false));
    it('keeps the eager list: every spell has a row', () => {
      expect(rows().length).toBe(N);
    });
  });
});
