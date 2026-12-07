/**
 * DreamWeave world map canvas viewport, shared by the Map panel (mode 'panel') and the pop-out World Map window
 * (mode 'popout'). All view math (zoom, pan, follow, hit tests, marker layout, image placement) is
 * mapViewModel.ts; this class only owns the canvas, the input handlers and the drawing.
 *
 * It draws ONLY when something changed, at most once per animation frame: every change calls markDirty(), which
 * books one frame. An idle map costs nothing.
 *
 * Heading convention for setPlayerPose: radians clockwise from north (0 = up the screen), as a compass. The
 * caller converts from the game's heading.
 */
import type { LandscapeMarker } from '../../ui/maps/landscapeMapModel.ts';
import { wheelNotches } from '../../ui/wheelScroll.ts';
import {
  POPOUT_BANDS, PANEL_BANDS, cellToScreen, centerOn as vmCenterOn, clampView, follow, hitTestMarker, imageLevel, imageSourceRect,
  initialView, isPixelated, layoutMarkers, mapMarkers, markerVisible, panBy, rescalePanel, screenToGid, toggleLock, zoomAt,
  type Cell, type MapMarker, type MapView as MapViewState, type ScreenMarker, type ViewContext,
} from './mapViewModel.ts';
import type { WorldMapImageStore } from './worldMapImage.ts';

/** A drag starts once the pointer is more than this far (px) from where it went down. */
export const DRAG_START_PX = 3;
/** A click this soon after a drag ended is the drag's own and is swallowed. */
const CLICK_SUPPRESS_MS = 400;
/** The house icon (16 px) answers a hover within this distance of its centre. */
export const HOUSE_HOVER_PX = 8;
/** A world pin answers a hover within this distance of its drawn centre, and wins over the house and the markers beside it. */
export const PIN_HOVER_PX = 8;
/** A pin's drawn radius (px). */
const PIN_RADIUS_PX = 5;
const POSE_MIN_PX = 0.5;
const POSE_MIN_RAD = Math.PI / 180;

const INK = '#2a1c08';
const HALO = '#f6e9c6';
const COLOR = { outpost: '#e58a3a', lifestone: '#7fd0ff', portal: '#b77cf0', player: '#ffffff' };

export interface MapViewDeps {
  store: WorldMapImageStore;
  /** The era table's markers (Town, Outpost, Lifestone and Portal are drawn; other types are ignored). */
  markers: readonly LandscapeMarker[];
  /** An icon by portal.dat id (the house icon); null while not available. */
  image?: (id: number) => CanvasImageSource | null;
  /**
   * The house icon's hover text ("Your House"). With it, hovering within HOUSE_HOVER_PX of the DRAWN house icon reports
   * this text through onHover, and it wins over a marker beside it. Without it the house has no tooltip.
   */
  houseLabel?: () => string;
  makeCanvas?: () => HTMLCanvasElement;
  now?: () => number;
  raf?: (cb: () => void) => number;
  caf?: (id: number) => void;
  dpr?: number;
}

export interface MapHouse { cell: Cell; iconId: number }

/** A world pin on the map: its cell centre (view cells), slot colour and label (the hover text). */
/** `kind` absent or `pin`: a round player pin. `quest`: the quest pin's diamond. `quest-x`: an unreachable quest target's X. */
/**
 * Nav-to route marks (nav/navMapPins.ts) ride the same list: `nav` a small hollow circle at a waypoint, `nav-walk` a dashed line and `nav-jump`
 * a dotted arc from `cell` to `to`. They are never hovered.
 */
export interface MapPin { cell: Cell; color: string; label: string; kind?: 'pin' | 'quest' | 'quest-x' | 'nav' | 'nav-walk' | 'nav-jump'; to?: Cell }

export interface MapViewCallbacks {
  onHover?: (text: string | null) => void;
  /** A click (never a drag's end). `at` is the click's position in client px, for anchoring a popover. */
  onClickCell?: (gid: number | null, at: { clientX: number; clientY: number }) => void;
  onViewChange?: (view: MapViewState) => void;
  /** A drag (a press moved past DRAG_START_PX) started or ended: the host shows grabbing while it lasts. */
  onDragChange?: (dragging: boolean) => void;
}

// ---- sprites, built once ----

/** The town keep icon (16x16 viewBox), from the owner-approved mockup. */
export const TOWN_SPRITE_PATHS = {
  body: 'M2.5 15V6H4V3.5h2V6h1.2V3.5h1.6V6H10V3.5h2V6h1.5V15Z',
  door: 'M6.6 15v-3a1.4 1.4 0 0 1 2.8 0v3Z',
  pennant: 'M8 3.5V0.6l3 1.2-3 1.2',
} as const;

interface Sprites { body: Path2D; door: Path2D; pennant: Path2D }
let sprites: Sprites | null | undefined;
function getSprites(): Sprites | null {
  if (sprites !== undefined) return sprites;
  sprites = typeof Path2D === 'undefined' ? null : {
    body: new Path2D(TOWN_SPRITE_PATHS.body),
    door: new Path2D(TOWN_SPRITE_PATHS.door),
    pennant: new Path2D(TOWN_SPRITE_PATHS.pennant),
  };
  return sprites;
}

export function tooltipText(m: MapMarker): string {
  return m.kind === 'Town' ? m.name : `${m.name} (${m.kind})`;
}

const sameView = (a: MapViewState, b: MapViewState): boolean => a.cx === b.cx && a.cy === b.cy && a.s === b.s && a.locked === b.locked;

export class MapView {
  readonly canvas: HTMLCanvasElement;
  callbacks: MapViewCallbacks = {};
  private readonly fonts = new Map<number, string>();

  private ctx: ViewContext;
  private view: MapViewState;
  private markers: MapMarker[];
  private readonly deps: MapViewDeps;
  private dpr: number;
  private active = true;
  private readonly nowFn: () => number;
  private readonly rafFn: (cb: () => void) => number;
  private readonly cafFn: (id: number) => void;
  private g: CanvasRenderingContext2D | null = null;

  private dirty = false;
  private rafId: number | null = null;
  private draws = 0;
  private disposed = false;
  private layout: ScreenMarker[] | null = null;
  private hoverText: string | null = null;
  private hoverIsHouse = false;
  private hoverIsPin = false;

  private pose: { x: number; y: number; heading: number; outside: boolean } | null = null;
  private house: MapHouse | null = null;
  private pins: readonly MapPin[] = [];

  private down: { id: number; x: number; y: number; lastX: number; lastY: number } | null = null;
  private dragging = false;
  private lastDragEnd = -Infinity;

  private readonly listeners: Array<{ type: string; fn: (e: Event) => void; opts: AddEventListenerOptions | boolean | undefined }> = [];
  private readonly unsubStore: () => void;

  constructor(ctx: ViewContext, deps: MapViewDeps) {
    this.ctx = ctx;
    this.deps = deps;
    this.markers = mapMarkers(deps.markers);
    this.view = initialView(ctx);
    this.dpr = this.readDpr();
    this.nowFn = deps.now ?? (() => performance.now());
    this.rafFn = deps.raf ?? ((cb) => requestAnimationFrame(() => cb()));
    this.cafFn = deps.caf ?? ((id) => cancelAnimationFrame(id));
    this.canvas = (deps.makeCanvas ?? (() => document.createElement('canvas')))();
    this.applyBacking();

    this.listen('wheel', this.onWheel as (e: Event) => void, { passive: false });
    this.listen('pointerdown', this.onPointerDown as (e: Event) => void);
    this.listen('pointermove', this.onPointerMove as (e: Event) => void);
    this.listen('pointerup', this.onPointerUp as (e: Event) => void);
    this.listen('pointercancel', this.onPointerCancel as (e: Event) => void);
    this.listen('pointerleave', this.onPointerLeave as (e: Event) => void);
    this.listen('click', this.onClick as (e: Event) => void);

    deps.store.acquire();
    this.unsubStore = deps.store.onChange(() => this.markDirty());
    this.markDirty();
  }

  // ---- public API ----

  get drawCount(): number { return this.draws; }
  getView(): MapViewState { return this.view; }
  getContext(): ViewContext { return this.ctx; }

  /**
   * An inactive view (a hidden panel, a closed pop-out) books no frames and does not need the full image, so
   * the store can release it. Active again, it redraws.
   */
  setActive(active: boolean): void {
    if (this.disposed || active === this.active) return;
    this.active = active;
    if (active) this.markDirty();
    else this.deps.store.setNeedsFull(this, false);
  }

  zoomIn(): void { if (this.disposed) return; this.applyView(zoomAt(this.ctx, this.view, this.buttonFactor())); }
  zoomOut(): void { if (this.disposed) return; this.applyView(zoomAt(this.ctx, this.view, 1 / this.buttonFactor())); }

  /** Lock follow on (centred on the player) or off. Locking needs an outdoor pose. */
  toggleLock(): void {
    if (this.disposed) return;
    if (!this.view.locked && !(this.pose && this.pose.outside)) return;
    this.applyView(toggleLock(this.ctx, this.view, this.pose ?? { x: this.view.cx, y: this.view.cy }));
  }

  /** Centre on a cell (a search hit); releases the lock. */
  centerOn(cell: Cell, minS?: number): void { if (this.disposed) return; this.applyView(vmCenterOn(this.ctx, this.view, cell, minS)); }

  /** Set the view (restoring a saved one), clamped. Does not fire onViewChange. */
  setView(v: MapViewState): void {
    if (this.disposed) return;
    this.view = clampView(this.ctx, v, this.view);
    this.invalidate();
  }

  /**
   * The viewport changed size. The panel keeps its z through rescalePanel (its drawn map width is the new width,
   * unless `mapW` says otherwise).
   */
  resize(w: number, h: number, mapW?: number): void {
    if (this.disposed) return;
    this.dpr = this.readDpr();
    const old = this.ctx;
    this.ctx = old.mode === 'panel' ? { mode: 'panel', vp: { w, h }, mapW: mapW ?? w } : { mode: 'popout', vp: { w, h } };
    if (old.mode === 'panel') this.view = rescalePanel(old.mapW, this.ctx, this.view);
    else this.view = clampView(this.ctx, this.view, this.view);
    this.applyBacking();
    this.notifyView();
    this.invalidate();
  }

  setMarkers(markers: readonly LandscapeMarker[]): void {
    if (this.disposed) return;
    this.markers = mapMarkers(markers);
    this.invalidate();
  }

  setHouse(house: MapHouse | null): void {
    if (this.disposed) return;
    this.house = house;
    if (!house && this.hoverIsHouse) this.setHover(null);
    this.markDirty();
  }

  /**
   * The world pins, drawn after the markers and the house. They stay out of setMarkers, so the zoom bands never hide
   * them. The caller passes a new list only when the pin store changed.
   */
  setPins(pins: readonly MapPin[]): void {
    if (this.disposed) return;
    this.pins = pins;
    if (this.hoverIsPin) this.setHover(null);
    this.markDirty();
  }

  /**
   * The player's pose in cell space. Marks the map dirty only when the marker moved at least 0.5 screen px,
   * turned at least 1 degree, or `outside` changed; smaller jitter is dropped without drifting (it is compared
   * with the last ACCEPTED pose). Indoors there is no marker and follow is suspended.
   */
  setPlayerPose(cellX: number, cellY: number, headingRad: number, outside: boolean): void {
    if (this.disposed || !Number.isFinite(cellX) || !Number.isFinite(cellY) || !Number.isFinite(headingRad)) return;
    const p = this.pose;
    if (p && p.outside === outside) {
      const movedPx = Math.hypot(cellX - p.x, cellY - p.y) * this.view.s;
      const turned = Math.abs(((headingRad - p.heading + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
      if (movedPx < POSE_MIN_PX && turned < POSE_MIN_RAD) return;
    }
    this.pose = { x: cellX, y: cellY, heading: headingRad, outside };
    if (outside) {
      const next = follow(this.ctx, this.view, { x: cellX, y: cellY });
      if (!sameView(next, this.view)) { this.view = next; this.layout = null; this.notifyView(); }
    }
    this.markDirty();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const l of this.listeners) this.canvas.removeEventListener(l.type, l.fn, l.opts);
    this.listeners.length = 0;
    // A drag in progress ends with the view: the host must not keep showing grabbing.
    if (this.dragging) { this.dragging = false; this.callbacks.onDragChange?.(false); }
    if (this.rafId !== null) { this.cafFn(this.rafId); this.rafId = null; }
    this.unsubStore();
    this.callbacks = {};
    this.deps.store.setNeedsFull(this, false);
    this.deps.store.release();
  }

  // ---- internals ----

  private readDpr(): number {
    const d = this.deps.dpr;
    return d && d > 0 ? d : (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  }

  private buttonFactor(): number {
    return this.ctx.mode === 'panel' ? PANEL_BANDS.buttonFactor : POPOUT_BANDS.buttonFactor;
  }

  private listen(type: string, fn: (e: Event) => void, opts?: AddEventListenerOptions): void {
    this.canvas.addEventListener(type, fn, opts);
    this.listeners.push({ type, fn, opts });
  }

  private applyBacking(): void {
    const { w, h } = this.ctx.vp;
    this.canvas.width = Math.max(1, Math.round(w * this.dpr));
    this.canvas.height = Math.max(1, Math.round(h * this.dpr));
    if (this.canvas.style) { this.canvas.style.width = `${w}px`; this.canvas.style.height = `${h}px`; }
  }

  private notifyView(): void { this.callbacks.onViewChange?.(this.view); }

  private applyView(next: MapViewState): void {
    if (sameView(next, this.view)) return;
    this.view = next;
    this.setHover(null);
    this.invalidate();
    this.notifyView();
  }

  private invalidate(): void { this.layout = null; this.markDirty(); }

  private markDirty(): void {
    if (this.disposed) return;
    this.dirty = true;
    if (!this.active) return;
    if (this.rafId !== null) return;
    this.rafId = this.rafFn(() => this.frame());
  }

  private frame(): void {
    this.rafId = null;
    if (this.disposed || !this.active || !this.dirty) return;
    this.dirty = false;
    this.draw();
  }

  private getLayout(): ScreenMarker[] {
    return this.layout ??= layoutMarkers(this.ctx, this.view, this.markers);
  }

  private local(e: MouseEvent): { x: number; y: number } {
    // CSS px in the viewport's own space: a canvas laid out scaled (a zoomed or transformed host) maps back.
    const r = this.canvas.getBoundingClientRect();
    const kx = r.width > 0 ? this.ctx.vp.w / r.width : 1;
    const ky = r.height > 0 ? this.ctx.vp.h / r.height : 1;
    return { x: (e.clientX - r.left) * kx, y: (e.clientY - r.top) * ky };
  }

  // ---- input ----

  private onWheel = (e: WheelEvent): void => {
    // Consumed: the wheel over the map zooms the map, never the game camera.
    e.preventDefault();
    e.stopPropagation();
    const notches = wheelNotches(e);
    if (notches === 0) return;
    const wf = this.ctx.mode === 'panel' ? PANEL_BANDS.wheelFactor : POPOUT_BANDS.wheelFactor;
    const p = this.local(e);
    this.applyView(zoomAt(this.ctx, this.view, wf ** -notches, p.x, p.y));
  };

  private onPointerDown = (e: PointerEvent): void => {
    if (e.button !== undefined && e.button !== 0) return;
    const p = this.local(e);
    this.down = { id: e.pointerId, x: p.x, y: p.y, lastX: p.x, lastY: p.y };
    this.dragging = false;
    try { this.canvas.setPointerCapture?.(e.pointerId); } catch { /* not capturable: drags still work inside the canvas */ }
  };

  private onPointerMove = (e: PointerEvent): void => {
    const p = this.local(e);
    const d = this.down;
    if (!d) { this.hover(p.x, p.y); return; }
    if (!this.dragging) {
      if (Math.hypot(p.x - d.x, p.y - d.y) <= DRAG_START_PX) return;
      this.dragging = true;
      this.setHover(null);
      this.callbacks.onDragChange?.(true);
    }
    this.applyView(panBy(this.ctx, this.view, p.x - d.lastX, p.y - d.lastY));
    d.lastX = p.x;
    d.lastY = p.y;
  };

  private endPress(): void {
    const wasDragging = this.dragging;
    if (wasDragging) this.lastDragEnd = this.nowFn();
    this.dragging = false;
    if (this.down) {
      try { this.canvas.releasePointerCapture?.(this.down.id); } catch { /* already released */ }
    }
    this.down = null;
    if (wasDragging) this.callbacks.onDragChange?.(false);
  }

  private onPointerUp = (): void => { this.endPress(); };
  private onPointerCancel = (): void => { this.endPress(); };
  private onPointerLeave = (): void => { if (!this.down) this.setHover(null); };

  private onClick = (e: MouseEvent): void => {
    if (this.nowFn() - this.lastDragEnd < CLICK_SUPPRESS_MS) { this.lastDragEnd = -Infinity; return; }
    const p = this.local(e);
    this.callbacks.onClickCell?.(screenToGid(this.ctx, this.view, p.x, p.y), { clientX: e.clientX, clientY: e.clientY });
  };

  private hover(x: number, y: number): void {
    const pin = this.pinAt(x, y);
    if (pin) {
      this.hoverIsHouse = false;
      this.hoverIsPin = true;
      this.setHover(pin.label);
      return;
    }
    const h = this.deps.houseLabel ? this.houseDrawn() : null;
    if (h && Math.hypot(x - h.x, y - h.y) <= HOUSE_HOVER_PX) {
      this.hoverIsHouse = true;
      this.setHover(this.deps.houseLabel!());
      return;
    }
    this.hoverIsHouse = false;
    this.hoverIsPin = false;
    const hit = hitTestMarker(this.getLayout(), x, y, 8);
    this.setHover(hit ? tooltipText(hit.marker) : null);
  }

  private setHover(text: string | null): void {
    if (text === null) { this.hoverIsHouse = false; this.hoverIsPin = false; }
    if (text === this.hoverText) return;
    this.hoverText = text;
    this.callbacks.onHover?.(text);
  }

  // ---- drawing ----

  private draw(): void {
    const g = this.g ??= this.canvas.getContext('2d');
    if (!g) return;
    this.draws++;
    const { ctx, view } = this;
    const { w, h } = ctx.vp;
    const store = this.deps.store;

    store.setNeedsFull(this, imageLevel(view.s, this.dpr) === 'full');

    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.clearRect(0, 0, w, h);

    const bm = store.bitmapFor(imageLevel(view.s, this.dpr));
    if (bm) {
      const q = imageSourceRect(ctx, view, bm.width);
      if (q) {
        g.imageSmoothingEnabled = !(ctx.mode === 'popout' && isPixelated(view.s));
        g.drawImage(bm, q.sx, q.sy, q.sw, q.sh, q.dx, q.dy, q.dw, q.dh);
      }
    }

    const shown = this.getLayout();
    for (const sm of shown) this.drawMarker(g, sm);
    for (const sm of shown) if (sm.label) this.drawLabel(g, sm);
    this.drawHouse(g);
    this.drawPins(g);
    this.drawPlayer(g);
  }

  private drawMarker(g: CanvasRenderingContext2D, sm: ScreenMarker): void {
    const { x, y, size } = sm;
    switch (sm.marker.kind) {
      case 'Town': {
        const sp = getSprites();
        if (!sp) { g.fillStyle = '#f2cd5c'; g.fillRect(x - size / 2, y - size / 2, size, size); return; }
        g.save();
        g.translate(x - size / 2, y - size / 2);
        g.scale(size / 16, size / 16);
        g.fillStyle = '#f2cd5c'; g.strokeStyle = INK; g.lineWidth = 1.3;
        g.fill(sp.body); g.stroke(sp.body);
        g.fillStyle = INK;
        g.fill(sp.door);
        g.fillStyle = '#b8322a'; g.lineWidth = 0.6;
        g.fill(sp.pennant); g.stroke(sp.pennant);
        g.restore();
        return;
      }
      case 'Outpost':
        g.beginPath(); g.arc(x, y, size / 2, 0, Math.PI * 2);
        g.fillStyle = COLOR.outpost; g.fill();
        g.lineWidth = 1; g.strokeStyle = INK; g.stroke();
        return;
      case 'Lifestone': {
        const r = size / 2;
        g.beginPath(); g.moveTo(x, y - r); g.lineTo(x + r, y); g.lineTo(x, y + r); g.lineTo(x - r, y); g.closePath();
        g.fillStyle = COLOR.lifestone; g.fill();
        g.lineWidth = 1; g.strokeStyle = INK; g.stroke();
        return;
      }
      case 'Portal':
        g.beginPath(); g.arc(x, y, size / 2 - 1, 0, Math.PI * 2);
        g.lineWidth = 2; g.strokeStyle = COLOR.portal; g.stroke();
        return;
    }
  }

  private drawLabel(g: CanvasRenderingContext2D, sm: ScreenMarker): void {
    const l = sm.label!;
    let font = this.fonts.get(l.size);
    if (font === undefined) { font = `${l.size}px sans-serif`; this.fonts.set(l.size, font); }
    g.font = font;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.lineJoin = 'round';
    g.lineWidth = 3;
    g.strokeStyle = HALO;
    g.strokeText(sm.marker.name, l.x + l.w / 2, l.y + l.h / 2);
    g.fillStyle = INK;
    g.fillText(sm.marker.name, l.x + l.w / 2, l.y + l.h / 2);
  }

  /** The house icon as it is drawn now (its image and screen centre), or null where it is not drawn. */
  private houseDrawn(): { img: CanvasImageSource; x: number; y: number } | null {
    const hs = this.house;
    if (!hs || !this.deps.image || !markerVisible(this.ctx, this.view.s, 'Outpost')) return null;
    const img = this.deps.image(hs.iconId);
    if (!img) return null;
    const p = cellToScreen(this.ctx, this.view, hs.cell.x, hs.cell.y);
    if (p.x < -16 || p.y < -16 || p.x > this.ctx.vp.w + 16 || p.y > this.ctx.vp.h + 16) return null;
    return { img, x: p.x, y: p.y };
  }

  private drawHouse(g: CanvasRenderingContext2D): void {
    const h = this.houseDrawn();
    if (h) g.drawImage(h.img, h.x - 8, h.y - 8, 16, 16);
  }

  /** The topmost pin within PIN_HOVER_PX of a screen point (a later pin is drawn over an earlier one). */
  private pinAt(x: number, y: number): MapPin | null {
    for (let i = this.pins.length - 1; i >= 0; i--) {
      const pin = this.pins[i]!;
      if (pin.kind === 'nav' || pin.kind === 'nav-walk' || pin.kind === 'nav-jump') continue;
      const p = cellToScreen(this.ctx, this.view, pin.cell.x, pin.cell.y);
      if (Math.hypot(x - p.x, y - p.y) <= PIN_HOVER_PX) return pin;
    }
    return null;
  }

  /** The Nav-to route under the pins: dashed walking legs, dotted jump arcs, hollow circles at the waypoints. */
  private drawNavRoute(g: CanvasRenderingContext2D): void {
    for (const pin of this.pins) {
      const k = pin.kind;
      if (k !== 'nav' && k !== 'nav-walk' && k !== 'nav-jump') continue;
      const a = cellToScreen(this.ctx, this.view, pin.cell.x, pin.cell.y);
      if (k === 'nav') {
        if (a.x < -PIN_RADIUS_PX || a.y < -PIN_RADIUS_PX || a.x > this.ctx.vp.w + PIN_RADIUS_PX || a.y > this.ctx.vp.h + PIN_RADIUS_PX) continue;
        g.beginPath(); g.arc(a.x, a.y, PIN_RADIUS_PX, 0, Math.PI * 2);
        g.lineWidth = 3; g.strokeStyle = INK; g.stroke();
        g.lineWidth = 1.6; g.strokeStyle = pin.color; g.stroke();
        continue;
      }
      if (!pin.to) continue;
      const b = cellToScreen(this.ctx, this.view, pin.to.x, pin.to.y);
      g.beginPath(); g.moveTo(a.x, a.y);
      if (k === 'nav-jump') {
        // A shallow arc: the control point sits a quarter of the span off the midpoint.
        g.quadraticCurveTo((a.x + b.x) / 2 + (a.y - b.y) / 4, (a.y + b.y) / 2 + (b.x - a.x) / 4, b.x, b.y);
      } else g.lineTo(b.x, b.y);
      g.lineCap = 'round';
      g.setLineDash(k === 'nav-jump' ? [2, 4] : [6, 4]);
      g.lineWidth = 3; g.strokeStyle = INK; g.globalAlpha = 0.5; g.stroke();
      g.globalAlpha = 1; g.lineWidth = 1.5; g.strokeStyle = pin.color; g.stroke();
      g.setLineDash([]);
    }
  }

  private drawPins(g: CanvasRenderingContext2D): void {
    this.drawNavRoute(g);
    for (const pin of this.pins) {
      if (pin.kind === 'nav' || pin.kind === 'nav-walk' || pin.kind === 'nav-jump') continue;
      const p = cellToScreen(this.ctx, this.view, pin.cell.x, pin.cell.y);
      if (p.x < -PIN_RADIUS_PX || p.y < -PIN_RADIUS_PX || p.x > this.ctx.vp.w + PIN_RADIUS_PX || p.y > this.ctx.vp.h + PIN_RADIUS_PX) continue;
      if (pin.kind === 'quest') {
        const r = PIN_RADIUS_PX + 1;
        g.beginPath(); g.moveTo(p.x, p.y - r); g.lineTo(p.x + r, p.y); g.lineTo(p.x, p.y + r); g.lineTo(p.x - r, p.y); g.closePath();
        g.fillStyle = pin.color; g.fill();
        g.lineWidth = 1.5; g.lineJoin = 'round'; g.strokeStyle = INK; g.stroke();
      } else if (pin.kind === 'quest-x') {
        const r = PIN_RADIUS_PX;
        g.beginPath(); g.moveTo(p.x - r, p.y - r); g.lineTo(p.x + r, p.y + r); g.moveTo(p.x + r, p.y - r); g.lineTo(p.x - r, p.y + r);
        g.lineCap = 'round';
        g.lineWidth = 4.5; g.strokeStyle = INK; g.stroke();
        g.lineWidth = 2.5; g.strokeStyle = pin.color; g.stroke();
      } else {
        g.beginPath(); g.arc(p.x, p.y, PIN_RADIUS_PX, 0, Math.PI * 2);
        g.fillStyle = pin.color; g.fill();
        g.lineWidth = 1.5; g.strokeStyle = INK; g.stroke();
      }
    }
  }

  private drawPlayer(g: CanvasRenderingContext2D): void {
    const pl = this.pose;
    if (!pl || !pl.outside) return;
    const p = cellToScreen(this.ctx, this.view, pl.x, pl.y);
    if (p.x < -12 || p.y < -12 || p.x > this.ctx.vp.w + 12 || p.y > this.ctx.vp.h + 12) return;
    if (this.ctx.mode === 'panel') {
      g.beginPath(); g.arc(p.x, p.y, 5, 0, Math.PI * 2);
      g.lineWidth = 2.5; g.strokeStyle = INK; g.stroke();
      g.lineWidth = 1.5; g.strokeStyle = COLOR.player; g.stroke();
      return;
    }
    g.save();
    g.translate(p.x, p.y);
    g.rotate(pl.heading);
    g.beginPath(); g.moveTo(0, -8); g.lineTo(5.5, 6); g.lineTo(0, 3); g.lineTo(-5.5, 6); g.closePath();
    g.fillStyle = COLOR.player; g.fill();
    g.lineWidth = 1.5; g.lineJoin = 'round'; g.strokeStyle = INK; g.stroke();
    g.restore();
  }
}
