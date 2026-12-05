/**
 * Chat tabs pure model (dreamweave/ui/chatTabs/model.ts) + the main-window
 * "Gameplay" filter suffix in FloatyChatModel.computeChatWindowFilter.
 */
import { describe, it, expect } from 'vitest';
import {
  CHAT_TAB_IDS,
  CHAT_TAB_WINDOW_IDS,
  applyRecord,
  chatTabsStorageKey,
  createChatTabsState,
  defaultTabName,
  dock,
  loadChatTabsRecord,
  normalizeTabs,
  onLineDisplayed,
  parseChatTabsRecord,
  popOut,
  recordFromState,
  rename,
  saveChatTabsRecord,
  selectTab,
  tabDisplayName,
  tabLabel,
  unseenCount,
  type ChatTabId,
  type ChatTabsState,
  type ChatTabsStorage,
} from '../packages/renderer/src/dreamweave/ui/chatTabs/model.js';
import { MAIN_FLOATY_DEF } from '../packages/renderer/src/dreamweave/ui/chatTabs/popout.js';
import {
  FLOATY_CHAT_WINDOWS,
  MAIN_CHAT_DEFAULT_FILTER,
  computeChatWindowFilter,
} from '../packages/renderer/src/ui/FloatyChatModel';

const fresh = (): ChatTabsState => createChatTabsState();
const docked = (s: ChatTabsState): ChatTabId[] => s.tabs.filter((t) => !t.poppedOut).map((t) => t.id);

describe('tab table and defaults', () => {
  it('maps main=8 and 1..4 to windows 2..5', () => {
    expect(CHAT_TAB_WINDOW_IDS).toEqual({ main: 8, 1: 2, 2: 3, 3: 4, 4: 5 });
    expect(fresh().tabs.map((t) => t.windowId)).toEqual([8, 2, 3, 4, 5]);
    expect(CHAT_TAB_IDS).toEqual(['main', 1, 2, 3, 4]);
  });
  it('pins main to window 8', () => {
    expect(CHAT_TAB_WINDOW_IDS.main).toBe(8);
  });
  it('floaty window ids agree with FLOATY_CHAT_WINDOWS', () => {
    for (const w of FLOATY_CHAT_WINDOWS) expect(CHAT_TAB_WINDOW_IDS[String(w.index)]).toBe(w.windowId);
  });
  it('default names come from the tab ids, and the Main pop-out definition carries Main\'s default filter', () => {
    expect(CHAT_TAB_IDS.map(defaultTabName)).toEqual(['Main', '1', '2', '3', '4']);
    expect(MAIN_FLOATY_DEF.defaultFilter).toBe(MAIN_CHAT_DEFAULT_FILTER);
    expect(MAIN_FLOATY_DEF.defaultTitle).toBe('Main');
  });
  it('starts all docked, main active, no counts', () => {
    const s = fresh();
    expect(docked(s)).toEqual(['main', 1, 2, 3, 4]);
    expect(s.activeTab).toBe('main');
    expect(s.unseen).toEqual({});
  });
});

describe('normalizeTabs', () => {
  it('docks Main when every tab is popped out', () => {
    const s = fresh();
    const all = { ...s, tabs: s.tabs.map((t) => ({ ...t, poppedOut: true })) };
    const n = normalizeTabs(all);
    expect(docked(n)).toEqual(['main']);
    expect(n.activeTab).toBe('main');
  });
  it('moves active off a popped tab to the next docked, wrapping', () => {
    const s = fresh();
    const tabs = s.tabs.map((t) => (t.id === 4 || t.id === 'main' ? { ...t, poppedOut: true } : t));
    expect(normalizeTabs({ ...s, tabs, activeTab: 4 }).activeTab).toBe(1);
    const tabs2 = s.tabs.map((t) => (t.id === 2 ? { ...t, poppedOut: true } : t));
    expect(normalizeTabs({ ...s, tabs: tabs2, activeTab: 2 }).activeTab).toBe(3);
  });
  it('drops counts of active/popped tabs', () => {
    const s = fresh();
    const tabs = s.tabs.map((t) => (t.id === 2 ? { ...t, poppedOut: true } : t));
    const n = normalizeTabs({ ...s, tabs, unseen: { 1: 4, 2: 5, main: 3 } });
    expect(n.unseen).toEqual({ 1: 4 });
  });
});

describe('transitions', () => {
  it('selectTab sets active and clears its count', () => {
    let s = onLineDisplayed(fresh(), 2);
    expect(unseenCount(s, 2)).toBe(1);
    s = selectTab(s, 2);
    expect(s.activeTab).toBe(2);
    expect(unseenCount(s, 2)).toBe(0);
    expect(s.unseen).toEqual({});
  });
  it('selectTab ignores popped-out and unknown tabs', () => {
    const s = popOut(fresh(), 3);
    expect(selectTab(s, 3)).toBe(s);
  });
  it('popOut refuses to leave zero docked (pop last docked)', () => {
    let s = fresh();
    for (const id of [1, 2, 3, 4] as const) s = popOut(s, id);
    expect(docked(s)).toEqual(['main']);
    expect(popOut(s, 'main')).toBe(s);
  });
  it('popOut of the active tab picks the next docked tab', () => {
    let s = selectTab(fresh(), 4);
    s = popOut(s, 4);
    expect(s.activeTab).toBe('main');
    s = selectTab(s, 2);
    s = popOut(s, 2, { x: 1, y: 2, w: 3, h: 4 });
    expect(s.activeTab).toBe(3);
    expect(s.tabs.find((t) => t.id === 2)?.rect).toEqual({ x: 1, y: 2, w: 3, h: 4 });
  });
  it('popOut clears the count; popped tab reports none and collects none', () => {
    let s = onLineDisplayed(onLineDisplayed(fresh(), 1), 1);
    s = popOut(s, 1);
    expect(unseenCount(s, 1)).toBe(0);
    expect(onLineDisplayed(s, 1)).toBe(s);
  });
  it('dock returns the tab with a zero count and leaves active alone', () => {
    let s = popOut(fresh(), 1);
    s = dock(s, 1);
    expect(docked(s)).toContain(1);
    expect(s.activeTab).toBe('main');
    expect(unseenCount(s, 1)).toBe(0);
    expect(dock(s, 1)).toBe(s);
  });
  it('popping main works while others are docked', () => {
    const s = popOut(fresh(), 'main');
    expect(docked(s)).toEqual([1, 2, 3, 4]);
    expect(s.activeTab).toBe(1);
  });
});

describe('rename', () => {
  it('trims', () => {
    expect(tabDisplayName(rename(fresh(), 1, '  Loot  ').tabs[1])).toBe('Loot');
  });
  it('caps at 16 chars (17-char name)', () => {
    const t = rename(fresh(), 'main', 'abcdefghijklmnopq').tabs[0];
    expect(t.name).toBe('abcdefghijklmnop');
    expect(t.name!.length).toBe(16);
  });
  it('16 exactly is kept', () => {
    expect(rename(fresh(), 2, 'abcdefghijklmnop').tabs[2].name).toBe('abcdefghijklmnop');
  });
  it('strips control characters', () => {
    expect(rename(fresh(), 1, 'a\nb').tabs[1].name).toBe('ab');
    expect(rename(fresh(), 1, 'x\ty').tabs[1].name).toBe('xy');
    expect(rename(fresh(), 1, '\n\u007f').tabs[1].name).toBeUndefined();
  });
  it('caps by code points, never splitting a surrogate pair', () => {
    const name = 'a'.repeat(15) + '\u{1F600}' + 'zzz';
    const got = rename(fresh(), 1, name).tabs[1].name!;
    expect(got).toBe('a'.repeat(15) + '\u{1F600}');
    expect(Array.from(got).length).toBe(16);
    expect(rename(fresh(), 1, 'a'.repeat(16) + '\u{1F600}').tabs[1].name).toBe('a'.repeat(16));
  });
  it('whitespace-only and empty fall back to the default name', () => {
    let s = rename(fresh(), 'main', 'Quests');
    expect(tabDisplayName(s.tabs[0])).toBe('Quests');
    s = rename(s, 'main', '   ');
    expect(s.tabs[0].name).toBeUndefined();
    expect(tabDisplayName(s.tabs[0])).toBe('Main');
    s = rename(rename(s, 3, 'x'), 3, '');
    expect(tabDisplayName(s.tabs[3])).toBe('3');
  });
});

describe('unseen bookkeeping', () => {
  it('increments only for docked, non-active tabs', () => {
    let s = fresh();
    s = onLineDisplayed(s, 'main'); // active
    expect(s.unseen).toEqual({});
    s = onLineDisplayed(onLineDisplayed(s, 1), 1);
    s = onLineDisplayed(s, 3);
    expect(unseenCount(s, 1)).toBe(2);
    expect(unseenCount(s, 3)).toBe(1);
    expect(unseenCount(s, 'main')).toBe(0);
  });
  it('does not mutate its input', () => {
    const s = fresh();
    onLineDisplayed(s, 1);
    expect(s.unseen).toEqual({});
  });
});

describe('tabLabel', () => {
  it('plain name when zero or active', () => {
    expect(tabLabel('Main', 0, false)).toEqual({ text: 'Main', hasUnseen: false });
    expect(tabLabel('Main', 7, true)).toEqual({ text: 'Main', hasUnseen: false });
  });
  it('count, 99 vs 100', () => {
    expect(tabLabel('1', 3, false)).toEqual({ text: '1 (3)', hasUnseen: true });
    expect(tabLabel('1', 99, false).text).toBe('1 (99)');
    expect(tabLabel('1', 100, false)).toEqual({ text: '1 (99+)', hasUnseen: true });
  });
});

function memStorage(init: Record<string, string> = {}): ChatTabsStorage & { data: Record<string, string> } {
  const data = { ...init };
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = v;
    },
  };
}

describe('storage record', () => {
  it('uses key ac_chat_tabs_v1:<scope>', () => {
    expect(chatTabsStorageKey('Bob')).toBe('ac_chat_tabs_v1:Bob');
  });
  it('round trips', () => {
    const st = memStorage();
    let s = rename(fresh(), 'main', 'Hub');
    s = popOut(selectTab(s, 2), 'main', { x: 5, y: 6, w: 300, h: 120 });
    expect(saveChatTabsRecord(st, 'Bob', recordFromState(s))).toBe(true);
    const rec = loadChatTabsRecord(st, 'Bob');
    expect(rec).toEqual({
      mainTitle: 'Hub',
      mainPoppedOut: true,
      mainRect: { x: 5, y: 6, w: 300, h: 120 },
      activeTab: 2,
    });
    const back = applyRecord(fresh(), rec);
    expect(back.tabs[0].poppedOut).toBe(true);
    expect(back.tabs[0].name).toBe('Hub');
    expect(back.activeTab).toBe(2);
  });
  it('applyRecord with main popped and active main moves active off it', () => {
    const rec = { ...parseChatTabsRecord(null), mainPoppedOut: true };
    expect(applyRecord(fresh(), rec).activeTab).toBe(1);
  });
  it('defaults for missing, bad JSON and wrong types', () => {
    const def = { mainTitle: '', mainPoppedOut: false, mainRect: null, activeTab: 'main' };
    expect(parseChatTabsRecord(null)).toEqual(def);
    expect(parseChatTabsRecord(undefined)).toEqual(def);
    expect(parseChatTabsRecord('{nope')).toEqual(def);
    expect(parseChatTabsRecord('[1,2]')).toEqual(def);
    expect(parseChatTabsRecord('"x"')).toEqual(def);
    expect(
      parseChatTabsRecord(
        JSON.stringify({ mainTitle: 5, mainPoppedOut: 'yes', mainRect: { x: 1 }, activeTab: 9 }),
      ),
    ).toEqual(def);
    expect(parseChatTabsRecord(JSON.stringify({ activeTab: '1' })).activeTab).toBe('main');
    expect(parseChatTabsRecord(JSON.stringify({ mainRect: { x: 0, y: 0, w: 0, h: 5 } })).mainRect).toBeNull();
  });
  it('sanitizes a corrupt stored mainTitle', () => {
    expect(parseChatTabsRecord(JSON.stringify({ mainTitle: 'Lo\not' })).mainTitle).toBe('Loot');
    expect(parseChatTabsRecord(JSON.stringify({ mainTitle: 'a'.repeat(15) + '\u{1F600}zz' })).mainTitle).toBe('a'.repeat(15) + '\u{1F600}');
  });
  it('keeps valid fields beside invalid ones', () => {
    const r = parseChatTabsRecord(JSON.stringify({ mainTitle: 'A', mainPoppedOut: 3, activeTab: 4 }));
    expect(r.mainTitle).toBe('A');
    expect(r.mainPoppedOut).toBe(false);
    expect(r.activeTab).toBe(4);
  });
  it('tolerates throwing and absent storage', () => {
    const boom: ChatTabsStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect(loadChatTabsRecord(boom, 's').activeTab).toBe('main');
    expect(saveChatTabsRecord(boom, 's', parseChatTabsRecord(null))).toBe(false);
    expect(loadChatTabsRecord(null, 's').mainTitle).toBe('');
  });
});

describe('computeChatWindowFilter main Gameplay suffix', () => {
  // GOLDEN: computed by running computeChatWindowFilter(() => undefined, 'main')
  // on origin/main 8829733c (unmodified code) before this change.
  const GOLDEN_MAIN_UNSET = 0xfbffffffn;
  // GOLDEN from the same run: every checkbox key true.
  const GOLDEN_MAIN_ALL_TRUE = 0x1ffffffffn;
  it('with the key unset, output equals origin/main', () => {
    expect(computeChatWindowFilter(() => undefined, 'main')).toBe(GOLDEN_MAIN_UNSET);
    expect(computeChatWindowFilter(() => true, 'main')).toBe(GOLDEN_MAIN_ALL_TRUE);
    expect(computeChatWindowFilter(() => undefined, 'main')).toBe(BigInt(MAIN_CHAT_DEFAULT_FILTER));
  });
  it('key true keeps the bits', () => {
    expect(computeChatWindowFilter((k) => (k === 'chatMainWindowGameplay' ? true : undefined), 'main')).toBe(
      GOLDEN_MAIN_UNSET,
    );
  });
  it('key false clears exactly the Gameplay mask bits', () => {
    const got = computeChatWindowFilter((k) => (k === 'chatMainWindowGameplay' ? false : undefined), 'main');
    expect(got).toBe(GOLDEN_MAIN_UNSET & ~0x83912021n);
    expect(got).toBe(0x786edfden);
    expect(got & 0x83912021n).toBe(0n);
  });
  it('floaty windows are unchanged by the edit', () => {
    for (const w of FLOATY_CHAT_WINDOWS) {
      expect(computeChatWindowFilter(() => undefined, w.index as 1 | 2 | 3 | 4)).toBe(BigInt(w.defaultFilter));
    }
  });
});
