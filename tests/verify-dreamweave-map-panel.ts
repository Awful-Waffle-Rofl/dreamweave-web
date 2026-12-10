/**
 * DreamWeave enhanced Map panel (dreamweave/map/EnhancedMapPanel.ts hosted by GameUI.renderMapPanel), driven on the
 * REAL GameUI in happy-dom: the retail page is untouched when the setting is off or the edition is not DreamWeave,
 * the enhanced page fills the pane at any panel height, shows retail's coordinate text, tooltips the markers and the
 * house, turns a click into the same cell id retail's mapClickTeleportCell gives, keeps its zoom across a rebuild,
 * releases everything on close, and falls back to the retail picture when the image store is unavailable.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { DAT_PINS } from '../packages/renderer/src/dreamweave/files/pins.ts';
import { enhancedMapLayout, resetEnhancedMapNote } from '../packages/renderer/src/dreamweave/map/EnhancedMapPanel.ts';
import { listenerCount, setEnhancedMapEnabled } from '../packages/renderer/src/dreamweave/map/enhancedMapSetting.ts';
import { houseToMapHouse, worldToMapCell } from '../packages/renderer/src/dreamweave/map/mapCells.ts';
import { loadWorldMapMarkers } from '../packages/renderer/src/dreamweave/map/worldMapMarkers.ts';
import { cellToScreen, coordsToCell, panelScale, panelZ } from '../packages/renderer/src/dreamweave/map/mapViewModel.ts';
import { pointerUrl, imageUrl, serializeWorldMapPointer, type WorldMapPointer } from '../packages/renderer/src/dreamweave/map/worldMapFormat.ts';
import { RETRY_MIN_MS, worldMapImage } from '../packages/renderer/src/dreamweave/map/worldMapImage.ts';
import { MAP_MARKER_AREA, lcoordToGid, mapClickTeleportCell, mapCoordsOfCell, playerMarkerUpdate } from '../packages/renderer/src/ui/MapMarkers.js';

const MAP_IDS = [0x100001f2, 0x100001f3, 0x100001f4, 0x100001f5, 0x100001f6, 0x100001f7, 0x100001ea];
const HOLTBURG = { x: 0xa9 * 8, y: 0xb4 * 8 };
const PINS = { cell: DAT_PINS.cell!.sha256, portal: DAT_PINS.portal!.sha256 };
const POINTER: WorldMapPointer = {
  v: 1, cell: PINS.cell, portal: PINS.portal, bake: 1,
  full: { hash: 'c'.repeat(64), bytes: 3_654_990, size: 4080 },
  overview: { hash: 'd'.repeat(64), bytes: 300_000, size: 1020 },
};
const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

/** Point the shared image store at a fake host: `ok` serves the set, else every request is a 404. */
const fetched: string[] = [];
function fakeStore(ok: boolean): void {
  fetched.length = 0;
  worldMapImage.dispose(); // the store is kept warm after a close; every test starts cold
  worldMapImage.configure({
    baseUrl: '',
    pins: PINS,
    log: () => undefined,
    fetchFn: async (url) => {
      fetched.push(url);
      const body = url === pointerUrl('') ? serializeWorldMapPointer(POINTER) : 'x'.repeat(64);
      const good = ok && (url === pointerUrl('') || url === imageUrl(POINTER.overview.hash, '') || url === imageUrl(POINTER.full.hash, ''));
      return { ok: good, status: good ? 200 : 404, text: async () => body, blob: async () => new Blob([body]) };
    },
    decode: async (blob) => ({ width: blob.size, close: () => undefined }) as unknown as ImageBitmap,
  });
}

interface Opened { onClose: (() => void) | null }

describe('the enhanced Map panel on the real GameUI', () => {
  let H: GameUIFixture;
  let opened: Opened;
  let windowH = 372;

  beforeAll(async () => {
    H = await mountGameUI();
    const doc = H.win.document;
    H.ui.uiTextures.set(0x0600127d, 'fake://dereth-map');
    H.ui.uiTextures.set(0x06004d10, 'fake://you-are-here');
    H.ui.uiTextures.set(0x06004d11, 'fake://house');
    opened = { onClose: null };
    H.ui.layoutRenderer = {
      renderPanel: (_id: number, parent: HTMLElement, opts?: { onClose?: () => void }) => {
        if (opts?.onClose) opened.onClose = opts.onClose;
        const root = doc.createElement('div');
        root.style.pointerEvents = 'none'; // LayoutRenderer.ts: the root and every DAT element, inherited
        parent.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        for (const id of MAP_IDS) {
          const el = doc.createElement('div');
          el.style.pointerEvents = 'none';
          root.appendChild(el);
          elements.set(id, el);
        }
        return {
          root, elements,
          setState: () => undefined, setText: () => undefined, setInteractive: () => undefined,
          setVisible: (id: number, v: boolean) => { const el = elements.get(id); if (el) el.style.display = v ? '' : 'none'; },
          setTexture: () => undefined, onClick: () => undefined, close: () => { root.remove(); },
        };
      },
      render: (id: number, parent: HTMLElement) => H.ui.layoutRenderer.renderPanel(id, parent),
    };
    // The panels window's persisted height decides the body height (window height - 10).
    H.ui.getFloatyWindowGeometry = () => ({ h: windowH });
  }, 60_000);

  beforeEach(() => {
    windowH = 372;
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    H.win.localStorage.clear();
    setEnhancedMapEnabled(true);
    H.ui.setOptionsEra('eor');
    H.ui.mapTeleportAllowed = null;
    H.ui.onMapTeleport = null;
    H.ui.setMapHousePosition(1, null);
    H.ui.setPlayerMapCell(0, 0, false);
    resetEnhancedMapNote();
    fakeStore(true);
  });
  afterEach(() => {
    if (H.ui.mapPanelVisible) H.ui.toggleMapPanel();
    resetEdition();
    vi.restoreAllMocks();
  });

  const open = async (): Promise<void> => {
    if (H.ui.mapPanelVisible) H.ui.renderMapPanel(); else H.ui.toggleMapPanel();
    await settle();
  };
  const canvas = (): HTMLCanvasElement => H.ui.mapPanel.querySelector('[data-dw-map-canvas]') as HTMLCanvasElement;
  const view = () => H.ui.mapEnhanced.mapView;
  const click = (c: HTMLElement, x: number, y: number): void => {
    c.dispatchEvent(new H.win.MouseEvent('click', { clientX: x, clientY: y, bubbles: true }));
  };
  const move = (c: HTMLElement, x: number, y: number): void => {
    c.dispatchEvent(new H.win.MouseEvent('pointermove', { clientX: x, clientY: y, bubbles: true }));
  };

  /** The player standing in the middle of landscape cell (lx east, ly north), fed as main.ts feeds it. */
  const pose = (lx: number, ly: number, heading: number, outside: boolean): void => {
    const c = worldToMapCell((lx + 0.5) * 24, (ly + 0.5) * 24, { x: 0, y: 0 });
    H.ui.setPlayerMapPose(c.x, c.y, heading, outside);
  };

  /** Every data-map-* element of the open retail page: tag, data-*, and the placement styles. */
  const retailSnapshot = (): unknown[] => {
    const out: unknown[] = [];
    const els = [...H.ui.mapPanel.querySelectorAll('*')] as HTMLElement[];
    for (const el of els) {
      const keys = Object.keys(el.dataset).filter((k) => k.startsWith('map'));
      if (keys.length === 0 && el !== H.ui.mapCanvas) continue;
      out.push({
        tag: el.tagName, data: Object.fromEntries(Object.entries(el.dataset).sort()),
        left: el.style.left, top: el.style.top, width: el.style.width, height: el.style.height, display: el.style.display,
        canvas: el === H.ui.mapCanvas ? [(el as HTMLCanvasElement).width, (el as HTMLCanvasElement).height] : undefined,
      });
    }
    return out;
  };
  const sha = (v: unknown): string => createHash('sha256').update(JSON.stringify(v)).digest('hex');

  // ---- retail parity ----

  // Golden: the sha256 of this snapshot from the retail path BEFORE the enhanced branch existed (origin code at
  // 1a545045, edition webac). The snapshot is every data-map-* element's tag, data-* and placement, 56 elements.
  const RETAIL_GOLDEN = { count: 56, sha: '95520323bd28b06c48cfd363908291f681caeda70fda375833dc9476acf3d7c5' };

  it('setting OFF in the DreamWeave edition builds the identical retail page as a non-DreamWeave run', async () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    await open();
    H.ui.setPlayerMapCell(HOLTBURG.x, HOLTBURG.y, true);
    const webac = retailSnapshot();
    expect(H.ui.mapEnhanced).toBeNull();
    H.ui.toggleMapPanel();

    setEdition({ edition: 'dreamweave', features: { automation: false } });
    setEnhancedMapEnabled(false);
    await open();
    H.ui.setPlayerMapCell(HOLTBURG.x, HOLTBURG.y, true);
    const dw = retailSnapshot();
    expect(H.ui.mapEnhanced).toBeNull();
    expect(H.ui.mapPanel.querySelector('[data-dw-enhanced-map]')).toBeNull();

    expect(dw).toEqual(webac);
    expect(webac.length).toBe(RETAIL_GOLDEN.count);
    expect(sha(webac)).toBe(RETAIL_GOLDEN.sha);
    // Retail's own numbers, read from the code: the picture 257x267 at (21, 36), the coordinate line under it.
    const coords = H.ui.mapPanel.querySelector('[data-map-coords]') as HTMLElement;
    expect([coords.style.left, coords.style.top, coords.style.width, coords.style.height]).toEqual(['21px', '303px', '257px', '20px']);
    expect([H.ui.mapCanvas.width, H.ui.mapCanvas.height]).toEqual([257, 267]);
  });

  it('the non-DreamWeave edition never mounts the enhanced page, whatever the setting says', async () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    setEnhancedMapEnabled(true);
    await open();
    expect(H.ui.mapEnhanced).toBeNull();
    expect(H.ui.mapCanvas).toBeTruthy();
    expect(worldMapImage.refCount).toBe(0);
  });

  it('another era keeps the retail page too', async () => {
    H.ui.setOptionsEra('ac1999-retail');
    await open();
    expect(H.ui.mapEnhanced).toBeNull();
    expect(H.ui.mapCanvas).toBeTruthy();
  });

  // ---- layout ----

  it.each([[362, 337], [600, 575]])('setting ON: the map canvas is sized from the pane at body height %i (pane %i)', async (bodyH, paneH) => {
    windowH = bodyH + 10;
    await open();
    expect(H.ui.mapPanel.querySelector('[data-map-coords]')).toBeTruthy();
    const c = canvas();
    expect(c).toBeTruthy();
    const L = enhancedMapLayout(300, paneH);
    expect(L.map).toEqual({ left: 8, top: 42, w: 284, h: paneH - 92 });
    expect([c.style.width, c.style.height]).toEqual([`${L.map.w}px`, `${L.map.h}px`]);
    expect([c.width, c.height]).toEqual([L.map.w, L.map.h]); // dpr 1 in happy-dom
    const box = H.ui.mapPanel.querySelector('[data-dw-map-box]') as HTMLElement;
    expect([box.style.left, box.style.top, box.style.width, box.style.height]).toEqual(['8px', '42px', '284px', `${L.map.h}px`]);
    const strip = H.ui.mapPanel.querySelector('[data-dw-map-strip]') as HTMLElement;
    expect(strip.style.top).toBe(`${paneH - 44}px`);
    const header = H.ui.mapPanel.querySelector('[data-dw-map-datetime]') as HTMLElement;
    expect(header.style.top).toBe('8px');
    // Date/Time is the retail renderer's two lines.
    expect(header.children.length).toBe(2);
    expect(H.ui.mapPanel.querySelector('[data-map-note]')).toBeNull(); // the retail art and its 53 notes are not drawn
    expect(H.ui.mapCanvas).toBeNull();
    // Four buttons: zoom out, zoom in, lock, pop-out; each 21x20 by the page's own stylesheet.
    const names = [...strip.querySelectorAll('button')].map((b) => (b as HTMLElement).dataset.dwMapButton);
    expect(names).toEqual(['zoom-out', 'zoom-in', 'lock', 'popout']);
  });

  it('the whole map fits the pane at the minimum panel height: the view is 284x245', async () => {
    await open();
    expect(view().getContext()).toEqual({ mode: 'panel', vp: { w: 284, h: 245 }, mapW: 284 });
  });

  // ---- coordinates ----

  it('the coordinate text is retail\'s element, style and text', async () => {
    H.ui.setPlayerMapCell(HOLTBURG.x, HOLTBURG.y, true);
    await open();
    const els = H.ui.mapPanel.querySelectorAll('[data-map-coords]');
    expect(els.length).toBe(1);
    const coords = els[0] as HTMLElement;
    expect(coords.dataset.acText).toBe('42.1N, 33.3E');
    expect(coords.dataset.acText).toBe(playerMarkerUpdate(MAP_MARKER_AREA, HOLTBURG.x, HOLTBURG.y, true).text);
    // The same text retail's page prints for the same cell.
    H.ui.toggleMapPanel();
    setEnhancedMapEnabled(false);
    await open();
    expect((H.ui.mapPanel.querySelector('[data-map-coords]') as HTMLElement).dataset.acText).toBe('42.1N, 33.3E');
  });

  it('indoors: no coordinates, no player marker, lock suspended', async () => {
    await open();
    H.ui.setPlayerMapCell(HOLTBURG.x, HOLTBURG.y, true);
    pose(HOLTBURG.x, HOLTBURG.y, 0, true);
    expect((H.ui.mapPanel.querySelector('[data-map-coords]') as HTMLElement).dataset.acText).toBe('42.1N, 33.3E');
    H.ui.setPlayerMapCell(HOLTBURG.x, HOLTBURG.y, false);
    pose(HOLTBURG.x, HOLTBURG.y, 0, false);
    expect((H.ui.mapPanel.querySelector('[data-map-coords]') as HTMLElement).dataset.acText).toBe('');
    // Locked, then the player walks indoors: the centre stays where it was.
    pose(HOLTBURG.x, HOLTBURG.y, 0, true);
    view().toggleLock();
    expect(view().getView().locked).toBe(true);
    const at = { ...view().getView() };
    pose(HOLTBURG.x + 20, HOLTBURG.y + 20, 0, false);
    expect(view().getView().cx).toBe(at.cx);
    expect(view().getView().cy).toBe(at.cy);
  });

  it('setPlayerMapPose is a no-op while the enhanced page is not mounted', () => {
    expect(H.ui.mapEnhanced).toBeNull();
    expect(() => H.ui.setPlayerMapPose(100.5, 200.5, 1, true)).not.toThrow();
  });

  it('the pose is view cells (x = world x / 24, y = 2040 - world z / 24): lock follows the player', async () => {
    await open();
    H.ui.setPlayerMapPose(1352.4, 2040 - 1440.7, 1.2, true);
    view().toggleLock();
    expect(view().getView().cx).toBeCloseTo(1352.4, 6);
    expect(view().getView().cy).toBeCloseTo(2040 - 1440.7, 6);
    expect(view().getView().locked).toBe(true);
    // A player in the middle of a cell is that cell's centre in the retail coordinate frame (coordsToPixel).
    pose(HOLTBURG.x + 40, HOLTBURG.y + 40, 0, true);
    const c = coordsToCell(mapCoordsOfCell(HOLTBURG.x + 40, HOLTBURG.y + 40).ew, mapCoordsOfCell(HOLTBURG.x + 40, HOLTBURG.y + 40).ns);
    expect(view().getView().cx).toBeCloseTo(c.x, 6);
    expect(view().getView().cy).toBeCloseTo(c.y, 6);
    // Out-of-range input is clamped like setPlayerMapCell's.
    const spy = vi.spyOn(view(), 'setPlayerPose');
    H.ui.setPlayerMapPose(-50, 9999, 0, true);
    expect(spy.mock.calls[0]!.slice(0, 2)).toEqual([0, 2040]); // the view gets the clamped pose (its own centre clamp would hide this)
    expect(view().getView().cx).toBe(0);
    expect(view().getView().cy).toBe(2040);
  });

  it('the panel draws a ring: the view is always fed heading 0, so turning on the spot books nothing', async () => {
    await open();
    const spy = vi.spyOn(view(), 'setPlayerPose');
    pose(HOLTBURG.x, HOLTBURG.y, 0.3, true);
    pose(HOLTBURG.x, HOLTBURG.y, 2.1, true);
    pose(HOLTBURG.x + 1, HOLTBURG.y, -4, false);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy.mock.calls.map((c) => c[2])).toEqual([0, 0, 0]);
    // Same spot, turned: the view's own jitter filter drops it, so no frame is booked.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const v = view() as any;
    v.dirty = false;
    pose(HOLTBURG.x + 1, HOLTBURG.y, 1.5, false);
    expect(v.dirty).toBe(false);
  });

  it('worldToMapCell and houseToMapHouse: the shared cell arithmetic, allocation-free', () => {
    const out = { x: -1, y: -1 };
    expect(worldToMapCell(2400, 4800, out)).toBe(out);
    expect(out).toEqual({ x: 100, y: 2040 - 200 });
    worldToMapCell(0, 0, out);
    expect(out).toEqual({ x: 0, y: 2040 });
    expect(houseToMapHouse(0, 0)).toEqual({ x: 0.5, y: 2039.5 });
    expect(houseToMapHouse(2039, 2039)).toEqual({ x: 2039.5, y: 0.5 });
    // The cell centre is the retail coordinate frame's point for that cell.
    const c = mapCoordsOfCell(HOLTBURG.x, HOLTBURG.y);
    const r = coordsToCell(c.ew, c.ns);
    const h = houseToMapHouse(HOLTBURG.x, HOLTBURG.y);
    expect([h.x, h.y]).toEqual([r.x, r.y].map((v) => Math.round(v * 1e6) / 1e6));
  });

  it('the shared marker loader serves the eol table', async () => {
    const markers = await loadWorldMapMarkers();
    expect(markers.find((m) => m.name === 'Holtburg')?.type).toBe('Town');
  });

  // ---- markers and tooltips ----

  it('hovering a town names it (the markers load from the eol table), delay 0, the map-note root', async () => {
    await open();
    const holtburg = { ew: 33.6, ns: 42.0 };
    const cell = coordsToCell(holtburg.ew, holtburg.ns);
    view().setView({ cx: cell.x, cy: cell.y, s: panelScale(3, 284), locked: false });
    const c = canvas();
    await vi.waitFor(() => {
      move(c, 142, 122.5);
      expect(c.dataset.acTooltipText).toBe('Holtburg');
    }, { timeout: 10_000 });
    expect(c.dataset.acTooltipDelay).toBe('0');
    expect(c.dataset.acTooltipRoot).toBeTruthy();
    move(c, 2, 2);
    expect(c.dataset.acTooltipText).toBeUndefined();
  });

  const HOUSE_POS = { cell: 0xa9b40001, x: 50, y: 50, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 };
  const houseCellView = () => ({ x: 0xa9 * 8 + Math.floor(50 / 24) + 0.5, y: 2039.5 - (0xb4 * 8 + Math.floor(50 / 24)) });

  /** Run `body` with an Image whose picture has loaded (happy-dom never loads one). */
  const withLoadedImages = async (body: () => Promise<void>): Promise<void> => {
    const g = globalThis as unknown as { Image: unknown };
    const real = g.Image;
    g.Image = class { complete = true; naturalWidth = 16; onload: (() => void) | null = null; src = ''; };
    try { await body(); } finally { g.Image = real; }
  };

  it('the house icon says "Your House" under the mouse (MapView does the hit-test) and goes when the house goes', async () => {
    await withLoadedImages(async () => {
      H.ui.setMapHousePosition(1, HOUSE_POS); // set before the page exists: it must show on mount
      await open();
      const cell = houseCellView();
      view().setView({ cx: cell.x, cy: cell.y, s: panelScale(8, 284), locked: false });
      const c = canvas();
      const at = cellToScreen(view().getContext(), view().getView(), cell.x, cell.y);
      expect([at.x, at.y]).toEqual([142, 122.5]);
      move(c, at.x, at.y);
      expect(c.dataset.acTooltipText).toBe('Your House');
      expect(c.dataset.acTooltipDelay).toBe('0');
      move(c, at.x + 40, at.y);
      expect(c.dataset.acTooltipText).toBeUndefined();
      // Not drawn below z = 2 (the Outpost rule), so no house tooltip either (the town beside it may still speak).
      view().setView({ cx: cell.x, cy: cell.y, s: panelScale(1, 284), locked: false });
      const at1 = cellToScreen(view().getContext(), view().getView(), cell.x, cell.y);
      move(c, at1.x, at1.y);
      expect(c.dataset.acTooltipText).not.toBe('Your House');
      // An apartment clears the house while the mouse rests on it: the tooltip goes with it.
      view().setView({ cx: cell.x, cy: cell.y, s: panelScale(8, 284), locked: false });
      move(c, 142, 122.5);
      expect(c.dataset.acTooltipText).toBe('Your House');
      H.ui.setMapHousePosition(4, HOUSE_POS);
      expect(c.dataset.acTooltipText).toBeUndefined();
    });
  });

  it('no house tooltip while the icon\'s picture has not loaded (it is not drawn)', async () => {
    H.ui.setMapHousePosition(1, HOUSE_POS);
    await open();
    const cell = houseCellView();
    view().setView({ cx: cell.x, cy: cell.y, s: panelScale(8, 284), locked: false });
    move(canvas(), 142, 122.5);
    expect(canvas().dataset.acTooltipText).not.toBe('Your House');
  });

  // ---- PSR click ----

  it('a click is the cell id retail\'s mapClickTeleportCell gives for the same world point, at 1x and 8x', async () => {
    await open();
    H.ui.mapTeleportAllowed = () => true;
    const sent: number[] = [];
    H.ui.onMapTeleport = (g: number) => { sent.push(g); };
    const c = canvas();
    const area = MAP_MARKER_AREA;
    // Retail pixels over the middle of the map; the landscape cell retail resolves each to (its own formula).
    const retailCell = (px: number, py: number) => ({
      lx: Math.trunc(((px - area.x0) * 0x7ff) / (area.x1 - area.x0)),
      ly: Math.trunc(((area.y0 - py) * 0x7ff) / (area.y1 - area.y0)) + 0x7ff,
    });
    const pixels = [[120, 130], [150, 100], [90, 140], [200, 120], [60, 135]];
    for (const zoom of [1, 8]) {
      for (const [px, py] of pixels) {
        const gid = mapClickTeleportCell(area, px, py);
        expect(gid).not.toBe(0);
        const { lx, ly } = retailCell(px, py);
        expect(lcoordToGid(lx, ly)).toBe(gid);
        // Put the cell's centre on the screen at this zoom, then click on it.
        const cell = { x: lx + 0.5, y: 2039.5 - ly };
        view().setView({ cx: cell.x, cy: cell.y, s: panelScale(zoom, 284), locked: false });
        const at = cellToScreen(view().getContext(), view().getView(), cell.x, cell.y);
        sent.length = 0;
        click(c, at.x, at.y);
        expect(sent, `z ${zoom} pixel ${px},${py}`).toEqual([gid]);
      }
    }
  });

  it('a click maps the corners, the landblock boundaries and points 0.01 and 0.99 inside a cell to that cell', async () => {
    await open();
    H.ui.mapTeleportAllowed = () => true;
    const sent: number[] = [];
    H.ui.onMapTeleport = (g: number) => { sent.push(g); };
    const c = canvas();
    // [lx, ly, fx, fy]: lcoord cell, then the fraction inside it (fy runs down the picture, as the view's y does).
    const cases: Array<[number, number, number, number]> = [
      [0, 0, 0.5, 0.5], [2039, 0, 0.5, 0.5], [0, 2039, 0.5, 0.5], [2039, 2039, 0.5, 0.5],
      [0, 0, 0.01, 0.99], [2039, 2039, 0.99, 0.01], [0, 2039, 0.01, 0.01], [2039, 0, 0.99, 0.99],
      [7, 100, 0.5, 0.5], [8, 100, 0.5, 0.5], [100, 7, 0.5, 0.5], [100, 8, 0.5, 0.5],
      [15, 15, 0.99, 0.99], [16, 16, 0.01, 0.01], [2031, 2031, 0.99, 0.99], [2032, 2032, 0.01, 0.01],
      [1352, 1440, 0.01, 0.01], [1352, 1440, 0.99, 0.99], [1352, 1440, 0.01, 0.99], [1352, 1440, 0.99, 0.01],
    ];
    for (const zoom of [8, 24]) {
      for (const [lx, ly, fx, fy] of cases) {
        const px = lx + fx;
        const py = (2039 - ly) + fy;
        view().setView({ cx: px, cy: py, s: panelScale(zoom, 284), locked: false }); // the map clamps the centre at the edges
        const at = cellToScreen(view().getContext(), view().getView(), px, py);
        expect(at.x >= 0 && at.x < 284 && at.y >= 0 && at.y < 245, `on screen ${lx},${ly}`).toBe(true);
        sent.length = 0;
        click(c, at.x, at.y);
        const want = lcoordToGid(lx, ly);
        expect(want).not.toBe(0);
        expect(sent, `z ${zoom} cell ${lx},${ly} at ${fx},${fy}`).toEqual([want]);
      }
    }
  });

  it('a click does nothing unless the player may teleport (PSR gate), and nothing off the map', async () => {
    await open();
    const sent: number[] = [];
    H.ui.onMapTeleport = (g: number) => { sent.push(g); };
    const c = canvas();
    click(c, 100, 100);
    H.ui.mapTeleportAllowed = () => false;
    click(c, 100, 100);
    expect(sent).toEqual([]);
    H.ui.mapTeleportAllowed = () => true;
    view().setView({ cx: 5, cy: 5, s: panelScale(24, 284), locked: false });
    click(c, 2, 2); // beyond the north-west corner
    expect(sent).toEqual([]);
  });

  // ---- buttons ----

  it('the buttons drive the view; pop-out calls toggleWorldMap, a no-op without a window', async () => {
    await open();
    const strip = H.ui.mapPanel.querySelector('[data-dw-map-strip]') as HTMLElement;
    const btn = (n: string) => strip.querySelector(`[data-dw-map-button="${n}"]`) as HTMLElement;
    const z = () => panelZ(view().getView().s, 284);
    expect(z()).toBeCloseTo(1, 9);
    btn('zoom-in').click();
    expect(z()).toBeCloseTo(1.5, 9);
    btn('zoom-out').click();
    expect(z()).toBeCloseTo(1, 9);
    const readout = H.ui.mapPanel.querySelector('[data-dw-map-zoom]') as HTMLElement;
    expect(readout.style.display).toBe('none');
    btn('zoom-in').click(); btn('zoom-in').click();
    expect(readout.style.display).toBe('block');
    expect(readout.textContent).toBe('2.3x');
    // Lock needs an outdoor pose.
    btn('lock').click();
    expect(btn('lock').getAttribute('aria-pressed')).toBe('false');
    H.ui.setPlayerMapPose(1352.4, 1440.7, 0, true);
    btn('lock').click();
    expect(btn('lock').getAttribute('aria-pressed')).toBe('true');
    expect(readout.textContent).toMatch(/^[0-9.]+x - locked$/);
    expect(() => btn('popout').click()).not.toThrow();
    const toggle = vi.fn();
    H.ui.registerWorldMap(toggle);
    btn('popout').click();
    expect(toggle).toHaveBeenCalledTimes(1);
    H.ui.registerWorldMap(null);
  });

  // ---- pointer events, intervals and the setting listener ----

  /** The first ancestor (itself included) with a non-empty pointer-events: what the browser's inheritance resolves to. */
  const effectivePointerEvents = (el: HTMLElement): string => {
    for (let n: HTMLElement | null = el; n; n = n.parentElement) if (n.style.pointerEvents) return n.style.pointerEvents;
    return '';
  };

  it('the page takes pointer events although LayoutRenderer sets none on every pane above it', async () => {
    await open();
    const pane = H.ui.mapPanelHandle.elements.get(0x100001f6) as HTMLElement;
    expect(pane.style.pointerEvents).toBe('none'); // the stub does what LayoutRenderer.ts:825 and :1652 do
    expect(effectivePointerEvents(canvas())).toBe('auto');
    const buttons = [...H.ui.mapPanel.querySelectorAll('[data-dw-map-button]')] as HTMLElement[];
    expect(buttons).toHaveLength(4);
    for (const b of buttons) expect(effectivePointerEvents(b), b.dataset.dwMapButton).toBe('auto');
    // Control: the retail page's own content area says 'auto' the same way, and the DAT pane itself does not.
    expect(effectivePointerEvents(pane)).toBe('none');
  });

  /** Count live intervals made through window.setInterval, cleared through either clearInterval. */
  const watchIntervals = () => {
    const live = new Map<unknown, number>();
    const periods: number[] = [];
    const set = H.win.setInterval.bind(H.win) as (fn: () => void, ms: number) => unknown;
    const clearWin = H.win.clearInterval.bind(H.win) as (id: unknown) => void;
    const g = globalThis as unknown as { clearInterval: (id: unknown) => void };
    const clearGlobal = g.clearInterval.bind(globalThis);
    vi.spyOn(H.win, 'setInterval').mockImplementation(((fn: () => void, ms: number) => {
      const id = set(fn, ms);
      live.set(id, ms);
      periods.push(ms);
      return id;
    }) as never);
    vi.spyOn(H.win, 'clearInterval').mockImplementation(((id: unknown) => { live.delete(id); clearWin(id); }) as never);
    vi.spyOn(g, 'clearInterval').mockImplementation(((id: unknown) => { live.delete(id); clearGlobal(id); }) as never);
    return { live, periods };
  };

  it.each([['enhanced', true], ['retail', false]])('the %s page\'s Date/Time ticker is a 1000 ms interval that open, resize and both closes balance to zero', async (_n, enhanced) => {
    setEnhancedMapEnabled(enhanced);
    const w = watchIntervals();
    await open();
    expect(w.live.size).toBe(1);
    H.ui.renderMapPanel(); // a resize rebuild
    H.ui.renderMapPanel();
    expect(w.live.size).toBe(1);
    expect(w.periods.length).toBeGreaterThanOrEqual(3);
    expect(new Set(w.periods)).toEqual(new Set([1000]));
    H.ui.toggleMapPanel(); // setMapPanelShown(false)
    expect(w.live.size).toBe(0);
    await open();
    expect(w.live.size).toBe(1);
    opened.onClose?.(); // the panel's own close button
    expect(w.live.size).toBe(0);
  });

  it('closing the panel by either route leaves the setting listener count where it was', async () => {
    const before = listenerCount();
    await open();
    expect(listenerCount()).toBe(before + 1);
    H.ui.renderMapPanel();
    expect(listenerCount()).toBe(before + 1);
    H.ui.toggleMapPanel();
    expect(listenerCount()).toBe(before);
    await open();
    opened.onClose?.();
    expect(listenerCount()).toBe(before);
    // The retail page in a DreamWeave build holds it while open too, so a toggle can rebuild it.
    setEnhancedMapEnabled(false);
    await open();
    expect(listenerCount()).toBe(before + 1);
    H.ui.toggleMapPanel();
    expect(listenerCount()).toBe(before);
  });

  // ---- lifecycle ----

  it('a resize rebuild keeps the view and its zoom, re-parents the canvas and resizes it', async () => {
    await open();
    const first = view();
    first.setView({ cx: 1300, cy: 900, s: panelScale(4, 284), locked: false });
    const oldRoot = H.ui.mapEnhanced.element as HTMLElement;
    const before = canvas();
    windowH = 610; // the player dragged the window taller
    H.ui.renderMapPanel(); // what onResizeEnd does
    await settle();
    expect(view()).toBe(first);
    expect(canvas()).toBe(before);
    expect(oldRoot.isConnected).toBe(false);
    expect(canvas().isConnected).toBe(true);
    expect(panelZ(view().getView().s, view().getContext().mapW)).toBeCloseTo(4, 9);
    expect(view().getView().cx).toBe(1300);
    expect([canvas().style.width, canvas().style.height]).toEqual(['284px', `${575 - 92}px`]);
    expect(worldMapImage.refCount).toBe(1);
  });

  it('closing the panel releases the image store and leaves no listeners', async () => {
    await open();
    const c = canvas();
    expect(worldMapImage.refCount).toBe(1);
    const live = new H.win.WheelEvent('wheel', { deltaY: -100, cancelable: true });
    c.dispatchEvent(live);
    expect(live.defaultPrevented).toBe(true); // the map owns the wheel while it is open
    const renders = vi.spyOn(H.ui, 'renderMapPanel');
    H.ui.toggleMapPanel();
    expect(H.ui.mapEnhanced).toBeNull();
    expect(worldMapImage.refCount).toBe(0);
    expect(worldMapImage.listenerCount).toBe(0);
    const dead = new H.win.WheelEvent('wheel', { deltaY: -100, cancelable: true });
    c.dispatchEvent(dead);
    expect(dead.defaultPrevented).toBe(false);
    setEnhancedMapEnabled(false);
    setEnhancedMapEnabled(true);
    expect(renders).not.toHaveBeenCalled(); // the setting listener is gone too
  });

  it('the panel\'s own close button releases it as well', async () => {
    await open();
    expect(worldMapImage.refCount).toBe(1);
    opened.onClose?.();
    expect(worldMapImage.refCount).toBe(0);
    expect(H.ui.mapEnhanced).toBeNull();
  });

  it('the House tab deactivates the map (no frames booked); the Map tab brings it back', async () => {
    await open();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const active = (): boolean => (view() as any).active;
    expect(active()).toBe(true);
    H.ui.openWorldPanelTab('house');
    expect(active()).toBe(false);
    H.ui.openWorldPanelTab('map');
    expect(active()).toBe(true);
    // A rebuild on the House tab mounts the map inactive.
    H.ui.openWorldPanelTab('house');
    H.ui.renderMapPanel();
    expect(active()).toBe(false);
    H.ui.openWorldPanelTab('map');
    expect(worldMapImage.refCount).toBe(1);
  });

  it('turning the setting OFF while the panel is open rebuilds it as retail, ON rebuilds the enhanced page', async () => {
    await open();
    expect(H.ui.mapEnhanced).not.toBeNull();
    setEnhancedMapEnabled(false);
    await settle();
    expect(H.ui.mapEnhanced).toBeNull();
    expect(H.ui.mapPanel.querySelector('[data-dw-enhanced-map]')).toBeNull();
    expect(H.ui.mapCanvas).toBeTruthy();
    expect(worldMapImage.refCount).toBe(0);
    setEnhancedMapEnabled(true);
    await settle();
    expect(H.ui.mapEnhanced).not.toBeNull();
    expect(worldMapImage.refCount).toBe(1);
  });

  // ---- an unavailable store ----

  it('an unavailable store gives the retail picture, with one console note', async () => {
    fakeStore(false);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await open();
    await settle();
    expect(H.ui.mapEnhanced).toBeNull();
    expect(H.ui.mapPanel.querySelector('[data-dw-enhanced-map]')).toBeNull();
    expect(H.ui.mapCanvas).toBeTruthy();
    expect([H.ui.mapCanvas.width, H.ui.mapCanvas.height]).toEqual([257, 267]);
    expect(worldMapImage.refCount).toBe(0);
    expect(info.mock.calls.filter((a) => String(a[0]).includes('[worldmap]')).length).toBe(1);
    // Close and reopen: the retail page again, no second note.
    H.ui.toggleMapPanel();
    await open();
    await settle();
    expect(H.ui.mapCanvas).toBeTruthy();
    expect(info.mock.calls.filter((a) => String(a[0]).includes('[worldmap]')).length).toBe(1);
  });

  const pointerFetches = (): number => fetched.filter((u) => u === pointerUrl('')).length;

  it('after an unavailable failure the enhanced page is not tried again for RETRY_MIN_MS: five opens, one fetch', async () => {
    fakeStore(false);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const t0 = performance.now();
    for (let i = 0; i < 5; i++) {
      await open();
      await settle();
      expect(H.ui.mapEnhanced).toBeNull();
      expect(H.ui.mapCanvas).toBeTruthy();
      H.ui.toggleMapPanel();
    }
    expect(pointerFetches()).toBe(1);
    // Just inside the window: still skipped. Past it: one more try, which fails and starts a new window.
    const now = vi.spyOn(performance, 'now');
    now.mockReturnValue(t0 + RETRY_MIN_MS - 1000);
    await open(); await settle(); H.ui.toggleMapPanel();
    expect(pointerFetches()).toBe(1);
    now.mockReturnValue(t0 + RETRY_MIN_MS + 1000);
    await open(); await settle(); H.ui.toggleMapPanel();
    expect(pointerFetches()).toBe(2);
    await open(); await settle(); H.ui.toggleMapPanel();
    expect(pointerFetches()).toBe(2);
  });

  it('a healthy store is never skipped, and reopens inside keep-alive reuse the loaded pictures', async () => {
    for (let i = 0; i < 3; i++) {
      await open();
      expect(H.ui.mapEnhanced).not.toBeNull();
      H.ui.toggleMapPanel();
    }
    expect(pointerFetches()).toBe(1);
  });

  it('a store another window already found unavailable goes straight to retail', async () => {
    fakeStore(false);
    worldMapImage.acquire(); // the pop-out's reference
    await settle();
    expect(worldMapImage.state).toBe('unavailable');
    try {
      vi.spyOn(console, 'info').mockImplementation(() => undefined);
      await open();
      expect(H.ui.mapEnhanced).toBeNull();
      expect(H.ui.mapCanvas).toBeTruthy();
      expect(worldMapImage.refCount).toBe(1);
    } finally {
      worldMapImage.release();
    }
  });
});
