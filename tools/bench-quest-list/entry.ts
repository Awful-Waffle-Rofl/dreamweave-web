/**
 * Browser-side entry of tools/bench-quest-list.ts: mounts the REAL QuestLogPanel with 1,200 synthetic catalog entries (4 reward lines each)
 * and times one first render, one search keystroke redraw and one status refresh redraw. Bundled by esbuild into a scratch page; never part of the game bundle.
 */
import { QuestLogPanel } from '../../packages/renderer/src/dreamweave/quests/QuestLogPanel.js';
import { parseListPrefs } from '../../packages/renderer/src/dreamweave/quests/questListModel.js';
import { buildLogView } from '../../packages/renderer/src/dreamweave/quests/questLogPanelModel.js';
import type { LogEntry } from '../../packages/renderer/src/dreamweave/quests/questTracker.js';

const NOW = 1_795_000_000;
const N = 1200;
const make = (round: number): LogEntry[] => Array.from({ length: N }, (_, i): LogEntry => ({
  primary: false, started: (i + round) % 11 === 0, complete: i % 5 === 0, cooldown: false, exclusive: i % 7 === 0, eligible: true, tier: 1,
  levelMin: i % 120, levelMax: 0, availableAtUnix: 0, questId: `quest_${i}`, title: `Synthetic Quest ${i}`, kind: 'once', maxSolvesReached: false,
  reward: { status: 'derived', random: i % 3 === 0, varies: false, partial: false, lines: ['1,000 XP', 'A Sword of Testing', 'One of 3: A, B, C', 'Plus 5 pyreals'] },
  // Every 10th open row is Locked behind the quest before it (v4), so the bench also measures the reason walk and the dimmed rows.
  ...(i % 10 === 3 && i % 5 !== 0 ? { locked: true, requiresGuides: [`quest_${i - 1}`] } : {}),
  categories: (1 << (i % 29)) >>> 0 | (i % 3 === 0 ? 1 << ((i * 7) % 29) : 0), // a spread of reward bits so the Rewards filter has rows to keep and drop
  giverName: 'Giver', group: i % 5 === 0 ? 'complete' : (i + round) % 11 === 0 ? 'progress' : 'notStarted',
}));

const median = (a: number[]): number => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const frame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()));
const settle = async (): Promise<void> => { await frame(); await frame(); };

(window as unknown as { runBench: () => Promise<unknown> }).runBench = async () => {
  const first: number[] = [];
  const search: number[] = [];
  const status: number[] = [];
  const rewards: number[] = [];
  const rewardsRows: number[] = [];
  const firstPaint: number[] = [];
  for (let run = 0; run < 10; run++) {
    document.body.innerHTML = '';
    let entries = make(0);
    const panel = new QuestLogPanel(document, document.body, {
      randomFiltered: () => false, supportsRandomFiltered: () => false,
      requestPage: () => true, track: () => {}, random: () => {}, requestList: () => true, playerLevel: () => 60,
      loadPosition: () => null, savePosition: () => {}, isDisabled: () => false, loadPrefs: () => parseListPrefs(null),
    });
    panel.open();
    let rev = 1;
    const update = (): void => panel.update(rev * 1000, rev++, () => buildLogView(null, 0), false, () => ({ entries, serverNowUnix: NOW }));
    // The state the list holds when the player opens it with a cached catalog: time until the rows exist (script) and until painted.
    let t0 = performance.now();
    update();
    first.push(performance.now() - t0);
    await settle();
    firstPaint.push(performance.now() - t0);
    await settle();
    const input = document.querySelector('.dwql-search') as HTMLInputElement;
    // Applying one search: the input event, then Enter, which applies at once so the rebuild itself is inside the timed region (a bare input event only arms the 120 ms debounce).
    input.value = 'Quest 1';
    t0 = performance.now();
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    search.push(performance.now() - t0);
    await new Promise((r) => setTimeout(r, 200)); // past any leftover debounce
    await settle();
    // A status refresh: the same catalog with a few changed records, delivered as a new array (revision moves).
    input.value = '';
    input.dispatchEvent(new Event('input'));
    await new Promise((r) => setTimeout(r, 200));
    await settle();
    entries = make(1);
    t0 = performance.now();
    update();
    status.push(performance.now() - t0);
    await settle();
    // The Rewards filter: open the popover, turn three chips on (each click redraws the list) and time the three clicks together, then the painted frame.
    (document.querySelector('.dwql-funnel') as HTMLElement).click();
    t0 = performance.now();
    for (const bit of [0, 5, 20]) (document.querySelector(`.dwql-rchip[data-bit="${bit}"]`) as HTMLElement).click();
    rewards.push(performance.now() - t0);
    rewardsRows.push(document.querySelectorAll('.dwql-row').length);
    await settle();
  }
  return {
    rows: document.querySelectorAll('.dwql-row').length,
    firstRenderMs: median(first), firstRenderPaintedMs: median(firstPaint), searchApplyMs: median(search), statusRefreshMs: median(status), rewardsThreeChipsMs: median(rewards), rewardsRowsAfter: median(rewardsRows),
    all: { first, firstPaint, search, status, rewards },
  };
};
