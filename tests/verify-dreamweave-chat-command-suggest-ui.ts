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

/** The client's rows and the reply partners the mounted GameUI reads; a test may change them. */
let clientRows: readonly SuggestCommand[] = CLIENT;
let partners: Record<string, string> = {};

interface Rig { H: GameUIFixture; sent: string[]; input: HTMLInputElement }

async function mountRig(opts: { edition: 'dreamweave' | 'webac'; server?: readonly SuggestCommand[] }): Promise<Rig> {
  if (opts.edition === 'dreamweave') setEdition({ edition: 'dreamweave', features: { automation: false } });
  else setEdition({ edition: 'webac', features: { automation: true } });
  const sent: string[] = [];
  const H = await mountGameUI({
    callbacks: {
      onChatSend: (m: string) => { sent.push(m); },
      chatSuggestClientCommands: () => clientRows,
      replyPartnerName: (kind: string) => partners[kind] ?? '',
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
function pressKey(r: Rig, k: string, init: Record<string, unknown> = {}): KeyboardEvent {
  const ev = new r.H.win.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }) as KeyboardEvent;
  r.input.dispatchEvent(ev);
  return ev;
}
/** A key released (the caret keys move the caret between the keydown and this). */
function releaseKey(r: Rig, k: string): void {
  r.input.dispatchEvent(new r.H.win.KeyboardEvent('keyup', { key: k, bubbles: true, cancelable: true }));
}
/** Put the caret somewhere and release the mouse, as a click in the field does. */
function clickCaret(r: Rig, at: number): void {
  r.input.setSelectionRange(at, at);
  r.input.dispatchEvent(new r.H.win.MouseEvent('mouseup', { bubbles: true, button: 0 }));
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
    clientRows = CLIENT;
    partners = {};
    r.input.focus();
  });

  it('typing "/r " puts the last teller in the entry, and Enter sends the tell', () => {
    const r = rig!;
    partners = { reply: 'Asha the Bold' };
    typeText(r, '/r');
    expect(r.input.value).toBe('/r');
    typeText(r, '/r ');
    expect(r.input.value).toBe('/tell Asha the Bold, ');
    expect(r.input.selectionStart).toBe(r.input.value.length);
    expect(rowsOf(r)).toEqual([]);
    typeText(r, `${r.input.value}on my way`);
    pressKey(r, 'Enter');
    expect(r.sent).toEqual(['/tell Asha the Bold, on my way']);
  });

  it('under an IME the reply text waits for the end of the composition', () => {
    const r = rig!;
    partners = { reply: 'Asha' };
    r.input.value = '/r ';
    r.input.setSelectionRange(3, 3);
    const composing = new r.H.win.Event('input', { bubbles: true });
    Object.defineProperty(composing, 'isComposing', { value: true });
    r.input.dispatchEvent(composing);
    expect(r.input.value).toBe('/r ');
    r.input.dispatchEvent(new r.H.win.Event('compositionend', { bubbles: true }));
    expect(r.input.value).toBe('/tell Asha, ');
  });

  it('completing /reply from the list, by key or by mouse, puts the last teller in too', () => {
    const r = rig!;
    clientRows = [entry('reply', 'client')];
    partners = { reply: 'Asha' };
    typeText(r, '/rep');
    pressKey(r, 'Tab');
    expect(r.input.value).toBe('/tell Asha, ');
    typeText(r, '/rep');
    rowEls(r)[0].dispatchEvent(new r.H.win.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
    expect(r.input.value).toBe('/tell Asha, ');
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

  it('a modified ArrowUp/ArrowDown (Shift, Ctrl) closes the list, so the input recalls history and no stale row completes over it', () => {
    const r = rig!;
    for (const m of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
      typeText(r, 'first'); pressKey(r, 'Enter');
      typeText(r, 'second'); pressKey(r, 'Enter');
      r.sent.length = 0;
      r.input.focus();
      typeText(r, '/ad');
      expect(rowsOf(r)).toHaveLength(3);
      pressKey(r, 'ArrowUp', m);
      expect(rowsOf(r)).toEqual([]);
      expect(r.input.value).toBe('second'); // GameUI's history recall ran
      // The next Enter sends the recalled text: it must not complete a stale row over it.
      pressKey(r, 'Enter');
      expect(r.sent).toEqual(['second']);
      r.input.focus();
    }
  });

  it('a mouse click that moves the caret out of (or back into) the command word refreshes the list', () => {
    const r = rig!;
    typeText(r, '/adm bob');
    expect(rowsOf(r)).toEqual([]);
    clickCaret(r, 4);
    expect(rowsOf(r)).toEqual(['/adminhelp', '/admin']);
    clickCaret(r, 8);
    expect(rowsOf(r)).toEqual([]);
    clickCaret(r, 2);
    expect(rowsOf(r)).toHaveLength(3); // "/a": admin, adminhelp, advance
    clickCaret(r, 0); // before the "/"
    expect(rowsOf(r)).toEqual([]);
  });

  it('caret keys re-read the word (ArrowLeft into it opens, End out of it closes)', () => {
    const r = rig!;
    typeText(r, '/adm bob');
    r.input.setSelectionRange(4, 4);
    releaseKey(r, 'ArrowLeft');
    expect(rowsOf(r)).toEqual(['/adminhelp', '/admin']);
    r.input.setSelectionRange(8, 8);
    releaseKey(r, 'End');
    expect(rowsOf(r)).toEqual([]);
  });

  it('Escape keeps the list closed through caret keys until the word changes or the input is refocused', () => {
    const r = rig!;
    typeText(r, '/adm');
    pressKey(r, 'Escape');
    expect(rowsOf(r)).toEqual([]);
    for (const k of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
      releaseKey(r, k);
      expect(rowsOf(r)).toEqual([]);
    }
    clickCaret(r, 4);
    expect(rowsOf(r)).toEqual([]);
    typeText(r, '/admi'); // the word changed
    expect(rowsOf(r)).toEqual(['/adminhelp', '/admin']);
    pressKey(r, 'Escape');
    r.input.blur();
    r.input.focus(); // refocus: the dismissal is over
    expect(rowsOf(r)).toEqual(['/adminhelp', '/admin']);
  });

  it('only the primary mouse button completes a row (the others leave the list and the input alone)', () => {
    const r = rig!;
    typeText(r, '/ad');
    const target = rowEls(r).find((e) => (e.firstChild as HTMLElement).textContent === '/advance')!;
    for (const button of [1, 2]) {
      const down = new r.H.win.MouseEvent('mousedown', { bubbles: true, cancelable: true, button }) as MouseEvent;
      target.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true); // focus stays in the input
      expect(r.input.value).toBe('/ad');
      expect(rowsOf(r)).toHaveLength(3);
    }
  });

  it('keys during IME composition are not the popup\'s: it neither moves nor completes nor stops them', async () => {
    const { attachChatCommandSuggest } = await import('../packages/renderer/src/dreamweave/ui/chatCommandSuggestView.js');
    const doc = rig!.H.win.document as Document;
    const field = doc.createElement('input');
    doc.body.appendChild(field);
    const handle = attachChatCommandSuggest(field, { clientCommands: () => CLIENT, serverCommands: () => SERVER, zIndex: '1' });
    try {
      field.focus();
      field.value = '/ad';
      field.setSelectionRange(3, 3);
      field.dispatchEvent(new rig!.H.win.Event('input', { bubbles: true }));
      expect(handle.isOpen).toBe(true);
      const key = (k: string, isComposing: boolean): KeyboardEvent => {
        const ev = new rig!.H.win.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }) as KeyboardEvent;
        Object.defineProperty(ev, 'isComposing', { value: isComposing }); // happy-dom may not carry the init field
        field.dispatchEvent(ev);
        return ev;
      };
      // Control: the same key outside composition is consumed (so a stop below means something).
      expect(key('ArrowUp', false).defaultPrevented).toBe(true);
      const rowsBefore = doc.querySelectorAll('[data-suggest-row]').length;
      for (const k of ['Enter', 'Tab', 'ArrowUp', 'ArrowDown', 'Escape']) {
        expect(key(k, true).defaultPrevented).toBe(false);
      }
      expect(handle.isOpen).toBe(true);
      expect(doc.querySelectorAll('[data-suggest-row]').length).toBe(rowsBefore);
      expect(doc.querySelector('[aria-selected="true"]')).not.toBeNull(); // the highlight from the control press is still there
      expect(field.value).toBe('/ad');
    } finally { handle.destroy(); field.remove(); }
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
    partners = { reply: 'Asha' };
    const r = await mountRig({ edition: 'webac' });
    try {
      r.input.focus();
      typeText(r, '/ad');
      expect(boxOf(r)).toBeNull();
      expect(rowsOf(r)).toEqual([]);
      pressKey(r, 'Enter');
      expect(r.sent).toEqual(['/ad']);
      typeText(r, '/r ');
      expect(r.input.value).toBe('/r ');
    } finally { r.H.teardown(); resetEdition(); }
  });
});
