/**
 * Guides & news in the game, on a happy-dom page: the strip, the player, the Help menu, the tip card's "Show me" and the
 * host that joins them to the tips' events. The game's keyboard is stood in for by a bubble listener on the body (where
 * CameraController binds) and one on the document (main.ts's).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CombatMode } from '@ac/shared';
import { loadDomWindow } from './_harness/dom.js';
import { createAutoPlayHud } from '../packages/renderer/src/dreamweave/autoplay/AutoPlayHud.js';
import { clearAccountLevel, setAccountBestLevel } from '../packages/renderer/src/dreamweave/guides/accountLevel.js';
import { HELP_MENU_ROOT_ID, PLAYER_ROOT_ID, STRIP_ROOT_ID } from '../packages/renderer/src/dreamweave/guides/chrome.js';
import { OFFER_MS } from '../packages/renderer/src/dreamweave/guides/clipEngine.js';
import { CLIPS_STORE_KEY } from '../packages/renderer/src/dreamweave/guides/clipStore.js';
import type { Clip, ClipSet, GuideList } from '../packages/renderer/src/dreamweave/guides/contract.js';
import { GUIDES_PANEL_ID, openGuidesPanel } from '../packages/renderer/src/dreamweave/guides/panel.js';
import { createHelpIcon, HELP_COPY } from '../packages/renderer/src/dreamweave/guides/helpMenu.js';
import { configureGuides, guideNameFor, resetGuidesHost, type GuideGame } from '../packages/renderer/src/dreamweave/guides/inGame.js';
import { PLAYER_FAILED } from '../packages/renderer/src/dreamweave/guides/player.js';
import { placeStrip, type StripRect } from '../packages/renderer/src/dreamweave/guides/strip.js';
import { configureTips, notify, notifyLevel, resetTips, resetTipsHost, setTipsEnabled, showTipsNotice } from '../packages/renderer/src/dreamweave/tips/index.js';
import { setTipsTargetModeProbe } from '../packages/renderer/src/dreamweave/tips/index.js';
import { REPORT_FORM_ROOT_ID } from '../packages/renderer/src/dreamweave/reportissue/ReportIssueForm.js';
import { setPatchClipsEnabled } from '../packages/renderer/src/dreamweave/guides/inGame.js';
import { showWebPage } from '../packages/renderer/src/dreamweave/webpages/showWebPage.js';
import { WORLD_ENTRY_DELAY_MS } from '../packages/renderer/src/dreamweave/tips/engine.js';
import { TIPS_ROOT_ID } from '../packages/renderer/src/dreamweave/tips/view.js';
import { TIPS_STORE_KEY } from '../packages/renderer/src/dreamweave/tips/store.js';

const HASH = 'b'.repeat(64);
function clip(id: string, when: Clip['when'], extra: Partial<Clip> = {}): Clip {
  return { id, lead: `Lead ${id}`, text: `text ${id}`, file: `${HASH}.mp4`, poster: `${HASH}.jpg`, seconds: 23, video: 'hd1yMHUNMFU', at: 674, when, ...extra };
}
const TOWN = clip('town', { on: 'town' }, { maxLevel: 20, lead: 'Your first town', text: 'starter quests' });
const ACADEMY = clip('academy', { on: 'academy' }, { maxLevel: 20 });
const VENDOR = clip('vendor', { on: 'vendor' }, { maxLevel: 20 });
const KT = clip('killtasks', { on: 'window', window: 'map' }, { patch: '2026-12-27' });
const WELCOME = clip('welcome-clip', { on: 'none' }, { maxLevel: 20, tips: ['welcome'], seconds: 48 });

const OUTSIDE = 0xa9b4;
const ACADEMY_LB = 0x7203;

afterEach(() => { resetGuidesHost(); resetTipsHost(); clearAccountLevel(); });

function rect(el: Element, r: { left: number; top: number; width: number; height: number }): void {
  el.getBoundingClientRect = () => ({ ...r, right: r.left + r.width, bottom: r.top + r.height, x: r.left, y: r.top, toJSON: () => ({}) }) as DOMRect;
}

async function page(clips: Clip[] | null = [TOWN, ACADEMY, VENDOR, KT], o: { level?: number | null; landblock?: number | null; stored?: Record<string, string> } = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1366, innerHeight: 768 });
  const doc = win.document as Document;
  const calls = { play: 0, pause: 0, load: 0, fetch: [] as string[], opened: [] as string[], report: 0, guides: [] as (number | null)[] };
  // happy-dom plays nothing: record what the player asks of the element.
  const proto = win.HTMLMediaElement.prototype;
  Object.defineProperty(proto, 'play', { configurable: true, value: function (this: { _paused?: boolean; dispatchEvent(e: unknown): void }) { calls.play++; this._paused = false; this.dispatchEvent(new win.Event('play')); return Promise.resolve(); } });
  Object.defineProperty(proto, 'pause', { configurable: true, value: function (this: { _paused?: boolean; dispatchEvent(e: unknown): void }) { calls.pause++; this._paused = true; this.dispatchEvent(new win.Event('pause')); } });
  Object.defineProperty(proto, 'paused', { configurable: true, get: function (this: { _paused?: boolean }) { return this._paused !== false; } });
  Object.defineProperty(proto, 'load', { configurable: true, value: () => { calls.load++; } });

  const store = new Map(Object.entries(o.stored ?? {}));
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } } as unknown as Storage;

  let now = 0;
  const timers = new Map<number, { cb: () => void; ms: number }>();
  let handle = 0;
  const setInterval = (cb: () => void, ms: number): number => { timers.set(++handle, { cb, ms }); return handle; };
  const clearInterval = (h: number): void => { timers.delete(h); };

  const game = { stance: false, level: o.level === undefined ? 5 : o.level, landblock: o.landblock === undefined ? null : o.landblock };
  const guides: GuideList = {
    v: 1,
    series: [{ id: 'levels', videos: [{ id: 'hd1yMHUNMFU', title: 'Quests, Travel, Class Abilities', levelMin: 1, levelMax: 10, seconds: 900, date: '2026-12-20', thumb: '/t.jpg', url: 'https://www.youtube.com/watch?v=hd1yMHUNMFU', read: null }] }],
  };
  const probes: GuideGame = {
    combatStance: () => game.stance,
    characterLevel: () => game.level,
    landblock: () => game.landblock,
    openReport: () => { calls.report++; },
    openGuides: (d, h, g) => { calls.guides.push(g.level); return openGuidesPanel(d, h, { ...g, source: { cached: () => guides, load: async () => guides, thumbnail: async () => null } }); },
    guides: { cached: () => null, load: async () => guides },
  };

  // The HUD row, with the Help icon where the drawing has it.
  const row = doc.createElement('div');
  const slot = (el: HTMLElement, left: number): HTMLElement => {
    const s = doc.createElement('div');
    s.className = 'dwap-slot';
    rect(s, { left, top: 36, width: 36, height: 36 });
    rect(el, { left, top: 36, width: 36, height: 36 });
    s.appendChild(el);
    row.appendChild(s);
    return s;
  };
  const help = createHelpIcon(doc, (b) => host.toggleHelp(b));
  slot(help, 65);
  doc.body.appendChild(row);

  const game1: string[] = [];
  doc.body.addEventListener('keydown', (e) => game1.push((e as KeyboardEvent).code));
  const gameDoc: string[] = [];
  doc.addEventListener('keydown', (e) => gameDoc.push((e as KeyboardEvent).code));

  const host = configureGuides({
    doc, game: probes, storage: () => storage, now: () => now, timers: { setInterval, clearInterval },
    fetchLike: async (url) => { calls.fetch.push(url); return { ok: clips !== null, json: async () => ({ v: 1, clips } satisfies { v: 1; clips: Clip[] | null }) as ClipSet }; },
    openUrl: (url) => calls.opened.push(url),
  });
  // The tips poll on their own timers, so `timers` counts only the guides'.
  const tipTimers = new Map<number, () => void>();
  configureTips({
    doc, storage: () => storage, now: () => now,
    timers: { setInterval: (cb) => { tipTimers.set(++handle, cb); return handle; }, clearInterval: (h) => { tipTimers.delete(h); }, raf: () => 1, caf: () => {} },
  });

  const flush = async (): Promise<void> => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  /** Move the clock and run every live timer, as the page would. */
  const tick = (ms = 0): void => { now += ms; for (const cb of [...tipTimers.values()]) cb(); for (const t of [...timers.values()]) t.cb(); };
  const enter = async (): Promise<void> => { notify({ type: 'worldEntered' }); await flush(); };

  const strip = (): HTMLElement | null => doc.getElementById(STRIP_ROOT_ID);
  const player = (): HTMLElement | null => doc.getElementById(PLAYER_ROOT_ID);
  const menu = (): HTMLElement | null => doc.getElementById(HELP_MENU_ROOT_ID);
  const press = (el: Element): boolean => {
    const down = new win.MouseEvent('mousedown', { bubbles: true, cancelable: true });
    el.dispatchEvent(down);
    (el as HTMLElement).click();
    return down.defaultPrevented;
  };
  const key = (code: string, k = code): void => { (doc.activeElement ?? doc.body).dispatchEvent(new win.KeyboardEvent('keydown', { code, key: k, bubbles: true, cancelable: true })); };
  const menuItems = (): string[] => [...(menu()?.querySelectorAll('.dwg-item .dwg-name') ?? [])].map((e) => e.textContent ?? '');
  const menuItem = (name: string): HTMLButtonElement => [...menu()!.querySelectorAll<HTMLButtonElement>('.dwg-item')].find((b) => b.querySelector('.dwg-name')?.textContent === name)!;
  const stored = (): { offered: string[]; offeredNew: string[]; patchOff: boolean } => JSON.parse(store.get(CLIPS_STORE_KEY) ?? '{"offered":[],"offeredNew":[],"patchOff":false}');

  return { win, doc, host, game, calls, timers, tick, flush, enter, strip, player, menu, press, key, menuItems, menuItem, stored, help, slot, game1, gameDoc, storage };
}

describe('the strip', () => {
  it('offers the town clip beside the Help icon, loads the set once, and goes after 15 s into "Right now"', async () => {
    const p = await page();
    await p.enter();
    expect(p.strip()).toBeNull();
    p.game.landblock = OUTSIDE;
    p.tick(1000);
    const s = p.strip()!;
    expect(s.textContent).toBe('Your first town: starter questsWatch, 23 sec');
    expect(s.querySelector('[aria-label="Not now"]')).not.toBeNull();
    expect([s.style.left, s.style.top, s.style.height, s.dataset.joined]).toEqual(['100px', '36px', '36px', 'true']);
    expect(p.help.classList.contains('dwg-joined')).toBe(true);
    p.tick(OFFER_MS - 1);
    expect(p.strip()).not.toBeNull();
    p.tick(1);
    expect(p.strip()).toBeNull();
    expect(p.help.classList.contains('dwg-joined')).toBe(false);
    p.help.click();
    expect(p.menuItems()[0]).toBe('Your first town');
    notify({ type: 'worldLeft' });
    await p.enter();
    expect(p.calls.fetch).toEqual(['/guides/v1/clips.json']);
  });

  it('goes after the Quests icon once that is on screen, never over it', async () => {
    const p = await page();
    await p.enter();
    p.game.landblock = OUTSIDE;
    p.tick(1000);
    const quests = p.doc.createElement('button');
    p.slot(quests, 107);
    p.tick(250);
    expect([p.strip()!.style.left, p.strip()!.dataset.joined]).toEqual(['149px', 'false']);
  });

  it('places: joined, after the last icon, and under the row when the window is too narrow', () => {
    const r = (left: number): StripRect => ({ left, top: 36, width: 36, height: 36, right: left + 36, bottom: 72 });
    expect(placeStrip(r(65), [r(8), r(65)], 300, 1366)).toEqual({ left: 100, top: 36, joined: true });
    expect(placeStrip(r(65), [r(65), r(107), r(149)], 300, 1366)).toEqual({ left: 191, top: 36, joined: false });
    expect(placeStrip(r(65), [r(65)], 300, 360)).toEqual({ left: 52, top: 78, joined: false });
  });

  it('tells the academy from the town by the landblock', async () => {
    const p = await page();
    await p.enter();
    p.game.landblock = ACADEMY_LB;
    p.tick(1000);
    expect(p.strip()!.textContent).toContain('Lead academy');
    p.press(p.strip()!.querySelector('[aria-label="Not now"]')!);
    expect(p.strip()).toBeNull();
    p.game.landblock = OUTSIDE;
    p.tick(1000);
    expect(p.strip()!.textContent).toContain('Your first town');
  });

  it('offers a veteran account nothing for a fresh low character, and a level-less login waits', async () => {
    setAccountBestLevel(150);
    const p = await page(undefined, { level: 1 });
    await p.enter();
    p.game.landblock = OUTSIDE;
    p.tick(1000);
    notify({ type: 'vendorOpened' });
    expect(p.strip()).toBeNull();
    expect(p.stored().offeredNew).toEqual([]);
    expect(p.timers.size).toBe(0); // nothing left to watch for

    clearAccountLevel();
    const q = await page(undefined, { level: null });
    await q.enter();
    notify({ type: 'vendorOpened' });
    expect(q.strip()).toBeNull();
    q.game.level = 3;
    q.tick(250);
    expect(q.strip()!.textContent).toContain('Lead vendor');
  });

  it('a stored corrupt list still offers; no set offers nothing, shows no error and leaves the Help menu', async () => {
    const p = await page(undefined, { stored: { [CLIPS_STORE_KEY]: '{oops' } });
    await p.enter();
    notify({ type: 'vendorOpened' });
    expect(p.strip()).not.toBeNull();

    const q = await page(null);
    await q.enter();
    q.game.landblock = OUTSIDE;
    q.tick(1000);
    notify({ type: 'vendorOpened' });
    expect(q.strip()).toBeNull();
    expect(q.timers.size).toBe(0);
    q.help.click();
    expect(q.menuItems()).toEqual([HELP_COPY.guides, HELP_COPY.discord, HELP_COPY.tipsAgain, HELP_COPY.report]);
    expect(q.menu()!.textContent).not.toContain(HELP_COPY.rightNow);
  });

  it('a stance and a game dialog hold it back; the login load of the level is no level up', async () => {
    const LEVEL = clip('lv', { on: 'levelUp' }, { maxLevel: 20 });
    const p = await page([VENDOR, LEVEL]);
    await p.enter();
    p.game.stance = true;
    notify({ type: 'vendorOpened' });
    p.tick(60_000);
    expect(p.strip()).toBeNull();
    const dialog = p.doc.createElement('div');
    dialog.className = 'ac-dialog-plate';
    rect(dialog, { left: 0, top: 0, width: 100, height: 100 });
    p.doc.body.appendChild(dialog);
    p.game.stance = false;
    p.tick(250);
    expect(p.strip()).toBeNull();
    dialog.remove();
    p.tick(250);
    expect(p.strip()!.textContent).toContain('Lead vendor');
    p.press(p.strip()!.querySelector('[aria-label="Not now"]')!);
    notifyLevel(false, 1, 12);
    expect(p.strip()).toBeNull();
    notifyLevel(true, 12, 13);
    expect(p.strip()!.textContent).toContain('Lead lv');
  });

  it('the map panel opening is its window moment', async () => {
    const p = await page();
    await p.enter();
    notify({ type: 'panel', key: 'map', show: false });
    expect(p.strip()).toBeNull();
    notify({ type: 'panel', key: 'map', show: true });
    expect(p.strip()!.textContent).toContain('Lead killtasks');
  });
});

describe('the player', () => {
  async function watching() {
    const p = await page();
    await p.enter();
    notify({ type: 'vendorOpened' });
    const watch = p.strip()!.querySelector<HTMLButtonElement>('.dwg-watch')!;
    watch.focus();
    const prevented = p.press(watch);
    return { p, prevented };
  }

  it('opens on the click with our own video at 60 percent, and the game keeps the keyboard', async () => {
    // (The guide list is asked for only now, when a clip is opened.)
    const { p, prevented } = await watching();
    expect(prevented).toBe(true);
    expect(p.strip()).toBeNull();
    expect(p.doc.activeElement).toBe(p.doc.body);
    const video = p.player()!.querySelector('video')!;
    expect(video.getAttribute('src')).toBe(`/guides/v1/${HASH}.mp4`);
    expect(video.getAttribute('poster')).toBe(`/guides/v1/${HASH}.jpg`);
    expect(video.volume).toBeCloseTo(0.6);
    expect(video.hasAttribute('controls')).toBe(false);
    expect(video.hasAttribute('tabindex')).toBe(false);
    expect(p.calls.play).toBe(1);
    const link = p.player()!.querySelector('a')!;
    await p.flush(); // the guide list names it
    expect([link.getAttribute('href'), link.textContent, link.getAttribute('target')]).toEqual(['https://www.youtube.com/watch?v=hd1yMHUNMFU&t=674s', 'Whole guide: Level 1 to 10', '_blank']);
    // Pause and resume by the picture.
    expect(p.press(video)).toBe(true);
    expect(video.paused).toBe(true);
    expect(p.doc.activeElement).toBe(p.doc.body);
    p.press(video);
    expect(video.paused).toBe(false);
    p.key('Space', ' ');
    p.key('ArrowUp');
    expect(p.game1).toEqual(['Space', 'ArrowUp']);
    expect(p.gameDoc).toEqual(['Space', 'ArrowUp']);
    // Close.
    const close = p.player()!.querySelector<HTMLButtonElement>('[aria-label="Close"]')!;
    close.focus();
    expect(p.press(close)).toBe(true);
    expect(p.player()).toBeNull();
    expect(p.doc.activeElement).toBe(p.doc.body);
    expect(video.hasAttribute('src')).toBe(false);
    expect(p.calls.load).toBe(1);
    // Watched: not in "Right now".
    p.help.click();
    expect(p.menu()!.textContent).not.toContain(HELP_COPY.rightNow);
  });

  it('logout and leaving the world stop the video and release its source', async () => {
    for (const leave of ['host', 'event'] as const) {
      const { p } = await watching();
      const video = p.player()!.querySelector('video')!;
      const paused = p.calls.pause;
      if (leave === 'host') p.host.leave();
      else notify({ type: 'worldLeft' });
      expect(p.player()).toBeNull();
      expect(p.calls.pause).toBeGreaterThan(paused);
      expect(video.hasAttribute('src')).toBe(false);
      expect(video.hasAttribute('poster')).toBe(false);
      expect(p.timers.size).toBe(0);
    }
  });

  it('a file that will not load leaves one line and the YouTube link', async () => {
    const { p } = await watching();
    p.player()!.querySelector('video')!.dispatchEvent(new p.win.Event('error'));
    expect(p.player()!.querySelector('video')).toBeNull();
    expect(p.player()!.querySelector('.dwg-failed')!.textContent).toBe(PLAYER_FAILED);
    expect(p.player()!.querySelector('a')!.href).toContain('hd1yMHUNMFU');
  });

  it('is one at a time, drags by its title and stays on screen; no strip while it plays', async () => {
    const { p } = await watching();
    const root = p.player()!;
    expect([root.style.left, root.style.top]).toEqual(['938px', '262px']);
    rect(root, { left: 938, top: 262, width: 420, height: 318 });
    const head = root.querySelector('.dwg-head')!;
    const pointer = (type: string, x: number, y: number, buttons: number) => new p.win.PointerEvent(type, { bubbles: true, cancelable: true, button: 0, buttons, clientX: x, clientY: y });
    head.dispatchEvent(pointer('pointerdown', 950, 270, 1));
    p.doc.dispatchEvent(pointer('pointermove', -500, -500, 1));
    expect([root.style.left, root.style.top]).toEqual(['0px', '0px']);
    p.doc.dispatchEvent(pointer('pointerup', -500, -500, 0));
    p.doc.dispatchEvent(pointer('pointermove', 300, 300, 1));
    expect(root.style.left).toBe('0px');
    notify({ type: 'panel', key: 'map', show: true });
    expect(p.strip()).toBeNull();
    root.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click();
    expect(p.strip()!.textContent).toContain('Lead killtasks');
    p.strip()!.querySelector<HTMLButtonElement>('.dwg-watch')!.click();
    expect(p.doc.querySelectorAll(`#${PLAYER_ROOT_ID}`)).toHaveLength(1);
  });
});

describe('the Help menu', () => {
  async function opened() {
    const p = await page();
    await p.enter();
    notify({ type: 'vendorOpened' });
    p.tick(OFFER_MS);
    p.help.focus();
    p.help.click();
    return p;
  }

  it('lists the missed offer above the four rows, takes no focus and runs each row', async () => {
    const p = await opened();
    expect(p.menuItems()).toEqual(['Lead vendor', HELP_COPY.guides, HELP_COPY.discord, HELP_COPY.tipsAgain, HELP_COPY.report]);
    expect(p.menu()!.querySelector('.dwg-now .dwg-sub')!.textContent).toBe('Text vendor');
    expect(p.menu()!.querySelector('.dwg-len')!.textContent).toBe('23 sec');
    expect(p.help.getAttribute('aria-expanded')).toBe('true');
    expect(p.doc.activeElement).toBe(p.doc.body);
    p.press(p.menuItem(HELP_COPY.discord));
    expect(p.menu()).toBeNull();
    expect(p.calls.opened).toEqual(['https://discord.gg/p2h3yca4BD']);
    p.help.click();
    p.press(p.menuItem(HELP_COPY.report));
    expect(p.calls.report).toBe(1);
    p.help.click();
    p.press(p.menuItem(HELP_COPY.guides));
    expect(p.calls.guides).toEqual([5]);
    expect(p.doc.getElementById(GUIDES_PANEL_ID)).not.toBeNull();
    // Nothing is offered over the panel.
    notify({ type: 'panel', key: 'map', show: true });
    expect(p.strip()).toBeNull();
    p.doc.querySelector<HTMLButtonElement>(`#${GUIDES_PANEL_ID} .dwgp-x`)!.click();
    expect(p.strip()!.textContent).toContain('Lead killtasks');
    p.press(p.strip()!.querySelector('[aria-label="Not now"]')!);
    p.help.click();
    p.press(p.menuItem(HELP_COPY.guides));
    p.host.leave();
    expect(p.doc.getElementById(GUIDES_PANEL_ID)).toBeNull();
    await p.enter();
    p.help.click();
    expect(p.press(p.menuItem('Lead vendor'))).toBe(true);
    expect(p.player()).not.toBeNull();
    expect(p.doc.activeElement).toBe(p.doc.body);
    expect(p.help.getAttribute('aria-expanded')).toBe('false');
  });

  it('"Show new-player tips again" restarts the tips and forgets the new-player clips offered', async () => {
    const p = await opened();
    setTipsEnabled(false);
    expect(p.stored().offeredNew).toEqual(['vendor']);
    p.press(p.menuItem(HELP_COPY.tipsAgain));
    expect(p.stored().offeredNew).toEqual([]);
    expect(JSON.parse(p.storage.getItem(TIPS_STORE_KEY)!).disabled).toBe(false);
  });

  it('arrows move a highlight, Enter runs it, Escape closes; other keys stay the game\'s', async () => {
    const p = await opened();
    p.key('ArrowDown');
    p.key('ArrowDown');
    expect(p.menu()!.querySelector('.dwg-active .dwg-name')!.textContent).toBe(HELP_COPY.guides);
    p.key('ArrowUp');
    p.key('ArrowUp');
    expect(p.menu()!.querySelector('.dwg-active .dwg-name')!.textContent).toBe(HELP_COPY.report);
    p.key('KeyW', 'w');
    p.key('Space', ' ');
    expect(p.game1).toEqual(['KeyW', 'Space']);
    p.key('Enter');
    expect(p.calls.report).toBe(1);
    expect(p.menu()).toBeNull();
    p.help.click();
    p.key('Escape');
    expect(p.menu()).toBeNull();
    expect(p.game1).toEqual(['KeyW', 'Space']);
    expect(p.gameDoc).toEqual(['KeyW', 'Space']);
    p.key('ArrowUp');
    expect(p.game1).toEqual(['KeyW', 'Space', 'ArrowUp']);
  });

  it('closes on a press outside, on a second press of the icon, and on logout', async () => {
    const p = await opened();
    p.menu()!.dispatchEvent(new p.win.PointerEvent('pointerdown', { bubbles: true }));
    expect(p.menu()).not.toBeNull();
    p.doc.body.dispatchEvent(new p.win.PointerEvent('pointerdown', { bubbles: true }));
    expect(p.menu()).toBeNull();
    p.help.click();
    p.help.click();
    expect(p.menu()).toBeNull();
    p.help.click();
    p.host.leave();
    expect(p.menu()).toBeNull();
  });
});

describe('the tip card', () => {
  const card = (doc: Document) => doc.querySelector<HTMLElement>(`#${TIPS_ROOT_ID} .dwtip-card`);

  async function welcome(clips: Clip[], level = 5) {
    const p = await page(clips, { level });
    await p.enter();
    p.tick(WORLD_ENTRY_DELAY_MS);
    return p;
  }

  it('carries "Show me" with the owner\'s text untouched; pressing it is "Got it" and opens the player', async () => {
    const p = await welcome([WELCOME, VENDOR]);
    const show = card(p.doc)!.querySelector<HTMLButtonElement>('.dwtip-showme')!;
    expect(show.textContent).toBe('Show me, 48 sec');
    expect(card(p.doc)!.querySelector('.dwtip-body')!.textContent).toContain('Welcome to Dereth.');
    // One offer at a time: the strip waits for the card.
    notify({ type: 'vendorOpened' });
    p.tick(250);
    expect(p.strip()).toBeNull();
    show.focus();
    expect(p.press(show)).toBe(true);
    expect(p.doc.activeElement).toBe(p.doc.body);
    expect(card(p.doc)).toBeNull();
    expect(p.player()).not.toBeNull();
    expect(JSON.parse(p.storage.getItem(TIPS_STORE_KEY)!).seen).toContain('welcome');
    p.player()!.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click();
    p.strip()!.querySelector<HTMLButtonElement>('[aria-label="Not now"]')!.click();
    p.help.click();
    expect(p.menuItems()).not.toContain('Lead welcome-clip');
  });

  it('"Got it" lists the clip not watched; a veteran and a card with no clip get no button', async () => {
    const p = await welcome([WELCOME]);
    p.press(card(p.doc)!.querySelector('.dwtip-btn')!);
    p.help.click();
    expect(p.menuItems()[0]).toBe('Lead welcome-clip');

    const veteran = await welcome([WELCOME], 100);
    expect(card(veteran.doc)).not.toBeNull();
    expect(veteran.doc.querySelector('.dwtip-showme')).toBeNull();

    const plain = await welcome([VENDOR]);
    expect(card(plain.doc)).not.toBeNull();
    expect(plain.doc.querySelector('.dwtip-showme')).toBeNull();
  });

  it('a notice gets no button', async () => {
    const p = await page([WELCOME]);
    await p.enter();
    resetTips();
    setTipsEnabled(false);
    showTipsNotice({ title: 'Slow', body: 'A slow machine.', anchor: 'none', onShown: () => {} });
    expect(card(p.doc)!.textContent).toContain('A slow machine.');
    expect(p.doc.querySelector('.dwtip-showme')).toBeNull();
  });
});

describe('the hooks beside it', () => {
  it('the auto-play details panel reports the player opening it, not closing it', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1366, innerHeight: 768 });
    const doc = win.document as Document;
    let opened = 0;
    const hud = createAutoPlayHud(doc, doc.body, { setRun: () => {}, onDetailsOpened: () => { opened++; } });
    const more = doc.querySelector<HTMLButtonElement>('.dwap-more')!;
    more.click();
    more.click();
    expect(opened).toBe(1);
    hud.dispose();
  });

  it('names a clip\'s whole video from the guide list', () => {
    const video = (id: string, over: Partial<GuideList['series'][0]['videos'][0]>) =>
      ({ id, title: 'The Drift Network', levelMin: null, levelMax: null, seconds: 1, date: '2026-12-27', thumb: '/t.jpg', url: 'https://y.test', read: null, ...over });
    const list: GuideList = { v: 1, series: [
      { id: 'levels', videos: [video('zero', { levelMin: 0, levelMax: 0 })] },
      { id: 'features', videos: [video('drift', {})] },
      { id: 'patches', videos: [video('patch', {})] },
    ] };
    expect(['zero', 'drift', 'patch', 'unknown'].map((id) => guideNameFor(list, id))).toEqual(['Level 0', 'The Drift Network', 'Dec 27 patch notes', null]);
    expect(guideNameFor(null, 'zero')).toBeNull();
  });
});

describe('review fixes in the game', () => {
  /** A strip up for the vendor clip. */
  async function up() {
    const p = await page();
    await p.enter();
    notify({ type: 'vendorOpened' });
    expect(p.strip()).not.toBeNull();
    return p;
  }

  it('G2: a row lit by the mouse is not armed once the pointer has left the menu', async () => {
    const p = await up();
    p.help.click();
    p.menuItem(HELP_COPY.report).dispatchEvent(new p.win.Event('pointerenter'));
    p.menu()!.dispatchEvent(new p.win.Event('pointerleave'));
    p.key('Enter');
    expect(p.calls.report).toBe(0);
    expect(p.gameDoc).toContain('Enter');
  });

  it('G3: an interrupted strip keeps the time it had left', async () => {
    const p = await up();
    p.tick(OFFER_MS - 5000);
    p.game.stance = true;
    p.tick(250);
    expect(p.strip()).toBeNull();
    p.game.stance = false;
    p.tick(250);
    expect(p.strip()).not.toBeNull();
    p.tick(5500);
    expect(p.strip()).toBeNull();
  });

  it('G4: a page window is reported once its panel is up, and not for a second click', async () => {
    const order: string[] = [];
    await showWebPage({ request: async () => ({ ok: true as const, code: 'x' }), open: () => order.push('open'), opened: () => order.push('opened') });
    await showWebPage({ request: async () => ({ ok: false as const, why: 'busy' }), open: () => order.push('open'), opened: () => order.push('opened') });
    expect(order).toEqual(['open', 'opened']);
  });

  it('G5: "?" with a strip up lists that offer under "Right now"', async () => {
    const p = await up();
    p.help.click();
    expect(p.strip()).toBeNull();
    expect(p.menuItems()[0]).toBe('Lead vendor');
  });

  it('G7: the set is fetched when wired, and again at a world entry only after a failure', async () => {
    const good = await page();
    expect(good.calls.fetch).toHaveLength(1);
    await good.enter();
    expect(good.calls.fetch).toHaveLength(1);
    const bad = await page(null);
    await bad.flush();
    await bad.enter();
    expect(bad.calls.fetch).toHaveLength(2);
  });

  it('target mode and the report form hold a strip back', async () => {
    for (const block of ['target', 'report'] as const) {
      const p = await page();
      await p.enter();
      let targeting = block === 'target';
      setTipsTargetModeProbe(() => targeting);
      const form = p.doc.createElement('div');
      form.id = REPORT_FORM_ROOT_ID;
      if (block === 'report') p.doc.body.append(form);
      notify({ type: 'vendorOpened' });
      expect(p.strip()).toBeNull();
      targeting = false;
      form.remove();
      p.tick(250);
      expect(p.strip()).not.toBeNull();
      setTipsTargetModeProbe(() => false);
    }
  });

  it('the menu leaves the keys of a focused text field alone', async () => {
    const p = await up();
    p.help.click();
    const input = p.doc.createElement('input');
    p.doc.body.append(input);
    input.focus();
    p.key('ArrowDown');
    p.key('Enter');
    p.key('Escape');
    expect(p.menu()).not.toBeNull();
    expect(p.menu()!.querySelector('.dwg-active')).toBeNull();
    expect(p.gameDoc).toEqual(expect.arrayContaining(['ArrowDown', 'Enter', 'Escape']));
  });

  it('the player leaves no pointermove listener behind', async () => {
    const p = await up();
    const live = new Set<unknown>();
    const add = p.doc.addEventListener.bind(p.doc);
    const remove = p.doc.removeEventListener.bind(p.doc);
    p.doc.addEventListener = ((t: string, f: never, o?: never) => { if (t === 'pointermove') live.add(f); add(t, f, o); }) as typeof p.doc.addEventListener;
    p.doc.removeEventListener = ((t: string, f: never, o?: never) => { if (t === 'pointermove') live.delete(f); remove(t, f, o); }) as typeof p.doc.removeEventListener;
    p.press(p.strip()!.querySelector('.dwg-watch')!);
    expect(live.size).toBe(1);
    notify({ type: 'worldLeft' });
    expect(p.player()).toBeNull();
    expect(live.size).toBe(0);
  });

  it('death takes a strip down, and it returns after the revival', async () => {
    const p = await up();
    notify({ type: 'died' });
    expect(p.strip()).toBeNull();
    notify({ type: 'revived' });
    p.tick(250);
    expect(p.strip()).not.toBeNull();
  });
});

describe('last fix round in the game', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('the panel opened from Help gets the character\'s own level', async () => {
    for (const [account, own] of [[150, 5], [null, 12]] as const) {
      if (account === null) clearAccountLevel(); else setAccountBestLevel(account);
      const p = await page([], { level: own });
      await p.enter();
      p.help.click();
      p.press(p.menuItem(HELP_COPY.guides));
      expect(p.calls.guides).toEqual([own]);
      resetGuidesHost();
    }
  });

  it('with no host the option stores itself and nothing else', () => {
    const held = new Map([[CLIPS_STORE_KEY, JSON.stringify({ v: 1, patchOff: false, offered: ['a'], offeredNew: ['b'] })]]);
    vi.stubGlobal('localStorage', { getItem: (k: string) => held.get(k) ?? null, setItem: (k: string, v: string) => { held.set(k, v); } });
    resetGuidesHost();
    setPatchClipsEnabled(false);
    expect(JSON.parse(held.get(CLIPS_STORE_KEY)!)).toEqual({ v: 1, patchOff: true, offered: ['a'], offeredNew: ['b'] });
  });

  it('a strip interrupted with under 3 s left goes to "Right now"', async () => {
    const p = await page();
    await p.enter();
    notify({ type: 'vendorOpened' });
    p.tick(OFFER_MS - 2500);
    p.game.stance = true;
    p.tick(250);
    p.game.stance = false;
    p.tick(250);
    expect(p.strip()).toBeNull();
    p.help.click();
    expect(p.menuItems()[0]).toBe('Lead vendor');
  });

  it('takes over what another tab stored, closes a strip it switched off, and stops listening', async () => {
    const p = await page([KT]);
    await p.enter();
    notify({ type: 'panel', key: 'map', show: true } as never);
    expect(p.strip()).not.toBeNull();
    const other = (key: string) => p.win.dispatchEvent(Object.assign(new p.win.Event('storage'), { key }));
    p.storage.setItem(CLIPS_STORE_KEY, JSON.stringify({ v: 1, patchOff: true, offered: ['killtasks', 'z'], offeredNew: ['y'] }));
    other('something-else');
    expect(p.strip()).not.toBeNull();
    other(CLIPS_STORE_KEY);
    expect(p.strip()).toBeNull();
    expect(p.host.engine.snapshot()).toEqual({ v: 1, patchOff: true, offered: ['killtasks', 'z'], offeredNew: ['y'] });
    resetGuidesHost();
    p.storage.setItem(CLIPS_STORE_KEY, JSON.stringify({ v: 1, patchOff: false, offered: [], offeredNew: [] }));
    other(CLIPS_STORE_KEY);
    expect(p.host.engine.isPatchOff).toBe(true);
  });

  it('"Whole guide" opens YouTube where the clip stands, read at the click', async () => {
    const p = await page();
    await p.enter();
    notify({ type: 'vendorOpened' });
    p.press(p.strip()!.querySelector('.dwg-watch')!);
    const video = p.player()!.querySelector('video')!;
    const link = p.player()!.querySelector('a')!;
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => 9.7 });
    link.addEventListener('click', (e) => e.preventDefault());
    link.click();
    expect(link.getAttribute('href')).toBe('https://www.youtube.com/watch?v=hd1yMHUNMFU&t=683s');
  });
});
