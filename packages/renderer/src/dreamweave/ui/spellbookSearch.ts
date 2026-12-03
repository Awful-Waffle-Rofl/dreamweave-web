/**
 * DreamWeave spellbook conveniences (not retail):
 *  - a name search field above the "Schools:" filters that narrows the list as
 *    the player types, on top of the school / level filter bits;
 *  - a double-click on a spellbook row adds the spell to the open spell bar tab.
 *
 * GameUI calls these only under isDreamWeave(); the logic lives here so the
 * upstream file's diff stays small and the rules are testable without a DOM.
 */

/** Height of the search row the spell list gives up (px). */
export const SPELLBOOK_SEARCH_HEIGHT = 22;

/**
 * True when a spell name matches the search text: every whitespace-separated
 * word of the query occurs in the name, case-insensitively, in any order. An
 * empty or blank query matches everything.
 */
export function spellMatchesSearch(name: string, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter((w) => w.length > 0);
  if (words.length === 0) return true;
  const hay = name.toLowerCase();
  return words.every((w) => hay.includes(w));
}

/**
 * What a double-click on a spellbook row does to the open spell bar tab:
 * append the spell, unless that tab already holds it (a double-click never
 * moves a spell the player already placed).
 */
export function spellbookDoubleClickAction(spellId: number, openTabSpellIds: readonly number[]): 'append' | 'none' {
  if (!spellId) return 'none';
  return openTabSpellIds.includes(spellId) ? 'none' : 'append';
}

export interface SpellbookSearchFieldOptions {
  /** The current query, kept by the caller across panel rebuilds. */
  value: string;
  /** Called on every edit with the new query. */
  onInput: (query: string) => void;
}

/**
 * The search field element: a one-line text input styled like the HUD's dark
 * plates. Escape clears it (and blurs when already empty); keys typed into it
 * stay out of the game's key handlers, which skip a focused text field.
 */
export function createSpellbookSearchField(doc: Document, opts: SpellbookSearchFieldOptions): HTMLInputElement {
  const input = doc.createElement('input');
  input.type = 'text';
  input.placeholder = 'Search spells';
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.value = opts.value;
  input.dataset.spellbookSearch = '1';
  input.setAttribute('aria-label', 'Search spells');
  Object.assign(input.style, {
    boxSizing: 'border-box', width: '100%', height: `${SPELLBOOK_SEARCH_HEIGHT - 4}px`,
    margin: '0', padding: '0 6px', border: '1px solid rgba(160, 140, 90, 0.7)', borderRadius: '2px',
    background: 'rgba(0, 0, 0, 0.6)', color: '#e6e0cc', font: '12px Tahoma, Verdana, sans-serif',
    outline: 'none', pointerEvents: 'auto',
  });
  input.addEventListener('input', () => opts.onInput(input.value));
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    if (input.value) {
      input.value = '';
      opts.onInput('');
    } else {
      input.blur();
    }
  });
  // The panel's own press handling must not steal the caret.
  input.addEventListener('mousedown', (e) => e.stopPropagation());
  // A press anywhere else (the 3D world, another panel) hands the keyboard back
  // to the game: the canvas is not focusable, so the browser would otherwise
  // leave the caret here and WASD would type into the search.
  const onOutsidePress = (e: Event): void => {
    if (!input.isConnected) { doc.removeEventListener('mousedown', onOutsidePress, true); return; }
    if (e.target !== input) input.blur();
  };
  input.addEventListener('focus', () => doc.addEventListener('mousedown', onOutsidePress, true));
  input.addEventListener('blur', () => doc.removeEventListener('mousedown', onOutsidePress, true));
  return input;
}
