/** DreamWeave spellbook: the name search above "Schools:" and the double-click add to the spell bar (happy-dom). */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { installDomGlobals, loadDomWindow, restoreDomGlobals } from './_harness/dom.js';
import { withSpellRowTemplate } from './_harness/spell-row-stub.js';
import { resetEdition, resolveEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import {
  createSpellbookSearchField, spellMatchesSearch, spellbookDoubleClickAction,
} from '../packages/renderer/src/dreamweave/ui/spellbookSearch.js';

describe('spellMatchesSearch', () => {
  it('matches everything on a blank query', () => {
    expect(spellMatchesSearch('Strength Other I', '')).toBe(true);
    expect(spellMatchesSearch('Strength Other I', '   ')).toBe(true);
  });
  it('is a case-insensitive substring match', () => {
    expect(spellMatchesSearch('Strength Other I', 'stren')).toBe(true);
    expect(spellMatchesSearch('Strength Other I', 'OTHER')).toBe(true);
    expect(spellMatchesSearch('Strength Other I', 'self')).toBe(false);
  });
  it('needs every word, in any order', () => {
    expect(spellMatchesSearch('Heal Self I', 'self heal')).toBe(true);
    expect(spellMatchesSearch('Heal Self I', 'heal other')).toBe(false);
  });
});

describe('spellbookDoubleClickAction', () => {
  it('appends a spell the open tab lacks', () => {
    expect(spellbookDoubleClickAction(42, [1, 2])).toBe('append');
    expect(spellbookDoubleClickAction(42, [])).toBe('append');
  });
  it('leaves a spell already on the open tab where it is', () => {
    expect(spellbookDoubleClickAction(2, [1, 2, 3])).toBe('none');
  });
  it('ignores spell id 0', () => {
    expect(spellbookDoubleClickAction(0, [])).toBe('none');
  });
});

describe('createSpellbookSearchField', () => {
  async function field(value = '') {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 800, innerHeight: 600 });
    const doc = win.document as Document;
    const onInput = vi.fn();
    const input = createSpellbookSearchField(doc, { value, onInput });
    doc.body.appendChild(input);
    return { win, doc, input, onInput };
  }

  it('starts with the kept query and reports each edit', async () => {
    const { win, input, onInput } = await field('heal');
    expect(input.value).toBe('heal');
    expect(input.dataset.spellbookSearch).toBe('1');
    input.value = 'heal s';
    input.dispatchEvent(new win.Event('input'));
    expect(onInput).toHaveBeenLastCalledWith('heal s');
  });

  it('Escape clears a non-empty query, then blurs an empty one', async () => {
    const { win, doc, input, onInput } = await field('war');
    input.focus();
    input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(input.value).toBe('');
    expect(onInput).toHaveBeenLastCalledWith('');
    expect(doc.activeElement).toBe(input);
    input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(doc.activeElement).not.toBe(input);
  });

  it('keeps Escape from reaching the game key handlers', async () => {
    const { win, doc, input } = await field('x');
    const docKey = vi.fn();
    doc.addEventListener('keydown', docKey);
    input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(docKey).not.toHaveBeenCalled();
  });

  it('a press anywhere else hands the keyboard back; a press on the field keeps it', async () => {
    const { win, doc, input } = await field('x');
    input.focus();
    input.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }));
    expect(doc.activeElement).toBe(input);
    doc.body.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }));
    expect(doc.activeElement).not.toBe(input);
  });
});

describe('GameUI spellbook (real renderMagicPanel, stub layout)', () => {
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

  const spell = (id: number, name: string, school = 1) => ({
    id, name, school, level: 1, power: 1, manaCost: 10, difficulty: 50, duration: 0, components: [], targetType: 2,
  });
  const BOOK = [spell(1, 'Heal Self I', 2), spell(2, 'Strength Other I', 4), spell(3, 'Flame Bolt I', 1)];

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
        // As LayoutRenderer.renderPanel: a wrapper (the panel GameUI keeps and removes) around the layout root.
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

  const rows = (): HTMLElement[] => [...(ui.magicPanel as HTMLElement).querySelectorAll<HTMLElement>('[data-spell-id]')];
  const row = (id: number): HTMLElement => rows().find((r) => r.dataset.spellId === String(id))!;
  const visibleNames = (): string[] => rows().filter((r) => r.style.display !== 'none').map((r) => r.dataset.spellName ?? '').sort();
  const searchInput = (): HTMLInputElement | null => (ui.magicPanel as HTMLElement).querySelector('[data-spellbook-search]');
  const type = (text: string): void => {
    const input = searchInput()!;
    input.value = text;
    input.dispatchEvent(new domWindow.Event('input'));
  };
  const dbl = (el: HTMLElement): void => { el.dispatchEvent(new domWindow.MouseEvent('dblclick', { bubbles: true, cancelable: true })); };
  const barIds = (): number[] => (ui.spellBarSlots[0] as Array<{ id: number } | null>).filter(Boolean).map((s) => s!.id);

  describe('DreamWeave edition', () => {
    beforeEach(() => openBook(true));

    it('typing narrows the list in place; clearing restores it', () => {
      expect(rows().length).toBe(3);
      type('self');
      expect(visibleNames()).toEqual(['Heal Self I']);
      type('');
      expect(visibleNames()).toEqual(['Flame Bolt I', 'Heal Self I', 'Strength Other I']);
    });

    it('the search narrows on top of the school filter', () => {
      ui.setSpellbookFilters(0x3fff & ~0x8); // War off
      type('i');
      expect(visibleNames()).toEqual(['Heal Self I', 'Strength Other I']);
    });

    it('the query, focus and caret survive a panel rebuild', async () => {
      type('bolt');
      const old = searchInput()!;
      old.focus();
      old.setSelectionRange(1, 3);
      ui.setSpellData([...BOOK, spell(4, 'Acid Bolt I', 1)]);
      await Promise.resolve();
      const fresh = searchInput()!;
      expect(fresh).not.toBe(old);
      expect(fresh.value).toBe('bolt');
      expect(domWindow.document.activeElement).toBe(fresh);
      expect([fresh.selectionStart, fresh.selectionEnd]).toEqual([1, 3]);
      expect(visibleNames()).toEqual(['Acid Bolt I', 'Flame Bolt I']);
    });

    it('double-clicking a row appends it to the open bar tab once', () => {
      dbl(row(2));
      expect(barIds()).toEqual([2]);
      dbl(row(3));
      expect(barIds()).toEqual([2, 3]);
      dbl(row(2)); // already there: nothing moves, nothing is sent
      expect(barIds()).toEqual([2, 3]);
      // An append ships m_numSpells after the add (SpellShortcutBar.addFavorite, as a drop on the bar background does).
      expect(events).toEqual(['add 2 @1 bar0', 'add 3 @2 bar0']);
    });

    it('a double-click whose first click examined the spell adds nothing', () => {
      let armed = true;
      ui.spellTargetModeClick = () => { const was = armed; armed = false; return was; };
      row(2).dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
      row(2).dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
      dbl(row(2));
      expect(barIds()).toEqual([]);
      expect(events).toEqual([]);
    });
  });

  describe('other editions (negative control)', () => {
    beforeEach(() => openBook(false));

    it('no search field, every row shown, and a double-click adds nothing', () => {
      expect(searchInput()).toBeNull();
      expect(visibleNames()).toEqual(['Flame Bolt I', 'Heal Self I', 'Strength Other I']);
      dbl(row(2));
      expect(barIds()).toEqual([]);
      expect(events).toEqual([]);
    });
  });
});
