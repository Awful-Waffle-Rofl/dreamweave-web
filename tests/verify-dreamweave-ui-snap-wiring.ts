/**
 * DreamWeave UI snap, task B4: wireWindowSnap, the one object main.ts calls. A fake gameUI (the members the controller
 * reads and writes) plus a REAL wireUiLayout session and SnapController, and a fake connection that delivers every
 * event to every listener, exactly like aceConnection.on. Time is vitest's fake clock.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { wireWindowSnap } from '../packages/renderer/src/dreamweave/ui/snap/wireWindowSnap.js';
import { UI_LAYOUT_REQUEST, UI_LAYOUT_SAVE, UI_LAYOUT_UPDATE } from '../packages/renderer/src/dreamweave/ui/snap/uiLayoutWire.js';
import { REQUEST_RETRY_MS, SAVE_MIN_INTERVAL_MS } from '../packages/renderer/src/dreamweave/ui/snap/uiLayoutSession.js';
import type { WindowSnapHooks } from '../packages/renderer/src/dreamweave/ui/snap/snapController.js';
import type { Rect } from '../packages/renderer/src/dreamweave/ui/snap/snapModel.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const GOLDEN: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-ui-layout-v1-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) GOLDEN[m[1]] = fromHex(m[2]);
}
const opcodeOf = (b: Uint8Array): number => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0, true);
const SCREEN = { w: 800, h: 600 };

type Pos = { x: number; y: number };

function makeFixture(host: HTMLElement, rects: Map<number, Rect>) {
  const sent: Uint8Array[] = [];
  const logs: string[] = [];
  const applied: Array<Map<number, Pos>> = [];
  const gameUI = {
    windowSnap: null as WindowSnapHooks | null,
    snapWindowRects: () => new Map(rects),
    applySnapPositions: (p: ReadonlyMap<number, Pos>) => { applied.push(new Map(p)); },
    resetSnapWindowGeometry: (_ids: readonly number[]) => {},
    resetSnapWindowSizes: (_ids: readonly number[]) => {},
    hudScreen: () => ({ ...SCREEN }),
    adoptRadarDefaultSize: () => {},
    storedWindowPosition: (_id: number): Pos | null => null,
  };
  const wiring = wireWindowSnap({ gameUI, hudContainer: host, send: (b) => { sent.push(b); }, log: (t) => { logs.push(t); } });
  // The fake connection delivers to every listener, like aceConnection.on.
  const listeners: Array<(e: { type: string; data?: unknown }) => void> = [wiring.onConnectionEvent];
  const emit = (e: { type: string; data?: unknown }): void => { for (const l of listeners) l(e); };
  const direct = (opcode: number, payload: Uint8Array) => emit({ type: 'message', data: { type: 'direct', opcode, payload } });
  return { gameUI, wiring, sent, logs, applied, emit, direct };
}

describe('wireWindowSnap', () => {
  let host: HTMLElement;
  let rects: Map<number, Rect>;
  beforeEach(async () => {
    vi.useFakeTimers();
    const win = await loadDomWindow({ innerWidth: 800, innerHeight: 600 });
    host = win.document.createElement('div');
    rects = new Map([[14, { x: 600, y: 300, w: 150, h: 150 }], [8, { x: 0, y: 400, w: 400, h: 100 }]]);
  });
  afterEach(() => { vi.useRealTimers(); });

  it('attaches the controller as the hooks at creation', () => {
    const f = makeFixture(host, rects);
    expect(f.gameUI.windowSnap).toBe(f.wiring.controller);
  });

  it('onPlayerDescription sends exactly one message, a UiLayoutRequest (0f 00 57 44)', () => {
    const f = makeFixture(host, rects);
    f.wiring.onPlayerDescription();
    expect(f.sent).toHaveLength(1);
    expect(Array.from(f.sent[0].slice(0, 4))).toEqual([0x0f, 0x00, 0x57, 0x44]);
    expect(opcodeOf(f.sent[0])).toBe(UI_LAYOUT_REQUEST);
  });

  it('a second request while one is pending does not stack a retry timer', () => {
    const f = makeFixture(host, rects);
    f.wiring.onPlayerDescription();
    f.wiring.onLoginComplete();
    expect(f.sent).toHaveLength(2);
    vi.advanceTimersByTime(REQUEST_RETRY_MS);
    expect(f.sent).toHaveLength(3); // ONE retry, not two
  });

  it('a layout reply applies the stored snaps: window 14 goes to the top-right corner', () => {
    const f = makeFixture(host, rects);
    f.wiring.onPlayerDescription();
    f.direct(UI_LAYOUT_UPDATE, GOLDEN.update);
    expect(f.applied.length).toBeGreaterThan(0);
    expect(f.applied[f.applied.length - 1].get(14)).toEqual({ x: SCREEN.w - 150, y: 0 });
    expect(f.gameUI.windowSnap!.placeFor(14)).toEqual({ x: SCREEN.w - 150, y: 0 });
  });

  it('an update nobody asked for, and a non-direct message, change nothing', () => {
    const f = makeFixture(host, rects);
    f.direct(UI_LAYOUT_UPDATE, GOLDEN.update);
    f.emit({ type: 'message', data: { type: 'event', opcode: UI_LAYOUT_UPDATE, payload: GOLDEN.update } });
    expect(f.applied).toHaveLength(0);
    expect(f.sent).toHaveLength(0);
  });

  it('a drag near the screen edge shows guides on the HUD host, and the drop clears them', () => {
    const f = makeFixture(host, rects);
    f.wiring.onPlayerDescription();
    f.direct(UI_LAYOUT_UPDATE, GOLDEN.none);
    const hooks = f.gameUI.windowSnap!;
    hooks.dragMove(14, { x: 648, y: 2, w: 150, h: 150 }, false);
    expect(host.querySelectorAll('[data-snap-guide]').length).toBeGreaterThan(0);
    hooks.drop(14, { x: 648, y: 2, w: 150, h: 150 }, false);
    expect(host.querySelectorAll('[data-snap-guide]')).toHaveLength(0);
  });

  describe('teardown (Review Focus 1)', () => {
    it('detaches the hooks, clears the guides, and a throttled save never sends afterwards', () => {
      const f = makeFixture(host, rects);
      f.wiring.onPlayerDescription();
      f.direct(UI_LAYOUT_UPDATE, GOLDEN.update);
      const hooks = f.gameUI.windowSnap!;
      f.sent.length = 0; // (the load itself saved once: the golden layout predates window 21's dock)
      vi.advanceTimersByTime(SAVE_MIN_INTERVAL_MS);
      hooks.drop(14, { x: 600, y: 300, w: 150, h: 150 }, true); // alt: unsnapped, first save sends at once
      expect(f.sent.map(opcodeOf)).toEqual([UI_LAYOUT_SAVE]);
      hooks.dragMove(8, { x: 3, y: 3, w: 400, h: 100 }, false);
      hooks.drop(8, { x: 3, y: 3, w: 400, h: 100 }, true); // within the throttle window: held back
      expect(f.sent).toHaveLength(1);
      hooks.dragMove(14, { x: 648, y: 2, w: 150, h: 150 }, false); // a guide is on screen when the session ends
      expect(host.querySelectorAll('[data-snap-guide]').length).toBeGreaterThan(0);
      f.wiring.teardown();
      expect(f.gameUI.windowSnap).toBeNull();
      expect(host.querySelectorAll('[data-snap-guide]')).toHaveLength(0);
      vi.advanceTimersByTime(SAVE_MIN_INTERVAL_MS * 10);
      expect(f.sent).toHaveLength(1);
      // A stale reference to the old hooks (a drag that outlived the logout) still sends nothing.
      hooks.drop(14, { x: 500, y: 200, w: 150, h: 150 }, true);
      vi.advanceTimersByTime(SAVE_MIN_INTERVAL_MS * 10);
      expect(f.sent).toHaveLength(1);
    });

    it('character B starts clean: A\'s intents and held save do not reach B\'s session', () => {
      const f = makeFixture(host, rects);
      f.wiring.onPlayerDescription();
      f.direct(UI_LAYOUT_UPDATE, GOLDEN.update);
      const a = f.gameUI.windowSnap!;
      a.drop(14, { x: 600, y: 300, w: 150, h: 150 }, true);
      a.drop(8, { x: 3, y: 3, w: 400, h: 100 }, true); // held back
      f.wiring.teardown();
      f.sent.length = 0;
      // Next session: the hooks come back on PlayerDescription, a fresh request goes out.
      f.wiring.onPlayerDescription();
      expect(f.gameUI.windowSnap).toBe(f.wiring.controller);
      expect(f.sent.map(opcodeOf)).toEqual([UI_LAYOUT_REQUEST]);
      // Before B's layout arrives, nothing is saved even if the player drags.
      f.gameUI.windowSnap!.drop(14, { x: 100, y: 100, w: 150, h: 150 }, true);
      vi.advanceTimersByTime(SAVE_MIN_INTERVAL_MS * 3); // under the retry spacing
      expect(f.sent.map(opcodeOf)).toEqual([UI_LAYOUT_REQUEST]);
      // B's reply is 'none': B gets the defaults. A's alt-drop had DELETED window 8's intent, so a leaked A state would
      // save without '8'; B's own pre-load drop on 14 (alt) removes 14.
      f.direct(UI_LAYOUT_UPDATE, GOLDEN.none);
      const saves = f.sent.filter((b) => opcodeOf(b) === UI_LAYOUT_SAVE);
      expect(saves.length).toBeGreaterThan(0);
      for (const s of saves) {
        const json = new TextDecoder().decode(s.slice(12));
        const w = JSON.parse(json).windows;
        expect(w['8']).toEqual({ h: 'left', v: 'bottom', dx: 0, dy: 0 });
        expect(w['14']).toBeUndefined();
      }
    });

    it('a disconnected event tears everything down the same way, and a pending retry stops', () => {
      const f = makeFixture(host, rects);
      f.wiring.onPlayerDescription();
      f.emit({ type: 'disconnected' });
      expect(f.gameUI.windowSnap).toBeNull();
      f.sent.length = 0;
      vi.advanceTimersByTime(REQUEST_RETRY_MS * 6);
      expect(f.sent).toHaveLength(0);
    });

    it('teardown is idempotent and safe before any session', () => {
      const f = makeFixture(host, rects);
      f.wiring.teardown();
      f.wiring.teardown();
      expect(f.gameUI.windowSnap).toBeNull();
    });
  });
});
