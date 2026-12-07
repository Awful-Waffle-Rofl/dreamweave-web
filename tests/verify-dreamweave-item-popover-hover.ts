/**
 * Item popover dwell machine, driven by a fake clock and scheduler.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createHoverMachine, type HoverMachine } from '../packages/renderer/src/dreamweave/ui/itemPopover/hoverMachine.js';

class Fake {
  t = 0;
  private timers: { at: number; fn: () => void; live: boolean }[] = [];
  now = (): number => this.t;
  schedule = (fn: () => void, ms: number): (() => void) => {
    const e = { at: this.t + ms, fn, live: true };
    this.timers.push(e);
    return () => { e.live = false; };
  };
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const next = this.timers.filter((e) => e.live && e.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.t = next.at; next.live = false; next.fn();
    }
    this.t = end;
  }
  pending(): number { return this.timers.filter((e) => e.live).length; }
}

describe('item popover hover machine', () => {
  let f: Fake;
  let log: string[];
  let m: HoverMachine;
  beforeEach(() => {
    f = new Fake(); log = [];
    m = createHoverMachine({ now: f.now, schedule: f.schedule, dwellMs: 250, show: (c) => log.push(`show ${c}`), hide: () => log.push('hide') });
  });

  it('shows after exactly the dwell, not before', () => {
    m.enter('a');
    f.advance(249); expect(log).toEqual([]);
    f.advance(1); expect(log).toEqual(['show a']);
  });

  it('moving inside the cell does not restart the dwell', () => {
    m.enter('a');
    f.advance(200); m.move(); f.advance(40); m.move();
    expect(log).toEqual([]);
    f.advance(10);
    expect(log).toEqual(['show a']);
  });

  it('re-sending enter for the same cell does not restart the dwell', () => {
    m.enter('a'); f.advance(200); m.enter('a'); f.advance(50);
    expect(log).toEqual(['show a']);
  });

  it('leaving before the dwell ends shows nothing and leaves no timer', () => {
    m.enter('a'); f.advance(100); m.leave(); f.advance(1000);
    expect(log).toEqual([]);
    expect(f.pending()).toBe(0);
  });

  it('leaving a shown popover hides it', () => {
    m.enter('a'); f.advance(250); m.leave();
    expect(log).toEqual(['show a', 'hide']);
    expect(m.state()).toEqual({ hovered: null, shown: null });
  });

  it('instant swap: entering another cell within 300 ms of leaving shows at once; 301 ms waits the dwell', () => {
    m.enter('a'); f.advance(250); m.leave(); f.advance(300); m.enter('b');
    expect(log).toEqual(['show a', 'hide', 'show b']);
    m.leave(); f.advance(301); m.enter('c');
    expect(log).toEqual(['show a', 'hide', 'show b', 'hide']);
    f.advance(249); expect(log).toHaveLength(4);
    f.advance(1); expect(log[4]).toBe('show c');
  });

  it('entering another cell with no leave in between swaps at once', () => {
    m.enter('a'); f.advance(250); m.enter('b');
    expect(log).toEqual(['show a', 'hide', 'show b']);
  });

  it('no instant swap when the previous cell never showed a popover', () => {
    m.enter('a'); f.advance(100); m.leave(); m.enter('b');
    f.advance(249); expect(log).toEqual([]);
    f.advance(1); expect(log).toEqual(['show b']);
  });

  it('each shown popover opens its own swap window', () => {
    m.enter('a'); f.advance(250); m.leave(); m.enter('b'); m.leave(); f.advance(10); m.enter('c');
    // b was shown, so leaving b opens a fresh window: c is instant too.
    expect(log).toEqual(['show a', 'hide', 'show b', 'hide', 'show c']);
  });

  it.each(['dragStart', 'windowBlur', 'mouseLeftWindow'] as const)('%s hides a shown popover', (ev) => {
    m.enter('a'); f.advance(250); m[ev]();
    expect(log).toEqual(['show a', 'hide']);
  });

  it.each(['dragStart', 'windowBlur', 'examineOpened', 'mouseLeftWindow'] as const)('%s cancels a pending dwell', (ev) => {
    m.enter('a'); f.advance(100); m[ev](); f.advance(1000);
    expect(log).toEqual([]);
  });

  it.each(['dragStart', 'windowBlur', 'mouseLeftWindow'] as const)('after %s, re-entering the same cell shows after exactly the dwell', (ev) => {
    m.enter('a'); f.advance(250); m[ev](); f.advance(5000);
    expect(log).toEqual(['show a', 'hide']);
    m.enter('a'); f.advance(249);
    expect(log).toEqual(['show a', 'hide']);
    f.advance(1);
    expect(log).toEqual(['show a', 'hide', 'show a']);
  });

  it('mouseLeftWindow owes no instant swap', () => {
    m.enter('a'); f.advance(250); m.mouseLeftWindow(); m.enter('b'); f.advance(249);
    expect(log).toEqual(['show a', 'hide']);
    f.advance(1); expect(log[2]).toBe('show b');
  });

  it('examineOpened hides the popover and the same cell stays hidden', () => {
    m.enter('a'); f.advance(250); m.examineOpened();
    expect(log).toEqual(['show a', 'hide']);
    f.advance(5000); m.move();
    expect(log).toEqual(['show a', 'hide']);
    m.enter('a'); f.advance(1000); // no leave: still the same cell
    expect(log).toEqual(['show a', 'hide']);
  });

  it('with Examine open a DIFFERENT item shows after the normal dwell, not instantly', () => {
    m.enter('a'); f.advance(250); m.examineOpened();
    m.enter('b');
    expect(log).toEqual(['show a', 'hide']);
    f.advance(249); expect(log).toHaveLength(2);
    f.advance(1); expect(log).toEqual(['show a', 'hide', 'show b']);
  });

  it('examineOpened on a pending cell suppresses it too; leave and re-enter shows it again', () => {
    m.enter('a'); f.advance(100); m.examineOpened(); f.advance(1000);
    expect(log).toEqual([]);
    m.leave(); m.enter('a'); f.advance(250);
    expect(log).toEqual(['show a']);
  });

  it('examineOpened with nothing hovered does nothing', () => {
    m.examineOpened();
    expect(log).toEqual([]);
    m.enter('a'); f.advance(250);
    expect(log).toEqual(['show a']);
  });

  it('setDwell applies to the next entry', () => {
    m.setDwell(500);
    m.enter('a'); f.advance(499); expect(log).toEqual([]);
    f.advance(1); expect(log).toEqual(['show a']);
  });

  it('setDwell during a pending dwell keeps the entry time: only the remainder changes', () => {
    m.enter('a'); f.advance(200); m.setDwell(300);
    f.advance(99); expect(log).toEqual([]);
    f.advance(1); expect(log).toEqual(['show a']);
    // shortening below the elapsed time shows at once
    m.leave(); f.advance(1000); m.enter('b'); f.advance(100); m.setDwell(100); f.advance(0);
    expect(log).toEqual(['show a', 'hide', 'show b']);
  });

  it('re-entering the SAME cell within the swap window shows at once (accepted: no flicker-dwell on a cell edge)', () => {
    m.enter('a'); f.advance(250); m.leave(); f.advance(50); m.enter('a');
    expect(log).toEqual(['show a', 'hide', 'show a']);
  });

  it('setDwell on a cell entered after an earlier entry measures from the NEW entry time', () => {
    m.enter('a'); f.advance(250); m.leave(); f.advance(1000); m.enter('b'); f.advance(50); m.setDwell(300);
    f.advance(249); expect(log).toEqual(['show a', 'hide']);
    f.advance(1); expect(log).toEqual(['show a', 'hide', 'show b']);
  });

  it('setDwell with a non-finite value keeps the current dwell', () => {
    m.setDwell(NaN); m.setDwell(Infinity);
    m.enter('a'); f.advance(249); expect(log).toEqual([]);
    f.advance(1); expect(log).toEqual(['show a']);
    m.leave(); f.advance(1000); m.enter('b'); f.advance(100); m.setDwell(NaN);
    f.advance(149); expect(log).toHaveLength(2);
    f.advance(1); expect(log).toEqual(['show a', 'hide', 'show b']);
  });

  it('a leave in the middle of a swap window then a long wait leaves nothing scheduled', () => {
    m.enter('a'); f.advance(250); m.leave(); f.advance(400); m.enter('b'); m.leave();
    f.advance(1000);
    expect(f.pending()).toBe(0);
    expect(log).toEqual(['show a', 'hide']);
  });
});
