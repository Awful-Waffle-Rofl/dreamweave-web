/**
 * DreamWeave Quest List: one list, the six folding sections, time left on cooldown rows, filter pills, Order by, and the v11 completion time and amounts.
 */
import { describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import {
  OP_AMOUNTS, OP_STATUS, QUEST_TRACKER_UPDATE, buildHashRequest, parseQuestTrackerUpdate, type CatalogEntry, type LogEntry, type QuestAmounts, type QuestTrackerAmounts,
  type QuestTrackerCatalogChunk, type QuestTrackerStatus, type StatusRecord,
} from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { QuestCatalogClient, catalogHashOf, mergeCatalogStatus, webCryptoDigest } from '../packages/renderer/src/dreamweave/quests/questCatalog.js';
import { createMemoryCatalogCache } from '../packages/renderer/src/dreamweave/quests/questCatalogCache.js';
import { QuestTrackerFeed } from '../packages/renderer/src/dreamweave/quests/questTrackerFeed.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { buildLogView } from '../packages/renderer/src/dreamweave/quests/questLogPanelModel.js';
import {
  DEFAULT_FOLDS, DEFAULT_LIST_PREFS, GROUP_ORDER, SECTION_LOOKS, LIST_EMPTY_TEXT, RewardBit, amountText, bitMask, buildListView, hiddenMatchesText, parseListPrefs, pickFilteredRandom, readyAtText,
  sectionFolded, serializeListPrefs, type ListOptions, type ListOrder, type ListPrefs,
} from '../packages/renderer/src/dreamweave/quests/questListModel.js';
import { LIST_PAGE_ROWS, QUEST_LOG_ROOT_ID, QuestLogPanel } from '../packages/renderer/src/dreamweave/quests/QuestLogPanel.js';

const NOW = 2_000_000_000;

function e(over: Partial<LogEntry> = {}): LogEntry {
  return {
    primary: false, started: false, complete: false, cooldown: false, exclusive: false, eligible: true, tier: 1,
    levelMin: 0, levelMax: 0, availableAtUnix: 0, questId: 'q', title: over.questId ?? 'q', kind: 'once', maxSolvesReached: false, ...over,
  };
}
const cooling = (questId: string, left: number, over: Partial<LogEntry> = {}): LogEntry =>
  e({ questId, complete: true, kind: 'repeatable', cooldown: true, availableAtUnix: left > 0 ? NOW + left : 0, ...over });
const ready = (questId: string, completedAtUnix?: number, over: Partial<LogEntry> = {}): LogEntry =>
  e({ questId, complete: true, kind: 'repeatable', ...(completedAtUnix === undefined ? {} : { completedAtUnix }), ...over });
const done = (questId: string, over: Partial<LogEntry> = {}): LogEntry => e({ questId, complete: true, ...over });
const opts = (over: Partial<ListOptions> = {}): ListOptions => ({ playerLevel: 50, serverNowUnix: NOW, search: '', ...over });
const amounts = (over: Partial<QuestAmounts> = {}): QuestAmounts => ({ xp: 0, luminance: 0, noteValue: 0, stamps: 0, xpUpTo: false, luminanceUpTo: false, notesUpTo: false, ...over });
const prefsWith = (over: Partial<ListPrefs> = {}): string => serializeListPrefs({ ...DEFAULT_LIST_PREFS, ...over });
const allOpen = { ...DEFAULT_FOLDS, complete: false, unavailable: false };
const rowsOf = (v: ReturnType<typeof buildListView>, id: string) => v.groups.find((g) => g.id === id)?.rows.map((r) => r.questId) ?? [];

async function mount(entries: LogEntry[], saved: string | null = null, trackedId?: string, v11 = true) {
  const win = await loadDomWindow();
  const doc: Document = win.document;
  const state = { entries, now: NOW, stored: saved, saves: 0, level: 50, wants: [] as Array<[boolean, number]>, dice: [] as Array<[string, number]> };
  const panel = new QuestLogPanel(doc, doc.body, {
    randomFiltered: (search, mask) => { state.dice.push([search, mask]); return true; }, supportsRandomFiltered: () => true,
    requestPage: () => true, track: () => {}, random: () => {}, requestList: () => true, playerLevel: () => state.level,
    supportsAmounts: () => v11, wantAmounts: (wanted, level) => state.wants.push([wanted, level]),
    loadPosition: () => null, savePosition: () => {}, isDisabled: () => false,
    loadPrefs: () => parseListPrefs(state.stored),
    savePrefs: (p: ListPrefs) => { state.saves++; state.stored = serializeListPrefs(p); },
  });
  let ms = 0;
  let rev = 1;
  const update = (): void => panel.update((ms += 1000), rev++, () => buildLogView(null, 0), false, () => ({ entries: state.entries, serverNowUnix: state.now, trackedId }));
  const open = (): void => { panel.open(); update(); };
  open();
  const root = (): HTMLElement => doc.getElementById(QUEST_LOG_ROOT_ID)!;
  const body = (): HTMLElement => root().querySelector('.dwql-body')!;
  const ids = (): string[] => [...root().querySelectorAll<HTMLElement>('.dwql-row')].map((r) => r.dataset.questId!);
  const row = (id: string): HTMLElement | undefined => [...root().querySelectorAll<HTMLElement>('.dwql-row')].find((r) => r.dataset.questId === id);
  const head = (id: string): HTMLButtonElement => root().querySelector<HTMLButtonElement>(`[data-fold="${id}"]`)!;
  const isOpen = (id: string): boolean => head(id).getAttribute('aria-expanded') === 'true';
  const type = (text: string): void => {
    const box = root().querySelector<HTMLInputElement>('.dwql-search')!;
    box.value = text;
    box.dispatchEvent(new (win as Window & typeof globalThis).Event('input'));
    box.dispatchEvent(new (win as Window & typeof globalThis).KeyboardEvent('keydown', { key: 'Enter' }));
  };
  const funnel = (): HTMLButtonElement => root().querySelector<HTMLButtonElement>('.dwql-funnel')!;
  const chip = (attr: string): HTMLButtonElement => root().querySelector<HTMLButtonElement>(`.dwql-pop [data-${attr}]`)!;
  const pills = (): string[] => [...root().querySelectorAll('.dwql-fpill')].map((p) => p.textContent!);
  const order = (): HTMLSelectElement => root().querySelector<HTMLSelectElement>('.dwql-order select')!;
  const pick = (value: ListOrder): void => { order().value = value; order().dispatchEvent(new (win as Window & typeof globalThis).Event('change')); };
  return { win, doc, panel, state, update, open, root, body, ids, row, head, isOpen, type, funnel, chip, pills, order, pick };
}

describe('sections', () => {
  const blocked = [e({ questId: 'high', levelMin: 99 }), e({ questId: 'lock', locked: true }), e({ questId: 'oos', outOfSeason: true }), e({ questId: 'free' })];

  it('each of the three reasons puts a Not started row in Not available yet, with its text, dimmed and without Track', () => {
    for (const [entry, text] of [
      [e({ questId: 'high', levelMin: 99 }), 'Requires level 99'], [e({ questId: 'lock', locked: true }), 'Locked'],
      [e({ questId: 'oos', outOfSeason: true, season: {} }), 'Out of season - not scheduled'],
    ] as const) {
      const v = buildListView([entry, e({ questId: 'free' })], opts());
      expect(v.groups.map((g) => [g.id, g.rows.map((r) => r.questId)])).toEqual([['unavailable', [entry.questId]], ['notStarted', ['free']]]);
      expect(v.groups[0].rows[0]).toMatchObject({ dim: true, canTrack: false, subText: text });
    }
  });
  it('an unknown level blocks nothing, and a quest in progress stays In progress whatever its level', () => {
    expect(rowsOf(buildListView(blocked, opts({ playerLevel: 0 })), 'notStarted')).toEqual(['free', 'high']);
    expect(rowsOf(buildListView([e({ questId: 'go', started: true, levelMin: 99 })], opts()), 'progress')).toEqual(['go']);
  });
  it('the tracked quest is never put in Not available yet: first in Not started with its reason, under a reason pill too', () => {
    for (const over of [{}, { reasons: ['locked' as const] }]) {
      const v = buildListView([e({ questId: 'a-free' }), e({ questId: 'x', locked: true }), e({ questId: 'z-mine', levelMin: 99 })], opts({ trackedId: 'z-mine', ...over }));
      expect(rowsOf(v, 'unavailable')).toEqual(['x']);
      expect(rowsOf(v, 'notStarted')[0]).toBe('z-mine');
      expect(v.groups.find((g) => g.id === 'notStarted')!.rows[0]).toMatchObject({ tracked: true, subText: 'Requires level 99', canTrack: false });
    }
  });
  it('orders all six', () => {
    const v = buildListView([e({ questId: 'n' }), e({ questId: 'x', locked: true }), done('d'), cooling('c', 60), ready('r'), e({ questId: 'p', started: true })], opts());
    expect(v.groups.map((g) => g.id)).toEqual(['progress', 'readyAgain', 'onCooldown', 'complete', 'unavailable', 'notStarted']);
    expect(v.groups.map((g) => g.label)).toEqual(['In progress', 'Ready again', 'On cooldown', 'Complete', 'Not available yet', 'Not started']);
  });
  it('every section folds from its header and keeps its own saved choice; Complete and Not available yet start folded', async () => {
    const m = await mount([e({ questId: 'n' }), e({ questId: 'x', locked: true }), done('d'), cooling('c', 60), ready('r'), e({ questId: 'p', started: true })]);
    expect(GROUP_ORDER.map((g) => m.isOpen(g))).toEqual([true, true, true, false, false, true]);
    for (const g of GROUP_ORDER) {
      expect(m.head(g).classList.contains('dwql-bar')).toBe(true);
      m.head(g).click();
    }
    expect(GROUP_ORDER.map((g) => m.isOpen(g))).toEqual([false, false, false, true, true, false]);
    expect(m.ids()).toEqual(['d', 'x']);
    m.panel.close();
    m.open();
    expect(GROUP_ORDER.map((g) => m.isOpen(g))).toEqual([false, false, false, true, true, false]);
  });
  it('every section has a colour and an icon, and its bar shows them: chevron, icon, label, count', async () => {
    for (const g of GROUP_ORDER) {
      expect(SECTION_LOOKS[g].color).toMatch(/^#[0-9a-f]{6}$/);
      expect(SECTION_LOOKS[g].icon.length).toBeGreaterThan(0);
    }
    const m = await mount([e({ questId: 'n' }), e({ questId: 'x', locked: true }), done('d'), cooling('c', 60), ready('r'), e({ questId: 'p', started: true })]);
    for (const g of GROUP_ORDER) {
      const [chevron, icon, label, count] = [...m.head(g).children];
      expect([chevron!.tagName, icon!.tagName, label!.className, count!.className]).toEqual(['svg', 'svg', 'dwql-fold-label', 'dwql-count']);
      expect([icon!.getAttribute('width'), icon!.getAttribute('stroke-width'), icon!.getAttribute('aria-hidden')]).toEqual(['13', '2.4', 'true']);
      expect(icon!.children.length).toBe(SECTION_LOOKS[g].icon.length);
      expect(m.head(g).style.color).not.toBe('');
    }
    expect(m.head('readyAgain').style.color).not.toBe(m.head('onCooldown').style.color);
  });
  it('the header shows the label, then the count', async () => {
    const m = await mount([e({ questId: 'n' })]);
    expect(m.head('notStarted').querySelector('.dwql-fold-label')!.textContent).toBe('Not started');
    expect(m.head('notStarted').querySelector('.dwql-count')!.textContent!.trim()).toBe('1');
  });
});

describe('2: a quest on cooldown is one line with the time left on the right', () => {
  const full = (questId: string, left: number, over: Partial<LogEntry> = {}) =>
    cooling(questId, left, { levelMin: 10, levelRec: 20, exclusive: true, reward: { status: 'derived', random: true, varies: false, partial: false, lines: ['100 XP'] }, ...over });

  it('name and time only: no pills, reward lines, chip, sub line or button', async () => {
    const m = await mount([full('a', 14 * 3600 + 5 * 60 + 3)]);
    const row = m.row('a')!;
    expect(row.querySelector('.dwql-pill, .dwql-rewards, .dwql-sub, .dwql-chip, button, .dwql-tracking')).toBeNull();
    expect(row.querySelector('.dwql-name')!.textContent).toBe('a');
    expect(row.lastElementChild!.className).toBe('dwql-time');
    expect(row.lastElementChild!.textContent).toBe('14h 5m');
    expect(row.lastElementChild!.querySelector('svg circle')).not.toBeNull();
    expect(row.title).toBe(readyAtText(NOW + 14 * 3600 + 5 * 60 + 3, NOW));
  });
  it('the time texts, and gold only under an hour', () => {
    const v = buildListView([cooling('d', 11 * 86400 + 6 * 3600 + 5), cooling('h', 3 * 3600), cooling('m', 42 * 60), cooling('s', 30), cooling('hr', 3600), cooling('u', 0)], opts());
    expect(v.groups[0].rows.map((r) => [r.questId, r.cooldownBrief, r.cooldownSoon])).toEqual([
      ['s', '<1m', true], ['m', '42m', true], ['hr', '1h', false], ['h', '3h', false], ['d', '11d 6h', false], ['u', 'On cooldown', false],
    ]);
    expect(v.groups[0].rows.at(-1)).toMatchObject({ readyAtUnix: 0, readyAtText: null });
    expect(v.groups[0].rows[0]).toMatchObject({ readyAtUnix: NOW + 30, compact: true });
  });
  it('a tracked quest keeps the gold name and Tracking, and the time stays at the right', async () => {
    const m = await mount([full('a', 120)], null, 'a');
    const row = m.row('a')!;
    expect(row.querySelector('.dwql-name')!.className).toContain('dwql-tracked');
    expect(row.querySelector('.dwql-tracking')!.textContent).toBe('Tracking');
    expect(row.lastElementChild!.className).toBe('dwql-time dwql-soon');
  });
  it('a cooling quest in another section keeps its sentence, without a zero hour', () => {
    const v = buildListView([e({ questId: 'p', started: true, cooldown: true, availableAtUnix: NOW + 42 * 60, group: 'progress' })], opts());
    expect(v.groups[0].rows[0]).toMatchObject({ compact: false, subText: 'Available again in 42m' });
  });
  it('the ready-at text: today, tomorrow across midnight, weekday within 7 days, then the date', () => {
    const at = (y: number, mo: number, d: number, h: number, mi: number): number => new Date(y, mo, d, h, mi).getTime() / 1000;
    const now = at(2026, 11, 31, 23, 50); // a Thursday
    expect(readyAtText(at(2026, 11, 31, 23, 59), now)).toBe('Ready today, 11:59 PM');
    expect(readyAtText(at(2027, 0, 1, 0, 10), now)).toBe('Ready tomorrow, 12:10 AM');
    expect(readyAtText(at(2027, 0, 2, 20, 0), now)).toBe('Ready Saturday, 8:00 PM');
    expect(readyAtText(at(2027, 0, 6, 12, 0), now)).toBe('Ready Wednesday, 12:00 PM');
    expect(readyAtText(at(2027, 0, 7, 22, 0), now)).toBe('Ready Jan 7, 10:00 PM');
  });
});

describe('3: folding', () => {
  const list = [cooling('wait', 42 * 60), done('old')];

  it('On cooldown starts open with "next in", folds from its header, and the choice is saved', async () => {
    const m = await mount(list);
    expect(m.isOpen('onCooldown')).toBe(true);
    expect(m.head('onCooldown').tagName).toBe('BUTTON');
    expect(m.head('onCooldown').querySelector('.dwql-next')!.textContent).toBe('next in 42m');
    m.head('onCooldown').click();
    expect(m.isOpen('onCooldown')).toBe(false);
    expect(m.row('wait')).toBeUndefined();
    expect(m.head('onCooldown').textContent).toBe('On cooldown  1next in 42m');
    expect(parseListPrefs(m.state.stored).folded.onCooldown).toBe(true);
    m.panel.close();
    m.open();
    expect(m.isOpen('onCooldown')).toBe(false);
  });
  it('no known time leaves "next in" out; the folded header follows the clock', async () => {
    const unknown = await mount([cooling('u', 0)]);
    expect(unknown.head('onCooldown').querySelector('.dwql-next')).toBeNull();
    const m = await mount(list, prefsWith({ folded: { ...DEFAULT_FOLDS, onCooldown: true } }));
    m.state.now = NOW + 60;
    m.update();
    expect(m.head('onCooldown').textContent).toBe('On cooldown  1next in 41m');
    expect(m.ids()).toEqual([]);
  });
  it('a header keeps keyboard focus, and the list its scroll, across a tick', async () => {
    const m = await mount([...list, e({ questId: 'n' })]);
    m.head('onCooldown').focus();
    const before = m.head('onCooldown');
    m.body().scrollTop = 7;
    m.state.now = NOW + 60;
    m.update();
    expect(m.head('onCooldown')).toBe(before); // updated in place, never rebuilt
    expect(m.doc.activeElement).toBe(m.head('onCooldown'));
    expect(m.body().scrollTop).toBe(7);
  });
  it('a folded section takes no page rows: 100 folded cooldowns leave the page to what follows', async () => {
    const many = [...Array.from({ length: 100 }, (_, i) => cooling(`c${i}`, 600 + i)), ...Array.from({ length: 200 }, (_, i) => e({ questId: `n${i}` }))];
    const m = await mount(many, prefsWith({ folded: { ...DEFAULT_FOLDS, onCooldown: true } }));
    expect(m.ids().length).toBe(LIST_PAGE_ROWS);
    expect(m.ids().every((id) => id.startsWith('n'))).toBe(true);
    m.body().dispatchEvent(new (m.win as Window & typeof globalThis).KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(m.ids().length).toBe(200);
  });
  it('a folded header after a full page is drawn when nothing before it is left out, else with the next page', async () => {
    const progress = (n: number) => [...Array.from({ length: n }, (_, i) => e({ questId: `p${i}`, started: true })), done('old')];
    const exact = await mount(progress(LIST_PAGE_ROWS));
    expect(exact.head('complete')).not.toBeNull();
    const more = await mount(progress(LIST_PAGE_ROWS + 5));
    expect(more.head('complete')).toBeNull();
    more.body().dispatchEvent(new (more.win as Window & typeof globalThis).KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(more.head('complete')).not.toBeNull();
  });
});

describe('4: Ready again lists the most recently completed first', () => {
  it('newest first after the tracked quest, no time or 0 last, ties in the usual order', () => {
    const list = [ready('a-none'), ready('b-old', 100), ready('c-zero', 0), ready('d-new', 900), ready('f-tie', 500, { levelMin: 5 }), ready('e-tie', 500), ready('t', 1)];
    expect(rowsOf(buildListView(list, opts({ trackedId: 't' })), 'readyAgain')).toEqual(['t', 'd-new', 'e-tie', 'f-tie', 'b-old', 'a-none', 'c-zero']);
  });
  it('with no times at all (an older server) the order is the usual one', () => {
    const list = [ready('z', undefined, { levelMin: 1 }), ready('b', undefined, { levelMin: 9 }), ready('a', undefined, { levelMin: 9 }), ready('i', undefined, { eligible: false })];
    expect(rowsOf(buildListView(list, opts()), 'readyAgain')).toEqual(['z', 'a', 'b', 'i']);
  });
});

describe('6: a search opens folded sections', () => {
  it('the rule: the saved state, unless held open, and then only a fold made since', () => {
    expect(sectionFolded(true, false, false)).toBe(true);
    expect(sectionFolded(false, false, true)).toBe(false);
    expect(sectionFolded(true, true, false)).toBe(false);
    expect(sectionFolded(false, true, true)).toBe(true);
  });
  it('opens both, folds on a click for that text only, restores on clear and never saves', async () => {
    const saved = prefsWith({ folded: { ...DEFAULT_FOLDS, onCooldown: true } });
    const m = await mount([cooling('mite wait', 600), done('mite done'), done('other')], saved);
    expect([m.isOpen('onCooldown'), m.isOpen('complete')]).toEqual([false, false]);
    m.type('mite');
    expect([m.isOpen('onCooldown'), m.isOpen('complete')]).toEqual([true, true]);
    expect(m.ids()).toEqual(['mite wait', 'mite done']);
    m.head('onCooldown').click();
    expect(m.isOpen('onCooldown')).toBe(false);
    m.update();
    expect(m.isOpen('onCooldown')).toBe(false);
    m.type('mit');
    expect(m.isOpen('onCooldown')).toBe(true);
    m.head('complete').click();
    m.head('complete').click();
    m.type('');
    expect([m.isOpen('onCooldown'), m.isOpen('complete')]).toEqual([false, false]);
    expect(m.state.saves).toBe(0);
    expect(m.state.stored).toBe(saved);
  });
  it('a section with no match is not shown', async () => {
    const m = await mount([cooling('wait', 600), done('mite')]);
    m.type('mite');
    expect(m.head('onCooldown')).toBeNull();
    expect(m.ids()).toEqual(['mite']);
  });
});

describe('7: one list', () => {
  it('a finished one-time quest is in Complete, never Ready again or On cooldown', () => {
    const list = [done('plain'), done('flagged', { cooldown: true, availableAtUnix: NOW + 60 }), done('server', { group: 'repeatable' }), done('max', { kind: 'repeatable', maxSolvesReached: true })];
    const v = buildListView(list, opts());
    expect(v.groups.map((g) => g.id)).toEqual(['complete']);
    expect(rowsOf(v, 'complete')).toEqual(['flagged', 'max', 'plain', 'server']);
  });
  it('one-time and repeatable quests share Not started, and only a once quest says so', () => {
    const v = buildListView([
      e({ questId: 'a-once' }), e({ questId: 'b-rep', kind: 'repeatable' }), e({ questId: 'c-day', kind: 'daily' }), e({ questId: 'd-unknown', kind: 'unknown' }),
      e({ questId: 'go', started: true }), e({ questId: 'go-rep', kind: 'repeatable', started: true }),
    ], opts());
    expect(v.groups.map((g) => [g.id, g.rows.map((r) => r.subText)])).toEqual([
      ['progress', ['In progress, one-time', 'In progress']],
      ['notStarted', ['Ready to start, one-time', 'Ready to start', 'Ready to start', 'Ready to start']],
    ]);
  });
});

describe('saved choices', () => {
  it('without v 2 only the reward filter is kept', () => {
    expect(parseListPrefs('{"hideAbove":true,"order":"xp","repeat":["once"],"reasons":["locked"],"folded":{"progress":true},"tab":"daily","rewardMask":32768}'))
      .toEqual({ ...DEFAULT_LIST_PREFS, rewardMask: 32768 });
  });
  it('with v 2 the pills, folds and order stand', () => {
    const saved: ListPrefs = { rewardMask: 5, repeat: ['once', 'repeatable'], reasons: ['level', 'season'], folded: { ...DEFAULT_FOLDS, progress: true, complete: false }, order: 'mmds' };
    expect(parseListPrefs(serializeListPrefs(saved))).toEqual(saved);
  });
  it('garbage reads as the defaults, and unknown choices are dropped', () => {
    for (const raw of [null, '', 'nope', '7', 'null', '{"v":2,"repeat":"once","reasons":[7,"nope"],"folded":{"progress":"yes","bogus":true},"order":"gold","rewardMask":"x"}', '{"v":"2","order":"xp"}']) {
      expect(parseListPrefs(raw)).toEqual(DEFAULT_LIST_PREFS);
    }
  });
});

describe('filter pills', () => {
  const ring = bitMask(RewardBit.Ring);
  const xp = bitMask(RewardBit.Xp);
  const list = [
    e({ questId: 'once-ring', categories: ring }), e({ questId: 'rep-ring', kind: 'repeatable', categories: ring }), e({ questId: 'day-xp', kind: 'daily', categories: xp }),
    e({ questId: 'unknown-ring', kind: 'unknown', categories: ring }), e({ questId: 'high', levelMin: 99, categories: ring }), e({ questId: 'lock', locked: true, categories: xp }),
    e({ questId: 'oos', outOfSeason: true }), e({ questId: 'high-going', started: true, levelMin: 99 }),
  ];
  const ids = (over: Partial<ListOptions>) => buildListView(list, opts(over)).groups.flatMap((g) => g.rows.map((r) => r.questId)).sort();

  it('any chosen one within a group', () => {
    expect(ids({ repeat: ['once'] })).toEqual(['high', 'high-going', 'lock', 'once-ring', 'oos']);
    expect(ids({ repeat: ['repeatable'] })).toEqual(['day-xp', 'rep-ring']);
    expect(ids({ repeat: ['once', 'repeatable'] })).not.toContain('unknown-ring');
    expect(ids({ reasons: ['level', 'locked'] })).toEqual(['high', 'lock']);
    expect(ids({ rewardMask: (ring | xp) >>> 0 })).toEqual(['day-xp', 'high', 'lock', 'once-ring', 'rep-ring', 'unknown-ring']);
  });
  it('every group across them', () => {
    expect(ids({ repeat: ['once'], rewardMask: ring })).toEqual(['high', 'once-ring']);
    expect(ids({ reasons: ['level', 'locked'], rewardMask: xp })).toEqual(['lock']);
  });
  it('a Not available pill leaves only that section, and the tracked quest stays', () => {
    expect(buildListView(list, opts({ reasons: ['season'] })).groups.map((g) => [g.id, g.folded])).toEqual([['unavailable', false]]);
    expect(ids({ reasons: ['season'], trackedId: 'day-xp' })).toEqual(['day-xp', 'oos']);
  });
  it('the popover chips make removable pills with a Clear, counted on the funnel, and all are saved', async () => {
    const m = await mount(list, prefsWith({ folded: allOpen }));
    expect([m.funnel().getAttribute('aria-label'), m.funnel().title]).toEqual(['Filters', 'Filters']);
    expect(m.funnel().classList.contains('dwql-on')).toBe(false);
    expect(m.root().querySelector<HTMLElement>('.dwql-active')!.hidden).toBe(true);
    expect(m.root().querySelector('input[type=checkbox], .dwql-check, .dwql-rewards-btn')).toBeNull();
    m.funnel().click();
    m.chip('repeat="once"').click();
    m.chip('bit="15"').click();
    expect(m.pills()).toEqual(['One-time x', 'Ring x']);
    expect(m.funnel().textContent).toBe('2');
    expect(m.funnel().classList.contains('dwql-on')).toBe(true);
    expect(m.ids().sort()).toEqual(['high', 'once-ring']);
    expect(parseListPrefs(m.state.stored)).toMatchObject({ repeat: ['once'], rewardMask: ring });
    const remove = m.root().querySelector<HTMLButtonElement>('[aria-label="Remove Ring"]')!;
    remove.focus();
    remove.click();
    expect(m.pills()).toEqual(['One-time x']);
    expect(m.doc.activeElement!.textContent).toBe('Clear');
    m.chip('reason="locked"').click();
    m.root().querySelector<HTMLButtonElement>('.dwql-clear')!.click();
    expect(m.pills()).toEqual([]);
    expect(parseListPrefs(m.state.stored)).toMatchObject({ repeat: [], reasons: [], rewardMask: 0 });
  });
  it('a reason pill opens the folded section; a header click folds it without saving, until the choice changes', async () => {
    const m = await mount(list);
    expect(m.isOpen('unavailable')).toBe(false);
    m.funnel().click();
    m.chip('reason="level"').click();
    expect(m.isOpen('unavailable')).toBe(true);
    const stored = m.state.stored;
    m.head('unavailable').click();
    expect(m.isOpen('unavailable')).toBe(false);
    expect(m.state.stored).toBe(stored);
    m.chip('reason="locked"').click();
    expect(m.isOpen('unavailable')).toBe(true);
    m.chip('reason="locked"').click();
    m.chip('reason="level"').click();
    expect(m.isOpen('unavailable')).toBe(false);
  });
  it('the die takes the search text and the reward mask only', async () => {
    const m = await mount(list, prefsWith({ rewardMask: ring, repeat: ['repeatable'], reasons: ['level'] }));
    m.type(' ring ');
    m.root().querySelector<HTMLButtonElement>('button[title="Pick a random quest"]')!.click();
    expect(m.state.dice).toEqual([['ring', ring]]);
    const picked = new Set(Array.from({ length: 20 }, (_, i) => pickFilteredRandom(list, opts({ rewardMask: ring, repeat: ['repeatable'], reasons: ['level'] }), () => i / 20)));
    expect([...picked].sort()).toEqual(['once-ring', 'rep-ring', 'unknown-ring']);
  });
});

describe('matches hidden by the filters', () => {
  const list = [e({ questId: 'mite ok' }), e({ questId: 'mite rep', kind: 'repeatable' }), e({ questId: 'mite rep2', kind: 'daily' }), e({ questId: 'other', kind: 'repeatable' })];

  it('says so for a search only, singular or plural, in place of the empty text', async () => {
    expect(hiddenMatchesText(1)).toBe('1 more match is hidden by your filters.');
    expect(buildListView(list, opts({ repeat: ['once'] })).hiddenMatches).toBe(0);
    const m = await mount(list, prefsWith({ repeat: ['once'] }));
    m.type('mite');
    expect(m.body().lastElementChild!.textContent).toBe('2 more matches are hidden by your filters.');
    m.type('other');
    expect(m.body().textContent).toBe('1 more match is hidden by your filters.');
    m.type('zzz');
    expect(m.body().textContent).toBe(LIST_EMPTY_TEXT);
  });
});

describe('Order by', () => {
  const list = [
    ready('z-none', 900), ready('a-tie-old', 100, { amounts: amounts({ xp: 5 }) }), ready('b-tie-new', 500, { amounts: amounts({ xp: 5 }) }), ready('big', 1, { amounts: amounts({ xp: 9, stamps: 1 }) }),
    ready('t', 2), cooling('soon', 60, { amounts: amounts({ xp: 1 }) }), cooling('late', 600, { amounts: amounts({ xp: 100 }) }),
  ];

  it('highest first after the tracked quest, ties as Suggested has them, none last, cooldowns soonest first', () => {
    const v = buildListView(list, opts({ order: 'xp', trackedId: 't' }));
    expect(rowsOf(v, 'readyAgain')).toEqual(['t', 'big', 'b-tie-new', 'a-tie-old', 'z-none']);
    expect(rowsOf(v, 'onCooldown')).toEqual(['soon', 'late']);
    expect(rowsOf(buildListView(list, opts({ order: 'stamps' })), 'readyAgain')[0]).toBe('big');
    expect(rowsOf(buildListView(list, opts({ order: 'suggested' })), 'readyAgain')).toEqual(['z-none', 'b-tie-new', 'a-tie-old', 't', 'big']);
  });
  it('the amount texts', () => {
    const text = (order: ListOrder, over: Partial<QuestAmounts>) => amountText(amounts(over), order);
    expect([200e6, 12.5e6, 950_000, 999_999, 500].map((xp) => text('xp', { xp }))).toEqual(['200M XP', '12.5M XP', '950K XP', '1M XP', '500 XP']);
    expect(text('xp', { xp: 200e6, xpUpTo: true })).toBe('up to 200M XP');
    expect(text('luminance', { luminance: 37_500 })).toBe('37,500 luminance');
    expect(text('luminance', { luminance: 5, luminanceUpTo: true })).toBe('up to 5 luminance');
    expect([1, 2].map((stamps) => text('stamps', { stamps }))).toEqual(['1 stamp', '2 stamps']);
    expect([2_500_000, 250_000, 50_000, 25_000, 1000].map((noteValue) => text('mmds', { noteValue }))).toEqual(['10 MMDs', '1 MMD', '0.2 MMDs', '0.1 MMDs', 'under 0.1 MMD']);
    expect(text('mmds', { noteValue: 250_000, notesUpTo: true })).toBe('up to 1 MMD');
    expect(text('mmds', { noteValue: 1000, notesUpTo: true })).toBe('under 0.1 MMD');
    expect(text('xp', {})).toBeNull();
    expect(text('suggested', { xp: 5 })).toBeNull();
  });
  it('the amount replaces the plain status; a reason and one-time stay; 0 keeps the normal text', () => {
    const paid = { amounts: amounts({ xp: 1000 }) };
    const v = buildListView([
      e({ questId: 'a', ...paid }), e({ questId: 'b', kind: 'repeatable', started: true, ...paid }), done('c', paid), e({ questId: 'd', levelMin: 99, ...paid }),
      e({ questId: 'f', amounts: amounts() }), cooling('g', 60, paid),
    ], opts({ order: 'xp' }));
    const rows = Object.fromEntries(v.groups.flatMap((g) => g.rows.map((r) => [r.questId, [r.amountText, r.subText]])));
    expect(rows).toEqual({
      a: ['1K XP', 'one-time'], b: ['1K XP', ''], c: ['1K XP', ''], d: ['1K XP', 'Requires level 99'], f: [null, 'Ready to start, one-time'], g: [null, 'Available again in 1m'],
    });
  });
  it('the control sits between the level and the die, saves, and asks for amounts only while sorted and open', async () => {
    const m = await mount([e({ questId: 'n', amounts: amounts({ xp: 2e6 }) })]);
    const head = m.root().querySelector('.dwql-head')!;
    expect([...head.children].map((c) => c.className.split(' ')[0])).toEqual(['dwql-level-head', 'dwql-order', 'dwql-btn']);
    expect([...m.order().options].map((o) => o.textContent)).toEqual(['Suggested', 'Rec level', 'XP', 'Luminance', 'Stamps', 'MMDs']);
    expect(m.state.wants.every(([wanted]) => !wanted)).toBe(true);
    m.pick('xp');
    expect(m.state.wants.at(-1)).toEqual([true, 50]);
    expect(parseListPrefs(m.state.stored).order).toBe('xp');
    const amount = m.row('n')!.querySelector('.dwql-sub')!.firstElementChild!;
    expect([amount.className, amount.textContent]).toEqual(['dwql-amount', '2M XP']);
    m.state.level = 51;
    m.update();
    expect(m.state.wants.at(-1)).toEqual([true, 51]);
    m.panel.close();
    expect(m.state.wants.at(-1)).toEqual([false, 51]);
  });
  /** A key on the focused Order by select: what the page body heard, whether the select still has focus, and whether the key was cancelled. */
  const selectKeys = async () => {
    const m = await mount([e()]);
    const w = m.win as Window & typeof globalThis;
    const heard: string[] = [];
    m.doc.body.addEventListener('keydown', (ev) => heard.push((ev as KeyboardEvent).key));
    const press = (key: string): boolean => {
      const ev = new w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      (m.doc.activeElement ?? m.doc.body).dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    const focused = (): boolean => m.doc.activeElement === m.order();
    return { m, w, heard, press, focused };
  };
  it('a select focused with the pointer gives the first key back to the game, unchanged', async () => {
    for (const target of ['select', 'words']) {
      const k = await selectKeys();
      const from = target === 'select' ? k.m.order() : k.m.order().parentElement!;
      from.dispatchEvent(new k.w.Event('pointerdown', { bubbles: true }));
      k.m.order().focus();
      expect(k.press('x')).toBe(true); // cancelled: no type-ahead pick
      expect([k.focused(), k.heard, k.m.order().value]).toEqual([false, ['x'], 'suggested']);
    }
  });
  it('clicking the words while the select already has focus still counts as the pointer', async () => {
    const k = await selectKeys();
    k.m.order().focus();
    const words = k.m.order().parentElement!;
    words.dispatchEvent(new k.w.Event('pointerdown', { bubbles: true }));
    k.m.order().blur(); // the browser drops focus on mousedown over the words, then the click gives it back
    k.m.order().focus();
    words.dispatchEvent(new k.w.Event('click', { bubbles: true }));
    k.press('w');
    expect([k.focused(), k.heard]).toEqual([false, ['w']]);
  });
  it('a tabbed-to select keeps the arrows from the game, and Escape always lets go', async () => {
    const k = await selectKeys();
    k.m.order().focus();
    expect(k.press('ArrowDown')).toBe(false);
    expect([k.focused(), k.heard]).toEqual([true, []]);
    k.press('Escape');
    expect([k.focused(), k.heard]).toEqual([false, []]);
    k.press('w');
    expect(k.heard).toEqual(['w']);
  });
  it('the header button stays the same node, never leaving the list, across a tick that changes "next in"', async () => {
    const m = await mount([cooling('soon', 3000)]);
    const head = m.head('onCooldown');
    const next = (): string => head.querySelector('.dwql-next')!.textContent!;
    const before = next();
    const removed: Node[] = [];
    const watch = new (m.win as Window & typeof globalThis).MutationObserver((list) => { for (const r of list) removed.push(...r.removedNodes); });
    watch.observe(m.body(), { childList: true });
    m.state.now = NOW + 600;
    m.update();
    await Promise.resolve();
    expect(next()).not.toBe(before);
    expect(m.head('onCooldown')).toBe(head);
    expect(removed).not.toContain(head);
  });
  it('a reused row that moves down across a header moves around it: the header never leaves the list', async () => {
    const pays = (xp: number) => amounts({ xp });
    const stays = e({ questId: 'stays', started: true, kind: 'repeatable', amounts: pays(900) });
    const after = ready('after', 100, { amounts: pays(1) });
    const m = await mount([stays, e({ questId: 'moves', started: true, kind: 'repeatable', amounts: pays(500) }), after], prefsWith({ order: 'xp' }));
    const head = m.head('readyAgain');
    const row = m.row('moves')!;
    const removed: Node[] = [];
    const watch = new (m.win as Window & typeof globalThis).MutationObserver((list) => { for (const r of list) removed.push(...r.removedNodes); });
    watch.observe(m.body(), { childList: true });
    m.state.entries = [stays, ready('moves', 200, { amounts: pays(500) }), after];
    m.update();
    await Promise.resolve();
    expect(m.ids()).toEqual(['stays', 'moves', 'after']);
    expect(m.row('moves')).toBe(row); // the premise: the same element, now below the header
    expect(head.nextElementSibling).toBe(row);
    expect(removed).not.toContain(head);
  });
  it('opening a folded bar that follows exactly a full page keeps the bar, with its focus', async () => {
    const above = Array.from({ length: LIST_PAGE_ROWS }, (_, i) => e({ questId: `p${i}`, started: true }));
    const m = await mount([...above, done('d')]);
    const head = m.head('complete');
    head.focus();
    head.click();
    expect(m.head('complete')).toBe(head);
    expect(head.getAttribute('aria-expanded')).toBe('true');
    expect(m.doc.activeElement).toBe(head);
  });
  it('folding from a stuck bar brings that bar to the top; a bar already below the top leaves the scroll alone', async () => {
    const m = await mount([ready('a', 900), ready('b', 800), e({ questId: 'n' })]);
    const body = m.body();
    let scroll = 0;
    Object.defineProperty(body, 'scrollTop', { configurable: true, get: () => scroll, set: (v: number) => { scroll = v; } });
    Object.defineProperty(body, 'offsetTop', { configurable: true, value: 100 });
    Object.defineProperty(m.head('readyAgain'), 'offsetTop', { configurable: true, value: 340 });
    scroll = 3000;
    m.head('readyAgain').click();
    expect([scroll, m.isOpen('readyAgain')]).toEqual([240, false]);
    scroll = 50;
    m.head('readyAgain').click();
    expect(scroll).toBe(50);
  });
  it('below wire v11 only Suggested and Rec level are offered, and a saved XP choice acts as Suggested and stays saved', async () => {
    const entries = [ready('new', 900), ready('paid', 1, { amounts: amounts({ xp: 9 }) })];
    const saved = prefsWith({ order: 'xp' });
    const m = await mount(entries, saved, undefined, false);
    expect([...m.order().options].map((o) => o.value)).toEqual(['suggested', 'rec']);
    expect(m.order().value).toBe('suggested');
    expect(m.ids()).toEqual(['new', 'paid']);
    expect(m.root().querySelector('.dwql-amount')).toBeNull();
    expect(m.state.wants.some(([wanted]) => wanted)).toBe(false);
    m.head('readyAgain').click(); // another choice is saved: the order goes along unchanged
    expect(parseListPrefs(m.state.stored).order).toBe('xp');
    m.panel.close();
    expect(parseListPrefs(m.state.stored).order).toBe('xp');
  });
  it('Rec level: highest first by the low end then the top, none last, after the tracked quest, cooldowns soonest first', () => {
    const list = [
      ready('none', 900), ready('low', 1, { levelRec: 20 }), ready('single', 1, { levelRec: 80 }), ready('range', 1, { levelRec: 80, levelRecMax: 100 }),
      ready('top', 1, { levelRec: 150 }), ready('t', 1, { levelRec: 5 }), ready('tie-old', 100, { levelRec: 20 }),
      cooling('soon', 60, { levelRec: 1 }), cooling('late', 600, { levelRec: 200 }),
    ];
    const v = buildListView(list, opts({ order: 'rec', trackedId: 't' }));
    expect(rowsOf(v, 'readyAgain')).toEqual(['t', 'top', 'range', 'single', 'tie-old', 'low', 'none']);
    expect(rowsOf(v, 'onCooldown')).toEqual(['soon', 'late']);
    expect(v.groups.find((g) => g.id === 'readyAgain')!.rows.every((r) => r.amountText === null && r.subText === 'Completed')).toBe(true);
  });
  it('Rec level works below v11: the pill turns gold, the sub line stays, and nothing is asked for', async () => {
    for (const v11 of [false, true]) {
      const m = await mount([e({ questId: 'a', levelRec: 20, amounts: amounts({ xp: 9, noteValue: 9 }) }), e({ questId: 'b', levelRec: 150 })], null, undefined, v11);
      expect(m.ids()).toEqual(['a', 'b']);
      expect(m.row('b')!.querySelector('.dwql-pill')!.className).toBe('dwql-pill');
      m.pick('rec');
      expect(m.ids()).toEqual(['b', 'a']);
      expect(m.row('b')!.querySelector('.dwql-pill')!.className).toBe('dwql-pill dwql-gold');
      expect(m.row('a')!.querySelector('.dwql-subtext')!.textContent).toBe('Ready to start, one-time');
      expect(m.root().querySelector('.dwql-amount')).toBeNull();
      expect(m.state.wants.some(([wanted]) => wanted)).toBe(false);
      expect(parseListPrefs(m.state.stored).order).toBe('rec');
    }
  });

});

describe('wire v11: the completion time', () => {
  /** A kind 7 status message with one record of `len` bytes: flags, kindGroup, availableAtUnix, then completedAtUnix when it fits. */
  function status(version: number, len: number): Uint8Array {
    const b = new Uint8Array(12 + 13 + len);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, version, true);
    b[4] = 7;
    dv.setUint16(6, 1, true);
    dv.setUint32(8, NOW, true);
    dv.setUint16(22, 1, true); // total
    b[24] = len;
    b[25] = 4; // complete
    dv.setUint32(27, 123, true);
    if (len >= 10) dv.setUint32(31, 1_999_000_000, true);
    return b;
  }
  const record = (version: number, len: number) => {
    const r = parseQuestTrackerUpdate(status(version, len));
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    return (r.msg as QuestTrackerStatus).records[0];
  };

  it('fields a server appends after it are skipped', () => {
    expect(record(11, 18)).toMatchObject({ complete: true, availableAtUnix: 123, completedAtUnix: 1_999_000_000 });
  });
  it('a v11 record carries it through the merge', () => {
    expect(record(11, 10)).toMatchObject({ complete: true, availableAtUnix: 123, completedAtUnix: 1_999_000_000 });
    const catalog = { hash: 'h', entries: [{ exclusive: false, hasCooldown: false, hasReset: false, tier: 1 as const, levelMin: 0, levelRec: 0, levelRecMax: 0, levelMax: 0, giverWcid: 0, questId: 'q', title: 'Q', giverName: '', categories: 0, reward: { status: 'unknown' as const, random: false, varies: false, partial: false, lines: [] } }] };
    expect(mergeCatalogStatus(catalog, { hash: 'h', records: [record(11, 10)], serverNowUnix: NOW })[0].completedAtUnix).toBe(1_999_000_000);
    expect(mergeCatalogStatus(catalog, { hash: 'h', records: [record(10, 6)], serverNowUnix: NOW })[0]).not.toHaveProperty('completedAtUnix');
  });
  it('a v10 session, or a short v11 record, has no field', () => {
    expect(record(10, 6)).not.toHaveProperty('completedAtUnix');
    expect(record(10, 10)).not.toHaveProperty('completedAtUnix');
    expect(record(11, 6)).not.toHaveProperty('completedAtUnix');
  });
});

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (s: string): Uint8Array => Uint8Array.from(s.match(/../g)!, (x) => parseInt(x, 16));
/** The goldens of WaffleACE Docs/WebClient/quest-tracker-v11.md, copied before the server change was final: compare them with the merged document. */
const GOLDEN = {
  status: '0b00000007000200c086fd6a8d3c0b9c4ca092b4000002000a0c0ad094fd6ab05ffd6a03010000000000000000',
  request: '010000000d00000000008d3c0b9c4ca092b4',
  amounts: '0b0000000a000200c086fd6a8d3c0b9c4ca092b40000020012050380d1f008000000007c920000d0121300000000000000000000000000000000000000',
};

describe('wire v11: the server goldens', () => {
  it('status and amounts parse, and the request matches', () => {
    const s = parseQuestTrackerUpdate(unhex(GOLDEN.status));
    if (!s.ok) throw new Error(JSON.stringify(s.error));
    expect((s.msg as QuestTrackerStatus).records.map((r) => [r.availableAtUnix, r.completedAtUnix])).toEqual([[1_795_003_600, 1_794_990_000], [0, 0]]);
    const a = parseQuestTrackerUpdate(unhex(GOLDEN.amounts));
    if (!a.ok) throw new Error(JSON.stringify(a.error));
    expect(a.msg).toMatchObject({ kind: 'amounts', hash: '8d3c0b9c4ca092b4', firstIndex: 0, total: 2 });
    expect((a.msg as QuestTrackerAmounts).records).toEqual([amounts({ xpUpTo: true, notesUpTo: true, stamps: 3, xp: 150_000_000, luminance: 37_500, noteValue: 1_250_000 }), amounts()]);
    expect(hex(buildHashRequest(OP_AMOUNTS, '8d3c0b9c4ca092b4'))).toBe(GOLDEN.request);
  });
  it('a u64 past the safe range is clamped, a longer record is stepped over, a short one and an older header are refused', () => {
    const big = unhex(GOLDEN.amounts);
    big.fill(0xff, 27, 35);
    const r = parseQuestTrackerUpdate(big);
    expect(r.ok && (r.msg as QuestTrackerAmounts).records[0].xp).toBe(Number.MAX_SAFE_INTEGER);
    const long = new Uint8Array(25 + 40);
    long.set(unhex(GOLDEN.amounts).subarray(0, 25 + 18));
    long[24] = 20;
    long.set(unhex(GOLDEN.amounts).subarray(25, 43), 45);
    const l = parseQuestTrackerUpdate(long);
    expect(l.ok && (l.msg as QuestTrackerAmounts).records.map((x) => x.xp)).toEqual([150_000_000, 150_000_000]);
    const short = unhex(GOLDEN.amounts);
    short[24] = 17;
    expect(parseQuestTrackerUpdate(short).ok).toBe(false);
    const old = unhex(GOLDEN.amounts);
    old[0] = 10;
    expect(parseQuestTrackerUpdate(old).ok).toBe(false);
  });
});

describe('asking for amounts', () => {
  const catalogEntry = (i: number): CatalogEntry => ({
    exclusive: false, hasCooldown: false, hasReset: false, tier: 1, levelMin: 0, levelRec: 0, levelRecMax: 0, levelMax: 0, giverWcid: 0, questId: `q${i}`, title: `Q${i}`, giverName: '', categories: 0,
    reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] },
  });
  const statusRecord = (over: Partial<StatusRecord> = {}): StatusRecord => ({ primary: false, started: false, complete: false, cooldown: false, eligible: true, maxSolvesReached: false, kind: 'once', group: 'notStarted', availableAtUnix: 0, ...over });

  async function client() {
    const state = { now: 0, accept: true, asked: 0, entries: [] as LogEntry[] };
    const c = new QuestCatalogClient({
      cache: createMemoryCatalogCache(), digest: webCryptoDigest, nowMs: () => state.now, schedule: () => () => {}, log: () => {}, onFailed: () => {},
      sendCatalogRequest: () => true, sendStatusRequest: () => true,
      sendAmountsRequest: () => { if (state.accept) state.asked++; return state.accept; },
      onEntries: (x) => { state.entries = x; },
    });
    await c.open();
    const raw = [Uint8Array.of(1), Uint8Array.of(2)];
    const hash = await catalogHashOf(webCryptoDigest, raw);
    const install = async (): Promise<void> => {
      c.onChunk({ version: 11, kind: 'catalogChunk', serverNowUnix: NOW, hash, chunkIndex: 0, chunkCount: 1, totalGuides: 2, entries: [catalogEntry(0), catalogEntry(1)], raw } as QuestTrackerCatalogChunk);
      await new Promise((r) => setTimeout(r, 20));
    };
    const status = (records: StatusRecord[]): void => c.onStatus({ version: 11, kind: 'status', serverNowUnix: NOW, hash, firstIndex: 0, total: 2, records });
    const step = (): void => { state.now += 1000; c.tick(); };
    return { c, state, hash, install, status, step };
  }

  it('once when wanted and held, again for a level, a finished quest or a cooldown, at most once a second', async () => {
    const { c, state, install, status, step } = await client();
    c.setAmounts(true, 50);
    expect(state.asked).toBe(0); // no catalog yet
    await install();
    expect(state.asked).toBe(1);
    status([statusRecord(), statusRecord()]);
    step();
    c.setAmounts(true, 50);
    status([statusRecord({ started: true }), statusRecord()]);
    step();
    expect(state.asked).toBe(1);
    status([statusRecord({ complete: true }), statusRecord()]);
    expect(state.asked).toBe(2);
    c.setAmounts(true, 51);
    expect(state.asked).toBe(2); // inside the second
    step();
    expect(state.asked).toBe(3);
    step();
    status([statusRecord({ complete: true }), statusRecord({ cooldown: true })]);
    expect(state.asked).toBe(4);
  });
  it('a refused send is retried; unwanted asks nothing', async () => {
    const { c, state, install, step } = await client();
    state.accept = false;
    await install();
    step();
    expect(state.asked).toBe(0);
    c.setAmounts(true, 50);
    state.accept = true;
    step();
    expect(state.asked).toBe(1);
    c.setAmounts(false, 50);
    c.setAmounts(false, 60);
    step();
    expect(state.asked).toBe(1);
  });
  it('the records are assembled over messages, merged into the entries, and forgotten at session end', async () => {
    const { c, state, hash, install, status } = await client();
    c.setAmounts(true, 50);
    await install();
    status([statusRecord(), statusRecord()]);
    const part = (firstIndex: number, xp: number): void => c.onAmounts({ version: 11, kind: 'amounts', serverNowUnix: NOW, hash, firstIndex, total: 2, records: [amounts({ xp })] });
    part(0, 7);
    expect(state.entries.some((x) => x.amounts)).toBe(false);
    part(1, 8);
    expect(state.entries.map((x) => x.amounts!.xp)).toEqual([7, 8]);
    c.reset();
    await c.open();
    status([statusRecord(), statusRecord()]);
    expect(state.entries.some((x) => x.amounts)).toBe(false);
  });
  it('the feed sends op 13 with the held hash on a v11 session only', () => {
    for (const [version, supports] of [[10, false], [11, true]] as const) {
      const sent: Uint8Array[] = [];
      const store = new QuestTrackerStore(() => 0);
      const feed = new QuestTrackerFeed({ send: (m) => { sent.push(m); }, store, log: () => {} });
      feed.subscribeOnce();
      const disabled = new Uint8Array(12);
      new DataView(disabled.buffer).setUint32(0, version, true);
      disabled[4] = 2;
      feed.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: QUEST_TRACKER_UPDATE, payload: disabled } });
      expect(feed.supportsAmounts).toBe(supports);
    }
    expect(buildHashRequest(OP_AMOUNTS, '8d3c0b9c4ca092b4').length).toBe(buildHashRequest(OP_STATUS, '8d3c0b9c4ca092b4').length);
  });
});
