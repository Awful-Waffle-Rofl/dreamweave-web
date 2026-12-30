/**
 * DreamWeave Quests window (window id 21) on a happy-dom document: the quest part (steps, Mark complete, Mark done,
 * footer), the header (pills, reward bag), collapse, close and the HUD icon, the Indicators section (eyes, rename, Hide all),
 * the Quest started toast and Just started row, resize and snapping hooks. The model is in verify-dreamweave-quests-pins-model.ts.
 */
import { describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { qpDeps } from './_harness/questsPins.js';
import type { TrackerQuest, TrackerStep } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import type { TrackerState } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { TRACKER_COMPLETE_TEXT, TRACKER_GUIDE_MISSING_TEXT, TRACKER_SEASON_CLOSED_TEXT, buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import {
  DONE_TIMEOUT_MS, QUESTS_PINS_ROOT_ID, QUEST_TOAST_ROOT_ID, STEP_MARK_TIMEOUT_MS, QuestsPinsPanel, type QuestsPinsDeps, type QuestsPinsInput,
} from '../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import { DEFAULT_QP_UI, QP_TOAST_MS, type QpUiState } from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';
import { pinsPanelRows } from '../packages/renderer/src/dreamweave/pins/pinsPanelModel.js';
import { PinFlag, PinOp, type PinEntry, type PinRequestArgs } from '../packages/renderer/src/dreamweave/pins/pinWire.js';
import { setWindowIconVisible, buildHudIcons } from '../packages/renderer/src/dreamweave/reportissue/ReportIssueForm.js';
import type { WindowSnapHooks } from '../packages/renderer/src/dreamweave/ui/snap/snapController.js';
import { ZLayer, zLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';
import { RANDOM_QUEST_TEXT } from '../packages/renderer/src/dreamweave/quests/randomQuestButton.js';

const NOW_MS = 1_000_000_000_000; // local clock
const SKEW = 5000; // the server runs 5000 s ahead of the local clock
const SERVER_NOW = NOW_MS / 1000 + SKEW;
const QID = 'Mite_Maze';

function quest(over: Partial<TrackerQuest> = {}): TrackerQuest {
  return {
    hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1,
    currentStep: 0, availableAtUnix: 0, questId: QID, title: 'Mite Maze', wikiUrl: 'https://wiki.example/Mite_Maze', attribution: '', levelMin: 0, levelMax: 0, kind: 'unknown',
    reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] }, ...over,
  };
}
function step(over: Partial<TrackerStep> = {}): TrackerStep {
  return { state: 'todo', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 'Do a thing', ...over };
}
function tstate(q: Partial<TrackerQuest>, steps: TrackerStep[], pin: TrackerState['pin'] = null): TrackerState {
  return { quest: quest(q), steps, pin, serverNowUnix: SERVER_NOW, skewSec: SKEW };
}
const pinEntry = (over: Partial<PinEntry> = {}): PinEntry => ({ slot: 1, flags: 0, cellId: 0xa9b40001, x: 100, y: 100, z: 50, realmId: 0, label: 'Camp', place: '', ...over });
const EXPANDED: QpUiState = { ...DEFAULT_QP_UI, stepsFor: QID };

/** The tracker view plus the pin rows, the way main.ts builds them. */
const input = (state: TrackerState | null, entries: PinEntry[] = [], enabled = true): QuestsPinsInput => ({
  tracker: buildTrackerView(state, false, NOW_MS),
  pins: { rows: pinsPanelRows(entries, enabled, { x: 0, y: 0, z: 0 }, false), enabled },
});

async function make(over: Partial<QuestsPinsDeps> & { ui?: QpUiState } = {}) {
  const win = await loadDomWindow();
  const doc: Document = win.document;
  const calls: string[] = [];
  const urls: string[] = [];
  const requests: PinRequestArgs[] = [];
  const tracked: string[] = [];
  const icon: boolean[] = [];
  let doneSends = 0;
  let doneResult = true;
  let stepResult = true;
  let trackResult = true;
  const stepCalls: string[] = [];
  let ui: QpUiState = { ...(over.ui ?? EXPANDED) }; // the full step list unless a test asks for the compact one
  const saves: QpUiState[] = [];
  const geoms: Array<{ x?: number; y?: number; w?: number; h?: number }> = [];
  const { ui: _ignored, ...rest } = over;
  void _ignored;
  const panel = new QuestsPinsPanel(doc, doc.body, qpDeps({
    untrack: () => calls.push('untrack'), done: () => { calls.push('done'); doneSends++; return doneResult; },
    markStep: (i, id) => { stepCalls.push(`mark ${i} ${id}`); return stepResult; }, unmarkStep: (i, id) => { stepCalls.push(`unmark ${i} ${id}`); return stepResult; },
    track: (id) => { tracked.push(id); return trackResult; }, random: () => calls.push('random'), openList: () => calls.push('list'), openUrl: (u) => urls.push(u),
    pinRequest: (r) => requests.push(r),
    loadUi: () => ({ ...ui }), saveUi: (s) => { ui = { ...s }; saves.push({ ...s }); },
    saveGeometry: (g) => { geoms.push(g); }, onIconVisible: (v) => icon.push(v),
    ...rest,
  }));
  const root = () => doc.getElementById(QUESTS_PINS_ROOT_ID);
  const toast = () => doc.getElementById(QUEST_TOAST_ROOT_ID);
  return { win, doc, panel, calls, urls, saves, root, toast, requests, tracked, icon, geoms, doneSends: () => doneSends, failDone: () => { doneResult = false; }, stepCalls, failStep: () => { stepResult = false; }, failTrack: () => { trackResult = false; } };
}
const qpinFor = (mode: 'beam' | 'unreachable' = 'beam'): NonNullable<TrackerState['pin']> => ({
  mode, gated: false, routeWaypoint: false, otherRealm: false, cellId: 0xa9b40001, x: 100, y: 100, z: 30, realmId: 0, label: 'Greeter', place: '',
});
const questView = (q: Partial<TrackerQuest> = {}, steps: TrackerStep[] = [step({ state: 'current', text: 'Find the lever', counter: { have: 7, need: 10 } })], pin: TrackerState['pin'] = null): QuestsPinsInput =>
  input(tstate(q, steps, pin));
const click = (el: Element | null) => (el as HTMLElement).click();
const btn = (root: HTMLElement, label: string) => [...root.querySelectorAll('button')].find((b) => (b.textContent || b.title) === label) ?? null;
const FIVE = [
  step({ state: 'done', text: 'one' }), step({ state: 'done', text: 'two' }), step({ state: 'current', text: 'three' }),
  step({ state: 'todo', text: 'four' }), step({ state: 'hidden' }),
];

describe('Quests window DOM', () => {
  it('shows the counter, the cooldown line and the attribution', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => questView({ cooldown: true, availableAtUnix: SERVER_NOW + 3600, attributed: true, attribution: 'Fandom', exclusive: true }));
    const r = root()!;
    expect(r.querySelector('.dwqp-count')!.textContent).toBe('7 / 10');
    // A clock icon and the abbreviated time; the full sentence is the tooltip. The "Source" line is gone: its text is the Source wiki tooltip.
    expect(r.querySelector('.dwqp-cooldown')!.textContent).toBe('1h');
    expect(r.querySelector('.dwqp-cooldown svg')).not.toBeNull();
    expect(r.querySelector('.dwqp-cooldown')!.getAttribute('title')).toBe('Available again in 1h');
    expect(r.querySelector('.dwqp-attribution')).toBeNull();
    expect(btn(r, 'Source wiki')!.getAttribute('title')).toBe('Fandom'); // verbatim: the server's text is the whole credit
    expect(r.textContent).not.toContain('Fandom');
    expect(r.querySelector('.dwqp-badge')!.getAttribute('title')).toBe('This quest is exclusive to DreamWeave.');
    expect(r.querySelector('.dwqp-badge')!.textContent).toBe('Exclusive');
  });
  it('Mark complete: shown only with ManualFinish, one click sends once, disabled until the next update, gone once complete', async () => {
    const { panel, root, calls, doneSends } = await make();
    panel.update(0, 1, 0, () => questView());
    expect(btn(root()!, 'Mark complete')).toBeNull(); // an old server never sets the bit
    panel.update(0, 2, 0, () => questView({ manualFinish: true }));
    const b = btn(root()!, 'Mark complete') as HTMLButtonElement;
    expect(b.disabled).toBe(false);
    // Sits beside Untrack, ahead of it.
    const labels = [...root()!.querySelectorAll('.dwqp-buttons button')].map((x) => x.textContent);
    expect(labels.indexOf('Mark complete')).toBe(labels.indexOf('Untrack') - 1);
    click(b);
    expect(doneSends()).toBe(1);
    const after = btn(root()!, 'Mark complete') as HTMLButtonElement;
    expect(after.disabled).toBe(true);
    click(after); // a disabled button does not fire, and the panel would refuse a second send anyway
    panel.update(1000, 2, 0, () => questView({ manualFinish: true })); // same revision: no update has arrived
    expect((btn(root()!, 'Mark complete') as HTMLButtonElement).disabled).toBe(true);
    expect(doneSends()).toBe(1);
    // A stale click answered by an unchanged tracker update: enabled again.
    panel.update(2000, 3, 0, () => questView({ manualFinish: true }));
    expect((btn(root()!, 'Mark complete') as HTMLButtonElement).disabled).toBe(false);
    click(btn(root()!, 'Mark complete'));
    expect(doneSends()).toBe(2);
    // The complete update removes the button.
    panel.update(3000, 4, 0, () => questView({ complete: true, manualFinish: false }, [step({ state: 'done' })]));
    expect(btn(root()!, 'Mark complete')).toBeNull();
    expect(calls.filter((c) => c === 'done').length).toBe(2);
  });
  it('Mark complete re-enables after 5 s with no update (a lost reply), and not before', async () => {
    const { panel, root, doneSends } = await make();
    panel.update(1000, 1, 0, () => questView({ manualFinish: true }));
    click(btn(root()!, 'Mark complete'));
    expect(doneSends()).toBe(1);
    panel.update(1000 + DONE_TIMEOUT_MS - 1, 1, 0, () => questView({ manualFinish: true }));
    expect((btn(root()!, 'Mark complete') as HTMLButtonElement).disabled).toBe(true);
    panel.update(1000 + DONE_TIMEOUT_MS + 1000, 1, 0, () => questView({ manualFinish: true }));
    expect((btn(root()!, 'Mark complete') as HTMLButtonElement).disabled).toBe(false);
  });
  it('a store change between frames does not clear a click made before the next frame (the click is stamped with the newest revision seen)', async () => {
    const { panel, root, doneSends } = await make();
    panel.update(0, 1, 0, () => questView({ manualFinish: true }));
    panel.update(16, 2, 0, () => questView({ manualFinish: true }));
    click(btn(root()!, 'Mark complete'));
    expect(doneSends()).toBe(1);
    panel.update(32, 2, 0, () => questView({ manualFinish: true })); // same revision as the click: still waiting
    expect((btn(root()!, 'Mark complete') as HTMLButtonElement).disabled).toBe(true);
    panel.update(48, 3, 0, () => questView({ manualFinish: true })); // the reply
    expect((btn(root()!, 'Mark complete') as HTMLButtonElement).disabled).toBe(false);
  });
  it('a click right after the window reopens (open() forgets the drawn revision) stays disabled until a real update', async () => {
    const { panel, root, doneSends } = await make();
    panel.update(0, 5, 0, () => questView({ manualFinish: true }));
    panel.toggle(); // close
    panel.toggle(); // reopen: lastRevision reset, lastView redrawn
    click(btn(root()!, 'Mark complete'));
    expect(doneSends()).toBe(1);
    panel.update(16, 5, 0, () => questView({ manualFinish: true }));
    expect((btn(root()!, 'Mark complete') as HTMLButtonElement).disabled).toBe(true);
  });
  it('the handler refuses a second send while busy, even when a stale button still fires', async () => {
    const { panel, root, doneSends } = await make();
    panel.update(0, 1, 0, () => questView({ manualFinish: true }));
    const stale = btn(root()!, 'Mark complete') as HTMLButtonElement; // the node a stale listener would belong to
    click(stale);
    stale.disabled = false; // as if the DOM node were stale and enabled
    click(stale);
    expect(doneSends()).toBe(1);
  });
  it('Mark complete is not offered on a complete quest even if the bit lingers', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => questView({ complete: true, manualFinish: true }, [step({ state: 'done' })]));
    expect(btn(root()!, 'Mark complete')).toBeNull();
  });
  it('Mark complete that was not sent (rate limit) leaves the button live', async () => {
    const { panel, root, failDone, doneSends } = await make();
    panel.update(0, 1, 0, () => questView({ manualFinish: true }));
    failDone();
    click(btn(root()!, 'Mark complete'));
    expect(doneSends()).toBe(1);
    expect((btn(root()!, 'Mark complete') as HTMLButtonElement).disabled).toBe(false);
  });
  it('the stamp icon shows on a todo and a current step, not on a done step or one without the flag; two current steps both render as current', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => questView({ currentStep: null }, [
      step({ state: 'done', text: 'a', earnsStamp: true }), step({ state: 'current', text: 'b', earnsStamp: true }),
      step({ state: 'current', text: 'c' }), step({ state: 'todo', text: 'd', earnsStamp: true }),
    ]));
    const rows = [...root()!.querySelectorAll('.dwqp-step')];
    expect(rows.map((r) => r.querySelectorAll('.dwqp-stamp').length)).toEqual([0, 1, 0, 1]);
    const icon = rows[1].querySelector('.dwqp-stamp') as HTMLElement;
    expect(icon.getAttribute('aria-label')).toBe('Earns a quest stamp');
    expect(icon.title).toBe('Earns a quest stamp');
    expect(icon.textContent).toBe('');
    expect(icon.querySelector('svg rect')).not.toBeNull();
    expect(root()!.querySelectorAll('.dwqp-step.dwqp-current').length).toBe(2);
  });
  it('Mark done shows only on a Markable step, Unmark only on a Marked one, never on a hidden step or an old server', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => questView({}, [step({ state: 'current', text: 'a' }), step({ state: 'todo', text: 'b' })]));
    expect(btn(root()!, 'Mark done')).toBeNull();
    expect(btn(root()!, 'Unmark')).toBeNull();
    panel.update(0, 2, 0, () => questView({}, [
      step({ state: 'current', text: 'a', markable: true }), step({ state: 'done', text: 'b', marked: true }), step({ state: 'hidden', markable: true, marked: true }),
    ]));
    const rows = [...root()!.querySelectorAll('.dwqp-step')];
    expect([...rows[0].querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Mark done']);
    expect([...rows[1].querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Unmark']);
    expect(rows[2].querySelectorAll('button').length).toBe(0);
  });
  it('a guided step reads Skip / Unskip, a skipped one is struck gray with a skipped tag, and a guided current step shows Skip with the Directions button available', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => questView({}, [
      step({ state: 'current', text: 'a', optional: true, guided: true, markable: true }),
      step({ state: 'todo', text: 'b', optional: true, guided: true, marked: true }),
      step({ state: 'todo', text: 'c', optional: true, markable: true }),
    ]));
    const rows = [...root()!.querySelectorAll('.dwqp-step')];
    expect(rows.length).toBe(3);
    expect([...rows[0].querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Skip']);
    expect([...rows[1].querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Unskip']);
    expect(rows[1].classList.contains('dwqp-skipped')).toBe(true);
    expect(rows[1].classList.contains('dwqp-done')).toBe(false);
    expect([...rows[1].querySelectorAll('.dwqp-tag')].map((t) => t.textContent)).toEqual(['optional', 'skipped']);
    expect([...rows[2].querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Mark done']); // non-guided optional: today's behaviour
  });
  it('a passed-over guided step is struck gray with a skipped tag and no button; a guided step ahead of current offers Skip only if Markable', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => questView({ currentStep: 2 }, [
      step({ state: 'todo', text: 'p', optional: true, guided: true, markable: true }),
      step({ state: 'done', text: 'd' }),
      step({ state: 'current', text: 'c' }),
      step({ state: 'todo', text: 'a1', optional: true, guided: true, markable: true }),
      step({ state: 'todo', text: 'a2', optional: true, guided: true }),
    ]));
    const rows = [...root()!.querySelectorAll('.dwqp-step')];
    expect(rows[0].classList.contains('dwqp-skipped')).toBe(true);
    expect([...rows[0].querySelectorAll('.dwqp-tag')].map((t) => t.textContent)).toEqual(['optional', 'skipped']);
    expect(rows[0].querySelectorAll('button').length).toBe(0);
    expect([...rows[3].querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Skip']);
    expect(rows[3].classList.contains('dwqp-skipped')).toBe(false);
    expect(rows[4].querySelectorAll('button').length).toBe(0);
  });
  it('a Mark done click sends once with the step index and quest id, holds every step control disabled until the next update', async () => {
    const { panel, root, stepCalls } = await make();
    const view = () => questView({}, [step({ state: 'done', marked: true }), step({ state: 'current', markable: true }), step({ state: 'todo', markable: true })]);
    panel.update(0, 1, 0, view);
    const b = btn(root()!, 'Mark done') as HTMLButtonElement;
    click(b);
    expect(stepCalls).toEqual(['mark 1 Mite_Maze']);
    const all = [...root()!.querySelectorAll('.dwqp-step-btn')] as HTMLButtonElement[];
    expect(all.length).toBe(3);
    expect(all.every((x) => x.disabled)).toBe(true);
    click(all[0]); click(all[2]); // disabled buttons do not fire
    panel.update(16, 1, 0, view); // no reply yet
    expect(stepCalls.length).toBe(1);
    panel.update(32, 2, 0, view); // the reply
    expect(([...root()!.querySelectorAll('.dwqp-step-btn')] as HTMLButtonElement[]).every((x) => !x.disabled)).toBe(true);
    click(btn(root()!, 'Unmark'));
    expect(stepCalls).toEqual(['mark 1 Mite_Maze', 'unmark 0 Mite_Maze']);
  });
  it('a step click that was not sent leaves the control live; a lost reply re-enables after the timeout', async () => {
    const { panel, root, stepCalls, failStep } = await make();
    const view = () => questView({}, [step({ state: 'current', markable: true })]);
    panel.update(1000, 1, 0, view);
    failStep();
    click(btn(root()!, 'Mark done'));
    expect(stepCalls.length).toBe(1);
    expect((btn(root()!, 'Mark done') as HTMLButtonElement).disabled).toBe(false);
    const ok2 = await make();
    ok2.panel.update(1000, 1, 0, view);
    click(btn(ok2.root()!, 'Mark done'));
    ok2.panel.update(1000 + STEP_MARK_TIMEOUT_MS - 1, 1, 0, view);
    expect((btn(ok2.root()!, 'Mark done') as HTMLButtonElement).disabled).toBe(true);
    ok2.panel.update(1000 + STEP_MARK_TIMEOUT_MS + 1, 1, 0, view);
    expect((btn(ok2.root()!, 'Mark done') as HTMLButtonElement).disabled).toBe(false);
  });
  it('a step click keeps the step list node and its scroll (disabled flips in place, also across the reply redraw)', async () => {
    const { panel, root } = await make();
    const view = (t = 'a') => questView({}, [step({ state: 'current', text: t, markable: true }), step({ state: 'todo', text: 'b' })]);
    panel.update(0, 1, 0, () => view());
    const list = root()!.querySelector('.dwqp-steps') as HTMLElement;
    list.scrollTop = 40;
    click(btn(root()!, 'Mark done'));
    expect(root()!.querySelector('.dwqp-steps')).toBe(list);
    expect(list.scrollTop).toBe(40);
    expect((btn(root()!, 'Mark done') as HTMLButtonElement).disabled).toBe(true);
    panel.update(16, 2, 0, () => view('changed')); // the reply changes the text: the list is rebuilt, the scroll carries over
    const after = root()!.querySelector('.dwqp-steps') as HTMLElement;
    expect(after.scrollTop).toBe(40);
    expect((btn(root()!, 'Mark done') as HTMLButtonElement).disabled).toBe(false);
  });
  it('endSession clears the step busy flag, so the next session starts with live controls', async () => {
    const { panel, root, stepCalls } = await make();
    const view = () => questView({}, [step({ state: 'current', markable: true })]);
    panel.update(0, 1, 0, view);
    click(btn(root()!, 'Mark done'));
    expect((btn(root()!, 'Mark done') as HTMLButtonElement).disabled).toBe(true);
    panel.endSession();
    panel.update(0, 1, 0, view); // same revision as the click: only endSession can have released it
    expect((btn(root()!, 'Mark done') as HTMLButtonElement).disabled).toBe(false);
    click(btn(root()!, 'Mark done'));
    expect(stepCalls.length).toBe(2);
  });
  it('a step with both bits set shows Unmark only; a complete quest shows neither control', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => questView({}, [step({ state: 'done', markable: true, marked: true })]));
    expect([...root()!.querySelectorAll('.dwqp-step-btn')].map((b) => b.textContent)).toEqual(['Unmark']);
    panel.update(0, 2, 0, () => questView({ complete: true }, [step({ state: 'done', markable: true, marked: true })]));
    expect(root()!.querySelectorAll('.dwqp-step-btn').length).toBe(0);
  });
  it('a stale enabled step button cannot send a second request while busy', async () => {
    const { panel, root, stepCalls } = await make();
    panel.update(0, 1, 0, () => questView({}, [step({ state: 'current', markable: true })]));
    const stale = btn(root()!, 'Mark done') as HTMLButtonElement;
    click(stale);
    stale.disabled = false;
    click(stale);
    expect(stepCalls.length).toBe(1);
  });
  it('Complete and GuideMissing states (GuideMissing keeps the wiki link)', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => questView({ complete: true, guideMissing: true }, []));
    expect(root()!.textContent).toContain(TRACKER_COMPLETE_TEXT);
    expect(root()!.textContent).toContain(TRACKER_GUIDE_MISSING_TEXT);
    expect(btn(root()!, 'Source wiki')).not.toBeNull();
  });
  it('v5 SeasonClosed shows the NPCs-gone note in the HUD, and not on a complete quest', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => questView({ seasonClosed: true }, [step({ state: 'current' })]));
    expect(root()!.textContent).toContain("Out of season: this quest's NPCs are gone until the event returns.");
    expect(root()!.textContent).toContain(TRACKER_SEASON_CLOSED_TEXT);
    panel.update(1000, 1, 0, () => questView({ seasonClosed: true, complete: true }, []));
    expect(root()!.textContent).not.toContain(TRACKER_SEASON_CLOSED_TEXT);
    panel.update(2000, 1, 0, () => questView({}, [step({ state: 'current' })]));
    expect(root()!.textContent).not.toContain(TRACKER_SEASON_CLOSED_TEXT);
  });
  it('rebuilds once a second for a counting-down cooldown or moving pins, and redraws only when the result differs', async () => {
    const { panel, root } = await make();
    let builds = 0;
    const build = () => { builds++; return questView({ cooldown: true, availableAtUnix: SERVER_NOW + 3600 }); };
    panel.update(0, 1, 0, build);
    panel.update(500, 1, 0, build);
    expect(builds).toBe(1);
    panel.update(1000, 1, 0, build);
    expect(builds).toBe(2);
    expect(root()).not.toBeNull();
    // Pin distances can change with no store change, so the model is rebuilt each second; an identical result is not redrawn.
    let plain = 0;
    const { panel: p2, root: root2 } = await make();
    const b2 = () => { plain++; return questView(); };
    p2.update(0, 1, 0, b2);
    const first = root2()!.querySelector('.dwqp-body');
    p2.update(500, 1, 0, b2);
    expect(plain).toBe(1);
    p2.update(5000, 1, 0, b2);
    expect(plain).toBe(2);
    expect(root2()!.querySelector('.dwqp-body')).toBe(first);
  });
  it('F2: a cooldown tick that does not change the text keeps the step list node and its scroll; a text change redraws', async () => {
    const { panel, root } = await make();
    const at = (leftSec: number) => () => questView({ cooldown: true, availableAtUnix: SERVER_NOW + leftSec });
    panel.update(0, 1, 0, at(3600 + 30));
    const list = root()!.querySelector('.dwqp-steps') as HTMLElement;
    list.scrollTop = 40;
    panel.update(1000, 1, 0, at(3600 + 29));
    expect(root()!.querySelector('.dwqp-steps')).toBe(list);
    expect(list.scrollTop).toBe(40);
    panel.update(2000, 1, 0, at(3600 - 31)); // crossed into the next minute
    expect(root()!.querySelector('.dwqp-cooldown')!.textContent).toBe('59m');
    expect(root()!.querySelector('.dwqp-cooldown')!.getAttribute('title')).toBe('Available again in 59m');
    expect(root()!.querySelector('.dwqp-steps')).not.toBe(list);
  });
  it('opens by default for a tracked quest, with textContent only, the registry z-index and its title', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => questView({ title: '<b>Mite</b>' }, [step({ state: 'current', text: '<img src=x>' })]));
    expect(panel.isOpen).toBe(true);
    const r = root()!;
    expect(r.style.zIndex).toBe(zLayer(ZLayer.PANEL_BASE));
    expect(r.querySelector('.dwqp-title-text')!.textContent).toBe('Quests');
    expect(r.querySelector('img')).toBeNull();
    expect(r.querySelector('.dwqp-qtitle')!.textContent).toBe('<b>Mite</b>');
    expect(r.querySelector('.dwqp-step.dwqp-current .dwqp-text')!.textContent).toBe('1. <img src=x>');
    expect(r.style.width).toBe('340px');
    expect(r.style.background).toContain('rgba(22, 20, 10, 0.5)');
  });
  it('the empty state says "No quest tracked" with Random and List, and the window is still open', async () => {
    const { panel, root, calls } = await make();
    panel.update(0, 1, 0, () => input(null));
    expect(panel.isOpen).toBe(true);
    const r = root()!;
    expect(r.textContent).toContain('No quest tracked');
    click(btn(r, RANDOM_QUEST_TEXT));
    click(btn(r, 'List'));
    expect(btn(r, 'Pins')).toBeNull(); // the radar's pin button opens the Pins window
    expect(calls).toEqual(['random', 'list']);
    expect(r.querySelector('.dwqp-ind')).toBeNull();
  });
  it('a window height saved while the Indicators section was in it is dropped once (the section moved out); a migrated one keeps its height', async () => {
    const old = await make({ ui: { ...DEFAULT_QP_UI }, loadGeometry: () => ({ x: 10, y: 20, w: 400, h: 500 }) }); // heightRev 0: saved before the move
    old.panel.update(0, 1, 0, () => input(null));
    expect(old.geoms).toEqual([{ x: 10, y: 20, w: 400, h: undefined }]);
    expect(old.saves.at(-1)).toMatchObject({ heightRev: 1 });
    const kept = await make({ ui: { ...DEFAULT_QP_UI, heightRev: 1 }, loadGeometry: () => ({ x: 10, y: 20, w: 400, h: 500 }) });
    kept.panel.update(0, 1, 0, () => input(null));
    expect(kept.geoms).toEqual([]);
  });
  it('footer: Source wiki (http link, attribution as its tooltip), Untrack, Random, List; no wiki button without a safe link', async () => {
    const { panel, root, calls, urls } = await make();
    panel.update(0, 1, 0, () => questView({ attributed: true, attribution: "Source: Asheron's Call Community Wiki (CC-BY-SA)" }));
    const r = root()!;
    expect(btn(r, 'Source wiki')!.title).toBe("Source: Asheron's Call Community Wiki (CC-BY-SA)");
    click(btn(r, 'Source wiki')); click(btn(r, 'Untrack')); click(btn(r, RANDOM_QUEST_TEXT)); click(btn(r, 'List'));
    expect(urls).toEqual(['https://wiki.example/Mite_Maze']);
    expect(calls).toEqual(['untrack', 'random', 'list']);
    panel.update(0, 2, 0, () => questView({ wikiUrl: 'javascript:alert(1)' }));
    expect(btn(root()!, 'Source wiki')).toBeNull();
    const labels = [...root()!.querySelectorAll<HTMLElement>('.dwqp-buttons button')].map((b) => b.textContent || b.title);
    expect(labels).toEqual(['Untrack', 'List', RANDOM_QUEST_TEXT]);
    expect(btn(root()!, 'Pins')).toBeNull();
  });
  it('Random is a die with a tooltip and an accessible name, with a quest tracked and without', async () => {
    const { panel, root, calls } = await make();
    for (const [rev, view] of [[1, questView()], [2, input(null)]] as const) {
      panel.update(0, rev, 0, () => view);
      const b = [...root()!.querySelectorAll('.dwqp-buttons button')].filter((x) => x.querySelector('svg'));
      expect(b.map((x) => [(x as HTMLElement).title, x.getAttribute('aria-label'), x.textContent])).toEqual([['Pick a random quest', 'Pick a random quest', '']]);
      expect(b[0]!.querySelectorAll('circle')).toHaveLength(6); // three faces: 1, 2 and 3
      expect(b[0]!.nextElementSibling).toBeNull(); // the last button on the right
      expect(b[0]!.classList.contains('dwqp-die')).toBe(true); // the style that keeps it from stretching
      click(b[0] as HTMLElement);
    }
    expect(calls).toEqual(['random', 'random']);
  });
  it('Source wiki without an attribution has a plain tooltip; a credit with no link rides a bare "Source" label', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => questView());
    expect(btn(root()!, 'Source wiki')!.title).toBe('Open the wiki page for this quest');
    panel.update(0, 2, 0, () => questView({ wikiUrl: '', attributed: true, attribution: 'Fandom' }));
    expect(btn(root()!, 'Source wiki')).toBeNull();
    const src = root()!.querySelector('.dwqp-source') as HTMLElement;
    expect([src.textContent, src.title]).toEqual(['Source', 'Fandom']);
  });
  it('the Source credit reaches keyboard and screen-reader users too: the button carries it as its aria-label, the bare label is focusable and labelled', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => questView({ attributed: true, attribution: 'Fandom (CC-BY-SA)' }));
    const b = btn(root()!, 'Source wiki')!;
    expect(b.tagName).toBe('BUTTON'); // natively focusable
    expect([b.title, b.getAttribute('aria-label')]).toEqual(['Fandom (CC-BY-SA)', 'Source wiki: Fandom (CC-BY-SA)']);
    panel.update(0, 2, 0, () => questView({ wikiUrl: '', attributed: true, attribution: 'Fandom (CC-BY-SA)' }));
    const src = root()!.querySelector('.dwqp-source') as HTMLElement;
    expect([src.tabIndex, src.title, src.getAttribute('aria-label')]).toEqual([0, 'Fandom (CC-BY-SA)', 'Source: Fandom (CC-BY-SA)']);
  });
  it('an optional segment clips its fill to the padding box, so the dash gaps show the dark panel, not the fill', async () => {
    const { doc, panel } = await make();
    panel.update(0, 1, 0, () => questView());
    const css = [...doc.querySelectorAll('style')].map((e) => e.textContent ?? '').find((t) => t.includes('.dwqp-seg.dwqp-seg-opt')) ?? '';
    const rule = /\.dwqp-seg\.dwqp-seg-opt\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toContain('border:2px dashed');
    expect(rule).toContain('background-clip:padding-box');
  });
  it('a cooldown with no time says so beside the clock; an elapsed one reads "now"', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => questView({ cooldown: true, availableAtUnix: 0 }));
    expect([root()!.querySelector('.dwqp-cooldown')!.textContent, root()!.querySelector('.dwqp-cooldown')!.getAttribute('title')]).toEqual(['On cooldown', 'On cooldown']);
    panel.update(0, 2, 0, () => questView({ cooldown: true, availableAtUnix: SERVER_NOW - 5 }));
    expect([root()!.querySelector('.dwqp-cooldown')!.textContent, root()!.querySelector('.dwqp-cooldown')!.getAttribute('title')]).toEqual(['now', 'Available now']);
  });
  it('Exclusive badge keeps its tooltip; Pin here, Clear all and Pin target are not in the quest window (they moved to the Pins window)', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => questView({ exclusive: true }));
    expect(root()!.querySelector('.dwqp-badge')!.getAttribute('title')).toBe('This quest is exclusive to DreamWeave.');
    expect(btn(root()!, 'Pin here')).toBeNull();
    expect(btn(root()!, 'Clear all')).toBeNull();
    expect(btn(root()!, 'Pin target')).toBeNull();
  });

  // ---- header

  it('header: gold title, Lv pill omitted at 0, kind pill omitted when unknown', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => questView());
    expect(root()!.querySelector('.dwqp-level')).toBeNull();
    expect(root()!.querySelector('.dwqp-kind')).toBeNull();
    panel.update(0, 2, 0, () => questView({ levelMin: 40, kind: 'daily' }));
    expect(root()!.querySelector('.dwqp-level')!.textContent).toBe('Lv 40+');
    expect(root()!.querySelector('.dwqp-kind')!.textContent).toBe('Daily');
  });
  it('the reward bag is a labelled button whose tooltip is hover and focus driven, with text per status', async () => {
    const { panel, root } = await make();
    const lines = (r: HTMLElement) => [...r.querySelectorAll('.dwqp-tip .dwqp-tip-head, .dwqp-tip .dwqp-tip-line')].map((e) => e.textContent);
    panel.update(0, 1, 0, () => questView({ reward: { status: 'derived', random: false, varies: false, partial: false, lines: ['30,000,000 XP', 'Empyrean Sword'] } }));
    const bag = root()!.querySelector('button.dwqp-bag') as HTMLElement;
    expect(bag.getAttribute('aria-label')).toBe('Quest reward');
    expect(bag.querySelector('svg')).not.toBeNull();
    expect(bag.getAttribute('aria-describedby')).toBe(root()!.querySelector('.dwqp-tip')!.id);
    expect(root()!.querySelector('.dwqp-tip')!.getAttribute('role')).toBe('tooltip');
    expect(lines(root()!)).toEqual(['Reward', '30,000,000 XP', 'Empyrean Sword']);
    expect(bag.classList.contains('dwqp-dim')).toBe(false);
    panel.update(0, 2, 0, () => questView({ reward: { status: 'pending', random: false, varies: false, partial: false, lines: [] } }));
    expect(lines(root()!)).toEqual(['Reward', 'Working out the reward...']);
    panel.update(0, 3, 0, () => questView());
    expect(lines(root()!)).toEqual(['Reward', 'Reward not listed - see the wiki']);
    expect(root()!.querySelector('button.dwqp-bag')!.classList.contains('dwqp-dim')).toBe(true);
    // The stylesheet opens it on hover AND on keyboard focus of the button.
    const css = [...root()!.ownerDocument.querySelectorAll('style')].map((s) => s.textContent).join('');
    expect(css).toContain('.dwqp-bagwrap:hover .dwqp-tip');
    expect(css).toContain('.dwqp-bagwrap:focus-within .dwqp-tip');
  });

  // ---- steps

  it('compact by default: "Step 3 of 5", five segments in their states, only the current step, numbered, and the Show all link', async () => {
    const { panel, root, saves } = await make({ ui: { ...DEFAULT_QP_UI } });
    panel.update(0, 1, 0, () => questView({}, FIVE));
    const r = root()!;
    expect(r.querySelector('.dwqp-progress')!.textContent).toBe('Step 3 of 5');
    expect([...r.querySelectorAll('.dwqp-seg')].map((s) => s.className.replace('dwqp-seg dwqp-seg-', ''))).toEqual(['done', 'done', 'current', 'ahead', 'ahead']); // none optional: no dashed class
    expect([...r.querySelectorAll('.dwqp-step')].map((s) => s.querySelector('.dwqp-text')!.textContent)).toEqual(['3. three']);
    const link = btn(r, 'Show all 5 steps (2 done, 2 ahead)')!;
    click(link);
    expect(saves.at(-1)).toMatchObject({ stepsFor: QID });
    expect([...root()!.querySelectorAll('.dwqp-step')].map((s) => s.querySelector('.dwqp-text')!.textContent)).toEqual(['1. one', '2. two', '3. three', '4. four', '5. ?']);
    expect([...root()!.querySelectorAll('.dwqp-step')].map((s) => s.className.replace('dwqp-step dwqp-', ''))).toEqual(['done', 'done', 'current', 'todo', 'hidden']);
    click(btn(root()!, 'Hide steps'));
    expect(saves.at(-1)).toMatchObject({ stepsFor: '' });
    expect(root()!.querySelectorAll('.dwqp-step')).toHaveLength(1);
  });
  it('the expansion is for the quest it was made on: a different tracked quest is compact again', async () => {
    const { panel, root } = await make({ ui: { ...DEFAULT_QP_UI, stepsFor: QID } });
    panel.update(0, 1, 0, () => questView({}, FIVE));
    expect(root()!.querySelectorAll('.dwqp-step')).toHaveLength(5);
    panel.update(10, 2, 0, () => questView({ questId: 'Other', title: 'Other' }, FIVE));
    expect(root()!.querySelectorAll('.dwqp-step')).toHaveLength(1);
    panel.update(20, 3, 0, () => questView({}, FIVE)); // back on the first quest: its saved expansion still applies
    expect(root()!.querySelectorAll('.dwqp-step')).toHaveLength(5);
  });
  it('a single-step quest has no expand link; a complete quest shows "All n steps done"', async () => {
    const { panel, root } = await make({ ui: { ...DEFAULT_QP_UI } });
    panel.update(0, 1, 0, () => questView());
    expect(root()!.querySelector('.dwqp-link')).toBeNull();
    panel.update(0, 2, 0, () => questView({ complete: true }, [step({ state: 'done' }), step({ state: 'done' })]));
    expect(root()!.querySelector('.dwqp-progress')!.textContent).toBe('All 2 steps done');
    expect(root()!.querySelectorAll('.dwqp-step')).toHaveLength(0);
  });
  it('the current step keeps its extras in the compact view: stamp icon, tags, counter, Mark done', async () => {
    const { panel, root, stepCalls } = await make({ ui: { ...DEFAULT_QP_UI } });
    panel.update(0, 1, 0, () => questView({}, [step({ state: 'current', optional: true, manual: true, earnsStamp: true, markable: true, counter: { have: 1, need: 3 } }), step()]));
    const row = root()!.querySelector('.dwqp-step')!;
    expect(row.querySelector('.dwqp-stamp')).not.toBeNull();
    expect([...row.querySelectorAll('.dwqp-tag')].map((t) => t.textContent)).toEqual(['optional', 'manual']);
    expect(row.querySelector('.dwqp-count')!.textContent).toBe('1 / 3');
    click(btn(row as HTMLElement, 'Mark done'));
    expect(stepCalls).toEqual([`mark 0 ${QID}`]);
  });

  // ---- collapse, close, HUD icon

  it('collapses to its title bar showing "<quest>  ·  <cur> of <total>", remembers it, and expands back', async () => {
    const { panel, root, saves } = await make();
    panel.update(0, 1, 0, () => questView({}, FIVE));
    click(root()!.querySelector('.dwqp-fold'));
    expect(root()!.querySelector('.dwqp-body')).toBeNull();
    expect(root()!.querySelector('.dwqp-title-text')!.textContent).toBe('Mite Maze  \u00b7  3 of 5');
    expect(saves.at(-1)).toMatchObject({ collapsed: true, closed: false });
    click(root()!.querySelector('.dwqp-fold'));
    expect(root()!.querySelector('.dwqp-body')).not.toBeNull();
    expect(root()!.querySelector('.dwqp-title-text')!.textContent).toBe('Quests');
    expect(saves.at(-1)).toMatchObject({ collapsed: false });
  });
  it('collapsed with no tracked quest reads "Quests"; a saved collapsed choice is honoured', async () => {
    const { panel, root } = await make({ ui: { ...DEFAULT_QP_UI, collapsed: true } });
    panel.update(0, 1, 0, () => input(null));
    expect(root()!.querySelector('.dwqp-title-text')!.textContent).toBe('Quests');
    expect(root()!.querySelector('.dwqp-body')).toBeNull();
  });
  it('close hides the window and shows the HUD icon; the icon, then the keybind, reopen it; a new revision never reopens it', async () => {
    const { panel, root, saves, icon } = await make();
    panel.update(0, 1, 0, () => questView());
    expect(icon.at(-1)).toBe(false); // open: no icon
    click(root()!.querySelector('.dwqp-x'));
    expect(panel.isOpen).toBe(false);
    expect(saves.at(-1)).toMatchObject({ closed: true });
    expect(icon.at(-1)).toBe(true);
    panel.update(10, 2, 0, () => questView({ title: 'Other' }));
    expect(panel.isOpen).toBe(false);
    panel.reopen(); // the HUD icon's click
    expect(panel.isOpen).toBe(true);
    expect(icon.at(-1)).toBe(false);
    expect(saves.at(-1)).toMatchObject({ closed: false });
    panel.toggle(); // Ctrl+K closes
    expect(panel.isOpen).toBe(false);
    expect(icon.at(-1)).toBe(true);
    panel.toggle(); // and opens
    expect(panel.isOpen).toBe(true);
  });
  it('honours a closed choice saved by an earlier session: not open, icon wanted', async () => {
    const { panel, icon } = await make({ ui: { ...DEFAULT_QP_UI, closed: true } });
    panel.update(0, 1, 0, () => questView());
    expect(panel.isOpen).toBe(false);
    expect(icon).toEqual([true]);
  });
  it('Track or Random pressed elsewhere reopens a closed window (reveal)', async () => {
    const { panel } = await make({ ui: { ...DEFAULT_QP_UI, closed: true } });
    panel.update(0, 1, 0, () => questView());
    panel.reveal();
    expect(panel.isOpen).toBe(true);
  });
  it('endSession removes the window and the toast, clears the icon, and the next character\'s choices are read afresh', async () => {
    let calls = 0;
    const { panel, icon, toast } = await make({ loadUi: () => { calls++; return { ...DEFAULT_QP_UI }; } });
    panel.update(0, 1, 0, () => questView());
    panel.onQuestStarted({ questId: 'x', title: 'X', levelMin: 0, kind: 'unknown' });
    expect(toast()).not.toBeNull();
    panel.endSession();
    expect([panel.isOpen, toast(), icon.at(-1)]).toEqual([false, null, false]);
    panel.update(0, 1, 0, () => questView());
    expect(calls).toBe(2);
  });
  it('Disabled drops the quest part but keeps the window and says why', async () => {
    const { panel, root } = await make({ isDisabled: () => true });
    panel.update(0, 1, 0, () => input(tstate({}, [step()]), [pinEntry()]));
    expect(root()!.querySelector('.dwqp-qhead')).toBeNull();
    expect([...root()!.querySelectorAll('button')]).toEqual([]);
    expect(root()!.querySelector('.dwqp-note')!.textContent).toBe('Quests are turned off on this server.');
    expect(root()!.querySelector('.dwqp-ind-row')).toBeNull();
  });

  it('update builds on a new revision or pin version, or after 1000 ms, and a pin version change alone redraws', async () => {
    const { panel } = await make();
    let builds = 0;
    const build = () => { builds++; return questView(); };
    panel.update(0, 1, 0, build);
    panel.update(500, 1, 0, build);
    expect(builds).toBe(1);
    panel.update(1000, 1, 0, build);
    expect(builds).toBe(2);
    panel.update(1100, 1, 1, build); // the pin store moved
    expect(builds).toBe(3);
    panel.update(1200, 2, 1, build); // the quest store moved
    expect(builds).toBe(4);
  });

  // ---- Quest started

  const STARTED = { questId: 'Gaerlan', title: 'Gaerlan Wars', levelMin: 60, kind: 'daily' as const };
  it('a started quest shows a toast (check, title, sub-line, Track, dismiss) and a dashed Just started row', async () => {
    const { panel, root, toast } = await make();
    panel.update(0, 1, 0, () => questView());
    panel.onQuestStarted(STARTED);
    const t = toast()!;
    expect(t.querySelector('.dwqp-toast-title')!.textContent).toBe('Quest started: Gaerlan Wars');
    expect(t.querySelector('.dwqp-toast-sub')!.textContent).toBe('Lv 60+  Daily');
    expect(t.querySelector('.dwqp-toast-icon svg')).not.toBeNull();
    expect(t.getAttribute('role')).toBe('status');
    expect(t.style.zIndex).toBe(zLayer(ZLayer.PANEL_BASE));
    const row = root()!.querySelector('.dwqp-just')!;
    expect(row.querySelector('.dwqp-just-title')!.textContent).toBe('Just started: Gaerlan Wars');
    expect(btn(row as HTMLElement, 'Track')).not.toBeNull();
    expect([...doc_css(root()!)].join('')).toContain('.dwqp-just{');
  });
  function* doc_css(r: HTMLElement) { for (const s of r.ownerDocument.querySelectorAll('style')) yield s.textContent ?? ''; }
  it('Track in the toast sends the quest id (op 1) and dismisses the toast; the row waits for the tracker to confirm', async () => {
    const { panel, root, toast, tracked } = await make();
    panel.update(0, 1, 0, () => questView());
    panel.onQuestStarted(STARTED);
    click(btn(toast()!, 'Track'));
    expect(tracked).toEqual(['Gaerlan']);
    expect(toast()).toBeNull();
    expect(root()!.querySelector('.dwqp-just')).not.toBeNull();
    panel.update(10, 2, 0, () => questView({ questId: 'Gaerlan', title: 'Gaerlan Wars' })); // the tracker update: now tracked
    expect(root()!.querySelector('.dwqp-just')).toBeNull();
    panel.update(20, 3, 0, () => questView()); // another quest tracked later: the row does not come back
    expect(root()!.querySelector('.dwqp-just')).toBeNull();
  });
  it('the Just started row has its own Track and a dismiss; the toast dismiss leaves the row', async () => {
    const { panel, root, toast, tracked } = await make();
    panel.update(0, 1, 0, () => questView());
    panel.onQuestStarted(STARTED);
    click(toast()!.querySelector('.dwqp-x'));
    expect(toast()).toBeNull();
    click(btn(root()!.querySelector('.dwqp-just') as HTMLElement, 'Track'));
    expect(tracked).toEqual(['Gaerlan']);
    click(root()!.querySelector('.dwqp-just .dwqp-x'));
    expect(root()!.querySelector('.dwqp-just')).toBeNull();
  });
  it('the toast leaves by itself after 12 s; a newer started quest replaces both', async () => {
    const { panel, root, toast } = await make();
    panel.update(1000, 1, 0, () => questView());
    panel.onQuestStarted(STARTED);
    panel.update(1000 + QP_TOAST_MS - 1, 1, 0, () => questView());
    expect(toast()).not.toBeNull();
    panel.update(1000 + QP_TOAST_MS, 1, 0, () => questView());
    expect(toast()).toBeNull();
    expect(root()!.querySelector('.dwqp-just')).not.toBeNull();
    panel.onQuestStarted({ questId: 'Other', title: 'Other Quest', levelMin: 0, kind: 'unknown' });
    expect(toast()!.querySelector('.dwqp-toast-title')!.textContent).toBe('Quest started: Other Quest');
    expect(root()!.querySelector('.dwqp-toast-sub')).toBeNull();
    expect(root()!.querySelectorAll('.dwqp-just')).toHaveLength(1);
    expect(root()!.querySelector('.dwqp-just-title')!.textContent).toBe('Just started: Other Quest');
  });
  it('never for the tracked quest; the toast shows even while the window is closed', async () => {
    const { panel, root, toast } = await make();
    panel.update(0, 1, 0, () => questView({ questId: 'Gaerlan', title: 'Gaerlan Wars' }));
    panel.onQuestStarted(STARTED);
    expect(toast()).toBeNull();
    expect(root()!.querySelector('.dwqp-just')).toBeNull();
    click(root()!.querySelector('.dwqp-x'));
    panel.onQuestStarted({ questId: 'Elsewhere', title: 'Elsewhere', levelMin: 0, kind: 'unknown' });
    expect(toast()).not.toBeNull();
  });
  it('the toast text is textContent only', async () => {
    const { panel, toast } = await make();
    panel.update(0, 1, 0, () => questView());
    panel.onQuestStarted({ questId: 'x', title: '<img src=x onerror=alert(1)>', levelMin: 0, kind: 'unknown' });
    expect(toast()!.querySelector('img')).toBeNull();
  });

  // ---- placement, resize, snapping

  it('background alpha is applied from the one function (the floaty chat default while no opacity option exists)', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => questView());
    expect(root()!.style.background).toBe('rgba(22, 20, 10, 0.5)');
  });
  it('the snap layout places the window each time its height changes, and a window with no layout entry is left where it is', async () => {
    const places: Array<[number, number]> = [];
    let at: { x: number; y: number } | null = { x: 12, y: 345 };
    const { panel, root } = await make({ placeFor: (w, h) => { places.push([w, h]); return at; } });
    panel.update(0, 1, 0, () => questView());
    expect([root()!.style.left, root()!.style.top, root()!.style.bottom]).toEqual(['12px', '345px', '']);
    expect(places[0][0]).toBe(340);
    at = null;
    root()!.style.left = '7px';
    Object.defineProperty(root()!, 'offsetHeight', { configurable: true, value: 222 });
    panel.update(10, 2, 0, () => questView({ title: 'Other' }));
    expect(root()!.style.left).toBe('7px');
    expect(places.at(-1)).toEqual([340, 222]);
  });
  it('the fallback place, with no saved spot and no layout, is the top-left under the HUD row; a saved spot is clamped and used', async () => {
    const a = await make();
    a.panel.update(0, 1, 0, () => questView());
    expect([a.root()!.style.left, a.root()!.style.top, a.root()!.style.bottom]).toEqual(['8px', '84px', '']);
    const b = await make({ loadGeometry: () => ({ x: 100, y: 200, w: 400 }) });
    b.panel.update(0, 1, 0, () => questView());
    expect([b.root()!.style.left, b.root()!.style.top, b.root()!.style.width]).toEqual(['100px', '200px', '400px']);
  });
  it('a saved size is clamped to 290..460 wide and the window is sized to its saved height', async () => {
    const wide = await make({ loadGeometry: () => ({ w: 900, h: 300 }) });
    wide.panel.update(0, 1, 0, () => questView());
    expect([wide.root()!.style.width, wide.root()!.style.height, wide.root()!.classList.contains('dwqp-sized')]).toEqual(['460px', '300px', true]);
    const narrow = await make({ loadGeometry: () => ({ w: 100 }) });
    narrow.panel.update(0, 1, 0, () => questView());
    expect([narrow.root()!.style.width, narrow.root()!.style.height]).toEqual(['290px', '']);
  });
  it('the grip at the bottom-right grows the window downward and rightward through adjustResize and saves the size; the top stays', async () => {
    const seen: Array<{ x: number; y: number; w: number; h: number }> = [];
    const { doc, panel, root, geoms } = await make({ adjustResize: (r) => { seen.push({ ...r }); return { ...r }; } });
    panel.update(0, 1, 0, () => questView());
    root()!.getBoundingClientRect = () => ({ left: 100, top: 84, width: 340, height: 200, right: 440, bottom: 284, x: 100, y: 84, toJSON: () => ({}) }) as DOMRect;
    const W = doc.defaultView as any;
    const grip = root()!.querySelector('.dwqp-grip') as HTMLElement;
    grip.dispatchEvent(new W.MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 440, clientY: 284 }));
    W.dispatchEvent(new W.MouseEvent('mousemove', { clientX: 500, clientY: 324 })); // 60 right, 40 down
    expect(seen.at(-1)).toEqual({ x: 100, y: 84, w: 400, h: 240 }); // the top edge stays at 84
    expect([root()!.style.left, root()!.style.top, root()!.style.width, root()!.style.height]).toEqual(['100px', '84px', '400px', '240px']);
    W.dispatchEvent(new W.MouseEvent('mousemove', { clientX: 900, clientY: 5000 }));
    expect(seen.at(-1)).toMatchObject({ w: 460, h: W.innerHeight - 84 }); // width capped at 460, height at the viewport bottom
    W.dispatchEvent(new W.MouseEvent('mouseup', {}));
    expect(geoms.at(-1)).toMatchObject({ w: 460 });
    expect(geoms.at(-1)!.h).toBeGreaterThan(139);
  });
  it('the body scrolls only when the window is sized or has hit the height cap (so the reward tooltip is not clipped otherwise)', async () => {
    const { doc, panel, root } = await make({ placeFor: () => ({ x: 8, y: 84 }) });
    const H = (doc.defaultView as any).innerHeight as number;
    panel.update(0, 1, 0, () => questView());
    Object.defineProperty(root()!, 'offsetHeight', { configurable: true, value: 200 });
    panel.update(10, 2, 0, () => questView({ title: 'A' }));
    expect(root()!.classList.contains('dwqp-capped')).toBe(false);
    Object.defineProperty(root()!, 'offsetHeight', { configurable: true, value: H - 84 });
    panel.update(20, 3, 0, () => questView({ title: 'B' }));
    expect(root()!.classList.contains('dwqp-capped')).toBe(true);
    Object.defineProperty(root()!, 'offsetHeight', { configurable: true, value: 300 });
    panel.update(30, 4, 0, () => questView({ title: 'C' }));
    expect(root()!.classList.contains('dwqp-capped')).toBe(false);
  });
  it('opening the reward tooltip places it from the bag rect, clamped inside the viewport', async () => {
    const { doc, panel, root } = await make();
    panel.update(0, 1, 0, () => questView());
    const W = doc.defaultView as any;
    const wrap = root()!.querySelector('.dwqp-bagwrap') as HTMLElement;
    const bag = wrap.querySelector('.dwqp-bag') as HTMLElement;
    const tip = wrap.querySelector('.dwqp-tip') as HTMLElement;
    Object.defineProperty(tip, 'offsetWidth', { configurable: true, value: 240 });
    Object.defineProperty(tip, 'offsetHeight', { configurable: true, value: 80 });
    bag.getBoundingClientRect = () => ({ left: W.innerWidth - 30, top: 100, bottom: 124, right: W.innerWidth - 6, x: 0, y: 0, width: 24, height: 24, toJSON: () => ({}) }) as DOMRect;
    wrap.dispatchEvent(new W.MouseEvent('mouseenter'));
    expect([tip.style.left, tip.style.top]).toEqual([`${W.innerWidth - 240 - 4}px`, '128px']);
    expect(tip.style.display).toBe(''); // the CSS hover rule owns visibility
  });
  it('the progress bar reaches the DOM: every optional step is dashed in every state; a stamp the optional step still pays is a small square; titles say so', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => questView({ currentStep: 2 }, [
      step({ state: 'done', text: 'a', optional: true, earnsStamp: true }), step({ state: 'todo', optional: true, text: 'b', earnsStamp: true }), step({ state: 'current', text: 'c', optional: true }),
      step({ state: 'todo', optional: true, text: 'd', earnsStamp: true }), step({ state: 'todo', text: 'e', earnsStamp: true }),
    ]));
    const segs = [...root()!.querySelectorAll('.dwqp-seg')] as HTMLElement[];
    expect(segs.map((e) => e.className.replace('dwqp-seg ', ''))).toEqual([
      'dwqp-seg-done dwqp-seg-opt', 'dwqp-seg-skipped dwqp-seg-opt', 'dwqp-seg-current dwqp-seg-opt', 'dwqp-seg-optional dwqp-seg-opt', 'dwqp-seg-ahead',
    ]);
    expect(segs.map((e) => e.title)).toEqual([
      'Step 1: optional, done', 'Step 2: optional, skipped, earns a quest stamp', 'Step 3: optional, current', 'Step 4: optional, ahead, earns a quest stamp', 'Step 5: ahead',
    ]);
    // The square sits in the skipped and the ahead optional segments only (done earned it already; the required step's stamp is the list's).
    expect(segs.map((e) => e.querySelector('.dwqp-seg-stamp') !== null)).toEqual([false, true, false, true, false]);
  });
  it('the resize grip is not offered while collapsed; collapsing drops the saved height and expanding restores it', async () => {
    const { panel, root } = await make({ loadGeometry: () => ({ w: 340, h: 300 }) });
    panel.update(0, 1, 0, () => questView());
    expect(root()!.style.height).toBe('300px');
    expect(root()!.querySelector('.dwqp-grip')).not.toBeNull();
    click(root()!.querySelector('.dwqp-fold'));
    expect(root()!.style.height).toBe('');
    expect(root()!.querySelector('.dwqp-grip')).toBeNull();
    click(root()!.querySelector('.dwqp-fold'));
    expect(root()!.style.height).toBe('300px');
    expect(root()!.querySelector('.dwqp-grip')).not.toBeNull();
  });
  it('a Track press the request limiter refuses keeps the toast and the row and says Busy - try again; a later press works', async () => {
    const { panel, root, toast, tracked, failTrack } = await make();
    panel.update(0, 1, 0, () => questView());
    panel.onQuestStarted(STARTED);
    failTrack();
    click(btn(toast()!, 'Track'));
    expect(toast()).not.toBeNull();
    expect(toast()!.textContent).toContain('Busy - try again');
    expect(root()!.querySelector('.dwqp-just')!.textContent).toContain('Busy - try again');
    click(btn(root()!.querySelector('.dwqp-just') as HTMLElement, 'Track'));
    expect(tracked).toEqual(['Gaerlan', 'Gaerlan']);
    expect(root()!.querySelector('.dwqp-just')).not.toBeNull();
    panel.update(5000, 2, 0, () => questView()); // the notice times out
    expect(toast()!.textContent).not.toContain('Busy');
  });
  it('the toast stays off the window: centred in the space right of it when top centre would overlap', async () => {
    const { doc, panel, root, toast } = await make();
    const W = doc.defaultView as any;
    W.innerWidth = 900;
    panel.update(0, 1, 0, () => questView());
    root()!.getBoundingClientRect = () => ({ left: 0, right: 340, top: 40, bottom: 220, width: 340, height: 180, x: 0, y: 40 }) as DOMRect;
    const proto = W.HTMLElement.prototype;
    const ow = Object.getOwnPropertyDescriptor(proto, 'offsetWidth');
    const oh = Object.getOwnPropertyDescriptor(proto, 'offsetHeight');
    Object.defineProperty(proto, 'offsetWidth', { configurable: true, get() { return (this as HTMLElement).id === 'dw-quest-started-toast' ? 340 : 0; } });
    Object.defineProperty(proto, 'offsetHeight', { configurable: true, get() { return (this as HTMLElement).id === 'dw-quest-started-toast' ? 50 : 0; } });
    try {
      panel.onQuestStarted(STARTED);
      const left = parseInt(toast()!.style.left, 10);
      expect(left).toBeGreaterThanOrEqual(348); // right of the window's right edge (340) plus the gap
      expect(left + 340).toBeLessThanOrEqual(900);
    } finally {
      if (ow) Object.defineProperty(proto, 'offsetWidth', ow); else delete proto.offsetWidth;
      if (oh) Object.defineProperty(proto, 'offsetHeight', oh); else delete proto.offsetHeight;
    }
  });
  it('dragging the title bar goes through the snap hooks: moves, one drop, and the dropped spot is saved', async () => {
    const calls: string[] = [];
    const hooks: WindowSnapHooks = {
      placeFor: () => null, dragMove: (id) => { calls.push(`move ${id}`); }, drop: (id, r) => { calls.push(`drop ${id}`); return { ...r, x: 50, y: 60 }; },
      cancelDrag: () => { calls.push('cancel'); }, adjustResize: (_id, r) => r, placeFollowers: () => {}, heightAnchor: () => null, followsChain: () => false, screenResized: () => {}, resetLayout: () => {}, isDragging: () => false,
    };
    const { doc, panel, root, geoms } = await make({ snapHooks: () => hooks });
    panel.update(0, 1, 0, () => questView());
    const W = doc.defaultView as any;
    root()!.querySelector('.dwqp-title')!.dispatchEvent(new W.MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    W.dispatchEvent(new W.MouseEvent('mousemove', { clientX: 200, clientY: 100 }));
    W.dispatchEvent(new W.MouseEvent('mouseup', {}));
    expect(calls).toEqual(['move 21', 'drop 21']);
    expect([root()!.style.left, root()!.style.top]).toEqual(['50px', '60px']);
    expect(geoms.at(-1)).toMatchObject({ x: 50, y: 60 });
    // A press on the close or fold control never starts a drag.
    calls.length = 0;
    root()!.querySelector('.dwqp-fold')!.dispatchEvent(new W.MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    W.dispatchEvent(new W.MouseEvent('mousemove', { clientX: 300, clientY: 300 }));
    W.dispatchEvent(new W.MouseEvent('mouseup', {}));
    expect(calls).toEqual([]);
  });
  it('a press that never moves the window drops nothing and saves nothing', async () => {
    const calls: string[] = [];
    const hooks: WindowSnapHooks = {
      placeFor: () => null, dragMove: () => { calls.push('move'); }, drop: (_id, r) => { calls.push('drop'); return r; },
      cancelDrag: () => { calls.push('cancel'); }, adjustResize: (_id, r) => r, placeFollowers: () => {}, heightAnchor: () => null, followsChain: () => false, screenResized: () => {}, resetLayout: () => {}, isDragging: () => false,
    };
    const { doc, panel, root, geoms } = await make({ snapHooks: () => hooks });
    panel.update(0, 1, 0, () => questView());
    const W = doc.defaultView as any;
    root()!.querySelector('.dwqp-title')!.dispatchEvent(new W.MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    W.dispatchEvent(new W.MouseEvent('mouseup', {}));
    expect(calls).toEqual([]);
    expect(geoms).toEqual([]);
  });
});

describe('the Quests HUD icon', () => {
  it('is the last icon in the row, hidden at first, and visible only while the window is closed', async () => {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    const opened: string[] = [];
    const icons = buildHudIcons(doc, { marketOrigin: 'https://m.example', openMarketPage: () => {}, openReport: () => {}, openQuests: () => opened.push('quests') });
    expect(icons.map((i) => i.className.replace('dwap-icon dwap-', ''))).toEqual(['abilities', 'market', 'report', 'quests']);
    const q = icons.at(-1)!;
    expect(q.hidden).toBe(true);
    expect(q.getAttribute('aria-label')).toBe('Quests');
    setWindowIconVisible(q, true);
    expect(q.hidden).toBe(false);
    click(q);
    expect(opened).toEqual(['quests']);
    setWindowIconVisible(q, false);
    expect(q.hidden).toBe(true);
    const both = buildHudIcons(doc, { marketOrigin: '', openMarketPage: () => {}, openReport: () => {}, openQuests: () => {}, openKillTasks: () => opened.push('kill tasks') });
    expect(both.map((i) => i.className.replace('dwap-icon dwap-', ''))).toEqual(['report', 'quests', 'kill-tasks']);
    const kt = both.at(-1)!;
    expect([kt.hidden, kt.getAttribute('aria-label'), kt.title]).toEqual([true, 'Kill Tasks', 'Kill Tasks']);
    click(kt);
    expect(opened).toEqual(['quests', 'kill tasks']);
    const noQuests = buildHudIcons(doc, { marketOrigin: '', openMarketPage: () => {}, openReport: () => {} });
    expect(noQuests.map((i) => i.className.replace('dwap-icon dwap-', ''))).toEqual(['report']);
  });

  describe('stamp count pill', () => {
    const pill = (root: HTMLElement) => root.querySelector('.dwqp-qhead .dwqp-stamppill') as HTMLElement | null;
    it('shows the count of steps still earning a stamp next to the pills, with a plural label', async () => {
      const { panel, root } = await make();
      panel.update(0, 1, 0, () => questView({ levelMin: 10 }, [
        step({ state: 'done', earnsStamp: true }), step({ state: 'current', earnsStamp: true }), step({ state: 'todo', earnsStamp: true }),
      ]));
      const p = pill(root()!)!;
      expect(p.textContent).toBe('2');
      expect(p.getAttribute('aria-label')).toBe('2 quest stamps still to earn');
      expect(p.title).toBe('2 quest stamps still to earn');
      expect(p.querySelector('svg rect')).not.toBeNull();
    });
    it('uses the singular for one, and is absent at zero', async () => {
      const { panel, root } = await make();
      panel.update(0, 1, 0, () => questView({}, [step({ state: 'current', earnsStamp: true })]));
      expect(pill(root()!)!.getAttribute('aria-label')).toBe('1 quest stamp still to earn');
      panel.update(5000, 2, 0, () => questView({}, [step({ state: 'current' })]));
      expect(pill(root()!)).toBeNull();
    });
  });

  describe('clickable map coordinates', () => {
    const TEXT = "Go north, then east, to Hagra's Holdfast (48.2N, 88.5W).";
    const coordBtns = (root: HTMLElement) => [...root.querySelectorAll('.dwqp-text button.dwqp-coord')] as HTMLButtonElement[];
    it('renders the pair as a button in the current step and in the expanded list, text intact', async () => {
      const { panel, root } = await make();
      panel.update(0, 1, 0, () => questView({}, [step({ state: 'done', text: 'a' }), step({ state: 'current', text: TEXT })]));
      const b = coordBtns(root()!);
      expect(b.length).toBe(1);
      expect(b[0].textContent).toBe('(48.2N, 88.5W)');
      expect(root()!.querySelectorAll('.dwqp-text')[1].textContent).toBe(`2. ${TEXT}`);
      const compact = await make({ ui: DEFAULT_QP_UI });
      compact.panel.update(0, 1, 0, () => questView({}, [step({ state: 'current', text: TEXT })]));
      expect(coordBtns(compact.root()!).length).toBe(1);
    });
    it('a click sends SetMap with the coordinates, the label and the first free slot', async () => {
      const { panel, root, requests } = await make();
      panel.update(0, 1, 0, () => ({ ...questView({}, [step({ state: 'current', text: TEXT })]), pins: input(null, [pinEntry({ slot: 1 })]).pins }));
      click(coordBtns(root()!)[0]);
      expect(requests).toEqual([{ op: PinOp.SetMap, slot: 2, northSouth: 48.2, eastWest: -88.5, label: "Hagra's Holdfast" }]);
    });
    it('two quick clicks on two coordinates go to different free slots, and a filled feed or the timeout frees the claim', async () => {
      const { panel, root, requests } = await make();
      const two = [step({ state: 'current', text: 'Go to Alpha (1.0N, 2.0E) then Beta (3.0N, 4.0E)' })];
      panel.update(0, 1, 0, () => questView({}, two));
      const [a, b] = coordBtns(root()!);
      click(a); click(b);
      expect(requests.map((r) => r.slot)).toEqual([1, 2]);
      // the feed shows slot 1 filled: its claim is dropped, slot 2 still pending
      panel.update(100, 2, 1, () => ({ ...questView({}, two), pins: input(null, [pinEntry({ slot: 1 })]).pins }));
      click(coordBtns(root()!)[0]);
      expect(requests[2].slot).toBe(3);
      // a claim that never shows in the feed expires
      panel.update(6000, 3, 2, () => questView({}, two));
      click(coordBtns(root()!)[0]);
      expect(requests[3].slot).toBe(1);
    });
    it('rounds the coordinates to 0.1 like the map click', async () => {
      const { panel, root, requests } = await make();
      panel.update(0, 1, 0, () => questView({}, [step({ state: 'current', text: 'Go to Alpha (48.26N, 88.54W)' })]));
      click(coordBtns(root()!)[0]);
      expect(requests[0]).toMatchObject({ northSouth: 48.3, eastWest: -88.5 });
    });
    it('says so, and sends nothing, when every slot is taken', async () => {
      const said: string[] = [];
      const { panel, root, requests } = await make({ say: (t) => said.push(t) });
      const full = [1, 2, 3, 4, 5].map((slot) => pinEntry({ slot }));
      panel.update(0, 1, 0, () => ({ ...questView({}, [step({ state: 'current', text: TEXT })]), pins: input(null, full).pins }));
      click(coordBtns(root()!)[0]);
      expect(requests).toEqual([]);
      expect(said.length).toBe(1);
    });
    it('shows plain text, no button, when the pins feed is off', async () => {
      const { panel, root } = await make();
      panel.update(0, 1, 0, () => ({ ...questView({}, [step({ state: 'current', text: TEXT })]), pins: input(null, [], false).pins }));
      expect(coordBtns(root()!).length).toBe(0);
      expect(root()!.querySelector('.dwqp-text')!.textContent).toBe(`1. ${TEXT}`);
    });
  });
});
