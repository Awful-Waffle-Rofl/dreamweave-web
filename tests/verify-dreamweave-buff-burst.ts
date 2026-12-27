/**
 * A burst of buffs costs one repaint, not one per message.
 *
 * One use of the Shard of First Light lands 59 buffs, and they expire together: 59 MagicUpdateEnchantment / MagicRemoveEnchantment
 * messages, each with a chat line. Each message used to rebuild the open effects window or character panel (12-15 ms) and lay the chat
 * log out again, which held the page under 10 fps for a second (tools/buff-burst-probe.ts measures it live). What is pinned here:
 *   - StatRefresh: the movement inputs follow every change at once, the panels repaint once per flush;
 *   - the effects window: untouched until the frame's flush, then one build that keeps the rows a change does not touch;
 *   - the chat log: one layout reading per frame, and the reader at the bottom still ends at the bottom;
 *   - trimChatLog's running glyph count agrees with a full count.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { RaiseInFlight } from '../packages/renderer/src/dreamweave/ui/raiseInFlight.js';
import { StatRefresh } from '../packages/renderer/src/dreamweave/ui/statRefresh.js';
import { syncChildren } from '../packages/renderer/src/dreamweave/ui/syncChildren.js';
import { chatLineGlyphs, trimChatLog } from '../packages/renderer/src/era/EraWorldRules.js';
import { FLOATY_CHAT_WINDOWS } from '../packages/renderer/src/ui/FloatyChatModel.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';

const BUFFS = 59;
const FLOATY = FLOATY_CHAT_WINDOWS.find((w) => w.index === 1)!;
const RIGHT_BAR = 0x100004d3;

describe('StatRefresh', () => {
  const make = () => {
    const log: string[] = [];
    return { log, r: new StatRefresh({ applyMovement: () => log.push('move'), sync: () => log.push('sync'), repaint: () => log.push('paint') }) };
  };

  it('a burst of changes moves the movement inputs each time and repaints once', () => {
    const { log, r } = make();
    for (let i = 0; i < BUFFS; i++) r.statsChanged();
    expect(log).toEqual(Array(BUFFS).fill('move'));
    r.flushStatRefresh();
    r.flushStatRefresh();
    expect(log.filter((x) => x === 'paint')).toHaveLength(1);
  });

  it('a panel-only change repaints without touching the movement inputs; no change repaints nothing', () => {
    const { log, r } = make();
    r.flushStatRefresh();
    expect(log).toEqual([]);
    r.panelChanged();
    r.panelChanged();
    r.flushStatRefresh();
    expect(log).toEqual(['sync', 'sync', 'paint']);
  });

  it('a raise is recognised when a kill pays XP in the same frame, because each XP message is synced on its own', () => {
    const player = { pool: 1000n, spent: 50 };
    const raise = new RaiseInFlight(() => {});
    let landed = false;
    const sync = () => { landed = raise.landed(player.pool, () => player.spent) || landed; };
    const r = new StatRefresh({ applyMovement: () => {}, sync, repaint: () => {} });
    sync();
    raise.sent('attribute', 1, player.spent, 200);
    player.pool -= 200n; r.panelChanged(); // the raise is paid for
    player.pool += 75n; r.panelChanged();  // a kill
    player.spent += 200; r.statsChanged(); // the attribute's new record
    sync(); r.flushStatRefresh();          // the frame
    raise.reset();
    expect(landed).toBe(true);
  });

  it('a change made while repainting is not lost: the next frame repaints it', () => {
    let paints = 0;
    const r: StatRefresh = new StatRefresh({ applyMovement: () => {}, sync: () => {}, repaint: () => { if (++paints === 1) r.panelChanged(); } });
    r.panelChanged();
    r.flushStatRefresh();
    r.flushStatRefresh();
    r.flushStatRefresh();
    expect(paints).toBe(2);
  });
});

describe('GameUI under a buff burst', () => {
  let H: GameUIFixture;
  let frames: Array<() => void> = [];
  const runFrame = () => { for (const f of frames.splice(0)) f(); };
  const name = (i: number) => `Buff ${String(i).padStart(2, '0')}`;
  const land = (i: number, duration = 1800) => H.ui.addEnchantment({
    spellId: 1000 + i, layer: 1, name: name(i), iconId: 0, isBeneficial: true, isVitae: false, isCooldown: false,
    duration, startTime: 0, casterGuid: 0,
  });
  const expire = (i: number) => H.ui.removeEnchantment(1000 + i, 1);
  const rows = () => [...H.container.querySelectorAll('[data-effects-panel="positive"] [data-effects-row]')] as HTMLElement[];
  const labels = () => rows().map((r) => (r.querySelector('[data-effects-label]') as HTMLElement).dataset.effectsLabel);

  beforeAll(async () => {
    H = await mountGameUI({ size: { innerWidth: 1600, innerHeight: 900 } });
    H.ui.chatBurstRequestFrame = (cb: () => void) => { frames.push(cb); };
    const doc = H.win.document;
    const handle = (parent: HTMLElement, o?: { subtreeElementId?: number }) => {
      const wrapper = doc.createElement('div');
      parent.appendChild(wrapper);
      const root = doc.createElement('div');
      wrapper.appendChild(root);
      const elements = new Map<number, HTMLElement>();
      const get = elements.get.bind(elements);
      elements.get = (id: number) => {
        let el = get(id);
        if (!el) { el = doc.createElement('div') as HTMLElement; if (id === RIGHT_BAR) el.dataset.rightBar = ''; root.appendChild(el); elements.set(id, el); }
        return el;
      };
      const noop = () => {};
      return {
        root, elements, layout: { elements: new Map() },
        // Floaty 1 gets its right-edge resize bar (a type 9 desc whose property 44 is the right edge).
        descs: new Map(o?.subtreeElementId === FLOATY.elementId
          ? [[RIGHT_BAR, { type: 9, properties: new Map([[44, { valueBool: true }]]), states: new Map() }]] : []),
        setText: noop, setFill: noop, setVisible: noop, setState: noop,
        setPalette: noop, setInteractive: noop, setDraggable: noop, setDropTarget: noop, onClick: noop, resizeSubtree: noop, moveTo: noop,
        bringToFront: noop, destroy: () => wrapper.remove(), close: () => wrapper.remove(),
      };
    };
    H.ui.layoutRenderer = { render: (_id: number, p: HTMLElement, o?: { subtreeElementId?: number }) => handle(p, o), renderPanel: (_id: number, p: HTMLElement) => handle(p) };
    H.ui.optionsSettings.lockUI = false;
    H.ui.renderHUD();
  }, 60_000);
  afterAll(() => H?.teardown());

  describe('the open effects window', () => {
    beforeEach(() => {
      if (H.ui.isEffectsPanelVisible('positive')) H.ui.togglePositiveEffectsPanel();
      H.ui.clearEnchantments();
      H.ui.togglePositiveEffectsPanel();
    });

    it('the landing builds each row once, at the flush', () => {
      const build = vi.spyOn(H.ui, 'buildEffectsRow');
      for (let i = BUFFS - 1; i >= 0; i--) land(i);
      expect(build).not.toHaveBeenCalled();
      H.ui.flushEffectsWindows();
      expect(build).toHaveBeenCalledTimes(BUFFS);
      expect(labels()).toEqual(Array.from({ length: BUFFS }, (_, i) => name(i)));
      H.ui.flushEffectsWindows();
      expect(build).toHaveBeenCalledTimes(BUFFS); // nothing changed: nothing built
      build.mockRestore();
    });

    it('an expiry builds nothing and leaves the other rows in place', () => {
      for (let i = 0; i < BUFFS; i++) land(i);
      H.ui.flushEffectsWindows();
      const before = new Map(rows().map((r) => [r.dataset.effectsRow, r]));
      const build = vi.spyOn(H.ui, 'buildEffectsRow');
      for (let i = 0; i < BUFFS; i += 2) expire(i);
      H.ui.flushEffectsWindows();
      expect(build).not.toHaveBeenCalled();
      expect(labels()).toEqual(Array.from({ length: BUFFS }, (_, i) => name(i)).filter((_, i) => i % 2 === 1));
      for (const r of rows()) expect(r).toBe(before.get(r.dataset.effectsRow));
      for (let i = 1; i < BUFFS; i += 2) expire(i);
      H.ui.flushEffectsWindows();
      expect(rows()).toHaveLength(0);
      build.mockRestore();
    });

    it('one more buff builds one row, in its place', () => {
      for (const i of [1, 2, 4]) land(i);
      H.ui.flushEffectsWindows();
      const build = vi.spyOn(H.ui, 'buildEffectsRow');
      land(3);
      H.ui.flushEffectsWindows();
      expect(build).toHaveBeenCalledTimes(1);
      expect(labels()).toEqual([1, 2, 3, 4].map(name));
      build.mockRestore();
    });

    it('a recast keeps the row and shows the new time, which the 1 s tick then counts down', () => {
      land(1, 100);
      H.ui.flushEffectsWindows();
      const time = () => (rows()[0].querySelector('[data-effects-duration]') as HTMLElement).dataset.effectsDuration;
      const row = rows()[0];
      expect(time()).toMatch(/^1:(40|39)$/);
      land(1, 1800);
      H.ui.flushEffectsWindows();
      expect(rows()[0]).toBe(row);
      expect(time()).toMatch(/^(30:00|29:59)$/);
      const later = Date.now() + 60_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
      H.ui.updateEffectsDurations(); // the 1 s tick
      expect(time()).toMatch(/^(29:00|28:59)$/);
      clock.mockRestore();
    });

    it('the selected row stays selected across other changes, and a kept row still takes a click', () => {
      land(1); land(2);
      H.ui.flushEffectsWindows();
      const click = (i: number) => rows()[i].dispatchEvent(new H.win.MouseEvent('click', { bubbles: true }));
      click(1);
      const selected = rows()[1];
      land(3);
      H.ui.flushEffectsWindows();
      expect(rows()[1]).toBe(selected);
      expect(H.ui.effectsWindows.positive.selectedSpell).toBe(1002);
      click(0);
      expect(H.ui.effectsWindows.positive.selectedSpell).toBe(1001);
    });

    it('a closed window is not built; opening it shows what is in force', () => {
      H.ui.togglePositiveEffectsPanel();
      const build = vi.spyOn(H.ui, 'buildEffectsRow');
      for (let i = 0; i < 3; i++) land(i);
      H.ui.flushEffectsWindows();
      expect(build).not.toHaveBeenCalled();
      H.ui.togglePositiveEffectsPanel();
      expect(labels()).toEqual([0, 1, 2].map(name));
      build.mockRestore();
    });
  });

  describe('the chat log', () => {
    const LINE_PX = 20, VIEW_PX = 100;
    let log: HTMLElement;
    let top = 0, layoutReads = 0;
    const bottom = () => LINE_PX * log.children.length - VIEW_PX;
    beforeEach(() => {
      runFrame();
      log = H.win.document.createElement('div');
      H.container.appendChild(log);
      top = 0;
      Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => VIEW_PX });
      Object.defineProperty(log, 'clientWidth', { configurable: true, get: () => { layoutReads++; return 400; } });
      Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => { layoutReads++; return LINE_PX * log.children.length; } });
      Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => { top = Math.max(0, Math.min(v, bottom())); } });
      vi.spyOn(H.ui, 'chatLogForWindow').mockImplementation((id: unknown) => (id === 8 ? log : null));
      for (let i = 0; i < 10; i++) { H.ui.addSystemMessage(`seed ${i}`); runFrame(); }
      layoutReads = 0;
      return () => { runFrame(); vi.restoreAllMocks(); log.remove(); };
    });

    it('sixty lines in one frame read the layout as often as one line does, plus the final scroll', () => {
      H.ui.addSystemMessage('one line');
      runFrame();
      const single = layoutReads;
      expect(single).toBeGreaterThan(0); // the control: the stub does count
      layoutReads = 0;
      for (let i = 0; i < 60; i++) H.ui.addSystemMessage(`burst ${i}`);
      runFrame();
      expect(layoutReads).toBeLessThanOrEqual(single + 1);
      expect(log.children).toHaveLength(71);
      expect(top).toBe(bottom());
    });

    it('a lone line is scrolled to at once, without waiting for a frame', () => {
      H.ui.addSystemMessage('one line');
      expect(top).toBe(bottom());
    });

    it('paging up in the same frame as a burst is not undone; until then the log counts as at its bottom', () => {
      vi.spyOn(H.ui, 'activeChatLog').mockReturnValue(log);
      for (let i = 0; i < 20; i++) H.ui.addSystemMessage(`burst ${i}`);
      expect(top).toBeLessThan(bottom()); // the scroll is still owed
      expect(H.ui.chatWasAtBottom(log)).toBe(true);
      H.ui.scrollChatPanel(-1);
      const paged = top;
      expect(paged).toBe(bottom() - Math.round(VIEW_PX * 0.9));
      runFrame();
      expect(top).toBe(paged);
    });

    it('a floaty window resized while its burst still owes a scroll stays pinned at the new width', () => {
      vi.restoreAllMocks();
      const inst = H.ui.floatyInstanceByIndex(FLOATY.index);
      const el = inst.logEl as HTMLElement;
      let rowPx = LINE_PX, at = 0;
      const end = () => rowPx * el.children.length - VIEW_PX;
      Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => VIEW_PX });
      Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => rowPx * el.children.length });
      Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => at, set: (v: number) => { at = Math.max(0, Math.min(v, end())); } });
      for (let i = 0; i < 20; i++) H.ui.appendLineToTab(FLOATY.windowId, () => H.win.document.createElement('p'));
      expect(at).toBeLessThan(end() - LINE_PX); // the scroll is still owed when the drag starts
      const mouse = (type: string, x: number) => new H.win.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 0 });
      inst.panelEl.querySelector('[data-right-bar]').dispatchEvent(mouse('mousedown', 100));
      runFrame();
      rowPx = 2 * LINE_PX; // narrower: every line wraps in two
      H.win.document.dispatchEvent(mouse('mousemove', 60));
      expect(at).toBe(end());
      H.win.document.dispatchEvent(mouse('mouseup', 60));
    });

    it('a log re-wrapped mid-burst drops the old width: the next line reads the new one', () => {
      let width = 400;
      Object.defineProperty(log, 'clientWidth', { configurable: true, get: () => width });
      const wraps = vi.spyOn(H.ui, 'buildSystemChatLine');
      H.ui.addSystemMessage('first'); H.ui.addSystemMessage('second');
      width = 200;
      H.ui.rewrapChatLog(log);
      expect(top).toBe(bottom()); // the scroll the second line was owed
      H.ui.addSystemMessage('third');
      expect(wraps.mock.calls.map((c) => c[3])).toEqual([400, 400, 200]);
    });

    it('a reader scrolled up stays put through a burst, and the next frame reads the position again', () => {
      top = 0;
      for (let i = 0; i < 60; i++) H.ui.addSystemMessage(`burst ${i}`);
      runFrame();
      expect(top).toBe(0);
      top = bottom();
      H.ui.addSystemMessage('back at the bottom');
      expect(top).toBe(bottom());
    });
  });
});

describe('syncChildren', () => {
  let H: GameUIFixture;
  beforeAll(async () => { H = await mountGameUI(); }, 60_000);
  afterAll(() => H?.teardown());
  const make = (...ids: string[]) => ids.map((id) => { const el = H.win.document.createElement('i') as HTMLElement; el.id = id; return el; });
  const ids = (p: Element) => [...p.children].map((c) => c.id).join('');

  it('removing from the middle re-inserts nothing; an insert moves one node; a reorder ends in order', () => {
    const parent = H.win.document.createElement('div') as HTMLElement;
    const [a, b, c, d, e] = make('a', 'b', 'c', 'd', 'e');
    syncChildren(parent, [a, b, c, d]);
    expect(ids(parent)).toBe('abcd');
    const insert = vi.spyOn(parent, 'insertBefore');
    syncChildren(parent, [a, c, d]);
    expect(ids(parent)).toBe('acd');
    expect(insert).toHaveBeenCalledTimes(0);
    syncChildren(parent, [a, c, e, d]);
    expect(ids(parent)).toBe('aced');
    expect(insert).toHaveBeenCalledTimes(1);
    syncChildren(parent, [d, e, a, c]);
    expect(ids(parent)).toBe('deac');
    syncChildren(parent, []);
    expect(parent.childNodes).toHaveLength(0);
  });
});

describe('trimChatLog keeps a running glyph count', () => {
  let H: GameUIFixture;
  beforeAll(async () => { H = await mountGameUI(); }, 60_000);
  afterAll(() => H?.teardown());
  const CAP = { unit: 'glyphs' as const, max: 1000, trimTo: 750 };

  it('trims the same lines as counting the whole log on every line does, through a clear and an untrimmed append', () => {
    const doc = H.win.document;
    const log = doc.createElement('div') as HTMLElement;
    const line = (n: number) => { const el = doc.createElement('p') as HTMLElement; el.dataset.chatText = 'x'.repeat(n); return el; };
    let model: number[] = []; // each kept line's glyphs, trimmed by the plain rule
    let trims = 0;
    const append = (n: number, trim = true) => {
      log.appendChild(line(n));
      model.push(n + 1);
      if (!trim) return;
      trimChatLog(log, CAP);
      let total = model.reduce((a, b) => a + b, 0);
      if (total > CAP.max) { trims++; while (total > CAP.trimTo && model.length > 1) total -= model.shift()!; }
      expect([...log.children].map(chatLineGlyphs)).toEqual(model);
    };
    for (let i = 0; i < 120; i++) append((i * 37) % 90);
    expect(trims).toBeGreaterThan(2);
    log.replaceChildren(); model = [];
    for (let i = 0; i < 40; i++) append((i * 53) % 120);
    append(400, false); append(30);
    append(5000); // one line past the cap on its own stays
    append(10);
  });
});
