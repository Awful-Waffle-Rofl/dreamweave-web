/**
 * The 3D canvas's box is measured on events (initial size, window resize, ResizeObserver), never per frame: the
 * target indicator and the mouse hover pick read the cached box, so neither forces a layout every frame.
 */
import { describe, it, expect } from 'vitest';
import { createCanvasViewport, installCanvasViewport } from '../packages/renderer/src/scene/CanvasViewport.js';

describe('createCanvasViewport', () => {
  it('starts at the fallback size, then follows the element on refresh, in place', () => {
    let rect = { left: 0, top: 0, width: 800, height: 600 };
    const vp = createCanvasViewport(() => ({ getBoundingClientRect: () => rect }), 1024, 768);
    const same = vp;
    expect([vp.left, vp.top, vp.width, vp.height]).toEqual([0, 0, 1024, 768]);
    vp.refresh();
    expect([vp.left, vp.top, vp.width, vp.height]).toEqual([0, 0, 800, 600]);
    rect = { left: 5, top: 7, width: 640, height: 480 };
    expect([vp.width, vp.height]).toEqual([800, 600]); // a per-frame reader sees no change until refresh
    vp.refresh();
    expect(same).toBe(vp);
    expect([vp.left, vp.top, vp.width, vp.height]).toEqual([5, 7, 640, 480]);
  });

  it('a window resize listener that resizes first and then calls refresh measures the new size', () => {
    const win = new EventTarget();
    const el = { w: 800, h: 600 };
    const vp = createCanvasViewport(() => ({ getBoundingClientRect: () => ({ left: 0, top: 0, width: el.w, height: el.h }) }), 0, 0);
    vp.refresh();
    win.addEventListener('resize', () => { el.w = 1280; el.h = 720; }); // SceneManager.resize's setSize
    win.addEventListener('resize', vp.refresh);
    win.dispatchEvent(new Event('resize'));
    expect([vp.width, vp.height]).toEqual([1280, 720]);
  });

  it('keeps the last box when the canvas is not there yet', () => {
    const vp = createCanvasViewport(() => null, 300, 200);
    vp.refresh();
    expect([vp.width, vp.height]).toEqual([300, 200]);
  });
});

describe('installCanvasViewport', () => {
  type Win = { addEventListener(t: 'resize', l: () => void): void; removeEventListener(t: 'resize', l: () => void): void; dispatchEvent(e: Event): boolean };
  const setup = (withObserver: boolean) => {
    const win = new EventTarget() as unknown as Win;
    const box = { w: 800, h: 600 };
    const calls: string[] = [];
    const observers: Array<{ cb: () => void; observed: unknown[]; disconnected: boolean }> = [];
    class FakeRO {
      rec = { cb: () => {}, observed: [] as unknown[], disconnected: false };
      constructor(cb: () => void) { this.rec.cb = cb; observers.push(this.rec); }
      observe(el: unknown) { this.rec.observed.push(el); }
      disconnect() { this.rec.disconnected = true; }
    }
    const el = { getBoundingClientRect: () => ({ left: 3, top: 4, width: box.w, height: box.h }) } as unknown as Element & { getBoundingClientRect(): { left: number; top: number; width: number; height: number } };
    const h = installCanvasViewport({
      win, element: () => el,
      resizeScene: () => { calls.push('scene'); box.w = 1280; box.h = 720; },
      fallbackWidth: 1, fallbackHeight: 1,
      ResizeObserverCtor: withObserver ? (FakeRO as unknown as new (cb: () => void) => { observe(el: Element): void; disconnect(): void }) : undefined,
    });
    return { win, box, calls, observers, h, el };
  };

  it('measures once at install, after the initial scene resize', () => {
    const { h, calls } = setup(false);
    expect(calls).toEqual(['scene']);
    expect([h.viewport.left, h.viewport.top, h.viewport.width, h.viewport.height]).toEqual([3, 4, 1280, 720]);
  });

  it('a window resize resizes the scene first, then measures the canvas at its new size', () => {
    const { h, win, box, calls } = setup(false);
    box.w = 999; box.h = 555; // the canvas box before the scene resize runs
    expect(h.viewport.width).toBe(1280);
    win.dispatchEvent(new Event('resize'));
    expect(calls).toEqual(['scene', 'scene']);
    expect([h.viewport.width, h.viewport.height]).toEqual([1280, 720]); // resizeScene set the box, then refresh read it (measure-first would read 999)
  });

  it('the ResizeObserver backstop re-measures with no window resize, and uninstall detaches both', () => {
    const { h, win, box, observers, el } = setup(true);
    expect(observers.length).toBe(1);
    expect(observers[0].observed).toEqual([el]);
    box.w = 640; box.h = 360;
    observers[0].cb();
    expect([h.viewport.width, h.viewport.height]).toEqual([640, 360]);
    h.uninstall();
    expect(observers[0].disconnected).toBe(true);
    box.w = 100;
    win.dispatchEvent(new Event('resize'));
    expect(h.viewport.width).toBe(640);
  });
});
