/**
 * CombatOverlay: the pooled screen-space DOM layer for floating combat numbers, debuff icon rows and health bars.
 *
 * Performance rules (the reason this is not a few `appendChild` calls):
 *  - Nothing is built until the first number, row or bar; with every toggle off `frame()` returns before it touches the host.
 *  - Elements are pooled: a number that expires, or is dropped by a cap, goes back to a free list and is reused.
 *  - A target's anchor is projected once per frame however many numbers or icons hang from it.
 *  - Every style write skips when the rounded value is unchanged, so a still scene writes nothing.
 *  - `frame()` never reads layout (no getBoundingClientRect, no offset*): the host passes a cached viewport.
 *  - The root is `pointer-events: none` and nothing inside sets it back, so clicks reach the 3D world. A debuff icon's
 *    name shows through a host-fed pointer position (`setPointer`) tested against the icon rects laid out this frame.
 */
import type { CameraMatrices, PointOut } from '@ac/world-geom/cameraMatrices.js';
import { NAMETAG_FONT_FACE } from '../../scene/Nametags.js';
import { HIT_INERT_ATTR } from '../../ui/DatTooltip.js';
import { ZLayer } from '../../ui/ZIndexRegistry.js';
import {
  CHOOSE_INTERVAL_MS, CT_COLOR, CT_CRIT_KEYS_MS, CT_CRIT_PX, CT_CRIT_SHAKE_PX, CT_CRIT_STAMP_SCALE, CT_FONT_PX, CT_HIT_PX,
  CT_HOLD_FRACTION, CT_LIFE_MS, CT_MAX_PER_TARGET, CT_MISS_PX, CT_POOL_MAX, CT_RISE_PX, CT_SMALL_FONT_PX, CT_STAMP_MS,
  CT_STAMP_SCALE, CT_DESIGN_HEIGHT_PX, CT_SCALE_MAX, CT_SCALE_MIN, DEBUFF_BLINK_MS, DEBUFF_BLINK_PERIOD_MS, DEBUFF_GAP_PX, DEBUFF_ICON_PX,
  DEBUFF_MAX_ICONS, DEBUFF_MAX_ROWS, DEBUFF_RANGE_M, HP_BAR_BACKING, HP_BAR_DIVIDER_COLOR, HP_BAR_DIVIDER_PX,
  HP_BAR_DIVIDERS, HP_BAR_FILLS, HP_BAR_GAP_PX, HP_BAR_HEIGHT_PX, HP_BAR_MAX,
  HP_BAR_OUTLINE_COLOR, HP_BAR_OUTLINE_PX, HP_BAR_RADIUS_PX, HP_BAR_RANGE_M, HP_BAR_WIDTH_PX,
} from './constants.js';
import type { CombatOverlayToggles } from './combatOverlaySettings.js';
import { debuffOverride } from './debuffOverrides.js';
import type { DebuffStore } from './debuffStore.js';
import { firstPersonAnchor, projectToScreen, type ScreenPoint } from './headAnchor.js';
import type { HealthBarSource } from './healthBars.js';
import { NearestN } from './nearestN.js';
import type { CombatTextEvent, DebuffSlot, Vec3Like } from './types.js';

const ROOT_ID = 'dw-combat-overlay';
const NUMBER_FONT = `'Space Grotesk', ${NAMETAG_FONT_FACE}`;
const MISS_FONT = `'Inter', ${NAMETAG_FONT_FACE}`;
const CT_TEXT_SHADOW = '0 2px 0 rgba(0,0,0,.85), 0 0 3px rgba(0,0,0,.8), -1px 0 rgba(0,0,0,.6), 1px 0 rgba(0,0,0,.6)';
// Vite only bundles `new URL(<string or template literal>, import.meta.url)`: a bare identifier as the first argument is left
// as is and 404s in a production build (a test pins this). Space Grotesk goes through the template form; Inter, which the
// front door already ships, is an inline literal.
const fontUrl = (file: string): string => new URL(`./fonts/${file}`, import.meta.url).href;
const STYLE_ID = 'dw-combat-overlay-style';
/** One stylesheet for the whole overlay, injected once into the document head: the two self-hosted faces (see NOTICE.md) and the rule either side of a miss. */
function overlayCss(): string {
  const spaceGrotesk = fontUrl('space-grotesk-latin-700-normal.woff2');
  const inter = new URL('../frontdoor/fonts/inter-latin-wght-normal.woff2', import.meta.url).href;
  return `@font-face{font-family:'Space Grotesk';font-style:normal;font-weight:700;font-display:swap;src:url('${spaceGrotesk}') format('woff2')}
@font-face{font-family:'Inter';font-style:normal;font-weight:100 900;font-display:swap;src:url('${inter}') format('woff2')}
#${ROOT_ID} [data-dw-miss]::before,#${ROOT_ID} [data-dw-miss]::after{content:'';display:inline-block;width:calc(24px * var(--dw-ct-s,1) * var(--dw-ct-k,1));height:calc(2px * var(--dw-ct-s,1) * var(--dw-ct-k,1));background:currentColor;vertical-align:middle;margin:0 0.5em;box-shadow:0 2px 0 rgba(0,0,0,.85),0 0 3px rgba(0,0,0,.8)}
#${ROOT_ID} [data-dw-miss]::after{margin-left:0.28em}`;
}

/** The player-facing gap: a number over a debuff row starts this far above the anchor the row stands on. */
const ROW_NUMBER_LIFT_PX = 24;
export const Z_RENORMALISE_AT = 1e6;
const ICON_RETRY_MS = 2000;
/** Estimated tooltip height (12 px text, 2 px padding, 1 px border), for clamping without a layout read. */
const TIP_EST_H_PX = 20;
const ICON_PITCH_PX = DEBUFF_ICON_PX + DEBUFF_GAP_PX;
const RANGE2 = DEBUFF_RANGE_M * DEBUFF_RANGE_M;
const HP_RANGE2 = HP_BAR_RANGE_M * HP_BAR_RANGE_M;
const NO_URL_BG = '#808080';

export interface CombatOverlayHost {
  document: Document;
  /** The world camera's matrices, current for this frame (the same two arrays every call is fine). */
  camera(): CameraMatrices;
  /** CACHED by the host, never measured per frame. */
  viewport(): { left: number; top: number; width: number; height: number };
  selfGuid(): number;
  selectedGuid(): number;
  isFirstPerson(): boolean;
  selfPos(out: Vec3Like): boolean;
  /** World head anchor, nametag stack included. */
  anchorOf(guid: number, out: Vec3Like): boolean;
  /** The object's ORIGIN (feet), the point the Nametags 35 m rule measures from; selfPos is the matching self point. */
  originOf(guid: number, out: Vec3Like): boolean;
  iconUrl(spellId: number): string | null;
  /** The spell's own name for the hover text; absent or null leaves the icon without one. Overrides win over it. */
  spellName?(spellId: number): string | null;
}

export interface NumberMotion { risePx: number; opacity: number; scale: number; dxPx: number; alive: boolean }

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/**
 * The whole motion of one number at `ageMs` ("Stamp, constant-speed rise"). Stamp, 0 to 60 ms: scale 1.8 to 1.0 (a crit
 * 2.6 to 0.95) while opacity goes 0 to 1. A crit then settles: scale 1.05 at 96 ms and 1.0 at 132 ms, with a sideways
 * shake of -3 px at 96, +3 px at 132 and 0 at 168. Rise: from 60 ms to the end of the 1200 ms life, 0 to 130 px at
 * constant speed (no easing). Opacity holds 1 until 72% of the life, then falls linearly to 0.
 */
export function numberMotion(ageMs: number, crit: boolean, out: NumberMotion): void {
  const age = ageMs > 0 ? ageMs : 0;
  out.alive = age < CT_LIFE_MS;
  const a = age < CT_LIFE_MS ? age : CT_LIFE_MS;
  out.risePx = a <= CT_STAMP_MS ? 0 : CT_RISE_PX * (a - CT_STAMP_MS) / (CT_LIFE_MS - CT_STAMP_MS);
  const holdEnd = CT_LIFE_MS * CT_HOLD_FRACTION;
  out.opacity = a < CT_STAMP_MS ? a / CT_STAMP_MS : a <= holdEnd ? 1 : Math.max(0, 1 - (a - holdEnd) / (CT_LIFE_MS - holdEnd));
  out.dxPx = 0;
  if (a < CT_STAMP_MS) {
    out.scale = crit ? lerp(CT_CRIT_STAMP_SCALE, 0.95, a / CT_STAMP_MS) : lerp(CT_STAMP_SCALE, 1, a / CT_STAMP_MS);
    return;
  }
  if (!crit) { out.scale = 1; return; }
  const [k0, k1, k2, k3] = CT_CRIT_KEYS_MS;
  if (a < k1) { out.scale = lerp(0.95, 1.05, (a - k0) / (k1 - k0)); out.dxPx = lerp(0, -CT_CRIT_SHAKE_PX, (a - k0) / (k1 - k0)); }
  else if (a < k2) { out.scale = lerp(1.05, 1, (a - k1) / (k2 - k1)); out.dxPx = lerp(-CT_CRIT_SHAKE_PX, CT_CRIT_SHAKE_PX, (a - k1) / (k2 - k1)); }
  else { out.scale = 1; out.dxPx = a < k3 ? lerp(CT_CRIT_SHAKE_PX, 0, (a - k2) / (k3 - k2)) : 0; }
}

/** Whether a debuff icon is drawn at `remainingMs`: always until the last 5 s, then 250 ms on, 250 ms off, on first. */
export function blinkOn(remainingMs: number): boolean {
  if (!(remainingMs <= DEBUFF_BLINK_MS)) return true; // far off, Infinity (no expiry) and NaN
  return Math.floor((DEBUFF_BLINK_MS - remainingMs) / DEBUFF_BLINK_PERIOD_MS) % 2 === 0;
}

/** What was last written to an element, so an unchanged value costs nothing. NaN and '' never match a real value. */
interface StyleCache {
  display: string; tx: number; ty: number; sc: number; op: number; z: number;
  color: string; fs: number; fw: string; bg: string; text: string;
}
const newCache = (display: string): StyleCache =>
  ({ display, tx: NaN, ty: NaN, sc: NaN, op: NaN, z: NaN, color: '', fs: NaN, fw: '', bg: '', text: '' });

interface NumberSlot {
  el: HTMLElement; c: StyleCache;
  bornMs: number; crit: boolean; seq: number;
  /** Fixed at spawn: 24 px when a row stood under the number then, else 0. A row appearing later never moves a number in flight. */
  liftPx: number;
  /** The 1080p font size (before the screen-height factor); the live size is basePx x ctScale. */
  basePx: number;
}

interface IconView { el: HTMLElement; c: StyleCache; spellId: number; url: string | null; urlSet: boolean }

interface RowView {
  el: HTMLElement; c: StyleCache;
  icons: IconView[];
  chip: HTMLElement; chipC: StyleCache;
  /** The `+N` the chip shows, so an unchanged count builds no string. */
  chipExtra: number;
}

interface BarView {
  el: HTMLElement; c: StyleCache;
  fill: HTMLElement;
  dividers: HTMLElement[];
  /** What the fill and the sizes were last written for. */
  fillScale: number; color: string; k: number;
}

interface Target {
  guid: number;
  bar: BarView | null;
  barChosenId: number;
  barShown: boolean;
  nums: NumberSlot[];
  row: RowView | null;
  anchor: ScreenPoint;
  anchorOk: boolean;
  anchorFrame: number;
  chosenId: number;
  rowShown: boolean;
}

interface IconUrlEntry { url: string | null; retryAtMs: number }

/** Nothing hangs from the target, so it can go back to the pool. */
const idle = (t: Target): boolean => t.nums.length === 0 && !t.row && !t.bar;

function hasLive(slots: readonly DebuffSlot[], nowMs: number): boolean {
  for (let i = 0; i < slots.length; i++) if (slots[i].expiresAtMs > nowMs) return true;
  return false;
}

export class CombatOverlay {
  readonly stats = { liveNumbers: 0, rows: 0, elementsCreated: 0, styleWrites: 0 };

  private toggles: CombatOverlayToggles = { debuffIcons: true, combatText: true, healthBars: false };
  private root: HTMLElement | null = null;
  private rootHidden = false;
  private disposed = false;
  private readonly hits: Array<{ x: number; y: number; name: string }> = [];
  private hitCount = 0;
  private ptrX = 0; private ptrY = 0; private ptrOn = false;
  private tip: HTMLElement | null = null;
  private tipShown = false; private tipText = ''; private tipX = NaN; private tipY = NaN;

  private readonly targets = new Map<number, Target>();
  private readonly targetList: Target[] = [];
  private readonly targetPool: Target[] = [];
  private readonly numberPool: NumberSlot[] = [];
  private readonly rowPool: RowView[] = [];
  private liveRows = 0;
  private seq = 0;
  private zCounter = 0;

  private frameNo = 0;
  private vpLeft = 0; private vpTop = 0; private vpW = 0; private vpH = 0;
  /** Screen-height factor for every number pixel value (specified at 1080p), recomputed only when the cached viewport height changes. */
  private ctScale = 1; private ctScaleForH = NaN; private ctScaleWritten = NaN;
  private cam: CameraMatrices | null = null;
  private selfG = 0;
  private firstPerson = false;

  // Scratch, allocated once.
  private readonly scratch: PointOut = { x: 0, y: 0, z: 0 };
  private readonly world: Vec3Like = { x: 0, y: 0, z: 0 };
  private readonly selfWorld: Vec3Like = { x: 0, y: 0, z: 0 };
  private readonly motion: NumberMotion = { risePx: 0, opacity: 1, scale: 1, dxPx: 0, alive: true };

  // Debuff row choice (4 Hz).
  private chooseId = 0;
  private lastChooseMs = -Infinity;
  private lastChooseVersion = -1;
  private lastChooseSelected = -1;
  private lastChooseStore: DebuffStore | null = null;
  private readonly nearest = new NearestN();
  private readonly chosen: number[] = [];

  // Health bar choice (4 Hz, and at once when the source's signature changes).
  private readonly barPool: BarView[] = [];
  private liveBars = 0;
  private barChooseId = 0;
  private lastBarChooseMs = -Infinity;
  private lastBarSignature = 0;
  private lastBarSelected = -1;
  private lastBarSource: HealthBarSource | null = null;
  private readonly barChosen: number[] = [];
  private barSelected = 0;
  private barSelfGuid = 0;
  /** Set only while choosing, for offerBar. */
  private choosing: HealthBarSource | null = null;
  private readonly offerBar = (guid: number): void => {
    if (guid === this.barSelfGuid || guid === this.barSelected) return;
    const f = this.choosing!.fractionOf(guid);
    if (f > 0 && f < 1) this.offerIfNear(guid, HP_RANGE2);
  };

  private readonly iconUrls = new Map<number, IconUrlEntry>();

  private readonly zRenormaliseAt: number;

  /** `opts.zRenormaliseAt` is a test seam; the default is `Z_RENORMALISE_AT`. */
  constructor(private readonly host: CombatOverlayHost, opts: { zRenormaliseAt?: number } = {}) {
    this.zRenormaliseAt = opts.zRenormaliseAt ?? Z_RENORMALISE_AT;
  }

  setToggles(t: CombatOverlayToggles): void {
    this.toggles = { debuffIcons: t.debuffIcons, combatText: t.combatText, healthBars: t.healthBars };
    if (!t.combatText) this.destroyNumbers();
    if (!t.debuffIcons) this.destroyRows();
    if (!t.healthBars) this.destroyBars();
    if (!t.combatText && !t.debuffIcons && !t.healthBars && this.root) {
      // Nothing left to draw: take the empty layer out of the page too.
      this.root.remove();
      this.root = null;
      this.dropTip();
      this.rootHidden = false;
    }
  }

  /** s = viewport height / 1080, clamped to [0.75, 2]; from the host's cached viewport, so no layout read. */
  private refreshScale(): void {
    if (this.vpH !== this.ctScaleForH) {
      this.ctScaleForH = this.vpH;
      this.ctScale = Math.min(CT_SCALE_MAX, Math.max(CT_SCALE_MIN, this.vpH / CT_DESIGN_HEIGHT_PX));
    }
    if (this.root && this.ctScaleWritten !== this.ctScale) {
      this.root.style.setProperty('--dw-ct-s', String(this.ctScale));
      this.ctScaleWritten = this.ctScale;
      this.stats.styleWrites++;
    }
  }

  private setFontPx(s: NumberSlot): void {
    const fs = Math.round(s.basePx * this.ctScale * 100) / 100;
    if (s.c.fs !== fs) { s.el.style.fontSize = `${fs}px`; s.c.fs = fs; this.stats.styleWrites++; }
  }

  spawn(targetGuid: number, ev: CombatTextEvent, nowMs: number): void {
    if (this.disposed || !this.toggles.combatText) return;
    targetGuid >>>= 0; // one key per creature however the caller signed it
    if (this.vpH === 0) { const vp = this.host.viewport(); this.vpH = vp.height; } // spawned before the first frame
    this.ensureRoot();
    this.refreshScale();
    const t = this.targetFor(targetGuid);
    if (t.nums.length >= CT_MAX_PER_TARGET) this.releaseNumber(t.nums.shift()!);
    if (this.stats.liveNumbers >= CT_POOL_MAX) this.dropOldestAnywhere();
    const s = this.acquireNumber();
    const muted = ev.kind === 'evade' || ev.kind === 'resist';
    const text = muted ? (ev.kind === 'evade' ? 'Evade' : 'Resist') : ev.kind === 'heal' ? `+${ev.amount}` : String(ev.amount);
    const color = muted ? CT_COLOR.muted : ev.crit ? CT_COLOR.crit : ev.kind === 'heal' ? CT_COLOR.heal : CT_COLOR.damage;
    const crit = ev.crit && !muted;
    s.bornMs = nowMs;
    s.crit = crit;
    s.seq = ++this.seq;
    s.liftPx = (t.rowShown ? ROW_NUMBER_LIFT_PX : 0) + this.barLiftPx(t);
    if (s.c.text !== text) { s.el.textContent = text; s.c.text = text; }
    if (s.c.color !== color) { s.el.style.color = color; s.c.color = color; this.stats.styleWrites++; }
    const base = muted ? CT_MISS_PX : crit ? CT_CRIT_PX : CT_HIT_PX;
    s.basePx = ev.small ? base * CT_SMALL_FONT_PX / CT_FONT_PX : base;
    this.setFontPx(s);
    // The face: numbers are Space Grotesk 700, misses Inter 800 uppercase with a rule either side (the data-dw-miss CSS).
    const fw = muted ? (ev.small ? 'miss-small' : 'miss') : 'num';
    if (s.c.fw !== fw) {
      const st = s.el.style;
      st.fontFamily = muted ? MISS_FONT : NUMBER_FONT;
      st.fontWeight = muted ? '800' : '700';
      st.textTransform = muted ? 'uppercase' : 'none';
      st.letterSpacing = muted ? '0.22em' : ''; // '' clears it (the 'normal' keyword is dropped by happy-dom and left the miss spacing behind)
      if (muted) { s.el.setAttribute('data-dw-miss', ''); st.setProperty('--dw-ct-k', ev.small ? String(Math.round(CT_SMALL_FONT_PX / CT_FONT_PX * 10000) / 10000) : '1'); }
      else { s.el.removeAttribute('data-dw-miss'); st.removeProperty('--dw-ct-k'); }
      s.c.fw = fw; this.stats.styleWrites++;
    }
    this.setZ(s, ++this.zCounter);
    t.nums.push(s);
    this.stats.liveNumbers++;
    if (this.zCounter > this.zRenormaliseAt) this.renormaliseZ();
  }

  forget(guid: number): void {
    const t = this.targets.get(guid >>> 0);
    if (!t) return;
    this.releaseTarget(t);
  }

  frame(nowMs: number, debuffs: DebuffStore | null, hidden: boolean, health: HealthBarSource | null = null): void {
    if (this.disposed) return;
    this.hitCount = 0; // the icon rects are rebuilt each frame, so a vanished icon stops answering at once
    this.frameInner(nowMs, debuffs, hidden, health);
    this.updateTooltip();
  }

  /**
   * The pointer in client px (the host's mousemove over the game canvas), or null when it left. Only stored: the
   * hit-test and the tooltip run in the next `frame()`, so mousemove costs one assignment and work stays on frames.
   */
  setPointer(x: number, y: number): void { this.ptrX = x; this.ptrY = y; this.ptrOn = true; }
  clearPointer(): void { this.ptrOn = false; }

  /** The name of the debuff icon laid out under the client point, or null. Uses the rects of the last `frame()`. */
  hoverName(x: number, y: number): string | null {
    for (let i = this.hitCount - 1; i >= 0; i--) {
      const h = this.hits[i];
      if (x >= h.x && x < h.x + DEBUFF_ICON_PX && y >= h.y && y < h.y + DEBUFF_ICON_PX) return h.name;
    }
    return null;
  }

  private addHit(x: number, y: number, name: string | null): void {
    if (name === null) return;
    const h = this.hits[this.hitCount] ?? (this.hits[this.hitCount] = { x: 0, y: 0, name: '' });
    h.x = x; h.y = y; h.name = name;
    this.hitCount++;
  }

  /** The tooltip element goes with its root; every cache that described it is reset so a rebuilt one is positioned again. */
  private dropTip(): void {
    this.tip = null; this.tipShown = false; this.tipText = ''; this.tipX = NaN; this.tipY = NaN;
  }

  private updateTooltip(): void {
    const name = this.ptrOn && !this.rootHidden ? this.hoverName(this.ptrX, this.ptrY) : null;
    if (name === null) {
      if (this.tip && this.tipShown) { this.tip.style.display = 'none'; this.tipShown = false; this.stats.styleWrites++; }
      return;
    }
    if (!this.root) return;
    if (!this.tip) {
      const el = this.make('div');
      el.setAttribute('data-dw-tip', '');
      const s = el.style;
      s.position = 'absolute'; s.left = '0'; s.top = '0';
      s.pointerEvents = 'none';
      s.display = 'none';
      s.padding = '2px 6px';
      s.background = 'rgba(0,0,0,0.85)';
      s.color = '#fff';
      s.font = `12px ${NAMETAG_FONT_FACE}`;
      s.whiteSpace = 'nowrap';
      s.border = '1px solid #555';
      s.borderRadius = '3px';
      this.root.appendChild(el);
      this.tip = el;
    }
    if (this.tipText !== name) { this.tip.textContent = name; this.tipText = name; }
    // Kept inside the viewport without reading layout: the size is estimated from the text (12 px font, about 7 px a glyph).
    const estW = name.length * 7 + 14;
    let tx = Math.round(this.ptrX + 12), ty = Math.round(this.ptrY + 18);
    const right = this.vpLeft + this.vpW, bottom = this.vpTop + this.vpH;
    if (tx + estW > right) tx = right - estW;
    if (tx < this.vpLeft) tx = this.vpLeft;
    if (ty + TIP_EST_H_PX > bottom) ty = Math.round(this.ptrY - 6 - TIP_EST_H_PX);
    if (ty < this.vpTop) ty = this.vpTop;
    if (tx !== this.tipX || ty !== this.tipY) { this.tip.style.transform = `translate(${tx}px, ${ty}px)`; this.tipX = tx; this.tipY = ty; this.stats.styleWrites++; }
    if (!this.tipShown) { this.tip.style.display = ''; this.tipShown = true; this.stats.styleWrites++; }
  }

  private frameInner(nowMs: number, debuffs: DebuffStore | null, hidden: boolean, health: HealthBarSource | null): void {
    const wantRows = this.toggles.debuffIcons && debuffs !== null && debuffs.size > 0;
    const wantText = this.toggles.combatText && this.stats.liveNumbers > 0;
    if (!wantRows) { if (this.liveRows > 0) this.releaseAllRows(); this.stats.rows = 0; }
    const wantBars = this.toggles.healthBars && health !== null;
    if (!wantBars && this.liveBars > 0) this.releaseAllBars();
    if (!wantText && !wantRows && !wantBars) return;

    this.frameNo++;
    if (wantRows) this.chooseIfDue(nowMs, debuffs!);
    if (wantBars) this.chooseBarsIfDue(nowMs, health!);
    if (this.targetList.length === 0) { this.stats.rows = 0; return; }

    if (this.root && hidden !== this.rootHidden) {
      this.rootHidden = hidden;
      this.root.style.display = hidden ? 'none' : '';
      this.stats.styleWrites++;
    }
    if (!hidden) {
      const vp = this.host.viewport();
      this.vpLeft = vp.left; this.vpTop = vp.top; this.vpW = vp.width; this.vpH = vp.height;
      this.refreshScale();
      this.cam = this.host.camera();
      this.selfG = this.host.selfGuid();
      this.firstPerson = this.host.isFirstPerson();
      if (wantBars) this.barSelected = this.host.selectedGuid();
    }

    let rowsShown = 0;
    for (let i = this.targetList.length - 1; i >= 0; i--) {
      const t = this.targetList[i];
      t.rowShown = false;
      t.barShown = false;
      // Hidden: the root is display:none already, so bars, rows and numbers are left as they are (numbers still age).
      // The bar goes first: the row stands on it.
      if (t.bar && !hidden && !this.updateBar(t, t.bar, health!)) this.setDisplay(t.bar.el, t.bar.c, 'none');
      if (t.row && !hidden && !this.updateRow(t, t.row, debuffs!, nowMs)) this.hideRow(t.row);
      if (t.rowShown) rowsShown++;
      if (t.nums.length > 0) this.updateNumbers(t, nowMs, hidden);
      if (idle(t)) this.recycleTarget(t);
    }
    this.stats.rows = rowsShown;
  }

  /** Drops every live number, row and bar; pooled elements stay for reuse. */
  clear(): void {
    for (let i = this.targetList.length - 1; i >= 0; i--) this.releaseTarget(this.targetList[i]);
    this.stats.rows = 0;
  }

  dispose(): void {
    this.clear();
    this.numberPool.length = 0;
    this.rowPool.length = 0;
    this.barPool.length = 0;
    this.root?.remove();
    this.root = null;
    this.dropTip();
    this.disposed = true;
  }

  // --- DOM -----------------------------------------------------------------------------------------------------

  private make(tag: string): HTMLElement {
    this.stats.elementsCreated++;
    return this.host.document.createElement(tag);
  }

  private ensureRoot(): void {
    if (this.root) return;
    const r = this.make('div');
    r.id = ROOT_ID;
    const s = r.style;
    s.position = 'fixed';
    s.top = '0'; s.right = '0'; s.bottom = '0'; s.left = '0';
    s.pointerEvents = 'none';
    s.zIndex = String(ZLayer.COMBAT_OVERLAY);
    s.overflow = 'hidden';
    s.userSelect = 'none';
    const doc = this.host.document;
    if (!doc.getElementById(STYLE_ID)) { // once per document, not per root: a rebuilt root must not re-register the @font-face rules
      const css = doc.createElement('style'); // not counted in stats.elementsCreated: it is the stylesheet, not a pooled element
      css.id = STYLE_ID;
      css.textContent = overlayCss();
      (doc.head ?? doc.documentElement).appendChild(css);
    }
    this.ctScaleWritten = NaN; // a rebuilt root has no --dw-ct-s yet
    (doc.body ?? doc.documentElement).appendChild(r);
    this.root = r;
    this.rootHidden = false;
    this.refreshScale();
  }

  // --- numbers -------------------------------------------------------------------------------------------------

  private acquireNumber(): NumberSlot {
    const pooled = this.numberPool.pop();
    if (pooled) return pooled;
    const el = this.make('div');
    el.setAttribute('data-dw-ct', '');
    el.setAttribute(HIT_INERT_ATTR, ''); // pointer-events:none, a text-only leaf
    const s = el.style;
    s.position = 'absolute';
    s.left = '0'; s.top = '0';
    s.display = 'none';
    s.whiteSpace = 'nowrap';
    s.pointerEvents = 'none';
    s.fontFamily = NUMBER_FONT;
    s.textShadow = CT_TEXT_SHADOW;
    s.setProperty('translate', '-50% -100%');
    s.transformOrigin = '50% 100%'; // a crit scales up from its bottom edge, so it never sinks onto the row below
    s.willChange = 'transform, opacity';
    this.root!.appendChild(el);
    return { el, c: newCache('none'), bornMs: 0, crit: false, seq: 0, liftPx: 0, basePx: 0 };
  }

  private releaseNumber(s: NumberSlot): void {
    this.setDisplay(s.el, s.c, 'none');
    this.numberPool.push(s);
    this.stats.liveNumbers--;
  }

  private dropOldestAnywhere(): void {
    let best: Target | null = null;
    let bestSeq = Infinity;
    for (let i = 0; i < this.targetList.length; i++) {
      const t = this.targetList[i];
      if (t.nums.length > 0 && t.nums[0].seq < bestSeq) { bestSeq = t.nums[0].seq; best = t; }
    }
    if (best) this.releaseNumber(best.nums.shift()!);
  }

  private updateNumbers(t: Target, nowMs: number, hidden: boolean): void {
    const ok = !hidden && this.anchorOf(t);
    const m = this.motion;
    const k = this.ctScale;
    const baseX = t.anchor.x + this.vpLeft;
    const baseY = t.anchor.y + this.vpTop;
    let w = 0;
    for (let i = 0; i < t.nums.length; i++) {
      const s = t.nums[i];
      numberMotion(nowMs - s.bornMs, s.crit, m);
      if (!m.alive) { this.releaseNumber(s); continue; }
      t.nums[w++] = s;
      if (hidden) continue;
      if (!ok) { this.setDisplay(s.el, s.c, 'none'); continue; }
      this.setTransform(s.el, s.c, baseX + m.dxPx * k, baseY - s.liftPx - m.risePx * k, m.scale);
      this.setFontPx(s);
      this.setOpacity(s.el, s.c, m.opacity);
      this.setDisplay(s.el, s.c, '');
    }
    t.nums.length = w;
  }

  private setZ(s: NumberSlot, z: number): void {
    if (s.c.z === z) return;
    s.c.z = z;
    s.el.style.zIndex = String(z);
    this.stats.styleWrites++;
  }

  /** Counts past 1e6: renumber every live number 1..n in spawn order and restart the counter after them. */
  private renormaliseZ(): void {
    const live: NumberSlot[] = [];
    for (const t of this.targetList) for (const s of t.nums) live.push(s);
    live.sort((a, b) => a.seq - b.seq);
    for (let i = 0; i < live.length; i++) this.setZ(live[i], i + 1);
    this.zCounter = live.length;
  }

  // --- debuff rows ---------------------------------------------------------------------------------------------

  /** Picks the rows to draw: the selection at any range, then the nearest within 35 m, at most 24, 4 times a second. */
  private chooseIfDue(nowMs: number, debuffs: DebuffStore): void {
    const sel = this.host.selectedGuid();
    if (nowMs - this.lastChooseMs < CHOOSE_INTERVAL_MS && debuffs === this.lastChooseStore
      && debuffs.version === this.lastChooseVersion && sel === this.lastChooseSelected) return;
    this.lastChooseMs = nowMs;
    this.lastChooseStore = debuffs;
    this.lastChooseVersion = debuffs.version;
    this.lastChooseSelected = sel;

    const self = this.host.selfGuid();
    const haveSelf = this.host.selfPos(this.selfWorld);
    this.chosen.length = 0;
    let selIn = false;
    if (sel !== 0 && sel !== self && hasLive(debuffs.entriesOf(sel), nowMs) && this.host.anchorOf(sel, this.world)) {
      this.chosen.push(sel);
      selIn = true;
    }
    this.nearest.reset(DEBUFF_MAX_ROWS - (selIn ? 1 : 0));
    if (haveSelf) {
      for (const guid of debuffs.guids()) {
        if (guid === self || guid === sel) continue;
        if (!hasLive(debuffs.entriesOf(guid), nowMs)) continue; // expired locally, not yet pruned by the host
        this.offerIfNear(guid, RANGE2);
      }
    }
    for (let i = 0; i < this.nearest.count; i++) this.chosen.push(this.nearest.guids[i]);

    this.chooseId++;
    for (let i = 0; i < this.chosen.length; i++) {
      const t = this.targetFor(this.chosen[i]);
      t.chosenId = this.chooseId;
      if (!t.row) { this.ensureRoot(); t.row = this.acquireRow(); this.liveRows++; }
    }
    for (let i = this.targetList.length - 1; i >= 0; i--) {
      const t = this.targetList[i];
      if (t.row && t.chosenId !== this.chooseId) {
        this.releaseRowOf(t);
        if (idle(t)) this.recycleTarget(t);
      }
    }
  }

  /** Offers a drawn creature within range to the nearest-N choice; the distance is origin to origin from selfWorld. */
  private offerIfNear(guid: number, range2: number): void {
    if (!this.host.anchorOf(guid, this.world)) return; // visibility gate only
    if (!this.host.originOf(guid, this.world)) return;
    const dx = this.world.x - this.selfWorld.x, dy = this.world.y - this.selfWorld.y, dz = this.world.z - this.selfWorld.z;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 <= range2) this.nearest.offer(guid, d2);
  }

  // --- health bars ---------------------------------------------------------------------------------------------

  /** Picks the bars: the selection at any range, then the nearest HURT creatures within 35 m, at most 24. */
  private chooseBarsIfDue(nowMs: number, health: HealthBarSource): void {
    const sel = this.host.selectedGuid();
    const signature = health.signature();
    if (nowMs - this.lastBarChooseMs < CHOOSE_INTERVAL_MS && health === this.lastBarSource
      && signature === this.lastBarSignature && sel === this.lastBarSelected) return;
    this.lastBarChooseMs = nowMs;
    this.lastBarSource = health;
    this.lastBarSignature = signature;
    this.lastBarSelected = sel;

    const haveSelf = this.host.selfPos(this.selfWorld);
    this.barChosen.length = 0;
    const selIn = sel !== 0 && health.fractionOf(sel) > 0 && this.host.anchorOf(sel, this.world);
    if (selIn) this.barChosen.push(sel);
    this.nearest.reset(HP_BAR_MAX - (selIn ? 1 : 0));
    if (haveSelf) {
      this.barSelfGuid = this.host.selfGuid();
      this.barSelected = sel;
      this.choosing = health;
      health.forEachHurt(this.offerBar);
      this.choosing = null;
    }
    for (let i = 0; i < this.nearest.count; i++) this.barChosen.push(this.nearest.guids[i]);

    this.barChooseId++;
    for (let i = 0; i < this.barChosen.length; i++) {
      const t = this.targetFor(this.barChosen[i]);
      t.barChosenId = this.barChooseId;
      if (!t.bar) { this.ensureRoot(); t.bar = this.acquireBar(); this.liveBars++; }
    }
    for (let i = this.targetList.length - 1; i >= 0; i--) {
      const t = this.targetList[i];
      if (t.bar && t.barChosenId !== this.barChooseId) {
        this.releaseBarOf(t);
        if (idle(t)) this.recycleTarget(t);
      }
    }
  }

  private acquireBar(): BarView {
    const pooled = this.barPool.pop();
    if (pooled) return pooled;
    const el = this.make('div');
    el.setAttribute('data-dw-hp', '');
    el.setAttribute(HIT_INERT_ATTR, ''); // pointer-events:none on the bar; its fill and dividers inherit it
    const s = el.style;
    s.position = 'absolute';
    s.left = '0'; s.top = '0';
    s.display = 'none';
    s.boxSizing = 'border-box';
    s.overflow = 'hidden';
    s.background = HP_BAR_BACKING;
    s.borderStyle = 'solid';
    s.borderColor = HP_BAR_OUTLINE_COLOR;
    s.pointerEvents = 'none';
    s.willChange = 'transform';
    const fill = this.make('div');
    fill.setAttribute('data-dw-hp-fill', '');
    const f = fill.style;
    f.position = 'absolute';
    f.left = '0'; f.top = '0'; f.width = '100%'; f.height = '100%';
    f.transformOrigin = '0 0';
    el.appendChild(fill);
    // After the fill in document order, so they draw over both the filled and the empty part.
    const dividers = HP_BAR_DIVIDERS.map(() => {
      const d = this.make('div');
      d.setAttribute('data-dw-hp-mark', '');
      const ds = d.style;
      ds.position = 'absolute';
      ds.top = '0'; ds.height = '100%';
      ds.width = `${HP_BAR_DIVIDER_PX}px`;
      ds.background = HP_BAR_DIVIDER_COLOR;
      el.appendChild(d);
      return d;
    });
    this.root!.appendChild(el);
    return { el, c: newCache('none'), fill, dividers, fillScale: NaN, color: '', k: NaN };
  }

  /** How far a shown bar lifts what stands on it: its height plus the gap; 0 when none is shown. */
  private barLiftPx(t: Target): number {
    return t.barShown ? Math.round(HP_BAR_HEIGHT_PX * this.ctScale) + Math.round(HP_BAR_GAP_PX * this.ctScale) : 0;
  }

  /** Draws one target's bar; false when it has none to show or its anchor is off screen. */
  private updateBar(t: Target, b: BarView, health: HealthBarSource): boolean {
    const f = health.fractionOf(t.guid);
    // A creature that healed to full keeps its bar only while selected.
    if (!(f > 0) || (f >= 1 && t.guid !== this.barSelected) || !this.anchorOf(t)) return false;

    const k = this.ctScale;
    const width = Math.round(HP_BAR_WIDTH_PX * k), height = Math.round(HP_BAR_HEIGHT_PX * k);
    if (b.k !== k) {
      b.k = k;
      b.el.style.width = `${width}px`;
      b.el.style.height = `${height}px`;
      const outline = Math.max(1, Math.round(HP_BAR_OUTLINE_PX * k));
      b.el.style.borderWidth = `${outline}px`;
      b.el.style.borderRadius = `${Math.round(HP_BAR_RADIUS_PX * k)}px`;
      // Each starts on a whole pixel of the inner width (the fill's box), never on a percentage.
      const inner = width - 2 * outline;
      for (let i = 0; i < b.dividers.length; i++) b.dividers[i].style.left = `${Math.round(inner * HP_BAR_DIVIDERS[i] - HP_BAR_DIVIDER_PX / 2)}px`;
      this.stats.styleWrites++;
    }
    const scale = Math.round(f * 1000) / 1000;
    if (b.fillScale !== scale) { b.fillScale = scale; b.fill.style.transform = `scaleX(${scale})`; this.stats.styleWrites++; }
    let quarter = 0; // how many dividers the fill has reached
    while (quarter < HP_BAR_DIVIDERS.length && f >= HP_BAR_DIVIDERS[quarter]) quarter++;
    const color = HP_BAR_FILLS[quarter];
    if (b.color !== color) { b.color = color; b.fill.style.background = color; this.stats.styleWrites++; }
    this.setTransform(b.el, b.c, t.anchor.x + this.vpLeft - width / 2, t.anchor.y + this.vpTop - height, 1);
    this.setDisplay(b.el, b.c, '');
    t.barShown = true;
    return true;
  }

  private releaseBarOf(t: Target): void {
    const b = t.bar;
    if (!b) return;
    this.setDisplay(b.el, b.c, 'none');
    this.barPool.push(b);
    t.bar = null;
    t.barShown = false;
    this.liveBars--;
  }

  private releaseAllBars(): void {
    for (let i = this.targetList.length - 1; i >= 0; i--) {
      const t = this.targetList[i];
      if (!t.bar) continue;
      this.releaseBarOf(t);
      if (idle(t)) this.recycleTarget(t);
    }
    this.lastBarSource = null;
  }

  private acquireRow(): RowView {
    const pooled = this.rowPool.pop();
    if (pooled) return pooled;
    const el = this.make('div');
    el.setAttribute('data-dw-row', '');
    el.setAttribute(HIT_INERT_ATTR, ''); // pointer-events:none on the row; its chip and icons inherit it (none sets it back)
    const s = el.style;
    s.position = 'absolute';
    s.left = '0'; s.top = '0';
    s.display = 'none';
    s.height = `${DEBUFF_ICON_PX}px`;
    s.pointerEvents = 'none';
    s.willChange = 'transform';
    const chip = this.make('div');
    chip.setAttribute('data-dw-chip', '');
    const cs = chip.style;
    cs.position = 'absolute';
    cs.top = '0';
    cs.display = 'none';
    cs.width = `${DEBUFF_ICON_PX}px`;
    cs.height = `${DEBUFF_ICON_PX}px`;
    cs.lineHeight = `${DEBUFF_ICON_PX}px`;
    cs.textAlign = 'center';
    cs.fontSize = '11px';
    cs.color = '#fff';
    cs.background = 'rgba(0,0,0,0.55)';
    cs.fontFamily = NAMETAG_FONT_FACE;
    el.appendChild(chip);
    this.root!.appendChild(el);
    return { el, c: newCache('none'), icons: [], chip, chipC: newCache('none'), chipExtra: -1 };
  }

  private releaseRowOf(t: Target): void {
    const r = t.row;
    if (!r) return;
    this.hideRow(r);
    this.rowPool.push(r);
    t.row = null;
    t.rowShown = false;
    this.liveRows--;
  }

  private releaseAllRows(): void {
    for (let i = this.targetList.length - 1; i >= 0; i--) {
      const t = this.targetList[i];
      if (!t.row) continue;
      this.releaseRowOf(t);
      if (idle(t)) this.recycleTarget(t);
    }
    this.lastChooseStore = null;
  }

  private hideRow(r: RowView): void { this.setDisplay(r.el, r.c, 'none'); }

  /** Draws one target's row; false when it has nothing live to show or its anchor is off screen. */
  private updateRow(t: Target, r: RowView, debuffs: DebuffStore, nowMs: number): boolean {
    const slots = debuffs.entriesOf(t.guid);
    let live = 0;
    for (let i = 0; i < slots.length; i++) if (slots[i].expiresAtMs > nowMs) live++;
    if (live === 0 || !this.anchorOf(t)) return false;

    const shown = live < DEBUFF_MAX_ICONS ? live : DEBUFF_MAX_ICONS;
    const extra = live - shown;
    // The last `shown` live slots in registry (wire) order, the rightmost being the last listed: find where they start, then walk forward.
    let start = slots.length;
    for (let need = shown; need > 0 && start > 0;) { start--; if (slots[start].expiresAtMs > nowMs) need--; }
    const rowX = Math.round(t.anchor.x + this.vpLeft - ((shown + (extra > 0 ? 1 : 0)) * ICON_PITCH_PX - DEBUFF_GAP_PX) / 2);
    const rowTop = t.anchor.y + this.vpTop - DEBUFF_ICON_PX - this.barLiftPx(t);
    const rowY = Math.round(rowTop);
    let k = 0;
    for (let i = start; i < slots.length && k < shown; i++) {
      const slot = slots[i];
      const remaining = slot.expiresAtMs - nowMs;
      if (!(remaining > 0)) continue;
      const v = this.iconView(r, k);
      const over = debuffOverride(slot.spellId);
      if (v.spellId !== slot.spellId) { v.spellId = slot.spellId; v.el.setAttribute('data-spell', String(slot.spellId)); }
      const url = over ? over.iconUrl : this.urlFor(slot.spellId, nowMs);
      this.addHit(rowX + k * ICON_PITCH_PX, rowY, over ? over.name : (this.host.spellName?.(slot.spellId) ?? null));
      if (!v.urlSet || v.url !== url) {
        v.url = url; v.urlSet = true;
        if (url !== null) v.el.setAttribute('src', url); else v.el.removeAttribute('src');
        const bg = url !== null ? 'transparent' : NO_URL_BG;
        if (v.c.bg !== bg) { v.el.style.background = bg; v.c.bg = bg; this.stats.styleWrites++; }
      }
      this.setOpacity(v.el, v.c, blinkOn(remaining) ? 1 : 0);
      this.setDisplay(v.el, v.c, '');
      k++;
    }
    for (let i = k; i < r.icons.length; i++) this.setDisplay(r.icons[i].el, r.icons[i].c, 'none');

    if (extra > 0) {
      if (r.chipExtra !== extra) { r.chip.textContent = `+${extra}`; r.chipExtra = extra; }
      if (r.chipC.tx !== shown) { r.chip.style.left = `${shown * ICON_PITCH_PX}px`; r.chipC.tx = shown; this.stats.styleWrites++; }
      this.setDisplay(r.chip, r.chipC, '');
    } else {
      this.setDisplay(r.chip, r.chipC, 'none');
    }

    const slotsWide = shown + (extra > 0 ? 1 : 0);
    const width = slotsWide * ICON_PITCH_PX - DEBUFF_GAP_PX;
    this.setTransform(r.el, r.c, t.anchor.x + this.vpLeft - width / 2, rowTop, 1);
    this.setDisplay(r.el, r.c, '');
    t.rowShown = true;
    return true;
  }

  private iconView(r: RowView, i: number): IconView {
    const have = r.icons[i];
    if (have) return have;
    const el = this.make('img');
    el.setAttribute('alt', '');
    el.setAttribute('draggable', 'false');
    const s = el.style;
    s.position = 'absolute';
    s.top = '0';
    s.left = `${i * ICON_PITCH_PX}px`;
    s.width = `${DEBUFF_ICON_PX}px`;
    s.height = `${DEBUFF_ICON_PX}px`;
    s.display = 'none';
    s.pointerEvents = 'none';
    r.el.insertBefore(el, r.chip);
    const v: IconView = { el, c: newCache('none'), spellId: -1, url: null, urlSet: false };
    r.icons.push(v);
    return v;
  }

  /**
   * Icon URL per spell id, asked again at most every 2 s whether the last answer was a hit or a miss: the host answers a
   * bare fallback icon (non-null) while a streamed dat file is still arriving, and a permanent cache would keep it. The
   * host's own cache makes the repeat ask cheap, and updateRow swaps the src when the answer changes.
   */
  private urlFor(spellId: number, nowMs: number): string | null {
    const e = this.iconUrls.get(spellId);
    if (e && nowMs < e.retryAtMs) return e.url;
    const url = this.host.iconUrl(spellId);
    if (e) { e.url = url; e.retryAtMs = nowMs + ICON_RETRY_MS; }
    else this.iconUrls.set(spellId, { url, retryAtMs: nowMs + ICON_RETRY_MS });
    return url;
  }

  // --- targets -------------------------------------------------------------------------------------------------

  private targetFor(guid: number): Target {
    let t = this.targets.get(guid);
    if (t) return t;
    t = this.targetPool.pop() ?? {
      guid, nums: [], row: null, bar: null, barChosenId: -1, barShown: false, anchor: { x: 0, y: 0, visible: false }, anchorOk: false, anchorFrame: -1, chosenId: -1, rowShown: false,
    };
    t.guid = guid;
    t.anchorFrame = -1;
    t.chosenId = -1;
    t.barChosenId = -1;
    t.barShown = false;
    t.rowShown = false;
    this.targets.set(guid, t);
    this.targetList.push(t);
    return t;
  }

  private recycleTarget(t: Target): void {
    this.targets.delete(t.guid);
    const i = this.targetList.indexOf(t);
    if (i >= 0) { this.targetList[i] = this.targetList[this.targetList.length - 1]; this.targetList.pop(); }
    this.targetPool.push(t);
  }

  private releaseTarget(t: Target): void {
    for (let i = 0; i < t.nums.length; i++) this.releaseNumber(t.nums[i]);
    t.nums.length = 0;
    this.releaseRowOf(t);
    this.releaseBarOf(t);
    this.recycleTarget(t);
  }

  /** Projects the target's anchor once per frame; the first-person self anchor is a fixed point, not a projection. */
  private anchorOf(t: Target): boolean {
    if (t.anchorFrame === this.frameNo) return t.anchorOk;
    t.anchorFrame = this.frameNo;
    let ok: boolean;
    if (t.guid === this.selfG && this.firstPerson) {
      firstPersonAnchor(this.vpW, this.vpH, t.anchor);
      ok = true;
    } else if (this.cam && this.host.anchorOf(t.guid, this.world)) {
      ok = projectToScreen(this.world, this.cam, this.vpW, this.vpH, this.scratch, t.anchor);
    } else {
      ok = false;
    }
    t.anchorOk = ok;
    return ok;
  }

  // --- teardown by feature -------------------------------------------------------------------------------------

  private destroyNumbers(): void {
    for (let i = this.targetList.length - 1; i >= 0; i--) {
      const t = this.targetList[i];
      for (let j = 0; j < t.nums.length; j++) this.releaseNumber(t.nums[j]);
      t.nums.length = 0;
      if (idle(t)) this.recycleTarget(t);
    }
    for (const s of this.numberPool) s.el.remove();
    this.numberPool.length = 0;
  }

  private destroyRows(): void {
    this.releaseAllRows();
    for (const r of this.rowPool) r.el.remove();
    this.rowPool.length = 0;
    this.stats.rows = 0;
  }

  private destroyBars(): void {
    this.releaseAllBars();
    for (const b of this.barPool) b.el.remove();
    this.barPool.length = 0;
  }

  // --- the one place a style is written ------------------------------------------------------------------------

  private setDisplay(el: HTMLElement, c: StyleCache, v: '' | 'none'): void {
    if (c.display === v) return;
    c.display = v;
    el.style.display = v;
    this.stats.styleWrites++;
  }

  /** Whole pixels and a milli-scale: a move under half a pixel writes nothing. */
  private setTransform(el: HTMLElement, c: StyleCache, x: number, y: number, scale: number): void {
    const rx = Math.round(x), ry = Math.round(y), rs = Math.round(scale * 1000) / 1000;
    if (c.tx === rx && c.ty === ry && c.sc === rs) return;
    c.tx = rx; c.ty = ry; c.sc = rs;
    el.style.transform = `translate(${rx}px, ${ry}px) scale(${rs})`;
    this.stats.styleWrites++;
  }

  private setOpacity(el: HTMLElement, c: StyleCache, o: number): void {
    const ro = Math.round(o * 100) / 100;
    if (c.op === ro) return;
    c.op = ro;
    el.style.opacity = String(ro);
    this.stats.styleWrites++;
  }
}
