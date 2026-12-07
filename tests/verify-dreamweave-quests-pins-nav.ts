/**
 * DreamWeave Quests & Pins window: Nav-to (model and panel). The Nav button on every indicator row, the route steps under
 * the active row, the no-route notes, and the redraw-without-losing-focus rule. The golden snapshot is the pinned contract
 * fixture (indicator 2, current 1, three steps), driven through the real nav session.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { qpDeps } from './_harness/questsPins.js';
import { NAV_ROUTE, NavClearReason, NavOp, buildNavRequestMessage } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { wireNav } from '../packages/renderer/src/dreamweave/nav/wireNav.js';
import { QUESTS_PINS_ROOT_ID, QuestsPinsPanel, type QuestsPinsInput } from '../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import type { TrackerQuest, TrackerStep } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import {
  DEFAULT_QP_UI, NAV_PENDING_TEXT, buildIndicators, buildNavBox, navButtonView, navClearedText,
} from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';
import { pinsPanelRows } from '../packages/renderer/src/dreamweave/pins/pinsPanelModel.js';
import type { PinEntry } from '../packages/renderer/src/dreamweave/pins/pinWire.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const GOLDEN: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-nav-route-v1-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) GOLDEN[m[1]] = fromHex(m[2]);
}

const quest = (): TrackerQuest => ({
  hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1,
  currentStep: 0, availableAtUnix: 0, questId: 'Mite_Maze', title: 'Mite Maze', wikiUrl: '', attribution: '', levelMin: 0, levelMax: 0, kind: 'unknown',
  reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] },
});
const tstep = (): TrackerStep => ({ state: 'current', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, counter: null, npcWcid: null, text: 'Do a thing' });
const pinEntry = (over: Partial<PinEntry> = {}): PinEntry => ({ slot: 1, flags: 0, cellId: 0xa9b40001, x: 100, y: 100, z: 50, realmId: 0, label: 'Camp', place: '', ...over });
const BEAM = { mode: 'beam', gated: false, routeWaypoint: false, otherRealm: false, cellId: 1, x: 1, y: 1, z: 1, realmId: 0, label: 'Greeter', place: '' } as const;

/** A quest pin row (indicator 0) plus pin slots 2 and 4: the row position of slot 4 is 2, its indicator is 4. */
const input = (withQuestPin = true): QuestsPinsInput => ({
  tracker: buildTrackerView({ quest: quest(), steps: [tstep()], pin: withQuestPin ? { ...BEAM } : null, serverNowUnix: 1000, skewSec: 0 }, false, 0),
  pins: { rows: pinsPanelRows([pinEntry({ slot: 2, label: 'Camp' }), pinEntry({ slot: 4, label: 'Cave' })], true, { x: 0, y: 0, z: 0 }, false), enabled: true },
});

async function make() {
  const win = await loadDomWindow();
  const doc: Document = win.document;
  const sent: Uint8Array[] = [];
  const session = wireNav({ send: (b) => { sent.push(b); }, log: () => {} });
  session.onLoginComplete();
  sent.length = 0; // drop the Subscribe
  const feed = (payload: Uint8Array) => session.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: NAV_ROUTE, payload } });
  const panel = new QuestsPinsPanel(doc, doc.body, qpDeps({
    loadUi: () => ({ ...DEFAULT_QP_UI }),
    nav: {
      state: () => session.store.state, version: () => session.store.version,
      start: (i) => { session.feed.startNav(i); }, stop: () => { session.feed.stopNav(); },
    },
  }));
  const root = () => doc.getElementById(QUESTS_PINS_ROOT_ID)!;
  const redraw = (inp: QuestsPinsInput = input()) => panel.update(performance.now() + Math.random(), 1, 1, () => inp);
  const navBtn = (n: number) => root().querySelector(`.dwqp-nav[data-nav="${n}"]`) as HTMLElement | null;
  return { doc, session, sent, feed, panel, root, redraw, navBtn };
}
const op = (b: Uint8Array) => ({ op: b[8], indicator: b[9] });
const click = (el: Element | null) => (el as HTMLElement).click();

describe('nav model: button state per indicator', () => {
  const rows = buildIndicators(
    buildTrackerView({ quest: quest(), steps: [tstep()], pin: { ...BEAM }, serverNowUnix: 1000, skewSec: 0 }, false, 0),
    false, input().pins.rows, true).rows;
  it('the quest row maps to indicator 0 and pin rows to their slot, not their position', () => {
    expect(rows.map((r) => r.slot)).toEqual([0, 2, 4]);
    const none = { kind: 'none' } as const;
    expect(rows.map((r) => navButtonView(r, none).ariaLabel)).toEqual(['Route to Quest: Mite Maze', 'Route to Camp', 'Route to Cave']);
    const state = { kind: 'pending', indicator: 4 } as const;
    expect(rows.map((r) => navButtonView(r, state).active)).toEqual([false, false, true]);
    expect(navButtonView(rows[2], state).ariaLabel).toBe('Stop route to Cave');
  });
  it('Disabled hides every button, and a quest row with no pin has none', () => {
    expect(rows.every((r) => !navButtonView(r, { kind: 'disabled' }).visible)).toBe(true);
    const noPin = buildIndicators(buildTrackerView({ quest: quest(), steps: [tstep()], pin: null, serverNowUnix: 1000, skewSec: 0 }, false, 0), false, [], true).rows;
    expect(navButtonView(noPin[0], { kind: 'none' }).visible).toBe(false);
  });
  it('each Cleared reason has its text; Stopped hides the box', () => {
    expect(navClearedText(NavClearReason.NoRoute)).toBe('No known route by portal.');
    expect(navClearedText(NavClearReason.OtherRealm)).toBe('This pin is in another world.');
    expect(navClearedText(NavClearReason.NotHere)).toBe('Routes are not available here.');
    expect(navClearedText(NavClearReason.TargetGone)).toBe('Target is gone.');
    expect(navClearedText(NavClearReason.GraphFailed)).toBe('Route planner unavailable.');
    expect(navClearedText(NavClearReason.Arrived)).toBe('You have arrived.');
    expect(navClearedText(NavClearReason.Stopped)).toBeNull();
    expect(buildNavBox(2, { kind: 'cleared', indicator: 2, reason: NavClearReason.Stopped })).toBeNull();
    expect(buildNavBox(1, { kind: 'cleared', indicator: 2, reason: NavClearReason.NoRoute })).toBeNull(); // another row's box
  });
});

describe('nav panel: buttons and clicks', () => {
  it('every row gets a Nav button labelled and pressed by state, ordered between the distance and the eye', async () => {
    const { redraw, navBtn, root } = await make();
    redraw();
    for (const n of [0, 2, 4]) expect(navBtn(n)).not.toBeNull();
    expect(navBtn(2)!.getAttribute('aria-label')).toBe('Route to Camp');
    expect(navBtn(2)!.getAttribute('aria-pressed')).toBe('false');
    const kids = [...root().querySelector('.dwqp-ind-row[data-slot="2"]')!.children].map((c) => c.className);
    expect(kids.findIndex((c) => c.includes('dwqp-where'))).toBeLessThan(kids.findIndex((c) => c.includes('dwqp-nav')));
    expect(kids.findIndex((c) => c.includes('dwqp-nav'))).toBeLessThan(kids.findIndex((c) => c.includes('dwqp-eye')));
  });
  it('clicking Nav sends Start for the slot (0 for the quest row); clicking on the active row sends Stop', async () => {
    const { redraw, navBtn, sent, feed } = await make();
    redraw();
    click(navBtn(4));
    expect(sent.map(op)).toEqual([{ op: NavOp.Start, indicator: 4 }]);
    expect(Array.from(sent[0].subarray(4))).toEqual(Array.from(buildNavRequestMessage(NavOp.Start, 4).subarray(4)));
    sent.length = 0;
    click(navBtn(0));
    expect(sent.map(op)).toEqual([{ op: NavOp.Start, indicator: 0 }]);
    sent.length = 0;
    feed(GOLDEN.snapshot);
    redraw();
    expect(navBtn(2)!.getAttribute('aria-pressed')).toBe('true');
    expect(navBtn(2)!.getAttribute('aria-label')).toBe('Stop route to Camp');
    click(navBtn(2));
    expect(sent.map(op)).toEqual([{ op: NavOp.Stop, indicator: 0 }]);
  });
  it('Disabled hides every Nav button', async () => {
    const { redraw, navBtn, feed, root } = await make();
    redraw();
    feed(GOLDEN.disabled);
    redraw();
    expect(root().querySelectorAll('.dwqp-nav').length).toBe(0);
    expect(navBtn(2)).toBeNull();
  });
});

describe('nav panel: steps list', () => {
  it('golden snapshot with current = 1: one done, one current, one upcoming, text from the labels', async () => {
    const { redraw, feed, root } = await make();
    redraw();
    feed(GOLDEN.snapshot);
    redraw();
    const box = root().querySelector('.dwqp-ind-row[data-slot="2"] + .dwqp-route')!;
    expect(box).not.toBeNull();
    const rows = [...box.querySelectorAll('.dwqp-rs')];
    expect(rows.map((r) => r.className.replace('dwqp-rs', '').trim())).toEqual(['dwqp-rs-done', 'dwqp-rs-cur', '']);
    expect(rows.map((r) => r.querySelector('.dwqp-rs-n')!.textContent)).toEqual(['1', '2', '3']);
    expect(rows.map((r) => r.querySelector('.dwqp-rs-tag')!.textContent)).toEqual(['R', 'P', 'W']);
    expect(rows.map((r) => r.querySelector('.dwqp-rs-text')!.textContent)).toEqual(['Recall: /dn Drift Network', 'Take Portal to Holtburg', 'Walk to Pin 2']);
    expect(rows.map((r) => r.querySelector('.dwqp-rs-d')!.textContent)).toEqual(['', '10 m', '5 m']);
    expect(rows[1].getAttribute('aria-current')).toBe('step');
    expect(rows[1].getAttribute('title')).toBe('2/3 Take Portal to Holtburg (10 m)');
    expect(box.querySelector('.dwqp-rfoot-text')!.textContent).toBe('Step 2 of 3');
    expect(box.querySelector('.dwqp-nav-stop')!.textContent).toBe('Stop');
    // no other row carries a route box
    expect(root().querySelectorAll('.dwqp-route').length).toBe(1);
  });
  it('the footer Stop sends Stop', async () => {
    const { redraw, feed, root, sent } = await make();
    redraw();
    feed(GOLDEN.snapshot);
    redraw();
    click(root().querySelector('.dwqp-nav-stop'));
    expect(sent.map(op)).toEqual([{ op: NavOp.Stop, indicator: 0 }]);
  });
  it('a locked step carries the Locked tag', () => {
    const box = buildNavBox(2, {
      kind: 'route', indicator: 2, current: 0,
      steps: [{ kind: 1, flags: 1, cell: 0, x: 0, y: 0, z: 0, realm: 0, distance: 0, toCell: 0, toX: 0, toY: 0, toZ: 0, label: 'Gated Portal' }],
    } as never);
    expect(box && box.kind === 'route' && box.rows[0].locked).toBe(true);
  });
  it('pending shows the planning line; each Cleared reason shows its note under the right row', async () => {
    const { redraw, feed, root, session } = await make();
    redraw();
    feed(GOLDEN.pending); // fixture: indicator 5 -> no row for it
    redraw();
    expect(root().querySelectorAll('.dwqp-route').length).toBe(0);
    session.store.apply({ kind: 'pending', indicator: 4 } as never);
    redraw();
    expect(root().querySelector('.dwqp-ind-row[data-slot="4"] + .dwqp-route')!.textContent).toBe(NAV_PENDING_TEXT);
    for (const [reason, text] of [[NavClearReason.NoRoute, 'No known route by portal.'], [NavClearReason.Arrived, 'You have arrived.']] as const) {
      session.store.apply({ kind: 'cleared', indicator: 4, reason } as never);
      redraw();
      expect(root().querySelector('.dwqp-ind-row[data-slot="4"] + .dwqp-route')!.textContent).toBe(text);
    }
    session.store.apply({ kind: 'cleared', indicator: 4, reason: NavClearReason.Stopped } as never);
    redraw();
    expect(root().querySelectorAll('.dwqp-route').length).toBe(0);
  });
  it('labels reach the DOM as text only', async () => {
    const { redraw, root, session } = await make();
    redraw();
    session.store.apply({
      kind: 'snapshot', indicator: 2, current: 0, nowUnix: 0, reason: 0,
      steps: [{ kind: 0, flags: 0, cell: 0, x: 0, y: 0, z: 0, realm: 0, distance: 0, toCell: 0, toX: 0, toY: 0, toZ: 0, label: '<img src=x onerror=alert(1)>' }],
    } as never);
    redraw();
    expect(root().querySelector('img')).toBeNull();
    expect(root().querySelector('.dwqp-rs-text')!.textContent).toBe('<img src=x onerror=alert(1)>');
  });
  it('keyboard focus stays on the Nav button across the press that flips its label, and across later redraws', async () => {
    const { doc, redraw, navBtn, feed, session } = await make();
    redraw();
    navBtn(2)!.focus();
    feed(GOLDEN.snapshot);
    redraw();
    expect(doc.activeElement).toBe(navBtn(2));
    session.store.apply({ kind: 'cleared', indicator: 2, reason: NavClearReason.Arrived } as never);
    redraw();
    expect(navBtn(2)!.getAttribute('aria-label')).toBe('Route to Camp');
    expect(doc.activeElement).toBe(navBtn(2));
  });
  it('the sig skips an identical redraw but a store change redraws on its own version bump', async () => {
    const { panel, feed, root } = await make();
    panel.update(0, 1, 1, () => input());
    feed(GOLDEN.snapshot);
    panel.update(1, 1, 1, () => input()); // same tracker revision and pin version: only the nav version moved
    expect(root().querySelectorAll('.dwqp-rs').length).toBe(3);
  });
});
