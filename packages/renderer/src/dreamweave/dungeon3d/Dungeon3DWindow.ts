/**
 * Dungeon 3D View, the floaty DOM window: frame, title-bar drag, CSS corner resize, buttons, sub-header, and the orbit
 * input on the canvas. Owns a Dungeon3DView only while open (open = one acgl2 scene view, close = it is given back).
 * When acgl2 cannot draw the view (no scene view at open, or it closed since) the area stays blank and says so.
 * Local-only: geometry, dist, pitch and floor mode persist in localStorage under dw.dungeon3d.window:<scope>; there is
 * no server WindowID and no snap registration. frame() is the host's per-tick call: it marks dirty on change and
 * renders when dirty and at least 33 ms since the last render.
 *
 * Input isolation: CameraController on document.body treats any CANVAS press as a world press, so presses, wheel
 * and the context menu inside this window are stopped here before they bubble.
 */
import { clampWindowPosition } from '../../ui/FloatyWindowModel.js';
import { wheelNotches } from '../../ui/wheelScroll.js';
import { FRAME_BORDER, FRAME_FILL } from '../../ui/radar/SquareRadar.ts';
import type { DungeonPin } from '../pins/pinRadar';
import { Dungeon3DView, type Dungeon3DViewDeps } from './Dungeon3DView';
import { toScene, type V3 } from './dungeonFrame';
import type { DungeonMeshSet } from './dungeonMesh';
import { followTo, orbitBy, panBy, resetOrbit, zoomAt, type OrbitState } from './orbitCamera';
import { setRynthTier } from '../ui/rynthTiers.js';

export const DUNGEON3D_STORAGE_PREFIX = 'dw.dungeon3d.window';
export const dungeon3dStorageKey = (scope: string): string => `${DUNGEON3D_STORAGE_PREFIX}:${scope}`;
const DEFAULT_W = 520;
const DEFAULT_H = 440;
const MIN_W = 320;
const MIN_H = 260;
const RENDER_GAP_MS = 33;
const TITLE_H = 30;
const SUB_H = 22;
const BAR_H = 36;

export interface Dungeon3DWindowDeps extends Dungeon3DViewDeps { parent: HTMLElement; scope: () => string; storage?: Storage; now: () => number }
export interface Dungeon3DFrameInput {
  mesh: DungeonMeshSet | null; px: number; py: number; pz: number; headingRad: number;
  pins: readonly DungeonPin[]; pinCount: number; questOutside: boolean;
  /** The quest pin's label while it is IN this dungeon ('' when it is not) and its floor index (1 = top). */
  questLabel: string; questFloor: number; floor: { index: number; count: number };
}
interface Saved { left: number; top: number; width: number; height: number; dist: number; pitch: number; floorMode: 'ghost' | 'mine' }

const fin = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
const BTN = 'height:26px;padding:0 10px;border:1px solid #6b5326;background:linear-gradient(#4a3a1f,#2d2311);color:#f1e2b8;font:600 12px Tahoma,Verdana,sans-serif;border-radius:4px;cursor:pointer;';

function readSaved(storage: Storage | undefined, scope: string): Partial<Saved> {
  try {
    const raw = storage?.getItem(dungeon3dStorageKey(scope));
    const o: unknown = raw ? JSON.parse(raw) : null;
    if (typeof o !== 'object' || o === null) return {};
    const r = o as Record<string, unknown>;
    const out: Partial<Saved> = {};
    for (const k of ['left', 'top', 'width', 'height', 'dist', 'pitch'] as const) if (fin(r[k])) out[k] = r[k];
    if (r.floorMode === 'mine' || r.floorMode === 'ghost') out.floorMode = r.floorMode;
    return out;
  } catch { return {}; }
}

export class Dungeon3DWindow {
  onClose?: () => void;
  private readonly d: Dungeon3DWindowDeps;
  private root: HTMLDivElement | null = null;
  private view: Dungeon3DView | null = null;
  private canvas!: HTMLCanvasElement;
  private area!: HTMLDivElement;
  private subEl!: HTMLElement;
  private noteEl!: HTMLElement;
  private blankEl!: HTMLElement;
  private followBtn!: HTMLButtonElement;
  private mineBtn!: HTMLButtonElement;
  private observer: ResizeObserver | null = null;
  private dragCleanup: (() => void) | null = null;
  private ctxTimer: ReturnType<typeof setTimeout> | null = null;
  private ctxOff: (() => void) | null = null;
  private geo = { left: 0, top: 0, width: DEFAULT_W, height: DEFAULT_H };
  private readonly o: OrbitState = { tx: 0, ty: 0, tz: 0, yaw: 0, pitch: 0, dist: 0, follow: true };
  private mode: 'ghost' | 'mine' = 'ghost';
  private dirty = false;
  private lastRender = -Infinity;
  // Last input, compared field by field so identical frames cost nothing and allocate nothing.
  private mesh: DungeonMeshSet | null = null;
  private px = NaN; private py = NaN; private pz = NaN; private heading = NaN;
  private floorIdx = -1; private floorCnt = -1; private questOut = false; private questLbl = ''; private questFl = 0;
  private pinN = -1; private pinSig = new Float64Array(0); private pinNames: string[] = []; private pinColors: string[] = [];
  private lastFollow = true;
  private modeDirty = true;
  private readonly sv: V3 = { x: 0, y: 0, z: 0 };
  private readonly pp: V3 = { x: 0, y: 0, z: 0 };
  private readonly hit: V3 = { x: 0, y: 0, z: 0 };

  constructor(deps: Dungeon3DWindowDeps) { this.d = deps; }

  get isOpen(): boolean { return this.root !== null; }
  get orbit(): Readonly<OrbitState> { return this.o; }

  open(headingRad: number, player: V3): void {
    if (this.root) return;
    const pw = this.d.parent.clientWidth || window.innerWidth;
    const ph = this.d.parent.clientHeight || window.innerHeight;
    const s = readSaved(this.d.storage, this.d.scope());
    const width = Math.round(clamp(s.width ?? DEFAULT_W, Math.min(MIN_W, pw), pw));
    const height = Math.round(clamp(s.height ?? DEFAULT_H, Math.min(MIN_H, ph), ph));
    const pos = clampWindowPosition(s.left ?? pw - width - 16, s.top ?? 60, width, height, pw, ph);
    this.geo = { left: pos.x, top: pos.y, width, height };
    this.mode = s.floorMode ?? 'ghost';
    toScene(player.x, player.y, player.z, this.sv);
    resetOrbit(this.o, this.sv, headingRad, fin(s.dist) && fin(s.pitch) ? { dist: s.dist, pitch: s.pitch } : undefined);
    this.mesh = null; this.px = this.py = this.pz = this.heading = NaN; this.floorIdx = this.floorCnt = this.pinN = -1;
    this.questOut = false; this.questLbl = ''; this.questFl = 0; this.lastFollow = true; this.modeDirty = true; this.lastRender = -Infinity; this.dirty = true;
    this.build();
    // No scene view (acgl2 is off or failed): the window still opens, blank, with a notice (there is no other draw).
    this.view = new Dungeon3DView(this.canvas, this.d);
    this.area.appendChild(this.view.labels);
    this.applyMode();
    this.fit();
    this.syncBlank();
  }

  close(save = true): void {
    const root = this.root;
    if (!root) return;
    this.dragCleanup?.();
    this.disarmContextGuard();
    if (save) this.save();
    this.observer?.disconnect();
    this.observer = null;
    this.view?.dispose();
    this.view = null;
    root.remove();
    this.root = null;
  }

  frame(i: Dungeon3DFrameInput): void {
    const view = this.view;
    if (!view || !this.root) return;
    if (i.mesh !== this.mesh) { this.mesh = i.mesh; view.setMeshes(i.mesh); this.modeDirty = true; this.dirty = true; }
    if (i.px !== this.px || i.py !== this.py || i.pz !== this.pz || i.headingRad !== this.heading) {
      this.px = i.px; this.py = i.py; this.pz = i.pz; this.heading = i.headingRad;
      this.pp.x = i.px; this.pp.y = i.py; this.pp.z = i.pz;
      view.setPlayer(this.pp, i.headingRad);
      this.dirty = true;
    }
    if (this.pinsChanged(i.pins, i.pinCount)) { view.setPins(i.pins, i.pinCount); this.dirty = true; }
    if (i.floor.index !== this.floorIdx || i.floor.count !== this.floorCnt || i.questOutside !== this.questOut
      || i.questLabel !== this.questLbl || i.questFloor !== this.questFl) {
      this.floorIdx = i.floor.index; this.floorCnt = i.floor.count; this.questOut = i.questOutside;
      this.questLbl = i.questLabel; this.questFl = i.questFloor;
      this.subEl.textContent = i.floor.count > 0 ? `Floor ${i.floor.index} of ${i.floor.count}` : '';
      const note = i.questOutside ? 'Quest pin is outside this dungeon' : i.questLabel ? i.questFloor > 0 ? `Quest: ${i.questLabel}, floor ${i.questFloor}` : `Quest: ${i.questLabel}` : '';
      this.noteEl.textContent = note;
      this.noteEl.style.display = note ? 'block' : 'none';
      this.modeDirty = true; this.dirty = true;
    }
    if (this.modeDirty) { this.modeDirty = false; this.applyMode(); this.dirty = true; }
    if (this.o.follow) {
      const { tx, ty, tz } = this.o;
      toScene(i.px, i.py, i.pz, this.sv);
      followTo(this.o, this.sv);
      if (tx !== this.o.tx || ty !== this.o.ty || tz !== this.o.tz) this.dirty = true;
    }
    if (this.o.follow !== this.lastFollow) { this.lastFollow = this.o.follow; this.followBtn.setAttribute('aria-pressed', String(this.o.follow)); this.dirty = true; }
    if (!this.dirty) return;
    const now = this.d.now();
    if (now - this.lastRender < RENDER_GAP_MS) return;
    this.lastRender = now;
    this.dirty = false;
    view.render(this.o);
    this.syncBlank();
  }

  /** The notice over the blank area while acgl2 has no view for it. */
  private syncBlank(): void {
    const bad = !!this.view && !this.view.available;
    this.blankEl.style.display = bad ? 'flex' : 'none';
    if (this.view) this.view.labels.style.display = bad ? 'none' : '';
  }

  // ---- change detection ----

  private pinsChanged(pins: readonly DungeonPin[], n: number): boolean {
    let changed = n !== this.pinN;
    if (this.pinSig.length < n * 3) { this.pinSig = new Float64Array(n * 3); changed = true; }
    for (let k = 0; k < n; k++) {
      const p = pins[k]!;
      const b = k * 3;
      if (this.pinSig[b] !== p.x || this.pinSig[b + 1] !== p.y || this.pinSig[b + 2] !== p.z || this.pinNames[k] !== p.name || this.pinColors[k] !== p.color) {
        this.pinSig[b] = p.x; this.pinSig[b + 1] = p.y; this.pinSig[b + 2] = p.z; this.pinNames[k] = p.name; this.pinColors[k] = p.color;
        changed = true;
      }
    }
    this.pinN = n;
    return changed;
  }

  private applyMode(): void {
    const layers = this.mesh?.layers;
    const cur = layers && layers.length ? layers[clamp(layers.length - this.floorIdx, 0, layers.length - 1)]! : 0;
    this.view?.setFloorMode(this.mode, cur);
    this.mineBtn.setAttribute('aria-pressed', String(this.mode === 'mine'));
  }

  // ---- DOM ----

  private el<K extends keyof HTMLElementTagNameMap>(tag: K, css = '', text?: string): HTMLElementTagNameMap[K] {
    const e = document.createElement(tag);
    if (css) e.style.cssText = css;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  private button(label: string, key: string, on: () => void): HTMLButtonElement {
    const b = this.el('button', BTN, label);
    b.dataset[key] = '';
    b.setAttribute('aria-pressed', 'false');
    b.addEventListener('click', on);
    b.addEventListener('pointerdown', (e) => e.stopPropagation());
    return b;
  }

  private build(): void {
    const g = this.geo;
    const root = this.el('div', `position:absolute;z-index:13;pointer-events:auto;box-sizing:border-box;left:${g.left}px;top:${g.top}px;width:${g.width}px;height:${g.height}px;background:${FRAME_FILL};border:2px solid ${FRAME_BORDER};color:#f1e2b8;font:13px Tahoma,Verdana,sans-serif;user-select:none;display:flex;flex-direction:column;resize:both;overflow:hidden;max-width:100%;max-height:100%;min-width:${MIN_W}px;min-height:${MIN_H}px;`);
    root.dataset.d3Root = '';
    setRynthTier(root, 'view'); // over Rynth's windows while they show
    // Input isolation (see the file header).
    root.addEventListener('mousedown', (e) => e.stopPropagation());
    root.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); });
    root.addEventListener('wheel', (e) => this.onWheel(e as WheelEvent), { passive: false });

    const title = this.el('div', `height:${TITLE_H}px;flex:none;display:flex;align-items:center;justify-content:space-between;padding:0 6px 0 12px;background:linear-gradient(#3e3018,#251d0e);border-bottom:1px solid #8a6a2e;cursor:move;`);
    title.appendChild(this.el('div', "font:700 16px 'Cormorant Garamond',Georgia,serif;color:#f3dc9a;", 'Dungeon View'));
    const close = this.el('button', `${BTN}height:22px;min-width:22px;padding:0;`, 'X');
    close.setAttribute('aria-label', 'Close');
    close.dataset.d3Close = '';
    close.addEventListener('click', () => { this.close(); this.onClose?.(); });
    close.addEventListener('pointerdown', (e) => e.stopPropagation());
    title.appendChild(close);
    title.addEventListener('pointerdown', (e) => this.beginMove(e));
    root.appendChild(title);

    const sub = this.el('div', `height:${SUB_H}px;flex:none;display:flex;align-items:center;justify-content:space-between;padding:0 10px;font-size:12px;color:#cdbb8a;`);
    this.subEl = this.el('span');
    this.subEl.dataset.d3Sub = '';
    this.noteEl = this.el('span', 'display:none;color:#f3dc9a;');
    this.noteEl.dataset.d3Note = '';
    sub.append(this.subEl, this.noteEl);
    root.appendChild(sub);

    this.area = this.el('div', 'position:relative;flex:1;min-height:0;overflow:hidden;background:#07090d;');
    this.canvas = this.el('canvas', 'position:absolute;left:0;top:0;width:100%;height:100%;touch-action:none;display:block;');
    this.canvas.addEventListener('pointerdown', (e) => this.onCanvasDown(e));
    this.canvas.addEventListener('dblclick', () => this.follow());
    this.area.appendChild(this.canvas);
    this.blankEl = this.el('div', 'position:absolute;left:0;top:0;right:0;bottom:0;display:none;align-items:center;justify-content:center;padding:12px;text-align:center;color:#cdbb8a;font-size:13px;pointer-events:none;', 'The dungeon view is unavailable: the graphics could not start.');
    this.blankEl.dataset.d3Blank = '';
    this.area.appendChild(this.blankEl);
    root.appendChild(this.area);

    const bar = this.el('div', `height:${BAR_H}px;flex:none;display:flex;align-items:center;gap:8px;padding:0 10px;background:#1a140a;border-top:1px solid #8a6a2e;`);
    this.followBtn = this.button('Follow me', 'd3Follow', () => this.toggleFollow());
    this.followBtn.setAttribute('aria-pressed', 'true');
    this.mineBtn = this.button('My floor only', 'd3Mine', () => { this.mode = this.mode === 'mine' ? 'ghost' : 'mine'; this.applyMode(); this.dirty = true; this.save(); });
    const reset = this.button('Reset view', 'd3Reset', () => {
      resetOrbit(this.o, toScene(this.px, this.py, this.pz, this.sv), this.heading);
      this.dirty = true; this.save();
    });
    bar.append(this.followBtn, this.mineBtn, reset);
    root.appendChild(bar);

    this.d.parent.appendChild(root);
    this.root = root;
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(() => this.fit());
      this.observer.observe(root);
    }
  }

  private toggleFollow(): void {
    if (this.o.follow) { this.o.follow = false; this.dirty = true; } else this.follow();
  }

  /** Follow on and recentre on the player. */
  private follow(): void {
    this.o.follow = true;
    if (Number.isFinite(this.px)) followTo(this.o, toScene(this.px, this.py, this.pz, this.sv));
    this.dirty = true;
  }

  /** Match the renderer to the canvas area and remember the window's size. */
  private fit(): void {
    const root = this.root;
    if (!root || !this.view) return;
    const w = root.offsetWidth || this.geo.width;
    const h = root.offsetHeight || this.geo.height;
    this.geo.width = w; this.geo.height = h;
    const aw = this.area.clientWidth || w - 4;
    const ah = this.area.clientHeight || Math.max(1, h - 4 - TITLE_H - SUB_H - BAR_H);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.view.resize(aw, ah, dpr);
    this.dirty = true;
  }

  // ---- input ----

  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    e.stopPropagation();
    const n = wheelNotches(e); // fractional on a touchpad; positive = wheel down = zoom out
    if (!n || !Number.isFinite(n) || !this.view) return;
    let hit: V3 | null = null;
    if (!this.o.follow) {
      const r = this.canvas.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
        hit = this.view.rayOnPlane(((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2, this.o.ty, this.hit);
      }
    }
    zoomAt(this.o, n, hit);
    this.dirty = true; // no save here: close and drag end persist it
  }

  private onCanvasDown(e: PointerEvent): void {
    e.preventDefault();
    e.stopPropagation();
    const pan = e.button !== 0 || e.shiftKey;
    let lx = e.clientX; let ly = e.clientY;
    this.track((m) => {
      const dx = m.clientX - lx; const dy = m.clientY - ly;
      lx = m.clientX; ly = m.clientY;
      if (!pan) orbitBy(this.o, dx, dy);
      else panBy(this.o, dx, dy, this.area.clientHeight || this.geo.height);
      this.dirty = true;
    }, e.button === 2 || pan ? () => this.armContextGuard() : undefined);
  }

  /** Track a pointer drag on the document until release; the end saves. */
  private track(onMove: (m: PointerEvent) => void, onEnd?: () => void): void {
    this.dragCleanup?.();
    const doc = document;
    const move = (ev: Event): void => onMove(ev as PointerEvent);
    const end = (): void => {
      doc.removeEventListener('pointermove', move, true);
      doc.removeEventListener('pointerup', end, true);
      doc.removeEventListener('pointercancel', end, true);
      this.dragCleanup = null;
      this.save();
      onEnd?.();
    };
    doc.addEventListener('pointermove', move, true);
    doc.addEventListener('pointerup', end, true);
    doc.addEventListener('pointercancel', end, true);
    this.dragCleanup = end;
  }

  /**
   * A right (or shift) drag released outside this window makes the browser fire contextmenu on whatever is under the pointer,
   * which could toggle another panel. Swallow that one event at the document's capture phase, and disarm on the next tick.
   */
  private armContextGuard(): void {
    this.disarmContextGuard();
    const doc = document;
    const h = (ev: Event): void => { ev.preventDefault(); ev.stopImmediatePropagation(); this.disarmContextGuard(); };
    doc.addEventListener('contextmenu', h, true);
    this.ctxTimer = setTimeout(() => this.disarmContextGuard(), 0);
    this.ctxOff = () => doc.removeEventListener('contextmenu', h, true);
  }

  private disarmContextGuard(): void {
    if (this.ctxTimer !== null) { clearTimeout(this.ctxTimer); this.ctxTimer = null; }
    this.ctxOff?.();
    this.ctxOff = null;
  }

  private beginMove(e: PointerEvent): void {
    if (!this.root || (e.button !== undefined && e.button !== 0)) return;
    e.preventDefault();
    const sx = e.clientX; const sy = e.clientY;
    const start = { ...this.geo };
    this.track((m) => {
      const pw = this.d.parent.clientWidth || window.innerWidth;
      const ph = this.d.parent.clientHeight || window.innerHeight;
      const p = clampWindowPosition(start.left + m.clientX - sx, start.top + m.clientY - sy, start.width, start.height, pw, ph);
      this.geo.left = p.x; this.geo.top = p.y;
      this.root!.style.left = `${p.x}px`; this.root!.style.top = `${p.y}px`;
    });
  }

  private save(): void {
    if (!this.root || !this.d.storage) return;
    const v: Saved = { left: this.geo.left, top: this.geo.top, width: this.geo.width, height: this.geo.height, dist: this.o.dist, pitch: this.o.pitch, floorMode: this.mode };
    try { this.d.storage.setItem(dungeon3dStorageKey(this.d.scope()), JSON.stringify(v)); } catch { /* storage blocked: still works this session */ }
  }
}
