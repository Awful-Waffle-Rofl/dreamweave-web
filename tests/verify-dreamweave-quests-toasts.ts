/** DreamWeave Quests pop-ups: one at a time, each with its own full 12 s, a newer one of a kind replacing the held one. */
import { beforeEach, describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { qpDeps } from './_harness/questsPins.js';
import { ToastQueue, type QpToast } from '../packages/renderer/src/dreamweave/quests/toastQueue.js';
import {
  QUESTS_PINS_ROOT_ID, QUEST_TOAST_ROOT_ID, QuestsPinsPanel, type QuestsPinsInput,
} from '../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import { DEFAULT_QP_UI, type QpUiState } from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';
import { buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import type { TrackerState } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import type { StampNotice, StampReward } from '../packages/renderer/src/dreamweave/quests/stampRewards.js';
import type { QpTabBody } from '../packages/renderer/src/dreamweave/quests/qpTab.js';

const started = (id: string): QpToast => ({ kind: 'started', started: { questId: id, title: id, levelMin: 1, kind: 'once' } });
const stamps = (threshold: number): QpToast => ({ kind: 'stamps', notice: { threshold, rewards: [{ threshold, kind: 'crate', name: 'Low crate' }] } });
const name = (t: QpToast | null): string | number | null => (t === null ? null : t.kind === 'started' ? t.started.questId : t.notice.threshold);

describe('toast queue', () => {
  it('both due at once show one after the other, 0 to 12 s and 12 to 24 s', () => {
    const q = new ToastQueue();
    q.push(started('a'));
    q.push(stamps(750));
    expect([0, 11_999, 12_000, 23_999, 24_000].map((t) => name(q.current(t)))).toEqual(['a', 'a', 750, 750, null]);
  });
  it('the 12 s of a pop-up start when it is first shown, not when it was pushed', () => {
    const q = new ToastQueue();
    q.push(stamps(750));
    q.current(0);
    q.push(started('a')); // at 5 s
    expect([5_000, 11_999, 12_000, 23_999, 24_000].map((t) => name(q.current(t)))).toEqual([750, 750, 'a', 'a', null]);
  });
  it('a newer one of the same kind replaces the shown one and starts again', () => {
    const q = new ToastQueue();
    q.push(started('a'));
    q.current(0);
    q.push(started('b'));
    expect([5_000, 16_999, 17_000].map((t) => name(q.current(t)))).toEqual(['b', 'b', null]);
  });
  it('a newer one of the same kind replaces a queued one in its place', () => {
    const q = new ToastQueue();
    q.push(started('a'));
    q.push(stamps(750));
    q.push(stamps(1000));
    expect([0, 12_000, 24_000].map((t) => name(q.current(t)))).toEqual(['a', 1000, null]);
  });
  it('drop takes one kind away, shown or queued; clear takes everything', () => {
    const q = new ToastQueue();
    q.push(started('a'));
    q.push(stamps(750));
    q.drop('stamps');
    expect(name(q.current(0))).toBe('a');
    q.push(stamps(750));
    q.drop('started');
    expect(name(q.current(1_000))).toBe(750);
    q.push(started('b'));
    q.clear();
    expect(q.current(2_000)).toBeNull();
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any */
let win: any;
let doc: Document;
beforeEach(async () => { win = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 }); doc = win.document; });

const GEM: StampReward = { threshold: 750, kind: 'gem', name: 'Mines gem' };
const CRATE: StampReward = { threshold: 750, kind: 'crate', name: 'Low crate' };
const NOTICE: StampNotice = { threshold: 750, rewards: [GEM, CRATE] };
const STARTED = { questId: 'Gaerlan', title: 'Gaerlan Wars', levelMin: 60, kind: 'daily' as const };

const input = (questId: string): QuestsPinsInput => {
  const state: TrackerState = {
    quest: {
      hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1,
      currentStep: 0, availableAtUnix: 0, questId, title: questId, wikiUrl: '', attribution: '', levelMin: 0, levelMax: 0, kind: 'unknown',
      reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] },
    },
    steps: [], pin: null, serverNowUnix: 1000, skewSec: 0,
  };
  return { tracker: buildTrackerView(state, false, 1_000_000), pins: { rows: [], enabled: false } };
};

function fakeTab(): QpTabBody {
  return { available: true, count: 0, dot: false, mount: (body) => { body.textContent = 'stamps body'; }, unmount: () => {}, update: () => false };
}

function make(o: { ui?: Partial<QpUiState>; waiting?: StampReward[] } = {}) {
  let ui: QpUiState = { ...DEFAULT_QP_UI, heightRev: 1, ...o.ui };
  let held = { waiting: o.waiting ?? [], version: 0 };
  const panel = new QuestsPinsPanel(doc, doc.body, qpDeps({
    loadUi: () => ({ ...ui }), saveUi: (s) => { ui = { ...s }; },
    tabs: () => ({ stamps: fakeTab() }), stamps: () => held,
  }));
  let revision = 1;
  let quest = 'q';
  let now = 0;
  const at = (ms: number): void => { now = ms; panel.update(now, revision, 0, () => input(quest)); };
  return {
    panel, at,
    ui: () => ui,
    /** The store moved: new waiting rewards. */
    waiting: (w: StampReward[]) => { held = { waiting: w, version: held.version + 1 }; revision++; },
    track: (id: string) => { quest = id; revision++; },
    toast: () => doc.getElementById(QUEST_TOAST_ROOT_ID) as HTMLElement | null,
    title: () => doc.querySelector(`#${QUEST_TOAST_ROOT_ID} .dwqp-toast-title`)?.textContent ?? null,
    root: () => doc.getElementById(QUESTS_PINS_ROOT_ID) as HTMLElement | null,
  };
}

const click = (el: Element | null | undefined): void => { el!.dispatchEvent(new win.MouseEvent('click', { bubbles: true })); };
const button = (el: HTMLElement, label: string): HTMLElement | undefined => Array.from(el.querySelectorAll('button')).find((b) => b.textContent === label);
const REACHED = '750 quest stamps reached';
const QUEST = 'Quest started: Gaerlan Wars';

describe('Quests window: the stamp milestone pop-up', () => {
  it('names the milestone and what waits, with the stamp glyph, Show and an x, and leaves after 12 s', () => {
    const m = make({ waiting: [GEM, CRATE] });
    m.at(1_000);
    m.panel.onStampNotice(NOTICE);
    const t = m.toast()!;
    expect(m.title()).toBe(REACHED);
    expect(t.querySelector('.dwqp-toast-sub')!.textContent).toBe('Mines gem, Low crate waiting at Watari Jun');
    expect(t.querySelector('.dwqp-toast-icon rect[stroke-dasharray]')).not.toBeNull();
    expect(t.querySelector('.dwqp-toast-icon svg')!.getAttribute('width')).toBe('22');
    expect(t.getAttribute('role')).toBe('status');
    expect(button(t, 'Show')).toBeDefined();
    expect(t.querySelector('.dwqp-x')!.getAttribute('aria-label')).toBe('Dismiss');
    m.at(12_999);
    expect(m.toast()).not.toBeNull();
    m.at(13_000);
    expect(m.toast()).toBeNull();
  });
  it('a milestone past 999 is written with its comma', () => {
    const m = make({ waiting: [{ ...CRATE, threshold: 1250 }] });
    m.at(0);
    m.panel.onStampNotice({ threshold: 1250, rewards: [{ ...CRATE, threshold: 1250 }] });
    expect(m.title()).toBe('1,250 quest stamps reached');
  });
  it('Show opens a closed window on the Stamps tab and takes the pop-up away', () => {
    const m = make({ waiting: [GEM, CRATE], ui: { closed: true } });
    m.at(0);
    m.panel.onStampNotice(NOTICE);
    expect(m.root()).toBeNull();
    click(button(m.toast()!, 'Show'));
    expect(m.toast()).toBeNull();
    expect(m.ui()).toMatchObject({ tab: 'stamps', closed: false });
    expect(m.root()!.textContent).toContain('stamps body');
    m.at(100);
    expect(m.toast()).toBeNull();
  });
  it('waits behind a Quest started pop-up, and the x brings on the next one', () => {
    const m = make({ waiting: [GEM, CRATE] });
    m.at(0);
    m.panel.onQuestStarted(STARTED);
    m.panel.onStampNotice(NOTICE);
    m.at(5_000);
    expect(m.title()).toBe(QUEST);
    click(m.toast()!.querySelector('.dwqp-x'));
    expect(m.title()).toBe(REACHED);
    m.at(16_999);
    expect(m.title()).toBe(REACHED);
    m.at(17_000);
    expect(m.toast()).toBeNull();
  });
  it('is dropped once everything it names was collected, shown or still queued; something left keeps it', () => {
    const m = make({ waiting: [GEM, CRATE] });
    m.at(0);
    m.panel.onStampNotice(NOTICE);
    m.waiting([GEM]);
    m.at(10);
    expect(m.title()).toBe(REACHED);
    m.waiting([]);
    m.at(20);
    expect(m.toast()).toBeNull();

    m.waiting([GEM, CRATE]);
    m.at(30);
    m.panel.onQuestStarted(STARTED);
    m.panel.onStampNotice(NOTICE);
    m.waiting([{ threshold: 500, kind: 'crate', name: 'Low crate' }]); // another rung still waits
    m.at(40);
    expect(m.title()).toBe(QUEST);
    m.at(12_040);
    expect(m.toast()).toBeNull();
  });
  it('a quest tracked some other way takes its own pop-up away, not the stamp one behind it', () => {
    const m = make({ waiting: [GEM, CRATE] });
    m.at(0);
    m.panel.onQuestStarted(STARTED);
    m.panel.onStampNotice(NOTICE);
    m.track('Gaerlan');
    m.at(10);
    expect(m.title()).toBe(REACHED);
  });
  it('a session end forgets the shown and the queued pop-up', () => {
    const m = make({ waiting: [GEM, CRATE] });
    m.at(0);
    m.panel.onQuestStarted(STARTED);
    m.panel.onStampNotice(NOTICE);
    m.panel.endSession();
    expect(m.toast()).toBeNull();
    m.at(100);
    expect(m.toast()).toBeNull();
  });
});

describe('Quests window: the folded title bar', () => {
  const pill = (r: HTMLElement): HTMLElement | null => r.querySelector('.dwqp-waiting');

  it('folded with rewards waiting: a pill with the stamp glyph and the number, between the title text and the x', () => {
    const m = make({ waiting: [GEM, CRATE], ui: { collapsed: true } });
    m.at(0);
    const p = pill(m.root()!)!;
    expect(p.textContent).toBe('2');
    expect(p.title).toBe('2 rewards waiting at Watari Jun');
    expect(p.querySelector('rect[stroke-dasharray]')).not.toBeNull();
    expect(Array.from(p.parentElement!.children).map((c) => c.className)).toEqual(['dwqp-fold', 'dwqp-title-text', 'dwqp-waiting', 'dwqp-x']);
    const css = Array.from(doc.querySelectorAll('style'), (s) => s.textContent ?? '').join('');
    expect(css).toMatch(/\.dwqp-waiting\{flex:none;[^}]*height:18px/); // the pill never shrinks: the title text gives way
  });
  it('follows the store, and goes at 0', () => {
    const m = make({ waiting: [GEM, CRATE], ui: { collapsed: true } });
    m.at(0);
    m.waiting([GEM]);
    m.at(10);
    expect(pill(m.root()!)!.textContent).toBe('1');
    expect(pill(m.root()!)!.title).toBe('1 reward waiting at Watari Jun');
    m.waiting([]);
    m.at(20);
    expect(pill(m.root()!)).toBeNull();
  });
  it('unfolded has no pill', () => {
    const m = make({ waiting: [GEM, CRATE] });
    m.at(0);
    expect(m.root()!.querySelector('.dwqp-title')).not.toBeNull();
    expect(pill(m.root()!)).toBeNull();
  });
});
