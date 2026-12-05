/**
 * DreamWeave chat command suggestions (not retail): the pure model behind the popup that lists matching
 * `/` and `@` commands above the chat input while the player types the command word.
 *
 * Everything here is plain data in, plain data out: which commands match, in what order, which row is
 * highlighted, and what a key does. The DOM view and the input wiring live in chatCommandSuggestView.ts.
 *
 * Display order: `rows` is top to bottom as drawn. The BEST match is the LAST row (nearest the input) and the
 * list grows upward, so ArrowUp from the input steps from the best match toward the worse ones.
 */

/** One command the popup can offer. */
export interface SuggestCommand {
  /** The command word with no prefix character. */
  readonly name: string;
  /** Argument hint ("(command)", "<name>"), '' when there is none. */
  readonly usage: string;
  /** One-line description, '' when there is none. */
  readonly description: string;
  /** Where it came from: the client's own table (runs first) or the server's list. */
  readonly source: 'client' | 'server';
}

/** Rows visible at once; more scroll. */
export const MAX_VISIBLE_ROWS = 8;
/** Substring matches are appended after the prefix matches only when there are fewer prefix matches than this. */
export const SUBSTRING_FILL_BELOW = 3;

const cmpText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The client's commands and the server's, one entry per name (case-insensitive). The client entry wins: the
 * command system checks its own table first, so that is what runs. Sorted alphabetically.
 */
export function mergeCandidates(client: readonly SuggestCommand[], server: readonly SuggestCommand[]): SuggestCommand[] {
  const byName = new Map<string, SuggestCommand>();
  for (const c of server) {
    const key = c.name.toLowerCase();
    if (key && !byName.has(key)) byName.set(key, c);
  }
  for (const c of client) {
    const key = c.name.toLowerCase();
    if (key) byName.set(key, c);
  }
  return [...byName.values()].sort((a, b) => cmpText(a.name.toLowerCase(), b.name.toLowerCase()) || cmpText(a.name, b.name));
}

/** What the player is typing, when it is a command word: the prefix character and the word up to the caret. */
export interface TypingContext {
  readonly prefix: '/' | '@';
  readonly query: string;
}

/**
 * The command word being typed, or null when the popup stays closed: the value does not start with `/` or `@`
 * (emote shortcuts `:` and `;` never open it), the caret sits before the prefix, or the text up to the caret
 * already holds whitespace (the command word is finished).
 */
export function typingContext(value: string, caret: number): TypingContext | null {
  const first = value.charAt(0);
  if (first !== '/' && first !== '@') return null;
  if (!Number.isFinite(caret) || caret < 1) return null;
  const query = value.slice(1, Math.min(caret, value.length));
  if (/\s/.test(query)) return null;
  return { prefix: first, query };
}

/**
 * Candidates for a query, BEST FIRST. Case-insensitive prefix matches come first (exact match, then shorter
 * names, then alphabetical; an empty query lists everything alphabetically). When there are fewer than
 * SUBSTRING_FILL_BELOW prefix matches, names that merely contain the query follow (earlier hit first).
 */
export function matchCommands(candidates: readonly SuggestCommand[], query: string): SuggestCommand[] {
  const q = query.toLowerCase();
  const alpha = (a: SuggestCommand, b: SuggestCommand): number => cmpText(a.name.toLowerCase(), b.name.toLowerCase()) || cmpText(a.name, b.name);
  if (q === '') return [...candidates].sort(alpha);
  const prefix: SuggestCommand[] = [];
  const inside: Array<{ c: SuggestCommand; at: number }> = [];
  for (const c of candidates) {
    const at = c.name.toLowerCase().indexOf(q);
    if (at === 0) prefix.push(c);
    else if (at > 0) inside.push({ c, at });
  }
  prefix.sort((a, b) => a.name.length - b.name.length || alpha(a, b));
  if (prefix.length >= SUBSTRING_FILL_BELOW) return prefix;
  inside.sort((a, b) => a.at - b.at || a.c.name.length - b.c.name.length || alpha(a.c, b.c));
  return [...prefix, ...inside.map((i) => i.c)];
}

/** The popup's state. `rows` is display order (best match LAST); `highlight` indexes it, -1 = none. */
export interface SuggestState {
  readonly open: boolean;
  readonly prefix: '/' | '@';
  readonly query: string;
  readonly rows: readonly SuggestCommand[];
  readonly highlight: number;
}

export const CLOSED_STATE: SuggestState = Object.freeze({ open: false, prefix: '/' as const, query: '', rows: [] as readonly SuggestCommand[], highlight: -1 });

/**
 * The state for the input's current text and caret. The same word keeps its state (and highlight); a different
 * word starts a fresh list with nothing highlighted. No command word or no match: closed.
 */
export function stateForInput(
  candidates: readonly SuggestCommand[], value: string, caret: number, prev: SuggestState,
): SuggestState {
  const ctx = typingContext(value, caret);
  if (!ctx) return CLOSED_STATE;
  if (prev.open && prev.prefix === ctx.prefix && prev.query === ctx.query) return prev;
  const best = matchCommands(candidates, ctx.query);
  if (best.length === 0) return CLOSED_STATE;
  return { open: true, prefix: ctx.prefix, query: ctx.query, rows: [...best].reverse(), highlight: -1 };
}

export type SuggestKey = 'ArrowUp' | 'ArrowDown' | 'Tab' | 'Enter' | 'Escape';

export interface KeyOutcome {
  readonly state: SuggestState;
  /** True when the popup consumed the key (the input must not act on it). */
  readonly handled: boolean;
  /** The command to complete, when the key chose one. */
  readonly complete?: SuggestCommand;
}

/**
 * What a key does to the popup. A closed popup handles nothing. Open:
 *  - ArrowUp: highlight the bottom (best) row, then step up (stops at the top);
 *  - ArrowDown: step down; from the bottom row the highlight clears; with none it does nothing;
 *  - Tab: complete the highlighted row, or the best row with none highlighted;
 *  - Enter: complete the highlighted row (not handed to the input, so nothing is sent); with none
 *    highlighted the popup closes and the Enter is left to the input (it sends);
 *  - Escape: close the popup only.
 */
export function applyKey(state: SuggestState, key: SuggestKey): KeyOutcome {
  if (!state.open || state.rows.length === 0) return { state, handled: false };
  const last = state.rows.length - 1;
  switch (key) {
    case 'ArrowUp': {
      const highlight = state.highlight < 0 ? last : Math.max(0, state.highlight - 1);
      return { state: { ...state, highlight }, handled: true };
    }
    case 'ArrowDown': {
      if (state.highlight < 0) return { state, handled: true };
      const highlight = state.highlight >= last ? -1 : state.highlight + 1;
      return { state: { ...state, highlight }, handled: true };
    }
    case 'Tab': {
      const row = state.rows[state.highlight >= 0 ? state.highlight : last]!;
      return { state: CLOSED_STATE, handled: true, complete: row };
    }
    case 'Enter': {
      if (state.highlight < 0) return { state: CLOSED_STATE, handled: false };
      return { state: CLOSED_STATE, handled: true, complete: state.rows[state.highlight]! };
    }
    case 'Escape':
      return { state: CLOSED_STATE, handled: true };
  }
}

/**
 * The input text after completing `name`: the typed prefix character, the name and one space, caret at the end.
 * When text follows the command word (the caret sat inside it) that text is kept after the completed word.
 */
export function completeValue(value: string, prefix: '/' | '@', name: string): { value: string; caret: number } {
  const wordEnd = value.slice(1).search(/\s/);
  const rest = wordEnd < 0 ? '' : value.slice(1 + wordEnd).replace(/^\s+/, '');
  const head = `${prefix}${name} `;
  return { value: head + rest, caret: head.length };
}

/** The row text: `<prefix><name>`. */
export function rowLabel(prefix: '/' | '@', c: SuggestCommand): string {
  return `${prefix}${c.name}`;
}

/** First line of a text, with leading/trailing space trimmed and cut to `max` characters (an ellipsis marks the cut). */
export function oneLine(text: string, max: number): string {
  const line = (text.split(/\r?\n/).find((l) => l.trim() !== '') ?? '').trim();
  return line.length > max ? `${line.slice(0, Math.max(0, max - 3))}...` : line;
}
