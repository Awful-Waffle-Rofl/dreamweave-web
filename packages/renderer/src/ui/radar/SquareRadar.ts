/**
 * The square radar window (end-of-retail era): a resizable, zoomable, player-facing square that
 * replaces the 120 px DAT disc. It owns its DOM (frame, canvas, coordinate strip, padlock, move
 * icon, resize grip), its zoom (persisted) and the per-frame draw; GameUI feeds it a frame.
 *
 * Performance: draw() runs every frame and allocates nothing in steady state (the first frame, a
 * size or devicePixelRatio change, and a colour/shape not seen before build their sprites and
 * canvas). Blips are projected with RadarView's allocation-free projectBlipRotatedInto (cos/sin
 * hoisted once per frame), dots and compass letters are cached sprites (one drawImage each),
 * the hit list is a reused array of reused records, the dungeon view is one reused object, and
 * the canvas backing store is reallocated only when the window size or devicePixelRatio changes.
 * Everything is drawn in device pixels with an identity transform, so dots stay a fixed screen
 * size at every zoom (they scale with devicePixelRatio only).
 */
import {
  PIN_OUTLINE_RADIUS, PIN_PING, pinPingAlpha, pinPingEnabled, pinPingPhase, pinPingScale,
  RadarBlipShape, RADAR_BLIP_HOVER_DIST_SQ, RADAR_PLAYER_MARKER_CSS, type RadarDot,
} from '../RadarBlips.js';
import { clampWindowPosition, type FloatyWindowState } from '../FloatyWindowModel.js';
import { wheelNotches } from '../wheelScroll.js';
import { ART_PIXEL } from '../../dreamweave/ui/art/artRendering.js';
import { RadarSprites } from './RadarSprites.js';
import { watchDragAbort, type SnapDrag } from '../../dreamweave/ui/snap/snapDrag.js';
import type { DragHold } from '../../dreamweave/ui/snap/dragHold.js';
import type { Rect } from '../../dreamweave/ui/snap/snapModel.js';
import type { DungeonRadarLayer, DungeonRadarView } from './DungeonRadarLayer.js';
import {
  RADAR_SIZE_DEFAULT, RADAR_SIZE_MAX, RADAR_SIZE_MIN, RADAR_ZOOM_DEFAULT, RADAR_ZOOM_MAX, RADAR_ZOOM_MIN, RADAR_ZOOM_REF_SIZE,
  compassEdgeInto, projectBlipRotatedInto, resizeFromBottomLeft, zoomAfterNotches,
} from './RadarView.js';

/** localStorage key of the persisted view radius (the scope, when given, is appended like the floaty-geometry key). */
export const RADAR_ZOOM_STORAGE_KEY = 'dw.radar.viewRadius';

/** Height of the coordinate strip, design px (as the retail strip). It overlays the square's bottom edge. */
export const RADAR_STRIP_HEIGHT = 18;

/** Frame width, design px: the floaty windows' 5 px border (gmFloatyPanelUI, layout 0x2100006e). */
export const RADAR_FRAME_WIDTH = 5;

/**
 * The floaty frame's edge rows, outermost first, as the retail textures paint them (a transparent first row is
 * skipped by the frame's inset). Unlocked: the interactive Dragbar/Resizebar edge (0x0600612a-d), a double bar.
 * Locked: the plain locked art (0x060074bf-c2), a single bar.
 */
export const FRAME_ROWS_UNLOCKED = ['#907854', '#67553b', '#907854', '#000000'] as const;
export const FRAME_ROWS_LOCKED = ['#67553b', '#907854', '#000000'] as const;
/** The unlocked frame's corner knob (0x06006129): face, highlight, shade. */
export const KNOB_FACE = '#a38455';
export const KNOB_LIGHT = '#b2956a';
export const KNOB_SHADE = '#231e17';

/** The strip's top above the square's bottom edge: clear of the frame and of a compass letter on the bottom edge. */
export const RADAR_STRIP_TOP_FROM_BOTTOM = RADAR_FRAME_WIDTH + 14 + 14;

/** Device px per retail blip pixel, per devicePixelRatio (rounded, >= 1): 2 at dpr 1, 3 at dpr 2. */
export const RADAR_BLIP_SCALE = 1.5;
const HOVER_STROKE = '#ffffff';
const LABEL_FILL = '#f2e6b3';
const LABEL_FONT_PX = 11;

export const FRAME_BORDER = '#8a7235';
export const FRAME_FILL = 'rgba(10,16,24,0.88)';
const FOV_STROKE = 'rgba(232,217,160,0.28)';
const RING_STROKE = 'rgba(127,214,255,0.55)'; // #7fd6ff at 0.55
/** Half the field-of-view wedge's opening, radians (the lines always point up). */
const FOV_HALF_ANGLE = Math.PI / 6;
export const GRIP_SIZE = 16;
export const CORNERS = ['tl', 'tr', 'bl', 'br'] as const;

export function frameShadow(rows: readonly string[]): string {
  return rows.map((c, i) => `inset 0 0 0 ${i + 1}px ${c}`).join(', ');
}
const LETTER_BOX = 14; // CSS px; also twice the compass inset
const LETTERS = ['N', 'E', 'S', 'W'] as const;
// Compass directions as (east, south) unit vectors, in LETTERS order.
const LETTER_EAST = [0, 1, 0, -1] as const;
const LETTER_SOUTH = [-1, 0, 1, 0] as const;

export interface SquareRadarFrame {
  dots: readonly RadarDot[];
  /** Compass radians, 0 = north, clockwise (radarHeadingRadians). */
  headingRad: number;
  selectedGuid: number;
  /** Weapon range ring radius, metres. */
  ringMeters: number;
  /** The dungeon map under the dots, with the player's landblock-local position; null outdoors. */
  dungeon: { layer: DungeonRadarLayer; px: number; py: number; pz: number } | null;
  /** The coordinate strip's text; null hides the strip. */
  coordsText: string | null;
}

export interface SquareRadarDeps {
  storage: Storage;
  /** Account scope appended to the zoom key (same scope as the floaty-window geometry). */
  scope?: string;
  loadGeometry(): FloatyWindowState;
  saveGeometry(s: FloatyWindowState): void;
  isLocked(): boolean;
  toggleLock(): void;
  onSelect(guid: number): void;
  /** The blip under the pointer changed: its name, or null for none. */
  onHover(name: string | null, clientX: number, clientY: number): void;
  /** Builds the sprite canvases (default: document.createElement('canvas')). */
  makeCanvas?: (w: number, h: number) => HTMLCanvasElement;
  /** The HUD's logical screen size in design px (default: the window's inner size). */
  screen?: () => { w: number; h: number };
  /** Client px per design px on each axis (the HUD downscales on small windows); default 1. */
  pointerScale?: () => { x: number; y: number };
  /** Paints the strip's text on its canvas (GameUI passes the AC bitmap font); default: monospace fillText. */
  renderCoords?: (canvas: HTMLCanvasElement, text: string) => void;
  /**
   * Window snapping: starts the hook bookkeeping for one move drag (null: snapping is off, the drag is unchanged).
   * The drag then reports each placement (`move`, with the Alt state) and ends with `end` (the window moved) or
   * `cancel` (blur, pointer cancel, the radar disposed), which gives the radar its snapped rect or puts it back.
   */
  snapDrag?: () => SnapDrag | null;
  /** A move or resize drag begins: layout settles wait for it (dragHold.ts). Call `end` after the persist. */
  holdDrag?: (element: () => Element | null, abort: () => void) => DragHold | null;
  /** Window snapping: a resize placed the radar at `r` (design px); returns the rect to use (the snapped position), or null when snapping is off. */
  onResize?: (r: Rect) => Rect | null;
  /** Window snapping: a move drag was abandoned and the radar put back; the owner re-places it on the current screen. */
  onDragAborted?: () => void;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

interface Hit { x: number; y: number; guid: number; name: string; /** Half the sprite's width in retail px (3.5 for the 7 px sprites, more for a pin). */ half: number }

/** Draw mode for a dot: `visible` = projects inside the square and clear of the frame band. Only edge dots escape the cull. */
export function shouldDrawBlip(edge: boolean, visible: boolean): 'blip' | 'arrow' | 'cull' {
  return visible ? 'blip' : edge ? 'arrow' : 'cull';
}

/**
 * Where an off-radar dot's arrow sits: on the square inset by `inset` px, along the dot's bearing from the centre, with
 * `angle` the screen direction (radians, 0 = right, y down). False when the dot is on the player (no bearing).
 */
export function edgeArrowInto(
  out: { x: number; y: number; angle: number }, dx: number, dz: number,
  headingRad: number, half: number, inset: number,
): boolean {
  if (dx === 0 && dz === 0) return false;
  compassEdgeInto(out, dx, dz, headingRad, half, inset);
  out.angle = Math.atan2(out.y - half, out.x - half);
  return true;
}

export class SquareRadar {
  readonly root: HTMLDivElement;
  /** The window's root element (the snap layer measures and places it). */
  get element(): HTMLElement { return this.root; }
  readonly canvas: HTMLCanvasElement;
  readonly stripCanvas: HTMLCanvasElement;
  readonly lockButton: HTMLDivElement;
  readonly moveButton: HTMLDivElement;
  readonly grip: HTMLDivElement;
  readonly border: HTMLDivElement;
  private readonly knobs: HTMLDivElement[] = [];

  private readonly deps: SquareRadarDeps;
  private readonly zoomKey: string;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly sprites: RadarSprites;
  private readonly makeCanvas: (w: number, h: number) => HTMLCanvasElement;
  private zoom: number;
  private size: number;
  /** Window position, design px; left === null means anchored to the screen's right edge (top-right default). */
  private left: number | null = null;
  private top = 0;
  private stripShown = false;
  private lastStripText = '';
  private lastStripW = -1;
  private disposed = false;
  private dragCleanup: (() => void) | null = null;

  // Backing-store state: reallocated only when size or dpr differs.
  private backingSize = -1;
  private backingDpr = -1;
  // Compass letter sprites, rebuilt on dpr change.
  private letterSprites: (CanvasImageSource | null)[] = [null, null, null, null];
  private letterDpr = -1;
  private readonly dash: number[] = [0, 0];
  private dashDpr = -1;

  private readonly hits: Hit[] = [];
  private hoverGuid = 0;
  /** The pointer over the canvas in canvas CSS px (mouseInside false once it leaves); hover is re-picked every draw. */
  private mouseInside = false;
  private mouseX = 0;
  private mouseY = 0;
  private mouseClientX = 0;
  private mouseClientY = 0;
  // The hover label's font (per dpr) and measured width (per name), so a held hover allocates nothing per frame.
  private labelFont = '';
  private labelFontDpr = -1;
  private edgeArrowFont = '';
  private edgeArrowFontDpr = -1;
  private labelName: string | null = null;
  private labelWidth = 0;
  // Scratch results for projectBlipRotatedInto / compassEdgeInto, and the dungeon layer's view (reused every frame).
  private readonly proj = { x: 0, y: 0 };
  private readonly edge = { x: 0, y: 0 };
  private readonly dungeonView: DungeonRadarView = { px: 0, py: 0, pz: 0, headingRad: 0, ppm: 0, half: 0, dpr: 1 };

  constructor(host: HTMLElement, deps: SquareRadarDeps) {
    this.deps = deps;
    this.zoomKey = deps.scope ? `${RADAR_ZOOM_STORAGE_KEY}:${deps.scope}` : RADAR_ZOOM_STORAGE_KEY;
    this.makeCanvas = deps.makeCanvas ?? ((w, h) => {
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      return c;
    });
    this.sprites = new RadarSprites(this.makeCanvas);
    this.zoom = this.readZoom();
    const geo = deps.loadGeometry();
    this.size = typeof geo.w === 'number' && Number.isFinite(geo.w)
      ? clamp(Math.round(geo.w), RADAR_SIZE_MIN, RADAR_SIZE_MAX) : RADAR_SIZE_DEFAULT;

    const root = document.createElement('div');
    root.id = 'hud-radar';
    Object.assign(root.style, {
      position: 'absolute', zIndex: '11', pointerEvents: 'auto', boxSizing: 'border-box',
      background: FRAME_FILL,
    });
    this.root = root;

    const canvas = document.createElement('canvas');
    canvas.id = 'radar-canvas';
    Object.assign(canvas.style, { position: 'absolute', left: '0px', top: '0px' });
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    root.appendChild(canvas);

    const strip = document.createElement('canvas');
    strip.id = 'radar-coord';
    strip.height = RADAR_STRIP_HEIGHT;
    // Over the square's bottom edge, no backing bar; a dark outline keeps the text readable on the map.
    Object.assign(strip.style, {
      position: 'absolute', left: '0px', height: `${RADAR_STRIP_HEIGHT}px`, display: 'none',
      pointerEvents: 'none', zIndex: '11',
      filter: 'drop-shadow(1px 0 0 #000) drop-shadow(-1px 0 0 #000) drop-shadow(0 1px 0 #000) drop-shadow(0 -1px 0 #000)',
    });
    this.stripCanvas = strip;
    root.appendChild(strip);

    // The floaty frame drawn over the canvas edges (does not take part in layout): the double bar with corner
    // knobs while unlocked, the single bar while locked (setLocked swaps them, as gmFloatyPanelUI does).
    const border = document.createElement('div');
    border.id = 'radar-frame-border';
    Object.assign(border.style, {
      position: 'absolute', boxSizing: 'border-box', pointerEvents: 'none', zIndex: '11',
    });
    this.border = border;
    root.appendChild(border);
    for (const c of CORNERS) {
      const k = document.createElement('div');
      k.className = 'radar-frame-knob';
      Object.assign(k.style, {
        position: 'absolute', width: `${RADAR_FRAME_WIDTH}px`, height: `${RADAR_FRAME_WIDTH}px`,
        [c[0] === 't' ? 'top' : 'bottom']: '0px', [c[1] === 'l' ? 'left' : 'right']: '0px',
        background: KNOB_FACE, boxShadow: `inset 1px 1px 0 ${KNOB_LIGHT}, inset 0 -1px 0 ${KNOB_SHADE}`,
        pointerEvents: 'none', zIndex: '11',
      });
      this.knobs.push(k);
      root.appendChild(k);
    }

    const lock = document.createElement('div');
    lock.id = 'radar-lock-button';
    Object.assign(lock.style, {
      position: 'absolute', left: '6px', top: '6px', width: '27px', height: '27px',
      cursor: 'pointer', imageRendering: ART_PIXEL, zIndex: '12',
    });
    lock.addEventListener('click', (e) => { e.stopPropagation(); deps.toggleLock(); });
    this.lockButton = lock;
    root.appendChild(lock);

    const move = document.createElement('div');
    move.id = 'radar-drag-button';
    Object.assign(move.style, {
      position: 'absolute', right: '6px', top: '6px', width: '27px', height: '27px',
      cursor: 'move', imageRendering: ART_PIXEL, zIndex: '12', pointerEvents: 'auto',
    });
    move.addEventListener('mousedown', (e) => this.beginMove(e));
    this.moveButton = move;
    root.appendChild(move);

    const grip = document.createElement('div');
    grip.id = 'radar-resize-grip';
    Object.assign(grip.style, {
      position: 'absolute', left: '0px', bottom: '0px', width: `${GRIP_SIZE}px`, height: `${GRIP_SIZE}px`,
      cursor: 'nesw-resize', zIndex: '12', pointerEvents: 'auto',
      background: `linear-gradient(45deg, ${FRAME_BORDER} 0 12%, transparent 12% 26%, ${FRAME_BORDER} 26% 38%, `
        + `transparent 38% 52%, ${FRAME_BORDER} 52% 64%, transparent 64%)`,
    });
    grip.addEventListener('mousedown', (e) => this.beginResize(e));
    this.grip = grip;
    root.appendChild(grip);

    root.addEventListener('wheel', this.onWheel, { passive: false });
    canvas.addEventListener('mousemove', this.onMouseMove);
    canvas.addEventListener('mouseleave', this.onMouseLeave);
    canvas.addEventListener('mouseup', this.onMouseUp);
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    this.applyGeometry();
    this.setLocked(deps.isLocked());
    host.appendChild(root);
  }

  /**
   * The view radius: metres from the centre to the square's edge. The zoom fixes the map scale (it is the radius at
   * RADAR_ZOOM_REF_SIZE), so a resize changes the range shown, never the scale.
   */
  get viewRadius(): number { return this.zoom * this.size / RADAR_ZOOM_REF_SIZE; }

  /** Window side (the canvas's CSS px), design px. */
  get side(): number { return this.size; }

  /** The window's persisted height: the square (the coordinate strip overlays it). */
  private get windowHeight(): number { return this.size; }

  /** The window layout reset: the default side. applyGeometry keeps the current one when none is stored. */
  resetSize(): void {
    this.size = RADAR_SIZE_DEFAULT;
    this.layout();
  }

  /** Re-reads the persisted geometry (a PlayerModule restore) and re-applies it, clamped on screen. */
  applyGeometry(): void {
    const geo = this.deps.loadGeometry();
    if (typeof geo.w === 'number' && Number.isFinite(geo.w)) {
      this.size = clamp(Math.round(geo.w), RADAR_SIZE_MIN, RADAR_SIZE_MAX);
    }
    if (typeof geo.x === 'number' && typeof geo.y === 'number') {
      const s = this.screen();
      const p = clampWindowPosition(geo.x, geo.y, this.size, this.windowHeight, s.w, s.h);
      this.left = p.x;
      this.top = p.y;
    }
    this.layout();
  }

  setLocked(locked: boolean): void {
    this.moveButton.style.display = locked ? 'none' : '';
    this.grip.style.display = locked ? 'none' : '';
    // Locked art leaves its outer two rows transparent, the interactive edge only its outermost one.
    const inset = locked ? '2px' : '1px';
    Object.assign(this.border.style, { left: inset, top: inset, right: inset, bottom: inset });
    this.border.style.boxShadow = frameShadow(locked ? FRAME_ROWS_LOCKED : FRAME_ROWS_UNLOCKED);
    for (const k of this.knobs) k.style.display = locked ? 'none' : '';
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.dragCleanup?.();
    this.root.removeEventListener('wheel', this.onWheel);
    this.root.remove();
  }

  /** The guid of the blip under (mx, my) in canvas CSS px, from the last draw; 0 for none. */
  objectUnderMouse(mx: number, my: number): number {
    // The same pick as the hover: a labelled dot is the one a click selects; an unnamed dot only when none is in reach.
    return (this.pickAt(mx, my, true) ?? this.pickAt(mx, my, false))?.guid ?? 0;
  }

  /** The guid of the hovered (highlighted, labelled) blip; 0 for none. */
  get hoveredGuid(): number { return this.hoverGuid; }

  // ---- layout -----------------------------------------------------------------------------

  private screen(): { w: number; h: number } {
    return this.deps.screen ? this.deps.screen() : { w: window.innerWidth, h: window.innerHeight };
  }

  /** Writes size and position to the DOM. Called on size, position or strip changes only. */
  private layout(): void {
    const n = this.size;
    const st = this.root.style;
    st.width = `${n}px`;
    st.height = `${n}px`;
    if (this.left === null) { st.left = ''; st.right = '0px'; st.top = `${this.top}px`; }
    else { st.right = ''; st.left = `${this.left}px`; st.top = `${this.top}px`; }
    this.canvas.style.width = `${n}px`;
    this.canvas.style.height = `${n}px`;
    this.stripCanvas.style.top = `${n - RADAR_STRIP_TOP_FROM_BOTTOM}px`;
    this.stripCanvas.style.width = `${n}px`;
  }

  private persist(): void {
    const s = this.screen();
    const left = this.left ?? Math.max(0, s.w - this.size);
    this.deps.saveGeometry({ x: Math.round(left), y: Math.round(this.top), w: this.size, h: this.windowHeight });
  }

  private pointerScale(): { x: number; y: number } {
    const p = this.deps.pointerScale?.();
    return { x: p && p.x > 0 ? p.x : 1, y: p && p.y > 0 ? p.y : 1 };
  }

  // ---- zoom -------------------------------------------------------------------------------

  private readZoom(): number {
    try {
      const raw = this.deps.storage.getItem(this.zoomKey);
      if (raw !== null) {
        const v = parseFloat(raw);
        if (Number.isFinite(v)) return clamp(v, RADAR_ZOOM_MIN, RADAR_ZOOM_MAX);
      }
    } catch { /* storage blocked: default */ }
    return RADAR_ZOOM_DEFAULT;
  }

  private onWheel = (e: WheelEvent): void => {
    // Consumed: the wheel over the radar zooms the radar, never the camera. Zoom works while locked.
    e.preventDefault();
    e.stopPropagation();
    // wheelNotches: one physical click is one notch in every browser, a touchpad stream a fraction per event.
    const next = zoomAfterNotches(this.zoom, wheelNotches(e));
    if (next === this.zoom) return;
    this.zoom = next;
    try { this.deps.storage.setItem(this.zoomKey, String(next)); } catch { /* storage blocked: session-only */ }
  };

  // ---- pointer ----------------------------------------------------------------------------

  private canvasPoint(e: MouseEvent, out: { x: number; y: number }): void {
    const r = this.canvas.getBoundingClientRect();
    const sx = r.width > 0 ? this.size / r.width : 1;
    const sy = r.height > 0 ? this.size / r.height : 1;
    out.x = (e.clientX - r.left) * sx;
    out.y = (e.clientY - r.top) * sy;
  }
  private readonly pt = { x: 0, y: 0 };

  private onMouseMove = (e: MouseEvent): void => {
    this.canvasPoint(e, this.pt);
    this.mouseInside = true;
    this.mouseX = this.pt.x;
    this.mouseY = this.pt.y;
    this.mouseClientX = e.clientX;
    this.mouseClientY = e.clientY;
    this.updateHover();
  };

  private onMouseLeave = (e: MouseEvent): void => {
    this.mouseInside = false;
    this.mouseClientX = e.clientX;
    this.mouseClientY = e.clientY;
    this.updateHover();
  };

  /** The named blip nearest the pointer (from the last draw's hits), or null. */
  private pickHover(): Hit | null {
    return this.mouseInside ? this.pickAt(this.mouseX, this.mouseY, true) : null;
  }

  /** The blip nearest (mx, my) in canvas CSS px within the pick reach, which grows with the dots; hover and click share it. */
  private pickAt(mx: number, my: number, namedOnly: boolean): Hit | null {
    const hits = this.hits;
    const cssPerRetail = (this.sprites.size / 7) / (this.backingDpr > 0 ? this.backingDpr : 1);
    const baseReach = Math.sqrt(RADAR_BLIP_HOVER_DIST_SQ);
    let best: Hit | null = null;
    let bestD = Infinity;
    for (let i = 0; i < hits.length; i++) {
      const h = hits[i]!;
      if (namedOnly && !h.name) continue;
      const dx = mx - h.x;
      const dy = my - h.y;
      const d = dx * dx + dy * dy;
      // Each dot's own reach: its sprite's half-width (a pin's is larger) plus 2 px, never under the base reach.
      const reach = Math.max(baseReach, h.half * cssPerRetail + 2);
      if (d < reach * reach && d < bestD) { bestD = d; best = h; }
    }
    return best;
  }

  /** Re-picks the hovered blip (pointer moved, or the dots moved under a still pointer) and reports a change. */
  private updateHover(): Hit | null {
    const hit = this.pickHover();
    const guid = hit ? hit.guid : 0;
    if (guid !== this.hoverGuid) {
      this.hoverGuid = guid;
      this.deps.onHover(hit ? hit.name : null, this.mouseClientX, this.mouseClientY);
    }
    return hit;
  }

  /** gmRadarUI::ListenToElementMessage: a click (any button) on a blip selects it. */
  private onMouseUp = (e: MouseEvent): void => {
    this.canvasPoint(e, this.pt);
    const guid = this.objectUnderMouse(this.pt.x, this.pt.y);
    if (guid !== 0) this.deps.onSelect(guid);
  };

  private beginMove(e: MouseEvent): void {
    if (this.deps.isLocked()) return;
    e.preventDefault();
    e.stopPropagation();
    const ps = this.pointerScale();
    const startX = e.clientX, startY = e.clientY;
    const s = this.screen();
    const startLeft = this.left ?? Math.max(0, s.w - this.size);
    const startTop = this.top;
    const anchored = this.left;
    let moved = false;
    const snap = this.deps.snapDrag?.() ?? null;
    const onMove = (me: MouseEvent): void => {
      const sc = this.screen();
      const p = clampWindowPosition(
        startLeft + (me.clientX - startX) / ps.x, startTop + (me.clientY - startY) / ps.y,
        this.size, this.windowHeight, sc.w, sc.h,
      );
      moved = true;
      this.left = p.x;
      this.top = p.y;
      this.layout();
      snap?.move({ x: p.x, y: p.y, w: this.size, h: this.windowHeight }, me.altKey);
    };
    const onUp = (ue: MouseEvent): void => {
      cleanup();
      if (snap) {
        const here = { x: this.left ?? startLeft, y: this.top, w: this.size, h: this.windowHeight };
        const dropped = snap.end(here, ue.altKey, here.x !== startLeft || here.y !== startTop);
        if (dropped) { this.left = dropped.x; this.top = dropped.y; this.layout(); }
      }
      // A click that never moved leaves the right-anchored default: nothing to save.
      if (moved) this.persist();
      hold?.end();
    };
    const cleanup = (): void => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      stopWatching?.();
      this.dragCleanup = null;
    };
    // Blur, pointer cancel, or the radar going away mid-drag: no drop, the radar goes back to where the press found it.
    const abort = (): void => {
      cleanup();
      if (!snap) return;
      snap.cancel();
      if (this.disposed) return;
      this.left = anchored;
      this.top = startTop;
      this.layout();
      this.deps.onDragAborted?.();
    };
    const hold = this.deps.holdDrag?.(() => this.root, abort) ?? null;
    // With a hold, the hold watches for the abort.
    const stopWatching = !hold && snap ? watchDragAbort(document, () => abort()) : null;
    this.dragCleanup = hold ? () => { abort(); hold.end(); } : snap ? abort : cleanup;
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  private beginResize(e: MouseEvent): void {
    if (this.deps.isLocked()) return;
    e.preventDefault();
    e.stopPropagation();
    const ps = this.pointerScale();
    const startX = e.clientX, startY = e.clientY;
    const s0 = this.screen();
    const start = { left: this.left ?? Math.max(0, s0.w - this.size), top: this.top, size: this.size };
    const anchored = this.left;
    let moved = false;
    // Window snapping: a snapped radar keeps its edge or its leader as the size changes.
    const snapTo = (): void => {
      if (!this.deps.onResize) return;
      const at = this.deps.onResize({ x: this.left ?? Math.max(0, this.screen().w - this.size), y: this.top, w: this.size, h: this.windowHeight });
      if (!at) return;
      this.left = at.x;
      this.top = at.y;
      this.layout();
    };
    const onMove = (me: MouseEvent): void => {
      const sc = this.screen();
      const r = resizeFromBottomLeft(start, (me.clientX - startX) / ps.x, (me.clientY - startY) / ps.y, sc.w, sc.h);
      moved = true;
      this.size = r.size;
      this.left = r.left;
      this.top = r.top;
      this.layout();
      snapTo();
    };
    const onUp = (): void => {
      cleanup();
      if (moved) { snapTo(); this.persist(); }
      hold?.end();
    };
    const cleanup = (): void => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      this.dragCleanup = null;
    };
    // A resize cut off (blur, pointer cancel, the radar going away) is undone. Only with a hold (DreamWeave).
    const abort = (): void => {
      cleanup();
      if (this.disposed) return;
      this.size = start.size;
      this.left = anchored;
      this.top = start.top;
      this.layout();
      snapTo();
    };
    const hold = this.deps.holdDrag?.(() => this.root, abort) ?? null;
    this.dragCleanup = hold ? () => { abort(); hold.end(); } : cleanup;
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  // ---- draw -------------------------------------------------------------------------------

  /** Reallocates the backing store (and sprites) only when the side or devicePixelRatio changed. */
  private ensureBacking(dpr: number): void {
    if (this.backingSize === this.size && this.backingDpr === dpr) return;
    this.backingSize = this.size;
    this.backingDpr = dpr;
    const px = Math.max(1, Math.round(this.size * dpr));
    this.canvas.width = px;
    this.canvas.height = px;
    this.sprites.setScale(dpr * RADAR_BLIP_SCALE);
  }

  private ensureLetters(dpr: number): void {
    if (this.letterDpr === dpr) return;
    this.letterDpr = dpr;
    const box = Math.max(1, Math.ceil(LETTER_BOX * dpr));
    for (let i = 0; i < 4; i++) {
      const c = this.makeCanvas(box, box);
      const g = c.getContext('2d');
      if (g) {
        g.clearRect(0, 0, box, box);
        g.font = `bold ${Math.round(11 * dpr)}px sans-serif`;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.lineWidth = Math.max(1, 2 * dpr);
        g.strokeStyle = 'rgba(0,0,0,0.75)';
        g.strokeText(LETTERS[i]!, box / 2, box / 2);
        g.fillStyle = '#f2e6b3';
        g.fillText(LETTERS[i]!, box / 2, box / 2);
      }
      this.letterSprites[i] = c as unknown as CanvasImageSource;
    }
  }

  draw(f: SquareRadarFrame): void {
    if (this.disposed) return;
    const dpr = window.devicePixelRatio || 1;
    this.drawStrip(f.coordsText);
    const ctx = this.ctx;
    if (!ctx) return;
    this.ensureBacking(dpr);
    this.ensureLetters(dpr);

    const size = this.size;
    const half = size / 2;
    const ppm = half / this.viewRadius;
    const scale = this.sprites.size / 7; // device px per retail pixel (an integer >= 1)
    const heading = f.headingRad;
    const cosH = Math.cos(-heading);
    const sinH = Math.sin(-heading);
    const cx = Math.round(half * dpr);
    const cy = cx;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

    // 1. dungeon map under everything (its own save/restore and transform).
    const dg = f.dungeon;
    if (dg) {
      const v = this.dungeonView;
      v.px = dg.px; v.py = dg.py; v.pz = dg.pz; v.headingRad = heading; v.ppm = ppm; v.half = half; v.dpr = dpr;
      dg.layer.draw(ctx, v);
    }

    // 2. field-of-view wedge: two faint lines from the centre, always pointing up, to the square's edge.
    const reach = half * dpr;
    const fx = Math.tan(FOV_HALF_ANGLE) * reach;
    ctx.strokeStyle = FOV_STROKE;
    ctx.lineWidth = Math.max(1, dpr);
    ctx.beginPath();
    ctx.moveTo(cx - fx, cy - reach); ctx.lineTo(cx, cy); ctx.lineTo(cx + fx, cy - reach);
    ctx.stroke();

    // 3. weapon range ring (dashed), skipped when entirely beyond the square's corners.
    const ringPx = f.ringMeters * ppm * dpr;
    if (f.ringMeters > 0 && ringPx <= reach * Math.SQRT2) {
      if (this.dashDpr !== dpr) { this.dashDpr = dpr; this.dash[0] = 5 * dpr; this.dash[1] = 4 * dpr; }
      ctx.strokeStyle = RING_STROKE;
      ctx.lineWidth = Math.max(1, dpr);
      ctx.setLineDash(this.dash);
      ctx.beginPath();
      ctx.arc(cx, cy, ringPx, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash(NO_DASH);
    }

    // 4. blips and the selected box, projected inline; hits are canvas CSS px (what the pointer maps to).
    const hits = this.hits;
    let nHits = 0;
    const dots = f.dots;
    const sel = f.selectedGuid;
    const off = 3 * scale;
    const inner = RADAR_FRAME_WIDTH + off / dpr;
    const proj = this.proj;
    const sprites = this.sprites;
    // Pin sonar ping: one phase per frame, read from the clock (no timer, no allocation); none under reduced motion.
    const ping = pinPingEnabled();
    const pingPhase = ping ? pinPingPhase(performance.now()) : 0;
    const pingR = PIN_PING.startRadiusRetailPx * scale * pinPingScale(pingPhase);
    const pingAlpha = pinPingAlpha(pingPhase);
    const pinOff = PIN_OUTLINE_RADIUS * scale;
    for (let i = 0; i < dots.length; i++) {
      const dot = dots[i]!;
      const inSquare = projectBlipRotatedInto(proj, dot.dx, dot.dz, cosH, sinH, ppm, half);
      const x = proj.x;
      const y = proj.y;
      // Dots whose sprite would reach the frame band are not drawn, hovered or clickable (the frame sits above the
      // canvas, so a sprite there would show cut off). The sprite spans 3 retail px left/up and 4 right/down.
      const isPin = dot.shape === RadarBlipShape.Pin;
      const dotInner = isPin ? RADAR_FRAME_WIDTH + pinOff / dpr : inner; // the pin sprite reaches further than the 7x7 ones
      const clear = inSquare && !(x < dotInner || x > size - dotInner - scale / dpr || y < dotInner || y > size - dotInner - scale / dpr);
      const mode = shouldDrawBlip(dot.edge === true, clear);
      if (mode === 'cull') continue;
      if (mode === 'arrow') {
        if (edgeArrowInto(this.arrow, dot.dx, dot.dz, heading, half, inner + 5 * scale / dpr)) this.drawEdgeArrow(ctx, this.arrow, dot, dpr);
        continue;
      }
      const dy = dot.dy ?? 0;
      const o = isPin ? pinOff : off;
      const dx = Math.round(x * dpr) - o;
      const dyp = Math.round(y * dpr) - o;
      ctx.drawImage(sprites.blip(dot.color, dot.shape ?? RadarBlipShape.Default, dy) as CanvasImageSource, dx, dyp);
      if (isPin && ping) {
        ctx.globalAlpha = pingAlpha;
        ctx.strokeStyle = dot.color;
        ctx.lineWidth = PIN_PING.lineWidthCssPx * dpr;
        ctx.beginPath();
        ctx.arc(dx + o + scale / 2, dyp + o + scale / 2, pingR, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
      if (sel !== 0 && dot.guid === sel) {
        ctx.drawImage(sprites.selectedBox(dot.color, dy) as CanvasImageSource, dx, dyp);
      }
      let h = hits[nHits];
      if (h === undefined) { h = { x: 0, y: 0, guid: 0, name: '', half: 3.5 }; hits[nHits] = h; }
      h.x = x; h.y = y; h.guid = dot.guid; h.name = dot.name ?? ''; h.half = isPin ? PIN_OUTLINE_RADIUS + 0.5 : 3.5;
      nHits++;
    }
    hits.length = nHits;

    // 5. player marker: retail's nine-pixel plus, five wide, in bright green.
    ctx.fillStyle = RADAR_PLAYER_MARKER_CSS;
    ctx.fillRect(cx - 2 * scale, cy, 5 * scale, scale);
    ctx.fillRect(cx, cy - 2 * scale, scale, 5 * scale);

    // 6. compass letters on the square's edge (inset half a letter), rotating with facing.
    const inset = RADAR_FRAME_WIDTH + LETTER_BOX / 2; // inside the frame
    const lbox = Math.max(1, Math.ceil(LETTER_BOX * dpr));
    for (let i = 0; i < 4; i++) {
      compassEdgeInto(this.edge, LETTER_EAST[i]!, LETTER_SOUTH[i]!, heading, half, inset);
      ctx.drawImage(
        this.letterSprites[i]!,
        Math.round(this.edge.x * dpr - lbox / 2), Math.round(this.edge.y * dpr - lbox / 2),
      );
    }

    // 7. the hovered blip: a ring round it and its name beside it, on top of everything.
    const hover = this.updateHover();
    if (hover) this.drawHover(ctx, hover, dpr, scale);
  }

  private readonly arrow = { x: 0, y: 0, angle: 0 };

  /** A pin dot off the radar: a small triangle on the border pointing along its bearing, with its label inside. */
  private drawEdgeArrow(ctx: CanvasRenderingContext2D, a: { x: number; y: number; angle: number }, dot: RadarDot, dpr: number): void {
    const px = a.x * dpr, py = a.y * dpr, r = 5 * dpr;
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(a.angle);
    ctx.fillStyle = dot.color;
    ctx.strokeStyle = '#000';
    ctx.lineWidth = Math.max(1, dpr);
    ctx.beginPath();
    ctx.moveTo(r, 0); ctx.lineTo(-r, -r * 0.8); ctx.lineTo(-r, r * 0.8); ctx.closePath();
    ctx.fill(); ctx.stroke();
    ctx.restore();
    if (dot.label) {
      // Left and right edge arrows put the label inward, so it never leaves the canvas; top and bottom centre it.
      const side = a.x < this.size * 0.25 ? 1 : a.x > this.size * 0.75 ? -1 : 0;
      const ty = side !== 0 ? py : py + 12 * dpr * (a.y > this.size / 2 ? -1 : 1);
      const tx = px + side * 8 * dpr;
      if (this.edgeArrowFontDpr !== dpr) { this.edgeArrowFontDpr = dpr; this.edgeArrowFont = `${Math.round(9 * dpr)}px sans-serif`; }
      ctx.font = this.edgeArrowFont;
      ctx.textAlign = side > 0 ? 'left' : side < 0 ? 'right' : 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#000';
      ctx.fillText(dot.label, tx + dpr, ty + dpr);
      ctx.fillStyle = dot.color;
      ctx.fillText(dot.label, tx, ty);
    }
  }

  private drawHover(ctx: CanvasRenderingContext2D, h: Hit, dpr: number, scale: number): void {
    ctx.save();
    // The sprite's centre: it is drawn from round(x*dpr) minus its centre offset (3 retail px, a pin's is larger).
    const x = Math.round(h.x * dpr) + scale / 2;
    const y = Math.round(h.y * dpr) + scale / 2;
    const r = h.half * scale + 2 * dpr; // h.half: 3.5 retail px for the 7 px sprites, wider for a pin
    ctx.lineWidth = Math.max(1, 1.5 * dpr);
    ctx.strokeStyle = 'rgba(0,0,0,0.8)';
    ctx.beginPath();
    ctx.arc(x, y, r + ctx.lineWidth, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = HOVER_STROKE;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();

    if (this.labelFontDpr !== dpr) {
      this.labelFontDpr = dpr;
      this.labelFont = `bold ${Math.round(LABEL_FONT_PX * dpr)}px sans-serif`;
      this.labelName = null;
    }
    ctx.font = this.labelFont;
    ctx.textBaseline = 'middle';
    if (this.labelName !== h.name) { this.labelName = h.name; this.labelWidth = ctx.measureText(h.name).width; }
    const w = this.labelWidth;
    const pad = 4 * dpr;
    const edge = (RADAR_FRAME_WIDTH + 2) * dpr;
    const W = this.canvas.width;
    // Right of the dot, or left when it would run past the frame; kept inside the square vertically.
    let tx = x + r + pad;
    let align: CanvasTextAlign = 'left';
    if (tx + w > W - edge) { tx = x - r - pad; align = 'right'; }
    if (align === 'right' && tx - w < edge) { tx = Math.max(edge, Math.min(W - edge - w, x - w / 2)); align = 'left'; }
    const half = (LABEL_FONT_PX * dpr) / 2 + dpr;
    const ty = Math.max(edge + half, Math.min(W - edge - half, y));
    ctx.textAlign = align;
    ctx.lineWidth = Math.max(2, 3 * dpr);
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(0,0,0,0.85)';
    ctx.strokeText(h.name, tx, ty);
    ctx.fillStyle = LABEL_FILL;
    ctx.fillText(h.name, tx, ty);
    ctx.restore();
  }

  /** Paint the strip again at the next draw even when its text and width are unchanged (the text setting or ratio moved). */
  invalidateStrip(): void {
    this.lastStripText = '';
    this.lastStripW = -1;
  }

  /** The coordinate strip: shown only with text; the canvas is repainted only when the text or width changed. */
  private drawStrip(text: string | null): void {
    const show = text !== null;
    if (show !== this.stripShown) {
      this.stripShown = show;
      this.stripCanvas.style.display = show ? '' : 'none';
      this.layout();
    }
    if (text === null) return;
    if (text === this.lastStripText && this.lastStripW === this.size) return;
    // A vector (sharp text) canvas is sized to the screen ratio, so it never equals the CSS size: leave it to the painter,
    // which sizes it for its text, rather than resizing it here (a second allocation per text change).
    if (!this.stripCanvas.dataset.dwVtext && this.stripCanvas.width !== this.size) this.stripCanvas.width = this.size;
    this.lastStripText = text;
    this.lastStripW = this.size;
    if (this.deps.renderCoords) { this.deps.renderCoords(this.stripCanvas, text); return; }
    const g = this.stripCanvas.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, this.stripCanvas.width, this.stripCanvas.height);
    g.font = '11px monospace';
    g.fillStyle = '#ffffff';
    g.textBaseline = 'top';
    g.textAlign = 'center';
    g.fillText(text, this.size / 2, 2);
  }
}

const NO_DASH: number[] = [];
