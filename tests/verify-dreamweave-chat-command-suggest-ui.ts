/**
 * DreamWeave chat command suggestions, through the real GameUI chat input (happy-dom, no dats).
 *
 * Typing `/` or `@` at the start of the chat input opens a list of matching commands above it; ArrowUp moves into the
 * list, Tab or Enter completes. With the popup closed every key behaves as before (history recall, Enter sends); the
 * non-DreamWeave edition gets no popup at all.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import type { SuggestCommand } from '../packages/renderer/src/dreamweave/ui/chatCommandSuggest.js';

const entry = (name: string, source: 'client' | 'server', description = ''): SuggestCommand => ({ name, usage: '', description, source });
const CLIENT = [entry('tell', 'client', 'Sends a private message.'), entry('die', 'client', 'Kills your character.'), entry('time', 'client')];
const SERVER = [entry('admin', 'server', 'Admin things.'), entry('adminhelp', 'server'), entry('advance', 'server'), entry('die', 'server', 'server die')];

interface Rig { H: GameUIFixture; sent: string[]; input: HTMLInputElement }

async function mountRig(opts: { edition: 'dreamweave' | 'webac'; server?: readonly SuggestCommand[] }): Promise<Rig> {
  if (opts.edition === 'dreamweave') setEdition({ edition: 'dreamweave', features: { automation: false } });
  else setEdition({ edition: 'webac', features: { automation: true } });
  const sent: string[] = [];
  const H = await mountGameUI({
    callbacks: {
      onChatSend: (m: string) => { sent.push(m); },
      chatSuggestClientCommands: () => CLIENT,
      chatSuggestServerCommands: () => opts.server ?? SERVER,
    },
  });
  H.ui.getTexURL = () => null;
  const doc = H.win.document as Document;
  const makeHandle = (_id: number, parent: HTMLElement) => {
    const root = doc.createElement('div');
    parent.appendChild(root);
    const elements = new Map<number, HTMLElement>();
    const getOrCreate = (id: number): HTMLElement => {
      let el = elements.get(id);
      if (!el) { el = doc.createElement('div'); root.appendChild(el); elements.set(id, el); }
      return el;
    };
    return {
      root, elements: { get: (id: number) => getOrCreate(id), set: () => {} }, descs: new Map(),
      setText: () => {}, setFill: () => {}, setPalette: () => {}, setVisible: () => {}, setState: () => {},
      setInteractive: () => {}, onClick: () => {}, setTexture: () => {},
      setScrollable: () => ({ contentEl: root, setPosition() {}, scrollToBottom() {}, appendContent() {} }),
      close: () => root.remove(), destroy: () => root.remove(),
    };
  };
  H.ui.layoutRenderer = {
    render: (id: number, parent: HTMLElement) => makeHandle(id, parent),
    renderPanel: (id: number, parent: HTMLElement) => makeHandle(id, parent),
    getTextureDataURLWithAlpha: () => null,
  };
  H.ui.renderHUD();
  const input = doc.getElementById('chat-input') as HTMLInputElement | null;
  if (!input) throw new Error('chat-input not rendered');
  return { H, sent, input };
}

const boxOf = (r: Rig): HTMLElement | null => r.H.win.document.querySelector('[data-chat-command-suggest]') as HTMLElement | null;
const rowEls = (r: Rig): HTMLElement[] => {
  const b = boxOf(r);
  if (!b || b.style.display === 'none') return [];
  return [...b.querySelectorAll('[data-suggest-row]')] as HTMLElement[];
};
const rowsOf = (r: Rig): string[] => rowEls(r).map((e) => (e.firstChild as HTMLElement).textContent ?? '');
const highlightedOf = (r: Rig): number => rowEls(r).findIndex((e) => e.getAttribute('aria-selected') === 'true');

/** Type text as a player would: set the value, put the caret at the end, fire `input`. */
function typeText(r: Rig, text: string): void {
  r.input.value = text;
  r.input.setSelectionRange(text.length, text.length);
  r.input.dispatchEvent(new r.H.win.Event('input', { bubbles: true }));
}
function pressKey(r: Rig, k: string): KeyboardEvent {
  const ev = new r.H.win.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }) as KeyboardEvent;
  r.input.dispatchEvent(ev);
  return ev;
}

let rig: Rig | null = null;

describe('DreamWeave edition', () => {
  // One mount for the suite (a mount costs about 0.7 s); each test starts from a blurred, empty input.
  beforeAll(async () => { rig = await mountRig({ edition: 'dreamweave' }); });
  afterAll(() => { rig?.H.teardown(); rig = null; resetEdition(); });
  beforeEach(() => {
    const r = rig!;
    r.input.blur();
    r.input.value = '';
    r.sent.length = 0;
    r.input.focus();
  });

  it('typing /ad opens the matching commands, best match at the bottom, nothing highlighted', () => {
    const r = rig!;
    typeText(r, '/ad');
    // admin, advance and adminhelp are prefix matches; best first is admin, advance, adminhelp (shorter, then alphabetical)
    expect(rowsOf(r)).toEqual(['/adminhelp', '/advance', '/admin']);
    expect(highlightedOf(r)).toBe(-1);
  });

  it('@ opens it too, with the @ kept; the list narrows as the player types', () => {
    const r = rig!;
    typeText(r, '@a');
    expect(rowsOf(r)).toContain('@admin');
    typeText(r, '@adm');
    expect(rowsOf(r)).toEqual(['@adminhelp', '@admin']);
    typeText(r, '@adminh');
    expect(rowsOf(r)).toEqual(['@adminhelp']);
    typeText(r, '@zzz');
    expect(rowsOf(r)).toEqual([]);
  });

  it('only the prefix character lists every command; the client entry wins a name both have', () => {
    const r = rig!;
    typeText(r, '/');
    expect(rowsOf(r)).toHaveLength(6); // admin adminhelp advance die tell time (die once)
    const dieRow = rowEls(r).find((e) => (e.firstChild as HTMLElement).textContent === '/die');
    expect(dieRow?.textContent).toContain('Kills your character.');
    expect(dieRow?.textContent).not.toContain('server die');
  });

  it('emote shortcuts and plain text never open it', () => {
    const r = rig!;
    for (const t of [':wave', ';wave', 'hello', '']) { typeText(r, t); expect(rowsOf(r)).toEqual([]); }
  });

  it('closes on a space after the command word', () => {
    const r = rig!;
    typeText(r, '/adm');
    expect(rowsOf(r)).not.toEqual([]);
    typeText(r, '/admin ');
    expect(rowsOf(r)).toEqual([]);
  });

  it('ArrowUp then Enter completes the highlighted row and does NOT send', () => {
    const r = rig!;
    typeText(r, '/ad');
    const up = pressKey(r, 'ArrowUp');
    expect(up.defaultPrevented).toBe(true);
    expect(highlightedOf(r)).toBe(2); // the bottom (best) row
    pressKey(r, 'ArrowUp');
    expect(highlightedOf(r)).toBe(1); // /advance
    const enter = pressKey(r, 'Enter');
    expect(enter.defaultPrevented).toBe(true);
    expect(r.input.value).toBe('/advance ');
    expect(r.input.selectionStart).toBe('/advance '.length);
    expect(r.sent).toEqual([]);
    expect(rowsOf(r)).toEqual([]);
    expect(r.H.win.document.activeElement).toBe(r.input);
  });

  it('Enter with no highlight sends as before', () => {
    const r = rig!;
    typeText(r, '/ad');
    pressKey(r, 'Enter');
    expect(r.sent).toEqual(['/ad']);
    expect(rowsOf(r)).toEqual([]);
    expect(r.input.value).toBe('');
  });

  it('Tab with no highlight completes the best (bottom) row; with a highlight, that row', () => {
    const r = rig!;
    typeText(r, '/ad');
    const tab = pressKey(r, 'Tab');
    expect(tab.defaultPrevented).toBe(true);
    expect(r.input.value).toBe('/admin ');
    expect(rowsOf(r)).toEqual([]);
    expect(r.H.win.document.activeElement).toBe(r.input);
    typeText(r, '@ad');
    pressKey(r, 'ArrowUp'); pressKey(r, 'ArrowUp'); pressKey(r, 'ArrowUp');
    expect(highlightedOf(r)).toBe(0);
    pressKey(r, 'Tab');
    expect(r.input.value).toBe('@adminhelp ');
  });

  it('ArrowDown from the bottom row clears the highlight', () => {
    const r = rig!;
    typeText(r, '/ad');
    pressKey(r, 'ArrowUp');
    expect(highlightedOf(r)).toBe(2);
    pressKey(r, 'ArrowDown');
    expect(highlightedOf(r)).toBe(-1);
    expect(rowsOf(r)).toHaveLength(3);
  });

  it('Escape closes only the popup and the input keeps focus; the second Escape blurs as before', () => {
    const r = rig!;
    typeText(r, '/ad');
    const first = pressKey(r, 'Escape');
    expect(first.defaultPrevented).toBe(true);
    expect(rowsOf(r)).toEqual([]);
    expect(r.H.win.document.activeElement).toBe(r.input);
    expect(r.input.value).toBe('/ad');
    pressKey(r, 'Escape');
    expect(r.H.win.document.activeElement).not.toBe(r.input);
  });

  it('a click on a row completes it without the input losing focus', () => {
    const r = rig!;
    typeText(r, '/ad');
    const target = rowEls(r).find((e) => (e.firstChild as HTMLElement).textContent === '/advance')!;
    const down = new r.H.win.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }) as MouseEvent;
    target.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    expect(r.input.value).toBe('/advance ');
    expect(rowsOf(r)).toEqual([]);
    expect(r.H.win.document.activeElement).toBe(r.input);
  });

  it('with the popup closed, ArrowUp still recalls chat history and Enter sends', () => {
    const r = rig!;
    typeText(r, 'hello there');
    pressKey(r, 'Enter');
    expect(r.sent).toEqual(['hello there']);
    r.input.focus();
    expect(rowsOf(r)).toEqual([]);
    const up = pressKey(r, 'ArrowUp');
    expect(up.defaultPrevented).toBe(true);
    expect(r.input.value).toBe('hello there');
    expect(rowsOf(r)).toEqual([]);
  });

  it('with no match the popup is closed and Tab is the chat-mode key as before', () => {
    const r = rig!;
    typeText(r, '/zzz');
    expect(rowsOf(r)).toEqual([]);
    pressKey(r, 'Tab');
    expect(r.H.win.document.activeElement).not.toBe(r.input);
  });

  it('the "/" key path (beginChatWith) opens the full list', () => {
    const r = rig!;
    r.input.blur();
    r.H.ui.beginChatWith('/');
    expect(rowsOf(r)).toHaveLength(6);
    expect(r.H.win.document.activeElement).toBe(r.input);
  });

  it('a prefilled /tell does not open it', () => {
    const r = rig!;
    r.input.blur();
    r.H.ui.beginChatWith('/tell Bob, ');
    expect(rowsOf(r)).toEqual([]);
  });

  it('a prefill while the input is already focused (a reply key with the popup open) refreshes the list', () => {
    const r = rig!;
    typeText(r, '/ad');
    expect(rowsOf(r)).not.toEqual([]);
    r.H.ui.beginChatWith('/tell Bob, ');
    expect(rowsOf(r)).toEqual([]);
  });

  it('blur closes the popup', () => {
    const r = rig!;
    typeText(r, '/ad');
    r.input.blur();
    expect(rowsOf(r)).toEqual([]);
  });

  it('rebuilding the HUD leaves one popup, not two', () => {
    const r = rig!;
    r.H.ui.renderHUD();
    expect(r.H.win.document.querySelectorAll('[data-chat-command-suggest]').length).toBe(1);
  });
});

describe('DreamWeave edition, server never answered', () => {
  it('works from the client table alone', async () => {
    const r = await mountRig({ edition: 'dreamweave', server: [] });
    try {
      r.input.focus();
      typeText(r, '/ti');
      expect(rowsOf(r)).toEqual(['/time']);
    } finally { r.H.teardown(); resetEdition(); }
  });
});

describe('non-DreamWeave edition', () => {
  it('has no popup and the keys behave as before', async () => {
    const r = await mountRig({ edition: 'webac' });
    try {
      r.input.focus();
      typeText(r, '/ad');
      expect(boxOf(r)).toBeNull();
      expect(rowsOf(r)).toEqual([]);
      pressKey(r, 'Enter');
      expect(r.sent).toEqual(['/ad']);
    } finally { r.H.teardown(); resetEdition(); }
  });
});
