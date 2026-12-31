/**
 * DreamWeave Quests window: the pure model (questsPinsModel.ts) - compact and expanded steps, segment states, the
 * collapsed title, the pin rows the Pins window lists, the reward tooltip, the "Quest started" rules, saved choices and size limits.
 */
import { describe, expect, it } from 'vitest';
import { PinFlag, type PinEntry } from '../packages/renderer/src/dreamweave/pins/pinWire.js';
import { pinsPanelRows } from '../packages/renderer/src/dreamweave/pins/pinsPanelModel.js';
import type { QuestStarted, TrackerQuest, TrackerStep } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import type { TrackerState } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import { dropLegacyTrackerPosition } from '../packages/renderer/src/dreamweave/quests/questsPinsStorage.js';
import { loadFloatyWindowStates, saveFloatyWindowState, QUEST_TRACKER_WINDOW_ID } from '../packages/renderer/src/ui/FloatyWindowModel.js';
import {
  QP_TITLE, QP_TOAST_MS, StartedNotices, buildIndicators, buildStepsView, clampQpSize, collapsedTitle, indicatorActions, kindPill, levelPill,
  parseQpUi, pinSlotsToToggle, questsPinsBackgroundAlpha, rewardTip, segmentTitle, tipPosition, splitStepText, stampCount, stampPillText, startedSubline, stepsExpanded, visibleSteps, withoutLegacyPosition,
} from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';

function quest(over: Partial<TrackerQuest> = {}): TrackerQuest {
  return {
    hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1,
    currentStep: 0, availableAtUnix: 0, questId: 'Mite_Maze', title: 'Mite Maze', wikiUrl: '', attribution: '', levelMin: 0, levelMax: 0, kind: 'unknown',
    reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] }, ...over,
  };
}
const step = (over: Partial<TrackerStep> = {}): TrackerStep =>
  ({ state: 'todo', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 'Do a thing', ...over });
const view = (q: Partial<TrackerQuest>, steps: TrackerStep[], pin: TrackerState['pin'] = null) =>
  buildTrackerView({ quest: quest(q), steps, pin, serverNowUnix: 1000, skewSec: 0 }, false, 0);
const FIVE = [
  step({ state: 'done', text: 'one' }), step({ state: 'done', text: 'two' }), step({ state: 'current', text: 'three' }),
  step({ state: 'todo', text: 'four' }), step({ state: 'hidden' }),
];

describe('steps: compact and expanded', () => {
  it('compact shows only the current step, numbered by its position; the counts and progress text follow the wire order', () => {
    const v = view({}, FIVE);
    const s = buildStepsView(v, false);
    expect([s.currentIndex, s.currentNumber, s.total, s.done, s.ahead]).toEqual([2, 3, 5, 2, 2]);
    expect(s.progressText).toBe('Step 3 of 5');
    expect(s.toggleText).toBe('Show all 5 steps (2 done, 2 ahead)');
    const shown = visibleSteps(v, s, false);
    expect(shown.map((x) => [x.index, x.number, x.row.text])).toEqual([[2, 3, 'three']]);
  });
  it('expanded lists every step in order with its wire index, and the link folds back', () => {
    const v = view({}, FIVE);
    const s = buildStepsView(v, true);
    expect(s.toggleText).toBe('Hide steps');
    expect(visibleSteps(v, s, true).map((x) => [x.index, x.number, x.row.mark])).toEqual([[0, 1, 'done'], [1, 2, 'done'], [2, 3, 'current'], [3, 4, 'todo'], [4, 5, 'hidden']]);
  });
  it('segments: one per step, done green, current gold, everything ahead (todo and hidden) outlined', () => {
    expect(buildStepsView(view({}, FIVE), false).segments).toEqual(['done', 'done', 'current', 'ahead', 'ahead']);
  });
  it('an optional step left undone before the current one is skipped (not a bare notch); one after it is optional; hidden stays ahead', () => {
    const v = view({}, [
      step({ state: 'done' }), step({ state: 'todo', optional: true }), step({ state: 'done' }), step({ state: 'current' }),
      step({ state: 'todo', optional: true }), step({ state: 'todo' }), step({ state: 'hidden', optional: true }),
    ]);
    const s = buildStepsView(v, false);
    expect(s.segments).toEqual(['done', 'skipped', 'done', 'current', 'optional', 'ahead', 'ahead']);
    expect([s.done, s.skipped, s.ahead]).toEqual([2, 1, 3]);
    expect(s.toggleText).toBe('Show all 7 steps (2 done, 1 optional skipped, 3 ahead)');
  });
  it('an optional step that is done is plain done, and the toggle omits the skipped term when there is none', () => {
    const v = view({}, [step({ state: 'done', optional: true }), step({ state: 'current' }), step({ state: 'todo', optional: true })]);
    const s = buildStepsView(v, false);
    expect(s.segments).toEqual(['done', 'current', 'optional']);
    expect(s.skipped).toBe(0);
    expect(s.toggleText).toBe('Show all 3 steps (1 done, 1 ahead)');
  });
  it('a finished quest with an undone optional step shows it as skipped', () => {
    const v = view({ complete: true }, [step({ state: 'done' }), step({ state: 'todo', optional: true }), step({ state: 'done' })]);
    const s = buildStepsView(v, false);
    expect(s.segments).toEqual(['done', 'skipped', 'done']);
    expect(s.progressText).toBe('Complete (1 optional skipped)'); // never "All 3 steps done" beside a skipped notch
  });
  it('segmentTitle: one tooltip per state', () => {
    expect(segmentTitle('skipped', 2)).toBe('Step 2: optional, skipped');
    expect(segmentTitle('optional', 5)).toBe('Step 5: optional, ahead');
    expect(['done', 'current', 'ahead'].map((x) => segmentTitle(x as 'done', 1))).toEqual(['Step 1: done', 'Step 1: current', 'Step 1: ahead']);
  });
  it('segmentTitle: an optional step says so in every state, and a stamp it still pays is named', () => {
    expect(['done', 'current', 'ahead'].map((x) => segmentTitle(x as 'done', 3, { optional: true }))).toEqual(['Step 3: optional, done', 'Step 3: optional, current', 'Step 3: optional, ahead']);
    expect(segmentTitle('skipped', 2, { optional: true, stamp: true })).toBe('Step 2: optional, skipped, earns a quest stamp');
    expect(segmentTitle('optional', 5, { optional: true, stamp: true })).toBe('Step 5: optional, ahead, earns a quest stamp');
    expect(segmentTitle('current', 1, { stamp: true })).toBe('Step 1: current, earns a quest stamp');
  });
  it('guided steps: a skipped one is skipped (never done, never the current fallback), a guided current one is current, tooltips say skippable, the toggle counts it', () => {
    const v = view({}, [
      step({ state: 'done', text: 'a' }),
      step({ state: 'todo', optional: true, guided: true, marked: true, text: 'g1' }), // skipped guided
      step({ state: 'current', optional: true, guided: true, markable: true, text: 'g2' }),
      step({ state: 'todo', optional: true, guided: true, text: 'g3' }),
      step({ state: 'todo', text: 'z' }),
    ]);
    const s = buildStepsView(v, false);
    expect(s.segments).toEqual(['done', 'skipped', 'current', 'optional', 'ahead']);
    expect([s.currentIndex, s.skipped]).toEqual([2, 1]);
    expect(s.toggleText).toBe('Show all 5 steps (1 done, 1 optional skipped, 2 ahead)');
    expect(s.segmentViews.map((x) => x.optional)).toEqual([false, true, true, true, false]);
    expect(s.segmentViews.map((x) => x.title)).toEqual([
      'Step 1: done', 'Step 2: optional, skipped', 'Step 3: optional, current, skippable', 'Step 4: optional, skippable', 'Step 5: ahead',
    ]);
    // With no step marked current by the server, a skipped guided step is not picked up as the first todo.
    const f = buildStepsView(view({ currentStep: 255 }, [step({ state: 'todo', optional: true, guided: true, marked: true }), step({ state: 'todo', text: 'next' })]), false);
    expect([f.currentIndex, f.segments]).toEqual([1, ['skipped', 'current']]);
  });
  it('a passed-over guided step (todo, unmarked, a later step done or current) is skipped; the fallback never picks an unmarked guided step; one ahead of current stays dashed optional', () => {
    const g = (over: Partial<TrackerStep> = {}) => step({ state: 'todo', optional: true, guided: true, markable: true, ...over });
    const passed = view({ currentStep: 255 }, [g(), step({ state: 'done' }), step({ state: 'todo' })]);
    expect(passed.rows.map((r) => [r.skipped, r.markable])).toEqual([[true, false], [false, false], [false, false]]);
    const s = buildStepsView(passed, false);
    expect([s.currentIndex, s.segments, s.skipped]).toEqual([2, ['skipped', 'done', 'current'], 1]);
    expect(s.segmentViews[0]!.title).toBe('Step 1: optional, skipped');
    // F1: nothing done after it and no server current: the guided todo is not the current step.
    const f = buildStepsView(view({ currentStep: 255 }, [step({ state: 'done' }), g(), step({ state: 'todo' })]), false);
    expect([f.currentIndex, f.segments[1]]).toEqual([2, 'optional']);
    // Ahead of the current step: not skipped, dashed, still Markable.
    const ahead = view({}, [step({ state: 'current' }), g()]);
    expect(ahead.rows[1]).toMatchObject({ skipped: false, markable: true });
    expect(buildStepsView(ahead, false).segmentViews[1]).toMatchObject({ state: 'optional', optional: true });
    // A complete quest passes over every undone guided step.
    expect(view({ complete: true, currentStep: 255 }, [g(), step({ state: 'done' })]).rows[0]!.skipped).toBe(true);
  });
  it('an old server (no Guided) is unchanged: a marked non-guided step is done and a guided title is the plain optional one', () => {
    expect(segmentTitle('optional', 2, { optional: true })).toBe('Step 2: optional, ahead');
    const s = buildStepsView(view({}, [step({ state: 'done', optional: true, marked: true }), step({ state: 'current' })]), false);
    expect(s.segments).toEqual(['done', 'current']);
  });
  it('segmentViews: every optional step is flagged in every state; the stamp square is only for an optional step that still earns one', () => {
    const v = view({}, [
      step({ state: 'done', optional: true, earnsStamp: true }), // done: the stamp is no longer to earn
      step({ state: 'todo', optional: true, earnsStamp: true }), // skipped, still payable
      step({ state: 'current', optional: true, earnsStamp: true }),
      step({ state: 'todo', optional: true, earnsStamp: true }), // ahead optional
      step({ state: 'todo', optional: true }), // optional, no stamp
      step({ state: 'todo', earnsStamp: true }), // a required step's stamp is the list's business, not the strip's
      step({ state: 'hidden', optional: true, earnsStamp: true }), // hidden reveals nothing
    ]);
    const sv = buildStepsView(v, false).segmentViews;
    expect(sv.map((x) => [x.state, x.optional, x.stamp])).toEqual([
      ['done', true, false], ['skipped', true, true], ['current', true, true], ['optional', true, true], ['optional', true, false], ['ahead', false, false], ['ahead', false, false],
    ]);
    expect(sv[1]!.title).toBe('Step 2: optional, skipped, earns a quest stamp');
    expect(sv[0]!.title).toBe('Step 1: optional, done');
    expect(sv[5]!.title).toBe('Step 6: ahead');
  });
  it('with no step marked current the first unfinished step is the current one; a complete quest has none and says so', () => {
    const noCurrent = view({ currentStep: null }, [step({ state: 'done' }), step({ state: 'todo' }), step({ state: 'todo' })]);
    const s = buildStepsView(noCurrent, false);
    expect([s.currentIndex, s.progressText, s.ahead]).toEqual([1, 'Step 2 of 3', 1]);
    expect(s.segments).toEqual(['done', 'current', 'ahead']);
    const complete = view({ complete: true }, [step({ state: 'done' }), step({ state: 'done' })]);
    const c = buildStepsView(complete, false);
    expect([c.currentIndex, c.progressText, c.segments]).toEqual([-1, 'All 2 steps done', ['done', 'done']]);
    expect(visibleSteps(complete, c, false)).toEqual([]);
  });
  it('a hidden step keeps today\'s rule: its text is "?" with no controls, wherever it sits', () => {
    const v = view({}, [step({ state: 'hidden', text: 'secret', markable: true, marked: true })]);
    expect(v.rows[0]).toMatchObject({ mark: 'hidden', text: '?', markable: false, marked: false });
  });
  it('stepsExpanded: the expansion is for ONE quest id, so a different tracked quest is compact again', () => {
    expect(stepsExpanded({ stepsFor: 'Mite_Maze' }, 'Mite_Maze')).toBe(true);
    expect(stepsExpanded({ stepsFor: 'Mite_Maze' }, 'Other')).toBe(false);
    expect(stepsExpanded({ stepsFor: '' }, '')).toBe(false);
  });
});

describe('tipPosition: the fixed reward tooltip', () => {
  const bag = { left: 100, top: 120, bottom: 144 };
  it('sits 4px below the bag, left edges aligned', () => {
    expect(tipPosition(bag, 200, 80, 1024, 768)).toEqual({ left: 100, top: 148 });
  });
  it('a bag near the right edge pulls the tip left to stay 4px inside; a bag near the left edge clamps to 4', () => {
    expect(tipPosition({ left: 900, top: 120, bottom: 144 }, 240, 80, 1000, 768).left).toBe(1000 - 240 - 4);
    expect(tipPosition({ left: -20, top: 120, bottom: 144 }, 240, 80, 1000, 768).left).toBe(4);
  });
  it('a bag near the bottom flips the tip above it', () => {
    expect(tipPosition({ left: 100, top: 700, bottom: 724 }, 200, 80, 1024, 768)).toEqual({ left: 100, top: 700 - 80 - 4 });
  });
});

describe('collapsed title', () => {
  it('"<quest title>  ·  <cur> of <total>", the bare title with no steps, "Quests" with no quest', () => {
    expect(collapsedTitle(view({}, FIVE))).toBe('Mite Maze  ·  3 of 5');
    expect(collapsedTitle(view({}, []))).toBe('Mite Maze');
    expect(collapsedTitle(buildTrackerView(null, false, 0))).toBe(QP_TITLE);
    expect(collapsedTitle(buildTrackerView(null, true, 0))).toBe(QP_TITLE);
    expect(QP_TITLE).toBe('Quests');
  });
  it('a complete quest reads total of total', () => {
    expect(collapsedTitle(view({ complete: true }, [step({ state: 'done' }), step({ state: 'done' })]))).toBe('Mite Maze  ·  2 of 2');
  });
});

describe('header pills and the reward tooltip', () => {
  it('Lv pill is omitted at 0; the kind pill is omitted when unknown', () => {
    expect([levelPill(0), levelPill(40), kindPill('unknown'), kindPill('daily'), kindPill('once'), kindPill('repeatable')]).toEqual([null, 'Lv 40+', null, 'Daily', 'Once', 'Repeatable']);
  });
  it('reward tooltip text per status', () => {
    const base = { random: false, varies: false, partial: false };
    expect(rewardTip({ ...base, status: 'pending', lines: [] })).toEqual({ header: 'Reward', lines: ['Working out the reward...'], dim: false });
    expect(rewardTip({ ...base, status: 'derived', lines: ['30,000,000 XP', 'Empyrean Sword'] })).toEqual({ header: 'Reward', lines: ['30,000,000 XP', 'Empyrean Sword'], dim: false });
    expect(rewardTip({ ...base, status: 'unknown', lines: [] })).toEqual({ header: 'Reward', lines: ['Reward not listed - see the wiki'], dim: true });
    // derived with nothing to show is never "no reward": it reads as unknown.
    expect(rewardTip({ ...base, status: 'derived', lines: [] }).dim).toBe(true);
  });
});

describe('indicators', () => {
  const pin = (over: Partial<PinEntry> = {}): PinEntry => ({ slot: 1, flags: 0, cellId: 0xa9b40001, x: 100, y: 100, z: 50, realmId: 0, label: 'Camp', place: '', ...over });
  const rows = (entries: PinEntry[]) => pinsPanelRows(entries, true, { x: 0, y: 0, z: 0 }, false);
  const withPin = view({}, FIVE, { mode: 'beam', gated: false, routeWaypoint: false, otherRealm: false, cellId: 1, x: 1, y: 1, z: 1, realmId: 0, label: 'Greeter', place: '' });

  it('the quest pin row comes first, then each used pin slot; empty slots are not listed; header counts shown/total', () => {
    const ind = buildIndicators(withPin, false, rows([pin({ slot: 2, label: 'Home' }), pin({ slot: 4, flags: PinFlag.Hidden, label: 'Far' })]), true);
    expect(ind.rows.map((r) => [r.kind, r.slot, r.label])).toEqual([['quest', 0, 'Quest: Mite Maze'], ['pin', 2, 'Home'], ['pin', 4, 'Far']]);
    expect([ind.shown, ind.total, ind.headerText]).toEqual([2, 3, 'Pins 2/3']);
    expect(ind.headerLabel).toBe('Pins 2/3 shown');
    expect(ind.allText).toBe('Show all'); // not everything is shown
    expect(ind.rows[0].where).toBe('Pin: Greeter');
  });
  it('the quest pin eye follows the saved hide choice and counts', () => {
    const hidden = buildIndicators(withPin, true, [], true);
    expect([hidden.rows[0].hidden, hidden.shown, hidden.total, hidden.headerText, hidden.allText]).toEqual([true, 0, 1, 'Pins 0/1', 'Show all']);
    const shown = buildIndicators(withPin, false, [], true);
    expect([shown.shown, shown.total, shown.allText]).toEqual([1, 1, 'Hide all']);
  });
  it('a quest with no pin says "No marker for this step", has no eye and is not counted', () => {
    const ind = buildIndicators(view({}, FIVE, null), false, rows([pin()]), true);
    expect(ind.rows[0]).toMatchObject({ kind: 'quest', where: 'No marker for this step', noMarker: true });
    expect(indicatorActions(ind.rows[0])).toEqual([]);
    expect([ind.shown, ind.total]).toEqual([1, 1]);
  });
  it('an unreachable pin shows its reason and is flagged', () => {
    const u = view({}, FIVE, { mode: 'unreachable', gated: false, routeWaypoint: false, otherRealm: false, cellId: 0, x: 0, y: 0, z: 0, realmId: 0, label: '', place: '' });
    const ind = buildIndicators(u, false, [], true);
    expect([ind.rows[0].where, ind.rows[0].unreachable]).toEqual(['Not reachable from here', true]);
  });
  it('no quest tracked: pins only; pins off: the quest row only and the off flag; nothing at all: no toggle', () => {
    const none = buildTrackerView(null, false, 0);
    expect(buildIndicators(none, false, rows([pin()]), true).rows.map((r) => r.kind)).toEqual(['pin']);
    const off = buildIndicators(withPin, false, rows([pin()]), false);
    expect([off.rows.map((r) => r.kind), off.pinsOff]).toEqual([['quest'], true]);
    const empty = buildIndicators(none, false, [], true);
    expect([empty.total, empty.allText, empty.headerText]).toEqual([0, null, 'Pins 0/0']);
  });
  it('row actions: a player pin has eye, rename and clear; a quest-flag pin eye and lock; the quest pin the eye only', () => {
    const ind = buildIndicators(withPin, false, rows([pin({ slot: 1 }), pin({ slot: 2, flags: PinFlag.Quest })]), true);
    expect(ind.rows.map(indicatorActions)).toEqual([['eye'], ['eye', 'rename', 'clear'], ['eye', 'lock']]);
  });
  it('Hide all / Show all: the player slots whose state differs, and the label flips when everything is shown', () => {
    const ind = buildIndicators(withPin, false, rows([pin({ slot: 1 }), pin({ slot: 2, flags: PinFlag.Hidden })]), true);
    expect(pinSlotsToToggle(ind.rows, true)).toEqual([1]);
    expect(pinSlotsToToggle(ind.rows, false)).toEqual([2]);
    const all = buildIndicators(withPin, false, rows([pin({ slot: 1 })]), true);
    expect(all.allText).toBe('Hide all');
  });
});

describe('Quest started notices', () => {
  const started = (id: string, over: Partial<QuestStarted> = {}): QuestStarted => ({ questId: id, title: `T ${id}`, levelMin: 12, kind: 'daily', ...over });

  it('a started quest gives a toast for 12 s and a Just started row', () => {
    const n = new StartedNotices();
    n.onStarted(started('a'), '', 1000);
    expect(n.row()?.questId).toBe('a');
    expect(n.toast(1000 + QP_TOAST_MS - 1)?.questId).toBe('a');
    expect(n.toast(1000 + QP_TOAST_MS)).toBeNull(); // auto-dismissed at 12 s
    expect(n.row()?.questId).toBe('a'); // the row stays until tracked, dismissed or replaced
    expect(QP_TOAST_MS).toBe(12000);
  });
  it('never for the tracked quest', () => {
    const n = new StartedNotices();
    n.onStarted(started('a'), 'a', 0);
    expect([n.row(), n.toast(0)]).toEqual([null, null]);
  });
  it('a newer one replaces the older row and toast', () => {
    const n = new StartedNotices();
    n.onStarted(started('a'), '', 0);
    n.onStarted(started('b'), '', 5);
    expect([n.row()?.questId, n.toast(6)?.questId]).toEqual(['b', 'b']);
  });
  it('tracking the quest clears the row and the toast for good', () => {
    const n = new StartedNotices();
    n.onStarted(started('a'), '', 0);
    n.sync('b'); // another quest tracked: nothing changes
    expect(n.row()?.questId).toBe('a');
    n.sync('a');
    expect([n.row(), n.toast(1)]).toEqual([null, null]);
    n.sync(''); // untracked again: it does not come back
    expect(n.row()).toBeNull();
  });
  it('dismissing the toast leaves the row, dismissing the row leaves nothing; an empty id is ignored', () => {
    const n = new StartedNotices();
    n.onStarted(started('a'), '', 0);
    n.dismissToast();
    expect([n.toast(1), n.row()?.questId]).toEqual([null, 'a']);
    n.dismissRow();
    expect(n.row()).toBeNull();
    n.onStarted(started(''), '', 0);
    expect(n.row()).toBeNull();
  });
  it('the second line is "Lv N+" then the kind when known', () => {
    expect(startedSubline({ levelMin: 12, kind: 'daily' })).toBe('Lv 12+  Daily');
    expect(startedSubline({ levelMin: 0, kind: 'once' })).toBe('Once');
    expect(startedSubline({ levelMin: 5, kind: 'unknown' })).toBe('Lv 5+');
    expect(startedSubline({ levelMin: 0, kind: 'unknown' })).toBe('');
  });
});

describe('saved choices, size and opacity', () => {
  it('parseQpUi reads defensively', () => {
    // A saved indicatorsOpen from the build that had the Indicators section is ignored (the section moved to the Pins window).
    expect(parseQpUi('{"closed":true,"collapsed":true,"indicatorsOpen":false,"stepsFor":"q"}')).toEqual({ closed: true, collapsed: true, stepsFor: 'q', heightRev: 0, tab: 'quest' });
    expect(parseQpUi('{"closed":"yes","stepsFor":7,"heightRev":"x"}')).toEqual({ closed: false, collapsed: false, stepsFor: '', heightRev: 0, tab: 'quest' });
    expect(parseQpUi('{"closed":true,"collapsed":false}')).toEqual({ closed: true, collapsed: false, stepsFor: '', heightRev: 0, tab: 'quest' }); // a choice the old tracker saved
    expect(parseQpUi('{"heightRev":1.9}')).toMatchObject({ heightRev: 1 });
    expect(parseQpUi('not json')).toEqual({ closed: false, collapsed: false, stepsFor: '', heightRev: 0, tab: 'quest' });
    expect(parseQpUi(null)).toEqual({ closed: false, collapsed: false, stepsFor: '', heightRev: 0, tab: 'quest' });
  });
  it('size: width 290..460 (default 340), height from 140, never past the screen', () => {
    expect(clampQpSize(100, 50, 1920, 1080)).toEqual({ w: 290, h: 140 });
    expect(clampQpSize(900, 5000, 1920, 1080)).toEqual({ w: 460, h: 1080 });
    expect(clampQpSize(340, 300, 1920, 1080)).toEqual({ w: 340, h: 300 });
    expect(clampQpSize(Number.NaN, Number.NaN, 1920, 1080)).toEqual({ w: 340, h: 140 });
    expect(clampQpSize(450, 200, 400, 600).w).toBe(400);
  });
  it('the background alpha comes from one function and is the floaty chat default (0.5 / 1.0) while the opacity options are absent', () => {
    expect(questsPinsBackgroundAlpha({}, false)).toBe(0.5);
    expect(questsPinsBackgroundAlpha({}, true)).toBe(1);
  });
  it('the legacy tracker position is dropped once per character and a size survives; a later position is the new window\'s own', () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
    saveFloatyWindowState(storage, 'A:Bob', QUEST_TRACKER_WINDOW_ID, { x: 900, y: 150, w: 400 });
    expect(withoutLegacyPosition({ x: 1, y: 2, w: 3, h: 4 })).toEqual({ w: 3, h: 4 });
    expect(dropLegacyTrackerPosition(storage, 'A:Bob')).toBe(true);
    expect(loadFloatyWindowStates(storage, 'A:Bob')[QUEST_TRACKER_WINDOW_ID]).toEqual({ w: 400 });
    saveFloatyWindowState(storage, 'A:Bob', QUEST_TRACKER_WINDOW_ID, { x: 10, y: 20, w: 340 });
    expect(dropLegacyTrackerPosition(storage, 'A:Bob')).toBe(false); // once only
    expect(loadFloatyWindowStates(storage, 'A:Bob')[QUEST_TRACKER_WINDOW_ID]).toEqual({ x: 10, y: 20, w: 340 });
    expect(dropLegacyTrackerPosition(storage, 'A:Other')).toBe(true); // another character: nothing stored, flag set
  });
});

describe('quest stamp count', () => {
  it('counts the steps that still earn a stamp, not done ones, hidden ones or ones without the flag', () => {
    const v = view({}, [
      step({ state: 'done', earnsStamp: true }), step({ state: 'current', earnsStamp: true }), step({ state: 'todo', earnsStamp: true }),
      step({ state: 'todo' }), step({ state: 'hidden', earnsStamp: true }),
    ]);
    expect(stampCount(v)).toBe(2);
    expect(stampCount(view({}, [step()]))).toBe(0);
  });
  it('words the tooltip in the singular and the plural', () => {
    expect(stampPillText(1)).toBe('1 quest stamp still to earn');
    expect(stampPillText(3)).toBe('3 quest stamps still to earn');
  });
});

describe('map coordinates in step text', () => {
  const coords = (t: string) => splitStepText(t).filter((p) => p.kind === 'coords');
  it('finds the pair with a comma, with a space, and with or without parentheses', () => {
    for (const t of ['Go to Hagra (48.2N, 88.5W).', 'Go to Hagra (48.2N 88.5W).', 'Go to Hagra 48.2N, 88.5W.', 'Go to Hagra 48.2N 88.5W']) {
      const c = coords(t);
      expect(c.length, t).toBe(1);
      expect(c[0]).toMatchObject({ ns: 48.2, ew: -88.5 });
    }
  });
  it('keeps the whole text: the parts joined give the original back, and parentheses go inside the link when paired', () => {
    const t = "Go north, then east, to Hagra's Holdfast (48.2N, 88.5W).";
    const parts = splitStepText(t);
    expect(parts.map((p) => p.text).join('')).toBe(t);
    expect(parts.find((p) => p.kind === 'coords')!.text).toBe('(48.2N, 88.5W)');
  });
  it('reads south and east signs, and two pairs in one step', () => {
    const c = coords('From 10.0S, 20.0E go to 30.5N 40.5W');
    expect(c.map((p) => [p.kind === 'coords' ? p.ns : 0, p.kind === 'coords' ? p.ew : 0])).toEqual([[-10, 20], [30.5, -40.5]]);
  });
  it('labels with the short place before the coordinates, else the coordinates', () => {
    const l = (t: string) => (coords(t)[0] as { label: string }).label;
    expect(l("Go north, then east, to Hagra's Holdfast (48.2N, 88.5W).")).toBe("Hagra's Holdfast");
    expect(l('48.2N, 88.5W')).toBe('48.2N, 88.5W');
    expect(l("Hagra's Holdfast (48.2N, 88.5W)")).toBe("Hagra's Holdfast");
    expect(l('at the Inn (12.3N, 4.5E)')).toBe('Inn');
    expect(l('Speak with Bob at the Inn (12.3N, 4.5E).')).toBe('Inn');
    expect(l('Travel across the whole continent and then keep on walking for a very long while (48.2N, 88.5W)')).toBe('48.2N, 88.5W');
  });
  it('falls back to the coordinates when the fragment before them is not a place name', () => {
    const labels = (t: string) => coords(t).map((p) => (p as { label: string }).label);
    expect(labels('Meet me at 48.2N, 88.5W')).toEqual(['48.2N, 88.5W']);
    expect(labels('Go to 0.5S, 0.5E')).toEqual(['0.5S, 0.5E']);
    expect(labels('From 10.0S, 20.0E go to 30.5N 40.5W')).toEqual(['10.0S, 20.0E', '30.5N 40.5W']);
    expect(labels('Go north to the tower, then east (48N, 88W)')).toEqual(['48N, 88W']);
    expect(labels('x(48.2N, 88.5W)y')).toEqual(['48.2N, 88.5W']);
  });
  it('leaves text with no coordinates, or half of a pair, as one plain part', () => {
    expect(splitStepText('Kill 10 drudges')).toEqual([{ kind: 'text', text: 'Kill 10 drudges' }]);
    expect(splitStepText('Head to 48.2N')).toEqual([{ kind: 'text', text: 'Head to 48.2N' }]);
  });
});
