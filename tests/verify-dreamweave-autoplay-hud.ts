/** DreamWeave auto-play HUD: the upper-left Automations icon, its master button, details panel and the circling light (happy-dom). */
import { describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { AUTO_HUD_ROOT_ID, createAutoPlayHud } from '../packages/renderer/src/dreamweave/autoplay/AutoPlayHud.js';
import { ZLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';
import { AUTO_PICK_MODULE } from '../packages/renderer/src/dreamweave/autoplay/copy.js';
import { createLootFilterPicker, createLootFilterStore, memoryFilterBackend, type FilterFileBackend } from '../packages/renderer/src/dreamweave/autoplay/lootFilterStore.js';
import { LOOT_PRESETS } from '../packages/renderer/src/dreamweave/autoplay/lootPresets.js';
import { fakeFilterFile, fakeParse, fakePrefs, fakeRead } from './_harness/lootFilterFakes.js';

const QUEST = LOOT_PRESETS.quest.rules;
/** The picker's file reads and storage are promises; a few macrotasks let them land. */
const settle = async (): Promise<void> => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };

async function setup(opts: { reduced?: boolean; store?: Record<string, string>; keepStore?: boolean; files?: FilterFileBackend; who?: () => string } = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1000, innerHeight: 700 });
  if (opts.reduced) win.matchMedia = (q: string) => ({ matches: q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {} });
  const doc = win.document as Document;
  if (!opts.keepStore) win.localStorage.clear();
  for (const [k, v] of Object.entries(opts.store ?? {})) win.localStorage.setItem(k, v);
  const setRun = vi.fn();
  const setAssist = vi.fn();
  /** What the controller says is wrong. */
  const problems: { buff: string[]; loot: string[] } = { buff: [], loot: [] };
  const filters = createLootFilterStore({ files: opts.files ?? memoryFilterBackend(), prefs: fakePrefs(), parse: fakeParse });
  const picker = createLootFilterPicker({ store: filters, who: opts.who ?? (() => 'Srv:Ann'), read: fakeRead });
  /** What the next "Load a file..." hands over; null: the player cancels the browser's picker. */
  const pick: { file: ReturnType<typeof fakeFilterFile> | null; opened: number } = { file: null, opened: 0 };
  const pickFile = (onFile: (f: ReturnType<typeof fakeFilterFile>) => void): void => { pick.opened++; if (pick.file) onFile(pick.file); };
  const hud = createAutoPlayHud(doc, doc.body, { setRun, setAssist, picker, pickFile, problems: () => problems });
  hud.setVisible(true);
  const root = doc.getElementById(AUTO_HUD_ROOT_ID) as HTMLElement;
  const icon = root.querySelector('.dwap-auto') as HTMLElement;
  const more = root.querySelector('.dwap-more') as HTMLElement;
  const tray = root.querySelector('.dwap-tray') as HTMLElement;
  const attack = root.querySelector('.dwap-fight') as HTMLElement;
  const nav = root.querySelector('.dwap-patrol') as HTMLElement;
  const buff = root.querySelector('.dwap-buff') as HTMLElement;
  const loot = root.querySelector('.dwap-loot') as HTMLElement;
  const q = (sel: string): HTMLElement => root.querySelector(sel) as HTMLElement;
  const options = (): HTMLElement[] => [...root.querySelectorAll('.dwap-filter-opt')] as HTMLElement[];
  const optionNames = (): Array<string | null> => options().map((o) => o.textContent);
  const notes = (): Array<string | null> => [...root.querySelectorAll('.dwap-filter-note')].map((d) => d.textContent);
  /** The filter in force, as the arrow says it. */
  const filterName = (): string => (q('.dwap-filter-btn').getAttribute('aria-label') ?? '').replace('Loot filter: ', '');
  const hint = (): string | null => (q('.dwap-hint').hidden ? null : q('.dwap-hint').textContent);
  const openFilter = async (): Promise<void> => { if (q('.dwap-filter').hidden) q('.dwap-filter-btn').click(); await settle(); };
  const loadFile = async (file: ReturnType<typeof fakeFilterFile> | null): Promise<void> => {
    await openFilter();
    pick.file = file;
    q('.dwap-filter-load').click();
    await settle();
  };
  await settle();
  return { win, doc, hud, root, icon, more, tray, attack, nav, buff, loot, q, options, optionNames, notes, filterName, hint, openFilter, loadFile, pick, picker, filters, setRun, setAssist, problems };
}

describe('auto-play HUD', () => {
  it('sits in the upper left', async () => {
    const { win, root } = await setup();
    const cs = win.getComputedStyle(root);
    expect(cs.position).toBe('fixed');
    expect(parseInt(cs.left, 10)).toBeLessThan(40);
    expect(parseInt(cs.top, 10)).toBeLessThan(80);
    expect(cs.right === '' || cs.right === 'auto').toBe(true);
    expect(cs.bottom === '' || cs.bottom === 'auto').toBe(true);
  });

  it('the master button is one click: it starts with the preferences (all four at first), a second click stops; it never opens the details', async () => {
    const { hud, icon, tray, setRun } = await setup();
    icon.click();
    expect(setRun).toHaveBeenLastCalledWith({ attack: true, nav: true, buff: true, loot: true }, { buff: true, loot: QUEST });
    expect(tray.hidden).toBe(true);
    hud.render({ fight: true, patrol: false });
    expect(icon.getAttribute('aria-pressed')).toBe('true');
    icon.click();
    expect(setRun).toHaveBeenLastCalledWith({ attack: false, nav: false, buff: true, loot: true }, { buff: true, loot: QUEST });
    expect(setRun).toHaveBeenCalledTimes(2);
    expect(tray.hidden).toBe(true);
  });

  it('the arrow opens and closes the details and starts nothing; hovering does not open them', async () => {
    const { win, more, tray, root, setRun } = await setup();
    expect(tray.hidden).toBe(true);
    root.querySelector('.dwap-slot')!.dispatchEvent(new win.MouseEvent('mouseenter'));
    expect(tray.hidden).toBe(true);
    more.click();
    expect(tray.hidden).toBe(false);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    more.click();
    expect(tray.hidden).toBe(true);
    expect(setRun).not.toHaveBeenCalled();
  });

  it('the details stay open after the pointer leaves; an outside pointerdown or Escape closes them, a press inside does not', async () => {
    const { win, doc, more, tray, root, icon } = await setup();
    const slot = root.querySelector('.dwap-slot')!;
    more.click();
    slot.dispatchEvent(new win.MouseEvent('mouseleave'));
    expect(tray.hidden).toBe(false);
    icon.dispatchEvent(new win.Event('pointerdown', { bubbles: true }));
    expect(tray.hidden).toBe(false);
    doc.body.dispatchEvent(new win.Event('pointerdown', { bubbles: true }));
    expect(tray.hidden).toBe(true);
    more.click();
    // Every control blurs after a click, so focus is on the body: Escape arrives there.
    doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(tray.hidden).toBe(true);
  });

  it('an open tray lifts the HUD row above the floating panels; every close path puts it back', async () => {
    const { win, doc, hud, more, tray, root } = await setup();
    const open = (): void => { if (tray.hidden) more.click(); };
    expect(root.style.zIndex).toBe(String(ZLayer.HUD_TOOLBAR));
    expect(ZLayer.PANEL_MAX).toBeGreaterThan(ZLayer.PANEL_BASE);
    open();
    expect(root.style.zIndex).toBe(String(ZLayer.PANEL_MAX));
    more.click(); // the arrow again
    expect(root.style.zIndex).toBe(String(ZLayer.HUD_TOOLBAR));
    open();
    doc.body.dispatchEvent(new win.Event('pointerdown', { bubbles: true })); // outside press
    expect(root.style.zIndex).toBe(String(ZLayer.HUD_TOOLBAR));
    open();
    doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(root.style.zIndex).toBe(String(ZLayer.HUD_TOOLBAR));
    open();
    hud.setVisible(false);
    expect(root.style.zIndex).toBe(String(ZLayer.HUD_TOOLBAR));
  });

  it('Escape reaches other listeners (use-on-target cancel): it is never stopped, open or closed', async () => {
    const { win, doc, more } = await setup();
    const seen: boolean[] = [];
    const down = (): KeyboardEvent => new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    doc.addEventListener('keydown', (e) => { seen.push(e.defaultPrevented); });
    const closed = down();
    doc.body.dispatchEvent(closed);
    more.click();
    const open = down();
    doc.body.dispatchEvent(open);
    expect(seen).toEqual([false, false]);
    expect(closed.defaultPrevented).toBe(false);
    expect(open.defaultPrevented).toBe(false);
  });

  it('dispose removes the Escape listener', async () => {
    const { win, doc, hud, more, tray } = await setup();
    more.click();
    hud.dispose();
    doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(tray.hidden).toBe(false);
  });

  it('neither enabled: the master button starts nothing and opens the panel on a line that says why; a switch, a start or a close clears it', async () => {
    const { icon, attack, nav, more, tray, setRun, hud, hint } = await setup();
    expect(hint()).toBeNull();
    attack.click();
    nav.click();
    icon.click();
    expect(setRun).not.toHaveBeenCalled();
    expect(tray.hidden).toBe(false);
    expect(hint()).toBe(AUTO_PICK_MODULE);
    nav.click();
    expect(hint()).toBeNull();
    nav.click();
    icon.click();
    expect(hint()).toBe(AUTO_PICK_MODULE);
    more.click();
    more.click();
    expect(tray.hidden).toBe(false);
    expect(hint()).toBeNull();
    icon.click();
    hud.render({ fight: true, patrol: false });
    expect(hint()).toBeNull();
  });

  it('Attack and Nav are on at first, toggle, and persist under the dw-autoplay- keys', async () => {
    const a = await setup();
    expect(a.hud.modules()).toEqual({ attack: true, nav: true, buff: true, loot: true });
    expect(a.attack.getAttribute('aria-checked')).toBe('true');
    expect(a.nav.getAttribute('aria-checked')).toBe('true');
    a.nav.click();
    expect(a.hud.modules()).toEqual({ attack: true, nav: false, buff: true, loot: true });
    expect(a.win.localStorage.getItem('dw-autoplay-nav')).toBe('0');
    // Turned off, it stays off: a new HUD in the same page does not go back to the default.
    const kept = createAutoPlayHud(a.doc, a.doc.body, { setRun: a.setRun, setAssist: a.setAssist, picker: a.picker });
    expect(kept.modules().nav).toBe(false);
    kept.dispose();
    a.nav.click();
    a.attack.click();
    expect(a.hud.modules()).toEqual({ attack: false, nav: true, buff: true, loot: true });
    expect(a.win.localStorage.getItem('dw-autoplay-attack')).toBe('0');
    expect(a.win.localStorage.getItem('dw-autoplay-nav')).toBe('1');
    // The master off: changing a preference starts nothing.
    expect(a.setRun).not.toHaveBeenCalled();
    // A new HUD in the same page reads them back, and starts with them.
    a.hud.dispose();
    const b = createAutoPlayHud(a.doc, a.doc.body, { setRun: a.setRun, setAssist: a.setAssist, picker: a.picker });
    expect(b.modules()).toEqual({ attack: false, nav: true, buff: true, loot: true });
    b.dispose();
  });

  it('missing or garbage stored values fall back to the defaults', async () => {
    const g = await setup({ store: { 'dw-autoplay-attack': 'maybe', 'dw-autoplay-nav': '{}' } });
    expect(g.hud.modules()).toEqual({ attack: true, nav: true, buff: true, loot: true });
    const h = await setup({ store: { 'dw-autoplay-attack': '1', 'dw-autoplay-nav': '0' } });
    expect(h.hud.modules()).toEqual({ attack: true, nav: false, buff: true, loot: true });
  });

  it('Nav only starts with attack off and nav on; both enabled with both', async () => {
    const a = await setup({ store: { 'dw-autoplay-attack': '0', 'dw-autoplay-nav': '1' } });
    a.icon.click();
    expect(a.setRun).toHaveBeenLastCalledWith({ attack: false, nav: true, buff: true, loot: true }, expect.anything());
    const b = await setup({ store: { 'dw-autoplay-attack': '1', 'dw-autoplay-nav': '1' } });
    b.icon.click();
    expect(b.setRun).toHaveBeenLastCalledWith({ attack: true, nav: true, buff: true, loot: true }, expect.anything());
  });

  it('changing a switch while running restarts with the new set; the last one off stops the run', async () => {
    const { hud, attack, nav, setRun } = await setup({ store: { 'dw-autoplay-nav': '0' } });
    hud.render({ fight: true, patrol: false });
    nav.click();
    expect(setRun).toHaveBeenLastCalledWith({ attack: true, nav: true, buff: true, loot: true }, expect.anything());
    attack.click();
    expect(setRun).toHaveBeenLastCalledWith({ attack: false, nav: true, buff: true, loot: true }, expect.anything());
    nav.click();
    expect(setRun).toHaveBeenLastCalledWith({ attack: false, nav: false, buff: true, loot: true }, expect.anything());
  });

  it('a controller stop (render off) shows the master off and leaves the preferences alone', async () => {
    const { hud, icon, root, win } = await setup({ store: { 'dw-autoplay-attack': '1', 'dw-autoplay-nav': '1' } });
    hud.render({ fight: true, patrol: true });
    expect(root.classList.contains('dw-autoplay-active')).toBe(true);
    expect(icon.getAttribute('aria-pressed')).toBe('true');
    hud.render({ fight: false, patrol: false });
    expect(root.classList.contains('dw-autoplay-active')).toBe(false);
    expect(icon.getAttribute('aria-pressed')).toBe('false');
    expect(hud.modules()).toEqual({ attack: true, nav: true, buff: true, loot: true });
    expect(win.localStorage.getItem('dw-autoplay-attack')).toBe('1');
    expect(win.localStorage.getItem('dw-autoplay-nav')).toBe('1');
  });

  it('render drives the active light for Nav-only too (fight off, patrol on)', async () => {
    const { hud, root } = await setup();
    hud.render({ fight: false, patrol: true });
    expect(root.classList.contains('dw-autoplay-active')).toBe(true);
  });

  it('the light is static under prefers-reduced-motion, animated otherwise', async () => {
    const still = await setup({ reduced: true });
    still.hud.render({ fight: true, patrol: false });
    expect((still.root.querySelector('.dwap-light') as HTMLElement).style.animationName).toBe('none');
    const moving = await setup();
    moving.hud.render({ fight: true, patrol: false });
    expect((moving.root.querySelector('.dwap-light') as HTMLElement).style.animationName).toBe('');
  });

  it('a click leaves no focus inside the HUD, so the movement keys keep working', async () => {
    const { doc, root, icon, more, attack, nav } = await setup();
    for (const el of [icon, more, attack, nav]) {
      el.focus();
      el.click();
      expect(root.contains(doc.activeElement)).toBe(false);
    }
  });

  it('setVisible hides it (portal space) and closes the details; dispose removes the root', async () => {
    const { doc, hud, root, more, tray } = await setup();
    more.click();
    hud.setVisible(false);
    expect(root.hidden).toBe(true);
    expect(tray.hidden).toBe(true);
    hud.dispose();
    expect(doc.getElementById(AUTO_HUD_ROOT_ID)).toBeNull();
  });

  it('puts extra icons after Automations, and the arrow is not an icon slot of its own', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow();
    const doc = win.document as Document;
    const extra = doc.createElement('button');
    extra.id = 'extra';
    const picker = createLootFilterPicker({ store: createLootFilterStore({ files: memoryFilterBackend(), prefs: null }), who: () => '' });
    createAutoPlayHud(doc, doc.body, { setRun() {}, setAssist() {}, picker, extraIcons: [extra] });
    const slots = doc.getElementById(AUTO_HUD_ROOT_ID)!.children;
    expect(slots.length).toBe(2);
    expect(slots[1]!.contains(extra)).toBe(true);
  });
});

describe('auto-play HUD: Buff, Loot and the loot filter', () => {
  it('the switches are a row of icons, Attack, Nav, Buff and Loot last, each naming itself and its state; there is no status section', async () => {
    const a = await setup();
    const row = [...a.root.querySelectorAll('.dwap-toggle')] as HTMLElement[];
    expect(row.map((b) => b.getAttribute('aria-label'))).toEqual(['Attack', 'Nav', 'Buff', 'Loot']);
    expect(a.win.getComputedStyle(a.q('.dwap-toggles')).flexDirection).not.toBe('column');
    for (const b of row) {
      expect(b.querySelectorAll('svg').length, b.className).toBe(1);
      expect(b.textContent, b.className).toBe('');
    }
    expect(new Set(row.map((b) => b.innerHTML)).size).toBe(4);
    expect(row.map((b) => b.title)).toEqual(['Attack: on', 'Nav: on', 'Buff: on', 'Loot: on']);
    a.nav.click();
    expect(a.nav.title).toBe('Nav: off');
    // The filter's arrow follows Loot, the last thing in the row.
    const buttons = [...a.q('.dwap-toggles').querySelectorAll('button')].filter((b) => !a.q('.dwap-filter').contains(b));
    expect(buttons.slice(-2)).toEqual([a.loot, a.q('.dwap-filter-btn')]);
    expect([...a.q('.dwap-tray-in').children].map((e) => e.className)).toEqual(['dwap-toggles', 'dwap-hint']);
  });

  it('pointing at Buff or Loot says why it is not doing its part, while a run goes and it is on', async () => {
    const a = await setup();
    const point = (el: HTMLElement): string => { el.dispatchEvent(new a.win.Event('pointerenter')); return el.title; };
    a.problems.buff = ['No buffs: no wand you can use'];
    a.problems.loot = ['Not looting: pack is full'];
    expect([point(a.buff), point(a.loot)], 'nothing runs').toEqual(['Buff: on', 'Loot: on']);
    a.hud.render({ fight: true, patrol: false });
    expect(point(a.buff)).toBe('Buff: on\nNo buffs: no wand you can use');
    expect(point(a.loot)).toBe('Loot: on\nNot looting: pack is full');
    expect([point(a.attack), point(a.nav)]).toEqual(['Attack: on', 'Nav: on']);
    a.problems.loot = [];
    expect(point(a.loot), 'room again').toBe('Loot: on');
    a.problems.loot = ['Not looting: carrying too much'];
    a.loot.dispatchEvent(new a.win.Event('focus'));
    expect(a.loot.title, 'by the keyboard').toBe('Loot: on\nNot looting: carrying too much');
    a.hud.render({ fight: false, patrol: false });
    expect(a.loot.title, 'the run ended').toBe('Loot: on');
    a.hud.render({ fight: true, patrol: false });
    a.buff.click();
    expect(a.buff.title, 'switched off').toBe('Buff: off');
    expect(point(a.buff)).toBe('Buff: off');
  });

  it('Buff and Loot are on at first and stored under the dw-autoplay- keys; the filter can be opened with Loot off', async () => {
    const a = await setup();
    expect(a.buff.getAttribute('aria-checked')).toBe('true');
    expect(a.loot.getAttribute('aria-checked')).toBe('true');
    a.buff.click();
    a.loot.click();
    expect(a.win.localStorage.getItem('dw-autoplay-buff')).toBe('0');
    expect(a.win.localStorage.getItem('dw-autoplay-loot')).toBe('0');
    await a.openFilter();
    expect(a.q('.dwap-filter').hidden).toBe(false);
    expect(a.setRun).not.toHaveBeenCalled();
    expect(a.setAssist).not.toHaveBeenCalled();
    a.icon.click();
    expect(a.setRun).toHaveBeenLastCalledWith({ attack: true, nav: true, buff: false, loot: false }, { buff: false, loot: null });
    // A new HUD in the same page reads them back.
    a.hud.dispose();
    const b = createAutoPlayHud(a.doc, a.doc.body, { setRun: a.setRun });
    expect(b.modules()).toEqual({ attack: true, nav: true, buff: false, loot: false });
    b.dispose();
  });

  it('only Buff or Loot on: the button starts nothing and says to enable Attack or Nav', async () => {
    const a = await setup();
    a.attack.click();
    a.nav.click();
    a.icon.click();
    expect(a.setRun).not.toHaveBeenCalled();
    expect(a.hint()).toBe(AUTO_PICK_MODULE);
  });

  it('toggling Buff, Loot or the filter while running calls setAssist, not setRun', async () => {
    const a = await setup();
    a.hud.render({ fight: true, patrol: false });
    a.buff.click();
    expect(a.setAssist).toHaveBeenLastCalledWith({ buff: false, loot: QUEST });
    a.loot.click();
    expect(a.setAssist).toHaveBeenLastCalledWith({ buff: false, loot: null });
    a.loot.click();
    expect(a.setAssist).toHaveBeenLastCalledWith({ buff: false, loot: QUEST });
    expect(a.setAssist.mock.lastCall![0].loot).toBe(QUEST);
    await a.openFilter();
    a.options()[2].click();
    await settle();
    // By identity: the two presets may hold equal rules.
    expect(a.setAssist.mock.lastCall![0].loot).toBe(LOOT_PRESETS.light.rules);
    expect(a.setAssist.mock.lastCall![0].loot).not.toBe(QUEST);
    expect(a.setRun).not.toHaveBeenCalled();
  });

  it('a filter change while not running tells nobody; the next start carries it', async () => {
    const a = await setup();
    await a.openFilter();
    a.options()[2].click();
    await settle();
    expect(a.setAssist).not.toHaveBeenCalled();
    a.icon.click();
    expect(a.setRun.mock.lastCall![1].loot).toBe(LOOT_PRESETS.light.rules);
    expect(a.setRun.mock.lastCall![1].loot).not.toBe(QUEST);
  });

  it('the arrow on Loot opens a list of Quest Items, Starter, Light, the loaded files and Load a file..., and closes it', async () => {
    const a = await setup();
    expect(a.q('.dwap-filter').hidden).toBe(true);
    expect(a.q('.dwap-filter-btn').getAttribute('aria-expanded')).toBe('false');
    expect(a.filterName()).toBe('Quest Items');
    await a.filters.save('mine.utl', '3,0,mine');
    await a.openFilter();
    expect(a.q('.dwap-filter').hidden).toBe(false);
    expect(a.q('.dwap-filter-btn').getAttribute('aria-expanded')).toBe('true');
    expect(a.optionNames()).toEqual(['Quest Items', 'Starter', 'Light', 'mine.utl']);
    expect(a.q('.dwap-filter-load').textContent).toBe('Load a file...');
    a.q('.dwap-filter-btn').click();
    expect(a.q('.dwap-filter').hidden).toBe(true);
    expect(a.q('.dwap-filter-btn').getAttribute('aria-expanded')).toBe('false');
  });

  it('a pick keeps the list open and marks it; the arrow names the filter and its notes', async () => {
    const a = await setup();
    await a.openFilter();
    const marked = (): Array<string | null> => a.options().filter((o) => o.getAttribute('aria-selected') === 'true').map((o) => o.textContent);
    expect(marked()).toEqual(['Quest Items']);
    a.options()[2].click();
    await settle();
    expect(a.q('.dwap-filter').hidden).toBe(false);
    expect(marked()).toEqual(['Light']);
    expect(a.q('.dwap-filter-btn').title).toBe('Loot filter: Light');
    await a.loadFile(fakeFilterFile('mine.utl', '335,12,mine'));
    expect(a.q('.dwap-filter').hidden).toBe(false);
    expect(marked()).toEqual(['mine.utl']);
    expect(a.q('.dwap-filter-btn').title).toBe("Loot filter: mine.utl\n12 of 335 rules can't be used");
    // Closing the panel closes the list with it.
    a.hud.setVisible(false);
    expect(a.q('.dwap-filter').hidden).toBe(true);
  });

  it('a loaded file is used; a refused one keeps the choice and shows the reason; unusable rules are counted', async () => {
    const a = await setup();
    a.hud.render({ fight: true, patrol: false });
    await a.loadFile(fakeFilterFile('mine.utl', '335,12,mine'));
    expect(a.filterName()).toBe('mine.utl');
    expect(a.notes()).toEqual(["12 of 335 rules can't be used"]);
    expect(a.setAssist).toHaveBeenLastCalledWith({ buff: true, loot: [{ label: 'mine', action: 'keep', match: {} }] });
    const calls = a.setAssist.mock.calls.length;
    await a.loadFile(fakeFilterFile('notes.txt', 'BAD'));
    expect(a.filterName()).toBe('mine.utl');
    expect(a.notes()).toEqual(['notes.txt is not a VTank loot filter', "12 of 335 rules can't be used"]);
    expect(a.setAssist.mock.calls.length).toBe(calls);
  });

  it('a cancelled file picker changes nothing', async () => {
    const a = await setup();
    a.more.click();
    a.hud.render({ fight: true, patrol: false });
    await a.loadFile(null);
    expect(a.pick.opened).toBe(1);
    expect(a.filterName()).toBe('Quest Items');
    expect(a.notes()).toEqual([]);
    expect(a.setAssist).not.toHaveBeenCalled();
    expect(a.setRun).not.toHaveBeenCalled();
    expect(a.tray.hidden).toBe(false);
    expect(a.q('.dwap-filter').hidden).toBe(false);
  });

  it('the browser picker is a detached .utl file input; a chosen file is loaded, the panel stays open', async () => {
    const win: any = await loadDomWindow(); // eslint-disable-line @typescript-eslint/no-explicit-any
    const doc = win.document as Document;
    const picker = createLootFilterPicker({ store: createLootFilterStore({ files: memoryFilterBackend(), prefs: null, parse: fakeParse }), who: () => 'Srv:Ann', read: fakeRead });
    const inputs: HTMLInputElement[] = [];
    win.HTMLInputElement.prototype.click = function click(this: HTMLInputElement) { inputs.push(this); };
    createAutoPlayHud(doc, doc.body, { setRun() {}, setAssist() {}, picker });
    (doc.querySelector('.dwap-filter-btn') as HTMLElement).click();
    (doc.querySelector('.dwap-filter-load') as HTMLElement).click();
    expect(inputs.map((i) => [i.type, i.accept, i.isConnected])).toEqual([['file', '.utl', false]]);
    Object.defineProperty(inputs[0], 'files', { value: [fakeFilterFile('picked.utl', '2,0,p')] });
    inputs[0].dispatchEvent(new win.Event('change'));
    await settle();
    expect(picker.label()).toBe('picked.utl');
  });

  it('without storage the panel says the file will not be remembered', async () => {
    const fail = async (): Promise<never> => { throw new Error('no storage'); };
    const a = await setup({ files: { all: fail, get: fail, put: fail, delete: fail } });
    await a.loadFile(fakeFilterFile('mine.utl', '3,0,mine'));
    expect(a.filterName()).toBe('mine.utl');
    expect(a.notes()).toEqual(['"mine.utl" won\'t be remembered after this visit']);
  });

  it('a file can be removed, and removing the one in use falls back to Quest Items', async () => {
    const a = await setup();
    a.hud.render({ fight: true, patrol: false });
    await a.loadFile(fakeFilterFile('mine.utl', '3,0,mine'));
    await a.openFilter();
    const remove = [...a.root.querySelectorAll('.dwap-filter-remove')] as HTMLElement[];
    expect(remove.map((b) => b.getAttribute('aria-label'))).toEqual(['Remove mine.utl']);
    remove[0].click();
    await settle();
    expect(a.optionNames()).toEqual(['Quest Items', 'Starter', 'Light']);
    expect(a.filterName()).toBe('Quest Items');
    expect(a.setAssist.mock.lastCall![0].loot).toBe(QUEST);
  });

  it('the panel follows a character switch without a new HUD', async () => {
    let who = 'Srv:Ann';
    const a = await setup({ who: () => who });
    await a.openFilter();
    a.options()[2].click();
    await settle();
    who = 'Srv:Bo';
    a.hud.setVisible(false);
    a.hud.setVisible(true);
    await settle();
    expect(a.filterName()).toBe('Quest Items');
    who = 'Srv:Ann';
    a.hud.setVisible(false);
    a.hud.setVisible(true);
    await settle();
    expect(a.filterName()).toBe('Light');
  });

  it('with the filter list open, Escape or a press elsewhere closes only the list; again, the panel', async () => {
    const a = await setup();
    a.more.click();
    const press = (el: Element): void => { el.dispatchEvent(new a.win.Event('pointerdown', { bubbles: true })); };
    const escape = (): void => { a.doc.body.dispatchEvent(new a.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); };
    const list = (): boolean => a.q('.dwap-filter').hidden;
    await a.openFilter();
    press(a.attack);
    expect([list(), a.tray.hidden]).toEqual([true, false]);
    await a.openFilter();
    press(a.q('.dwap-filter-load'));
    expect(list()).toBe(false);
    // The arrow too: its press must not close what its click would then open again.
    press(a.q('.dwap-filter-btn'));
    expect(list()).toBe(false);
    press(a.doc.body);
    expect([list(), a.tray.hidden]).toEqual([true, false]);
    press(a.doc.body);
    expect(a.tray.hidden).toBe(true);
    a.more.click();
    await a.openFilter();
    escape();
    expect([list(), a.tray.hidden]).toEqual([true, false]);
    escape();
    expect(a.tray.hidden).toBe(true);
  });

  it('opening the list tries a file storage could not give', async () => {
    const files = memoryFilterBackend();
    let broken = false;
    const a = await setup({ files: { ...files, get: async (n) => { if (broken) throw new Error('x'); return files.get(n); } } });
    await a.loadFile(fakeFilterFile('mine.utl', '3,0,mine'));
    broken = true;
    const again = await setup({ files: { ...files, get: async (n) => { if (broken) throw new Error('x'); return files.get(n); } } });
    await again.picker.choose({ kind: 'file', name: 'mine.utl' });
    expect(again.filterName()).toBe('Quest Items');
    broken = false;
    await again.openFilter();
    expect(again.filterName()).toBe('mine.utl');
  });

  it('no control of the filter list keeps focus: not on a press, not after a click, open or closed', async () => {
    const a = await setup();
    await a.filters.save('mine.utl', '3,0,mine');
    const press = (el: HTMLElement): boolean => {
      const e = new a.win.MouseEvent('mousedown', { bubbles: true, cancelable: true });
      el.dispatchEvent(e);
      return e.defaultPrevented;
    };
    const clickUnfocused = async (el: HTMLElement): Promise<void> => {
      expect(press(el), el.className).toBe(true);
      el.focus();
      el.click();
      await settle();
      expect(a.root.contains(a.doc.activeElement), el.className).toBe(false);
    };
    await clickUnfocused(a.q('.dwap-filter-btn')); // opens
    await clickUnfocused(a.q('.dwap-filter-btn')); // closes without a change
    await a.openFilter();
    await clickUnfocused(a.options()[1]); // changes
    await a.openFilter();
    await clickUnfocused(a.q('.dwap-filter-remove'));
    await clickUnfocused(a.q('.dwap-filter-load'));
    // The switches blur after their click, as Attack and Nav do.
    for (const el of [a.buff, a.loot]) {
      el.focus();
      el.click();
      expect(a.root.contains(a.doc.activeElement), el.className).toBe(false);
    }
  });
});

describe('auto-play HUD while blocked (RynthLink)', () => {
  const WHY = 'Automations are off while Rynth is connected.';
  const PREF_KEYS = ['dw-autoplay-attack', 'dw-autoplay-nav', 'dw-autoplay-buff', 'dw-autoplay-loot'];

  it('the button and its arrow look off and say why, without the disabled attribute; the other icons stay', async () => {
    const { doc, picker, setRun } = await setup();
    const market = doc.createElement('button');
    market.className = 'dwap-icon dwap-market';
    market.title = 'Market';
    const hud = createAutoPlayHud(doc, doc.createElement('div'), { setRun, picker, extraIcons: [market] });
    hud.setBlocked(WHY);
    const root = market.closest(`#${AUTO_HUD_ROOT_ID}`) as HTMLElement;
    expect(root.classList.contains('dw-autoplay-blocked')).toBe(true);
    for (const sel of ['.dwap-auto', '.dwap-more']) {
      const el = root.querySelector(sel) as HTMLButtonElement;
      expect(el.title).toBe(WHY);
      expect(el.getAttribute('aria-disabled')).toBe('true');
      expect(el.disabled).toBe(false);
    }
    expect(market.title).toBe('Market');
    expect(market.hasAttribute('aria-disabled')).toBe(false);
    const css = doc.getElementById('dw-autoplay-hud-style')!.textContent!;
    expect(css).toContain('#dw-autoplay-hud.dw-autoplay-blocked .dwap-auto,#dw-autoplay-hud.dw-autoplay-blocked .dwap-more{opacity:.4}');
    hud.dispose();
  });

  it('a click keeps every preference and asks once for the stored modules, so the controller says its line', async () => {
    const { win, doc, hud, icon, nav, loot, tray, setRun, setAssist, hint } = await setup();
    nav.click();
    loot.click();
    const stored = PREF_KEYS.map((k) => win.localStorage.getItem(k));
    hud.setBlocked(WHY);
    icon.focus();
    expect(doc.activeElement).toBe(icon);
    icon.click();
    expect(doc.activeElement).not.toBe(icon); // a focused button would swallow the movement keys
    expect(setRun).toHaveBeenCalledTimes(1);
    expect(setRun).toHaveBeenLastCalledWith({ attack: true, nav: false, buff: true, loot: false }, { buff: true, loot: null });
    expect(setAssist).not.toHaveBeenCalled();
    expect(PREF_KEYS.map((k) => win.localStorage.getItem(k))).toEqual(stored);
    expect(tray.hidden).toBe(true);
    expect(hint()).toBeNull();
  });

  it('with neither Attack nor Nav on, a click does nothing', async () => {
    const { hud, icon, attack, nav, tray, setRun, hint } = await setup();
    attack.click();
    nav.click();
    hud.setBlocked(WHY);
    icon.click();
    expect(setRun).not.toHaveBeenCalled();
    expect(tray.hidden).toBe(true);
    expect(hint()).toBeNull();
  });

  it('the arrow and the switches do nothing', async () => {
    const { win, doc, hud, more, tray, attack, nav, buff, loot, setRun, setAssist } = await setup();
    hud.setBlocked(WHY);
    more.focus();
    expect(doc.activeElement).toBe(more);
    more.click();
    expect(doc.activeElement).not.toBe(more);
    expect(tray.hidden).toBe(true);
    expect(more.getAttribute('aria-expanded')).toBe('false');
    for (const s of [attack, nav, buff, loot]) s.click();
    expect(hud.modules()).toEqual({ attack: true, nav: true, buff: true, loot: true });
    expect(PREF_KEYS.map((k) => win.localStorage.getItem(k))).toEqual([null, null, null, null]);
    expect(setRun).not.toHaveBeenCalled();
    expect(setAssist).not.toHaveBeenCalled();
  });

  it('an open panel and filter list close when the block arrives', async () => {
    const { hud, more, tray, root, q, openFilter } = await setup();
    more.click();
    await openFilter();
    expect(q('.dwap-filter').hidden).toBe(false);
    hud.setBlocked(WHY);
    expect(tray.hidden).toBe(true);
    expect(q('.dwap-filter').hidden).toBe(true);
    expect(root.style.zIndex).toBe(String(ZLayer.HUD_TOOLBAR));
  });

  it('unblocking restores the titles and the controls, and starts nothing', async () => {
    const { hud, root, icon, more, tray, setRun } = await setup();
    const titles = [icon.title, more.title];
    hud.setBlocked(WHY);
    hud.setBlocked(null);
    expect([icon.title, more.title]).toEqual(titles);
    expect(icon.hasAttribute('aria-disabled')).toBe(false);
    expect(more.hasAttribute('aria-disabled')).toBe(false);
    expect(icon.getAttribute('aria-pressed')).toBe('false');
    expect(root.classList.contains('dw-autoplay-blocked')).toBe(false);
    expect(hud.modules()).toEqual({ attack: true, nav: true, buff: true, loot: true });
    expect(setRun).not.toHaveBeenCalled();
    more.click();
    expect(tray.hidden).toBe(false);
  });

  it('the same reason again writes nothing to the DOM', async () => {
    const { win, hud, root } = await setup();
    let writes = 0;
    const seen = new win.MutationObserver((records: unknown[]) => { writes += records.length; });
    seen.observe(root, { subtree: true, attributes: true, childList: true, characterData: true });
    hud.setBlocked(null);
    await settle();
    expect(writes).toBe(0);
    hud.setBlocked(WHY);
    await settle();
    const first = writes;
    expect(first).toBeGreaterThan(0); // the observer sees a change
    hud.setBlocked(WHY);
    hud.setBlocked(WHY);
    await settle();
    expect(writes).toBe(first);
    seen.disconnect();
  });
});
