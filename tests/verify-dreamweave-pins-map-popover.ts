/**
 * DreamWeave world pins on the maps: the pure helpers (pinsToMapPins, the place a map click names, the version-gated
 * pin source) and the enhanced Map panel's click rule on the REAL GameUI - a player's click opens the add-pin popover, a
 * PSR's click teleports and never opens it, a drag never opens it, and the pin cursor shows only where the popover would
 * open. The popover host is a spy, so each test reads the anchor and place the map asked for.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { DAT_PINS } from '../packages/renderer/src/dreamweave/files/pins.ts';
import { resetEnhancedMapNote } from '../packages/renderer/src/dreamweave/map/EnhancedMapPanel.ts';
import { setEnhancedMapEnabled } from '../packages/renderer/src/dreamweave/map/enhancedMapSetting.ts';
import { cellToScreen, coordsToCell, panelScale } from '../packages/renderer/src/dreamweave/map/mapViewModel.ts';
import { pointerUrl, imageUrl, serializeWorldMapPointer, type WorldMapPointer } from '../packages/renderer/src/dreamweave/map/worldMapFormat.ts';
import { worldMapImage } from '../packages/renderer/src/dreamweave/map/worldMapImage.ts';
import * as pinPopover from '../packages/renderer/src/dreamweave/pins/PinPopover.ts';
import { PIN_CURSOR } from '../packages/renderer/src/dreamweave/pins/pinCursor.ts';
import {
  MAP_PIN_ANCHOR_PX, MapPinSource, pinAnchorAt, pinPlaceOfCoords, pinPlaceOfGid, pinsToMapPins,
} from '../packages/renderer/src/dreamweave/pins/pinMapView.ts';
import { PIN_COLORS } from '../packages/renderer/src/dreamweave/pins/pinPlacement.ts';
import { PinStore } from '../packages/renderer/src/dreamweave/pins/pinStore.ts';
import { PinFlag, type PinEntry } from '../packages/renderer/src/dreamweave/pins/pinWire.ts';
import { lcoordToGid } from '../packages/renderer/src/ui/MapMarkers.js';

// The add-pin popover host is a spy: the maps only ever call openPinPopover(anchor, place).
vi.mock('../packages/renderer/src/dreamweave/pins/PinPopover.ts', async (orig) => ({ ...(await orig<typeof import('../packages/renderer/src/dreamweave/pins/PinPopover.ts')>()), openPinPopover: vi.fn() }));
const open = vi.mocked(pinPopover.openPinPopover);

function entry(over: Partial<PinEntry> = {}): PinEntry {
  return { slot: 1, flags: 0, cellId: lcoordToGid(1356, 1440), x: 100, y: 100, z: 50, realmId: 0, label: 'Camp', place: '', ...over };
}

describe('pinsToMapPins', () => {
  it('pinsToMapPins_skipsHiddenAndOtherRealm_colorsBySlot', () => {
    const pins = pinsToMapPins([
      entry({ slot: 1 }),
      entry({ slot: 2, flags: PinFlag.Hidden, label: 'hid' }),
      entry({ slot: 3, flags: PinFlag.OtherRealm, label: 'realm' }),
      entry({ slot: 4, flags: PinFlag.Quest, label: 'Q' }),
      entry({ slot: 5, label: 'Far', cellId: lcoordToGid(100, 200) }),
    ]);
    expect(pins.map((p) => p.label)).toEqual(['Camp', 'Q', 'Far']);
    expect(pins.map((p) => p.color)).toEqual([PIN_COLORS[0], PIN_COLORS[3], PIN_COLORS[4]]);
    // a pin sits on its landscape cell's centre, in view cells (x east, y south-down)
    expect(pins[0]!.cell).toEqual({ x: 1356.5, y: 2039.5 - 1440 });
  });

  it('draws an indoor pin at its landblock\'s outdoor cell under (x, y), and skips one with no outdoor cell', () => {
    // landblock 0xa9b4, an EnvCell id: x 100 m -> 4th cell east, y 100 m -> 4th cell north of the block origin
    const indoor = entry({ flags: PinFlag.Indoor, cellId: 0xa9b40105, x: 100, y: 100, label: 'Inn' });
    const pins = pinsToMapPins([indoor]);
    expect(pins).toHaveLength(1);
    expect(pins[0]!.label).toBe('Inn');
    expect(pins[0]!.cell).toEqual({ x: 0xa9 * 8 + 4 + 0.5, y: 2039.5 - (0xb4 * 8 + 4) });
    // no landblock owns it: skipped, never drawn at a guess
    expect(pinsToMapPins([entry({ flags: PinFlag.Indoor, cellId: 0 })])).toEqual([]);
    expect(pinsToMapPins([entry({ cellId: 0 })])).toEqual([]);
  });
});

describe('the place a map click names', () => {
  it('names the cell centre in AC form, one decimal, S and W below zero', () => {
    expect(pinPlaceOfGid(lcoordToGid(1352, 1440))).toEqual({ northSouth: 42.1, eastWest: 33.3, label: '42.1N, 33.3E' });
    expect(pinPlaceOfGid(lcoordToGid(500, 600))).toEqual({ northSouth: -41.9, eastWest: -51.9, label: '41.9S, 51.9W' });
    expect(pinPlaceOfGid(0xa9b40105)).toBeNull(); // an indoor cell id has no cell centre of its own
    expect(pinPlaceOfCoords(42.14, -33.66).label).toBe('42.1N, 33.7W');
  });

  it('anchors an 8 px box around the click', () => {
    expect(MAP_PIN_ANCHOR_PX).toBe(8);
    expect(pinAnchorAt({ clientX: 100, clientY: 50 })).toEqual({ left: 96, top: 46, width: 8, height: 8 });
  });
});

describe('MapPinSource', () => {
  const snap = (store: PinStore, entries: PinEntry[]): void => store.apply({ kind: 'snapshot', serverNowUnix: 0, entries });

  it('mapPins_redrawOnlyOnVersionChange', () => {
    const store = new PinStore();
    const src = new MapPinSource(store);
    const setPins = vi.fn();
    src.onChange(setPins);
    snap(store, [entry()]);
    expect(setPins).toHaveBeenCalledTimes(1);
    expect(setPins.mock.calls[0]![0]).toHaveLength(1);
    // the same version, however often it is asked for: no redraw and the same list
    src.refresh(); src.refresh();
    const first = src.pins;
    expect(src.pins).toBe(first);
    expect(setPins).toHaveBeenCalledTimes(1);
    snap(store, [entry(), entry({ slot: 2 })]);
    expect(setPins).toHaveBeenCalledTimes(2);
    expect(src.pins).toHaveLength(2);
    store.apply({ kind: 'disabled', serverNowUnix: 1, entries: [] });
    expect(setPins).toHaveBeenCalledTimes(3);
    expect(src.pins).toEqual([]);
  });

  it('a map created later reads the current pins', () => {
    const store = new PinStore();
    const src = new MapPinSource(store);
    snap(store, [entry({ slot: 3 })]);
    expect(src.pins.map((p) => p.color)).toEqual([PIN_COLORS[2]]);
    const told = vi.fn();
    src.onChange(told);
    src.dispose();
    snap(store, []);
    expect(told).not.toHaveBeenCalled(); // disposed: no longer follows the store
  });
});

// ---- the enhanced Map panel on the real GameUI ----

const MAP_IDS = [0x100001f2, 0x100001f3, 0x100001f4, 0x100001f5, 0x100001f6, 0x100001f7, 0x100001ea];
const PINS = { cell: DAT_PINS.cell!.sha256, portal: DAT_PINS.portal!.sha256 };
const POINTER: WorldMapPointer = {
  v: 1, cell: PINS.cell, portal: PINS.portal, bake: 1,
  full: { hash: 'c'.repeat(64), bytes: 3_654_990, size: 4080 },
  overview: { hash: 'd'.repeat(64), bytes: 300_000, size: 1020 },
};
const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

describe('the enhanced Map panel click rule', () => {
  let H: GameUIFixture;

  beforeAll(async () => {
    H = await mountGameUI();
    const doc = H.win.document;
    H.ui.uiTextures.set(0x0600127d, 'fake://dereth-map');
    H.ui.layoutRenderer = {
      renderPanel: (_id: number, parent: HTMLElement) => {
        const root = doc.createElement('div');
        root.style.pointerEvents = 'none';
        parent.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        for (const id of MAP_IDS) { const el = doc.createElement('div'); root.appendChild(el); elements.set(id, el); }
        return {
          root, elements, setState: () => undefined, setText: () => undefined, setInteractive: () => undefined,
          setVisible: () => undefined, setTexture: () => undefined, onClick: () => undefined, close: () => { root.remove(); },
        };
      },
      render: (id: number, parent: HTMLElement) => H.ui.layoutRenderer.renderPanel(id, parent),
    };
    H.ui.getFloatyWindowGeometry = () => ({ h: 372 });
  }, 60_000);

  beforeEach(() => {
    open.mockClear();
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    H.win.localStorage.clear();
    setEnhancedMapEnabled(true);
    H.ui.setOptionsEra('eor');
    H.ui.mapTeleportAllowed = null;
    H.ui.onMapTeleport = null;
    H.ui.pinsMap = { active: () => true, entries: () => [], version: () => 0 };
    H.ui.setMapHousePosition(1, null);
    H.ui.setPlayerMapCell(0, 0, false);
    resetEnhancedMapNote();
    worldMapImage.configure({
      baseUrl: '', pins: PINS, log: () => undefined,
      fetchFn: async (url) => {
        const good = url === pointerUrl('') || url === imageUrl(POINTER.overview.hash, '') || url === imageUrl(POINTER.full.hash, '');
        const body = url === pointerUrl('') ? serializeWorldMapPointer(POINTER) : 'x'.repeat(64);
        return { ok: good, status: good ? 200 : 404, text: async () => body, blob: async () => new Blob([body]) };
      },
      decode: async (blob) => ({ width: blob.size, close: () => undefined }) as unknown as ImageBitmap,
    });
  });
  afterEach(() => {
    if (H.ui.mapPanelVisible) H.ui.toggleMapPanel();
    worldMapImage.dispose(); // the store is kept warm after a close
    resetEdition();
  });

  const openPanel = async (): Promise<void> => {
    if (H.ui.mapPanelVisible) H.ui.renderMapPanel(); else H.ui.toggleMapPanel();
    await settle();
  };
  const canvas = (): HTMLCanvasElement => H.ui.mapPanel.querySelector('[data-dw-map-canvas]') as HTMLCanvasElement;
  const view = () => H.ui.mapEnhanced.mapView;
  const fire = (c: HTMLElement, type: string, x: number, y: number): void => {
    c.dispatchEvent(new H.win.MouseEvent(type, { clientX: x, clientY: y, bubbles: true }));
  };
  /** Puts the cell of map coordinates (ns, ew) at the centre of the view and returns its screen point. */
  const centreOn = (ew: number, ns: number): { x: number; y: number } => {
    const cell = coordsToCell(ew, ns);
    view().setView({ cx: cell.x, cy: cell.y, s: panelScale(8, 284), locked: false });
    return cellToScreen(view().getContext(), view().getView(), cell.x, cell.y);
  };

  it('enhancedPanel_click_player_opensPopover_withMapCoords', async () => {
    await openPanel();
    const p = centreOn(33.6, 42.0);
    fire(canvas(), 'click', p.x, p.y);
    expect(open).toHaveBeenCalledTimes(1);
    const [anchor, place] = open.mock.calls[0]!;
    expect(anchor).toEqual({ left: p.x - 4, top: p.y - 4, width: 8, height: 8 });
    expect(place).toEqual({ northSouth: 42, eastWest: 33.6, label: '42.0N, 33.6E' });
  });

  it('enhancedPanel_click_admin_teleports_noPopover', async () => {
    await openPanel();
    const sent: number[] = [];
    H.ui.mapTeleportAllowed = () => true;
    H.ui.onMapTeleport = (g: number) => { sent.push(g); };
    const p = centreOn(33.6, 42.0);
    fire(canvas(), 'click', p.x, p.y);
    expect(sent).toHaveLength(1);
    expect(open).not.toHaveBeenCalled();
  });

  it('enhancedPanel_click_pinsOff_noPopover_noTeleport', async () => {
    await openPanel();
    const sent: number[] = [];
    H.ui.onMapTeleport = (g: number) => { sent.push(g); };
    H.ui.pinsMap = { active: () => false, entries: () => [], version: () => 0 };
    const p = centreOn(33.6, 42.0);
    fire(canvas(), 'click', p.x, p.y);
    expect(open).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it('enhancedPanel_drag_noPopover', async () => {
    await openPanel();
    const p = centreOn(33.6, 42.0);
    const c = canvas();
    fire(c, 'pointerdown', p.x, p.y); fire(c, 'pointermove', p.x + 10, p.y); fire(c, 'pointerup', p.x + 10, p.y); fire(c, 'click', p.x + 10, p.y);
    expect(open).not.toHaveBeenCalled();
  });

  it('cursor_pin_onlyWhenTeleportNotAllowed', async () => {
    await openPanel();
    const c = canvas();
    fire(c, 'pointerenter', 5, 5);
    expect(c.style.cursor).toBe(PIN_CURSOR);
    H.ui.mapTeleportAllowed = () => true;
    fire(c, 'pointerenter', 5, 5);
    expect(c.style.cursor).not.toBe(PIN_CURSOR);
    expect(c.style.cursor).toBe('default');
    H.ui.mapTeleportAllowed = null;
    H.ui.pinsMap = { active: () => false, entries: () => [], version: () => 0 };
    fire(c, 'pointerenter', 5, 5);
    expect(c.style.cursor).toBe('default');
  });

  it('cursor_zoomedMap_showsGrab_unzoomedShowsPin_andClickStillOpens', async () => {
    await openPanel();
    const c = canvas();
    // not zoomed (z = 1): the pin cursor
    fire(c, 'pointerenter', 5, 5);
    expect(c.style.cursor).toBe(PIN_CURSOR);
    // a drag on the unzoomed map pans nothing: the pin cursor stays
    fire(c, 'pointerdown', 5, 5); fire(c, 'pointermove', 25, 5);
    expect(c.style.cursor).toBe(PIN_CURSOR);
    fire(c, 'pointerup', 25, 5);
    expect(c.style.cursor).toBe(PIN_CURSOR);
    // zoomed in, where a drag pans: the grab hand, and grabbing while dragging
    const p = centreOn(33.6, 42.0);
    fire(c, 'pointerenter', 5, 5);
    expect(c.style.cursor).toBe('grab');
    fire(c, 'pointerdown', p.x, p.y); fire(c, 'pointermove', p.x + 10, p.y);
    expect(c.style.cursor).toBe('grabbing');
    fire(c, 'pointerup', p.x + 10, p.y);
    expect(c.style.cursor).toBe('grab');
    // a click that is not a drag still opens the popover, zoomed
    const q = cellToScreen(view().getContext(), view().getView(), coordsToCell(33.6, 42.0).x, coordsToCell(33.6, 42.0).y);
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 10_000);
    fire(c, 'click', q.x, q.y);
    expect(open).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
    // back to not zoomed: the pin cursor again
    view().setView({ cx: 1020, cy: 1020, s: panelScale(1, 284), locked: false });
    fire(c, 'pointerenter', 5, 5);
    expect(c.style.cursor).toBe(PIN_CURSOR);
  });

  it('draws the pins the host has now, and a new list through setMapPins', async () => {
    const pin = { cell: coordsToCell(33.6, 42.0), color: '#ff4a4a', label: 'Camp' };
    H.ui.setMapPins([pin]);
    await openPanel();
    const p = centreOn(33.6, 42.0);
    const seen: Array<string | null> = [];
    view().callbacks.onHover = (t: string | null) => seen.push(t);
    fire(canvas(), 'pointermove', p.x, p.y);
    expect(seen).toEqual(['Camp']);
    H.ui.setMapPins([]);
    expect(seen).toEqual(['Camp', null]);
  });
});
