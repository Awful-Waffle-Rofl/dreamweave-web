/** DreamWeave auto-play HUD: the upper-left Automations icon, its master button, details panel and the circling light (happy-dom). */
import { describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { AUTO_HUD_ROOT_ID, createAutoPlayHud } from '../packages/renderer/src/dreamweave/autoplay/AutoPlayHud.js';
import { ZLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';
import { AUTO_STATUS } from '../packages/renderer/src/dreamweave/autoplay/copy.js';

async function setup(opts: { reduced?: boolean; store?: Record<string, string>; keepStore?: boolean } = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1000, innerHeight: 700 });
  if (opts.reduced) win.matchMedia = (q: string) => ({ matches: q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {} });
  const doc = win.document as Document;
  if (!opts.keepStore) win.localStorage.clear();
  for (const [k, v] of Object.entries(opts.store ?? {})) win.localStorage.setItem(k, v);
  const setRun = vi.fn();
  const hud = createAutoPlayHud(doc, doc.body, { setRun });
  hud.setVisible(true);
  const root = doc.getElementById(AUTO_HUD_ROOT_ID) as HTMLElement;
  const icon = root.querySelector('.dwap-auto') as HTMLElement;
  const more = root.querySelector('.dwap-more') as HTMLElement;
  const tray = root.querySelector('.dwap-tray') as HTMLElement;
  const attack = root.querySelector('.dwap-fight') as HTMLElement;
  const nav = root.querySelector('.dwap-patrol') as HTMLElement;
  return { win, doc, hud, root, icon, more, tray, attack, nav, setRun };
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
    expect(setRun).toHaveBeenLastCalledWith({ attack: true, nav: false });
    expect(tray.hidden).toBe(true);
    hud.render({ fight: true, patrol: false });
    expect(icon.getAttribute('aria-pressed')).toBe('true');
    icon.click();
    expect(setRun).toHaveBeenLastCalledWith({ attack: false, nav: false });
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
    expect(a.hud.modules()).toEqual({ attack: true, nav: false });
    expect(a.attack.getAttribute('aria-checked')).toBe('true');
    expect(a.nav.getAttribute('aria-checked')).toBe('false');
    a.nav.click();
    a.attack.click();
    expect(a.hud.modules()).toEqual({ attack: false, nav: true });
    expect(a.win.localStorage.getItem('dw-autoplay-attack')).toBe('0');
    expect(a.win.localStorage.getItem('dw-autoplay-nav')).toBe('1');
    // The master off: changing a preference starts nothing.
    expect(a.setRun).not.toHaveBeenCalled();
    // A new HUD in the same page reads them back, and starts with them.
    a.hud.dispose();
    const b = createAutoPlayHud(a.doc, a.doc.body, { setRun: a.setRun });
    expect(b.modules()).toEqual({ attack: false, nav: true });
    b.dispose();
  });

  it('missing or garbage stored values fall back to the defaults', async () => {
    const g = await setup({ store: { 'dw-autoplay-attack': 'maybe', 'dw-autoplay-nav': '{}' } });
    expect(g.hud.modules()).toEqual({ attack: true, nav: false });
    const h = await setup({ store: { 'dw-autoplay-attack': '0', 'dw-autoplay-nav': '1' } });
    expect(h.hud.modules()).toEqual({ attack: false, nav: true });
  });

  it('Nav only starts with { attack: false, nav: true }; both enabled with both', async () => {
    const a = await setup({ store: { 'dw-autoplay-attack': '0', 'dw-autoplay-nav': '1' } });
    a.icon.click();
    expect(a.setRun).toHaveBeenLastCalledWith({ attack: false, nav: true });
    const b = await setup({ store: { 'dw-autoplay-attack': '1', 'dw-autoplay-nav': '1' } });
    b.icon.click();
    expect(b.setRun).toHaveBeenLastCalledWith({ attack: true, nav: true });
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
    expect(setRun).toHaveBeenLastCalledWith({ attack: true, nav: true });
    attack.click();
    expect(setRun).toHaveBeenLastCalledWith({ attack: false, nav: true });
    nav.click();
    expect(setRun).toHaveBeenLastCalledWith({ attack: false, nav: false });
  });

  it('a controller stop (render off) shows the master off and leaves the preferences alone', async () => {
    const { hud, icon, root, win } = await setup({ store: { 'dw-autoplay-attack': '1', 'dw-autoplay-nav': '1' } });
    hud.render({ fight: true, patrol: true });
    expect(root.classList.contains('dw-autoplay-active')).toBe(true);
    expect(icon.getAttribute('aria-pressed')).toBe('true');
    hud.render({ fight: false, patrol: false });
    expect(root.classList.contains('dw-autoplay-active')).toBe(false);
    expect(icon.getAttribute('aria-pressed')).toBe('false');
    expect(hud.modules()).toEqual({ attack: true, nav: true });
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
    createAutoPlayHud(doc, doc.body, { setRun() {}, extraIcons: [extra] });
    const slots = doc.getElementById(AUTO_HUD_ROOT_ID)!.children;
    expect(slots.length).toBe(2);
    expect(slots[1]!.contains(extra)).toBe(true);
  });
});
