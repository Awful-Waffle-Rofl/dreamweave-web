/**
 * DreamWeave Random offer box: the shipped factory over the real feed, store, Kill Tasks wiring, Quest List and Quests,
 * wired as main.ts wires them. A server that says only what the test makes it say, a hand-moved clock, made-up quests only.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { QUEST_TRACKER_UPDATE, type LogEntry } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { REQUEST_LIMIT, QuestTrackerFeed } from '../packages/renderer/src/dreamweave/quests/questTrackerFeed.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { createMemoryCatalogCache } from '../packages/renderer/src/dreamweave/quests/questCatalogCache.js';
import { KillTaskStore } from '../packages/renderer/src/dreamweave/quests/killTaskStore.js';
import { createKillTasks } from '../packages/renderer/src/dreamweave/quests/killTasksWiring.js';
import { QUEST_LOG_ROOT_ID, QuestLogPanel } from '../packages/renderer/src/dreamweave/quests/QuestLogPanel.js';
import { DEFAULT_LIST_PREFS } from '../packages/renderer/src/dreamweave/quests/questListModel.js';
import { QUESTS_PINS_ROOT_ID, QuestsPinsPanel } from '../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import { buildLogView } from '../packages/renderer/src/dreamweave/quests/questLogPanelModel.js';
import { buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import { parseQpUi } from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';
import { RewardBit, bitMask } from '../packages/renderer/src/dreamweave/quests/questListModel.js';
import { RANDOM_QUEST_TEXT } from '../packages/renderer/src/dreamweave/quests/randomQuestButton.js';
import {
  RANDOM_OFFER_AGAIN_TEXT, RANDOM_OFFER_PRESS_MS, RANDOM_OFFER_REMEASURE_MS, RANDOM_OFFER_ROOT_ID, createRandomOffer, placeOfferBox,
} from '../packages/renderer/src/dreamweave/quests/randomOfferBox.js';
import { loadDomWindow } from './_harness/dom.js';
import { offerBytes, type OfferBytes } from './_harness/randomOffer.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
let win: any;
let doc: Document;
beforeEach(async () => { win = await loadDomWindow(); doc = win.document; });

const NOW = 1795000000;
const entry = (id: string): LogEntry => ({
  primary: false, started: false, complete: false, cooldown: false, exclusive: false, eligible: true, tier: 1, levelMin: 0, levelMax: 0,
  availableAtUnix: 0, questId: id, title: `Quest ${id}`, kind: 'once', maxSolvesReached: false, reward: { status: 'derived', random: false, varies: false, partial: false, lines: ['x'] }, categories: bitMask(RewardBit.Ring),
});
const header = (version: number, kind: number): Uint8Array => Uint8Array.from([version, 0, 0, 0, kind, 0, 0, 0, 0, 0, 0, 0]);

function rig(o: { wire?: number; rewardMask?: number } = {}) {
  const wire = o.wire ?? 9;
  let now = 1000;
  let hud = false;
  const sent: Uint8Array[] = [];
  const reveals: number[] = [];
  const store = new QuestTrackerStore(() => NOW * 1000);
  const killStore = new KillTaskStore(() => NOW * 1000);
  const feed = new QuestTrackerFeed({ store, killTasks: killStore, send: (b) => { sent.push(b); }, log: () => {}, nowMs: () => now, catalogCache: createMemoryCatalogCache(), schedule: () => () => {} });
  const receive = (payload: Uint8Array): void => { feed.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: QUEST_TRACKER_UPDATE, payload } }); };
  feed.subscribeOnce();
  // A kill task list of no rows: the server does kill tasks, so a die that told the Kill Tasks wiring would open Quests after its wait.
  killStore.apply({ version: 8, kind: 'killTasks', serverNowUnix: NOW, part: 0, parts: 1, rows: [] });
  store.noteWireVersion(wire as 8 | 9);
  sent.length = 0;
  const data = new Map<string, string>();
  // A show of the Quest tab is a reveal; this file's subject is the offer box, so the window itself is left alone.
  const killTasks = createKillTasks(doc, {
    store: killStore, tracker: store, track: (id) => feed.track(id), showTab: (tab) => { if (tab === 'quest') reveals.push(now); },
    questsHidden: () => false, sizedHeight: () => null,
    storage: () => ({ getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } }),
    scope: () => 'acct:One', now: () => now,
  });
  const offer = createRandomOffer(doc, doc.body, { store, feed, killTasks, now: () => now, hudHidden: () => hud });
  const list = new QuestLogPanel(doc, doc.body, {
    requestPage: () => true, track: (id) => killTasks.track(id),
    random: () => { offer.listDeps.random(); },
    randomFiltered: (s, m) => offer.listDeps.randomFiltered(s, m),
    supportsRandomFiltered: () => offer.listDeps.supportsRandomFiltered(),
    requestList: () => true, loadPosition: () => null, savePosition: () => {}, isDisabled: () => false,
    loadPrefs: () => ({ ...DEFAULT_LIST_PREFS, rewardMask: o.rewardMask ?? 0 }),
  });
  const pins = new QuestsPinsPanel(doc, doc.body, {
    untrack: () => {}, done: () => false, markStep: () => false, unmarkStep: () => false, track: (id) => feed.track(id),
    random: () => { offer.pinsRandom(); }, openList: () => {}, openUrl: () => {}, pinRequest: () => {}, say: () => {},
    loadGeometry: () => null, saveGeometry: () => {}, loadUi: () => parseQpUi(null), saveUi: () => {}, loadPinHidden: () => false, savePinHidden: () => {},
    isDisabled: () => false,
  });
  const frame = (): void => { killTasks.update(now); offer.update(); };
  const openList = (): void => {
    list.open();
    list.update(now, 1, () => buildLogView(null, 0), false, () => ({ entries: [entry('a')], serverNowUnix: NOW }));
  };
  const openPins = (): void => {
    pins.open();
    pins.render({ tracker: buildTrackerView(null, false, NOW * 1000), pins: { rows: [], enabled: false } });
  };
  const el = (id: string): HTMLElement | null => doc.getElementById(id);
  const box = (): HTMLElement | null => el(RANDOM_OFFER_ROOT_ID);
  const text = (sel: string): string[] => Array.from(box()?.querySelectorAll(sel) ?? [], (e) => e.textContent ?? '');
  const die = (windowId: string): void => { (Array.from(el(windowId)!.querySelectorAll('button')).find((b) => b.title === RANDOM_QUEST_TEXT) as HTMLElement).click(); };
  const press = (label: string): void => { (Array.from(box()!.querySelectorAll('button')).find((b) => (b.getAttribute('aria-label') ?? b.textContent) === label) as HTMLElement).click(); };
  const give = (b: OfferBytes = {}): void => { receive(offerBytes(b)); frame(); };
  let rectReads = 0;
  /** A window at this place, as a drag leaves it: the inline position and the rect. */
  const rect = (windowId: string, r: { left: number; top: number; right: number }): void => {
    const w = el(windowId)!;
    w.style.left = `${r.left}px`;
    w.style.top = `${r.top}px`;
    w.getBoundingClientRect = () => { rectReads++; return r as DOMRect; };
  };
  const at = (): { x: string; y: string } => ({ x: box()!.style.left, y: box()!.style.top });
  frame(); // the app's frames run before any press: the first one reads the character's choices and drops any wait
  return {
    sent, reveals, store, feed, killStore, offer, list, pins, receive, frame, openList, openPins, el, box, text, die, press, give, rect, at,
    ops: (): number[] => sent.map((m) => m[8]!),
    pass: (ms: number): void => { now += ms; frame(); },
    rectReads: (): number => rectReads,
    setHud: (h: boolean): void => { hud = h; },
  };
}

describe('the offer box: content', () => {
  it('shows a normal offer', () => {
    const r = rig();
    r.give({ recommended: 80, lines: ['1,000 XP', 'One of 2: Red Robe, Blue Robe'], rewardFlags: 1 });
    expect(r.text('.dwro-title')).toEqual(['Sample Quest']);
    expect(r.text('.dwro-level')).toEqual(['Recommended level 80']);
    expect(r.text('.dwro-group')).toEqual([]);
    expect(r.text('.dwro-rewards')).toEqual(['Rewards']);
    expect(r.text('li')).toEqual(['1,000 XP', 'One of 2: Red Robe, Blue Robe']);
    expect(r.text('.dwro-hint')).toEqual(['Chance · Pick one']);
    expect(r.text('.dwro-accept')).toEqual(['Accept']);
    expect(r.box()!.querySelector('.dwro-again')!.getAttribute('aria-label')).toBe(RANDOM_OFFER_AGAIN_TEXT);
    expect((r.box()!.querySelector('.dwro-again') as HTMLElement).title).toBe(RANDOM_OFFER_AGAIN_TEXT);
    expect(r.box()!.querySelector('.dwro-x')!.getAttribute('aria-label')).toBe('Close');
    expect(r.box()!.getAttribute('aria-label')).toBe('Random quest');
    expect(r.box()!.getAttribute('aria-live')).toBe('polite');
    expect(r.sent).toEqual([]);
  });
  it('shows a group offer with a recommended range, and server text only as text', () => {
    const r = rig();
    r.give({ flags: 2, recommended: 50, recommendedMax: 500, title: '<img src=x>', lines: ['<b>bold</b>'] });
    expect(r.text('.dwro-level')).toEqual(['Recommended levels 50-500']);
    expect(r.text('.dwro-group')).toEqual(['Group quest']);
    expect(r.text('.dwro-title')).toEqual(['<img src=x>']);
    expect(r.text('li')).toEqual(['<b>bold</b>']);
    expect(r.box()!.querySelector('img, b')).toBeNull();
  });
  it.each([
    ['pending', 0, 'Reward being worked out'],
    ['unknown', 2, 'Reward not listed'],
    ['derived with no line', 1, 'Reward not listed'],
  ])('shows a %s reward', (_name, status, expected) => {
    const r = rig();
    r.give({ status: status as number, lines: [] });
    expect(r.text('li')).toEqual([expected]);
  });
  it('leaves out the level line for level 0', () => {
    const r = rig();
    r.give({ recommended: 0 });
    expect(r.box()).not.toBeNull();
    expect(r.text('.dwro-level')).toEqual([]);
  });
});

describe('the offer box: the die presses', () => {
  it('a v9 press only sends: no tracker reveal, now or after the wait, and no local pick', () => {
    const r = rig();
    r.openList();
    r.die(QUEST_LOG_ROOT_ID);
    expect(r.ops()).toEqual([3]);
    r.pass(10_000);
    expect(r.reveals).toEqual([]);
    expect(r.box()).toBeNull(); // an empty pool is the server's chat line: nothing opens
    expect(r.el(QUESTS_PINS_ROOT_ID)).toBeNull();
  });
  it('a v9 press does not reveal on a session with no kill task list either', () => {
    const r = rig();
    r.killStore.clear();
    r.openList();
    r.die(QUEST_LOG_ROOT_ID);
    expect(r.reveals).toEqual([]);
  });
  it('a v8 press is unchanged: the pick is told to the Kill Tasks wiring and the tracker opens after its wait', () => {
    const r = rig({ wire: 8 });
    r.openList();
    r.die(QUEST_LOG_ROOT_ID);
    expect(r.ops()).toEqual([3]);
    r.pass(6000);
    expect(r.reveals.length).toBe(1);
    expect(r.box()).toBeNull();
  });
  it('a v8 filtered press is unchanged too, and the v8 Quests die sends op 3', () => {
    const r = rig({ wire: 8, rewardMask: bitMask(RewardBit.Ring) });
    r.openList();
    r.die(QUEST_LOG_ROOT_ID);
    r.openPins();
    r.die(QUESTS_PINS_ROOT_ID);
    expect(r.ops()).toEqual([11, 3]);
    r.pass(6000);
    expect(r.reveals.length).toBe(1);
  });
  it('the box die asks again with the filter of the press, and the box stays until the next offer', () => {
    const r = rig({ rewardMask: bitMask(RewardBit.Ring) });
    r.openList();
    r.die(QUEST_LOG_ROOT_ID);
    r.give({ questId: 'First', title: 'First' });
    r.press(RANDOM_OFFER_AGAIN_TEXT);
    r.frame();
    expect(r.ops()).toEqual([11, 11]);
    expect(Array.from(r.sent[1]!)).toEqual(Array.from(r.sent[0]!));
    expect(r.text('.dwro-title')).toEqual(['First']);
    r.give({ questId: 'Second', title: 'Second' });
    expect(r.text('.dwro-title')).toEqual(['Second']);
    expect(doc.querySelectorAll(`#${RANDOM_OFFER_ROOT_ID}`).length).toBe(1);
  });
  it('two quick presses: both offers stay at that window, with its filter', () => {
    const r = rig({ rewardMask: bitMask(RewardBit.Ring) });
    r.openPins();
    r.openList();
    r.rect(QUEST_LOG_ROOT_ID, { left: 100, top: 120, right: 440 });
    r.rect(QUESTS_PINS_ROOT_ID, { left: 8, top: 84, right: 298 });
    r.die(QUEST_LOG_ROOT_ID);
    r.die(QUEST_LOG_ROOT_ID);
    r.give({ questId: 'First', title: 'First' });
    r.give({ questId: 'Second', title: 'Second' });
    expect(r.text('.dwro-title')).toEqual(['Second']);
    expect(r.at()).toEqual({ x: '448px', y: '120px' });
    r.press(RANDOM_OFFER_AGAIN_TEXT);
    expect(r.ops()).toEqual([11, 11, 11]);
    r.give({ questId: 'Third' });
    r.give({ questId: 'FromChat' }); // nothing is owed any more
    expect(r.at()).toEqual({ x: '306px', y: '84px' });
  });
  it('the box die after a Quests press sends op 3', () => {
    const r = rig();
    r.openPins();
    r.die(QUESTS_PINS_ROOT_ID);
    r.give();
    r.press(RANDOM_OFFER_AGAIN_TEXT);
    expect(r.ops()).toEqual([3, 3]);
    expect(r.reveals).toEqual([]);
  });
});

describe('the offer box: Accept and close', () => {
  it('Accept sends Track with the offered id, once, and closes', () => {
    const r = rig();
    r.give({ questId: 'SampleQuest' });
    r.press('Accept');
    expect(r.ops()).toEqual([1]);
    expect(new TextDecoder().decode(r.sent[0]!.slice(14))).toBe('SampleQuest');
    expect(r.box()).toBeNull();
  });
  it('a refused Accept sends nothing and keeps the box', () => {
    const r = rig();
    r.give();
    for (let i = 0; i < REQUEST_LIMIT; i++) expect(r.feed.log(0)).toBe(true);
    r.sent.length = 0;
    r.press('Accept');
    expect(r.sent).toEqual([]);
    expect(r.box()).not.toBeNull();
  });
  it('the x closes and sends nothing', () => {
    const r = rig();
    r.give();
    r.press('Close');
    r.frame();
    expect(r.box()).toBeNull();
    expect(r.sent).toEqual([]);
  });
  it('Escape closes it only from inside', () => {
    const r = rig();
    r.give();
    const esc = (t: EventTarget): void => { t.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as unknown as Event); };
    esc(doc.body);
    expect(r.box()).not.toBeNull();
    esc(r.box()!.querySelector('.dwro-accept')!);
    expect(r.box()).toBeNull();
    expect(r.sent).toEqual([]);
  });
});

describe('the offer box: updates and session end', () => {
  const pending = { questId: 'SampleHunt', title: 'Sample Hunt', status: 0, lines: [] };
  it('an update refreshes the box showing that quest, keeping the focus inside it', () => {
    const r = rig();
    r.give(pending);
    (r.box()!.querySelector('.dwro-accept') as HTMLElement).focus();
    r.give({ ...pending, flags: 8, status: 1, lines: ['10 XP'] });
    expect(r.text('li')).toEqual(['10 XP']);
    expect(doc.activeElement).toBe(r.box()!.querySelector('.dwro-accept'));
  });
  it('an update of another quest, or after the close, is ignored', () => {
    const r = rig();
    r.give(pending);
    r.give({ questId: 'Other', title: 'Other', flags: 8 });
    expect(r.text('.dwro-title')).toEqual(['Sample Hunt']);
    r.press('Close');
    r.give({ ...pending, flags: 8 });
    expect(r.box()).toBeNull();
  });
  it('closes on a reset, on Disabled and on the session end, and reopens for none of them', () => {
    for (const end of [
      (r: ReturnType<typeof rig>) => r.feed.reset(),
      (r: ReturnType<typeof rig>) => r.receive(header(9, 2)),
      (r: ReturnType<typeof rig>) => r.offer.endSession(),
    ]) {
      const r = rig();
      r.give();
      end(r);
      r.frame();
      expect(r.box()).toBeNull();
    }
  });
  it('closes when Disabled and a tracker update both arrive before the next frame', () => {
    const r = rig();
    r.give();
    r.receive(header(9, 2));
    r.store.apply({ version: 9, kind: 'tracker', serverNowUnix: NOW, quest: { hasQuest: false, questId: '' }, steps: [], pin: null, subSteps: null } as never);
    expect(r.store.disabled).toBe(false);
    r.frame();
    expect(r.box()).toBeNull();
    r.give({ questId: 'Later', title: 'Later' }); // a new offer after it shows
    expect(r.text('.dwro-title')).toEqual(['Later']);
  });
  it('hides with the HUD and comes back', () => {
    const r = rig();
    r.give();
    r.setHud(true);
    r.frame();
    expect(r.box()!.style.display).toBe('none');
    r.setHud(false);
    r.frame();
    expect(r.box()!.style.display).toBe('');
  });
});

describe('the offer box: placement', () => {
  const view = { w: 1024, h: 768 };
  const size = { w: 240, h: 200 };
  it('goes right of the window, else left, and stays inside the viewport', () => {
    expect(placeOfferBox({ left: 100, top: 50, right: 440 }, size, view)).toEqual({ x: 448, y: 50 });
    expect(placeOfferBox({ left: 600, top: 50, right: 940 }, size, view)).toEqual({ x: 352, y: 50 });
    expect(placeOfferBox({ left: 100, top: 700, right: 900 }, size, view)).toEqual({ x: 0, y: 568 });
    expect(placeOfferBox({ left: 400, top: -30, right: 776 }, size, view)).toEqual({ x: 784, y: 0 }); // exactly fits
  });
  it('sits beside the window of the die, follows it, and stays put when it closes', () => {
    const r = rig();
    r.openPins();
    r.openList();
    r.rect(QUEST_LOG_ROOT_ID, { left: 100, top: 120, right: 440 });
    r.rect(QUESTS_PINS_ROOT_ID, { left: 8, top: 84, right: 298 });
    r.die(QUEST_LOG_ROOT_ID);
    r.give();
    expect(r.at()).toEqual({ x: '448px', y: '120px' });
    r.rect(QUEST_LOG_ROOT_ID, { left: 700, top: 200, right: 1000 });
    r.frame();
    expect(r.at()).toEqual({ x: '452px', y: '200px' });
    r.list.close();
    r.frame();
    expect(r.at()).toEqual({ x: '452px', y: '200px' });
    r.die(QUESTS_PINS_ROOT_ID); // a die in the other window moves the box there
    r.give();
    expect(r.at()).toEqual({ x: '306px', y: '84px' });
  });
  it('stays put for another pick when its window is closed', () => {
    const r = rig();
    r.openList();
    r.rect(QUEST_LOG_ROOT_ID, { left: 300, top: 120, right: 640 });
    r.die(QUEST_LOG_ROOT_ID);
    r.give();
    const before = r.at();
    r.list.close();
    r.frame();
    r.press(RANDOM_OFFER_AGAIN_TEXT);
    r.give({ questId: 'Other', title: 'Other Quest' });
    expect(r.text('.dwro-title')).toEqual(['Other Quest']);
    expect(r.at()).toEqual(before);
  });
  it('a chat offer goes beside Quests, else the Quest List, else the Quests default spot', () => {
    const both = rig();
    both.openList();
    both.openPins();
    both.rect(QUEST_LOG_ROOT_ID, { left: 100, top: 120, right: 440 });
    both.rect(QUESTS_PINS_ROOT_ID, { left: 8, top: 90, right: 298 });
    both.give();
    expect(both.at()).toEqual({ x: '306px', y: '90px' });
    both.offer.endSession();
    both.pins.close();
    both.give();
    expect(both.at()).toEqual({ x: '448px', y: '120px' });
    both.offer.endSession();
    both.list.close();
    both.give();
    expect(both.at()).toEqual({ x: '8px', y: '84px' });
    both.press(RANDOM_OFFER_AGAIN_TEXT);
    expect(both.ops()).toEqual([3]);
  });
  it('reads no layout and writes no style while nothing moves, and follows a drag on the next frame', () => {
    const r = rig();
    r.openList();
    r.rect(QUEST_LOG_ROOT_ID, { left: 100, top: 120, right: 440 });
    r.die(QUEST_LOG_ROOT_ID);
    r.give();
    const root = r.box()!;
    const real = root.style;
    let writes = 0;
    Object.defineProperty(root, 'style', { configurable: true, value: new Proxy(real, {
      get: (t, p) => Reflect.get(t, p),
      set: (t, p, v) => { writes++; return Reflect.set(t, p, v); },
    }) });
    let before = r.rectReads();
    for (let i = 0; i < 100; i++) r.frame();
    expect(r.rectReads() - before).toBe(0);
    before = r.rectReads();
    for (let i = 0; i < 100; i++) r.pass(16); // the fallback alone: 1.6 s
    expect(r.rectReads() - before).toBeGreaterThan(0);
    expect(r.rectReads() - before).toBeLessThanOrEqual(1600 / RANDOM_OFFER_REMEASURE_MS);
    expect(writes).toBe(0);
    r.rect(QUEST_LOG_ROOT_ID, { left: 130, top: 140, right: 470 });
    r.frame();
    expect(r.at()).toEqual({ x: '478px', y: '140px' });
    expect(writes).toBe(2);
  });
  it('a box that stays put is clamped again when the viewport shrinks or the box grows', () => {
    const r = rig();
    r.openList();
    r.rect(QUEST_LOG_ROOT_ID, { left: 100, top: 600, right: 440 });
    r.die(QUEST_LOG_ROOT_ID);
    r.give();
    expect(r.at()).toEqual({ x: '448px', y: '600px' });
    r.list.close();
    Object.defineProperty(win, 'innerWidth', { configurable: true, value: 500 });
    r.frame();
    expect(r.at()).toEqual({ x: '260px', y: '600px' });
    Object.defineProperty(r.box()!, 'offsetHeight', { configurable: true, value: 300 });
    r.give({ flags: 8, lines: ['a', 'b', 'c', 'd'] }); // the finished rewards make it taller
    expect(r.at()).toEqual({ x: '260px', y: '468px' });
  });
  it('an offer long after a press that got none is not tied to that press', () => {
    const r = rig();
    r.openList();
    r.openPins();
    r.rect(QUEST_LOG_ROOT_ID, { left: 100, top: 120, right: 440 });
    r.rect(QUESTS_PINS_ROOT_ID, { left: 8, top: 90, right: 298 });
    r.die(QUEST_LOG_ROOT_ID);
    r.pass(RANDOM_OFFER_PRESS_MS + 1);
    r.give();
    expect(r.at()).toEqual({ x: '306px', y: '90px' });
  });
});
