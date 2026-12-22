/**
 * DreamWeave Nav-to on the Pins window (player pins) and on the Quests window (the quest pin's Directions). Model: button state per
 * indicator, the Cleared texts. Pins window: the signpost route button on every player pin row, the route steps under the active row,
 * the no-route notes, the redraw-without-losing-focus rule. Quests window: the Directions button on the step that has the pin and the
 * 2a, 2b, 2c sub-steps under it. The golden snapshot is the pinned contract fixture (indicator 2, current 1, three steps), driven
 * through the real nav session.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { qpDeps } from './_harness/questsPins.js';
import { NAV_ROUTE, NavClearReason, NavOp, buildNavRequestMessage } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { PinStore } from '../packages/renderer/src/dreamweave/pins/pinStore.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { wireNav } from '../packages/renderer/src/dreamweave/nav/wireNav.js';
import { applyNav } from './_harness/navMessageStore.js';
import { TeleportHandoff } from '../packages/renderer/src/dreamweave/nav/navHost.js';
import { QUESTS_PINS_ROOT_ID, QuestsPinsPanel, type QuestsPinsInput } from '../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import { PINS_WINDOW_ROOT_ID, PinsWindow } from '../packages/renderer/src/dreamweave/pins/PinsWindow.js';
import { QuestDirections } from '../packages/renderer/src/dreamweave/quests/questDirections.js';
import { parseNavRoute } from '../packages/renderer/src/dreamweave/nav/navWire.js';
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
const tstep = (): TrackerStep => ({ state: 'current', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 'Do a thing' });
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
  const session = wireNav({
    send: (b) => { sent.push(b); }, log: () => {}, body: { inWorld: () => false, movement: () => null, position: () => { throw new Error('not in the world'); } }, teleports: new TeleportHandoff(() => {}), pins: new PinStore(), tracker: new QuestTrackerStore(() => 0),
  });
  session.onLoginComplete();
  sent.length = 0; // drop the Subscribe
  // The panels read the store, whatever wrote it: a golden message is put there as it stands (the watch takes only an answer it asked for).
  const feed = (payload: Uint8Array) => { const r = parseNavRoute(payload); if (!r.ok) throw new Error(r.error.detail); applyNav(session.store, r.msg); };
  // The server's answer to the last request, through the session: its id echoed, at step 0.
  const answer = (payload: Uint8Array) => {
    const b = Uint8Array.from(payload);
    const req = sent[sent.length - 1]!;
    b[5] = req[9]!; b[12] = 0; b[14] = req[10]!; b[15] = req[11]!;
    session.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: NAV_ROUTE, payload: b } });
  };
  let now = 0;
  const directions = new QuestDirections({
    nav: () => session.store.state, start: () => session.feed.startNav(0), stop: () => { session.feed.stopNav(); }, now: () => now, tripRunning: () => false,
  });
  const nav = { state: () => session.store.state, version: () => session.store.version };
  const panel = new QuestsPinsPanel(doc, doc.body, qpDeps({ loadUi: () => ({ ...DEFAULT_QP_UI }), nav, directions }));
  const pins = new PinsWindow(doc, doc.body, {
    pinRequest: () => {}, selectedGuid: () => 0, say: () => {}, questPinHidden: () => false, setQuestPinHidden: () => {},
    loadOpen: () => true, saveOpen: () => {}, loadPosition: () => null, savePosition: () => {},
    nav: { ...nav, start: (i) => { session.feed.startNav(i); }, stop: () => { session.feed.stopNav(); } },
  });
  const root = () => doc.getElementById(PINS_WINDOW_ROOT_ID)!;
  const qroot = () => doc.getElementById(QUESTS_PINS_ROOT_ID)!;
  let tick = 0;
  const redraw = (inp: QuestsPinsInput = input()) => { tick += 1000; pins.update(tick, tick, tick, () => inp); panel.update(tick, tick, tick, () => inp); };
  const navBtn = (n: number) => root().querySelector(`.dwqp-nav[data-nav="${n}"]`) as HTMLElement | null;
  return { doc, session, sent, feed, answer, panel, pins, directions, root, qroot, redraw, navBtn, setNow: (n: number) => { now = n; } };
}
const op = (b: Uint8Array) => ({ op: b[8], indicator: b[9] });
const click = (el: Element | null) => (el as HTMLElement).click();

describe('nav model: button state per indicator', () => {
  const rows = buildIndicators(
    buildTrackerView({ quest: quest(), steps: [tstep()], pin: { ...BEAM }, serverNowUnix: 1000, skewSec: 0 }, false, 0),
    false, input().pins.rows, true).rows;
  it('pin rows map to their slot, not their position; the quest row (indicator 0) has no route button here: its Directions are on its step', () => {
    expect(rows.map((r) => r.slot)).toEqual([0, 2, 4]);
    const none = { kind: 'none' } as const;
    expect(rows.map((r) => navButtonView(r, none).visible)).toEqual([false, true, true]);
    expect(rows.map((r) => navButtonView(r, none).ariaLabel)).toEqual(['', 'Route to Camp', 'Route to Cave']);
    const state = { kind: 'pending', indicator: 4 } as const;
    expect(rows.map((r) => navButtonView(r, state).active)).toEqual([false, false, true]);
    expect(navButtonView(rows[2], state).ariaLabel).toBe('Stop route to Cave');
  });
  it('Disabled hides every button', () => {
    expect(rows.every((r) => !navButtonView(r, { kind: 'disabled' }).visible)).toBe(true);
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

describe('Pins window: route buttons and clicks (player pins)', () => {
  it('every player pin row gets a route button labelled and pressed by state, ordered between the distance and the eye; the quest row has none', async () => {
    const { redraw, navBtn, root } = await make();
    redraw();
    for (const n of [2, 4]) expect(navBtn(n)).not.toBeNull();
    expect(navBtn(0)).toBeNull();
    expect(root().querySelectorAll('.dwqp-nav')).toHaveLength(2);
    expect(navBtn(2)!.getAttribute('aria-label')).toBe('Route to Camp');
    expect(navBtn(2)!.getAttribute('aria-pressed')).toBe('false');
    const kids = [...root().querySelector('.dwqp-ind-row[data-slot="2"]')!.children].map((c) => c.className);
    expect(kids.findIndex((c) => c.includes('dwqp-where'))).toBeLessThan(kids.findIndex((c) => c.includes('dwqp-nav')));
    expect(kids.findIndex((c) => c.includes('dwqp-nav'))).toBeLessThan(kids.findIndex((c) => c.includes('dwqp-eye')));
  });
  it('clicking the route button sends Start for the slot; clicking on the active row sends Stop', async () => {
    const { redraw, navBtn, sent, answer, session } = await make();
    redraw();
    click(navBtn(4));
    expect(sent.map(op)).toEqual([{ op: NavOp.Start, indicator: 4 }]);
    expect(Array.from(sent[0].subarray(4))).toEqual(Array.from(buildNavRequestMessage(NavOp.Start, 4, 1).subarray(4)));
    answer(GOLDEN.snapshot);
    redraw();
    expect(navBtn(4)!.getAttribute('aria-pressed')).toBe('true');
    expect(navBtn(4)!.getAttribute('aria-label')).toBe('Stop route to Cave');
    sent.length = 0;
    click(navBtn(4));
    // Stop is the client's own business: nothing goes to the server.
    expect(sent).toEqual([]);
    expect(session.store.state).toEqual({ kind: 'cleared', indicator: 4, reason: NavClearReason.Stopped });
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

describe('Pins window: route steps list (player pins)', () => {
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
    const { redraw, answer, root, sent, session } = await make();
    redraw();
    session.feed.startNav(2);
    answer(GOLDEN.snapshot);
    redraw();
    sent.length = 0;
    click(root().querySelector('.dwqp-nav-stop'));
    expect(sent).toEqual([]);
    expect(session.store.state).toEqual({ kind: 'cleared', indicator: 2, reason: NavClearReason.Stopped });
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
    applyNav(session.store, { kind: 'pending', indicator: 4 } as never);
    redraw();
    expect(root().querySelector('.dwqp-ind-row[data-slot="4"] + .dwqp-route')!.textContent).toBe(NAV_PENDING_TEXT);
    for (const [reason, text] of [[NavClearReason.NoRoute, 'No known route by portal.'], [NavClearReason.Arrived, 'You have arrived.']] as const) {
      applyNav(session.store, { kind: 'cleared', indicator: 4, reason } as never);
      redraw();
      expect(root().querySelector('.dwqp-ind-row[data-slot="4"] + .dwqp-route')!.textContent).toBe(text);
    }
    applyNav(session.store, { kind: 'cleared', indicator: 4, reason: NavClearReason.Stopped } as never);
    redraw();
    expect(root().querySelectorAll('.dwqp-route').length).toBe(0);
  });
  it('labels reach the DOM as text only', async () => {
    const { redraw, root, session } = await make();
    redraw();
    applyNav(session.store, {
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
    applyNav(session.store, { kind: 'cleared', indicator: 2, reason: NavClearReason.Arrived } as never);
    redraw();
    expect(navBtn(2)!.getAttribute('aria-label')).toBe('Route to Camp');
    expect(doc.activeElement).toBe(navBtn(2));
  });
  it('the sig skips an identical redraw but a store change redraws on its own version bump', async () => {
    const { pins, feed, root } = await make();
    pins.update(0, 1, 1, () => input());
    feed(GOLDEN.snapshot);
    pins.update(1, 1, 1, () => input()); // same tracker revision and pin version: only the nav version moved
    expect(root().querySelectorAll('.dwqp-rs').length).toBe(3);
  });
});

/** The golden route's steps as a QUEST route (indicator 0) with the player on step `current`. */
const questRoute = (current: number) => {
  const r = parseNavRoute(GOLDEN.snapshot);
  if (!r.ok) throw new Error('golden snapshot did not parse');
  return { kind: 'snapshot', indicator: 0, current, nowUnix: 0, reason: 0, steps: r.msg.steps } as never;
};

describe('Quests window: Directions on the step that has the quest pin', () => {
  it('the current step with a pin gets the signpost button; no pin, nav Disabled or no directions dep means none; the Indicators section is gone', async () => {
    const { redraw, qroot, feed } = await make();
    redraw();
    const b = qroot().querySelector('.dwqp-dir') as HTMLElement;
    expect(b).not.toBeNull();
    expect(b.getAttribute('aria-label')).toBe('Directions to Greeter');
    expect(b.getAttribute('aria-pressed')).toBe('false');
    expect(b.closest('.dwqp-step')).not.toBeNull();
    const svg = b.querySelector('svg')!;
    expect(svg.querySelectorAll('path')).toHaveLength(5); // the fork: a stem, two branches, two arrowheads
    expect(svg.querySelector('circle')).toBeNull(); // not the old compass
    expect(qroot().querySelector('.dwqp-ind')).toBeNull();
    expect(qroot().querySelector('.dwqp-nav')).toBeNull();
    redraw(input(false));
    expect(qroot().querySelector('.dwqp-dir')).toBeNull();
    redraw();
    feed(GOLDEN.disabled);
    redraw();
    expect(qroot().querySelector('.dwqp-dir')).toBeNull();
  });
  it('a Directions button needs the directions dep', async () => {
    const win = await loadDomWindow();
    const panel = new QuestsPinsPanel(win.document, win.document.body, qpDeps({ nav: { state: () => ({ kind: 'none' }), version: () => 0 } }));
    panel.update(0, 1, 1, () => input());
    expect(win.document.getElementById(QUESTS_PINS_ROOT_ID)!.querySelector('.dwqp-dir')).toBeNull();
  });
  it('a click starts the quest route (indicator 0) and marks the button on; the legs appear as 1a, 1b, 1c under the step with the current one highlighted and finished ones struck', async () => {
    const { redraw, qroot, sent, session, directions } = await make();
    redraw();
    click(qroot().querySelector('.dwqp-dir'));
    expect(sent.map(op)).toEqual([{ op: NavOp.Start, indicator: 0 }]);
    expect(directions.active).toBe(true);
    applyNav(session.store, { kind: 'pending', indicator: 0 } as never);
    redraw();
    expect(qroot().querySelector('.dwqp-legs')!.textContent).toBe(NAV_PENDING_TEXT);
    applyNav(session.store, questRoute(1));
    redraw();
    const dir = qroot().querySelector('.dwqp-dir') as HTMLElement;
    expect(dir.getAttribute('aria-pressed')).toBe('true');
    expect(dir.getAttribute('aria-label')).toBe('Stop directions to Greeter');
    const step = qroot().querySelector('.dwqp-step')!;
    const legs = step.nextElementSibling as HTMLElement; // right under the step it belongs to
    expect(legs.classList.contains('dwqp-legs')).toBe(true);
    const rows = [...legs.querySelectorAll('.dwqp-leg')];
    expect(rows.map((r) => r.querySelector('.dwqp-leg-n')!.textContent)).toEqual(['1a', '1b', '1c']);
    expect(rows.map((r) => r.querySelector('.dwqp-leg-text')!.textContent)).toEqual(['Recall: /dn Drift Network', 'Take Portal to Holtburg', 'Walk to Pin 2']);
    expect(rows.map((r) => r.querySelector('.dwqp-leg-d')!.textContent)).toEqual(['', '10 m', '5 m']);
    expect(rows.map((r) => r.className.replace('dwqp-leg', '').trim())).toEqual(['dwqp-leg-done', 'dwqp-leg-cur', '']);
    expect(rows[1]!.getAttribute('aria-current')).toBe('step');
    expect(rows[1]!.getAttribute('title')).toBe('Portal: 2/3 Take Portal to Holtburg (10 m)');
    // No P/W letter badges and no Stop footer: the button is the toggle.
    expect(legs.querySelector('.dwqp-rs-tag')).toBeNull();
    expect(legs.querySelector('.dwqp-nav-stop')).toBeNull();
  });
  it('the legs advance as the nav store advances, and a second click turns Directions off and sends Stop', async () => {
    const { redraw, qroot, sent, session, directions } = await make();
    redraw();
    click(qroot().querySelector('.dwqp-dir'));
    applyNav(session.store, questRoute(0));
    redraw();
    expect([...qroot().querySelectorAll('.dwqp-leg')].map((r) => r.className.replace('dwqp-leg', '').trim())).toEqual(['dwqp-leg-cur', '', '']);
    applyNav(session.store, questRoute(2));
    redraw();
    expect([...qroot().querySelectorAll('.dwqp-leg')].map((r) => r.className.replace('dwqp-leg', '').trim())).toEqual(['dwqp-leg-done', 'dwqp-leg-done', 'dwqp-leg-cur']);
    sent.length = 0;
    click(qroot().querySelector('.dwqp-dir'));
    expect(sent).toEqual([]);
    expect(session.store.state).toEqual({ kind: 'cleared', indicator: 0, reason: NavClearReason.Stopped });
    expect(directions.active).toBe(false);
  });
  it('a Cleared note shows under the step (and Stopped shows nothing); a PLAYER pin route never puts legs under the quest step', async () => {
    const { redraw, qroot, session } = await make();
    redraw();
    applyNav(session.store, { kind: 'cleared', indicator: 0, reason: NavClearReason.NoRoute } as never);
    redraw();
    expect(qroot().querySelector('.dwqp-legs')!.textContent).toBe('No known route by portal.');
    applyNav(session.store, { kind: 'cleared', indicator: 0, reason: NavClearReason.Stopped } as never);
    redraw();
    expect(qroot().querySelector('.dwqp-legs')).toBeNull();
    applyNav(session.store, { kind: 'snapshot', indicator: 2, current: 0, nowUnix: 0, reason: 0, steps: (questRoute(0) as { steps: unknown }).steps } as never);
    redraw();
    expect(qroot().querySelector('.dwqp-legs')).toBeNull();
    expect((qroot().querySelector('.dwqp-dir') as HTMLElement).getAttribute('aria-pressed')).toBe('false');
  });
  it('under a later current step the labels take that step\'s number (3a, 3b ...), in the expanded list too', async () => {
    const { panel, session, qroot } = await make();
    const three = (): QuestsPinsInput => ({
      tracker: buildTrackerView({ quest: { ...quest(), currentStep: 2 }, steps: [{ ...tstep(), state: 'done' }, { ...tstep(), state: 'done' }, tstep()], pin: { ...BEAM }, serverNowUnix: 1000, skewSec: 0 }, false, 0),
      pins: { rows: pinsPanelRows([], true, { x: 0, y: 0, z: 0 }, false), enabled: true },
    });
    panel.update(1, 1, 1, three);
    click(qroot().querySelector('.dwqp-dir'));
    applyNav(session.store, questRoute(0));
    panel.update(2, 2, 2, three);
    expect([...qroot().querySelectorAll('.dwqp-leg-n')].map((e) => e.textContent)).toEqual(['3a', '3b', '3c']);
    expect(qroot().querySelectorAll('.dwqp-dir')).toHaveLength(1); // only the current step has a pin
  });
  it('labels reach the DOM as text only', async () => {
    const { redraw, qroot, session, directions } = await make();
    redraw();
    directions.toggle('Mite_Maze', 0);
    applyNav(session.store, { kind: 'snapshot', indicator: 0, current: 0, nowUnix: 0, reason: 0,
      steps: [{ kind: 0, flags: 1, cell: 0, x: 0, y: 0, z: 0, realm: 0, distance: 0, toCell: 0, toX: 0, toY: 0, toZ: 0, label: '<img src=x onerror=alert(1)>' }] } as never);
    redraw();
    expect(qroot().querySelector('img')).toBeNull();
    expect(qroot().querySelector('.dwqp-leg-text')!.textContent).toBe('<img src=x onerror=alert(1)>Locked');
  });
  it('keyboard focus stays on the Directions button across the redraws its own press causes', async () => {
    const { doc, redraw, qroot, session } = await make();
    redraw();
    (qroot().querySelector('.dwqp-dir') as HTMLElement).focus();
    click(qroot().querySelector('.dwqp-dir'));
    applyNav(session.store, questRoute(1));
    redraw();
    expect(doc.activeElement).toBe(qroot().querySelector('.dwqp-dir'));
  });
});

describe('Quests window: sub-steps belong to a live Directions request', () => {
  it('a quest route held with no Directions request behind it draws no legs (it cannot sit there ownerless); a no-route note still shows', async () => {
    const { redraw, qroot, session, directions } = await make();
    applyNav(session.store, questRoute(1));
    redraw();
    expect(directions.active).toBe(false);
    expect(qroot().querySelector('.dwqp-legs')).toBeNull();
    applyNav(session.store, { kind: 'pending', indicator: 0 } as never);
    redraw();
    expect(qroot().querySelector('.dwqp-legs')).toBeNull();
    applyNav(session.store, { kind: 'cleared', indicator: 0, reason: NavClearReason.NoRoute } as never);
    redraw();
    expect(qroot().querySelector('.dwqp-legs')!.textContent).toBe('No known route by portal.');
  });
  it('a Start that did not go out leaves the button off (no pressed state to wait out)', async () => {
    const win = await loadDomWindow();
    const calls: string[] = [];
    const directions = new QuestDirections({ nav: () => ({ kind: 'none' }), start: () => { calls.push('start'); return false; }, stop: () => { calls.push('stop'); }, now: () => 0, tripRunning: () => false });
    const panel = new QuestsPinsPanel(win.document, win.document.body, qpDeps({ loadUi: () => ({ ...DEFAULT_QP_UI }), nav: { state: () => ({ kind: 'none' }), version: () => 0 }, directions }));
    panel.update(1, 1, 1, () => input());
    click(win.document.getElementById(QUESTS_PINS_ROOT_ID)!.querySelector('.dwqp-dir'));
    expect(calls).toEqual(['start']);
    expect((win.document.getElementById(QUESTS_PINS_ROOT_ID)!.querySelector('.dwqp-dir') as HTMLElement).getAttribute('aria-pressed')).toBe('false');
  });
});
