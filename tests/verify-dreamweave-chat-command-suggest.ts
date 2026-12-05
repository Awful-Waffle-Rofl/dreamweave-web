/**
 * DreamWeave chat command suggestions: the pure model (dreamweave/ui/chatCommandSuggest.ts) and the client rows
 * (dreamweave/chat/clientCommandInfo.ts).
 *
 * Matching, ordering, de-duplication (the client entry wins), the prefix-then-substring rule, and the key state machine:
 * best match at the bottom, nothing highlighted on open, ArrowUp/ArrowDown, Tab and Enter completion, Escape.
 */
import { describe, expect, it } from 'vitest';
import {
  CLOSED_STATE, applyKey, completeValue, matchCommands, mergeCandidates, oneLine, stateForInput, typingContext,
  type SuggestCommand, type SuggestState,
} from '../packages/renderer/src/dreamweave/ui/chatCommandSuggest.js';
import { clientSuggestCommands, splitHelpLine } from '../packages/renderer/src/dreamweave/chat/clientCommandInfo.js';
import { RetailCommandSystem } from '../packages/renderer/src/chat/commands/index.js';

const cmd = (name: string, source: 'client' | 'server' = 'server', description = '', usage = ''): SuggestCommand => ({ name, usage, description, source });
const names = (l: readonly SuggestCommand[]): string[] => l.map((c) => c.name);

describe('typingContext', () => {
  it('opens for / and @ while the word is being typed', () => {
    expect(typingContext('/', 1)).toEqual({ prefix: '/', query: '' });
    expect(typingContext('@ad', 3)).toEqual({ prefix: '@', query: 'ad' });
    expect(typingContext('/admin', 3)).toEqual({ prefix: '/', query: 'ad' }); // caret inside the word: up to the caret
  });
  it('stays closed for plain text, emote shortcuts, a finished word, or a caret before the prefix', () => {
    expect(typingContext('', 0)).toBeNull();
    expect(typingContext('hello', 5)).toBeNull();
    expect(typingContext(':wave', 5)).toBeNull();
    expect(typingContext(';wave', 5)).toBeNull();
    expect(typingContext('/tell ', 6)).toBeNull();
    expect(typingContext('/tell bob', 9)).toBeNull();
    expect(typingContext('/ad', 0)).toBeNull();
    expect(typingContext(' /ad', 4)).toBeNull();
  });
  it('a caret back inside the first word reopens it', () => {
    expect(typingContext('/tell bob', 3)).toEqual({ prefix: '/', query: 'te' });
  });
});

describe('mergeCandidates', () => {
  it('keeps one entry per name, case-insensitively, and the client entry wins', () => {
    const merged = mergeCandidates(
      [cmd('Die', 'client', 'client die'), cmd('tell', 'client')],
      [cmd('die', 'server', 'server die'), cmd('acehelp'), cmd('TELL')],
    );
    expect(names(merged)).toEqual(['acehelp', 'Die', 'tell']);
    expect(merged.find((c) => c.name === 'Die')?.description).toBe('client die');
    expect(merged.find((c) => c.name.toLowerCase() === 'tell')?.source).toBe('client');
  });
  it('is sorted alphabetically, case-insensitively', () => {
    expect(names(mergeCandidates([cmd('b', 'client')], [cmd('A'), cmd('c')]))).toEqual(['A', 'b', 'c']);
  });
  it('works with no server list (a server that never answers)', () => {
    expect(names(mergeCandidates([cmd('x', 'client'), cmd('a', 'client')], []))).toEqual(['a', 'x']);
  });
});

describe('matchCommands: prefix first, then substrings only when prefix matches are few', () => {
  const pool = ['admin', 'adminhelp', 'adminlist', 'advance', 'badge', 'head', 'shadow', 'tell'].map((n) => cmd(n));

  it('an empty query lists everything alphabetically', () => {
    expect(names(matchCommands(pool, ''))).toEqual(['admin', 'adminhelp', 'adminlist', 'advance', 'badge', 'head', 'shadow', 'tell']);
  });
  it('with 3 or more prefix matches there are no substring matches', () => {
    expect(names(matchCommands(pool, 'ad'))).toEqual(['admin', 'advance', 'adminhelp', 'adminlist']);
  });
  it('prefix matches rank exact, then shorter, then alphabetical; case-insensitive', () => {
    expect(names(matchCommands(pool, 'ADMIN'))).toEqual(['admin', 'adminhelp', 'adminlist']);
    expect(names(matchCommands([cmd('abc'), cmd('ab'), cmd('abd')], 'ab'))).toEqual(['ab', 'abc', 'abd']);
  });
  it('fewer than 3 prefix matches append substring matches, earlier hit first', () => {
    // 'ha' is a prefix of nothing: only the substring hit ('shadow'). 'he' has one prefix match ('head'), then 'adminhelp' (hit at 5).
    expect(names(matchCommands(pool, 'ha'))).toEqual(['shadow']);
    expect(names(matchCommands(pool, 'he'))).toEqual(['head', 'adminhelp']);
  });
  it('exactly 2 prefix matches still fill with substrings; exactly 3 does not', () => {
    const p2 = [cmd('xa'), cmd('xab'), cmd('zxa')];
    expect(names(matchCommands(p2, 'xa'))).toEqual(['xa', 'xab', 'zxa']);
    const p3 = [cmd('xa'), cmd('xab'), cmd('xac'), cmd('zxa')];
    expect(names(matchCommands(p3, 'xa'))).toEqual(['xa', 'xab', 'xac']);
  });
  it('no match is an empty list', () => {
    expect(matchCommands(pool, 'zzz')).toEqual([]);
  });
});

describe('stateForInput', () => {
  const pool = ['admin', 'adminhelp', 'advance', 'badge'].map((n) => cmd(n));

  it('rows are drawn top to bottom with the best match LAST, nothing highlighted', () => {
    const s = stateForInput(pool, '/ad', 3, CLOSED_STATE);
    expect(s.open).toBe(true);
    expect(s.prefix).toBe('/');
    expect(names(s.rows)).toEqual(['adminhelp', 'advance', 'admin']);
    expect(s.highlight).toBe(-1);
  });
  it('the typed prefix character is kept', () => {
    expect(stateForInput(pool, '@ba', 3, CLOSED_STATE).prefix).toBe('@');
  });
  it('closes with no match, a space, or text that is not a command', () => {
    expect(stateForInput(pool, '/zzz', 4, CLOSED_STATE)).toBe(CLOSED_STATE);
    expect(stateForInput(pool, '/admin ', 7, CLOSED_STATE)).toBe(CLOSED_STATE);
    expect(stateForInput(pool, 'hi', 2, CLOSED_STATE)).toBe(CLOSED_STATE);
  });
  it('the same word keeps its state and highlight; a changed word resets the highlight', () => {
    const open = stateForInput(pool, '/ad', 3, CLOSED_STATE);
    const hl: SuggestState = { ...open, highlight: 1 };
    expect(stateForInput(pool, '/ad', 3, hl)).toBe(hl);
    expect(stateForInput(pool, '/adm', 4, hl).highlight).toBe(-1);
  });
  it('only the prefix character lists everything', () => {
    expect(stateForInput(pool, '/', 1, CLOSED_STATE).rows).toHaveLength(4);
  });
});

describe('applyKey', () => {
  const pool = ['alpha', 'alps', 'alto'].map((n) => cmd(n));
  // Best first: alps, alto (4 letters, alphabetical), alpha (5). Drawn top to bottom, reversed: alpha, alto, alps.
  const open = (): SuggestState => stateForInput(pool, '/al', 3, CLOSED_STATE);

  it('rows are in the order the keys below assume', () => {
    expect(names(open().rows)).toEqual(['alpha', 'alto', 'alps']);
  });

  it('a closed popup handles nothing', () => {
    for (const k of ['ArrowUp', 'ArrowDown', 'Tab', 'Enter', 'Escape'] as const) {
      const o = applyKey(CLOSED_STATE, k);
      expect(o.handled).toBe(false);
      expect(o.state).toBe(CLOSED_STATE);
    }
  });

  it('ArrowUp highlights the bottom row, then moves up and stops at the top', () => {
    let s = open();
    s = applyKey(s, 'ArrowUp').state; expect(s.highlight).toBe(2);
    s = applyKey(s, 'ArrowUp').state; expect(s.highlight).toBe(1);
    s = applyKey(s, 'ArrowUp').state; expect(s.highlight).toBe(0);
    const top = applyKey(s, 'ArrowUp');
    expect(top.state.highlight).toBe(0);
    expect(top.handled).toBe(true);
  });

  it('ArrowDown moves down; from the bottom row it clears the highlight; with none it does nothing', () => {
    let s: SuggestState = { ...open(), highlight: 0 };
    s = applyKey(s, 'ArrowDown').state; expect(s.highlight).toBe(1);
    s = applyKey(s, 'ArrowDown').state; expect(s.highlight).toBe(2);
    const cleared = applyKey(s, 'ArrowDown');
    expect(cleared.state.highlight).toBe(-1);
    expect(cleared.state.open).toBe(true);
    const none = applyKey(cleared.state, 'ArrowDown');
    expect(none.state.highlight).toBe(-1);
    expect(none.handled).toBe(true);
  });

  it('Tab completes the highlighted row, or the best (bottom) row with none highlighted, and closes', () => {
    const none = applyKey(open(), 'Tab');
    expect(none.complete?.name).toBe('alps');
    expect(none.handled).toBe(true);
    expect(none.state.open).toBe(false);
    const hl = applyKey({ ...open(), highlight: 0 }, 'Tab');
    expect(hl.complete?.name).toBe('alpha');
  });

  it('Enter completes a highlighted row and is consumed (nothing is sent)', () => {
    const o = applyKey({ ...open(), highlight: 1 }, 'Enter');
    expect(o.complete?.name).toBe('alto');
    expect(o.handled).toBe(true);
    expect(o.state.open).toBe(false);
  });

  it('Enter with no highlight is left to the input (it sends) and the popup closes', () => {
    const o = applyKey(open(), 'Enter');
    expect(o.handled).toBe(false);
    expect(o.complete).toBeUndefined();
    expect(o.state.open).toBe(false);
  });

  it('Escape closes the popup and is consumed', () => {
    const o = applyKey({ ...open(), highlight: 0 }, 'Escape');
    expect(o.handled).toBe(true);
    expect(o.state.open).toBe(false);
  });
});

describe('completeValue', () => {
  it('sets the prefix character, the name and one space, caret at the end', () => {
    expect(completeValue('/ad', '/', 'admin')).toEqual({ value: '/admin ', caret: 7 });
    expect(completeValue('@ad', '@', 'admin')).toEqual({ value: '@admin ', caret: 7 });
    expect(completeValue('/', '/', 'x')).toEqual({ value: '/x ', caret: 3 });
  });
  it('keeps text that followed the command word when the caret sat inside it', () => {
    expect(completeValue('/te bob, hi', '/', 'tell')).toEqual({ value: '/tell bob, hi', caret: 6 });
  });
});

describe('oneLine', () => {
  it('takes the first non-empty line and cuts with an ellipsis', () => {
    expect(oneLine('\n  first line  \nsecond', 100)).toBe('first line');
    expect(oneLine('abcdefghij', 6)).toBe('abc...');
    expect(oneLine('', 6)).toBe('');
  });
});

describe('client rows from the real command table', () => {
  it('splitHelpLine separates the argument hint from the description', () => {
    expect(splitHelpLine('squelch', '@squelch [-account] <name> - Squelches all messages.')).toEqual({ usage: '[-account] <name>', description: 'Squelches all messages.' });
    expect(splitHelpLine('die', '@die - Kills your character.')).toEqual({ usage: '', description: 'Kills your character.' });
    expect(splitHelpLine('emotes', '@help emote - How to perform emotes.')).toEqual({ usage: '', description: 'How to perform emotes.' });
    expect(splitHelpLine('x', 'no dash here')).toEqual({ usage: '', description: 'no dash here' });
  });

  it('lists the runnable entries of the retail table with a one-line description; help-only groups are skipped', () => {
    const sys = new RetailCommandSystem({} as never);
    const rows = clientSuggestCommands(sys.entries());
    const die = rows.find((r) => r.name === 'die');
    expect(die?.source).toBe('client');
    expect(die?.description).toMatch(/Kills your character/);
    expect(die?.description).not.toMatch(/\n/);
    expect(rows.find((r) => r.name === 'commands')).toBeUndefined(); // handler null: a help-only group
    expect(rows.find((r) => r.name === 'status')).toBeUndefined();
    expect(rows.every((r) => r.description.length <= 110)).toBe(true);
    expect(rows.length).toBeGreaterThan(50);
  });
});
