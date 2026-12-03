/** DreamWeave spellbook: the name search above "Schools:" and the double-click add to the spell bar (happy-dom). */
import { describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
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
});

describe('GameUI spellbook under the DreamWeave edition (real renderMagicPanel, stub layout)', async () => {
  const { withSpellRowTemplate } = await import('./_harness/spell-row-stub.js');
  const { installDomGlobals } = await import('./_harness/dom.js');
  const { setEdition, resetEdition, resolveEdition } = await import('../packages/renderer/src/dreamweave/edition.js');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
  const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'requestAnimationFrame'] as const;
  const saved: Partial<Record<string, unknown>> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  const events: string[] = [];

  const spell = (id: number, name: string, school = 1) => ({
    id, name, school, level: 1, power: 1, manaCost: 10, difficulty: 50, duration: 0, components: [], targetType: 2,
  });
  const rows = (): HTMLElement[] => [...(ui.magicPanel as HTMLElement).querySelectorAll<HTMLElement>('[data-spell-id]')];
  const visibleNames = (): string[] => rows().filter((r) => r.style.display !== 'none').map((r) => r.dataset.spellName ?? '');
  const searchInput = (): HTMLInputElement => (ui.magicPanel as HTMLElement).querySelector('[data-spellbook-search]') as HTMLInputElement;
  const type = (text: string): void => {
    const input = searchInput();
    input.value = text;
    input.dispatchEvent(new domWindow.Event('input'));
  };
  const barIds = (): number[] => (ui.spellBarSlots[0] as Array<{ id: number } | null>).filter(Boolean).map((s) => s!.id);

  it('setup', async () => {
    const g = globalThis as Record<string, unknown>;
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    g['requestAnimationFrame'] = (cb: FrameRequestCallback) => domWindow.requestAnimationFrame(cb);
    setEdition(resolveEdition({ edition: 'dreamweave' }, null));
    const mod = await import('../packages/renderer/src/ui/GameUI.js');
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    ui = new mod.GameUI(container);
    const IDS = [0x100002a8, 0x100002a9, 0x100002aa, 0x100002ab, 0x100002ac];
    ui.layoutRenderer = {
      renderPanel: (_layoutId: number, parent: HTMLElement) => {
        const root = domWindow.document.createElement('div');
        parent.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        for (const id of IDS) { const el = domWindow.document.createElement('div'); root.appendChild(el); elements.set(id, el); }
        return { root, elements, setState: () => {}, setText: () => {}, setInteractive: () => {}, setVisible: () => {}, setTexture: () => {}, onClick: () => {}, close: () => { root.remove(); } };
      },
      render: withSpellRowTemplate((_layoutId: number, parent: HTMLElement) => (ui.layoutRenderer.renderPanel(_layoutId, parent))),
    };
    ui.setSpellCallbacks({ onAddSpellFavorite: (id: number, pos: number, bar: number) => events.push(`add ${id} @${pos} bar${bar}`) });
    ui.setSpellData([spell(1, 'Heal Self I', 2), spell(2, 'Strength Other I', 4), spell(3, 'Flame Bolt I', 1)]);
    if (!ui.magicVisible) ui.toggleMagicPanel();
    expect(rows().length).toBe(3);
  });

  it('typing narrows the list in place; clearing restores it', () => {
    expect(searchInput()).toBeTruthy();
    type('self');
    expect(visibleNames()).toEqual(['Heal Self I']);
    type('');
    expect(visibleNames().sort()).toEqual(['Flame Bolt I', 'Heal Self I', 'Strength Other I']);
  });

  it('the query survives a panel rebuild', () => {
    type('bolt');
    ui.setSpellData([spell(1, 'Heal Self I', 2), spell(2, 'Strength Other I', 4), spell(3, 'Flame Bolt I', 1), spell(4, 'Acid Bolt I', 1)]);
    expect(searchInput().value).toBe('bolt');
    expect(visibleNames().sort()).toEqual(['Acid Bolt I', 'Flame Bolt I']);
    type('');
  });

  it('double-clicking a row appends it to the open bar tab once', () => {
    const row = rows().find((r) => r.dataset.spellId === '2')!;
    row.dispatchEvent(new domWindow.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    expect(barIds()).toEqual([2]);
    const row3 = rows().find((r) => r.dataset.spellId === '3')!;
    row3.dispatchEvent(new domWindow.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    expect(barIds()).toEqual([2, 3]);
    // Again on a spell already there: nothing moves, nothing is sent.
    rows().find((r) => r.dataset.spellId === '2')!.dispatchEvent(new domWindow.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    expect(barIds()).toEqual([2, 3]);
    // An append ships m_numSpells after the add (SpellShortcutBar.addFavorite, as a drop on the bar background does).
    expect(events).toEqual(['add 2 @1 bar0', 'add 3 @2 bar0']);
  });

  it('teardown', () => {
    resetEdition();
    const g = globalThis as Record<string, unknown>;
    for (const key of DOM_GLOBALS) { if (saved[key] === undefined) delete g[key]; else g[key] = saved[key]; }
  });
});
