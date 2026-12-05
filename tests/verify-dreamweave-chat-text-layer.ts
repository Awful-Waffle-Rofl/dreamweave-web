/**
 * DreamWeave chat text layer (pure core + the DOM wrapper): selectable chat text and clickable player names.
 * The GameUI wiring (rows, edition guard, click-to-tell, key routing) is in verify-dreamweave-chat-select-click-tell.ts.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import {
  chatTextFromNodes, findNameInLines, findNameRange, formatNameRange, isPlayerGuid, joinCopyTokens, layoutChatRun,
  parseNameRange, senderLinkName, spanScale, wrapChatRun, type ChatMetrics,
} from '../packages/renderer/src/dreamweave/ui/chatTextLayer.js';
import { chatContextMenuAllowed, chatCopyChordActive, chatSelection, textFocusedFor } from '../packages/renderer/src/dreamweave/ui/chatSelection.js';

/** 6 px per character, 16 px rows, greedy word wrap: simple enough to compute expected values by hand. */
const metrics: ChatMetrics = {
  lineHeight: 16,
  measureText: (t) => t.length * 6,
  wrapLines(text, maxWidth) {
    const out: string[] = [];
    let cur = '';
    text.split(' ').forEach((word, i) => {
      const test = i === 0 ? word : `${cur} ${word}`;
      if (test.length * 6 > maxWidth && cur) { out.push(cur); cur = word; } else cur = test;
    });
    out.push(cur);
    return out;
  },
};

describe('chat text layer: pure core', () => {
  it('spanScale stretches the native width to the drawn width, and is 1 for a degenerate measure', () => {
    expect(spanScale(60, 40)).toBeCloseTo(1.5);
    expect(spanScale(60, 0)).toBe(1);
    expect(spanScale(0, 40)).toBe(1);
  });

  it('isPlayerGuid is exactly 0x50000000-0x5FFFFFFF', () => {
    expect(isPlayerGuid(0x50000000)).toBe(true);
    expect(isPlayerGuid(0x5fffffff)).toBe(true);
    expect(isPlayerGuid(0x4fffffff)).toBe(false);
    expect(isPlayerGuid(0x60000000)).toBe(false);
    expect(isPlayerGuid(0x7a000001)).toBe(false);
  });

  it('senderLinkName: players and guid-less channel senders link; NPCs, yourself and blanks do not', () => {
    expect(senderLinkName({ name: 'Bob', guid: 0x50000123 })).toBe('Bob');
    expect(senderLinkName({ name: 'Bob', guid: 0, guidUnknown: true })).toBe('Bob');   // channel broadcast: name only
    expect(senderLinkName({ name: 'Bob', guid: 0 })).toBeNull();            // guid 0 from say / tell / Turbine is NOT a player
    expect(senderLinkName({ name: 'Bob', guid: 0x7a000001 })).toBeNull();   // an NPC
    expect(senderLinkName({ name: 'Bob', guid: 0x50000123, self: true })).toBeNull();
    expect(senderLinkName({ name: 'bob', guid: 0, guidUnknown: true }, 'Bob')).toBeNull();   // own name, any case
    expect(senderLinkName({ name: '  ', guid: 0x50000123 })).toBeNull();
    expect(senderLinkName(null)).toBeNull();
    expect(senderLinkName({ name: '+Admin', guid: 0x50000123 })).toBe('+Admin');
  });

  it('findNameRange: start of line, inside a [Label] line, absent, twice (first only)', () => {
    expect(findNameRange('Bob tells you, "hi"', 'Bob')).toEqual({ start: 0, end: 3 });
    expect(findNameRange('[Fellowship] Bob says, "hi"', 'Bob')).toEqual({ start: 13, end: 16 });
    expect(findNameRange('Alice says, "hi"', 'Bob')).toBeNull();
    expect(findNameRange('Bob says, "Bob is great"', 'Bob')).toEqual({ start: 0, end: 3 });
  });

  it('findNameRange skips the bracketed label and glued matches: "Fellow" is not "[Fellowship]" or "Fellowes"', () => {
    expect(findNameRange('[Fellowship] Fellow says, "x"', 'Fellow')).toEqual({ start: 13, end: 19 });
    expect(findNameRange('Fellowes says, "Fellow"', 'Fellow')).toEqual({ start: 16, end: 22 });
    expect(findNameRange('Bobby says, "x"', 'Bob')).toBeNull();
  });

  it('findNameRange keeps a leading + and names with spaces and apostrophes', () => {
    expect(findNameRange('+Admin tells you, "hi"', '+Admin')).toEqual({ start: 0, end: 6 });
    expect(findNameRange("Lord O'Neil says, \"hi\"", "Lord O'Neil")).toEqual({ start: 0, end: 11 });
  });

  it('findNameInLines returns the first line holding the name', () => {
    expect(findNameInLines(['no', 'Bob says', 'Bob again'], 'Bob')).toEqual({ line: 1, range: { start: 0, end: 3 } });
    expect(findNameInLines(['no', 'nope'], 'Bob')).toBeNull();
  });

  it('the name range survives its data attribute', () => {
    expect(parseNameRange(formatNameRange({ start: 3, end: 9 }))).toEqual({ start: 3, end: 9 });
    expect(parseNameRange(undefined)).toBeNull();
    expect(parseNameRange('5,5')).toBeNull();
    expect(parseNameRange('x')).toBeNull();
  });

  it('layoutChatRun: an unwrapped run is one line; the name splits it into three pieces at the font advances', () => {
    const lines = layoutChatRun('Bob says hi', metrics, 1, undefined, { start: 0, end: 3 });
    expect(lines).toHaveLength(1);
    expect(lines[0].top).toBe(0);
    expect(lines[0].pieces).toEqual([
      { text: 'Bob', name: true, left: 0, width: 18 },
      { text: ' says hi', name: false, left: 18, width: 48 },
    ]);
  });

  it('layoutChatRun: a name in the middle gets a piece either side; no name is a single piece', () => {
    const mid = layoutChatRun('[F] Bob says', metrics, 1, undefined, { start: 4, end: 7 })[0].pieces;
    expect(mid.map((p) => [p.text, p.name, p.left])).toEqual([['[F] ', false, 0], ['Bob', true, 24], [' says', false, 42]]);
    expect(layoutChatRun('plain text', metrics, 1, undefined, null)[0].pieces).toHaveLength(1);
  });

  it('layoutChatRun: a wrapped run has one line per wrap, 16 px apart, and a name that wraps is clipped to each line', () => {
    // 60 px wide = 10 chars: "aaaa bbbb" / "cccc dddd" / "eeee"
    const lines = layoutChatRun('aaaa bbbb cccc dddd eeee', metrics, 1, 60, null);
    expect(lines.map((l) => l.pieces.map((p) => p.text).join(''))).toEqual(['aaaa bbbb', 'cccc dddd', 'eeee']);
    expect(lines.map((l) => l.top)).toEqual([0, 16, 32]);
    // A name range across the break ("bbbb cccc" = 5..14) shows as name pieces on lines 0 and 1.
    const split = layoutChatRun('aaaa bbbb cccc dddd eeee', metrics, 1, 60, { start: 5, end: 14 });
    expect(split[0].pieces.filter((p) => p.name).map((p) => p.text)).toEqual(['bbbb']);
    expect(split[1].pieces.filter((p) => p.name).map((p) => p.text)).toEqual(['cccc']);
  });

  it('joinCopyTokens: wrapped lines rejoin with a space, runs and rows with a newline, a stamp joins its text', () => {
    const t = (text: string, line = 0) => ({ kind: 'piece' as const, text, line });
    expect(joinCopyTokens([{ kind: 'row' }, { kind: 'run' }, t('aaaa bbbb', 0), t('cccc', 1)])).toBe('aaaa bbbb cccc');
    expect(joinCopyTokens([{ kind: 'row' }, { kind: 'run' }, t('Bob', 0), t(' says hi', 0)])).toBe('Bob says hi');
    expect(joinCopyTokens([
      { kind: 'row' }, { kind: 'run', join: true }, t('[12:00:01] '), { kind: 'run' }, t('line one'), { kind: 'run' }, t('line two'),
      { kind: 'row' }, { kind: 'run' }, t('next row'),
    ])).toBe('[12:00:01] line one\nline two\nnext row');
    expect(joinCopyTokens([])).toBe('');
  });
});

describe('chat text layer: DOM wrapper', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let win: any;
  beforeAll(async () => {
    win = await loadDomWindow();
    const g = globalThis as Record<string, unknown>;
    g.document = win.document;
    g.window = win;
  });

  function canvasRun(text: string, w = 200, h = 16): HTMLElement {
    const c = win.document.createElement('canvas') as HTMLCanvasElement;
    c.width = w; c.height = h;
    c.style.width = `${w}px`; c.style.height = `${h}px`;
    c.dataset.acFont = 'chat';
    c.dataset.acChatText = text;
    c.dataset.acChatColor = '#fff';
    c.dataset.acChatScale = '1';
    c.dataset.acRunText = text;
    return c;
  }

  const opts = (text: string, extra = {}) => ({
    text, scale: 1, wrapWidth: undefined, metrics, measureNative: (t: string, px: number) => t.length * px * 0.5, ...extra,
  });

  it('wraps the canvas: re-draw keys move to the wrapper, the canvas is user-select none, the layer text equals the run text', () => {
    const run = canvasRun('Bob says hi');
    const wrap = wrapChatRun(run, opts('Bob says hi'));
    expect(wrap.className).toBe('dw-chat-run');
    expect(wrap.dataset.acChatText).toBe('Bob says hi');
    expect(wrap.dataset.acFont).toBe('chat');
    expect(run.dataset.acChatText).toBeUndefined();       // only the wrapper matches [data-ac-chat-text]
    expect(run.dataset.acRunText).toBe('Bob says hi');    // diagnostics still read the canvas
    expect(run.style.userSelect).toBe('none');
    const layer = wrap.querySelector('.dw-chat-tl') as HTMLElement;
    expect(layer.textContent).toBe('Bob says hi');
    expect(wrap.querySelector('canvas')).toBe(run);
  });

  it('each span is stretched to the width its piece was drawn at (6 px/char vs a 6.4 px/char native font)', () => {
    const wrap = wrapChatRun(canvasRun('Bob says'), opts('Bob says'));
    const span = wrap.querySelector('.dw-tl-p') as HTMLElement;
    // fontPx = round(16 * 0.8) = 13; native width = 8 chars * 13 * 0.5 = 52; drawn width = 48
    expect(span.style.transform).toBe(`scaleX(${48 / 52})`);
    expect(span.style.left).toBe('0px');
    expect(span.style.top).toBe('0px');
    expect(span.style.lineHeight).toBe('16px');
  });

  it('a named run gets a .dw-chat-name span; click runs onName with the whole name when nothing is selected', () => {
    const clicked: string[] = [];
    const wrap = wrapChatRun(canvasRun('Bob says hi'), opts('Bob says hi', { name: { start: 0, end: 3 }, onName: (n: string) => clicked.push(n) }));
    expect(wrap.dataset.dwChatName).toBe('0,3');
    const names = Array.from(wrap.querySelectorAll('.dw-chat-name')) as HTMLElement[];
    expect(names.map((n) => n.textContent)).toEqual(['Bob']);
    names[0].dispatchEvent(new win.MouseEvent('click', { bubbles: true, button: 0 }));
    expect(clicked).toEqual(['Bob']);
  });

  it('a click that ends a drag (text selected) does not start a tell, and a non-primary button does not either', () => {
    const clicked: string[] = [];
    const wrap = wrapChatRun(canvasRun('Bob says hi'), opts('Bob says hi', { name: { start: 0, end: 3 }, onName: (n: string) => clicked.push(n) }));
    win.document.body.appendChild(wrap);
    const name = wrap.querySelector('.dw-chat-name') as HTMLElement;
    const sel = win.document.getSelection();
    sel.selectAllChildren(wrap.querySelector('.dw-chat-tl'));
    expect(sel.isCollapsed).toBe(false);
    name.dispatchEvent(new win.MouseEvent('click', { bubbles: true, button: 0 }));
    expect(clicked).toEqual([]);
    sel.removeAllRanges();
    name.dispatchEvent(new win.MouseEvent('click', { bubbles: true, button: 2 }));
    expect(clicked).toEqual([]);
    wrap.remove();
  });

  it('a wrapped name is clicked as the whole name, not the half on that line', () => {
    const clicked: string[] = [];
    const text = 'aaaa bbbb cccc dddd eeee';
    const wrap = wrapChatRun(canvasRun(text, 60, 48), opts(text, { wrapWidth: 60, name: { start: 5, end: 14 }, onName: (n: string) => clicked.push(n) }));
    const names = Array.from(wrap.querySelectorAll('.dw-chat-name')) as HTMLElement[];
    expect(names.map((n) => n.textContent)).toEqual(['bbbb', 'cccc']);
    names[1].dispatchEvent(new win.MouseEvent('click', { bubbles: true, button: 0 }));
    expect(clicked).toEqual(['bbbb cccc']);
  });

  it('chatTextFromNodes copies a multi-row selection as one line per row, wrapped lines rejoined, stamp joined', () => {
    const doc = win.document as Document;
    const log = doc.createElement('div');
    const row = (stamp: string | null, ...runs: Array<[string, number?]>) => {
      const r = doc.createElement('div');
      r.dataset.chatText = 'x';
      if (stamp) {
        const s = wrapChatRun(canvasRun(stamp), opts(stamp));
        s.dataset.dwStamp = '1';
        r.appendChild(s);
      }
      for (const [t, wrapW] of runs) {
        r.appendChild(wrapChatRun(canvasRun(t, 200, 48), opts(t, { wrapWidth: wrapW })));
      }
      return r;
    };
    log.append(
      row('[10:00:00] ', ['Bob tells you, "hi"']),
      row(null, ['aaaa bbbb cccc dddd eeee', 60]),
      row(null, ['first line'], ['second line']),
    );
    expect(chatTextFromNodes(log)).toBe('[10:00:00] Bob tells you, "hi"\naaaa bbbb cccc dddd eeee\nfirst line\nsecond line');
  });

  it('chatCopyChordActive / chatContextMenuAllowed need a non-empty selection inside a chat layer', () => {
    const doc = win.document as Document;
    const wrap = wrapChatRun(canvasRun('Bob says hi'), opts('Bob says hi'));
    doc.body.appendChild(wrap);
    const outside = doc.createElement('p');
    outside.textContent = 'not chat';
    doc.body.appendChild(outside);
    const ctrlC = { key: 'c', code: 'KeyC', ctrlKey: true };
    const sel = doc.getSelection()!;
    sel.removeAllRanges();
    expect(chatCopyChordActive(ctrlC, doc)).toBe(false);                 // nothing selected
    sel.selectAllChildren(wrap.querySelector('.dw-chat-tl')!);
    expect(chatCopyChordActive(ctrlC, doc)).toBe(true);
    expect(chatCopyChordActive({ key: 'C', code: 'KeyC', metaKey: true }, doc)).toBe(true);
    expect(chatCopyChordActive({ key: 'c', code: 'KeyC' }, doc)).toBe(false);          // plain C: Strafe Right stays
    expect(chatCopyChordActive({ key: 'c', code: 'KeyC', ctrlKey: true, altKey: true }, doc)).toBe(false);
    expect(chatCopyChordActive({ key: 'v', code: 'KeyV', ctrlKey: true }, doc)).toBe(false);
    expect(chatContextMenuAllowed(wrap.querySelector('.dw-tl-p'), doc)).toBe(true);
    expect(chatContextMenuAllowed(outside, doc)).toBe(false);
    sel.selectAllChildren(outside);                                      // a selection outside chat
    expect(chatCopyChordActive(ctrlC, doc)).toBe(false);
    expect(chatContextMenuAllowed(wrap.querySelector('.dw-tl-p'), doc)).toBe(false);
    sel.removeAllRanges();
    wrap.remove();
    outside.remove();
  });

  it('the document copy handler puts the row-aware text on the clipboard and cancels the default', () => {
    const doc = win.document as Document;
    const log = doc.createElement('div');
    log.className = 'layout-scroll-content';
    for (const t of ['one', 'two']) {
      const r = doc.createElement('div');
      r.dataset.chatText = t;
      r.appendChild(wrapChatRun(canvasRun(t), opts(t)));
      log.appendChild(r);
    }
    doc.body.appendChild(log);
    const sel = doc.getSelection()!;
    sel.selectAllChildren(log);
    const stored: Record<string, string> = {};
    const ev = new win.Event('copy', { bubbles: true, cancelable: true });
    (ev as unknown as { clipboardData: unknown }).clipboardData = { setData: (k: string, v: string) => { stored[k] = v; } };
    doc.dispatchEvent(ev);
    expect(stored['text/plain']).toBe('one\ntwo');
    expect(ev.defaultPrevented).toBe(true);
    // A selection outside chat is left to the browser.
    const p = doc.createElement('p'); p.textContent = 'elsewhere'; doc.body.appendChild(p);
    sel.selectAllChildren(p);
    const ev2 = new win.Event('copy', { bubbles: true, cancelable: true });
    (ev2 as unknown as { clipboardData: unknown }).clipboardData = { setData: () => { throw new Error('must not write'); } };
    doc.dispatchEvent(ev2);
    expect(ev2.defaultPrevented).toBe(false);
    sel.removeAllRanges(); log.remove(); p.remove();
  });

  it('the injected stylesheet makes the text spans hit-testable even when the log is click-through', () => {
    wrapChatRun(canvasRun('x'), opts('x'));
    const css = win.document.getElementById('dw-chat-text-layer-style')?.textContent ?? '';
    const rule = /\.dw-tl-p\{[^}]*\}/.exec(css)?.[0] ?? '';
    expect(rule).toContain('pointer-events:auto');
    expect(rule).toContain('user-select:text');
  });

  describe('a stale chat selection never takes the keyboard from a field or from a removed row', () => {
    const ctrlC = { key: 'c', code: 'KeyC', ctrlKey: true };
    const setup = () => {
      const doc = win.document as Document;
      const wrap = wrapChatRun(canvasRun('Bob says hi'), opts('Bob says hi'));
      doc.body.appendChild(wrap);
      const input = doc.createElement('input');
      doc.body.appendChild(input);
      doc.getSelection()!.selectAllChildren(wrap.querySelector('.dw-chat-tl')!);
      return { doc, wrap, input };
    };

    it('input focused + a chat selection left behind: no chord, no selection, the copy event is not prevented', () => {
      const { doc, wrap, input } = setup();
      expect(chatSelection(doc)).not.toBeNull();
      input.focus();
      expect(doc.activeElement).toBe(input);
      expect(chatSelection(doc)).toBeNull();
      expect(chatCopyChordActive(ctrlC, doc)).toBe(false);
      const ev = new win.Event('copy', { bubbles: true, cancelable: true });
      (ev as unknown as { clipboardData: unknown }).clipboardData = { setData: () => { throw new Error('must not write'); } };
      doc.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
      input.blur();
      expect(chatSelection(doc)).not.toBeNull();   // control: the guard is the focus, nothing else
      wrap.remove(); input.remove(); doc.getSelection()!.removeAllRanges();
    });

    it('a selection whose rows were trimmed away (disconnected) is not a chat selection', () => {
      const { doc, wrap, input } = setup();
      const sel = doc.getSelection()!;
      const range = sel.getRangeAt(0);
      wrap.remove();                                  // the log trimmed the row; keep the range object
      sel.removeAllRanges(); sel.addRange(range);
      if (sel.rangeCount > 0 && !sel.isCollapsed) {
        expect(range.commonAncestorContainer.isConnected).toBe(false);
        expect(chatSelection(doc)).toBeNull();
        expect(chatCopyChordActive(ctrlC, doc)).toBe(false);
      }
      input.remove(); sel.removeAllRanges();
    });

    it('textFocusedFor: the game\'s own text focus, or the copy chord over chat text in DreamWeave only', () => {
      const { doc, wrap, input } = setup();
      expect(textFocusedFor(ctrlC, doc, false, true)).toBe(true);
      expect(textFocusedFor(ctrlC, doc, false, false)).toBe(false);      // upstream edition: never
      expect(textFocusedFor({ key: 'c', code: 'KeyC' }, doc, false, true)).toBe(false);   // plain C stays the game's
      expect(textFocusedFor({ key: 'c', code: 'KeyC' }, doc, true, false)).toBe(true);    // a focused field always wins
      input.focus();
      expect(textFocusedFor(ctrlC, doc, false, true)).toBe(false);       // stale selection + focused input: not the chord
      wrap.remove(); input.remove(); doc.getSelection()!.removeAllRanges();
    });
  });
});
