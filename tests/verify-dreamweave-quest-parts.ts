/**
 * DreamWeave quests: a step with parts (2a to 2d, any order), quest tracker wire v10. Real parser, feed, store, view model, Quests & Pins
 * window, Directions and pin watch; only the nav feed is a recorder with an injected clock (pending on Start, the route when the test
 * answers, Cleared(Stopped) on Stop, as the real feed publishes). Every quest here is made up.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { qpDeps } from './_harness/questsPins.js';
import { NavStore } from './_harness/navMessageStore.js';
import { START_WAIT_MS } from '../packages/renderer/src/dreamweave/nav/navFeed.js';
import { type NavState } from '../packages/renderer/src/dreamweave/nav/navStore.js';
import { NavClearReason, parseNavRoute, type NavRouteMsg } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { createMemoryCatalogCache } from '../packages/renderer/src/dreamweave/quests/questCatalogCache.js';
import { QuestDirections } from '../packages/renderer/src/dreamweave/quests/questDirections.js';
import { QuestPinWatch } from '../packages/renderer/src/dreamweave/quests/questPin.js';
import { QUEST_TRACKER_UPDATE, parseQuestTrackerUpdate, type QuestTrackerTracker } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { QuestTrackerFeed } from '../packages/renderer/src/dreamweave/quests/questTrackerFeed.js';
import { buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { QUESTS_PINS_ROOT_ID, QuestsPinsPanel, type QuestsPinsInput } from '../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import { DEFAULT_QP_UI, NAV_PENDING_TEXT } from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';

// ---------------------------------------------------------------- the v10 body
// HAND-ASSEMBLED from the design's "Wire: quest tracker v10" table. SWAP POINT: replace `trackerBytes` (only) with the server's golden
// bytes once they exist; the tests read everything else from the parsed message.

const QID = 'PartSample';
const u16 = (n: number): number[] => [n & 0xff, (n >> 8) & 0xff];
const u32 = (n: number): number[] => [...u16(n & 0xffff), ...u16(n >>> 16)];
const f32 = (n: number): number[] => [...new Uint8Array(new Float32Array([n]).buffer)];
const str = (s: string): number[] => { const b = [...new TextEncoder().encode(s)]; return [...u16(b.length), ...b]; };
const block = (b: number[]): number[] => [...u16(b.length), ...b];

const TODO = 0, CURRENT = 1, DONE = 2, HIDDEN = 3;
const stepBytes = (state: number, text: string): number[] => block([state, 0, ...str(text)]);

interface Body {
  version?: number; anyOrder?: boolean; mask?: number; current?: number; parts?: number[]; questId?: string; step?: number;
  /** Cuts the u32 placeMask off the block (a damaged v10 block). */
  noMask?: boolean; extra?: number[];
}

/** Step 2 of 3 holds four parts; by default part 2a is current, 2d is done, and 2a, 2b and 2c have places (2c's text does, mask bit 2). */
function trackerBytes(o: Body = {}): Uint8Array {
  const version = o.version ?? 10;
  const current = o.current ?? 0;
  const at = o.step ?? 1;
  const states = o.parts ?? [TODO, TODO, TODO, DONE];
  const texts = ['Mine: take Page 1.', 'Vendor house: buy Page 2.', 'Camp: take Page 3.', 'Tower: take Page 4.'];
  const quest = [
    1, 1, at, 0, ...u32(0), ...str(o.questId ?? QID), ...str('Part Sample'), ...str(''), ...str(''),
    ...u16(0), ...u16(0), 0, 0, 0, 0,
  ];
  const steps = [0, 1, 2].flatMap((i) => stepBytes(i < at ? DONE : i === at ? CURRENT : TODO, `Step ${i + 1} text`));
  const pin = [1, 0, ...u32(1), ...f32(current + 1), ...f32(1), ...f32(1), ...u16(0), ...str(`Part ${current + 1} place`), ...str('')];
  const sub = [
    at, current, states.length, o.anyOrder === false ? 0 : 1, ...str(QID), ...str('In any order'),
    ...states.flatMap((s, i) => stepBytes(i === current ? CURRENT : s, texts[i]!)),
    ...(version >= 10 && !o.noMask ? u32(o.mask ?? 0b0111) : []), ...(o.extra ?? []),
  ];
  return Uint8Array.from([...u32(version), 0, 0, ...u16(3), ...u32(1795000000), ...block(quest), ...steps, ...block(pin), ...block(sub)]);
}

const parsed = (b: Uint8Array): QuestTrackerTracker => {
  const r = parseQuestTrackerUpdate(b);
  if (!r.ok || r.msg.kind !== 'tracker') throw new Error(r.ok ? r.msg.kind : `${r.error.reason}: ${r.error.detail}`);
  return r.msg;
};

// ---------------------------------------------------------------- the rig

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const goldenLine = /^snapshot: ([0-9a-f]+)$/m.exec(readFileSync(resolve(__dirname, 'fixtures/dreamweave-nav-route-v1-golden.hex'), 'utf8'))![1]!;
const golden = parseNavRoute(fromHex(goldenLine));
if (!golden.ok || golden.msg.kind !== 'snapshot') throw new Error('golden snapshot does not parse');
const GOLDEN: NavRouteMsg = golden.msg;
const routeState = (indicator: number): NavState => { const s = new NavStore(); s.apply({ ...GOLDEN, indicator, current: 0 }); return s.state; };

async function make(expanded = true, first: Body | null = {}) {
  const win = await loadDomWindow();
  const doc: Document = win.document;
  const sent: Uint8Array[] = [];
  const calls: string[] = [];
  let now = 1000;
  let navState: NavState = { kind: 'none' };
  const store = new QuestTrackerStore(() => 0);
  const feed = new QuestTrackerFeed({ store, send: (b) => { sent.push(b); }, log: () => {}, nowMs: () => now, catalogCache: createMemoryCatalogCache(), schedule: () => () => {} });
  feed.subscribeOnce();
  const directions = new QuestDirections({
    nav: () => navState,
    start: () => { calls.push('start'); navState = { kind: 'pending', indicator: 0 }; return true; },
    stop: () => {
      calls.push('stop');
      if (navState.kind === 'pending' || navState.kind === 'route') navState = { kind: 'cleared', indicator: navState.indicator, reason: NavClearReason.Stopped };
    },
    now: () => now,
    tripRunning: () => false,
    choosePart: (i, p, id) => feed.choosePart(i, p, id),
  });
  const panel = new QuestsPinsPanel(doc, doc.body, qpDeps({ loadUi: () => ({ ...DEFAULT_QP_UI, stepsFor: expanded ? QID : '' }), nav: { state: () => navState, version: () => 0 }, directions }));
  const watch = new QuestPinWatch({ isDreamWeave: () => true, store, panel, directions });
  const input = (): QuestsPinsInput => ({ tracker: buildTrackerView(store.tracker, store.disabled, 0), pins: { rows: [], enabled: false } });
  /** One frame: the pin watch (which syncs Directions), then the window. */
  const frame = () => { const pin = watch.get(); panel.update(now, store.revision, watch.version, input); return pin; };
  const receive = (o: Body = {}) => {
    feed.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: QUEST_TRACKER_UPDATE, payload: trackerBytes(o) } });
    return frame();
  };
  const q = (sel: string) => [...doc.getElementById(QUESTS_PINS_ROOT_ID)!.querySelectorAll<HTMLElement>(sel)];
  const buttons = () => q('[data-directions]');
  const button = (part: number) => buttons().find((b) => b.dataset.directions === `1.${part}`)!;
  const press = (part: number) => { button(part).click(); frame(); };
  const starts = () => calls.filter((c) => c === 'start').length;
  /** The op 12 requests sent: [page, questId]. */
  const chosen = () => sent.filter((b) => b[8] === 12).map((b): [number, string] => [b[10]! | (b[11]! << 8), new TextDecoder().decode(b.subarray(14))]);
  const elapse = (ms: number) => { now += ms; return frame(); };
  if (first) receive(first);
  return {
    doc, store, feed, directions, calls, q, buttons, button, press, receive, frame, starts, chosen,
    pressed: () => buttons().filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.directions),
    legs: () => q('.dwqp-legs').map((e) => e.dataset.legs),
    elapse,
    setNav: (s: NavState) => { navState = s; },
    /** The server's route for the Start that is pending. */
    answer: () => { expect(navState.kind).toBe('pending'); navState = routeState(0); return elapse(1000); },
  };
}
const rowKey = (e: HTMLElement): string | undefined => (e.classList.contains('dwqp-sub') ? `s${e.dataset.sub}` : e.dataset.step);

// ---------------------------------------------------------------- 1. parse

describe('quest tracker wire v10: the sub-steps block', () => {
  it('reads flags and placeMask, and ignores bytes appended after the mask', () => {
    const s = parsed(trackerBytes({ mask: 0x80000005, extra: [9, 9, 9] })).subSteps!;
    expect([s.anyOrder, s.placeMask]).toEqual([true, 0x80000005]);
    expect(s.steps.map((x) => x.state)).toEqual(['current', 'todo', 'todo', 'done']);
    expect(parsed(trackerBytes({ anyOrder: false })).subSteps!.anyOrder).toBe(false);
  });

  it('below 10 the flags byte means nothing and there is no mask', () => {
    const t = parsed(trackerBytes({ version: 9, anyOrder: true }));
    expect([t.version, t.subSteps!.anyOrder, t.subSteps!.placeMask]).toEqual([9, false, 0]);
  });

  it('a v10 block too short for the mask costs the sub-steps, like any damage inside it', () => {
    const t = parsed(trackerBytes({ noMask: true }));
    expect(t.subSteps).toBeNull();
    expect(t.steps).toHaveLength(3);
    expect(t.pin).not.toBeNull();
    expect(parsed(trackerBytes({ noMask: true, extra: [1, 2, 3] })).subSteps).toBeNull();
  });
});

// ---------------------------------------------------------------- 2. feed

describe('choosePart', () => {
  it('sends op 12 with the sub-step page on a version 10 session', async () => {
    const r = await make();
    expect(r.feed.choosePart(1, 2, QID)).toBe(true);
    expect(r.chosen()).toEqual([[0x0301, QID]]);
  });

  it('sends nothing below version 10, before any update, or when the send fails', async () => {
    const old = await make(true, { version: 9 });
    expect(old.feed.choosePart(1, 2, QID)).toBe(false);
    expect(old.chosen()).toEqual([]);
    expect((await make(true, null)).feed.choosePart(1, 2, QID)).toBe(false);
    const store = new QuestTrackerStore(() => 0);
    let fail = false;
    const feed = new QuestTrackerFeed({ store, send: () => { if (fail) throw new Error('closed'); }, log: () => {}, catalogCache: createMemoryCatalogCache() });
    feed.subscribeOnce();
    store.noteWireVersion(10);
    fail = true;
    expect(feed.choosePart(1, 2, QID)).toBe(false);
  });
});

// ---------------------------------------------------------------- 3. Directions

describe('Directions on a part', () => {
  it('a press on another part chooses it and waits: pressed, planning line, the pin unmoved, no route', async () => {
    const r = await make();
    const before = r.frame();
    r.press(1);
    expect(r.chosen()).toEqual([[0x0201, QID]]);
    expect(r.pressed()).toEqual(['1.1']);
    expect(r.legs()).toEqual(['2b']);
    expect(r.q('.dwqp-legs')[0]!.textContent).toBe(NAV_PENDING_TEXT);
    expect(r.q('.dwqp-legs')[0]!.previousElementSibling).toBe(r.q('.dwqp-sub')[1]);
    expect(r.frame()).toBe(before);
    r.elapse(START_WAIT_MS - 1);
    expect(r.starts()).toBe(0);
  });

  it('the route starts only once the tracker says that part is current, and only once', async () => {
    const r = await make();
    r.press(1);
    r.receive(); // an unrelated update: 2a is still current
    expect(r.starts()).toBe(0);
    expect(r.directions.active).toBe(true);
    r.receive({ current: 1 });
    expect(r.starts()).toBe(1);
    expect(r.q('.dwqp-legs')[0]!.textContent).toBe(NAV_PENDING_TEXT);
    r.answer();
    r.receive({ current: 1 });
    r.elapse(START_WAIT_MS * 2);
    expect(r.starts()).toBe(1);
    expect(r.pressed()).toEqual(['1.1']);
    expect(r.q('.dwqp-leg-n')[0]!.textContent).toBe('2b.1');
  });

  it('no answer within START_WAIT_MS ends the wait and the button goes off', async () => {
    const r = await make();
    r.press(1);
    r.elapse(START_WAIT_MS);
    expect(r.directions.active).toBe(false);
    expect(r.pressed()).toEqual([]);
    expect(r.legs()).toEqual([]);
    r.receive({ current: 1 });
    expect(r.starts()).toBe(0);
  });

  it('another quest or step ends the wait', async () => {
    for (const next of [{ questId: 'Other' }, { step: 2 }]) {
      const r = await make();
      r.press(1);
      r.receive({ ...next, current: 1 });
      expect(r.directions.active, JSON.stringify(next)).toBe(false);
      expect(r.calls).toEqual([]);
    }
  });

  it('a press on another part while on drops the old route and switches', async () => {
    const r = await make();
    r.press(0);
    expect(r.calls).toEqual(['start']);
    expect(r.chosen()).toEqual([]); // the current part works as before
    r.press(2);
    expect(r.calls).toEqual(['start', 'stop']);
    expect(r.pressed()).toEqual(['1.2']);
    expect(r.legs()).toEqual(['2c']);
    r.receive({ current: 2 });
    expect(r.calls).toEqual(['start', 'stop', 'start']);
  });

  it('a press on the waiting or active part turns Directions off', async () => {
    const r = await make();
    r.press(1);
    r.press(1);
    expect(r.pressed()).toEqual([]);
    r.receive({ current: 1 });
    expect(r.calls).toEqual([]);
    r.press(1); // now current: starts at once
    r.press(1);
    expect(r.calls).toEqual(['start', 'stop']);
    expect(r.directions.active).toBe(false);
  });

  it('a press on the current part while another is chosen does nothing; once the choice lands, a press works as usual', async () => {
    const r = await make();
    r.press(1);
    r.press(0);
    expect(r.chosen()).toEqual([[0x0201, QID]]);
    expect(r.pressed()).toEqual(['1.1']);
    expect(r.legs()).toEqual(['2b']);
    expect(r.calls).toEqual([]);
    r.receive({ current: 1 });
    expect(r.calls).toEqual(['start']);
    r.press(0);
    expect(r.chosen()).toEqual([[0x0201, QID], [0x0101, QID]]);
    expect(r.pressed()).toEqual(['1.0']);
    expect(r.calls).toEqual(['start', 'stop']);
  });

  it('a player route held since before the press does not end the wait by moving; a newly asked one does', async () => {
    const r = await make();
    r.setNav(routeState(2));
    r.press(1);
    r.setNav(routeState(2)); // the same route, published again
    r.frame();
    expect(r.directions.active).toBe(true);
    r.setNav(routeState(3));
    r.frame();
    expect(r.directions.active).toBe(false);
  });

  it('a finished part moves the server on and ends Directions', async () => {
    const r = await make();
    r.press(0);
    r.receive({ current: 1, parts: [DONE, TODO, TODO, DONE], mask: 0b0110 });
    expect(r.directions.active).toBe(false);
    expect(r.calls).toEqual(['start', 'stop']);
  });
});

// ---------------------------------------------------------------- 4 to 7. the window

describe('the window on a step with parts', () => {
  it('has a button on every open part with a place, each named for its part', async () => {
    const r = await make();
    expect(r.buttons().map((b) => b.dataset.directions)).toEqual(['1.0', '1.1', '1.2']);
    expect(r.buttons().map((b) => b.getAttribute('aria-label'))).toEqual(['Directions to 2a', 'Directions to 2b', 'Directions to 2c']);
  });

  it('the mask gates the button, and a done part has none whatever the mask says', async () => {
    const r = await make(true, { mask: 0b1010 });
    expect(r.buttons().map((b) => b.dataset.directions)).toEqual(['1.1']);
  });

  it('a change of mask or flag alone redraws', async () => {
    const r = await make();
    r.receive({ mask: 0b0001 });
    expect(r.buttons()).toHaveLength(1);
    r.receive({ anyOrder: false, mask: 0b0111 });
    expect(r.q('.dwqp-open')).toHaveLength(0);
  });

  it('a switch between parts alone redraws the pressed button, with no click to force it', async () => {
    const r = await make();
    r.press(1);
    r.directions.pressPart(QID, 1, 2, false);
    r.frame();
    expect(r.pressed()).toEqual(['1.2']);
    expect(r.legs()).toEqual(['2c']);
  });

  it('keeps focus on the part button that was pressed', async () => {
    const r = await make();
    r.button(2).focus();
    r.press(2);
    expect((r.doc.activeElement as HTMLElement).dataset.directions).toBe('1.2');
  });

  it('an ordered wrapped step on v10 keeps its rows and its one button, whatever the mask says', async () => {
    const r = await make(false, { anyOrder: false, mask: 0b0111 });
    expect(r.q('.dwqp-step').map(rowKey)).toEqual(['1', 's0']);
    expect(r.buttons().map((b) => b.dataset.directions)).toEqual(['1.0']);
    expect(r.buttons()[0]!.getAttribute('aria-label')).toBe('Directions to Part 1 place');
    expect(r.buttons()[0]!.dataset.part).toBeUndefined();
    r.press(0);
    expect(r.calls).toEqual(['start']);
    expect(r.chosen()).toEqual([]);
  });

  it('the compact view lists the step and every open part; expanded lists all', async () => {
    const compact = await make(false);
    expect(compact.q('.dwqp-step').map(rowKey)).toEqual(['1', 's0', 's1', 's2']);
    expect(compact.buttons()).toHaveLength(3);
    const all = await make(true);
    expect(all.q('.dwqp-step').map(rowKey)).toEqual(['0', '1', 's0', 's1', 's2', 's3', '2']);
  });

  it('open parts are not dimmed; the current one stays bold, the done one struck, the caption is the server title', async () => {
    const r = await make(true, { parts: [TODO, TODO, HIDDEN, DONE] });
    const subs = r.q('.dwqp-sub');
    expect(subs.map((e) => e.classList.contains('dwqp-open'))).toEqual([false, true, false, false]);
    expect(subs.map((e) => e.className.replace(/ dwqp-open/, ''))).toEqual(['current', 'todo', 'hidden', 'done'].map((s) => `dwqp-step dwqp-sub dwqp-${s}`));
    expect(r.q('.dwqp-sub-caption').map((e) => e.textContent)).toEqual(['In any order']);
    expect(r.doc.getElementById('dw-quests-pins-style')!.textContent).toContain('.dwqp-step.dwqp-todo.dwqp-open .dwqp-text{opacity:1}');
  });
});

// ---------------------------------------------------------------- 8. an old server

describe('a version 9 server', () => {
  it('looks like an ordered wrapped step: one button on the current part, no choice sent', async () => {
    const r = await make(false, { version: 9 });
    expect(r.q('.dwqp-step').map(rowKey)).toEqual(['1', 's0']);
    expect(r.buttons().map((b) => b.dataset.directions)).toEqual(['1.0']);
    expect(r.buttons()[0]!.getAttribute('aria-label')).toBe('Directions to Part 1 place');
    expect(r.buttons()[0]!.dataset.part).toBeUndefined();
    expect(r.q('.dwqp-open')).toHaveLength(0);
    r.press(0);
    expect(r.calls).toEqual(['start']);
    expect(r.chosen()).toEqual([]);
  });
});
