/**
 * The World Map window's sidebar pin list (dreamweave/pins/pinMapList.ts) on a real happy-dom document: rows in slot order
 * with exact-position coordinates, Clear sending PinOp.Clear for the slot, no Clear on a quest pin, a click centring the map,
 * rebuilds on store changes, and the pins-off and empty texts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { DAT_PINS } from '../packages/renderer/src/dreamweave/files/pins.ts';
import { WorldMapWindow } from '../packages/renderer/src/dreamweave/map/WorldMapWindow.ts';
import { WorldMapImageStore } from '../packages/renderer/src/dreamweave/map/worldMapImage.ts';
import { imageUrl, pointerUrl, serializeWorldMapPointer, type WorldMapPointer } from '../packages/renderer/src/dreamweave/map/worldMapFormat.ts';
import { PinStore } from '../packages/renderer/src/dreamweave/pins/pinStore.ts';
import { PinFlag, PinOp, type PinEntry, type PinRequestArgs } from '../packages/renderer/src/dreamweave/pins/pinWire.ts';
import { PINS_OFF_TEXT } from '../packages/renderer/src/dreamweave/pins/pinsPanelModel.ts';
import { PIN_LIST_EMPTY_TEXT, pinMapCoordText, worldMapPinListSource } from '../packages/renderer/src/dreamweave/pins/pinMapList.ts';
import { mapCoordinateText, mapCoordsOfCell } from '../packages/renderer/src/ui/MapMarkers.ts';
import { PIN_COLORS } from '../packages/renderer/src/dreamweave/pins/pinPlacement.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const DOM_GLOBALS = ['window', 'document', 'Event', 'MouseEvent', 'KeyboardEvent', 'HTMLElement'] as const;
const saved: Record<string, unknown> = {};
let prevPath2D: unknown;
beforeAll(() => {
  installDomGlobals(domWindow, DOM_GLOBALS, saved);
  const g = globalThis as Record<string, unknown>;
  prevPath2D = g.Path2D;
  g.Path2D = class { constructor(_d?: string) { /* paths are not drawn here */ } };
});
afterAll(() => {
  restoreDomGlobals(DOM_GLOBALS, saved);
  const g = globalThis as Record<string, unknown>;
  if (prevPath2D === undefined) delete g.Path2D; else g.Path2D = prevPath2D;
});


const H = (c: string): string => c.repeat(64);
const PINS = { cell: DAT_PINS.cell!.sha256, portal: DAT_PINS.portal!.sha256 };
const POINTER: WorldMapPointer = {
  v: 1, cell: PINS.cell, portal: PINS.portal, bake: 1,
  full: { hash: H('c'), bytes: 3_654_990, size: 4080 },
  overview: { hash: H('d'), bytes: 300_000, size: 1020 },
};
const settle = async (): Promise<void> => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

function makeImageStore() {
  const requested: string[] = [];
  const store = new WorldMapImageStore({
    baseUrl: '', pins: PINS, log: () => undefined, now: () => 0,
    fetchFn: async (url) => {
      requested.push(url);
      let status = 404;
      let body = '';
      if (url === pointerUrl('')) { { status = 200; body = serializeWorldMapPointer(POINTER); } }
      else if (url === imageUrl(POINTER.overview.hash)) { status = 200; body = 'o'.repeat(1020); }
      return { ok: status === 200, status, text: async () => body, blob: async () => new Blob([body]) };
    },
    decode: async (blob) => ({ width: blob.size, close: () => undefined }) as unknown as ImageBitmap,
  });
  return store;
}



/** Holtburg's map coordinates are 42.1N, 33.6E: landblock 0xA9B4, outdoor cell (3, 0) in it, 6 m into the cell. */
const HOLTBURG_CELL = (((0xa9 << 24) | (0xb4 << 16) | 1) >>> 0);
const entry = (slot: number, over: Partial<PinEntry> = {}): PinEntry => ({
  slot, flags: 0, cellId: HOLTBURG_CELL, x: 78, y: 6, z: 50, realmId: 0, label: `Pin ${slot}`, place: '', ...over,
});

interface Fx { win: WorldMapWindow; parent: HTMLElement; store: PinStore; sent: PinRequestArgs[] }
let fx: Fx | null = null;
afterEach(() => { fx?.win.dispose(); fx?.parent.remove(); fx = null; });

async function fixture(entries: PinEntry[], enabled = true): Promise<Fx> {
  const parent = domWindow.document.createElement('div');
  domWindow.document.body.appendChild(parent);
  const store = new PinStore();
  if (enabled) store.apply({ kind: 'snapshot', serverNowUnix: 0, entries }); else store.apply({ kind: 'disabled', serverNowUnix: 0, entries: [] });
  const sent: PinRequestArgs[] = [];
  const win = new WorldMapWindow({
    parent, storage: null, scope: () => 'acct:Hero', store: makeImageStore(), screen: () => ({ w: 1024, h: 768 }),
    loadMarkers: async () => [], viewDeps: { raf: () => 1, caf: () => undefined, dpr: 1 }, document: domWindow.document,
  });
  win.setPinList(worldMapPinListSource(store, { request: (r) => { sent.push(r); } }));
  win.open();
  await settle();
  fx = { win, parent, store, sent };
  return fx;
}

const rows = (f: Fx): HTMLElement[] => [...f.parent.querySelectorAll<HTMLElement>('[data-world-map-pin-row]')];
const q = <T extends Element>(f: Fx, sel: string): T | null => f.parent.querySelector(sel) as T | null;

describe('pin list under Find a town', () => {
  it('lists the pins in slot order with swatch, label and exact map coordinates, after the town search', async () => {
    const f = await fixture([entry(4, { label: 'Camp' }), entry(2, { label: 'Mine' })]);
    expect(rows(f).map((r) => r.dataset.worldMapPinRow)).toEqual(['2', '4']);
    expect(q(f, '[data-world-map-pins-head]')!.textContent).toBe('Pins 2/5');
    const r2 = rows(f)[0]!;
    expect(r2.textContent).toContain('Mine');
    expect(r2.querySelector('[data-world-map-pin-where]')!.textContent).toBe('42.1N, 33.6E');
    expect((r2.firstElementChild as HTMLElement).style.background).not.toBe('');
    expect(PIN_COLORS[1]).toBe('#4a9bff');
    const hits = q(f, '[data-world-map-hits]')!;
    const pins = q(f, '[data-world-map-pins]')!;
    expect(hits.parentElement!.nextElementSibling).toBe(pins);
  });

  it('coordinates are the floor cell, as the HUD formula reads them', () => {
    const hud = (cx: number, cy: number): string => mapCoordinateText(mapCoordsOfCell(cx, cy));
    // Cell (3, 0) of landblock 0xA9B4: the cell centre (x = 24k + 12) must equal the HUD text, which is also the map-click label.
    const cx = 0xa9 * 8 + 3;
    const cy = 0xb4 * 8;
    expect(pinMapCoordText(entry(1, { x: 3 * 24 + 12, y: 12 }))).toBe(hud(cx, cy));
    expect(hud(cx, cy)).toBe('42.1N, 33.6E');
    // Any offset inside the cell reads the same.
    const texts = [0, 12, 23.9].map((o) => pinMapCoordText(entry(1, { x: 3 * 24 + o, y: o })));
    expect(new Set(texts).size).toBe(1);
    expect(texts[0]).toBe(hud(cx, cy));
    // The next cell east is one step (0.1) up.
    expect(pinMapCoordText(entry(1, { x: 4 * 24 + 12, y: 12 }))).toBe(hud(cx + 1, cy));
  });

  it('south and west coordinates read as the HUD formula does', () => {
    const cell = (((0x40 << 24) | (0x40 << 16) | 1) >>> 0);
    const text = pinMapCoordText(entry(1, { cellId: cell, x: 5 * 24 + 12, y: 2 * 24 + 23.9 }));
    expect(text).toBe(mapCoordinateText(mapCoordsOfCell(0x40 * 8 + 5, 0x40 * 8 + 2)));
    expect(text).toMatch(/S, .*W$/);
  });

  it('Clear on a player pin sends PinOp.Clear with that slot, and nothing else', async () => {
    const f = await fixture([entry(1), entry(3)]);
    q<HTMLElement>(f, '[data-world-map-pin-clear="3"]')!.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
    expect(f.sent).toEqual([{ op: PinOp.Clear, slot: 3 }]);
  });

  it('a quest pin shows a lock and no Clear', async () => {
    const f = await fixture([entry(1, { flags: PinFlag.Quest })]);
    expect(q(f, '[data-world-map-pin-clear]')).toBeNull();
    expect(q(f, '[data-world-map-pin-lock]')).not.toBeNull();
  });

  it('rebuilds when the store changes and shows the empty text', async () => {
    const f = await fixture([entry(1)]);
    f.store.apply({ kind: 'snapshot', serverNowUnix: 0, entries: [entry(1), entry(5, { label: 'Far' })] });
    f.win.refreshPinList();
    expect(rows(f).map((r) => r.dataset.worldMapPinRow)).toEqual(['1', '5']);
    f.store.apply({ kind: 'snapshot', serverNowUnix: 0, entries: [] });
    f.win.refreshPinList();
    expect(rows(f)).toHaveLength(0);
    expect(q(f, '[data-world-map-pins-note]')!.textContent).toBe(PIN_LIST_EMPTY_TEXT);
  });

  it('shows the pins-off text while the server has pins off', async () => {
    const f = await fixture([], false);
    expect(q(f, '[data-world-map-pins-note]')!.textContent).toBe(PINS_OFF_TEXT);
    expect(rows(f)).toHaveLength(0);
  });

  it('indoor and other-realm pins show text instead of coordinates; labels are text, not markup', async () => {
    const f = await fixture([
      entry(1, { flags: PinFlag.Indoor, place: 'Hall of Echoes' }), entry(2, { flags: PinFlag.OtherRealm }),
      entry(3, { label: '<b>x</b>' }),
    ]);
    const where = rows(f).map((r) => r.querySelector('[data-world-map-pin-where]')!.textContent);
    expect(where.slice(0, 2)).toEqual(['inside Hall of Echoes', 'another realm']);
    expect(rows(f)[2]!.querySelector('b')).toBeNull();
    expect(rows(f)[2]!.textContent).toContain('<b>x</b>');
  });

  it('a row click centres the map; a Clear click does not', async () => {
    const f = await fixture([entry(1)]);
    const view = f.win.mapView!;
    const spy = vi.spyOn(view, 'centerOn');
    q<HTMLElement>(f, '[data-world-map-pin-clear="1"]')!.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
    expect(spy).not.toHaveBeenCalled();
    rows(f)[0]!.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('Clear is a real button with an accessible name', async () => {
    const f = await fixture([entry(1)]);
    const b = q<HTMLElement>(f, '[data-world-map-pin-clear="1"]')!;
    expect(b.tagName).toBe('BUTTON');
    expect(b.getAttribute('type')).toBe('button');
    expect(b.getAttribute('aria-label')).toBe('Clear pin');
  });

  it('a hidden pin says so', async () => {
    const f = await fixture([entry(1, { flags: PinFlag.Hidden })]);
    expect(rows(f)[0]!.querySelector('[data-world-map-pin-where]')!.textContent).toBe('42.1N, 33.6E (hidden)');
  });

  it('with no pins session the list does not claim pins are off', async () => {
    const f = await fixture([entry(1)]);
    f.win.setPinList(null);
    expect(q(f, '[data-world-map-pins-note]')!.textContent).toBe(PIN_LIST_EMPTY_TEXT);
    expect(rows(f)).toHaveLength(0);
  });
});
