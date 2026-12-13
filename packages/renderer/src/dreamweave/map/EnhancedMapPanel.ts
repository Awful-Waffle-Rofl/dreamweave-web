/**
 * DreamWeave enhanced Map panel: the zoomable world map (MapView, mode 'panel') hosted in the retail World panel's
 * Map page (GameUI.renderMapPanel calls mountEnhancedMapPanel on its guarded branch). Layout is arithmetic on the
 * pane size, never read from the DOM (enhancedMapLayout). The look is the owner-approved mockup's
 * (Panel.dc.html): a compact Date/Time header, the map filling the pane, and one strip below it with the retail
 * coordinate text and four buttons (zoom out, zoom in, lock, pop-out).
 *
 * The controller outlives a panel rebuild (a resize redraws the page): GameUI keeps it and hands it back to
 * mountEnhancedMapPanel, which re-parents the canvas and resizes the view, so the zoom (z) survives. close()
 * disposes the view, which releases the image store and removes every listener.
 */
import { getOutsideCellId, gidToLcoord, MAP_HOUSE_ICON_MEDIA, positionIsValid, type CellPosition } from '../../ui/MapMarkers.ts';
import { houseToMapHouse } from './mapCells.ts';
import { MapView, type MapPin } from './MapView.ts';
import { createMapIconSource } from './mapIcons.ts';
import { applyMapCursor } from '../pins/pinCursor.ts';
import { panelZ, type Cell, type MapView as MapViewState } from './mapViewModel.ts';
import { loadWorldMapMarkers } from './worldMapMarkers.ts';
import { RETRY_MIN_MS, worldMapImage, type WorldMapImageStore } from './worldMapImage.ts';

/** Where each piece sits in the pane (pane-relative px). */
export interface EnhancedMapLayout {
  header: { left: number; top: number; w: number; h: number };
  map: { left: number; top: number; w: number; h: number };
  strip: { left: number; top: number; w: number; h: number };
}

/** The mockup's geometry: header at top 8, map at (8, 42) filling to 50 px above the pane bottom, strip 44 px above it. */
export function enhancedMapLayout(paneW: number, paneH: number): EnhancedMapLayout {
  return {
    header: { left: 0, top: 8, w: paneW, h: 30 },
    map: { left: 8, top: 42, w: Math.max(1, paneW - 16), h: Math.max(1, paneH - 92) },
    strip: { left: 8, top: paneH - 44, w: Math.max(1, paneW - 16), h: 22 },
  };
}

/** The narrow surface GameUI gives the panel. */
export interface EnhancedMapHost {
  /** Start the retail Date/Time renderer (GameUI's lore clock) into `block`. */
  loreDateTime(block: HTMLElement): void;
  /** A fresh retail coordinate element (the `data-map-coords` one); GameUI keeps it painted. */
  coordsElement(): HTMLElement;
  /** A portal.dat texture as a URL (the house icon); null when not available. */
  textureUrl(media: number): string | null;
  /** The HUD tooltip on `el` (null clears it). */
  tooltip(el: HTMLElement, text: string | null): void;
  /** The "Your House" text. */
  houseLabel(): string;
  /** A PSR's click on a cell: GameUI gates it and sends the teleport. */
  teleportToCell(gid: number): void;
  /** True when a click on the map teleports (a PSR or admin): then the click never opens the add-pin popover. */
  teleportAllowed?(): boolean;
  /** DreamWeave world pins: a click that does not teleport. GameUI opens the add-pin popover when pins are on. */
  pinAtCell?(gid: number, at: { clientX: number; clientY: number }): void;
  /** True while the map shows the pin cursor: DreamWeave, pins on, and the click does not teleport. */
  pinCursor?(): boolean;
  /** The pins to draw now (read when the view is created; later changes arrive through setPins). */
  pins?(): readonly MapPin[];
  /** The pop-out button. */
  toggleWorldMap(): void;
  /** The image store is unavailable: GameUI rebuilds the page as retail. */
  fallbackToRetail(reason: string): void;
  /** Test seam: the store (default: the shared singleton). */
  store?: WorldMapImageStore;
}

const NOTE_KEY = Symbol.for('dreamweave.enhancedMap.noted');
type NoteHolder = { [NOTE_KEY]?: boolean };
/** When the image store last failed (performance.now ms), or null: GameUI skips the enhanced page for RETRY_MIN_MS after it. */
let failedAt: number | null = null;
/** True within RETRY_MIN_MS of an unavailable failure: GameUI builds the retail page without trying the store again. */
export function enhancedMapRecentlyFailed(): boolean {
  return failedAt !== null && performance.now() - failedAt < RETRY_MIN_MS;
}
/** Test hook: forget the last failure and let the one-time console note print again. */
export function resetEnhancedMapNote(): void { (globalThis as NoteHolder)[NOTE_KEY] = false; failedAt = null; }
function noteOnce(reason: string): void {
  const g = globalThis as NoteHolder;
  if (g[NOTE_KEY]) return;
  g[NOTE_KEY] = true;
  console.info(`[worldmap] the enhanced map is unavailable (${reason}); showing the retail map`);
}

const PB_CSS = [
  '.dw-map-pb{width:21px;height:20px;padding:0;border:1px solid #4a3516;background:linear-gradient(#e9d6a3,#bf9f62);color:#1b1408;',
  'font:700 13px Verdana,sans-serif;line-height:18px;border-radius:2px;cursor:pointer;display:inline-flex;align-items:center;',
  'justify-content:center;box-sizing:border-box}',
  '.dw-map-pb:hover{border-color:#000;background:linear-gradient(#f6e6bb,#d1b277)}',
  '.dw-map-pb:focus-visible{outline:2px solid #1b1408}',
  '.dw-map-pb[aria-pressed="true"],.dw-map-pb[aria-pressed="true"]:hover{background:linear-gradient(#c6ea9f,#86b85a)}',
].join('');

const SVG_NS = 'http://www.w3.org/2000/svg';
function svg(width: number, children: ReadonlyArray<[string, Record<string, string>]>): SVGElement {
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('width', `${width}`);
  s.setAttribute('height', `${width}`);
  s.setAttribute('viewBox', '0 0 13 13');
  s.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of children) {
    const e = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    s.appendChild(e);
  }
  return s;
}

/** The lock (target) icon, from the mockup. */
const LOCK_ICON: ReadonlyArray<[string, Record<string, string>]> = [
  ['circle', { cx: '6.5', cy: '6.5', r: '4', fill: 'none', stroke: '#1b1408', 'stroke-width': '1.6' }],
  ['circle', { cx: '6.5', cy: '6.5', r: '1.4', fill: '#1b1408' }],
  ['path', { d: 'M6.5 0v2.5M6.5 10.5V13M0 6.5h2.5M10.5 6.5H13', stroke: '#1b1408', 'stroke-width': '1.4' }],
];
/** The pop-out (box with an arrow) icon, from the mockup. */
const POPOUT_ICON: ReadonlyArray<[string, Record<string, string>]> = [
  ['path', { d: 'M5 2H1.5v9.5H11V8', fill: 'none', stroke: '#1b1408', 'stroke-width': '1.5' }],
  ['path', { d: 'M7 1h5v5M12 1L6 7', fill: 'none', stroke: '#1b1408', 'stroke-width': '1.6' }],
];

export class EnhancedMapPanel {
  private readonly host: EnhancedMapHost;
  private readonly store: WorldMapImageStore;
  private view: MapView | null = null;
  private root: HTMLElement | null = null;
  private readout: HTMLElement | null = null;
  private lockBtn: HTMLElement | null = null;
  private disposed = false;
  private unsubStore: (() => void) | null = null;
  private markersRequested = false;

  private pose: { x: number; y: number; outside: boolean } | null = null;
  private houseCell: Cell | null = null;
  private pinsLatest: readonly MapPin[] | null = null;
  private dragging = false;
  private readonly iconSource: (id: number) => HTMLImageElement | null;

  constructor(host: EnhancedMapHost) {
    this.host = host;
    this.store = host.store ?? worldMapImage;
    // A texture that was not resident at a draw (a streamed portal.dat) redraws the house once it arrives (mapIcons.ts).
    this.iconSource = createMapIconSource({
      textureUrl: (id) => this.host.textureUrl(id),
      redraw: () => { this.view?.setHouse(this.houseCell ? { cell: this.houseCell, iconId: MAP_HOUSE_ICON_MEDIA } : null); },
    });
  }

  get mapView(): MapView | null { return this.view; }
  get element(): HTMLElement | null { return this.root; }

  /** Build the page into `pane` (a fresh pane after a rebuild), re-using the view when there is one. */
  mount(pane: HTMLElement, paneW: number, paneH: number, active: boolean): void {
    if (this.disposed) return;
    const doc = pane.ownerDocument;
    const L = enhancedMapLayout(paneW, paneH);
    this.root?.remove();

    const root = doc.createElement('div');
    root.dataset.dwEnhancedMap = '';
    // LayoutRenderer sets pointer-events:none on its panes and every DAT element, and it inherits: say 'auto' here.
    Object.assign(root.style, { position: 'absolute', left: '0', top: '0', width: `${paneW}px`, height: `${paneH}px`, overflow: 'hidden', pointerEvents: 'auto' });
    const css = doc.createElement('style');
    css.textContent = PB_CSS;
    root.appendChild(css);

    // Date/Time: the retail renderer in a compact header.
    const header = doc.createElement('div');
    header.dataset.dwMapDatetime = '';
    Object.assign(header.style, {
      position: 'absolute', left: `${L.header.left}px`, top: `${L.header.top}px`, width: `${L.header.w}px`, height: `${L.header.h}px`,
      display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', pointerEvents: 'none',
    });
    this.host.loreDateTime(header);
    root.appendChild(header);

    // The map.
    const box = doc.createElement('div');
    box.dataset.dwMapBox = '';
    Object.assign(box.style, {
      position: 'absolute', left: `${L.map.left}px`, top: `${L.map.top}px`, width: `${L.map.w}px`, height: `${L.map.h}px`,
      overflow: 'hidden', background: '#2e4e5c', touchAction: 'none', boxShadow: '0 0 0 2px #5d4422, 0 0 0 3px #a98b52',
    });
    const view = this.ensureView(L.map.w, L.map.h);
    const canvas = view.canvas;
    canvas.dataset.dwMapCanvas = '';
    Object.assign(canvas.style, { display: 'block', touchAction: 'none' });
    box.appendChild(canvas);
    const readout = doc.createElement('div');
    readout.dataset.dwMapZoom = '';
    Object.assign(readout.style, {
      position: 'absolute', right: '4px', top: '4px', padding: '1px 5px', background: 'rgba(20,14,6,.7)', color: '#f0e0b4',
      fontSize: '10px', borderRadius: '2px', pointerEvents: 'none', display: 'none',
    });
    box.appendChild(readout);
    this.readout = readout;
    root.appendChild(box);

    // The strip: retail's coordinate text, then the four buttons.
    const strip = doc.createElement('div');
    strip.dataset.dwMapStrip = '';
    Object.assign(strip.style, {
      position: 'absolute', left: `${L.strip.left}px`, top: `${L.strip.top}px`, width: `${L.strip.w}px`, height: `${L.strip.h}px`,
      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    });
    const coords = this.host.coordsElement();
    Object.assign(coords.style, { position: 'relative', left: '0', top: '0', width: 'auto', flex: '1 1 auto', height: `${L.strip.h}px` });
    strip.appendChild(coords);
    const buttons = doc.createElement('div');
    Object.assign(buttons.style, { display: 'flex', gap: '3px', flex: 'none' });
    const button = (label: string, name: string, content: Node, onClick: () => void): HTMLButtonElement => {
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = 'dw-map-pb';
      b.dataset.dwMapButton = name;
      b.setAttribute('aria-label', label);
      b.appendChild(content);
      b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
      buttons.appendChild(b);
      return b;
    };
    button('Zoom out', 'zoom-out', doc.createTextNode('-'), () => this.view?.zoomOut());
    button('Zoom in', 'zoom-in', doc.createTextNode('+'), () => this.view?.zoomIn());
    this.lockBtn = button('Lock to my position', 'lock', svg(13, LOCK_ICON), () => this.view?.toggleLock());
    this.lockBtn.setAttribute('aria-pressed', 'false');
    button('Pop out larger map', 'popout', svg(13, POPOUT_ICON), () => this.host.toggleWorldMap());
    strip.appendChild(buttons);
    root.appendChild(strip);

    pane.appendChild(root);
    this.root = root;
    view.setActive(active);
    this.refreshChrome();
  }

  /** The Map tab shown (true) or the House tab (false). */
  setActive(active: boolean): void { this.view?.setActive(active); }

  /**
   * The player's pose in VIEW cells (x east, y south-down: worldToMapCell). The panel draws a ring, not an arrow, so
   * the heading is not used: the view gets 0, and turning on the spot never redraws it.
   */
  setPlayerPose(cellX: number, cellY: number, _headingRad: number, outside: boolean): void {
    // Called every frame while the page is open: the record is reused.
    const p = this.pose ?? (this.pose = { x: 0, y: 0, outside: false });
    p.x = cellX; p.y = cellY; p.outside = outside;
    this.view?.setPlayerPose(p.x, p.y, 0, outside);
  }

  /** The world pins to draw (the host passes a new list only when the pin store changed). */
  setPins(pins: readonly MapPin[]): void {
    this.pinsLatest = pins;
    this.view?.setPins(pins);
  }

  /** The house position (gmMapUI's m_HousePosition) or null; the icon sits on its outside cell's centre. */
  setHousePosition(position: CellPosition | null): void {
    this.houseCell = null;
    if (positionIsValid(position)) {
      const l = gidToLcoord(getOutsideCellId(position!));
      if (l) this.houseCell = houseToMapHouse(l.x, l.y);
    }
    this.view?.setHouse(this.houseCell ? { cell: this.houseCell, iconId: MAP_HOUSE_ICON_MEDIA } : null);
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubStore?.();
    this.unsubStore = null;
    this.view?.dispose();
    this.view = null;
    this.root?.remove();
    this.root = null;
    this.readout = null;
    this.lockBtn = null;
  }

  // ---- internals ----

  private ensureView(w: number, h: number): MapView {
    if (this.view) {
      this.view.resize(w, h, w);
      return this.view;
    }
    const view = new MapView({ mode: 'panel', vp: { w, h }, mapW: w }, {
      store: this.store,
      markers: [],
      image: (id) => this.icon(id),
      houseLabel: () => this.host.houseLabel(),
    });
    this.view = view;
    view.callbacks = {
      onHover: (text) => { if (this.view) this.host.tooltip(this.view.canvas, text); },
      onClickCell: (gid, at) => {
        if (gid === null) return;
        // A user who can teleport gets the teleport and never the popover.
        if (this.host.teleportAllowed?.()) this.host.teleportToCell(gid);
        else if (this.host.pinAtCell) this.host.pinAtCell(gid, at);
        else this.host.teleportToCell(gid);
      },
      onViewChange: () => this.refreshChrome(),
      onDragChange: (d) => { this.dragging = d; this.refreshChrome(); },
    };
    view.canvas.dataset.acTooltipDelay = '0';
    // The pin cursor follows the host's answer, which can change at any time (the feature, a PSR grant): ask on entry.
    view.canvas.addEventListener('pointerenter', () => this.refreshChrome());
    const pins = this.pinsLatest ?? this.host.pins?.();
    if (pins) view.setPins(pins);
    this.unsubStore = this.store.onChange(() => this.checkStore());
    if (this.pose) view.setPlayerPose(this.pose.x, this.pose.y, 0, this.pose.outside);
    if (this.houseCell) view.setHouse({ cell: this.houseCell, iconId: MAP_HOUSE_ICON_MEDIA });
    void this.loadMarkers(view);
    queueMicrotask(() => this.checkStore());
    return view;
  }

  private checkStore(): void {
    if (this.disposed || this.store.state !== 'unavailable') return;
    const reason = this.store.reason;
    failedAt = performance.now();
    noteOnce(reason);
    this.host.fallbackToRetail(reason);
  }

  private async loadMarkers(view: MapView): Promise<void> {
    if (this.markersRequested) return;
    this.markersRequested = true;
    try {
      const markers = await loadWorldMapMarkers();
      if (!this.disposed && this.view === view) view.setMarkers(markers);
    } catch (e) {
      console.warn(`[worldmap] the marker table did not load: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** An icon by portal.dat id for the canvas (the house); redraws once it has loaded, or once its file has arrived. */
  private icon(id: number): CanvasImageSource | null {
    return this.iconSource(id);
  }

  private refreshChrome(): void {
    const view = this.view;
    if (!view) return;
    const v: MapViewState = view.getView();
    const ctx = view.getContext();
    const z = panelZ(v.s, ctx.mode === 'panel' ? ctx.mapW : ctx.vp.w);
    const zoomed = z > 1 + 1e-6;
    if (this.readout) {
      this.readout.style.display = zoomed ? 'block' : 'none';
      this.readout.textContent = `${z.toFixed(1)}x${v.locked ? ' - locked' : ''}`;
    }
    this.lockBtn?.setAttribute('aria-pressed', v.locked ? 'true' : 'false');
    applyMapCursor(view.canvas, { zoomed, dragging: this.dragging, pin: !!this.host.pinCursor?.(), base: 'default' });
  }
}

/**
 * Mount the enhanced Map page into the World panel's map `pane`. `previous` is the controller GameUI kept from the
 * last build (a resize rebuilds the page): its view, and so its zoom, carries over.
 */
export function mountEnhancedMapPanel(
  pane: HTMLElement, host: EnhancedMapHost, previous: EnhancedMapPanel | null,
  size: { w: number; h: number }, active: boolean,
): EnhancedMapPanel {
  const panel = previous ?? new EnhancedMapPanel(host);
  panel.mount(pane, size.w, size.h, active);
  return panel;
}
