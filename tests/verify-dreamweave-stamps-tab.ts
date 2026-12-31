/** The Quests window's Stamps tab body (dreamweave/quests/StampsTab), mounted into a happy-dom element. */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { StampsState } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { StampsTab } from '../packages/renderer/src/dreamweave/quests/StampsTab.js';
import { loadDomWindow } from './_harness/dom.js';
import { ladderState } from './_harness/stampLadder.js';

describe('Stamps tab', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let win: any;
  beforeAll(async () => { win = await loadDomWindow(); });

  const setup = (state: StampsState | null = ladderState(612, { claimed: [100, 250] })) => {
    const held = { state };
    const goMarketplace = vi.fn();
    const tab = new StampsTab(win.document, { stamps: () => held.state, goMarketplace });
    const body = win.document.createElement('div') as HTMLElement;
    win.document.body.appendChild(body);
    return { held, goMarketplace, tab, body };
  };
  const all = (el: HTMLElement, sel: string): HTMLElement[] => Array.from(el.querySelectorAll<HTMLElement>(sel));
  const texts = (el: HTMLElement, sel: string): string[] => all(el, sel).map((e) => e.textContent ?? '');
  const button = (el: HTMLElement, text: string): HTMLButtonElement => all(el, 'button').find((b) => b.textContent === text) as HTMLButtonElement;
  const press = (b: HTMLButtonElement, detail: number): void => {
    b.focus();
    b.dispatchEvent(new win.MouseEvent('click', { bubbles: true, detail }));
  };

  it('is listed only with an enabled ladder; the dot while something waits; no count', () => {
    const { held, tab } = setup();
    expect([tab.available, tab.dot, tab.count]).toEqual([true, true, 0]);
    held.state = ladderState(40);
    expect([tab.available, tab.dot]).toEqual([true, false]);
    held.state = ladderState(612, { enabled: false });
    expect([tab.available, tab.dot]).toEqual([false, false]);
    held.state = { ...ladderState(612), rows: [] };
    expect(tab.available).toBe(false);
    held.state = null;
    expect([tab.available, tab.dot]).toEqual([false, false]);
  });

  it('draws the headline, the ready box and the rows', () => {
    const { tab, body } = setup();
    tab.mount(body);
    expect(body.querySelector('.dwst-total')!.textContent).toBe('612');
    expect(body.textContent).toContain('stamps on this account');
    expect(body.querySelector('.dwst-pay')!.textContent).toBe('138 to the next payout: Mines gem, Low crate');
    expect((body.querySelector('.dwst-fill') as HTMLElement).style.width).toBe('45%');
    expect(body.querySelector('.dwst-ready')!.textContent).toContain('Ready at Watari Jun');
    expect(body.querySelector('.dwst-ready')!.textContent).toContain('Drift gem, Low crate');
    expect(body.querySelector('.dwst-best')).toBeNull();
    expect(texts(body, '.dwst-n')).toEqual(['500', '600', 'You', '700', '750', '800', '900', '1,000']);
    expect(all(body, '.dwst-row')[0].classList.contains('dwst-t-ready')).toBe(true);
    expect(all(body, '.dwst-row')[0].querySelector('.dwst-node')!.classList.contains('dwst-diamond')).toBe(true);
  });

  it('nothing waiting: no box; a best above the total: the muted line', () => {
    const { tab, body } = setup(ladderState(960, { highWater: 1040, claimed: [100, 250, 500, 750], claimedCrates: [1000] }));
    tab.mount(body);
    expect(body.querySelector('.dwst-ready')).toBeNull();
    expect(body.querySelector('.dwst-best')!.textContent).toBe('Milestones count your best: 1,040');
  });

  it('Go calls goMarketplace once; a pointer click leaves no focus, a keyboard press keeps it', () => {
    const { tab, body, goMarketplace } = setup();
    tab.mount(body);
    const go = button(body, 'Go (/mp)');
    expect(go.title).toBe('Recall to the Marketplace, the same as typing /mp');
    press(go, 1);
    expect(goMarketplace).toHaveBeenCalledTimes(1);
    expect(win.document.activeElement).not.toBe(go);
    press(go, 0);
    expect(win.document.activeElement).toBe(go);
  });

  it('the earlier and later ends open, stay open across a remount, and close on reset', () => {
    const { tab, body } = setup();
    tab.mount(body);
    press(button(body, 'Show 5 earlier milestones'), 1);
    expect(texts(body, '.dwst-n')[0]).toBe('100');
    press(button(body, 'Show the rest, up to 5,000'), 0);
    expect(texts(body, '.dwst-n').at(-1)).toBe('5,000');
    // A keyboard press keeps the focus on the same control after the redraw.
    expect(win.document.activeElement).toBe(button(body, 'Show fewer'));
    expect(tab.update(0)).toBe(true); // the click redrew: the window places itself again
    expect(tab.update(0)).toBe(false);
    tab.unmount();
    body.textContent = '';
    tab.mount(body);
    expect(button(body, 'Hide earlier milestones')).toBeDefined();
    tab.reset();
    expect(tab.update(0)).toBe(true);
    expect(button(body, 'Show 5 earlier milestones')).toBeDefined();
    expect(button(body, 'Show the rest, up to 5,000')).toBeDefined();
  });

  it('a keyboard press gets its focus back without moving the scroll', () => {
    const { tab, body } = setup();
    tab.mount(body);
    const later = button(body, 'Show the rest, up to 5,000');
    later.focus();
    const focus = vi.spyOn(win.HTMLElement.prototype as HTMLElement, 'focus');
    later.dispatchEvent(new win.MouseEvent('click', { bubbles: true, detail: 0 }));
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
    expect(win.document.activeElement).toBe(button(body, 'Show fewer'));
    focus.mockRestore();
  });

  it('a ladder that lost its rows empties the body', () => {
    const { held, tab, body } = setup();
    tab.mount(body);
    held.state = { ...ladderState(612), rows: [] };
    expect(tab.update(0)).toBe(true);
    expect(body.textContent).toBe('');
  });

  it('redraws only when the state object changed', () => {
    const { held, tab, body } = setup();
    expect(tab.update(0)).toBe(false); // not mounted
    tab.mount(body);
    const node = body.querySelector('.dwst-total');
    expect(tab.update(0)).toBe(false);
    expect(body.querySelector('.dwst-total')).toBe(node);
    held.state = ladderState(640, { claimed: [100, 250] });
    expect(tab.update(0)).toBe(true);
    expect(body.querySelector('.dwst-total')!.textContent).toBe('640');
  });

  it('after unmount it touches the element no more', () => {
    const { held, tab, body } = setup();
    tab.mount(body);
    tab.unmount();
    body.textContent = 'another tab';
    held.state = ladderState(640);
    expect(tab.update(0)).toBe(false);
    expect(body.textContent).toBe('another tab');
  });

  it('a state that went away empties the body', () => {
    const { held, tab, body } = setup();
    tab.mount(body);
    held.state = null;
    expect(tab.update(0)).toBe(true);
    expect(body.textContent).toBe('');
  });

  it('adds its style sheet once', () => {
    const a = setup();
    const b = setup();
    a.tab.mount(a.body);
    b.tab.mount(b.body);
    expect(win.document.querySelectorAll('#dw-stamps-style')).toHaveLength(1);
  });
});
