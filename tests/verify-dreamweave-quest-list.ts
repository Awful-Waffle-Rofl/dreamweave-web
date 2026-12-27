/**
 * DreamWeave quest list (W3): the Quest List window's view model (tabs, groups, sort, search, level filter, track rules)
 * and the panel on a happy-dom document (group order, Show completed, Track, tabs and prefs, loading and paged fallback, resize).
 */
import { describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import type { LogEntry } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { buildLogView } from '../packages/renderer/src/dreamweave/quests/questLogPanelModel.js';
import {
  GROUP_LABELS, GROUP_ORDER, LIST_STALLED_TEXT, RewardBit, bitMask, buildListView, groupOf, isRepeatableEntry, parseListPrefs, pickFilteredRandom, remainingText, type ListOptions,
} from '../packages/renderer/src/dreamweave/quests/questListModel.js';
import { QUEST_LOG_ROOT_ID, QUEST_LIST_WAIT_MS, QuestLogPanel, type ListSource, type QuestLogPanelDeps } from '../packages/renderer/src/dreamweave/quests/QuestLogPanel.js';
import { SNAPPABLE_WINDOW_IDS } from '../packages/renderer/src/dreamweave/ui/snap/snapModel.js';
import { RANDOM_QUEST_TEXT } from '../packages/renderer/src/dreamweave/quests/randomQuestButton.js';

const SERVER_NOW = 2_000_000_000;

function e(over: Partial<LogEntry> = {}): LogEntry {
  return {
    primary: false, started: false, complete: false, cooldown: false, exclusive: false, eligible: true, tier: 1,
    levelMin: 0, levelMax: 0, availableAtUnix: 0, questId: 'q', title: 'Quest', kind: 'once', maxSolvesReached: false, ...over,
  };
}
const opts = (over: Partial<ListOptions> = {}): ListOptions => ({
  playerLevel: 50, serverNowUnix: SERVER_NOW, tab: 'permanent', hideAbove: false, showCompleted: true, search: '', ...over,
});
const ids = (v: ReturnType<typeof buildListView>): string[][] => v.groups.map((g) => g.rows.map((r) => r.questId));

describe('quest list model: grouping', () => {
  it('groupOf keeps the server groups', () => {
    expect(groupOf(e({ started: true }))).toBe('progress');
    expect(groupOf(e())).toBe('notStarted');
    expect(groupOf(e({ complete: true, kind: 'daily' }))).toBe('repeatable');
    expect(groupOf(e({ complete: true, kind: 'repeatable' }))).toBe('repeatable');
    expect(groupOf(e({ complete: true, kind: 'once' }))).toBe('complete');
    expect(groupOf(e({ complete: true, kind: 'repeatable', maxSolvesReached: true }))).toBe('complete');
    expect(groupOf(e({ started: true, complete: true, kind: 'once' }))).toBe('complete'); // complete wins over started
  });
  it('v1 shapes (kind unknown): a completed quest is Complete unless it carries a cooldown', () => {
    expect(groupOf(e({ kind: 'unknown', complete: true }))).toBe('complete');
    expect(groupOf(e({ kind: 'unknown', complete: true, cooldown: true }))).toBe('repeatable');
    expect(groupOf(e({ kind: 'unknown', complete: true, availableAtUnix: SERVER_NOW + 5 }))).toBe('repeatable');
    expect(groupOf(e({ kind: 'unknown', started: true }))).toBe('progress');
    expect(groupOf(e({ kind: 'unknown' }))).toBe('notStarted');
    const v = buildListView([e({ kind: 'unknown', complete: true, questId: 'done' })], opts({ showCompleted: false }));
    expect(v.groups).toEqual([]); // hidden by default
    expect(v.completedCount).toBe(1);
  });
  it('groups come in order with their labels and counts', () => {
    const list = [
      e({ questId: 'c', complete: true }), e({ questId: 'n' }), e({ questId: 'p', started: true }),
      e({ questId: 'wait', complete: true, kind: 'repeatable', cooldown: true, availableAtUnix: SERVER_NOW + 60 }),
      e({ questId: 'again', complete: true, kind: 'repeatable' }), e({ questId: 'rn', kind: 'repeatable' }),
      e({ questId: 'rp', kind: 'daily', started: true }), e({ questId: 'maxed', complete: true, kind: 'repeatable', maxSolvesReached: true }),
    ];
    const one = buildListView(list, opts());
    expect(one.groups.map((g) => [g.label, g.count])).toEqual([['In progress', 1], ['Not started', 1], ['Complete', 1]]);
    expect(ids(one)).toEqual([['p'], ['n'], ['c']]);
    const rep = buildListView(list, opts({ tab: 'daily' }));
    expect(rep.groups.map((g) => [g.label, g.count])).toEqual([['In progress', 1], ['Ready again', 1], ['Not started', 1], ['On cooldown', 1], ['Complete', 1]]);
    expect(ids(rep)).toEqual([['rp'], ['again'], ['rn'], ['wait'], ['maxed']]);
    expect(GROUP_ORDER.map((g) => GROUP_LABELS[g])).toEqual(['In progress', 'Ready again', 'Not started', 'On cooldown', 'Complete']);
    expect(rep.completedCount).toBe(1);
  });
  it('a row moves from On cooldown to Ready again at the exact second its cooldown ends', () => {
    const list = [e({ questId: 'r', complete: true, kind: 'repeatable', cooldown: true, availableAtUnix: SERVER_NOW + 100 })];
    const at = (now: number) => buildListView(list, opts({ tab: 'daily', serverNowUnix: now })).groups.map((g) => [g.id, g.rows[0].onCooldown, g.rows[0].canTrack]);
    expect(at(SERVER_NOW + 99)).toEqual([['onCooldown', true, false]]);
    expect(at(SERVER_NOW + 100)).toEqual([['readyAgain', false, true]]);
  });
  it('On cooldown lists the soonest back first and an unknown time last', () => {
    const cd = (questId: string, availableAtUnix: number, over: Partial<LogEntry> = {}) => e({ questId, title: questId, complete: true, kind: 'repeatable', cooldown: true, availableAtUnix, ...over });
    const v = buildListView([cd('a-unknown', 0), cd('b-late', SERVER_NOW + 500000), cd('c-soon', SERVER_NOW + 10), cd('d-mid', SERVER_NOW + 100, { levelMin: 9 }), cd('e-mid', SERVER_NOW + 100)], opts({ tab: 'daily' }));
    expect(ids(v)).toEqual([['c-soon', 'e-mid', 'd-mid', 'b-late', 'a-unknown']]);
  });
  it('the Complete group is hidden until Show completed, but still counted for the button', () => {
    const list = [e({ questId: 'c', complete: true }), e({ questId: 'n' })];
    const hidden = buildListView(list, opts({ showCompleted: false }));
    expect(ids(hidden)).toEqual([['n']]);
    expect(hidden.completedCount).toBe(1);
    expect(ids(buildListView(list, opts({ showCompleted: true })))).toEqual([['n'], ['c']]);
  });
});

describe('quest list model: tabs, search, level filter', () => {
  const list = [
    e({ questId: 'o', title: 'Old Once' }), e({ questId: 'd1', title: 'Daily One', kind: 'daily' }),
    e({ questId: 'd2', title: 'Daily Two', kind: 'daily', levelMin: 90 }), e({ questId: 'u', title: 'Unknown Kind', kind: 'unknown' }),
    e({ questId: 'r', title: 'Repeat Me', kind: 'repeatable' }),
  ];
  it('Repeatable holds daily and repeatable; once and a plain unknown are One-time; counts follow the split', () => {
    const p = buildListView(list, opts());
    expect([p.oneTimeCount, p.repeatableCount]).toEqual([2, 3]);
    expect(ids(p)).toEqual([['o', 'u']]); // by title: Old Once, Unknown Kind
    expect(ids(buildListView(list, opts({ tab: 'daily' })))).toEqual([['d1', 'r', 'd2']]); // d2 is levelMin 90
  });
  it('isRepeatableEntry for every kind; unknown only when the entry shows it repeats', () => {
    expect(isRepeatableEntry(e({ kind: 'daily' }))).toBe(true);
    expect(isRepeatableEntry(e({ kind: 'repeatable' }))).toBe(true);
    expect(isRepeatableEntry(e({ kind: 'once' }))).toBe(false);
    expect(isRepeatableEntry(e({ kind: 'once', cooldown: true, availableAtUnix: SERVER_NOW + 5 }))).toBe(false);
    expect(isRepeatableEntry(e({ kind: 'unknown' }))).toBe(false);
    expect(isRepeatableEntry(e({ kind: 'unknown', complete: true, started: true, group: 'complete' }))).toBe(false);
    expect(isRepeatableEntry(e({ kind: 'unknown', group: 'repeatable' }))).toBe(true);
    expect(isRepeatableEntry(e({ kind: 'unknown', cooldown: true }))).toBe(true);
    expect(isRepeatableEntry(e({ kind: 'unknown', availableAtUnix: 1 }))).toBe(true);
    const v = buildListView([e({ questId: 'plain', kind: 'unknown', complete: true }), e({ questId: 'cd', kind: 'unknown', complete: true, cooldown: true })], opts({ tab: 'daily' }));
    expect(ids(v)).toEqual([['cd']]);
    expect([v.oneTimeCount, v.repeatableCount]).toEqual([1, 1]);
  });
  it('a one-time quest never lands in the repeat groups, even if its group says repeatable', () => {
    const v = buildListView([e({ questId: 'x', complete: true, kind: 'once', group: 'repeatable' })], opts());
    expect(v.groups.map((g) => g.id)).toEqual(['complete']);
  });
  it('the Random pool is every row whose own canTrack is true, on both tabs', () => {
    const pool = [
      e({ questId: 'once' }), e({ questId: 'started', started: true }), e({ questId: 'daily-new', kind: 'daily' }),
      e({ questId: 'ready', kind: 'repeatable', complete: true }),
      e({ questId: 'elapsed', kind: 'repeatable', complete: true, cooldown: true, availableAtUnix: SERVER_NOW }),
      e({ questId: 'waiting', kind: 'repeatable', complete: true, cooldown: true, availableAtUnix: SERVER_NOW + 1 }),
      e({ questId: 'unknown-time', kind: 'daily', complete: true, cooldown: true }),
      e({ questId: 'maxed', kind: 'repeatable', complete: true, maxSolvesReached: true }), e({ questId: 'done', complete: true }),
      e({ questId: 'high', levelMin: 99 }), e({ questId: 'mine', primary: true }), e({ questId: 'v1', kind: 'unknown', complete: true, cooldown: true, availableAtUnix: SERVER_NOW - 1 }),
    ];
    const n = 100;
    const picked = new Set(Array.from({ length: n }, (_, i) => pickFilteredRandom(pool, opts({ showCompleted: false }), () => i / n)));
    expect([...picked].sort()).toEqual(['daily-new', 'elapsed', 'once', 'ready', 'started', 'v1']);
  });
  it('search is a case-insensitive title substring and narrows both tabs counts', () => {
    const v = buildListView(list, opts({ search: ' DAILY ' }));
    expect([v.oneTimeCount, v.repeatableCount]).toEqual([0, 2]);
    const v2 = buildListView(list, opts({ search: 'e' })); // Old Once, Daily One, Repeat Me
    expect([v2.oneTimeCount, v2.repeatableCount]).toEqual([1, 2]);
  });
  it('Hide above my level removes above-level quests and their counts; off keeps them dimmed with a red pill', () => {
    const on = buildListView(list, opts({ hideAbove: true, tab: 'daily' }));
    expect(ids(on)).toEqual([['d1', 'r']]);
    expect(on.repeatableCount).toBe(2);
    const off = buildListView(list, opts({ tab: 'daily' }));
    const row = off.groups[0].rows.find((r) => r.questId === 'd2')!;
    expect(row).toMatchObject({ dim: true, pillRed: true, pillText: 'Lv 90+', subText: 'Requires level 90', canTrack: false });
    expect(off.groups[0].rows.find((r) => r.questId === 'd1')).toMatchObject({ dim: false, pillText: null, pillRed: false });
  });
  it('an unknown player level (0) treats nothing as above level', () => {
    const v = buildListView([e({ levelMin: 90 })], opts({ playerLevel: 0 }));
    expect(v.groups[0].rows[0]).toMatchObject({ dim: false, canTrack: true });
  });
});

describe('quest list model: sort', () => {
  it('primary first, then eligible, then levelMin ascending, then title', () => {
    const v = buildListView([
      e({ questId: 'e', title: 'Zed', levelMin: 5 }), e({ questId: 'b', title: 'Bee', levelMin: 5 }), e({ questId: 'lo', title: 'Low', levelMin: 2 }),
      e({ questId: 'x', title: 'Aaa', eligible: false, levelMin: 1 }), e({ questId: 'pri', title: 'Primary', primary: true, levelMin: 40 }),
    ], opts());
    expect(ids(v)).toEqual([['pri', 'lo', 'b', 'e', 'x']]);
  });
  it('the tracker id overrides the entries own primary flag', () => {
    const list = [e({ questId: 'a', title: 'A', primary: true }), e({ questId: 'b', title: 'B' })];
    expect(ids(buildListView(list, { ...opts(), trackedId: 'b' }))).toEqual([['b', 'a']]);
    expect(ids(buildListView(list, { ...opts(), trackedId: '' }))).toEqual([['a', 'b']]);
    expect(buildListView(list, { ...opts(), trackedId: 'b' }).groups[0].rows[0]).toMatchObject({ tracked: true, canTrack: false });
  });
});

describe('quest list model: sub-line and Track rules', () => {
  const row = (over: Partial<LogEntry>, o: Partial<ListOptions> = {}) =>
    buildListView([e(over)], opts({ tab: isRepeatableEntry(e(over)) ? 'daily' : 'permanent', ...o })).groups[0].rows[0];
  it('sub-line: Ready to start, Requires level, Completed', () => {
    expect(row({}).subText).toBe('Ready to start');
    expect(row({ levelMin: 60 }).subText).toBe('Requires level 60');
    expect(row({ complete: true, kind: 'once' }).subText).toBe('Completed');
  });
  it('cooldown text: days and hours from a day up, else hours and minutes, from the server clock', () => {
    expect(remainingText(2 * 86400 + 3 * 3600 + 120)).toBe('2d 3h');
    expect(remainingText(5 * 3600 + 7 * 60)).toBe('5h 7m');
    expect(remainingText(30)).toBe('0h 1m');
    expect(row({ cooldown: true, availableAtUnix: SERVER_NOW + 3 * 3600 + 5 * 60 }).subText).toBe('Available again in 3h 5m');
    expect(row({ cooldown: true, availableAtUnix: SERVER_NOW + 86400 + 7200 }).subText).toBe('Available again in 1d 2h');
    expect(row({ cooldown: true, availableAtUnix: 0 }).subText).toBe('On cooldown');
  });
  it('a cooldown that has passed is no cooldown: the quest can be tracked again', () => {
    expect(row({ cooldown: true, availableAtUnix: SERVER_NOW - 10 })).toMatchObject({ onCooldown: false, canTrack: true });
  });
  it('Track button: not on Complete rows, cooldown rows, above-level rows or the tracked quest', () => {
    expect(row({}).canTrack).toBe(true);
    expect(row({ started: true }).canTrack).toBe(true);
    expect(row({ complete: true, kind: 'repeatable' }).canTrack).toBe(true); // repeatable and off cooldown
    expect(row({ complete: true, kind: 'once' }).canTrack).toBe(false);
    expect(row({ complete: true, kind: 'repeatable', maxSolvesReached: true }).canTrack).toBe(false);
    expect(row({ complete: true, kind: 'repeatable', cooldown: true, availableAtUnix: SERVER_NOW + 100 }).canTrack).toBe(false);
    expect(row({ levelMin: 51 }).canTrack).toBe(false);
    expect(row({ primary: true }).canTrack).toBe(false);
  });
  it('Exclusive chip flag and Lv pill', () => {
    expect(row({ exclusive: true })).toMatchObject({ exclusive: true, pillText: null });
    expect(row({ levelMin: 12 })).toMatchObject({ pillText: 'Lv 12+', pillRed: false });
  });
});

describe('quest list prefs', () => {
  it('parse defensively', () => {
    expect(parseListPrefs('{"tab":"daily","hideAbove":true}')).toEqual({ tab: 'daily', hideAbove: true, hideLocked: false, rewardMask: 0 });
    expect(parseListPrefs('{"tab":"x","hideAbove":"y"}')).toEqual({ tab: 'permanent', hideAbove: false, hideLocked: false, rewardMask: 0 });
    expect(parseListPrefs('nope')).toEqual({ tab: 'permanent', hideAbove: false, hideLocked: false, rewardMask: 0 });
    expect(parseListPrefs(null)).toEqual({ tab: 'permanent', hideAbove: false, hideLocked: false, rewardMask: 0 });
  });
});

describe('snap framework', () => {
  it('lists the Quest List window as snappable', () => { expect(SNAPPABLE_WINDOW_IDS).toContain(22); });
});

describe('QuestLogPanel as the Quest List (DOM)', () => {
  async function make(over: Partial<QuestLogPanelDeps> = {}) {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    const log = { pages: [] as number[], tracked: [] as string[], lists: 0, randoms: 0, prefs: [] as unknown[], sizes: [] as unknown[], resizes: [] as unknown[] };
    let level = 50;
    const panel = new QuestLogPanel(doc, doc.body, {
      randomFiltered: () => false, supportsRandomFiltered: () => false,
      requestPage: (p) => { log.pages.push(p); return true; }, track: (id) => log.tracked.push(id), random: () => { log.randoms++; },
      requestList: () => { log.lists++; return true; }, playerLevel: () => level,
      loadPosition: () => null, savePosition: () => {}, isDisabled: () => false,
      savePrefs: (p) => log.prefs.push(p), saveSize: (s) => log.sizes.push(s),
      adjustResize: (r) => { log.resizes.push(r); return r; }, ...over,
    });
    const root = () => doc.getElementById(QUEST_LOG_ROOT_ID)!;
    const src = (entries: LogEntry[], trackedId?: string): (() => ListSource | null) => () => ({ entries, serverNowUnix: SERVER_NOW, trackedId });
    const none = () => buildLogView(null, 0);
    return { win, doc, panel, log, root, src, none, setLevel: (n: number) => { level = n; } };
  }
  const click = (el: Element | null | undefined) => (el as HTMLElement).click();
  const btn = (root: HTMLElement, label: string) => [...root.querySelectorAll('button')].find((b) => (b.textContent || b.title) === label);
  const list = [
    e({ questId: 'c', title: 'Done One', complete: true }), e({ questId: 'n', title: 'Fresh', levelMin: 10 }), e({ questId: 'p', title: 'Going', started: true }),
    e({ questId: 'd', title: 'Daily Dig', kind: 'daily' }), e({ questId: 'hi', title: 'Too High', levelMin: 99, exclusive: true }),
  ];

  it('opening asks for the whole log, titles the window Quest List and shows Loading quests...', async () => {
    const { panel, log, root, none } = await make();
    panel.open();
    expect(log.lists).toBe(1);
    expect(log.pages).toEqual([]);
    expect(root().getAttribute('aria-label')).toBe('Quest List');
    expect(root().querySelector('.dwql-title-text')!.textContent).toBe('Quest List');
    expect(root().textContent).toContain('Loading quests...');
    panel.update(0, 1, none, false, () => null);
    expect(root().textContent).toContain('Loading quests...');
  });
  it('renders the header level, tab counts, groups in order and the Show completed button', async () => {
    const { panel, root, src, none } = await make();
    panel.open();
    panel.update(0, 1, none, false, src(list));
    const r = root();
    expect(r.querySelector('.dwql-level-head')!.textContent).toBe('Level 50');
    expect([...r.querySelectorAll('.dwql-tab')].map((t) => t.textContent)).toEqual(['One-time  4', 'Repeatable  1']);
    expect([...r.querySelectorAll('.dwql-group')].map((g) => g.textContent)).toEqual(['In progress  1', 'Not started  2']);
    expect([...r.querySelectorAll('.dwql-row')].map((x) => (x as HTMLElement).dataset.questId)).toEqual(['p', 'n', 'hi']);
    expect(btn(r, 'Show completed (1)')).toBeTruthy();
  });
  it('Show completed toggles the Complete group and the button label', async () => {
    const { panel, root, src, none } = await make();
    panel.open();
    panel.update(0, 1, none, false, src(list));
    click(btn(root(), 'Show completed (1)'));
    expect([...root().querySelectorAll('.dwql-group')].map((g) => g.textContent)).toEqual(['In progress  1', 'Not started  2', 'Complete  1']);
    expect(root().querySelector('[data-quest-id="c"]')).toBeTruthy();
    expect(root().querySelector('[data-quest-id="c"] button')).toBeNull(); // no Track on a Complete row
    click(btn(root(), 'Hide completed'));
    expect(root().querySelector('[data-quest-id="c"]')).toBeNull();
    expect(btn(root(), 'Show completed (1)')).toBeTruthy();
  });
  it('Track sends the id; the tracked row shows Tracking text and a gold name; above-level rows are dimmed with no button', async () => {
    const { panel, log, root, src, none } = await make();
    panel.open();
    panel.update(0, 1, none, false, src(list, 'p'));
    const r = root();
    expect(r.querySelector('[data-quest-id="p"] .dwql-tracking')!.textContent).toBe('Tracking');
    expect(r.querySelector('[data-quest-id="p"] .dwql-name')!.className).toContain('dwql-tracked');
    expect(r.querySelector('[data-quest-id="p"] button')).toBeNull();
    const hi = r.querySelector('[data-quest-id="hi"]')!;
    expect(hi.className).toContain('dwql-dim');
    expect(hi.querySelector('button')).toBeNull();
    expect(hi.querySelector('.dwql-chip')!.textContent).toBe('Exclusive');
    expect(hi.querySelector('.dwql-pill.dwql-red')!.textContent).toBe('Lv 99+');
    click(r.querySelector('[data-quest-id="n"] button'));
    expect(log.tracked).toEqual(['n']);
    expect(log.pages).toEqual([]);
  });
  it('tabs: Repeatable shows repeatable quests and the choice is saved; a saved tab is restored on open', async () => {
    const { panel, log, root, src, none } = await make();
    panel.open();
    panel.update(0, 1, none, false, src(list));
    click(root().querySelector('.dwql-tab[data-tab="daily"]'));
    expect([...root().querySelectorAll('.dwql-row')].map((x) => (x as HTMLElement).dataset.questId)).toEqual(['d']);
    expect(log.prefs.at(-1)).toEqual({ tab: 'daily', hideAbove: false, hideLocked: false, rewardMask: 0 });
    const again = await make({ loadPrefs: () => ({ tab: 'daily', hideAbove: true, hideLocked: false, rewardMask: 0 }) });
    again.panel.open();
    again.panel.update(0, 1, again.none, false, again.src(list));
    expect(again.root().querySelector('.dwql-tab.dwql-on')!.textContent).toBe('Repeatable  1');
    expect((again.root().querySelector('input[type=checkbox]') as HTMLInputElement).checked).toBe(true);
  });
  it('Hide above my level removes the row and is saved; search filters by title and keeps the input node', async () => {
    const { panel, log, root, src, none } = await make();
    panel.open();
    panel.update(0, 1, none, false, src(list));
    const box = root().querySelector('input[type=checkbox]') as HTMLInputElement;
    box.checked = true;
    box.dispatchEvent(new (root().ownerDocument.defaultView as Window & typeof globalThis).Event('change'));
    expect(root().querySelector('[data-quest-id="hi"]')).toBeNull();
    expect(log.prefs.at(-1)).toEqual({ tab: 'permanent', hideAbove: true, hideLocked: false, rewardMask: 0 });
    const search = root().querySelector('.dwql-search') as HTMLInputElement;
    search.value = 'FRE';
    search.dispatchEvent(new (root().ownerDocument.defaultView as Window & typeof globalThis).Event('input'));
    search.dispatchEvent(new (root().ownerDocument.defaultView as Window & typeof globalThis).KeyboardEvent('keydown', { key: 'Enter' })); // typing is debounced; Enter applies at once
    expect([...root().querySelectorAll('.dwql-row')].map((x) => (x as HTMLElement).dataset.questId)).toEqual(['n']);
    expect(root().querySelector('.dwql-search')).toBe(search); // typing never rebuilds the box
    expect(root().querySelector('.dwql-tab')!.textContent).toBe('One-time  1');
  });
  it('saved prefs from before the rename open the same side', async () => {
    for (const [tab, label] of [['daily', 'Repeatable  1'], ['permanent', 'One-time  4']] as const) {
      const t = await make({ loadPrefs: () => parseListPrefs(JSON.stringify({ tab, hideAbove: false })) });
      t.panel.open();
      t.panel.update(0, 1, t.none, false, t.src(list));
      expect(t.root().querySelector('.dwql-tab.dwql-on')!.textContent).toBe(label);
    }
  });
  it('a row on the Repeatable tab moves to Ready again when the per-second redraw passes the end of its cooldown', async () => {
    const { panel, root, none } = await make({ loadPrefs: () => ({ tab: 'daily', hideAbove: false, hideLocked: false, rewardMask: 0 }) });
    panel.open();
    const entries = [e({ questId: 'r', complete: true, kind: 'repeatable', cooldown: true, availableAtUnix: SERVER_NOW + 1 })];
    let now = SERVER_NOW;
    const source = () => ({ entries, serverNowUnix: now });
    const heads = () => [...root().querySelectorAll('.dwql-group')].map((g) => g.textContent);
    panel.update(0, 1, none, false, source);
    expect(heads()).toEqual(['On cooldown  1']);
    now = SERVER_NOW + 1;
    panel.update(1000, 1, none, false, source); // same store revision
    expect(heads()).toEqual(['Ready again  1']);
  });
  it('filtered Random uses the current server clock even when the open tab had nothing to redraw', async () => {
    const mask = bitMask(RewardBit.Ring);
    const said: string[] = [];
    const t = await make({ loadPrefs: () => ({ tab: 'permanent', hideAbove: false, hideLocked: false, rewardMask: mask }), say: (s) => said.push(s), rng: () => 0 });
    t.panel.open();
    const entries = [e({ questId: 'r', complete: true, kind: 'repeatable', cooldown: true, availableAtUnix: SERVER_NOW + 10, categories: mask })];
    let now = SERVER_NOW;
    const source = () => ({ entries, serverNowUnix: now });
    t.panel.update(0, 1, t.none, false, source);
    now = SERVER_NOW + 10;
    t.panel.update(5000, 1, t.none, false, source); // same store revision, no cooling row on this tab
    click(btn(t.root(), RANDOM_QUEST_TEXT));
    expect(said).toEqual([]);
    expect(t.log.tracked).toEqual(['r']);
  });
  it('server text reaches the DOM only as text', async () => {
    const { panel, root, src, none } = await make();
    panel.open();
    panel.update(0, 1, none, false, src([e({ questId: 'x', title: '<img src=x>' })]));
    expect(root().querySelector('img')).toBeNull();
    expect(root().querySelector('.dwql-name')!.textContent).toBe('<img src=x>');
  });
  it('Random is the existing op 3 request', async () => {
    const { panel, log, root, src, none } = await make();
    panel.open();
    panel.update(0, 1, none, false, src(list));
    click(btn(root(), RANDOM_QUEST_TEXT));
    expect(log.randoms).toBe(1);
  });
  it('Random is a die with a tooltip and an accessible name, and it picks, in all three views', async () => {
    const { panel, log, root, src, none } = await make();
    const die = (): void => {
      const dice = [...root().querySelectorAll('button')].filter((b) => b.querySelector('svg'));
      expect(dice.map((b) => [b.title, b.getAttribute('aria-label'), b.textContent])).toEqual([['Pick a random quest', 'Pick a random quest', '']]);
      expect(dice[0]!.querySelectorAll('circle')).toHaveLength(6); // three faces: 1, 2 and 3
      expect(dice[0]!.nextElementSibling).toBeNull(); // the last control on the right
      expect(dice[0]!.previousElementSibling).not.toBeNull(); // alone in its row it would sit on the left
      click(dice[0]);
    };
    panel.open();
    panel.update(0, 1, none, false, () => null); // still loading
    expect(root().textContent).toContain('Loading quests');
    die();
    const paged = () => buildLogView({ page: 0, pages: 2, entries: [e({ questId: 'pg', title: 'Paged' })], serverNowUnix: SERVER_NOW, skewSec: 0 }, SERVER_NOW * 1000);
    panel.update(QUEST_LIST_WAIT_MS, 1, paged, false, () => null);
    expect(btn(root(), 'Next')).toBeDefined();
    die();
    panel.update(QUEST_LIST_WAIT_MS + 1000, 2, none, false, src(list));
    expect(root().textContent).toContain('Fresh');
    die();
    expect(log.randoms).toBe(3);
  });
  it('a level change redraws the header without a store change', async () => {
    const { panel, root, src, none, setLevel } = await make();
    panel.open();
    panel.update(0, 1, none, false, src(list));
    setLevel(98);
    panel.update(10, 1, none, false, src(list));
    expect(root().querySelector('.dwql-level-head')!.textContent).toBe('Level 98');
    expect(root().querySelector('[data-quest-id="hi"] .dwql-red')).toBeTruthy(); // still above 99
    setLevel(99);
    panel.update(20, 1, none, false, src(list));
    expect(root().querySelector('[data-quest-id="hi"] .dwql-red')).toBeNull();
  });
  it('v1 fallback: the paged view appears only if the whole log never arrives within the wait', async () => {
    const { panel, root } = await make();
    panel.open();
    const paged = () => buildLogView({ page: 0, pages: 2, entries: [e({ questId: 'pg', title: 'Paged One' })], serverNowUnix: SERVER_NOW, skewSec: 0 }, SERVER_NOW * 1000);
    panel.update(0, 1, paged, false, () => null);
    expect(root().textContent).toContain('Loading quests...');
    panel.update(QUEST_LIST_WAIT_MS, 1, paged, false, () => null);
    expect(root().textContent).toContain('Paged One');
    expect(btn(root(), 'Next')).toBeTruthy();
  });
  it('a dropped whole-log request is retried each second', async () => {
    let accept = false;
    let sent = 0;
    const { panel, root, none } = await make({ requestList: () => { sent++; return accept; } });
    panel.open();
    panel.update(0, 1, none, false, () => null);
    expect(root().textContent).toContain('The server is busy');
    panel.update(1000, 1, none, false, () => null);
    expect(sent).toBe(2);
    accept = true;
    panel.update(2000, 1, none, false, () => null);
    expect(sent).toBe(3);
    panel.update(4000, 1, none, false, () => null);
    expect(sent).toBe(3);
  });
  it('stalled with no whole log: shows the busy line and a Retry button that asks again; clearing it returns to loading', async () => {
    const { panel, log, root, none } = await make();
    panel.open();
    panel.update(0, 1, none, false, () => null, false);
    expect(root().textContent).toContain('Loading quests...');
    panel.update(10, 2, none, false, () => null, true);
    expect(root().textContent).toContain(LIST_STALLED_TEXT);
    expect(root().textContent).not.toContain('Loading quests...');
    expect(log.lists).toBe(1);
    click(btn(root(), 'Retry'));
    expect(log.lists).toBe(2);
    panel.update(20, 3, none, false, () => null, false);
    expect(root().textContent).toContain('Loading quests...');
    expect(btn(root(), 'Retry')).toBeUndefined();
  });
  it('a walk that gave up before any page keeps the stalled line and Retry past the wait (no endless Loading)', async () => {
    const { panel, log, root, none } = await make();
    panel.open();
    panel.update(0, 1, none, false, () => null, true);
    panel.update(QUEST_LIST_WAIT_MS + 100, 1, none, false, () => null, true);
    expect(root().textContent).toContain(LIST_STALLED_TEXT);
    click(btn(root(), 'Retry'));
    expect(log.lists).toBe(2);
  });
  it('stalled with a page already held: the paged view still takes over after the wait', async () => {
    const { panel, root } = await make();
    panel.open();
    const paged = () => buildLogView({ page: 0, pages: 2, entries: [e({ questId: 'pg', title: 'Paged One' })], serverNowUnix: SERVER_NOW, skewSec: 0 }, SERVER_NOW * 1000);
    panel.update(0, 1, paged, false, () => null, true);
    panel.update(QUEST_LIST_WAIT_MS, 1, paged, false, () => null, true);
    expect(root().textContent).toContain('Paged One');
  });
  it('after the wait, an idle loading window is not rebuilt or re-measured every frame', async () => {
    const { panel, none } = await make();
    panel.open();
    let builds = 0;
    const counted = () => { builds++; return none(); };
    panel.update(0, 1, counted, false, () => null);
    panel.update(QUEST_LIST_WAIT_MS, 1, counted, false, () => null); // the one redraw when the wait runs out
    const after = builds;
    for (let t = 1; t <= 50; t++) panel.update(QUEST_LIST_WAIT_MS + t * 16, 1, counted, false, () => null);
    expect(builds).toBe(after);
  });
  it('resize: dragging the grip goes through adjustResize, applies the rect and saves the size', async () => {
    const { win, panel, log, root, src, none } = await make();
    panel.open();
    panel.update(0, 1, none, false, src(list));
    const grip = root().querySelector('.dwql-grip') as HTMLElement;
    const W = win as unknown as Window & typeof globalThis;
    grip.dispatchEvent(Object.assign(new W.Event('mousedown', { bubbles: true, cancelable: true }), { clientX: 100, clientY: 100 }));
    W.dispatchEvent(Object.assign(new W.Event('mousemove'), { clientX: 190, clientY: 160 }));
    expect(log.resizes.length).toBe(1);
    const at = log.resizes[0] as { w: number; h: number };
    expect(root().style.width).toBe(`${at.w}px`);
    expect(root().style.height).toBe(`${at.h}px`);
    expect(root().className).toContain('dwql-sized');
    W.dispatchEvent(new W.Event('mouseup'));
    expect(log.sizes).toEqual([{ w: at.w, h: at.h }]);
  });
  it('a saved size is applied on open', async () => {
    const { panel, root } = await make({ loadSize: () => ({ w: 420, h: 500 }) });
    panel.open();
    expect(root().style.width).toBe('420px');
    expect(root().style.height).toBe('500px');
  });
  it('endSession forgets the previous character\'s list', async () => {
    const { panel, root, src, none } = await make();
    panel.open();
    panel.update(0, 1, none, false, src([e({ title: 'Old character quest' })]));
    panel.endSession();
    panel.open();
    expect(root().textContent).not.toContain('Old character quest');
    expect(root().textContent).toContain('Loading quests...');
  });
});

describe('quest list model: recommended level', () => {
  const row = (over: Partial<LogEntry>) => buildListView([e(over)], opts()).groups[0]!.rows[0]!;
  it('reads Rec N, a range only when the top is above the low end, and null without a recommended level', () => {
    expect(row({ levelRec: 80 }).recText).toBe('Rec 80');
    expect(row({ levelRec: 80, levelRecMax: 0 }).recText).toBe('Rec 80');
    expect(row({ levelRec: 20, levelRecMax: 80 }).recText).toBe('Rec 20-80');
    expect(row({ levelRec: 80, levelRecMax: 80 }).recText).toBe('Rec 80');
    expect(row({ levelRec: 80, levelRecMax: 20 }).recText).toBe('Rec 80');
    expect(row({ levelRec: 0, levelRecMax: 80 }).recText).toBeNull();
    expect(row({}).recText).toBeNull(); // v1 and v2 entries have neither field
  });
  it('does not depend on the minimum level, and leaves the minimum pill and its colour as they were', () => {
    expect(row({ levelRec: 80 })).toMatchObject({ pillText: null, recText: 'Rec 80', pillRed: false });
    expect(row({ levelMin: 90, levelRec: 100 })).toMatchObject({ pillText: 'Lv 90+', recText: 'Rec 100', pillRed: true });
  });
});

describe('quest list panel: the level pills (DOM)', () => {
  async function draw(entries: LogEntry[]) {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    const panel = new QuestLogPanel(doc, doc.body, {
      randomFiltered: () => false, supportsRandomFiltered: () => false,
      requestPage: () => true, track: () => {}, random: () => {}, requestList: () => true, playerLevel: () => 50,
      loadPosition: () => null, savePosition: () => {}, isDisabled: () => false,
    });
    panel.open();
    panel.update(0, 1, () => buildLogView(null, 0), false, () => ({ entries, serverNowUnix: SERVER_NOW }));
    const row = (id: string) => doc.querySelector(`[data-quest-id="${id}"]`) as HTMLElement;
    const pills = (id: string) => [...row(id).querySelectorAll<HTMLElement>('.dwql-pill')].map((x) => [x.textContent, x.title]);
    return { panel, row, pills };
  }
  const list = [
    e({ questId: 'both', title: 'Both', levelMin: 90, levelRec: 100, levelRecMax: 120 }), e({ questId: 'min', title: 'Min', levelMin: 12 }),
    e({ questId: 'rec', title: 'Rec', levelRec: 80 }), e({ questId: 'none', title: 'None' }),
  ];
  it('stacks both pills in one column, minimum first, with tooltips; the recommended one is never red', async () => {
    const { row, pills } = await draw(list);
    expect(pills('both')).toEqual([['Lv 90+', 'Minimum level'], ['Rec 100-120', 'Recommended level']]);
    const column = row('both').querySelector('.dwql-pills')!;
    expect(column.parentElement).toBe(row('both'));
    expect([...column.children].map((x) => x.className)).toEqual(['dwql-pill dwql-red', 'dwql-pill']);
    expect(column.previousElementSibling!.className).toBe('dwql-info');
  });
  it('draws a single pill in the row itself, and nothing when there is none', async () => {
    const { row, pills } = await draw(list);
    expect(pills('min')).toEqual([['Lv 12+', 'Minimum level']]);
    expect(pills('rec')).toEqual([['Rec 80', 'Recommended level']]);
    for (const id of ['min', 'rec']) {
      expect(row(id).querySelector('.dwql-pills')).toBeNull();
      expect(row(id).querySelector('.dwql-pill')!.parentElement).toBe(row(id));
    }
    expect(pills('none')).toEqual([]);
    expect(row('none').querySelector('.dwql-pills')).toBeNull();
  });
  it('a recommended level that arrives later rebuilds the cached row', async () => {
    const { panel, pills } = await draw([e({ questId: 'late', levelRec: 0 })]);
    expect(pills('late')).toEqual([]);
    panel.update(1000, 2, () => buildLogView(null, 0), false, () => ({ entries: [e({ questId: 'late', levelRec: 40 })], serverNowUnix: SERVER_NOW }));
    expect(pills('late')).toEqual([['Rec 40', 'Recommended level']]);
  });
});
