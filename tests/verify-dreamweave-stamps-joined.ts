/**
 * DreamWeave quest stamps end to end: kind 4 bytes into a REAL QuestTrackerFeed and QuestTrackerStore, wired to the Quests
 * window and the HUD icon as main.ts wires them (stampsWiring.ts), with the session end main.ts runs.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { qpDeps } from './_harness/questsPins.js';
import { ladderState } from './_harness/stampLadder.js';
import { QUEST_TRACKER_UPDATE, type StampsState } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { QuestTrackerFeed } from '../packages/renderer/src/dreamweave/quests/questTrackerFeed.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { createMemoryCatalogCache } from '../packages/renderer/src/dreamweave/quests/questCatalogCache.js';
import { createStamps } from '../packages/renderer/src/dreamweave/quests/stampsWiring.js';
import {
  QUESTS_PINS_ROOT_ID, QUEST_TOAST_ROOT_ID, QuestsPinsPanel, type QuestsPinsInput,
} from '../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import { DEFAULT_QP_UI, type QpUiState } from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';
import { buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import { buildHudIcons } from '../packages/renderer/src/dreamweave/reportissue/ReportIssueForm.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
let win: any;
let doc: Document;
beforeEach(async () => { win = await loadDomWindow(); doc = win.document; });

const NOW = 1_800_000_000;
const u16 = (n: number): number[] => [n & 255, n >> 8];
const u32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const str = (s: string): number[] => { const e = Array.from(new TextEncoder().encode(s)); return [...u16(e.length), ...e]; };
const header = (kind: number, count: number): number[] => [2, 0, 0, 0, kind, 0, ...u16(count), ...u32(NOW)];

/** Kind 4, the doc's layout: counts, the enabled flag, then one length-prefixed row per rung. */
function encodeStamps(s: StampsState): Uint8Array {
  const rows = s.rows.flatMap((r) => {
    const flags = (r.reached ? 1 : 0) | (r.gem ? 2 : 0) | (r.gemClaimed ? 4 : 0) | (r.crate << 3) | (r.crateClaimed ? 0x20 : 0)
      | (r.pack ? 0x40 : 0) | (r.packClaimed ? 0x80 : 0);
    const body = [...u32(r.threshold), flags, ...str(r.label)];
    return [...u16(body.length), ...body];
  });
  return Uint8Array.from([...header(4, s.rows.length), ...u32(s.ownCount), ...u32(s.accountTotal), ...u32(s.highWater), s.enabled ? 1 : 0, ...rows]);
}

function rig(ui: Partial<QpUiState> = { closed: true }) {
  const store = new QuestTrackerStore(() => NOW * 1000);
  const feed = new QuestTrackerFeed({ store, send: () => {}, log: () => {}, nowMs: () => NOW * 1000, catalogCache: createMemoryCatalogCache() });
  let icon: HTMLElement | null = null;
  let saved: QpUiState = { ...DEFAULT_QP_UI, heightRev: 1, ...ui };
  const said: string[] = [];
  const panel: QuestsPinsPanel = new QuestsPinsPanel(doc, doc.body, qpDeps({
    loadUi: () => ({ ...saved }), saveUi: (s) => { saved = { ...s }; },
    tabs: () => ({ stamps: stamps.tab }), stamps: () => stamps.waiting(),
  }));
  const stamps = createStamps(doc, { store, icon: () => icon, notice: (n) => panel.onStampNotice(n), goMarketplace: () => { said.push('/mp'); } });
  let now = 0;
  const frame = (): void => {
    now += 16;
    panel.update(now, store.revision, 0, (): QuestsPinsInput => ({ tracker: buildTrackerView(store.tracker, store.disabled, NOW * 1000), pins: { rows: [], enabled: false } }));
  };
  const receive = (payload: Uint8Array): void => { feed.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: QUEST_TRACKER_UPDATE, payload } }); };
  return {
    panel, stamps, store, said, frame, receive,
    login(): void { feed.subscribeOnce(); frame(); },
    /** The HUD builds the icon row. */
    hud(): void {
      icon = buildHudIcons(doc, { marketOrigin: '', openMarketPage: () => {}, openReport: () => {}, openQuests: () => panel.reopen() }).at(-1)!;
      stamps.badge();
    },
    send(total: number, o: Parameters<typeof ladderState>[1] = {}): void { receive(encodeStamps(ladderState(total, o))); frame(); },
    /** The server says the quest system is off: the store drops the stamps. */
    disabled(): void { receive(Uint8Array.from(header(2, 0))); },
    /** main.ts's teardown: the feed first, then the window and the stamps. */
    sessionEnd(): void { feed.reset(); panel.endSession(); stamps.endSession(); },
    badge: (): string | null => icon?.querySelector('.dwap-badge')?.textContent ?? null,
    toast: () => doc.getElementById(QUEST_TOAST_ROOT_ID) as HTMLElement | null,
    root: () => doc.getElementById(QUESTS_PINS_ROOT_ID) as HTMLElement | null,
  };
}

const click = (el: Element | null | undefined): void => { el!.dispatchEvent(new win.MouseEvent('click', { bubbles: true })); };
const EARLIER = { claimed: [100, 250] }; // 500: the Drift gem and a Low crate wait
const AFTER_TALK = { claimed: [100, 250, 500, 750] };

describe('quest stamps: from the wire to the badge and the pop-up', () => {
  it('a login with 2 waiting shows badge 2 and no pop-up; passing 750 pops up and counts 4; the talk clears both', () => {
    const r = rig();
    r.hud();
    r.login();
    r.send(620, EARLIER);
    expect(r.badge()).toBe('2');
    expect(r.toast()).toBeNull();

    r.send(762, EARLIER);
    expect(r.badge()).toBe('4');
    expect(r.toast()!.querySelector('.dwqp-toast-title')!.textContent).toBe('750 quest stamps reached');
    expect(r.toast()!.querySelector('.dwqp-toast-sub')!.textContent).toBe('Mines gem, Low crate waiting at Watari Jun');

    r.send(762, AFTER_TALK);
    expect(r.badge()).toBeNull();
    expect(r.toast()).toBeNull();
  });
  it('a session end and a second login are silent, with the badge back at once', () => {
    const r = rig();
    r.hud();
    r.login();
    r.send(620, EARLIER);
    r.send(762, EARLIER);
    r.sessionEnd();
    r.frame();
    expect(r.badge()).toBeNull();
    expect(r.toast()).toBeNull();
    r.login();
    r.send(762, EARLIER);
    expect(r.badge()).toBe('4');
    expect(r.toast()).toBeNull();
    r.send(1000, EARLIER); // and play goes on announcing
    expect(r.toast()!.querySelector('.dwqp-toast-title')!.textContent).toBe('1,000 quest stamps reached');
  });
  it('a state dropped and sent again between two frames is a new baseline', () => {
    const r = rig();
    r.login();
    r.send(620, EARLIER);
    r.disabled();
    r.receive(encodeStamps(ladderState(762, EARLIER))); // no frame in between
    r.frame();
    expect(r.toast()).toBeNull();
  });
  it('the icon built after the data carries the count', () => {
    const r = rig();
    r.login();
    r.send(620, EARLIER);
    r.hud();
    expect(r.badge()).toBe('2');
  });
  it('an alt with the account crate collected and its own gem not: badge 1, and the row says both', () => {
    const r = rig();
    r.hud();
    r.login();
    r.send(620, { claimed: [100, 250], claimedCrates: [500] });
    expect(r.badge()).toBe('1');
    r.panel.showTab('stamps');
    r.frame();
    const row = Array.from(r.root()!.querySelectorAll('.dwst-row')).find((el) => el.querySelector('.dwst-n')!.textContent === '500')!;
    expect(row.querySelector('.dwst-main')!.textContent).toBe('Drift gem');
    expect(row.querySelector('.dwst-muted')!.textContent).toContain('Low crate collected');
    expect(row.querySelector('.dwst-tag')!.textContent).toBe('Ready');
  });
  it('the pop-up Show opens Quests on Stamps, and Go goes to the Marketplace', () => {
    const r = rig();
    r.login();
    r.send(620, EARLIER);
    r.send(762, EARLIER);
    click(Array.from(r.toast()!.querySelectorAll('button')).find((b) => b.textContent === 'Show'));
    r.frame();
    expect(r.root()!.querySelector('.dwst-total')!.textContent).toBe('762');
    click(r.root()!.querySelector('.dwst-go'));
    expect(r.said).toEqual(['/mp']);
  });
  it('the badge and the pop-up go when the quest system or the stamps are turned off', () => {
    const r = rig();
    r.hud();
    r.login();
    r.send(620, EARLIER);
    r.send(762, EARLIER);
    expect([r.badge(), r.toast() !== null]).toEqual(['4', true]);
    r.disabled();
    r.frame();
    expect([r.badge(), r.toast()]).toEqual([null, null]);
    r.send(762, EARLIER);
    expect(r.badge()).toBe('4');
    r.send(762, { ...EARLIER, enabled: false });
    expect(r.badge()).toBeNull();
  });
  it('Show lands on Stamps from a folded window and from another tab', () => {
    for (const ui of [{ collapsed: true }, {}] as Array<Partial<QpUiState>>) {
      const r = rig(ui);
      r.login();
      r.send(620, EARLIER);
      expect(r.panel.shownTab).toBe(ui.collapsed ? null : 'quest');
      r.send(762, EARLIER);
      click(Array.from(r.toast()!.querySelectorAll('button')).find((b) => b.textContent === 'Show'));
      r.frame();
      expect([r.panel.shownTab, r.toast()]).toEqual(['stamps', null]);
      r.sessionEnd();
    }
  });
});
