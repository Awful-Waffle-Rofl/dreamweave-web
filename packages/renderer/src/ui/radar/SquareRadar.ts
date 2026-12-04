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
 * the canvas backing store is reallocated only when the window size or devicePixelRatio changes. Everything is drawn in device pixels with an identity transform, so
 * dots stay a fixed screen size at every zoom (they scale with devicePixelRatio only).
 */
import {
  RadarBlipShape, nearestBlipUnderMouse, RADAR_PLAYER_MARKER_CSS, type RadarDot,
} from '../RadarBlips.js';
import { clampWindowPosition, type FloatyWindowState } from '../FloatyWindowModel.js';
import { wheelNotches } from '../wheelScroll.js';
import { RadarSprites } from './RadarSprites.js';
import type { DungeonRadarLayer, DungeonRadarView } from './DungeonRadarLayer.js';
import {
  RADAR_SIZE_DEFAULT, RADAR_SIZE_MAX, RADAR_SIZE_MIN, RADAR_ZOOM_DEFAULT, RADAR_ZOOM_MAX, RADAR_ZOOM_MIN,
  compassEdgeInto, projectBlipRotatedInto, resizeFromBottomLeft, zoomAfterNotches,
} from './RadarView.js';

/** localStorage key of the persisted view radius (the scope, when given, is appended like the floaty-geometry key). */
export const RADAR_ZOOM_STORAGE_KEY = 'dw.radar.viewRadius';

/** Height of the coordinate strip under the square, design px (as the retail strip). */
export const RADAR_STRIP_HEIGHT = 18;

const FRAME_BORDER = '#8a7235';
const FRAME_FILL = 'rgba(10,16,24,0.88)';
const FOV_STROKE = 'rgba(232,217,160,0.28)';
const RING_STROKE = 'rgba(127,214,255,0.55)'; // #7fd6ff at 0.55
/** Half the field-of-view wedge's opening, radians (the lines always point up). */
const FOV_HALF_ANGLE = Math.PI / 6;
const GRIP_SIZE = 16;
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
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

interface Hit { x: number; y: number; guid: number; name: string }

export class SquareRadar {
  readonly root: HTMLDivElement;
  readonly canvas: HTMLCanvasElement;
  readonly stripCanvas: HTMLCanvasElement;
  readonly lockButton: HTMLDivElement;
  readonly moveButton: HTMLDivElement;
  readonly grip: HTMLDivElement;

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
  private locked = false;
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
    Object.assign(strip.style, {
      position: 'absolute', left: '0px', height: `${RADAR_STRIP_HEIGHT}px`, display: 'none',
      background: 'rgba(0,0,0,0.41)',
    });
    this.stripCanvas = strip;
    root.appendChild(strip);

    // Thin gold border drawn over the canvas and strip edges (does not take part in layout).
    const border = document.createElement('div');
    border.id = 'radar-frame-border';
    Object.assign(border.style, {
      position: 'absolute', left: '0px', top: '0px', right: '0px', bottom: '0px',
      border: `2px solid ${FRAME_BORDER}`, boxSizing: 'border-box', pointerEvents: 'none', zIndex: '11',
    });
    root.appendChild(border);

    const lock = document.createElement('div');
    lock.id = 'radar-lock-button';
    Object.assign(lock.style, {
      position: 'absolute', left: '6px', top: '6px', width: '27px', height: '27px',
      cursor: 'pointer', imageRendering: 'pixelated', zIndex: '12',
    });
    lock.addEventListener('click', (e) => { e.stopPropagation(); deps.toggleLock(); });
    this.lockButton = lock;
    root.appendChild(lock);

    const move = document.createElement('div');
    move.id = 'radar-drag-button';
    Object.assign(move.style, {
      position: 'absolute', right: '6px', top: '6px', width: '27px', height: '27px',
      cursor: 'move', imageRendering: 'pixelated', zIndex: '12', pointerEvents: 'auto',
    });
    move.addEventListener('mousedown', (e) => this.beginMove(e));
    this.moveButton = move;
    root.appendChild(move);

    const grip = document.createElement('div');
    grip.id = 'radar-resize-grip';
    Object.assign(grip.style, {
      position: 'absolute', left: '2px', width: `${GRIP_SIZE}px`, height: `${GRIP_SIZE}px`,
      cursor: 'nesw-resize', zIndex: '12', pointerEvents: 'auto',
      background: `linear-gradient(45deg, ${FRAME_BORDER} 0 12%, transparent 12% 26%, ${FRAME_BORDER} 26% 38%, transparent 38% 52%, ${FRAME_BORDER} 52% 64%, transparent 64%)`,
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

  /** The view radius: metres from the centre to the square's edge. */
  get viewRadius(): number { return this.zoom; }

  /** Window side (the canvas's CSS px), design px. */
  get side(): number { return this.size; }

  /** The window's persisted height: the square plus the coordinate strip (the strip's room is always counted). */
  private get windowHeight(): number { return this.size + RADAR_STRIP_HEIGHT; }

  /** Re-reads the persisted geometry (a PlayerModule restore) and re-applies it, clamped on screen. */
  applyGeometry(): void {
    const geo = this.deps.loadGeometry();
    if (typeof geo.w === 'number' && Number.isFinite(geo.w)) {
      this.size = clamp(Math.round(geo.w), RADAR_SIZE_MIN, RADAR_SIZE_MAX);
    }
    if (typeof geo.x === 'number' && typeof geo.y === 'number') {
      const s = this.screen();
      const p = clampWindowPosition(geo.x, geo.y, this.size, this.visibleHeight(), s.w, s.h);
      this.left = p.x;
      this.top = p.y;
    }
    this.layout();
  }

  setLocked(locked: boolean): void {
    this.locked = locked;
    this.moveButton.style.display = locked ? 'none' : '';
    this.grip.style.display = locked ? 'none' : '';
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
    return nearestBlipUnderMouse(this.hits, mx, my)?.guid ?? 0;
  }

  // ---- layout -----------------------------------------------------------------------------

  private screen(): { w: number; h: number } {
    return this.deps.screen ? this.deps.screen() : { w: window.innerWidth, h: window.innerHeight };
  }

  private visibleHeight(): number { return this.size + (this.stripShown ? RADAR_STRIP_HEIGHT : 0); }

  /** Writes size and position to the DOM. Called on size, position or strip changes only. */
  private layout(): void {
    const n = this.size;
    const st = this.root.style;
    st.width = `${n}px`;
    st.height = `${this.visibleHeight()}px`;
    if (this.left === null) { st.left = ''; st.right = '0px'; st.top = `${this.top}px`; }
    else { st.right = ''; st.left = `${this.left}px`; st.top = `${this.top}px`; }
    this.canvas.style.width = `${n}px`;
    this.canvas.style.height = `${n}px`;
    this.stripCanvas.style.top = `${n}px`;
    this.stripCanvas.style.width = `${n}px`;
    this.grip.style.top = `${n - GRIP_SIZE - 2}px`;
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
    const hit = nearestBlipUnderMouse(this.hits, this.pt.x, this.pt.y);
    const guid = hit && hit.name ? hit.guid : 0;
    if (guid === this.hoverGuid) return;
    this.hoverGuid = guid;
    this.deps.onHover(guid !== 0 && hit ? hit.name : null, e.clientX, e.clientY);
  };

  private onMouseLeave = (e: MouseEvent): void => {
    if (this.hoverGuid === 0) return;
    this.hoverGuid = 0;
    this.deps.onHover(null, e.clientX, e.clientY);
  };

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
    let moved = false;
    const onMove = (me: MouseEvent): void => {
      const sc = this.screen();
      const p = clampWindowPosition(
        startLeft + (me.clientX - startX) / ps.x, startTop + (me.clientY - startY) / ps.y,
        this.size, this.visibleHeight(), sc.w, sc.h,
      );
      moved = true;
      this.left = p.x;
      this.top = p.y;
      this.layout();
    };
    const onUp = (): void => {
      cleanup();
      // A click that never moved leaves the right-anchored default: nothing to save.
      if (moved) this.persist();
    };
    const cleanup = (): void => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      this.dragCleanup = null;
    };
    this.dragCleanup = cleanup;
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
    let moved = false;
    const onMove = (me: MouseEvent): void => {
      const sc = this.screen();
      // The strip rides under the square, so the square must leave room for it above the screen bottom.
      const r = resizeFromBottomLeft(
        start, (me.clientX - startX) / ps.x, (me.clientY - startY) / ps.y, sc.w, sc.h - RADAR_STRIP_HEIGHT,
      );
      moved = true;
      this.size = r.size;
      this.left = r.left;
      this.top = r.top;
      this.layout();
    };
    const onUp = (): void => {
      cleanup();
      if (moved) this.persist();
    };
    const cleanup = (): void => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      this.dragCleanup = null;
    };
    this.dragCleanup = cleanup;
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
    this.sprites.setScale(dpr);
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
    const zoom = this.zoom;
    const ppm = half / zoom;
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
    const proj = this.proj;
    const sprites = this.sprites;
    for (let i = 0; i < dots.length; i++) {
      const dot = dots[i]!;
      if (!projectBlipRotatedInto(proj, dot.dx, dot.dz, cosH, sinH, ppm, half)) continue;
      const x = proj.x;
      const y = proj.y;
      const dy = dot.dy ?? 0;
      const dx = Math.round(x * dpr) - off;
      const dyp = Math.round(y * dpr) - off;
      ctx.drawImage(sprites.blip(dot.color, dot.shape ?? RadarBlipShape.Default, dy) as CanvasImageSource, dx, dyp);
      if (sel !== 0 && dot.guid === sel) {
        ctx.drawImage(sprites.selectedBox(dot.color, dy) as CanvasImageSource, dx, dyp);
      }
      let h = hits[nHits];
      if (h === undefined) { h = { x: 0, y: 0, guid: 0, name: '' }; hits[nHits] = h; }
      h.x = x; h.y = y; h.guid = dot.guid; h.name = dot.name ?? '';
      nHits++;
    }
    hits.length = nHits;

    // 5. player marker: retail's nine-pixel plus, five wide, in bright green.
    ctx.fillStyle = RADAR_PLAYER_MARKER_CSS;
    ctx.fillRect(cx - 2 * scale, cy, 5 * scale, scale);
    ctx.fillRect(cx, cy - 2 * scale, scale, 5 * scale);

    // 6. compass letters on the square's edge (inset half a letter), rotating with facing.
    const inset = LETTER_BOX / 2;
    const lbox = Math.max(1, Math.ceil(LETTER_BOX * dpr));
    for (let i = 0; i < 4; i++) {
      compassEdgeInto(this.edge, LETTER_EAST[i]!, LETTER_SOUTH[i]!, heading, half, inset);
      ctx.drawImage(
        this.letterSprites[i]!,
        Math.round(this.edge.x * dpr - lbox / 2), Math.round(this.edge.y * dpr - lbox / 2),
      );
    }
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
    if (this.stripCanvas.width !== this.size) this.stripCanvas.width = this.size;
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
