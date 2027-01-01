/**
 * Dev preview of the in-game guides over a still picture: `?view=offer|player|menu|tip`. The real host, strip, player,
 * menu and tip card, with an invented clip set. `?bg=` and `?still=` name pictures for the world and the video. Nothing
 * plays and nothing is stored. Not part of the build.
 */
import { createAutoPlayHud } from '../../autoplay/AutoPlayHud.js';
import { buildHudIcons } from '../../reportissue/ReportIssueForm.js';
import { WORLD_ENTRY_DELAY_MS } from '../../tips/engine.js';
import { configureTips, notify } from '../../tips/index.js';
import type { Clip, ClipSet, GuideList } from '../contract.js';
import { configureGuides, toggleHelpMenu } from '../inGame.js';
import { openGuidesPanel } from '../panel.js';

const params = new URLSearchParams(location.search);
const view = params.get('view') ?? 'offer';
const bg = params.get('bg');
if (bg) document.body.style.backgroundImage = `url("${bg}")`;

const HASH = '0'.repeat(64);
const clip = (id: string, lead: string, text: string, seconds: number, when: Clip['when'], extra: Partial<Clip> = {}): Clip =>
  ({ id, lead, text, seconds, when, file: `${HASH}.mp4`, poster: `${HASH}.jpg`, video: 'hd1yMHUNMFU', at: 674, ...extra });
const set: ClipSet = {
  v: 1,
  clips: [
    clip('town', 'Your first town', 'starter quests', 23, { on: 'town' }, { maxLevel: 20 }),
    clip('kill-tasks', 'Kill Tasks window', 'new in the Dec 27 patch', 31, { on: 'window', window: 'killTasks' }, { patch: '2026-12-27' }),
    clip('level-up', 'Level up', 'spending experience', 48, { on: 'none' }, { maxLevel: 20, tips: ['levelup'] }),
  ],
};

const guideList: GuideList = {
  v: 1,
  series: [{ id: 'levels', videos: [{ id: 'hd1yMHUNMFU', title: 'Quests, Travel, Class Abilities', levelMin: 1, levelMax: 10, seconds: 900, date: '2026-12-20', thumb: '/none.jpg', url: 'https://www.youtube.com/watch?v=hd1yMHUNMFU', read: null }] }],
};
const fakeGuides = { cached: () => guideList, load: async () => guideList };

const memory = new Map<string, string>();
const storage = (): Storage => ({ getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => { memory.set(k, v); } }) as unknown as Storage;
let now = 0;
const timers = { setInterval: () => 1, clearInterval: () => {}, raf: () => 1, caf: () => {} };
let landblock: number | null = null;

const host = configureGuides({
  doc: document, storage, now: () => now, timers,
  game: { combatStance: () => false, characterLevel: () => 5, landblock: () => landblock, openReport: () => {}, openGuides: openGuidesPanel, guides: fakeGuides },
  fetchLike: async () => ({ ok: true, json: async () => set }),
  openUrl: () => {},
});
configureTips({ doc: document, storage, now: () => now, timers, keys: () => [] });
const hud = createAutoPlayHud(document, document.body, { setRun: () => {}, extraIcons: buildHudIcons(document, { marketOrigin: '', openMarketPage: () => {}, openHelp: toggleHelpMenu }) });
hud.setVisible(true);

/** The tip card's anchor, where the toolbar's character button would be. */
if (view === 'tip') {
  const anchor = document.createElement('div');
  anchor.id = 'tb-char';
  anchor.style.cssText = 'position:fixed;left:1112px;top:700px;width:34px;height:34px';
  document.body.appendChild(anchor);
}

const settle = (): Promise<void> => new Promise((r) => { setTimeout(r, 0); });

async function run(): Promise<void> {
  if (view === 'tip') memory.set('dreamweave.tips.v1', JSON.stringify({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] }));
  if (view === 'tip') configureTips({ doc: document, storage, now: () => now, timers, keys: () => [] });
  notify({ type: 'worldEntered' });
  await settle();
  if (view === 'tip') {
    notify({ type: 'level', oldLevel: 4, newLevel: 5 });
    now += WORLD_ENTRY_DELAY_MS;
    notify({ type: 'chatSent' });
    return;
  }
  landblock = 0xa9b4;
  host.pump();
  if (view === 'offer') return;
  if (view === 'player') {
    document.querySelector<HTMLButtonElement>('#dw-guide-strip .dwg-watch')?.click();
    const video = document.querySelector('video');
    if (video) {
      video.removeAttribute('src');
      video.poster = params.get('still') ?? '';
      document.querySelector('#dw-guide-player .dwg-paused')?.setAttribute('hidden', '');
    }
    return;
  }
  // The menu: both offers missed, then opened.
  document.querySelector<HTMLButtonElement>('#dw-guide-strip [aria-label="Not now"]')?.click();
  host.moment({ type: 'window', window: 'killTasks' });
  document.querySelector<HTMLButtonElement>('#dw-guide-strip [aria-label="Not now"]')?.click();
  document.querySelector<HTMLButtonElement>('.dwap-help')?.click();
}

void run();
