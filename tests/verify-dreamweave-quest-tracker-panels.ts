/**
 * DreamWeave quest tracker C2: the overlay's view model (steps, counters, cooldown, states), the quest log's view model
 * (paging, badges), both panels on a happy-dom document, and the two keybinds (Ctrl+K tracker, Ctrl+J log).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import type { LogEntry, TrackerQuest, TrackerStep } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import type { LogState, TrackerState } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import {
  TRACKER_COMPLETE_TEXT, TRACKER_EMPTY_TEXT, TRACKER_GUIDE_MISSING_TEXT, buildTrackerView, cooldownLine, formatRemaining,
  ON_COOLDOWN_TEXT, openWikiUrl, parseTrackerUi, safeWikiUrl, trackerAutoShows, type TrackerUiState,
} from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import { LOG_LOADING_TEXT, LOG_RETRY_TEXT, buildLogView, levelRangeText, logBadges } from '../packages/renderer/src/dreamweave/quests/questLogPanelModel.js';
import { DONE_TIMEOUT_MS, STEP_MARK_TIMEOUT_MS, QUEST_TRACKER_ROOT_ID, QuestTrackerPanel, type QuestTrackerPanelDeps } from '../packages/renderer/src/dreamweave/quests/QuestTrackerPanel.js';
import { QUEST_LOG_ROOT_ID, QuestLogPanel } from '../packages/renderer/src/dreamweave/quests/QuestLogPanel.js';
import {
  CLIENT_ACTION_INPUT_MAP, CLIENT_KEYBIND_ACTIONS, PINS_PANEL_ACTION, PIN_TARGET_ACTION, QUEST_LOG_ACTION, QUEST_TRACKER_ACTION,
  WORLD_MAP_ACTION, questTrackerHiddenKeybindActions,
} from '../packages/renderer/src/input/KeybindClientActions.js';
import { dispatchGameAction, type ActionHost } from '../packages/renderer/src/input/ActionDispatch.js';
import { keyDownConsumed, routeGameKeyDown } from '../packages/renderer/src/input/GameKeyDown.js';
import { keybindDefaultsFor, loadEraKeybinds } from '../packages/renderer/src/input/EraKeymaps.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';

const NOW_MS = 1_000_000_000_000; // local clock
const SKEW = 5000; // the server runs 5000 s ahead of the local clock
const SERVER_NOW = NOW_MS / 1000 + SKEW;

function quest(over: Partial<TrackerQuest> = {}): TrackerQuest {
  return {
    hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1,
    currentStep: 0, availableAtUnix: 0, questId: 'Mite_Maze', title: 'Mite Maze', wikiUrl: 'https://wiki.example/Mite_Maze', attribution: '', levelMin: 0, levelMax: 0, kind: 'unknown', reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] }, ...over,
  };
}
function step(over: Partial<TrackerStep> = {}): TrackerStep {
  return { state: 'todo', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, counter: null, npcWcid: null, text: 'Do a thing', ...over };
}
function tstate(q: Partial<TrackerQuest>, steps: TrackerStep[]): TrackerState {
  return { quest: quest(q), steps, pin: null, serverNowUnix: SERVER_NOW, skewSec: SKEW };
}
function entry(over: Partial<LogEntry> = {}): LogEntry {
  return {
    primary: false, started: false, complete: false, cooldown: false, exclusive: false, eligible: false, tier: 1,
    levelMin: 0, levelMax: 0, availableAtUnix: 0, questId: 'q1', title: 'Quest One', kind: 'unknown', maxSolvesReached: false, ...over,
  };
}
const lstate = (over: Partial<LogState> = {}): LogState => ({ page: 0, pages: 1, entries: [], serverNowUnix: SERVER_NOW, skewSec: SKEW, ...over });

describe('formatRemaining', () => {
  it.each([
    [0, ''], [-5, ''], [1, 'less than a minute'], [59, 'less than a minute'], [60, '1m'], [3599, '59m'], [3600, '1h'],
    [14 * 3600 + 5 * 60 + 30, '14h 5m'], [86399, '23h 59m'], [86400, '1d'], [86400 + 3 * 3600 + 59 * 60, '1d 3h'], [3 * 86400 + 7200, '3d 2h'],
  ])('%i s -> %j', (sec, text) => { expect(formatRemaining(sec)).toBe(text); });
});

describe('cooldown line', () => {
  it('counts from the SERVER clock: the local clock plus the skew, not the local clock alone', () => {
    const st = tstate({ cooldown: true, availableAtUnix: SERVER_NOW + 14 * 3600 + 5 * 60 + 10 }, [step()]);
    expect(buildTrackerView(st, false, NOW_MS).cooldownText).toBe('Available again in 14h 5m');
    // Read against the local clock alone, the same quest would be 5000 s further away.
    expect(cooldownLine(st.quest.availableAtUnix, NOW_MS / 1000)).toBe('Available again in 15h 28m');
  });
  it('shows a minute-less remainder, a day-plus remainder, and Available now once it has passed', () => {
    const v = (avail: number) => buildTrackerView(tstate({ cooldown: true, availableAtUnix: avail }, []), false, NOW_MS).cooldownText;
    expect(v(SERVER_NOW + 30)).toBe('Available again in less than a minute');
    expect(v(SERVER_NOW + 2 * 86400 + 3600)).toBe('Available again in 2d 1h');
    expect(v(SERVER_NOW - 1)).toBe('Available now');
  });
  it('a Cooldown flag with no time reads "On cooldown" in the tracker AND the log', () => {
    expect(buildTrackerView(tstate({ cooldown: true, availableAtUnix: 0 }, []), false, NOW_MS).cooldownText).toBe(ON_COOLDOWN_TEXT);
    const v = buildLogView(lstate({ entries: [entry({ cooldown: true, availableAtUnix: 0 })] }), NOW_MS);
    expect(v.rows[0].cooldownText).toBe(ON_COOLDOWN_TEXT);
  });
  it('is absent without the Cooldown flag, whatever availableAtUnix holds', () => {
    expect(buildTrackerView(tstate({ cooldown: false, availableAtUnix: SERVER_NOW + 999 }, []), false, NOW_MS).cooldownText).toBeNull();
  });
});

describe('buildTrackerView', () => {
  it('disabled and empty states', () => {
    expect(buildTrackerView(null, true, NOW_MS).mode).toBe('disabled');
    expect(buildTrackerView(tstate({}, [step()]), true, NOW_MS).mode).toBe('disabled');
    expect(buildTrackerView(null, false, NOW_MS).mode).toBe('empty');
    expect(buildTrackerView(tstate({ hasQuest: false, questId: '', title: '' }, []), false, NOW_MS).mode).toBe('empty');
  });
  it('every step state, in wire order: done, current, todo and the hidden placeholder', () => {
    const v = buildTrackerView(tstate({ currentStep: 1 }, [
      step({ state: 'done', text: 'First' }), step({ state: 'current', text: 'Second' }), step({ state: 'todo', text: 'Third' }), step({ state: 'hidden', text: '' }),
    ]), false, NOW_MS);
    expect(v.mode).toBe('quest');
    expect(v.rows.map((r) => [r.mark, r.text])).toEqual([['done', 'First'], ['current', 'Second'], ['todo', 'Third'], ['hidden', '?']]);
  });
  it('a hidden step never shows text or a counter, even if the model was handed some', () => {
    const v = buildTrackerView(tstate({}, [step({ state: 'hidden', text: 'secret', counter: { have: 1, need: 2 } })]), false, NOW_MS);
    expect(v.rows[0]).toMatchObject({ mark: 'hidden', text: '?', counterText: null });
  });
  it('a counter reads "have / need"; optional and manual pass through', () => {
    const v = buildTrackerView(tstate({}, [step({ state: 'current', counter: { have: 7, need: 10 }, optional: true, manual: true })]), false, NOW_MS);
    expect(v.rows[0]).toMatchObject({ counterText: '7 / 10', optional: true, manual: true });
  });
  it('the quest block index marks a step the server left as Todo, but not on a complete quest', () => {
    expect(buildTrackerView(tstate({ currentStep: 1 }, [step(), step()]), false, NOW_MS).rows.map((r) => r.mark)).toEqual(['todo', 'current']);
    expect(buildTrackerView(tstate({ currentStep: 1, complete: true }, [step(), step()]), false, NOW_MS).rows.map((r) => r.mark)).toEqual(['todo', 'todo']);
  });
  it('complete, guide missing, exclusive and the attribution line', () => {
    const v = buildTrackerView(tstate({ complete: true, guideMissing: true, exclusive: true, attributed: true, attribution: 'Fandom' }, []), false, NOW_MS);
    expect(v).toMatchObject({ complete: true, guideMissing: true, exclusive: true, attributionText: 'Fandom', wikiUrl: 'https://wiki.example/Mite_Maze' });
    expect(TRACKER_COMPLETE_TEXT).toBe('Complete');
    const plain = buildTrackerView(tstate({ attributed: false, attribution: 'Fandom' }, []), false, NOW_MS);
    expect(plain).toMatchObject({ complete: false, exclusive: false, attributionText: null });
    expect(buildTrackerView(tstate({ attributed: true, attribution: '' }, []), false, NOW_MS).attributionText).toBeNull();
  });
  it('only http(s) wiki links survive', () => {
    expect(safeWikiUrl('https://a.example/x')).toBe('https://a.example/x');
    expect(safeWikiUrl('javascript:alert(1)')).toBe('');
    expect(safeWikiUrl('data:text/html,hi')).toBe('');
    expect(safeWikiUrl('')).toBe('');
  });
});

describe('openWikiUrl', () => {
  it('opens a new tab with noopener and noreferrer, and refuses a non-http(s) link', () => {
    const calls: unknown[][] = [];
    const win = { open: (...a: unknown[]) => { calls.push(a); return null; } };
    expect(openWikiUrl('https://wiki.example/x', win)).toBe(true);
    expect(calls).toEqual([['https://wiki.example/x', '_blank', 'noopener,noreferrer']]);
    expect(openWikiUrl('javascript:alert(1)', win)).toBe(false);
    expect(calls.length).toBe(1);
  });
});

describe('auto show and saved choices', () => {
  const quest1 = buildTrackerView(tstate({}, [step()]), false, NOW_MS);
  const none = buildTrackerView(null, false, NOW_MS);
  it('shows for a tracked quest unless the player closed it; never for empty or disabled', () => {
    const open: TrackerUiState = { closed: false, collapsed: false };
    expect(trackerAutoShows(quest1, open)).toBe(true);
    expect(trackerAutoShows(quest1, { ...open, closed: true })).toBe(false);
    expect(trackerAutoShows(none, open)).toBe(false);
    expect(trackerAutoShows(buildTrackerView(null, true, NOW_MS), open)).toBe(false);
  });
  it('parses a saved choice defensively', () => {
    expect(parseTrackerUi('{"closed":true,"collapsed":true}')).toEqual({ closed: true, collapsed: true });
    expect(parseTrackerUi('{"closed":"yes"}')).toEqual({ closed: false, collapsed: false });
    expect(parseTrackerUi('not json')).toEqual({ closed: false, collapsed: false });
    expect(parseTrackerUi(null)).toEqual({ closed: false, collapsed: false });
  });
});

describe('quest log model', () => {
  it('not loaded before a page arrives', () => {
    expect(buildLogView(null, NOW_MS)).toMatchObject({ loaded: false, hasPrev: false, hasNext: false, pageText: '' });
  });
  it('paging: one-based text, prev and next at the ends and the middle', () => {
    const at = (page: number, pages: number) => buildLogView(lstate({ page, pages }), NOW_MS);
    expect(at(0, 3)).toMatchObject({ pageText: 'Page 1 / 3', hasPrev: false, hasNext: true });
    expect(at(1, 3)).toMatchObject({ pageText: 'Page 2 / 3', hasPrev: true, hasNext: true });
    expect(at(2, 3)).toMatchObject({ pageText: 'Page 3 / 3', hasPrev: true, hasNext: false });
    expect(at(0, 0)).toMatchObject({ pageText: 'Page 1 / 1', hasPrev: false, hasNext: false });
  });
  it('badges come in a fixed order, one per flag', () => {
    expect(logBadges(entry({ eligible: true, primary: true, started: true }))).toEqual(['Primary', 'Started', 'Eligible']);
    expect(logBadges(entry({ complete: true, cooldown: true, exclusive: true }))).toEqual(['Complete', 'Cooldown', 'Exclusive']);
    expect(logBadges(entry())).toEqual([]);
  });
  it('level range text', () => {
    expect(levelRangeText(1, 15)).toBe('Lv 1-15');
    expect(levelRangeText(40, 0)).toBe('Lv 40+');
    expect(levelRangeText(5, 5)).toBe('Lv 5');
    expect(levelRangeText(0, 0)).toBe('');
  });
  it('the tracker decides the Primary badge when it is given, so a Track needs no second log request', () => {
    const st = lstate({ entries: [entry({ questId: 'a', primary: true }), entry({ questId: 'b' })] });
    const moved = buildLogView(st, NOW_MS, 'b');
    expect(moved.rows.map((r) => [r.badges, r.canTrack])).toEqual([[[], true], [['Primary'], false]]);
    expect(buildLogView(st, NOW_MS, '').rows.every((r) => r.canTrack)).toBe(true);
    expect(buildLogView(st, NOW_MS).rows.map((r) => r.canTrack)).toEqual([false, true]);
  });
  it('rows: title, levels, cooldown from the server clock, and no Track button on the primary quest', () => {
    const v = buildLogView(lstate({ entries: [
      entry({ questId: 'a', title: 'A', primary: true, levelMin: 1, levelMax: 15 }),
      entry({ questId: 'b', title: 'B', cooldown: true, availableAtUnix: SERVER_NOW + 3 * 3600 }),
    ] }), NOW_MS);
    expect(v.rows[0]).toMatchObject({ questId: 'a', title: 'A', levelText: 'Lv 1-15', canTrack: false, cooldownText: null });
    expect(v.rows[1]).toMatchObject({ questId: 'b', canTrack: true, cooldownText: 'Available again in 3h' });
  });
});

describe('QuestTrackerPanel DOM', () => {
  async function make(over: Partial<QuestTrackerPanelDeps> & { ui?: TrackerUiState } = {}) {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    const calls: string[] = [];
    const urls: string[] = [];
    let doneSends = 0;
    let doneResult = true;
    let stepResult = true;
    const stepCalls: string[] = [];
    let ui: TrackerUiState = over.ui ?? { closed: false, collapsed: false };
    const saves: TrackerUiState[] = [];
    const panel = new QuestTrackerPanel(doc, doc.body, {
      untrack: () => calls.push('untrack'), done: () => { calls.push('done'); doneSends++; return doneResult; },
      markStep: (i, id) => { stepCalls.push(`mark ${i} ${id}`); return stepResult; }, unmarkStep: (i, id) => { stepCalls.push(`unmark ${i} ${id}`); return stepResult; }, random: () => calls.push('random'), openLog: () => calls.push('log'), openUrl: (u) => urls.push(u),
      dockBottom: () => 140, loadPosition: () => null, savePosition: () => {}, loadUi: () => ({ ...ui }),
      saveUi: (s) => { ui = { ...s }; saves.push({ ...s }); }, loadPinHidden: () => false, savePinHidden: () => {}, isDisabled: () => false, ...over,
    });
    const root = () => doc.getElementById(QUEST_TRACKER_ROOT_ID);
    return { doc, panel, calls, urls, saves, root, doneSends: () => doneSends, failDone: () => { doneResult = false; }, stepCalls, failStep: () => { stepResult = false; } };
  }
  const questView = (q: Partial<TrackerQuest> = {}, steps: TrackerStep[] = [step({ state: 'current', text: 'Find the lever', counter: { have: 7, need: 10 } })]) =>
    buildTrackerView(tstate(q, steps), false, NOW_MS);
  const click = (el: Element | null) => (el as HTMLElement).click();
  const btn = (root: HTMLElement, label: string) => [...root.querySelectorAll('button')].find((b) => b.textContent === label) ?? null;

  it('auto-opens for a tracked quest, docks under the radar and renders steps with textContent only', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, () => questView({ title: '<b>Mite</b>' }, [step({ state: 'current', text: '<img src=x>' })]));
    expect(panel.isOpen).toBe(true);
    const r = root()!;
    expect(r.style.top).toBe('148px'); // radar bottom 140 + 8
    expect(r.querySelector('img')).toBeNull();
    expect(r.querySelector('.dwqt-title-text')!.textContent).toBe('<b>Mite</b>');
    expect(r.querySelector('.dwqt-step.dwqt-current .dwqt-text')!.textContent).toBe('<img src=x>');
  });
  it('shows the counter, the cooldown line and the attribution', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, () => questView({ cooldown: true, availableAtUnix: SERVER_NOW + 3600, attributed: true, attribution: 'Fandom', exclusive: true }));
    const r = root()!;
    expect(r.querySelector('.dwqt-count')!.textContent).toBe('7 / 10');
    expect(r.querySelector('.dwqt-cooldown')!.textContent).toBe('Available again in 1h');
    expect(r.querySelector('.dwqt-attribution')!.textContent).toBe('Fandom'); // verbatim: the server's text is the whole credit
    expect(r.querySelector('.dwqt-badge')!.getAttribute('title')).toBe('This quest is exclusive to DreamWeave.');
    expect(r.querySelector('.dwqt-badge')!.textContent).toBe('Exclusive');
  });
  it('the empty state offers Pick a random quest and Open quest log, and does not open by itself', async () => {
    const { panel, root, calls } = await make();
    panel.update(0, 1, () => buildTrackerView(null, false, NOW_MS));
    expect(panel.isOpen).toBe(false);
    panel.toggle();
    const r = root()!;
    expect(r.textContent).toContain(TRACKER_EMPTY_TEXT);
    click(btn(r, 'Pick a random quest'));
    click(btn(r, 'Open quest log'));
    expect(calls).toEqual(['random', 'log']);
  });
  it('quest buttons: Open wiki (http link), Untrack, Random, Log; none of them when there is no link', async () => {
    const { panel, root, calls, urls } = await make();
    panel.update(0, 1, () => questView());
    const r = root()!;
    click(btn(r, 'Open wiki')); click(btn(r, 'Untrack')); click(btn(r, 'Random')); click(btn(r, 'Log'));
    expect(urls).toEqual(['https://wiki.example/Mite_Maze']);
    expect(calls).toEqual(['untrack', 'random', 'log']);
    panel.update(0, 2, () => questView({ wikiUrl: 'javascript:alert(1)' }));
    expect(btn(root()!, 'Open wiki')).toBeNull();
  });
  it('Mark complete: shown only with ManualFinish, one click sends once, disabled until the next update, gone once complete', async () => {
    const { panel, root, calls, doneSends } = await make();
    panel.update(0, 1, () => questView());
    expect(btn(root()!, 'Mark complete')).toBeNull(); // an old server never sets the bit
    panel.update(0, 2, () => questView({ manualFinish: true }));
    const b = btn(root()!, 'Mark complete') as HTMLButtonElement;
    expect(b.disabled).toBe(false);
    // Sits beside Untrack, ahead of it.
    const labels = [...root()!.querySelectorAll('.dwqt-buttons button')].map((x) => x.textContent);
    expect(labels.indexOf('Mark complete')).toBe(labels.indexOf('Untrack') - 1);
    click(b);
    expect(doneSends()).toBe(1);
    const after = btn(root()!, 'Mark complete') as HTMLButtonElement;
    expect(after.disabled).toBe(true);
    click(after); // a disabled button does not fire, and the panel would refuse a second send anyway
    panel.update(1000, 2, () => questView({ manualFinish: true })); // same revision: no update has arrived
    expect((btn(root()!, 'Mark complete') as HTMLButtonElement).disabled).toBe(true);
    expect(doneSends()).toBe(1);
    // A stale click answered by an unchanged tracker update: enabled again.
    panel.update(2000, 3, () => questView({ manualFinish: true }));
    expect((btn(root()!, 'Mark complete') as HTMLButtonElement).disabled).toBe(false);
    click(btn(root()!, 'Mark complete'));
    expect(doneSends()).toBe(2);
    // The complete update removes the button.
    panel.update(3000, 4, () => questView({ complete: true, manualFinish: false }, [step({ state: 'done' })]));
    expect(btn(root()!, 'Mark complete')).toBeNull();
    expect(calls.filter((c) => c === 'done').length).toBe(2);
  });
  it('Mark complete re-enables after 5 s with no update (a lost reply), and not before', async () => {
    const { panel, root, doneSends } = await make();
    panel.update(1000, 1, () => questView({ manualFinish: true }));
    click(btn(root()!, 'Mark complete'));
    expect(doneSends()).toBe(1);
    panel.update(1000 + DONE_TIMEOUT_MS - 1, 1, () => questView({ manualFinish: true }));
    expect((btn(root()!, 'Mark complete') as HTMLButtonElement).disabled).toBe(true);
    panel.update(1000 + DONE_TIMEOUT_MS + 1000, 1, () => questView({ manualFinish: true }));
    expect((btn(root()!, 'Mark complete') as HTMLButtonElement).disabled).toBe(false);
  });
  it('a store change between frames does not clear a click made before the next frame (the click is stamped with the newest revision seen)', async () => {
    const { panel, root, doneSends } = await make();
    panel.update(0, 1, () => questView({ manualFinish: true }));
    panel.update(16, 2, () => questView({ manualFinish: true }));
    click(btn(root()!, 'Mark complete'));
    expect(doneSends()).toBe(1);
    panel.update(32, 2, () => questView({ manualFinish: true })); // same revision as the click: still waiting
    expect((btn(root()!, 'Mark complete') as HTMLButtonElement).disabled).toBe(true);
    panel.update(48, 3, () => questView({ manualFinish: true })); // the reply
    expect((btn(root()!, 'Mark complete') as HTMLButtonElement).disabled).toBe(false);
  });
  it('a click right after the window reopens (open() forgets the drawn revision) stays disabled until a real update', async () => {
    const { panel, root, doneSends } = await make();
    panel.update(0, 5, () => questView({ manualFinish: true }));
    panel.toggle(); // close
    panel.toggle(); // reopen: lastRevision reset, lastView redrawn
    click(btn(root()!, 'Mark complete'));
    expect(doneSends()).toBe(1);
    panel.update(16, 5, () => questView({ manualFinish: true }));
    expect((btn(root()!, 'Mark complete') as HTMLButtonElement).disabled).toBe(true);
  });
  it('the handler refuses a second send while busy, even when a stale button still fires', async () => {
    const { panel, root, doneSends } = await make();
    panel.update(0, 1, () => questView({ manualFinish: true }));
    const stale = btn(root()!, 'Mark complete') as HTMLButtonElement; // the node a stale listener would belong to
    click(stale);
    stale.disabled = false; // as if the DOM node were stale and enabled
    click(stale);
    expect(doneSends()).toBe(1);
  });
  it('Mark complete is not offered on a complete quest even if the bit lingers', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, () => questView({ complete: true, manualFinish: true }, [step({ state: 'done' })]));
    expect(btn(root()!, 'Mark complete')).toBeNull();
  });
  it('Mark complete that was not sent (rate limit) leaves the button live', async () => {
    const { panel, root, failDone, doneSends } = await make();
    panel.update(0, 1, () => questView({ manualFinish: true }));
    failDone();
    click(btn(root()!, 'Mark complete'));
    expect(doneSends()).toBe(1);
    expect((btn(root()!, 'Mark complete') as HTMLButtonElement).disabled).toBe(false);
  });
  it('the model passes Markable and Marked through, and clears both on a hidden row', () => {
    const v = buildTrackerView(tstate({}, [
      step({ state: 'current', markable: true }), step({ state: 'done', marked: true }), step({ state: 'todo' }),
      step({ state: 'hidden', markable: true, marked: true }),
    ]), false, NOW_MS);
    expect(v.rows.map((r) => [r.markable, r.marked])).toEqual([[true, false], [false, true], [false, false], [false, false]]);
  });
  it('the model passes EarnsStamp through, clears it on a hidden row, and two Current steps both stay current', () => {
    const v = buildTrackerView(tstate({ currentStep: 1 }, [
      step({ state: 'current', earnsStamp: true }), step({ state: 'current' }), step({ state: 'hidden', earnsStamp: true }),
    ]), false, NOW_MS);
    expect(v.rows.map((r) => [r.mark, r.earnsStamp])).toEqual([['current', true], ['current', false], ['hidden', false]]);
  });
  it('the stamp icon shows on a todo and a current step, not on a done step or one without the flag; two current steps both render the > glyph', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, () => questView({ currentStep: null }, [
      step({ state: 'done', text: 'a', earnsStamp: true }), step({ state: 'current', text: 'b', earnsStamp: true }),
      step({ state: 'current', text: 'c' }), step({ state: 'todo', text: 'd', earnsStamp: true }),
    ]));
    const rows = [...root()!.querySelectorAll('.dwqt-step')];
    expect(rows.map((r) => r.querySelectorAll('.dwqt-stamp').length)).toEqual([0, 1, 0, 1]);
    const icon = rows[1].querySelector('.dwqt-stamp') as HTMLElement;
    expect(icon.getAttribute('aria-label')).toBe('Earns a quest stamp');
    expect(icon.title).toBe('Earns a quest stamp');
    expect(icon.textContent).toBe('');
    expect(icon.querySelector('svg rect')).not.toBeNull();
    expect(root()!.querySelectorAll('.dwqt-step.dwqt-current').length).toBe(2);
    expect([...root()!.querySelectorAll('.dwqt-step.dwqt-current .dwqt-mark')].map((m) => m.textContent)).toEqual(['>', '>']);
  });
  it('Mark done shows only on a Markable step, Unmark only on a Marked one, never on a hidden step or an old server', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, () => questView({}, [step({ state: 'current', text: 'a' }), step({ state: 'todo', text: 'b' })]));
    expect(btn(root()!, 'Mark done')).toBeNull();
    expect(btn(root()!, 'Unmark')).toBeNull();
    panel.update(0, 2, () => questView({}, [
      step({ state: 'current', text: 'a', markable: true }), step({ state: 'done', text: 'b', marked: true }), step({ state: 'hidden', markable: true, marked: true }),
    ]));
    const rows = [...root()!.querySelectorAll('.dwqt-step')];
    expect([...rows[0].querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Mark done']);
    expect([...rows[1].querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Unmark']);
    expect(rows[2].querySelectorAll('button').length).toBe(0);
  });
  it('a Mark done click sends once with the step index and quest id, holds every step control disabled until the next update', async () => {
    const { panel, root, stepCalls } = await make();
    const view = () => questView({}, [step({ state: 'done', marked: true }), step({ state: 'current', markable: true }), step({ state: 'todo', markable: true })]);
    panel.update(0, 1, view);
    const b = btn(root()!, 'Mark done') as HTMLButtonElement;
    click(b);
    expect(stepCalls).toEqual(['mark 1 Mite_Maze']);
    const all = [...root()!.querySelectorAll('.dwqt-step-btn')] as HTMLButtonElement[];
    expect(all.length).toBe(3);
    expect(all.every((x) => x.disabled)).toBe(true);
    click(all[0]); click(all[2]); // disabled buttons do not fire
    panel.update(16, 1, view); // no reply yet
    expect(stepCalls.length).toBe(1);
    panel.update(32, 2, view); // the reply
    expect(([...root()!.querySelectorAll('.dwqt-step-btn')] as HTMLButtonElement[]).every((x) => !x.disabled)).toBe(true);
    click(btn(root()!, 'Unmark'));
    expect(stepCalls).toEqual(['mark 1 Mite_Maze', 'unmark 0 Mite_Maze']);
  });
  it('a step click that was not sent leaves the control live; a lost reply re-enables after the timeout', async () => {
    const { panel, root, stepCalls, failStep } = await make();
    const view = () => questView({}, [step({ state: 'current', markable: true })]);
    panel.update(1000, 1, view);
    failStep();
    click(btn(root()!, 'Mark done'));
    expect(stepCalls.length).toBe(1);
    expect((btn(root()!, 'Mark done') as HTMLButtonElement).disabled).toBe(false);
    const ok2 = await make();
    ok2.panel.update(1000, 1, view);
    click(btn(ok2.root()!, 'Mark done'));
    ok2.panel.update(1000 + STEP_MARK_TIMEOUT_MS - 1, 1, view);
    expect((btn(ok2.root()!, 'Mark done') as HTMLButtonElement).disabled).toBe(true);
    ok2.panel.update(1000 + STEP_MARK_TIMEOUT_MS + 1, 1, view);
    expect((btn(ok2.root()!, 'Mark done') as HTMLButtonElement).disabled).toBe(false);
  });
  it('a step click keeps the step list node and its scroll (disabled flips in place, also across the reply redraw)', async () => {
    const { panel, root } = await make();
    const view = (t = 'a') => questView({}, [step({ state: 'current', text: t, markable: true }), step({ state: 'todo', text: 'b' })]);
    panel.update(0, 1, () => view());
    const list = root()!.querySelector('.dwqt-steps') as HTMLElement;
    list.scrollTop = 40;
    click(btn(root()!, 'Mark done'));
    expect(root()!.querySelector('.dwqt-steps')).toBe(list);
    expect(list.scrollTop).toBe(40);
    expect((btn(root()!, 'Mark done') as HTMLButtonElement).disabled).toBe(true);
    panel.update(16, 2, () => view('changed')); // the reply changes the text: the list is rebuilt, the scroll carries over
    const after = root()!.querySelector('.dwqt-steps') as HTMLElement;
    expect(after.scrollTop).toBe(40);
    expect((btn(root()!, 'Mark done') as HTMLButtonElement).disabled).toBe(false);
  });
  it('endSession clears the step busy flag, so the next session starts with live controls', async () => {
    const { panel, root, stepCalls } = await make();
    const view = () => questView({}, [step({ state: 'current', markable: true })]);
    panel.update(0, 1, view);
    click(btn(root()!, 'Mark done'));
    expect((btn(root()!, 'Mark done') as HTMLButtonElement).disabled).toBe(true);
    panel.endSession();
    panel.update(0, 1, view); // same revision as the click: only endSession can have released it
    expect((btn(root()!, 'Mark done') as HTMLButtonElement).disabled).toBe(false);
    click(btn(root()!, 'Mark done'));
    expect(stepCalls.length).toBe(2);
  });
  it('a step with both bits set shows Unmark only; a complete quest shows neither control', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, () => questView({}, [step({ state: 'done', markable: true, marked: true })]));
    expect([...root()!.querySelectorAll('.dwqt-step-btn')].map((b) => b.textContent)).toEqual(['Unmark']);
    panel.update(0, 2, () => questView({ complete: true }, [step({ state: 'done', markable: true, marked: true })]));
    expect(root()!.querySelectorAll('.dwqt-step-btn').length).toBe(0);
  });
  it('a stale enabled step button cannot send a second request while busy', async () => {
    const { panel, root, stepCalls } = await make();
    panel.update(0, 1, () => questView({}, [step({ state: 'current', markable: true })]));
    const stale = btn(root()!, 'Mark done') as HTMLButtonElement;
    click(stale);
    stale.disabled = false;
    click(stale);
    expect(stepCalls.length).toBe(1);
  });
  it('Complete and GuideMissing states (GuideMissing keeps the wiki link)', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, () => questView({ complete: true, guideMissing: true }, []));
    expect(root()!.textContent).toContain(TRACKER_COMPLETE_TEXT);
    expect(root()!.textContent).toContain(TRACKER_GUIDE_MISSING_TEXT);
    expect(btn(root()!, 'Open wiki')).not.toBeNull();
  });
  it('collapses to its title bar and remembers it', async () => {
    const { panel, root, saves } = await make();
    panel.update(0, 1, () => questView());
    click(root()!.querySelector('.dwqt-fold'));
    expect(root()!.querySelector('.dwqt-steps')).toBeNull();
    expect(root()!.querySelector('.dwqt-buttons')).toBeNull();
    expect(root()!.querySelector('.dwqt-title')).not.toBeNull();
    expect(saves.at(-1)).toEqual({ closed: false, collapsed: true });
  });
  it('a player close sticks: a new revision with a tracked quest does not reopen it; the keybind does', async () => {
    const { panel, root, saves } = await make();
    panel.update(0, 1, () => questView());
    click(root()!.querySelector('.dwqt-x'));
    expect(panel.isOpen).toBe(false);
    expect(saves.at(-1)).toEqual({ closed: true, collapsed: false });
    panel.update(10, 2, () => questView({ title: 'Other' }));
    expect(panel.isOpen).toBe(false);
    panel.toggle();
    expect(panel.isOpen).toBe(true);
    expect(saves.at(-1)).toEqual({ closed: false, collapsed: false });
  });
  it('honours a closed choice saved by an earlier session', async () => {
    const { panel } = await make({ ui: { closed: true, collapsed: false } });
    panel.update(0, 1, () => questView());
    expect(panel.isOpen).toBe(false);
  });
  it('Disabled closes it and nothing reopens it, keybind included', async () => {
    let disabled = false;
    const { panel } = await make({ isDisabled: () => disabled });
    panel.update(0, 1, () => questView());
    expect(panel.isOpen).toBe(true);
    disabled = true;
    panel.update(10, 2, () => buildTrackerView(null, true, NOW_MS));
    expect(panel.isOpen).toBe(false);
    panel.toggle();
    expect(panel.isOpen).toBe(false);
  });
  it('redraws a counting-down cooldown once a second, and an unchanged view not at all', async () => {
    const { panel, root } = await make();
    let builds = 0;
    const build = () => { builds++; return questView({ cooldown: true, availableAtUnix: SERVER_NOW + 3600 }); };
    panel.update(0, 1, build);
    panel.update(500, 1, build);
    expect(builds).toBe(1);
    panel.update(1000, 1, build);
    expect(builds).toBe(2);
    expect(root()).not.toBeNull();
    let plain = 0;
    const { panel: p2 } = await make();
    const b2 = () => { plain++; return questView(); };
    p2.update(0, 1, b2); p2.update(5000, 1, b2);
    expect(plain).toBe(1);
  });
  it('F1: docks under the lower of the radar and an open Pins panel, follows resize and the Pins panel opening, and stops following once dragged', async () => {
    let bottom = 140;
    const { panel, root, doc } = await make({ dockBottom: () => bottom });
    panel.update(0, 1, () => questView());
    expect(root()!.style.top).toBe('148px');
    bottom = 330; // the Pins panel opened below the radar
    panel.update(16, 1, () => questView());
    expect(root()!.style.top).toBe('338px');
    bottom = 140;
    panel.update(32, 1, () => questView());
    expect(root()!.style.top).toBe('148px');
    // A short window clamps the dock.
    const w = doc.defaultView as unknown as { innerHeight: number };
    w.innerHeight = 200;
    bottom = 500;
    panel.update(48, 1, () => questView());
    expect(root()!.style.top).toBe('140px');
    // Dragging places it: no more following.
    const W = doc.defaultView as any;
    const title = root()!.querySelector('.dwqt-title') as HTMLElement;
    title.dispatchEvent(new W.MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 600, clientY: 160 }));
    W.dispatchEvent(new W.MouseEvent('mousemove', { clientX: 400, clientY: 100 }));
    W.dispatchEvent(new W.MouseEvent('mouseup', {}));
    const placed = root()!.style.top;
    bottom = 90;
    panel.update(64, 1, () => questView());
    expect(root()!.style.top).toBe(placed);
  });
  it('F2: a cooldown tick that does not change the text keeps the step list node and its scroll; a text change redraws', async () => {
    const { panel, root } = await make();
    const at = (leftSec: number) => () => questView({ cooldown: true, availableAtUnix: SERVER_NOW + leftSec });
    panel.update(0, 1, at(3600 + 30));
    const list = root()!.querySelector('.dwqt-steps') as HTMLElement;
    list.scrollTop = 40;
    panel.update(1000, 1, at(3600 + 29));
    expect(root()!.querySelector('.dwqt-steps')).toBe(list);
    expect(list.scrollTop).toBe(40);
    panel.update(2000, 1, at(3600 - 31)); // crossed into the next minute
    expect(root()!.querySelector('.dwqt-cooldown')!.textContent).toBe('Available again in 59m');
    expect(root()!.querySelector('.dwqt-steps')).not.toBe(list);
  });
  it('F5: closing the empty state does not persist a close; a quest tracked later still opens it', async () => {
    const { panel, saves } = await make();
    panel.update(0, 1, () => buildTrackerView(null, false, NOW_MS));
    panel.toggle();
    expect(panel.isOpen).toBe(true);
    panel.toggle();
    expect(panel.isOpen).toBe(false);
    expect(saves.at(-1)).toEqual({ closed: false, collapsed: false });
    panel.update(10, 2, () => questView());
    expect(panel.isOpen).toBe(true);
  });
  it('endSession removes the window and re-reads the saved choice', async () => {
    const { panel } = await make();
    panel.update(0, 1, () => questView());
    panel.endSession();
    expect(panel.isOpen).toBe(false);
  });
});

describe('QuestLogPanel DOM', () => {
  async function make(over: { isDisabled?: () => boolean } = {}) {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    const pages: number[] = [];
    const tracked: string[] = [];
    const calls: string[] = [];
    const panel = new QuestLogPanel(doc, doc.body, {
      requestPage: (p) => { pages.push(p); return true; }, track: (id) => tracked.push(id), random: () => calls.push('random'),
      loadPosition: () => null, savePosition: () => {}, isDisabled: over.isDisabled ?? (() => false),
    });
    return { doc, panel, pages, tracked, calls, root: () => doc.getElementById(QUEST_LOG_ROOT_ID) };
  }
  const btn = (root: HTMLElement, label: string) => [...root.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement;

  it('opening asks for page 0 and shows a loading line until the page arrives', async () => {
    const { panel, pages, root } = await make();
    panel.open();
    expect(pages).toEqual([0]);
    expect(root()!.textContent).toContain('Loading');
  });
  it('rows show title, level range and badges; Track sends the id', async () => {
    const { panel, pages, tracked, root } = await make();
    panel.open();
    const st = lstate({ page: 1, pages: 3, entries: [
      entry({ questId: 'a', title: '<i>A</i>', levelMin: 1, levelMax: 15, started: true, eligible: true }),
      entry({ questId: 'b', title: 'B', primary: true }),
    ] });
    panel.update(0, 1, () => buildLogView(st, NOW_MS), false);
    const r = root()!;
    const rows = r.querySelectorAll('.dwql-row');
    expect(rows.length).toBe(2);
    expect(rows[0].querySelector('.dwql-name')!.textContent).toBe('<i>A</i>');
    expect(rows[0].querySelector('i')).toBeNull();
    expect(rows[0].querySelector('.dwql-level')!.textContent).toBe('Lv 1-15');
    expect([...rows[0].querySelectorAll('.dwql-badge')].map((b) => b.textContent)).toEqual(['Started', 'Eligible']);
    expect((rows[1].querySelector('button') as HTMLButtonElement).disabled).toBe(true);
    (rows[0].querySelector('button') as HTMLButtonElement).click();
    expect(tracked).toEqual(['a']);
    expect(pages).toEqual([0]); // no second request: the tracker's reply moves the Primary badge
  });
  it('header: Random, and Prev/Next request the neighbouring page and are disabled at the ends', async () => {
    const { panel, pages, calls, root } = await make();
    panel.open();
    panel.update(0, 1, () => buildLogView(lstate({ page: 1, pages: 3 }), NOW_MS), false);
    btn(root()!, 'Next').click();
    btn(root()!, 'Prev').click();
    btn(root()!, 'Random').click();
    expect(pages.slice(1)).toEqual([2, 0]);
    expect(calls).toEqual(['random']);
    expect(root()!.querySelector('.dwql-page')!.textContent).toBe('Page 2 / 3');
    panel.update(10, 2, () => buildLogView(lstate({ page: 0, pages: 3 }), NOW_MS), false);
    expect(btn(root()!, 'Prev').disabled).toBe(true);
    panel.update(20, 3, () => buildLogView(lstate({ page: 2, pages: 3 }), NOW_MS), false);
    expect(btn(root()!, 'Next').disabled).toBe(true);
  });
  it('F4: a dropped first request shows a retry line, retries each second, and stops once a page arrives', async () => {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    const sent: number[] = [];
    let accept = false;
    const panel = new QuestLogPanel(doc, doc.body, {
      requestPage: (p) => { sent.push(p); return accept; }, track: () => {}, random: () => {}, loadPosition: () => null, savePosition: () => {}, isDisabled: () => false,
    });
    const root = () => doc.getElementById(QUEST_LOG_ROOT_ID)!;
    panel.open();
    panel.update(0, 1, () => buildLogView(null, NOW_MS), false);
    expect(sent).toEqual([0]);
    expect(root().textContent).toContain(LOG_RETRY_TEXT);
    panel.update(500, 1, () => buildLogView(null, NOW_MS), false);
    expect(sent.length).toBe(1);
    panel.update(1000, 1, () => buildLogView(null, NOW_MS), false);
    expect(sent).toEqual([0, 0]);
    accept = true;
    panel.update(2000, 1, () => buildLogView(null, NOW_MS), false);
    expect(sent).toEqual([0, 0, 0]);
    expect(root().textContent).toContain(LOG_LOADING_TEXT);
    panel.update(4000, 2, () => buildLogView(lstate(), NOW_MS), false);
    panel.update(6000, 2, () => buildLogView(lstate(), NOW_MS), false);
    expect(sent.length).toBe(3);
  });
  it('Track costs exactly one request', async () => {
    const { panel, pages, tracked, root } = await make();
    panel.open();
    panel.update(0, 1, () => buildLogView(lstate({ entries: [entry({ questId: 'a' })] }), NOW_MS), false);
    (root()!.querySelector('.dwql-row button') as HTMLButtonElement).click();
    expect(tracked).toEqual(['a']);
    expect(pages).toEqual([0]);
  });
  it('F2: a cooldown tick with unchanged text keeps the list node and its scroll', async () => {
    const { panel, root } = await make();
    panel.open();
    const view = (left: number) => () => buildLogView(lstate({ entries: [entry({ cooldown: true, availableAtUnix: SERVER_NOW + left })] }), NOW_MS);
    panel.update(0, 1, view(3600 + 30), false);
    const list = root()!.querySelector('.dwql-list') as HTMLElement;
    list.scrollTop = 25;
    panel.update(1000, 1, view(3600 + 30), false);
    expect(root()!.querySelector('.dwql-list')).toBe(list);
    expect(list.scrollTop).toBe(25);
    panel.update(2000, 1, view(60 + 30), false); // text changes: redraw
    expect(root()!.querySelector('.dwql-list')).not.toBe(list);
    expect(root()!.querySelector('.dwql-cooldown')!.textContent).toBe('Available again in 1m');
  });
  it('F7: endSession forgets the previous character\'s page', async () => {
    const { panel, root } = await make();
    panel.open();
    panel.update(0, 1, () => buildLogView(lstate({ entries: [entry({ title: 'Old character quest' })] }), NOW_MS), false);
    panel.endSession();
    expect(panel.isOpen).toBe(false);
    panel.open();
    expect(root()!.textContent).not.toContain('Old character quest');
    expect(root()!.textContent).toContain(LOG_LOADING_TEXT);
  });
  it('Disabled closes it and it will not open', async () => {
    let disabled = false;
    const { panel } = await make({ isDisabled: () => disabled });
    panel.open();
    expect(panel.isOpen).toBe(true);
    disabled = true;
    panel.update(0, 1, () => buildLogView(null, NOW_MS), true);
    expect(panel.isOpen).toBe(false);
    panel.toggle();
    expect(panel.isOpen).toBe(false);
  });
});

describe('quest tracker keybinds', () => {
  afterEach(() => { resetEdition(); });
  it('are client UI actions with their own ids, listed in the keybind config, and hidden outside DreamWeave', () => {
    expect(QUEST_TRACKER_ACTION).toBe(0x1000f005);
    expect(QUEST_LOG_ACTION).toBe(0x1000f006);
    expect(new Set([QUEST_TRACKER_ACTION, QUEST_LOG_ACTION, PINS_PANEL_ACTION, PIN_TARGET_ACTION, WORLD_MAP_ACTION, 0x1000f001]).size).toBe(6);
    const ids = CLIENT_KEYBIND_ACTIONS.map((a) => a.id);
    expect(ids).toContain(QUEST_TRACKER_ACTION);
    expect(ids).toContain(QUEST_LOG_ACTION);
    expect(CLIENT_KEYBIND_ACTIONS.find((a) => a.id === QUEST_TRACKER_ACTION)?.name).toBe('Toggle quest tracker');
    expect(CLIENT_KEYBIND_ACTIONS.find((a) => a.id === QUEST_LOG_ACTION)?.name).toBe('Show/Hide quest list');
    expect(CLIENT_ACTION_INPUT_MAP[QUEST_TRACKER_ACTION]).toBe(0x10000009);
    expect(CLIENT_ACTION_INPUT_MAP[QUEST_LOG_ACTION]).toBe(0x10000009);
    expect(questTrackerHiddenKeybindActions(false)).toEqual([QUEST_TRACKER_ACTION, QUEST_LOG_ACTION]);
    expect(questTrackerHiddenKeybindActions(true)).toEqual([]);
  });
  it('dispatch reaches the host', () => {
    const calls: string[] = [];
    const host = { ui: {}, camera: {}, emoteMotion: () => undefined, toggleQuestTracker: () => calls.push('tracker'), toggleQuestLog: () => calls.push('log') } as unknown as ActionHost;
    expect(dispatchGameAction(QUEST_TRACKER_ACTION, host)).toBe(true);
    expect(dispatchGameAction(QUEST_LOG_ACTION, host)).toBe(true);
    expect(calls).toEqual(['tracker', 'log']);
  });
  it('DreamWeave binds Ctrl+K and Ctrl+J in BOTH era layouts, each key bound to exactly one action', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    for (const km of ['eor', 'ac1999'] as const) {
      const defaults = keybindDefaultsFor(km);
      const owners = (code: string) => Object.entries(defaults).filter(([, codes]) => codes.includes(code)).map(([id]) => Number(id));
      expect(owners('Ctrl+KeyK')).toEqual([QUEST_TRACKER_ACTION]);
      expect(owners('Ctrl+KeyJ')).toEqual([QUEST_LOG_ACTION]);
      const reg = loadEraKeybinds(km, null);
      expect(reg.resolveOrBare('Ctrl+KeyK')).toBe(QUEST_TRACKER_ACTION);
      expect(reg.resolveOrBare('Ctrl+KeyJ')).toBe(QUEST_LOG_ACTION);
    }
  });
  it('F8: Ctrl+K / Ctrl+J route to the host, are consumed (preventDefault), and a key repeat is held with no second toggle', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    for (const km of ['eor', 'ac1999'] as const) {
      const reg = loadEraKeybinds(km, null);
      const calls: string[] = [];
      const host = { ui: {}, camera: {}, emoteMotion: () => undefined, toggleQuestTracker: () => calls.push('tracker'), toggleQuestLog: () => calls.push('log') } as unknown as ActionHost;
      const press = (code: string, repeat: boolean, textFocused = false) => routeGameKeyDown({ code, ctrlKey: true, repeat }, {
        textFocused: () => textFocused, automationHotkey: () => false, syncMaps: () => undefined,
        resolve: (c) => reg.resolveOrBare(c), dispatch: (id) => dispatchGameAction(id, host),
      });
      const k = press('KeyK', false);
      const j = press('KeyJ', false);
      expect([k, j]).toEqual(['dispatched', 'dispatched']);
      expect(keyDownConsumed(k) && keyDownConsumed(j)).toBe(true);
      expect(calls).toEqual(['tracker', 'log']);
      const held = press('KeyK', true);
      expect(held).toBe('held');
      expect(keyDownConsumed(held)).toBe(true);
      expect(calls).toEqual(['tracker', 'log']);
      expect(press('KeyK', false, true)).toBe('text'); // a focused text field keeps its keys
    }
  });
  it('F8: a saved layout from before gets the new defaults, unless its save already binds the chord to something else', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    for (const km of ['eor', 'ac1999'] as const) {
      const oldSave = JSON.parse(loadEraKeybinds(km, null).serialize()) as Record<string, unknown>;
      delete oldSave[String(QUEST_TRACKER_ACTION)];
      delete oldSave[String(QUEST_LOG_ACTION)];
      const fresh = loadEraKeybinds(km, { getItem: () => JSON.stringify(oldSave), setItem: () => undefined });
      expect(fresh.resolve('Ctrl+KeyK')).toBe(QUEST_TRACKER_ACTION);
      expect(fresh.resolve('Ctrl+KeyJ')).toBe(QUEST_LOG_ACTION);
      const ACT_ANY = Number(Object.keys(oldSave).find((id) => Number(id) !== QUEST_TRACKER_ACTION && Number(id) !== QUEST_LOG_ACTION));
      const taken = { ...oldSave, [String(ACT_ANY)]: ['Ctrl+KeyK', null, null] };
      const t = loadEraKeybinds(km, { getItem: () => JSON.stringify(taken), setItem: () => undefined });
      expect(t.resolve('Ctrl+KeyK')).toBe(ACT_ANY);
      expect(t.getMappings(QUEST_TRACKER_ACTION)).toEqual([null, null, null]);
    }
  });
  it('other editions get no default, so the chords keep their old meaning', () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    for (const km of ['eor', 'ac1999'] as const) {
      const reg = loadEraKeybinds(km, null);
      expect(reg.resolve('Ctrl+KeyK')).toBeNull();
      expect(reg.resolve('Ctrl+KeyJ')).toBeNull();
    }
  });
});
