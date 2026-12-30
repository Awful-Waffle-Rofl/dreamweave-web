/**
 * DreamWeave pop-out World Map window: a floaty window (SquareRadar's frame look) holding one MapView in its
 * 'popout' context, plus a sidebar (lock, "You are at", zoom, layer toggles, town search) and a cursor readout.
 *
 * Persistence is localStorage ONLY, under `dw.worldmap.window:<scope>` (the same per-character scope the other
 * floaty windows use). It never takes a PlayerModule WindowID: that option block is saved to the ACE server and
 * the retail client reads it back.
 *
 * Lifetime: the MapView (and with it the image store's reference) exists only while the window is open. Closing
 * deactivates the view and disposes it, which releases the store; nothing is left on the document.
 */
import { clampWindowPosition } from '../../ui/FloatyWindowModel.js';
import {
  CORNERS, FRAME_BORDER, FRAME_FILL, FRAME_ROWS_UNLOCKED, GRIP_SIZE, KNOB_FACE, KNOB_LIGHT, KNOB_SHADE, RADAR_FRAME_WIDTH, frameShadow,
} from '../../ui/radar/SquareRadar.ts';
import { mapCoordinateText } from '../../ui/MapMarkers.ts';
import { PinMapList, type PinMapListSource } from '../pins/pinMapList.ts';
import { pixelToCoords, type LandscapeMarker, type LandscapeMarkerType } from '../../ui/maps/landscapeMapModel.ts';
import { TOWN_SPRITE_PATHS, MapView, type MapHouse, type MapPin, type MapViewDeps } from './MapView.ts';
import { applyMapCursor } from '../pins/pinCursor.ts';
import {
  POPOUT_BANDS, mapMarkers, nearestTown, screenToCell, searchTowns, setScale, SEARCH_MAX_HITS, SEARCH_MIN_CHARS,
  type MapMarker, type MapView as MapViewState, type MarkerKind,
} from './mapViewModel.ts';
import type { WorldMapImageStore } from './worldMapImage.ts';
import { setRynthTier } from '../ui/rynthTiers.js';

export const WORLD_MAP_STORAGE_PREFIX = 'dw.worldmap.window';
export const WORLD_MAP_MIN_W = 480;
export const WORLD_MAP_MIN_H = 360;
/** The mockup's size, sidebar included. */
export const WORLD_MAP_DEFAULT_W = 1124;
export const WORLD_MAP_DEFAULT_H = 724;
export const WORLD_MAP_TITLE_H = 38;
export const WORLD_MAP_SIDEBAR_W = 264;

export const LAYER_KINDS: readonly MarkerKind[] = ['Town', 'Outpost', 'Lifestone', 'Portal'];
export type LayerState = Record<MarkerKind, boolean>;
const LAYER_NAMES: Readonly<Record<MarkerKind, string>> = { Town: 'Towns', Outpost: 'Outposts', Lifestone: 'Lifestones', Portal: 'Portals' };

export interface WorldMapGeometry { x: number; y: number; w: number; h: number }
export interface WorldMapSaved extends Partial<WorldMapGeometry> { layers?: Partial<LayerState> }

export const worldMapStorageKey = (scope: string): string => `${WORLD_MAP_STORAGE_PREFIX}:${scope}`;

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** Read the saved entry; anything unreadable is an empty one. */
export function loadWorldMapSaved(storage: Pick<Storage, 'getItem'> | null, scope: string): WorldMapSaved {
  try {
    const raw = storage?.getItem(worldMapStorageKey(scope));
    if (!raw) return {};
    const o: unknown = JSON.parse(raw);
    if (typeof o !== 'object' || o === null) return {};
    const r = o as Record<string, unknown>;
    const out: WorldMapSaved = {};
    if (finite(r.x)) out.x = r.x;
    if (finite(r.y)) out.y = r.y;
    if (finite(r.w)) out.w = r.w;
    if (finite(r.h)) out.h = r.h;
    if (typeof r.layers === 'object' && r.layers !== null) {
      const l = r.layers as Record<string, unknown>;
      const layers: Partial<LayerState> = {};
      for (const k of LAYER_KINDS) if (typeof l[k] === 'boolean') layers[k] = l[k] as boolean;
      out.layers = layers;
    }
    return out;
  } catch {
    return {};
  }
}

/** Size within [minimum, viewport] (the viewport wins when it is smaller than the minimum), then a position that keeps it on screen. */
export function clampWorldMapGeometry(g: Partial<WorldMapGeometry>, screenW: number, screenH: number): WorldMapGeometry {
  const w = Math.round(clamp(finite(g.w) ? g.w : WORLD_MAP_DEFAULT_W, Math.min(WORLD_MAP_MIN_W, screenW), screenW));
  const h = Math.round(clamp(finite(g.h) ? g.h : WORLD_MAP_DEFAULT_H, Math.min(WORLD_MAP_MIN_H, screenH), screenH));
  const x = finite(g.x) ? g.x : (screenW - w) / 2;
  const y = finite(g.y) ? g.y : (screenH - h) / 2;
  return { ...clampWindowPosition(x, y, w, h, screenW, screenH), w, h };
}

/** Drag the bottom-right grip: the top-left stays, the size follows the pointer within the minimum and the viewport. */
export function resizeFromBottomRight(
  start: WorldMapGeometry, dx: number, dy: number, screenW: number, screenH: number,
): WorldMapGeometry {
  const w = Math.round(clamp(start.w + dx, Math.min(WORLD_MAP_MIN_W, screenW - start.x), Math.max(1, screenW - start.x)));
  const h = Math.round(clamp(start.h + dy, Math.min(WORLD_MAP_MIN_H, screenH - start.y), Math.max(1, screenH - start.y)));
  return { x: start.x, y: start.y, w, h };
}

/** The slider (0-100) and the scale it stands for, log-spaced over the pop-out's band like the mockup's. */
export const sliderToScale = (v: number): number => POPOUT_BANDS.sMin * Math.pow(POPOUT_BANDS.sMax / POPOUT_BANDS.sMin, clamp(v, 0, 100) / 100);
export const scaleToSlider = (s: number): number => Math.round(Math.log(s / POPOUT_BANDS.sMin) / Math.log(POPOUT_BANDS.sMax / POPOUT_BANDS.sMin) * 100);
/** The mockup's zoom text: percent of the default scale. */
export const zoomPercentText = (s: number): string => `${(s * 100 / POPOUT_BANDS.sDefault).toFixed(0)}%`;

const KEEP_TYPES: Record<MarkerKind, LandscapeMarkerType> = { Town: 'Town', Outpost: 'Outpost', Lifestone: 'Lifestone', Portal: 'Portal' };

export interface WorldMapWindowDeps {
  parent: HTMLElement;
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** The per-character floaty scope (read at open and at every save, since it changes with the character). */
  scope: () => string;
  store: WorldMapImageStore;
  /** The era table's markers (loadMapTable('eol').markers). */
  loadMarkers: () => Promise<readonly LandscapeMarker[]>;
  /** The HUD's logical screen size in design px. */
  screen: () => { w: number; h: number };
  /** Client px per design px (the HUD downscales on small windows); default 1. */
  pointerScale?: () => { x: number; y: number };
  /** An icon by portal.dat id (the house icon). */
  image?: (id: number) => CanvasImageSource | null;
  /** The house marker's tooltip text. */
  houseLabel?: () => string;
  /** Extra MapView deps (tests: raf, makeCanvas, dpr). */
  viewDeps?: Partial<Pick<MapViewDeps, 'makeCanvas' | 'now' | 'raf' | 'caf' | 'dpr'>>;
  document?: Document;
  /**
   * DreamWeave world pins. A click on the map calls `pinAtCell`, for everyone: the window has no teleport of its own,
   * so a user who can teleport elsewhere gets the popover and the pin cursor here too.
   */
  pinAtCell?: (gid: number, at: { clientX: number; clientY: number }) => void;
  /** True while the map shows the pin cursor (DreamWeave, pins on). Asked when the pointer enters the map. */
  pinCursor?: () => boolean;
  /** The pins to draw now, read when the window opens; later changes arrive through setPins. */
  pins?: () => readonly MapPin[];
  /** Called after the window opened or closed. */
  onVisibility?: (open: boolean) => void;
}

interface Pose { x: number; y: number; heading: number; outside: boolean }

const BTN_CSS = 'height:30px;min-width:30px;border:1px solid #6b5326;background:linear-gradient(#4a3a1f,#2d2311);color:#f1e2b8;font:600 13px Tahoma,Verdana,sans-serif;border-radius:4px;cursor:pointer;padding:0 10px;';
const MUTED = '#b9a374';

export class WorldMapWindow {
  private readonly deps: WorldMapWindowDeps;
  private readonly doc: Document;

  private root: HTMLDivElement | null = null;
  private view: MapView | null = null;
  private geo: WorldMapGeometry | null = null;
  private layers: LayerState = { Town: true, Outpost: true, Lifestone: true, Portal: true };
  private allMarkers: readonly LandscapeMarker[] | null = null;
  private towns: MapMarker[] = [];
  private markerLoad = 0;
  private pose: Pose | null = null;
  private house: MapHouse | null = null;
  private pinsLatest: readonly MapPin[] | null = null;
  private pinSource: PinMapListSource | null = null;
  private pinList: PinMapList | null = null;
  private dragging = false;
  private query = '';
  private unsubStore: (() => void) | null = null;
  private dragCleanup: (() => void) | null = null;
  private searchCleanup: (() => void) | null = null;

  private els: {
    mapHost: HTMLDivElement; unavailable: HTMLDivElement; lock: HTMLButtonElement; at: HTMLDivElement; near: HTMLDivElement;
    zoomText: HTMLSpanElement; slider: HTMLInputElement; cursor: HTMLElement; tip: HTMLDivElement; search: HTMLInputElement;
    hits: HTMLDivElement; checks: Map<MarkerKind, HTMLInputElement>;
  } | null = null;
  private lastAtText = '';
  private lastNearText = '';

  constructor(deps: WorldMapWindowDeps) {
    this.deps = deps;
    this.doc = deps.document ?? document;
  }

  get isOpen(): boolean { return this.root !== null; }
  get element(): HTMLDivElement | null { return this.root; }
  get mapView(): MapView | null { return this.view; }
  get geometry(): WorldMapGeometry | null { return this.geo; }
  get currentHouse(): MapHouse | null { return this.house; }
  get layerState(): Readonly<LayerState> { return this.layers; }

  toggle(): void { if (this.root) this.close(); else this.open(); }

  open(): void {
    if (this.root) return;
    const d = this.deps;
    const scope = d.scope();
    const saved = loadWorldMapSaved(d.storage, scope);
    for (const k of LAYER_KINDS) if (typeof saved.layers?.[k] === 'boolean') this.layers[k] = saved.layers[k] as boolean;
    const s = d.screen();
    this.geo = clampWorldMapGeometry(saved, s.w, s.h);

    this.dragging = false;
    this.build();
    const mapSize = this.mapSize();
    const view = new MapView({ mode: 'popout', vp: mapSize }, {
      store: d.store, markers: this.visibleMarkers(), image: d.image, houseLabel: d.houseLabel, ...d.viewDeps,
    });
    this.view = view;
    this.els!.mapHost.appendChild(view.canvas);
    Object.assign(view.canvas.style, { position: 'absolute', left: '0px', top: '0px', touchAction: 'none', cursor: 'grab' });
    view.callbacks = {
      onHover: (text) => this.showTip(text),
      onClickCell: (gid, at) => {
        if (gid === null) return;
        d.pinAtCell?.(gid, at);
      },
      onViewChange: (v) => this.syncView(v),
      onDragChange: (d) => { this.dragging = d; this.updateCanvasCursor(); },
    };
    view.canvas.addEventListener('pointermove', this.onCanvasMove);
    view.canvas.addEventListener('pointerleave', this.onCanvasLeave);
    view.canvas.addEventListener('pointerenter', this.onCanvasEnter);
    const pins = this.pinsLatest ?? d.pins?.();
    if (pins) view.setPins(pins);
    this.unsubStore = d.store.onChange(() => this.syncStore());
    d.parent.appendChild(this.root!);
    this.layout();
    this.syncView(view.getView());
    this.syncStore();
    this.applyPose();
    if (this.house) view.setHouse(this.house);
    this.loadMarkers();
    d.onVisibility?.(true);
  }

  /** Deactivate and dispose the view (which releases the store), and take the window off the page. */
  close(): void {
    const root = this.root;
    if (!root) return;
    this.dragCleanup?.();
    this.searchCleanup?.();
    this.markerLoad++;
    this.unsubStore?.();
    this.unsubStore = null;
    const view = this.view;
    if (view) {
      view.canvas.removeEventListener('pointermove', this.onCanvasMove);
      view.canvas.removeEventListener('pointerleave', this.onCanvasLeave);
      view.canvas.removeEventListener('pointerenter', this.onCanvasEnter);
      view.setActive(false);
      view.dispose();
    }
    this.view = null;
    root.remove();
    this.root = null;
    this.pinList = null;
    this.els = null;
    this.lastAtText = '';
    this.lastNearText = '';
    this.deps.onVisibility?.(false);
  }

  dispose(): void { this.close(); }

  /**
   * The player's pose in cell space (compass heading, radians clockwise from north). Kept while the window is
   * closed so it opens already placed.
   */
  setPlayerPose(cellX: number, cellY: number, headingRad: number, outside: boolean): void {
    const p = this.pose;
    if (p && p.x === cellX && p.y === cellY && p.heading === headingRad && p.outside === outside) return;
    this.pose = { x: cellX, y: cellY, heading: headingRad, outside };
    this.applyPose();
  }

  /** The world pins to draw (the host passes a new list only when the pin store changed). */
  setPins(pins: readonly MapPin[]): void {
    this.pinsLatest = pins;
    this.view?.setPins(pins);
  }

  /** DreamWeave world pins: the sidebar pin list's source (null while there is no pins session). */
  setPinList(src: PinMapListSource | null): void {
    this.pinSource = src;
    this.pinList?.setSource(src);
  }

  /** Re-reads the pin list; rebuilds only when the source's version moved. */
  refreshPinList(): void { this.pinList?.update(); }

  setHouse(house: MapHouse | null): void {
    this.house = house;
    this.view?.setHouse(house);
  }

  // ---- DOM ----

  private mapSize(): { w: number; h: number } {
    const g = this.geo!;
    const inner = 2 * RADAR_FRAME_WIDTH;
    return {
      w: Math.max(1, g.w - inner - WORLD_MAP_SIDEBAR_W - 1),
      h: Math.max(1, g.h - inner - WORLD_MAP_TITLE_H),
    };
  }

  private el<K extends keyof HTMLElementTagNameMap>(tag: K, css = '', text?: string): HTMLElementTagNameMap[K] {
    const e = this.doc.createElement(tag);
    if (css) e.style.cssText = css;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  private build(): void {
    const root = this.el('div', `position:absolute;z-index:13;pointer-events:auto;box-sizing:border-box;background:${FRAME_FILL};padding:${RADAR_FRAME_WIDTH}px;color:#f1e2b8;font:13px Tahoma,Verdana,sans-serif;user-select:none;`);
    root.id = 'hud-world-map';
    setRynthTier(root, 'view'); // over Rynth's windows while they show
    // The frame, as the floaty windows draw it: the double bar over the edges, corner knobs.
    const border = this.el('div', `position:absolute;left:1px;top:1px;right:1px;bottom:1px;box-sizing:border-box;pointer-events:none;z-index:14;box-shadow:${frameShadow(FRAME_ROWS_UNLOCKED)};`);
    root.appendChild(border);
    for (const c of CORNERS) {
      const k = this.el('div', `position:absolute;width:${RADAR_FRAME_WIDTH}px;height:${RADAR_FRAME_WIDTH}px;${c[0] === 't' ? 'top' : 'bottom'}:0;${c[1] === 'l' ? 'left' : 'right'}:0;background:${KNOB_FACE};box-shadow:inset 1px 1px 0 ${KNOB_LIGHT}, inset 0 -1px 0 ${KNOB_SHADE};pointer-events:none;z-index:14;`);
      root.appendChild(k);
    }
    // Wheel over the window never reaches the game camera; the sidebar still scrolls.
    root.addEventListener('wheel', (e) => e.stopPropagation());

    const inner = this.el('div', 'display:flex;flex-direction:column;width:100%;height:100%;background:#241c10;');
    root.appendChild(inner);

    const title = this.el('div', `height:${WORLD_MAP_TITLE_H}px;flex:none;display:flex;align-items:center;justify-content:space-between;padding:0 8px 0 16px;background:linear-gradient(#3e3018,#251d0e);border-bottom:1px solid #8a6a2e;cursor:move;`);
    title.dataset.worldMapTitle = '';
    title.appendChild(this.el('div', "font:700 20px 'Cormorant Garamond',Georgia,serif;color:#f3dc9a;", 'World Map'));
    const close = this.el('button', `${BTN_CSS}height:26px;min-width:26px;padding:0;`, 'X');
    close.setAttribute('aria-label', 'Close');
    close.dataset.worldMapClose = '';
    close.addEventListener('click', () => this.close());
    close.addEventListener('pointerdown', (e) => e.stopPropagation());
    title.appendChild(close);
    title.addEventListener('pointerdown', (e) => this.beginMove(e));
    inner.appendChild(title);

    const body = this.el('div', 'flex:1;display:flex;min-height:0;');
    inner.appendChild(body);

    const mapHost = this.el('div', 'position:relative;flex:none;overflow:hidden;background:#2e4e5c;border-right:1px solid #8a6a2e;');
    mapHost.dataset.worldMapArea = '';
    body.appendChild(mapHost);

    const tip = this.el('div', 'position:absolute;display:none;transform:translate(-50%,-100%);padding:4px 8px;background:#f6ebcd;color:#2a1c08;border:1px solid #6b5326;border-radius:4px;white-space:nowrap;pointer-events:none;z-index:3;');
    tip.dataset.worldMapTip = '';
    mapHost.appendChild(tip);

    const cursorBox = this.el('div', 'position:absolute;left:12px;bottom:12px;padding:5px 9px;background:rgba(20,16,8,.82);border:1px solid #6b5326;border-radius:4px;pointer-events:none;z-index:2;', 'Cursor ');
    const cursor = this.el('b', '', '-');
    cursor.dataset.worldMapCursor = '';
    cursorBox.appendChild(cursor);
    mapHost.appendChild(cursorBox);

    const zoomBox = this.el('div', 'position:absolute;right:12px;top:12px;display:flex;flex-direction:column;gap:6px;z-index:2;');
    const zin = this.el('button', `${BTN_CSS}font-size:18px;`, '+');
    zin.setAttribute('aria-label', 'Zoom in');
    zin.addEventListener('click', () => this.view?.zoomIn());
    const zout = this.el('button', `${BTN_CSS}font-size:18px;`, '-');
    zout.setAttribute('aria-label', 'Zoom out');
    zout.addEventListener('click', () => this.view?.zoomOut());
    zoomBox.append(zin, zout);
    mapHost.appendChild(zoomBox);

    const unavailable = this.el('div', 'position:absolute;left:0;top:0;right:0;bottom:0;display:none;flex-direction:column;align-items:center;justify-content:center;gap:10px;background:rgba(20,16,8,.78);z-index:4;font-size:16px;');
    unavailable.dataset.worldMapUnavailable = '';
    unavailable.appendChild(this.el('div', '', 'Map unavailable'));
    const retry = this.el('button', BTN_CSS, 'Retry');
    retry.dataset.worldMapRetry = '';
    retry.addEventListener('click', () => { this.deps.store.retry(); this.syncStore(); });
    unavailable.appendChild(retry);
    mapHost.appendChild(unavailable);

    const side = this.el('div', `width:${WORLD_MAP_SIDEBAR_W}px;flex:none;box-sizing:border-box;padding:14px;display:flex;flex-direction:column;gap:14px;overflow-y:auto;user-select:none;`);
    body.appendChild(side);

    const lock = this.el('button', `${BTN_CSS}height:40px;font-size:14px;`, 'Lock to my position');
    lock.dataset.worldMapLock = '';
    lock.addEventListener('click', () => this.view?.toggleLock());
    side.appendChild(lock);

    const atBox = this.el('div');
    atBox.appendChild(this.el('div', `font-size:12px;color:${MUTED};margin-bottom:3px;`, 'You are at'));
    const at = this.el('div', 'font-size:18px;font-weight:600;', '-');
    at.dataset.worldMapAt = '';
    const near = this.el('div', `font-size:12px;color:${MUTED};min-height:15px;`);
    near.dataset.worldMapNear = '';
    atBox.append(at, near);
    side.appendChild(atBox);

    const zoomBoxS = this.el('div');
    const zrow = this.el('div', `display:flex;justify-content:space-between;font-size:12px;color:${MUTED};margin-bottom:4px;`);
    zrow.appendChild(this.el('span', '', 'Zoom'));
    const zoomText = this.el('span');
    zrow.appendChild(zoomText);
    const slider = this.el('input', 'width:100%;accent-color:#c9a14d;');
    slider.type = 'range'; slider.min = '0'; slider.max = '100'; slider.step = '1';
    slider.setAttribute('aria-label', 'Zoom');
    slider.dataset.worldMapZoom = '';
    slider.addEventListener('input', () => this.onSlider(Number(slider.value)));
    zoomBoxS.append(zrow, slider);
    side.appendChild(zoomBoxS);

    const layerBox = this.el('div');
    layerBox.appendChild(this.el('div', `font-size:12px;color:${MUTED};margin-bottom:4px;`, 'Show'));
    const checks = new Map<MarkerKind, HTMLInputElement>();
    for (const kind of LAYER_KINDS) {
      const row = this.el('label', 'display:flex;align-items:center;gap:8px;height:28px;cursor:pointer;');
      const cb = this.el('input', 'width:16px;height:16px;accent-color:#c9a14d;');
      cb.type = 'checkbox';
      cb.checked = this.layers[kind];
      cb.dataset.worldMapLayer = kind;
      cb.addEventListener('change', () => this.setLayer(kind, cb.checked));
      checks.set(kind, cb);
      row.append(cb, this.legendIcon(kind), this.el('span', '', LAYER_NAMES[kind]));
      const minS = POPOUT_BANDS.markerMinS[kind];
      row.appendChild(this.el('span', 'margin-left:auto;color:#8f7c55;font-size:12px;', kind === 'Town' ? 'always' : `from ${Math.round(minS * 100 / POPOUT_BANDS.sDefault)}%`));
      layerBox.appendChild(row);
    }
    side.appendChild(layerBox);

    const findBox = this.el('div');
    findBox.appendChild(this.el('div', `font-size:12px;color:${MUTED};`, 'Find a town'));
    const search = this.makeSearch();
    const hits = this.el('div');
    hits.dataset.worldMapHits = '';
    findBox.append(search, hits);
    side.appendChild(findBox);

    const pinList = new PinMapList(this.doc, { centreOn: (c) => this.view?.centerOn(c), muted: MUTED });
    pinList.setSource(this.pinSource);
    this.pinList = pinList;
    side.appendChild(pinList.el);

    side.appendChild(this.el('div', 'margin-top:auto;font-size:12px;color:#8f7c55;line-height:1.5;', 'Scroll to zoom, drag to pan. Dragging releases the lock.'));

    // Resize grip, bottom-right.
    const grip = this.el('div', `position:absolute;right:0;bottom:0;width:${GRIP_SIZE}px;height:${GRIP_SIZE}px;cursor:nwse-resize;z-index:15;background:linear-gradient(135deg, transparent 0 34%, ${FRAME_BORDER} 34% 46%, transparent 46% 58%, ${FRAME_BORDER} 58% 70%, transparent 70%);`);
    grip.dataset.worldMapGrip = '';
    grip.addEventListener('pointerdown', (e) => this.beginResize(e));
    root.appendChild(grip);

    this.root = root;
    this.els = { mapHost, unavailable, lock, at, near, zoomText, slider, cursor, tip, search, hits, checks };
    search.value = this.query;
    this.renderHits();
  }

  private legendIcon(kind: MarkerKind): HTMLElement {
    const box = this.el('span', 'display:inline-block;width:20px;height:20px;flex:none;position:relative;');
    if (kind === 'Town') {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = this.doc.createElementNS(ns, 'svg');
      svg.setAttribute('width', '20'); svg.setAttribute('height', '20'); svg.setAttribute('viewBox', '0 0 16 16');
      const mk = (d: string, fill: string, stroke: string, sw: string): void => {
        const p = this.doc.createElementNS(ns, 'path');
        p.setAttribute('d', d); p.setAttribute('fill', fill); p.setAttribute('stroke', stroke); p.setAttribute('stroke-width', sw);
        svg.appendChild(p);
      };
      mk(TOWN_SPRITE_PATHS.body, '#f2cd5c', '#2a1c08', '1.3');
      mk(TOWN_SPRITE_PATHS.door, '#2a1c08', 'none', '0');
      mk(TOWN_SPRITE_PATHS.pennant, '#b8322a', '#2a1c08', '0.6');
      box.appendChild(svg);
    } else if (kind === 'Outpost') {
      box.appendChild(this.el('span', 'position:absolute;left:4px;top:4px;width:8px;height:8px;border-radius:50%;background:#e58a3a;border:2px solid #2a1c08;'));
    } else if (kind === 'Lifestone') {
      box.appendChild(this.el('span', 'position:absolute;left:5px;top:5px;width:8px;height:8px;background:#7fd0ff;border:1px solid #2a1c08;transform:rotate(45deg);'));
    } else {
      box.appendChild(this.el('span', 'position:absolute;left:4px;top:4px;width:8px;height:8px;border-radius:50%;border:2px solid #b77cf0;'));
    }
    return box;
  }

  /**
   * The town search field. Its keys never reach the game: the game skips a focused text field, and keydown/keypress
   * stop here as well (keyup is left alone: a movement key released while the
   * field has focus must still reach the game); Escape clears (blurs when already empty); a press anywhere else hands the keyboard back
   * (the canvas is not focusable, so the caret would otherwise stay here).
   */
  private makeSearch(): HTMLInputElement {
    const doc = this.doc;
    const input = this.el('input', 'box-sizing:border-box;width:100%;height:34px;margin-top:4px;padding:0 8px;font:14px Tahoma,Verdana,sans-serif;background:#f6ebcd;color:#2a1c08;border:1px solid #6b5326;border-radius:4px;outline:none;user-select:text;');
    input.type = 'text';
    input.placeholder = 'Type a name';
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.setAttribute('aria-label', 'Find a town');
    input.dataset.worldMapSearch = '1';
    input.addEventListener('input', () => { this.query = input.value; this.renderHits(); });
    const stop = (e: Event): void => { e.stopPropagation(); };
    input.addEventListener('keypress', stop);
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key !== 'Escape') return;
      e.preventDefault();
      if (input.value) { input.value = ''; this.query = ''; this.renderHits(); } else input.blur();
    });
    input.addEventListener('mousedown', (e) => e.stopPropagation());
    const onOutsidePress = (e: Event): void => {
      if (!input.isConnected) { off(); return; }
      if (e.target !== input) input.blur();
    };
    const off = (): void => { doc.removeEventListener('mousedown', onOutsidePress, true); this.searchCleanup = null; };
    input.addEventListener('focus', () => { doc.addEventListener('mousedown', onOutsidePress, true); this.searchCleanup = off; });
    input.addEventListener('blur', off);
    return input;
  }

  private renderHits(): void {
    const els = this.els;
    if (!els) return;
    els.hits.replaceChildren();
    if (this.query.trim().length < SEARCH_MIN_CHARS) return;
    for (const h of searchTowns(this.towns, this.query).slice(0, SEARCH_MAX_HITS)) {
      const c = pixelToCoords(h.cell.x, h.cell.y);
      const b = this.el('button', `${BTN_CSS}display:block;width:100%;margin-top:4px;text-align:left;background:#2d2311;`, h.name);
      b.dataset.worldMapHit = h.name;
      b.appendChild(this.el('span', 'color:#8f7c55;font-weight:400;margin-left:6px;', mapCoordinateText(c)));
      b.addEventListener('click', () => {
        this.view?.centerOn(h.cell);
        this.query = '';
        els.search.value = '';
        this.renderHits();
      });
      els.hits.appendChild(b);
    }
  }

  // ---- markers and layers ----

  private loadMarkers(): void {
    if (this.allMarkers) { this.applyMarkers(this.allMarkers); return; }
    const gen = ++this.markerLoad;
    this.deps.loadMarkers().then((m) => {
      if (gen !== this.markerLoad || !this.root) return;
      this.allMarkers = m;
      this.applyMarkers(m);
    }).catch(() => { /* no table: the map draws without markers */ });
  }

  private applyMarkers(all: readonly LandscapeMarker[]): void {
    this.allMarkers = all;
    this.towns = mapMarkers(all).filter((m) => m.kind === 'Town');
    this.view?.setMarkers(this.visibleMarkers());
    this.renderHits();
    this.syncAt();
  }

  private visibleMarkers(): readonly LandscapeMarker[] {
    return (this.allMarkers ?? []).filter((m) => LAYER_KINDS.some((k) => KEEP_TYPES[k] === m.type && this.layers[k]));
  }

  private setLayer(kind: MarkerKind, on: boolean): void {
    this.layers[kind] = on;
    this.view?.setMarkers(this.visibleMarkers());
    this.save();
  }

  private save(): void {
    const g = this.geo;
    if (!g || !this.deps.storage) return;
    try {
      this.deps.storage.setItem(worldMapStorageKey(this.deps.scope()), JSON.stringify({ x: g.x, y: g.y, w: g.w, h: g.h, layers: { ...this.layers } }));
    } catch { /* storage blocked: the window still works this session */ }
  }

  // ---- view state ----

  private layout(): void {
    const g = this.geo!;
    const st = this.root!.style;
    st.left = `${g.x}px`; st.top = `${g.y}px`; st.width = `${g.w}px`; st.height = `${g.h}px`;
    const m = this.mapSize();
    const host = this.els!.mapHost.style;
    host.width = `${m.w}px`; host.height = `${m.h}px`;
    this.view?.resize(m.w, m.h);
  }

  private syncView(v: MapViewState): void {
    const els = this.els;
    if (!els) return;
    els.lock.textContent = v.locked ? 'Locked to you' : 'Lock to my position';
    els.lock.setAttribute('aria-pressed', v.locked ? 'true' : 'false');
    Object.assign(els.lock.style, {
      background: v.locked ? 'linear-gradient(#3f7a3a,#24501f)' : 'linear-gradient(#4a3a1f,#2d2311)',
      color: v.locked ? '#eaffdf' : '#f1e2b8',
    });
    els.zoomText.textContent = zoomPercentText(v.s);
    els.slider.value = String(scaleToSlider(v.s));
    this.updateCanvasCursor();
  }

  private onSlider(v: number): void {
    const view = this.view;
    if (!view) return;
    view.setView(setScale(view.getContext(), view.getView(), sliderToScale(v)));
    this.syncView(view.getView());
  }

  private syncStore(): void {
    const els = this.els;
    if (!els) return;
    els.unavailable.style.display = this.deps.store.state === 'unavailable' ? 'flex' : 'none';
  }

  private applyPose(): void {
    const p = this.pose;
    if (p) this.view?.setPlayerPose(p.x, p.y, p.heading, p.outside);
    this.syncAt();
  }

  private syncAt(): void {
    const els = this.els;
    if (!els) return;
    const p = this.pose;
    let at = '-';
    let near = '';
    if (p && p.outside) {
      at = mapCoordinateText(pixelToCoords(p.x, p.y));
      const t = nearestTown(this.towns, p.x, p.y);
      if (t) near = `Near ${t.name}`;
    }
    if (at !== this.lastAtText) { this.lastAtText = at; els.at.textContent = at; }
    if (near !== this.lastNearText) { this.lastNearText = near; els.near.textContent = near; }
  }

  // ---- cursor and tooltip ----

  private lastPointer = { x: 0, y: 0 };

  private canvasPoint(e: MouseEvent): { x: number; y: number } {
    const view = this.view!;
    const r = view.canvas.getBoundingClientRect();
    const vp = view.getContext().vp;
    const kx = r.width > 0 ? vp.w / r.width : 1;
    const ky = r.height > 0 ? vp.h / r.height : 1;
    return { x: (e.clientX - r.left) * kx, y: (e.clientY - r.top) * ky };
  }

  private onCanvasMove = (e: Event): void => {
    const view = this.view;
    const els = this.els;
    if (!view || !els) return;
    const p = this.canvasPoint(e as MouseEvent);
    this.lastPointer = p;
    const c = screenToCell(view.getContext(), view.getView(), p.x, p.y);
    els.cursor.textContent = mapCoordinateText(pixelToCoords(c.x, c.y));
    if (els.tip.style.display !== 'none') { els.tip.style.left = `${p.x}px`; els.tip.style.top = `${p.y - 14}px`; }
  };

  private onCanvasLeave = (): void => { if (this.els) this.els.cursor.textContent = '-'; };
  /** The pin cursor follows the host's answer, which can change at any time (the feature, a PSR grant): ask on entry. */
  private onCanvasEnter = (): void => { this.updateCanvasCursor(); };

  /** Grab (grabbing while dragging) when the map is zoomed in (above the minimum scale); else the pin cursor when wanted. */
  private updateCanvasCursor(): void {
    const view = this.view;
    if (!view) return;
    const { s } = view.getView();
    const zoomed = s > POPOUT_BANDS.sMin * (1 + 1e-6); // above the minimum zoom, as the panel's z > 1
    applyMapCursor(view.canvas, { zoomed, dragging: this.dragging, pin: !!this.deps.pinCursor?.(), base: 'grab' });
  }

  private showTip(text: string | null): void {
    const tip = this.els?.tip;
    if (!tip) return;
    if (text === null) { tip.style.display = 'none'; return; }
    tip.textContent = text;
    tip.style.display = 'block';
    tip.style.left = `${this.lastPointer.x}px`;
    tip.style.top = `${this.lastPointer.y - 14}px`;
  }

  // ---- move and resize ----

  private pointerScale(): { x: number; y: number } {
    const p = this.deps.pointerScale?.();
    return { x: p && p.x > 0 ? p.x : 1, y: p && p.y > 0 ? p.y : 1 };
  }

  /** Track a pointer drag on the document (capture), cleaned up at its end or on close. */
  private trackDrag(e: PointerEvent, onMove: (dx: number, dy: number) => void): void {
    this.dragCleanup?.();
    const doc = this.doc;
    const startX = e.clientX;
    const startY = e.clientY;
    const sc = this.pointerScale();
    const move = (ev: Event): void => {
      const m = ev as PointerEvent;
      onMove((m.clientX - startX) / sc.x, (m.clientY - startY) / sc.y);
    };
    const end = (): void => {
      doc.removeEventListener('pointermove', move, true);
      doc.removeEventListener('pointerup', end, true);
      doc.removeEventListener('pointercancel', end, true);
      this.dragCleanup = null;
      this.save();
    };
    doc.addEventListener('pointermove', move, true);
    doc.addEventListener('pointerup', end, true);
    doc.addEventListener('pointercancel', end, true);
    this.dragCleanup = end;
    e.preventDefault();
  }

  private beginMove(e: PointerEvent): void {
    if (!this.root || (e.button !== undefined && e.button !== 0)) return;
    const start = { ...this.geo! };
    this.trackDrag(e, (dx, dy) => {
      const s = this.deps.screen();
      const p = clampWindowPosition(start.x + dx, start.y + dy, start.w, start.h, s.w, s.h);
      this.geo = { ...start, x: p.x, y: p.y };
      this.layout();
    });
  }

  private beginResize(e: PointerEvent): void {
    if (!this.root || (e.button !== undefined && e.button !== 0)) return;
    const start = { ...this.geo! };
    this.trackDrag(e, (dx, dy) => {
      const s = this.deps.screen();
      this.geo = resizeFromBottomRight(start, dx, dy, s.w, s.h);
      this.layout();
    });
  }
}
