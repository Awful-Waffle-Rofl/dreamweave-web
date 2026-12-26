/** DreamWeave auto-play HUD: the upper-left Automations icon, its master button, details panel and the circling light (happy-dom). */
import { describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { AUTO_HUD_ROOT_ID, createAutoPlayHud } from '../packages/renderer/src/dreamweave/autoplay/AutoPlayHud.js';
import { ZLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';
import { AUTO_STATUS } from '../packages/renderer/src/dreamweave/autoplay/copy.js';
import { createLootFilterPicker, createLootFilterStore, memoryFilterBackend, type FilterFileBackend } from '../packages/renderer/src/dreamweave/autoplay/lootFilterStore.js';
import { LOOT_PRESETS } from '../packages/renderer/src/dreamweave/autoplay/lootPresets.js';
import { fakeFilterFile, fakeParse, fakePrefs, fakeRead } from './_harness/lootFilterFakes.js';

const STARTER = LOOT_PRESETS.starter.rules;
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
  const filters = createLootFilterStore({ files: opts.files ?? memoryFilterBackend(), prefs: fakePrefs(), parse: fakeParse });
  const picker = createLootFilterPicker({ store: filters, who: opts.who ?? (() => 'Srv:Ann'), read: fakeRead });
  /** What the next "Load a file..." hands over; null: the player cancels the browser's picker. */
  const pick: { file: ReturnType<typeof fakeFilterFile> | null; opened: number } = { file: null, opened: 0 };
  const pickFile = (onFile: (f: ReturnType<typeof fakeFilterFile>) => void): void => { pick.opened++; if (pick.file) onFile(pick.file); };
  const hud = createAutoPlayHud(doc, doc.body, { setRun, setAssist, picker, pickFile });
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
  const openFilter = async (): Promise<void> => { q('.dwap-filter-btn').click(); await settle(); };
  const loadFile = async (file: ReturnType<typeof fakeFilterFile> | null): Promise<void> => {
    await openFilter();
    pick.file = file;
    q('.dwap-filter-load').click();
    await settle();
  };
  await settle();
  return { win, doc, hud, root, icon, more, tray, attack, nav, buff, loot, q, options, optionNames, notes, openFilter, loadFile, pick, picker, filters, setRun, setAssist };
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

  it('the master button is one click: it starts with the preferences (Attack only at first), a second click stops; it never opens the details', async () => {
    const { hud, icon, tray, setRun } = await setup();
    icon.click();
    expect(setRun).toHaveBeenLastCalledWith({ attack: true, nav: false, buff: true, loot: true }, { buff: true, loot: STARTER });
    expect(tray.hidden).toBe(true);
    hud.render({ fight: true, patrol: false });
    expect(icon.getAttribute('aria-pressed')).toBe('true');
    icon.click();
    expect(setRun).toHaveBeenLastCalledWith({ attack: false, nav: false, buff: true, loot: true }, { buff: true, loot: STARTER });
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

  it('turning a switch on while not running clears the "enable Attack or Nav" line back to the off line', async () => {
    const { icon, attack, nav, root } = await setup();
    attack.click();
    icon.click();
    const lines = () => [...root.querySelectorAll('.dwap-status-line')].map((d) => d.textContent);
    expect(lines()).toEqual([AUTO_STATUS.pickModule]);
    nav.click();
    expect(lines()).toEqual([AUTO_STATUS.off]);
  });

  it('Attack and Nav default to on and off, toggle, and persist under the dw-autoplay- keys', async () => {
    const a = await setup();
    expect(a.hud.modules()).toEqual({ attack: true, nav: false, buff: true, loot: true });
    expect(a.attack.getAttribute('aria-checked')).toBe('true');
    expect(a.nav.getAttribute('aria-checked')).toBe('false');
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
    expect(g.hud.modules()).toEqual({ attack: true, nav: false, buff: true, loot: true });
    const h = await setup({ store: { 'dw-autoplay-attack': '0', 'dw-autoplay-nav': '1' } });
    expect(h.hud.modules()).toEqual({ attack: false, nav: true, buff: true, loot: true });
  });

  it('Nav only starts with attack off and nav on; both enabled with both', async () => {
    const a = await setup({ store: { 'dw-autoplay-attack': '0', 'dw-autoplay-nav': '1' } });
    a.icon.click();
    expect(a.setRun).toHaveBeenLastCalledWith({ attack: false, nav: true, buff: true, loot: true }, expect.anything());
    const b = await setup({ store: { 'dw-autoplay-attack': '1', 'dw-autoplay-nav': '1' } });
    b.icon.click();
    expect(b.setRun).toHaveBeenLastCalledWith({ attack: true, nav: true, buff: true, loot: true }, expect.anything());
  });

  it('neither enabled: the master button starts nothing and the status says to enable Attack or Nav', async () => {
    const { icon, attack, root, setRun, hud } = await setup();
    attack.click();
    icon.click();
    expect(setRun).not.toHaveBeenCalled();
    const lines = [...root.querySelectorAll('.dwap-status-line')].map((d) => d.textContent);
    expect(lines).toEqual([AUTO_STATUS.pickModule]);
    expect((root.querySelector('.dwap-status-body') as HTMLElement).hidden).toBe(false);
    expect((root.querySelector('.dwap-tray') as HTMLElement).hidden).toBe(false);
    hud.setStatus([]);
    expect([...root.querySelectorAll('.dwap-status-line')].map((d) => d.textContent)).toEqual([AUTO_STATUS.off]);
  });

  it('changing a switch while running restarts with the new set; the last one off stops the run', async () => {
    const { hud, attack, nav, setRun } = await setup();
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
  it('Buff and Loot are on at first, stored under the dw-autoplay- keys, after Attack and Nav; the filter row follows Loot', async () => {
    const a = await setup();
    expect([...a.root.querySelectorAll('.dwap-toggle')].map((b) => b.getAttribute('aria-label'))).toEqual(['Attack', 'Nav', 'Buff', 'Loot']);
    expect(a.buff.getAttribute('aria-checked')).toBe('true');
    expect(a.loot.getAttribute('aria-checked')).toBe('true');
    expect(a.q('.dwap-filter').hidden).toBe(false);
    a.buff.click();
    a.loot.click();
    expect(a.win.localStorage.getItem('dw-autoplay-buff')).toBe('0');
    expect(a.win.localStorage.getItem('dw-autoplay-loot')).toBe('0');
    expect(a.q('.dwap-filter').hidden).toBe(true);
    expect(a.setRun).not.toHaveBeenCalled();
    expect(a.setAssist).not.toHaveBeenCalled();
    a.icon.click();
    expect(a.setRun).toHaveBeenLastCalledWith({ attack: true, nav: false, buff: false, loot: false }, { buff: false, loot: null });
    // A new HUD in the same page reads them back.
    a.hud.dispose();
    const b = createAutoPlayHud(a.doc, a.doc.body, { setRun: a.setRun });
    expect(b.modules()).toEqual({ attack: true, nav: false, buff: false, loot: false });
    b.dispose();
  });

  it('only Buff or Loot on: the button starts nothing and says to enable Attack or Nav', async () => {
    const a = await setup();
    a.attack.click();
    a.icon.click();
    expect(a.setRun).not.toHaveBeenCalled();
    expect([...a.root.querySelectorAll('.dwap-status-line')].map((d) => d.textContent)).toEqual([AUTO_STATUS.pickModule]);
  });

  it('toggling Buff, Loot or the filter while running calls setAssist, not setRun', async () => {
    const a = await setup();
    a.hud.render({ fight: true, patrol: false });
    a.buff.click();
    expect(a.setAssist).toHaveBeenLastCalledWith({ buff: false, loot: STARTER });
    a.loot.click();
    expect(a.setAssist).toHaveBeenLastCalledWith({ buff: false, loot: null });
    a.loot.click();
    expect(a.setAssist).toHaveBeenLastCalledWith({ buff: false, loot: STARTER });
    expect(a.setAssist.mock.lastCall![0].loot).toBe(STARTER);
    await a.openFilter();
    a.options()[1].click();
    await settle();
    // By identity: the two presets may hold equal rules.
    expect(a.setAssist.mock.lastCall![0].loot).toBe(LOOT_PRESETS.light.rules);
    expect(a.setAssist.mock.lastCall![0].loot).not.toBe(STARTER);
    expect(a.setRun).not.toHaveBeenCalled();
  });

  it('a filter change while not running tells nobody; the next start carries it', async () => {
    const a = await setup();
    await a.openFilter();
    a.options()[1].click();
    await settle();
    expect(a.setAssist).not.toHaveBeenCalled();
    a.icon.click();
    expect(a.setRun.mock.lastCall![1].loot).toBe(LOOT_PRESETS.light.rules);
    expect(a.setRun.mock.lastCall![1].loot).not.toBe(STARTER);
  });

  it('the dropdown lists Starter, Light, the loaded files and Load a file...', async () => {
    const a = await setup();
    expect(a.q('.dwap-filter-list').hidden).toBe(true);
    expect(a.q('.dwap-filter-btn').textContent).toBe('Starter');
    await a.filters.save('mine.utl', '3,0,mine');
    await a.openFilter();
    expect(a.q('.dwap-filter-list').hidden).toBe(false);
    expect(a.q('.dwap-filter-btn').getAttribute('aria-expanded')).toBe('true');
    expect(a.optionNames()).toEqual(['Starter', 'Light', 'mine.utl']);
    expect(a.q('.dwap-filter-load').textContent).toBe('Load a file...');
  });

  it('a loaded file is used; a refused one keeps the choice and shows the reason; unusable rules are counted', async () => {
    const a = await setup();
    a.hud.render({ fight: true, patrol: false });
    await a.loadFile(fakeFilterFile('mine.utl', '335,12,mine'));
    expect(a.q('.dwap-filter-btn').textContent).toBe('mine.utl');
    expect(a.notes()).toEqual(["12 of 335 rules can't be used"]);
    expect(a.setAssist).toHaveBeenLastCalledWith({ buff: true, loot: [{ label: 'mine', action: 'keep', match: {} }] });
    const calls = a.setAssist.mock.calls.length;
    await a.loadFile(fakeFilterFile('notes.txt', 'BAD'));
    expect(a.q('.dwap-filter-btn').textContent).toBe('mine.utl');
    expect(a.notes()).toEqual(['notes.txt is not a VTank loot filter', "12 of 335 rules can't be used"]);
    expect(a.setAssist.mock.calls.length).toBe(calls);
  });

  it('a cancelled file picker changes nothing', async () => {
    const a = await setup();
    a.more.click();
    a.hud.render({ fight: true, patrol: false });
    await a.loadFile(null);
    expect(a.pick.opened).toBe(1);
    expect(a.q('.dwap-filter-btn').textContent).toBe('Starter');
    expect(a.notes()).toEqual([]);
    expect(a.setAssist).not.toHaveBeenCalled();
    expect(a.setRun).not.toHaveBeenCalled();
    expect(a.tray.hidden).toBe(false);
    expect(a.q('.dwap-filter-list').hidden).toBe(true);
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
    expect(a.q('.dwap-filter-btn').textContent).toBe('mine.utl');
    expect(a.notes()).toEqual(['"mine.utl" won\'t be remembered after this visit']);
  });

  it('a file can be removed, and removing the one in use falls back to Starter', async () => {
    const a = await setup();
    a.hud.render({ fight: true, patrol: false });
    await a.loadFile(fakeFilterFile('mine.utl', '3,0,mine'));
    await a.openFilter();
    const remove = [...a.root.querySelectorAll('.dwap-filter-remove')] as HTMLElement[];
    expect(remove.map((b) => b.getAttribute('aria-label'))).toEqual(['Remove mine.utl']);
    remove[0].click();
    await settle();
    expect(a.optionNames()).toEqual(['Starter', 'Light']);
    expect(a.q('.dwap-filter-btn').textContent).toBe('Starter');
    expect(a.setAssist.mock.lastCall![0].loot).toBe(STARTER);
  });

  it('the panel follows a character switch without a new HUD', async () => {
    let who = 'Srv:Ann';
    const a = await setup({ who: () => who });
    await a.openFilter();
    a.options()[1].click();
    await settle();
    who = 'Srv:Bo';
    a.hud.setVisible(false);
    a.hud.setVisible(true);
    await settle();
    expect(a.q('.dwap-filter-btn').textContent).toBe('Starter');
    who = 'Srv:Ann';
    a.hud.setVisible(false);
    a.hud.setVisible(true);
    await settle();
    expect(a.q('.dwap-filter-btn').textContent).toBe('Light');
  });

  it('with the dropdown open, Escape or a press elsewhere closes only the dropdown; again, the panel', async () => {
    const a = await setup();
    a.more.click();
    const press = (el: Element): void => { el.dispatchEvent(new a.win.Event('pointerdown', { bubbles: true })); };
    const escape = (): void => { a.doc.body.dispatchEvent(new a.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); };
    const list = (): boolean => a.q('.dwap-filter-list').hidden;
    await a.openFilter();
    press(a.attack);
    expect([list(), a.tray.hidden]).toEqual([true, false]);
    await a.openFilter();
    press(a.q('.dwap-filter-load'));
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

  it('opening the dropdown tries a file storage could not give', async () => {
    const files = memoryFilterBackend();
    let broken = false;
    const a = await setup({ files: { ...files, get: async (n) => { if (broken) throw new Error('x'); return files.get(n); } } });
    await a.loadFile(fakeFilterFile('mine.utl', '3,0,mine'));
    broken = true;
    const again = await setup({ files: { ...files, get: async (n) => { if (broken) throw new Error('x'); return files.get(n); } } });
    await again.picker.choose({ kind: 'file', name: 'mine.utl' });
    expect(again.q('.dwap-filter-btn').textContent).toBe('Starter');
    broken = false;
    await again.openFilter();
    expect(again.q('.dwap-filter-btn').textContent).toBe('mine.utl');
  });

  it('no control of the filter row keeps focus: not on a press, not after a click, open or closed', async () => {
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
