/**
 * DreamWeave quest list: the reward-type filter. The model (OR mask, mask 0 hidden only while a chip is on, tracked row kept, prefs round-trip,
 * the client-side Random pick) and the panel's Rewards popover on a happy-dom document (chips, group toggle, Clear, label count, outside click,
 * Escape, and what the Random button hands to the deps).
 */
import { describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { buildLogView } from '../packages/renderer/src/dreamweave/quests/questLogPanelModel.js';
import type { LogEntry } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import {
  NO_REWARD_MATCH_TEXT, REWARD_GROUPS, RewardBit, bitMask, buildListView, groupMask, parseListPrefs, passesRewardMask, pickFilteredRandom, serializeListPrefs, rewardMaskCount, type ListOptions,
} from '../packages/renderer/src/dreamweave/quests/questListModel.js';
import { QUEST_LOG_ROOT_ID, QuestLogPanel, type ListSource, type QuestLogPanelDeps } from '../packages/renderer/src/dreamweave/quests/QuestLogPanel.js';
import { RANDOM_QUEST_TEXT } from '../packages/renderer/src/dreamweave/quests/randomQuestButton.js';

const NOW = 2_000_000_000;
const B = (...bits: number[]): number => bits.reduce((m, b) => (m | bitMask(b)) >>> 0, 0);
function e(over: Partial<LogEntry> = {}): LogEntry {
  return {
    primary: false, started: false, complete: false, cooldown: false, exclusive: false, eligible: true, tier: 1,
    levelMin: 0, levelMax: 0, availableAtUnix: 0, questId: 'q', title: 'Quest', kind: 'once', maxSolvesReached: false, ...over,
  };
}
const opts = (over: Partial<ListOptions> = {}): ListOptions => ({ playerLevel: 50, serverNowUnix: NOW, hideAbove: false, search: '', ...over });
const flat = (v: ReturnType<typeof buildListView>): string[] => v.groups.flatMap((g) => g.rows.map((r) => r.questId)).sort();

const sword = e({ questId: 'sword', title: 'Sword', categories: B(RewardBit.HeavyWeapon) });
const ring = e({ questId: 'ring', title: 'Ring', categories: B(RewardBit.Ring, RewardBit.Xp) });
const xp = e({ questId: 'xp', title: 'Xp', categories: B(RewardBit.Xp) });
const unknown = e({ questId: 'unk', title: 'Unknown', categories: 0 });
const bare = e({ questId: 'bare', title: 'Bare' }); // a v1/v2 entry: no categories field
const all = [sword, ring, xp, unknown, bare];

describe('reward filter: bits and groups', () => {
  it('bit positions match the server enum', () => {
    expect([RewardBit.HeavyWeapon, RewardBit.Shield, RewardBit.Cloak, RewardBit.Sigil, RewardBit.Xp, RewardBit.Key, RewardBit.OtherItem]).toEqual([0, 6, 14, 19, 20, 24, 28]);
  });
  it('every chip label maps to its server bit, in enum order', () => {
    const table = REWARD_GROUPS.flatMap((g) => g.chips.map((c) => [c.label, c.bit] as const)).sort((a, b) => a[1] - b[1]);
    expect(table).toEqual([
      ['Heavy', 0], ['Light', 1], ['Finesse', 2], ['Two-handed', 3], ['Missile', 4], ['Caster', 5], ['Shield', 6],
      ['Head', 7], ['Chest', 8], ['Arms', 9], ['Hands', 10], ['Legs', 11], ['Feet', 12], ['Clothing', 13], ['Cloak', 14],
      ['Ring', 15], ['Bracelet', 16], ['Necklace', 17], ['Trinket', 18], ['Sigil', 19],
      ['XP', 20], ['Luminance', 21], ['Skill', 22], ['Currency', 23], ['Key', 24], ['Random loot', 25], ['Title', 26], ['Consumable', 27], ['Other item', 28],
    ]);
  });
  it('the five groups cover 29 distinct bits', () => {
    const bits = REWARD_GROUPS.flatMap((g) => g.chips.map((c) => c.bit));
    expect(new Set(bits).size).toBe(29);
    expect(REWARD_GROUPS.map((g) => g.label)).toEqual(['Weapons', 'Armor', 'Jewelry', 'Progress', 'Other']);
    expect(rewardMaskCount(groupMask(REWARD_GROUPS[1]))).toBe(8);
  });
});

describe('reward filter: buildListView', () => {
  it('no chips: nothing is filtered, mask 0 rows included', () => {
    expect(flat(buildListView(all, opts()))).toEqual(['bare', 'ring', 'sword', 'unk', 'xp']);
    expect(flat(buildListView(all, opts({ rewardMask: 0 })))).toEqual(['bare', 'ring', 'sword', 'unk', 'xp']);
  });
  it('OR across the selected bits', () => {
    expect(flat(buildListView(all, opts({ rewardMask: B(RewardBit.HeavyWeapon) })))).toEqual(['sword']);
    expect(flat(buildListView(all, opts({ rewardMask: B(RewardBit.HeavyWeapon, RewardBit.Ring) })))).toEqual(['ring', 'sword']);
    expect(flat(buildListView(all, opts({ rewardMask: B(RewardBit.Xp) })))).toEqual(['ring', 'xp']);
  });
  it('mask 0 and absent categories are hidden while any chip is on', () => {
    const v = buildListView(all, opts({ rewardMask: B(RewardBit.Title) }));
    expect(flat(v)).toEqual([]);
  });
  it('a tracked row stays even when it fails the filter', () => {
    const v = buildListView(all, opts({ rewardMask: B(RewardBit.HeavyWeapon), trackedId: 'unk' }));
    expect(flat(v)).toEqual(['sword', 'unk']);
    expect(v.groups.flatMap((g) => g.rows).find((r) => r.questId === 'unk')!.tracked).toBe(true);
  });
  it('passesRewardMask handles the high bit as unsigned', () => {
    expect(passesRewardMask(B(RewardBit.OtherItem), B(RewardBit.OtherItem))).toBe(true);
    expect(passesRewardMask(undefined, 0)).toBe(true);
    expect(passesRewardMask(undefined, 1)).toBe(false);
  });
});

describe('reward filter: prefs', () => {
  it('round-trips through JSON and is read defensively', () => {
    const mask = B(RewardBit.Ring, RewardBit.OtherItem);
    const saved = { hideAbove: true, hideLocked: false, hideOutOfSeason: true, cooldownFolded: true, rewardMask: mask };
    expect(parseListPrefs(serializeListPrefs(saved))).toEqual(saved);
    expect(parseListPrefs('{"rewardMask":"x"}').rewardMask).toBe(0);
    expect(parseListPrefs('{"rewardMask":-5}').rewardMask).toBe(0);
    expect(parseListPrefs('{"rewardMask":1.5}').rewardMask).toBe(0);
    expect(parseListPrefs('{"v":2}').rewardMask).toBe(0);
    expect(parseListPrefs('{"rewardMask":4294967295}').rewardMask).toBe(0x1fffffff); // bits past 28 are clipped
  });
});

describe('reward filter: pickFilteredRandom', () => {
  const pool = [
    e({ questId: 'a', title: 'A', categories: B(RewardBit.Ring) }),
    e({ questId: 'b', title: 'B', categories: B(RewardBit.Ring) }),
    e({ questId: 'c', title: 'C', categories: B(RewardBit.Ring) }),
  ];
  const mask = B(RewardBit.Ring);
  it('picks uniformly by index among the qualifying rows', () => {
    expect(pickFilteredRandom(pool, opts({ rewardMask: mask }), () => 0)).toBe('a');
    expect(pickFilteredRandom(pool, opts({ rewardMask: mask }), () => 0.5)).toBe('b');
    expect(pickFilteredRandom(pool, opts({ rewardMask: mask }), () => 0.999)).toBe('c');
  });
  it('skips rows that fail the filter, are locked, complete, tracked, on cooldown or above level', () => {
    const rows = [
      e({ questId: 'ok', categories: mask }),
      e({ questId: 'off', categories: B(RewardBit.Xp) }),
      e({ questId: 'zero', categories: 0 }),
      e({ questId: 'locked', categories: mask, locked: true }),
      e({ questId: 'done', categories: mask, complete: true }),
      e({ questId: 'mine', categories: mask }),
      e({ questId: 'cool', categories: mask, cooldown: true, availableAtUnix: NOW + 99 }),
      e({ questId: 'high', categories: mask, levelMin: 99 }),
    ];
    for (const r of [0, 0.3, 0.7, 0.999]) expect(pickFilteredRandom(rows, opts({ rewardMask: mask, trackedId: 'mine' }), () => r)).toBe('ok');
  });
  it('a repeatable whose cooldown has elapsed is eligible; one still on cooldown is not (the Track button rule)', () => {
    const ready = e({ questId: 'ready', categories: mask, kind: 'repeatable', complete: true, cooldown: true, availableAtUnix: NOW - 10 });
    const waiting = e({ questId: 'waiting', categories: mask, kind: 'repeatable', complete: true, cooldown: true, availableAtUnix: NOW + 99 });
    expect(pickFilteredRandom([waiting, ready], opts({ rewardMask: mask }), () => 0)).toBe('ready');
    expect(pickFilteredRandom([waiting], opts({ rewardMask: mask }), () => 0)).toBeNull();
    const daily = e({ questId: 'daily', categories: mask, kind: 'daily', complete: true, cooldown: true, availableAtUnix: NOW - 1 });
    expect(pickFilteredRandom([daily], opts({ rewardMask: mask }), () => 0)).toBe('daily'); // a repeatable counts too
  });
  it('respects the search box, and level 0 (unknown) never excludes by level', () => {
    expect(pickFilteredRandom(pool, opts({ rewardMask: mask, search: 'b' }), () => 0)).toBe('b');
    expect(pickFilteredRandom([e({ questId: 'x', categories: mask, levelMin: 99 })], opts({ rewardMask: mask, playerLevel: 0 }), () => 0)).toBe('x');
  });
  it('is null when nothing qualifies', () => {
    expect(pickFilteredRandom([e({ questId: 'l', categories: mask, locked: true })], opts({ rewardMask: mask }))).toBeNull();
    expect(pickFilteredRandom([], opts({ rewardMask: mask }))).toBeNull();
  });
});

describe('reward filter: panel (DOM)', () => {
  async function make(over: Partial<QuestLogPanelDeps> = {}) {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    const log = { tracked: [] as string[], randoms: 0, said: [] as string[], prefs: [] as Array<{ rewardMask: number }> };
    const panel = new QuestLogPanel(doc, doc.body, {
      randomFiltered: () => false, supportsRandomFiltered: () => false,
      requestPage: () => true, track: (id) => log.tracked.push(id), random: () => { log.randoms++; }, say: (t) => log.said.push(t), rng: () => 0,
      requestList: () => true, playerLevel: () => 50, loadPosition: () => null, savePosition: () => {}, isDisabled: () => false,
      savePrefs: (p) => log.prefs.push(p), ...over,
    });
    const root = () => doc.getElementById(QUEST_LOG_ROOT_ID)!;
    const src = (entries: LogEntry[], trackedId?: string): (() => ListSource | null) => () => ({ entries, serverNowUnix: NOW, trackedId });
    const open = (entries: LogEntry[], trackedId?: string): void => { panel.open(); panel.update(0, 1, () => buildLogView(null, 0), false, src(entries, trackedId)); };
    const rewardsBtn = () => root().querySelector('.dwql-rewards-btn') as HTMLButtonElement;
    const pop = () => root().querySelector('.dwql-pop') as HTMLElement;
    const chip = (bit: number) => root().querySelector(`.dwql-rchip[data-bit="${bit}"]`) as HTMLButtonElement;
    const rows = () => [...root().querySelectorAll('.dwql-row')].map((r) => (r as HTMLElement).dataset.questId).sort();
    const key = (target: EventTarget, k: string) => target.dispatchEvent(new win.KeyboardEvent('keydown', { key: k, bubbles: true }));
    return { win, doc, panel, log, root, open, rewardsBtn, pop, chip, rows, key };
  }
  const click = (el: Element | null | undefined) => (el as HTMLElement).click();

  it('the Rewards button sits in the controls row and opens a popover with 5 groups and 29 chips', async () => {
    const t = await make();
    t.open(all);
    expect(t.rewardsBtn().parentElement!.className).toBe('dwql-controls');
    expect(t.rewardsBtn().textContent).toBe('Rewards');
    expect(t.pop().hidden).toBe(true);
    click(t.rewardsBtn());
    expect(t.pop().hidden).toBe(false);
    expect(t.rewardsBtn().getAttribute('aria-expanded')).toBe('true');
    expect(t.pop().querySelectorAll('.dwql-pop-group')).toHaveLength(5);
    expect(t.pop().querySelectorAll('.dwql-rchip')).toHaveLength(29);
  });
  it('a chip filters the rows, the label counts, and the choice is saved', async () => {
    const t = await make();
    t.open(all);
    click(t.rewardsBtn());
    click(t.chip(RewardBit.HeavyWeapon));
    expect(t.rows()).toEqual(['sword']);
    expect(t.rewardsBtn().textContent).toBe('Rewards (1)');
    expect(t.chip(RewardBit.HeavyWeapon).getAttribute('aria-pressed')).toBe('true');
    click(t.chip(RewardBit.Ring));
    click(t.chip(RewardBit.Xp));
    expect(t.rows()).toEqual(['ring', 'sword', 'xp']);
    expect(t.rewardsBtn().textContent).toBe('Rewards (3)');
    expect(t.log.prefs.at(-1)!.rewardMask).toBe(B(RewardBit.HeavyWeapon, RewardBit.Ring, RewardBit.Xp));
    click(t.chip(RewardBit.Ring));
    expect(t.log.prefs.at(-1)!.rewardMask).toBe(B(RewardBit.HeavyWeapon, RewardBit.Xp));
  });
  it('a group heading turns the whole group on, then off; Clear empties the selection', async () => {
    const t = await make();
    t.open(all);
    click(t.rewardsBtn());
    const jewelry = t.pop().querySelector('.dwql-pop-title[data-group="jewelry"]');
    click(jewelry);
    expect(t.log.prefs.at(-1)!.rewardMask).toBe(groupMask(REWARD_GROUPS[2]));
    expect(t.rewardsBtn().textContent).toBe('Rewards (4)');
    click(t.chip(RewardBit.Xp)); // a partly-on group turns fully on
    click(t.pop().querySelector('.dwql-pop-title[data-group="progress"]'));
    expect(t.log.prefs.at(-1)!.rewardMask).toBe((groupMask(REWARD_GROUPS[2]) | groupMask(REWARD_GROUPS[3])) >>> 0);
    click(t.pop().querySelector('.dwql-pop-title[data-group="progress"]')); // all on -> off
    expect(t.log.prefs.at(-1)!.rewardMask).toBe(groupMask(REWARD_GROUPS[2]));
    click(t.pop().querySelector('.dwql-pop-clear'));
    expect(t.log.prefs.at(-1)!.rewardMask).toBe(0);
    expect(t.rewardsBtn().textContent).toBe('Rewards');
    expect(t.rows()).toEqual(['bare', 'ring', 'sword', 'unk', 'xp']);
  });
  it('a saved mask is restored on open: label, pressed chips and rows', async () => {
    const t = await make({ loadPrefs: () => ({ hideAbove: false, hideLocked: false, hideOutOfSeason: false, cooldownFolded: false, rewardMask: B(RewardBit.Ring) }) });
    t.open(all);
    expect(t.rewardsBtn().textContent).toBe('Rewards (1)');
    expect(t.rows()).toEqual(['ring']);
    expect(t.chip(RewardBit.Ring).getAttribute('aria-pressed')).toBe('true');
  });
  it('the tracked row stays visible under the filter', async () => {
    const t = await make({ loadPrefs: () => ({ hideAbove: false, hideLocked: false, hideOutOfSeason: false, cooldownFolded: false, rewardMask: B(RewardBit.Ring) }) });
    t.open(all, 'unk');
    expect(t.rows()).toEqual(['ring', 'unk']);
  });
  it('outside click and Escape close the popover; a click inside does not; Escape returns focus to the button', async () => {
    const t = await make();
    t.open(all);
    click(t.rewardsBtn());
    t.pop().dispatchEvent(new t.win.MouseEvent('mousedown', { bubbles: true }));
    expect(t.pop().hidden).toBe(false);
    t.doc.body.dispatchEvent(new t.win.MouseEvent('mousedown', { bubbles: true }));
    expect(t.pop().hidden).toBe(true);
    expect(t.rewardsBtn().getAttribute('aria-expanded')).toBe('false');
    click(t.rewardsBtn());
    expect(t.doc.activeElement).toBe(t.pop().querySelector('.dwql-rchip'));
    t.key(t.doc.activeElement!, 'Escape');
    expect(t.pop().hidden).toBe(true);
    expect(t.doc.activeElement).toBe(t.rewardsBtn());
    expect(t.panel.isOpen).toBe(true);
  });
  it('closing the window removes every popover listener it added, and the next open works', async () => {
    const t = await make();
    const adds: string[] = [];
    const removes: string[] = [];
    const add = t.doc.addEventListener.bind(t.doc);
    const rem = t.doc.removeEventListener.bind(t.doc);
    t.doc.addEventListener = ((type: string, ...rest: unknown[]) => { if (type === 'mousedown' || type === 'keydown') adds.push(type); return (add as Function)(type, ...rest); }) as never;
    t.doc.removeEventListener = ((type: string, ...rest: unknown[]) => { if (type === 'mousedown' || type === 'keydown') removes.push(type); return (rem as Function)(type, ...rest); }) as never;
    t.open(all);
    click(t.rewardsBtn());
    expect(adds.sort()).toEqual(['keydown', 'mousedown']);
    t.panel.close();
    expect(removes.sort()).toEqual(adds.sort());
    t.panel.open();
    t.panel.update(0, 2, () => buildLogView(null, 0), false, () => ({ entries: all, serverNowUnix: NOW }));
    click(t.rewardsBtn());
    expect(t.pop().hidden).toBe(false); // a stale "open" flag would make this click a close
    t.key(t.doc.body, 'Escape');
    expect(t.pop().hidden).toBe(true); // Escape closes it, and the window stays
    expect(t.panel.isOpen).toBe(true);
  });
  it('Random with no chips is the server random, unchanged', async () => {
    const t = await make();
    t.open(all);
    click([...t.root().querySelectorAll('button')].find((b) => b.title === RANDOM_QUEST_TEXT));
    expect(t.log.randoms).toBe(1);
    expect(t.log.tracked).toEqual([]);
  });
  it('old-shape saved prefs (no rewardMask) open cleanly and Random is the server random', async () => {
    const t = await make({ loadPrefs: () => ({ hideAbove: false, hideLocked: false } as never) });
    t.open(all);
    expect(t.rewardsBtn().textContent).toBe('Rewards');
    click([...t.root().querySelectorAll('button')].find((b) => b.title === RANDOM_QUEST_TEXT));
    expect(t.log.randoms).toBe(1);
    expect(t.log.tracked).toEqual([]);
  });
  it('Random with a filter tracks a qualifying row through the Track path and never asks the server', async () => {
    const rows = [
      e({ questId: 'locked', title: 'A', categories: B(RewardBit.Ring), locked: true }), e({ questId: 'done', title: 'B', categories: B(RewardBit.Ring), complete: true }),
      e({ questId: 'good', title: 'C', categories: B(RewardBit.Ring) }), e({ questId: 'other', title: 'D', categories: B(RewardBit.Xp) }),
    ];
    const t = await make({ loadPrefs: () => ({ hideAbove: false, hideLocked: false, hideOutOfSeason: false, cooldownFolded: false, rewardMask: B(RewardBit.Ring) }) });
    t.open(rows);
    click([...t.root().querySelectorAll('button')].find((b) => b.title === RANDOM_QUEST_TEXT));
    expect(t.log.tracked).toEqual(['good']);
    expect(t.log.randoms).toBe(0);
    expect(t.log.said).toEqual([]);
  });
  it('Random with a filter and no qualifying row says so and tracks nothing', async () => {
    const t = await make({ loadPrefs: () => ({ hideAbove: false, hideLocked: false, hideOutOfSeason: false, cooldownFolded: false, rewardMask: B(RewardBit.Ring) }) });
    t.open([e({ questId: 'l', categories: B(RewardBit.Ring), locked: true }), e({ questId: 'x', categories: B(RewardBit.Xp) })]);
    click([...t.root().querySelectorAll('button')].find((b) => b.title === RANDOM_QUEST_TEXT));
    expect(t.log.said).toEqual([NO_REWARD_MATCH_TEXT]);
    expect(NO_REWARD_MATCH_TEXT).toBe('No open quests match the reward filter.');
    expect(t.log.tracked).toEqual([]);
    expect(t.log.randoms).toBe(0);
  });
});
