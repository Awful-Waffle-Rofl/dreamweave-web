/**
 * DreamWeave Quest List: one list, time left on cooldown rows, folding sections, filters on by default, hidden matches, and the v11 completion time.
 */
import { describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { parseQuestTrackerUpdate, type LogEntry, type QuestTrackerStatus } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { mergeCatalogStatus } from '../packages/renderer/src/dreamweave/quests/questCatalog.js';
import { buildLogView } from '../packages/renderer/src/dreamweave/quests/questLogPanelModel.js';
import {
  DEFAULT_LIST_PREFS, LIST_EMPTY_TEXT, RewardBit, bitMask, buildListView, hiddenMatchesText, parseListPrefs, readyAtText, sectionFolded, serializeListPrefs,
  type ListOptions, type ListPrefs,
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
const opts = (over: Partial<ListOptions> = {}): ListOptions => ({ playerLevel: 50, serverNowUnix: NOW, hideAbove: false, search: '', ...over });
const rowsOf = (v: ReturnType<typeof buildListView>, id: string) => v.groups.find((g) => g.id === id)?.rows.map((r) => r.questId) ?? [];

async function mount(entries: LogEntry[], saved: string | null = null, trackedId?: string) {
  const win = await loadDomWindow();
  const doc: Document = win.document;
  const state = { entries, now: NOW, stored: saved, saves: 0 };
  const panel = new QuestLogPanel(doc, doc.body, {
    randomFiltered: () => false, supportsRandomFiltered: () => false,
    requestPage: () => true, track: () => {}, random: () => {}, requestList: () => true, playerLevel: () => 50,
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
  return { win, doc, panel, state, update, open, root, body, ids, row, head, isOpen, type };
}

describe('1: the three hide switches are on by default', () => {
  it('a first open has them ticked and leaves those rows out', async () => {
    const m = await mount([e({ questId: 'ok' }), e({ questId: 'high', levelMin: 99 }), e({ questId: 'lock', locked: true }), e({ questId: 'oos', outOfSeason: true })]);
    expect([...m.root().querySelectorAll<HTMLInputElement>('.dwql-check input')].map((b) => b.checked)).toEqual([true, true, true]);
    expect(m.ids()).toEqual(['ok']);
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

describe('3: On cooldown and Complete fold', () => {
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
    expect(parseListPrefs(m.state.stored).cooldownFolded).toBe(true);
    m.panel.close();
    m.open();
    expect(m.isOpen('onCooldown')).toBe(false);
  });
  it('Complete starts folded and its header saves nothing', async () => {
    const m = await mount(list);
    expect(m.isOpen('complete')).toBe(false);
    m.head('complete').click();
    expect(m.row('old')).toBeDefined();
    expect(m.state.saves).toBe(0);
  });
  it('no known time leaves "next in" out; the folded header follows the clock', async () => {
    const unknown = await mount([cooling('u', 0)]);
    expect(unknown.head('onCooldown').querySelector('.dwql-next')).toBeNull();
    const m = await mount(list, serializeListPrefs({ ...DEFAULT_LIST_PREFS, cooldownFolded: true }));
    m.state.now = NOW + 60;
    m.update();
    expect(m.head('onCooldown').textContent).toBe('On cooldown  1next in 41m');
    expect(m.ids()).toEqual([]);
  });
  it('the other sections have plain headers', async () => {
    const m = await mount([e({ questId: 'n' }), e({ questId: 'p', started: true }), ready('r')]);
    expect(m.root().querySelectorAll('button.dwql-group').length).toBe(0);
    expect(m.root().querySelectorAll('.dwql-group').length).toBe(3);
  });
  it('a header keeps keyboard focus, and the list its scroll, across a tick', async () => {
    const m = await mount([...list, e({ questId: 'n' })]);
    m.head('onCooldown').focus();
    const before = m.head('onCooldown');
    m.body().scrollTop = 7;
    m.state.now = NOW + 60;
    m.update();
    expect(m.head('onCooldown')).not.toBe(before);
    expect(m.doc.activeElement).toBe(m.head('onCooldown'));
    expect(m.body().scrollTop).toBe(7);
  });
  it('a folded section takes no page rows: 100 folded cooldowns leave the page to what follows', async () => {
    const many = [...Array.from({ length: 100 }, (_, i) => cooling(`c${i}`, 600 + i)), ...Array.from({ length: 200 }, (_, i) => e({ questId: `n${i}` }))];
    const m = await mount(many, serializeListPrefs({ ...DEFAULT_LIST_PREFS, cooldownFolded: true }));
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

describe('5: Not started is the last section', () => {
  it('orders the sections', () => {
    const v = buildListView([e({ questId: 'n' }), done('d'), cooling('c', 60), ready('r'), e({ questId: 'p', started: true })], opts());
    expect(v.groups.map((g) => g.id)).toEqual(['progress', 'readyAgain', 'onCooldown', 'complete', 'notStarted']);
  });
});

describe('6: a search opens folded sections', () => {
  it('the rule: the saved state without a search, open under one unless folded during it', () => {
    expect(sectionFolded(true, '', false)).toBe(true);
    expect(sectionFolded(false, '   ', true)).toBe(false);
    expect(sectionFolded(true, 'x', false)).toBe(false);
    expect(sectionFolded(false, 'x', true)).toBe(true);
  });
  it('opens both, folds on a click for that text only, restores on clear and never saves', async () => {
    const saved = serializeListPrefs({ ...DEFAULT_LIST_PREFS, cooldownFolded: true });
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
  it('the other row texts are unchanged for a once quest', () => {
    const v = buildListView([e({ questId: 'high', levelMin: 99 }), e({ questId: 'lock', locked: true }), done('done')], opts());
    expect(v.groups.flatMap((g) => g.rows.map((r) => r.subText))).toEqual(['Completed', 'Requires level 99', 'Locked']);
  });
  it('an old saved object with a tab loads, and is saved back without it', async () => {
    const m = await mount([cooling('wait', 60), e({ questId: 'n' })], '{"tab":"daily","hideAbove":false,"hideLocked":false,"rewardMask":0}');
    expect(m.ids()).toEqual(['wait', 'n']);
    m.head('onCooldown').click();
    expect(JSON.parse(m.state.stored!)).toEqual({ v: 2, hideAbove: true, hideLocked: true, hideOutOfSeason: true, cooldownFolded: true, rewardMask: 0 });
  });
});

describe('saved choices', () => {
  it('without v 2 only the reward filter is kept', () => {
    expect(parseListPrefs('{"hideAbove":false,"hideLocked":false,"hideOutOfSeason":false,"cooldownFolded":true,"tab":"daily","rewardMask":32768}'))
      .toEqual({ ...DEFAULT_LIST_PREFS, rewardMask: 32768 });
  });
  it('with v 2 a saved false stands, and a stray tab is dropped', () => {
    expect(parseListPrefs('{"v":2,"hideAbove":false,"hideLocked":false,"hideOutOfSeason":false,"cooldownFolded":true,"tab":"daily","rewardMask":0}'))
      .toEqual({ hideAbove: false, hideLocked: false, hideOutOfSeason: false, cooldownFolded: true, rewardMask: 0 });
  });
  it('garbage reads as the defaults', () => {
    for (const raw of [null, '', 'nope', '7', 'null', '{"v":2,"hideAbove":"no","hideLocked":0,"hideOutOfSeason":null,"cooldownFolded":"yes","rewardMask":"x"}', '{"v":"2","hideAbove":false}']) {
      expect(parseListPrefs(raw)).toEqual(DEFAULT_LIST_PREFS);
    }
  });
});

describe('matches hidden by the filters', () => {
  const ring = bitMask(RewardBit.Ring);
  const list = [
    e({ questId: 'mite ok', categories: ring }), e({ questId: 'mite high', levelMin: 99, categories: ring }), e({ questId: 'mite lock', locked: true, categories: ring }),
    e({ questId: 'mite oos', outOfSeason: true, categories: ring }), e({ questId: 'mite xp', categories: bitMask(RewardBit.Xp) }), e({ questId: 'other', levelMin: 99 }),
  ];
  const count = (over: Partial<ListOptions>) => buildListView(list, opts({ search: 'mite', ...over })).hiddenMatches;

  it('counts what each filter leaves out, and nothing with an empty search box', () => {
    expect(count({})).toBe(0);
    expect(count({ hideAbove: true })).toBe(1);
    expect(count({ hideLocked: true })).toBe(1);
    expect(count({ hideOutOfSeason: true })).toBe(1);
    expect(count({ rewardMask: ring })).toBe(1);
    expect(count({ hideAbove: true, hideLocked: true, hideOutOfSeason: true, rewardMask: ring })).toBe(4);
    expect(count({ search: '  ', hideAbove: true })).toBe(0);
  });
  it('says so at the end of the list, singular or plural, in place of the empty text', async () => {
    expect(hiddenMatchesText(1)).toBe('1 more match is hidden by the filters above.');
    const m = await mount(list);
    m.type('mite');
    expect(m.body().lastElementChild!.textContent).toBe('3 more matches are hidden by the filters above.');
    m.type('other');
    expect(m.body().textContent).toBe('1 more match is hidden by the filters above.');
    m.type('zzz');
    expect(m.body().textContent).toBe(LIST_EMPTY_TEXT);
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
