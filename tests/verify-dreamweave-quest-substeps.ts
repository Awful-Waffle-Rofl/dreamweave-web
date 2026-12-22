/**
 * DreamWeave quests: a wrapped step's sub-steps (3a, 3b ...) in the Quests & Pins window. The sub-rows under the wrapped step, the
 * Directions button and the leg box on the current sub-row only (legs read 3b.1, never a bare letter), a sub-step change ending Directions,
 * the collapsed view, and the v6 mark address. The route is the contract's golden snapshot re-labelled as the quest's indicator.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { qpDeps } from './_harness/questsPins.js';
import { NavStore } from './_harness/navMessageStore.js';
import { type NavState } from '../packages/renderer/src/dreamweave/nav/navStore.js';
import { parseNavRoute, type NavRouteMsg } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { QUESTS_PINS_ROOT_ID, QuestsPinsPanel, type QuestsPinsInput } from '../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import { QuestDirections, buildLegBox } from '../packages/renderer/src/dreamweave/quests/questDirections.js';
import { QuestPinWatch, currentSubIndexOfState } from '../packages/renderer/src/dreamweave/quests/questPin.js';
import { buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import { DEFAULT_QP_UI, buildStepsView, visibleSteps } from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';
import { subStepPage, type TrackerQuest, type TrackerStep, type TrackerSubSteps } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import type { TrackerState } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const goldenLine = (name: string): string => {
  for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-nav-route-v1-golden.hex'), 'utf8').split('\n')) {
    const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
    if (m && m[1] === name) return m[2]!;
  }
  throw new Error(`golden line ${name} missing`);
};
const parsed = parseNavRoute(fromHex(goldenLine('snapshot')));
if (!parsed.ok || parsed.msg.kind !== 'snapshot') throw new Error('golden snapshot does not parse');
const GOLDEN: NavRouteMsg = parsed.msg;
const questRoute = (current: number): NavState => { const s = new NavStore(); s.apply({ ...GOLDEN, indicator: 0, current }); return s.state; };

const QID = 'WrapSample';
const quest = (over: Partial<TrackerQuest> = {}): TrackerQuest => ({
  hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1,
  currentStep: 2, availableAtUnix: 0, questId: QID, title: 'Wrap Sample', wikiUrl: '', attribution: '', levelMin: 0, levelMax: 0, kind: 'unknown',
  reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] }, ...over,
});
const step = (over: Partial<TrackerStep> = {}): TrackerStep => ({
  state: 'todo', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 'Do a thing', ...over,
});
const BEAM = { mode: 'beam', gated: false, routeWaypoint: false, otherRealm: false, cellId: 1, x: 1, y: 1, z: 1, realmId: 0, label: 'Greeter', place: '' } as const;
const SUB: TrackerSubSteps = {
  parentStep: 2, currentSub: 1, innerQuestId: 'InnerSample', innerTitle: 'Inner Sample',
  steps: [step({ state: 'done', text: 'Sub one' }), step({ state: 'current', text: 'Sub two', markable: true }), step({ text: 'Sub three' })],
};
const wrapped = (sub: TrackerSubSteps | null = SUB): TrackerState => ({
  quest: quest(),
  steps: [step({ state: 'done', text: 'One' }), step({ state: 'done', text: 'Two' }), step({ state: 'current', text: 'Wrapped three' }), step({ text: 'Four' })],
  pin: { ...BEAM }, serverNowUnix: 1000, skewSec: 0, subSteps: sub,
});
/** No sub-steps, the current step is step 2. */
const plain = (): TrackerState => ({
  quest: quest({ currentStep: 1 }), steps: [step({ state: 'done', text: 'One' }), step({ state: 'current', text: 'Two' }), step({ text: 'Three' })],
  pin: { ...BEAM }, serverNowUnix: 1000, skewSec: 0, subSteps: null,
});
const inputOf = (t: TrackerState): QuestsPinsInput => ({ tracker: buildTrackerView(t, false, 0), pins: { rows: [], enabled: false } });

async function make(expanded: boolean, markStep: (page: number, id: string) => boolean = () => true) {
  const win = await loadDomWindow();
  const doc: Document = win.document;
  let navState: NavState = { kind: 'none' };
  const directions = new QuestDirections({ nav: () => navState, start: () => true, stop: () => {}, now: () => 0, tripRunning: () => false });
  const nav = { state: () => navState, version: () => 0 };
  const panel = new QuestsPinsPanel(doc, doc.body, qpDeps({ loadUi: () => ({ ...DEFAULT_QP_UI, stepsFor: expanded ? QID : '' }), nav, directions, markStep }));
  let tick = 0;
  const redraw = (t: TrackerState) => { tick += 1000; const inp = inputOf(t); panel.update(tick, tick, tick, () => inp); };
  const q = (sel: string) => [...doc.getElementById(QUESTS_PINS_ROOT_ID)!.querySelectorAll<HTMLElement>(sel)];
  return { doc, directions, redraw, q, setNav: (s: NavState) => { navState = s; } };
}
const rowKey = (e: HTMLElement): string | undefined => (e.classList.contains('dwqp-sub') ? `s${e.dataset.sub}` : e.dataset.step);

describe('sub-steps in the Quests & Pins window', () => {
  it('sub-rows render 3a 3b under step 3 and the current one is marked current', async () => {
    const { redraw, q } = await make(true);
    redraw(wrapped());
    const subs = q('.dwqp-sub');
    expect(subs.map((e) => e.dataset.sub)).toEqual(['0', '1', '2']);
    expect(subs.map((e) => (e.textContent ?? '').slice(0, 2))).toEqual(['3a', '3b', '3c']);
    expect(subs.map((e) => e.classList.contains('dwqp-current'))).toEqual([false, true, false]);
    expect(subs[0]!.classList.contains('dwqp-done')).toBe(true);
    // the sub-rows come right after step 3 (index 2) and before step 4
    expect(q('.dwqp-step').map(rowKey)).toEqual(['0', '1', '2', 's0', 's1', 's2', '3']);
    expect(q('.dwqp-sub-caption').map((e) => e.textContent)).toEqual(['Inner Sample']);
  });

  it('legs under the current sub-row read 3b.1 3b.2, never a bare letter', async () => {
    const { redraw, q, directions, setNav } = await make(true);
    setNav(questRoute(0));
    directions.toggle(QID, 2, 1);
    redraw(wrapped());
    const legs = q('.dwqp-legs');
    expect(legs).toHaveLength(1);
    expect(legs[0]!.dataset.legs).toBe('3b');
    const labels = q('.dwqp-leg-n').map((e) => e.textContent);
    expect(labels.slice(0, 2)).toEqual(['3b.1', '3b.2']);
    expect(labels.every((l) => /^3b\.\d+$/.test(l ?? ''))).toBe(true);
    // the leg box sits right after the current sub-row
    expect(legs[0]!.previousElementSibling).toBe(q('.dwqp-sub')[1]);
  });

  it('a step with no sub-steps keeps 2a 2b legs', async () => {
    const { redraw, q, directions, setNav } = await make(true);
    setNav(questRoute(0));
    directions.toggle(QID, 1);
    redraw(plain());
    expect(q('.dwqp-leg-n').map((e) => e.textContent).slice(0, 2)).toEqual(['2a', '2b']);
    expect(q('.dwqp-sub')).toHaveLength(0);
  });

  it('the Directions button is on the current sub-row only', async () => {
    const { redraw, q } = await make(true);
    redraw(wrapped());
    const btns = q('[data-directions]');
    expect(btns).toHaveLength(1);
    expect(btns[0]!.closest('.dwqp-sub')?.getAttribute('data-sub')).toBe('1');
  });

  it('clicking the sub-row Directions button asks for Directions on that sub-step', async () => {
    const { redraw, q, directions } = await make(true);
    redraw(wrapped());
    q('[data-directions]')[0]!.click();
    expect(directions.step).toEqual({ questId: QID, stepIndex: 2, subIndex: 1 });
  });

  it('a sub-step change ends Directions', () => {
    const nav: NavState = questRoute(0);
    const d = new QuestDirections({ nav: () => nav, start: () => true, stop: () => {}, now: () => 0, tripRunning: () => false });
    d.toggle(QID, 2, 0);
    d.sync(QID, 2, 0);
    expect(d.active).toBe(true);
    expect(d.step).toEqual({ questId: QID, stepIndex: 2, subIndex: 0 });
    d.sync(QID, 2, 1);
    expect(d.active).toBe(false);
  });

  it('the pin watch passes the current sub-step to Directions', () => {
    const t = wrapped();
    expect(currentSubIndexOfState(t)).toBe(1);
    expect(currentSubIndexOfState(wrapped(null))).toBe(-1);
    expect(currentSubIndexOfState(plain())).toBe(-1);
    expect(currentSubIndexOfState(null)).toBe(-1);
    const seen: Array<[string, number, number]> = [];
    const directions = { pinFor: (base: unknown, q: string, s: number, sub: number) => { seen.push([q, s, sub]); return base as null; } };
    const w = new QuestPinWatch({ store: { tracker: t, disabled: false } as never, panel: { pinHidden: false } as never, isDreamWeave: () => true, directions } as never);
    w.get();
    expect(seen).toEqual([[QID, 2, 1]]);
  });

  it('collapsed view shows the wrap step and the current sub-row only', async () => {
    const { redraw, q } = await make(false);
    redraw(wrapped());
    expect(q('.dwqp-step').map(rowKey)).toEqual(['2', 's1']);
  });

  it('marking a sub-row sends op 6 with page 0x0202', async () => {
    const sent: Array<[number, string]> = [];
    const { redraw, q } = await make(true, (page, id) => { sent.push([page, id]); return true; });
    redraw(wrapped());
    q('.dwqp-sub[data-sub="1"] .dwqp-step-btn')[0]!.click();
    expect(sent).toEqual([[0x0202, QID]]);
    expect(subStepPage(2, 1)).toBe(0x0202);
  });
});

describe('sub-step labels and a wrapped step with no current sub-step', () => {
  it('a 27th sub-row is labelled 3aa, after 3z', () => {
    const steps = Array.from({ length: 27 }, (_, i) => step({ text: `Sub ${i}` }));
    const view = buildTrackerView(wrapped({ ...SUB, currentSub: 26, steps }), false, 0);
    const subs = visibleSteps(view, buildStepsView(view, true), true).filter((v) => v.sub);
    expect(subs).toHaveLength(27);
    expect(subs[25]!.sub!.label).toBe('3z');
    expect(subs[26]!.sub!.label).toBe('3aa');
  });

  it('collapsed with no current sub-step shows only the wrapper step, and the Directions button stays on it', async () => {
    const { redraw, q } = await make(false);
    redraw(wrapped({ ...SUB, currentSub: null, steps: [step({ text: 'A' }), step({ text: 'B' }), step({ text: 'C' })] }));
    expect(q('.dwqp-step').map(rowKey)).toEqual(['2']);
    const btns = q('[data-directions]');
    expect(btns).toHaveLength(1);
    expect(btns[0]!.closest('.dwqp-step')?.getAttribute('data-step')).toBe('2');
  });
});

describe('buildLegBox label styles', () => {
  it('letter style is the default; number style joins with a dot', () => {
    const s = questRoute(0);
    const labels = (box: ReturnType<typeof buildLegBox>) => (box && box.kind === 'route' ? box.rows.map((r) => r.label) : []);
    expect(labels(buildLegBox('2', s)).slice(0, 2)).toEqual(['2a', '2b']);
    expect(labels(buildLegBox('3b', s, 'number')).slice(0, 2)).toEqual(['3b.1', '3b.2']);
  });
});
