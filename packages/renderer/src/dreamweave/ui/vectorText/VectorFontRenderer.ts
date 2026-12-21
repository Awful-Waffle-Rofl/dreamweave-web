/**
 * Sharp text, part 3: draw the dat bitmap fonts' text with real fonts at devicePixelRatio.
 *
 * ACFontRenderer lays text out from the dat's per-glyph metrics and blits glyph bitmaps at one backing pixel
 * per CSS pixel, so browser zoom blurs it. This subclass keeps ALL of that layout and changes only how pixels
 * are made:
 *
 *  - INVARIANT: layout and metric methods (layoutText, measureText, wrapText, wrapLines, layoutWrappedRuns,
 *    getChar, lineHeight, outlinePadding ...) are never overridden, so a string wraps, centres and hit-tests
 *    exactly as in retail. Each glyph is drawn with fillText at the pen position the dat layout gives it.
 *  - Canvases are made with a backing store of ceil(css * dpr) per axis, stamped with their CSS size
 *    (canvasCss.ts) and sized in CSS px by style.
 *  - A canvas this renderer produced is remembered (weakly) with a replay of the call that made it. When the
 *    device pixel ratio changes, or the bundled faces finish loading, every still-attached canvas is drawn again
 *    IN PLACE (same element), and the onHeal listeners fire so label and chat paths repaint.
 *  - Until the faces have loaded, for a font with no known family, or when the player's text setting asks for the
 *    bitmap (Classic, or Auto at ratio 1: textMode.ts), text takes the bitmap path unchanged. A change of that
 *    setting redraws the remembered canvases in place, either way, and fires onHeal.
 *
 * makeFontRenderer.ts is the factory the game builds its font renderers through.
 */
import type { ACFont } from '@ac/dat-parser/file-types/ACFont.js';
import { ACFontRenderer, type TextLayout, type WrappedRun, type WrappedRunsLayout } from '../../../ui/ACFontRenderer.js';
import { DW_CSS_H, DW_CSS_W, DW_PIX, DW_VTEXT } from './canvasCss.js';
import { browserVectorTextEnv, type VectorTextEnv } from './env.js';
import { FAMILY_CSS_STACK, familyForFont, type VectorFamily } from './faces.js';
import { textModeStore, type TextModeSource } from './textMode.js';

export { DW_VTEXT };

/**
 * The text the font size is calibrated on: every letter of both cases and the digits, once each, no spaces
 * (a space's advance is a dat convention more than a face's). A glyph the dat font lacks is left out of BOTH sums.
 */
export const CALIBRATION_SAMPLE = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

/** The font size the native advances are measured at: large, so hinting at small sizes cannot skew them. */
export const CALIBRATION_PX = 100;

/**
 * The CSS font size (px) at which the browser face draws `CALIBRATION_SAMPLE` as wide as the dat font does:
 * the browser's advance scales linearly with size, so size = 100 * datSum / nativeSum. 0 when either sum is not
 * positive (nothing to calibrate on).
 */
export function calibratePx(datAdvanceSum: number, nativeAdvanceSumAt100px: number): number {
  if (!(datAdvanceSum > 0) || !(nativeAdvanceSumAt100px > 0)) return 0;
  const px = (CALIBRATION_PX * datAdvanceSum) / nativeAdvanceSumAt100px;
  return Number.isFinite(px) ? px : 0;
}

/** Everything a vector draw of this font needs, fixed once the faces are ready. */
interface Plan {
  family: VectorFamily;
  /** CSS font shorthand, e.g. `11.6px 'Palatino Linotype', 'DW Pagella', serif`. */
  cssFont: string;
}

/** Whether a glyph is drawn at all (the dat has an advance for a space; nothing is inked). */
const isInked = (code: number): boolean => code > 32 && code !== 0xa0;

/** One glyph to draw: its character and where its advance cell starts. */
interface Drawn { ch: string; pen: number }

/** The most a backing store may be on one side: Chrome, Firefox and Safari all refuse (blank canvas) past 16384 px. */
export const MAX_BACKING_SIDE = 16384;

/**
 * The most backing pixels one text canvas may hold: 4096 x 4096 = 16.7 M, the limit of iOS Safari, which silently
 * draws nothing on a canvas over it (desktop browsers allow far more, so this is the binding one). No text label
 * comes near it; it stops a huge wrapped text at a high ratio from asking for a canvas that would come out blank.
 */
export const MAX_BACKING_AREA = 4096 * 4096;

/**
 * The backing store for a `cssW` x `cssH` canvas at `dpr`: ceil(css * dpr) per axis, unless that passes
 * MAX_BACKING_SIDE or MAX_BACKING_AREA, in which case the ratio itself is lowered (the same on both axes, so text is
 * not squashed) until it fits. Where the area is what limits it, each side is floored instead of ceiled so that
 * width * height <= MAX_BACKING_AREA exactly; the caller's backing/css transform absorbs the difference. The canvas
 * is still shown at its CSS size, just less sharp.
 */
export function backingSize(cssW: number, cssH: number, dpr: number): { width: number; height: number } {
  let k = dpr;
  k = Math.min(k, MAX_BACKING_SIDE / cssW, MAX_BACKING_SIDE / cssH, Math.sqrt(MAX_BACKING_AREA / (cssW * cssH)));
  let width = Math.min(MAX_BACKING_SIDE, Math.max(1, Math.ceil(cssW * k)));
  let height = Math.min(MAX_BACKING_SIDE, Math.max(1, Math.ceil(cssH * k)));
  if (width * height > MAX_BACKING_AREA) {
    width = Math.max(1, Math.floor(cssW * k));
    height = Math.max(1, Math.floor(cssH * k));
  }
  return { width, height };
}

type Replay = (canvas: HTMLCanvasElement) => void;

/** Run every unsubscribe in `offs` once and empty it (the cleanup for a renderer that was dropped without dispose()). */
export function releaseWatchers(offs: Array<() => void>): void {
  for (const off of offs.splice(0)) {
    try { off(); } catch { /* an unsubscribe must not stop the others */ }
  }
}

/**
 * A renderer nobody disposes (the streaming-miss path hands one out for a single use) is collected some time after
 * it is dropped; this unhooks its dpr, face and setting listeners then, instead of at the next event that finds its weak
 * reference empty. The held value is the unsubscribe list, which never refers back to the renderer.
 */
export const watcherRegistry: { register(target: object, held: Array<() => void>): void } | null =
  typeof FinalizationRegistry === 'function'
    ? new FinalizationRegistry<Array<() => void>>(releaseWatchers)
    : null;

export class VectorFontRenderer extends ACFontRenderer {
  private readonly dat: ACFont;
  private readonly env: VectorTextEnv;
  private readonly family: VectorFamily | null;
  private plan_: Plan | null = null;
  /** The calibration ran (after the faces settled): a failed one is not retried on every draw. */
  private planTried = false;
  /** The env.facesEpoch the plan (or its failure) was made at; a later epoch makes it stale. */
  private planEpoch = 0;
  /** The canvas the next createTextCanvas redraws in place instead of making a new one (set only during a replay). */
  private reuse: HTMLCanvasElement | null = null;
  private tracked: WeakRef<HTMLCanvasElement>[] = [];
  private readonly replays = new WeakMap<HTMLCanvasElement, Replay>();
  private sweepAt = 64;
  private readonly unwatch: Array<() => void> = [];
  private readonly mode: TextModeSource;
  /** The canvases last drawn were vector ones: a change that ends the plan still has them to redraw as bitmap. */
  private vectorDrawn = false;

  constructor(font: ACFont, env: VectorTextEnv = browserVectorTextEnv(), mode: TextModeSource = textModeStore()) {
    super(font);
    this.dat = font;
    this.env = env;
    this.mode = mode;
    this.family = familyForFont(font.id, font);
    if (this.family) {
      // Weak, so a renderer nobody holds can go; the env (one per page) outlives every renderer.
      const self = new WeakRef(this);
      const offs = this.unwatch;
      const guard = (run: (r: VectorFontRenderer) => void) => (): void => {
        const r = self.deref();
        if (r) run(r); else for (const off of offs) off();
      };
      // With no plan (faces not settled, or a calibration that failed) every canvas is a bitmap one: nothing to redraw.
      // The one exception is the setting taking vector text away (Classic, or Auto back at ratio 1): the vector canvases
      // it leaves behind are drawn again from the bitmap.
      const redrawIfChanged = (r: VectorFontRenderer): void => {
        if (r.plan() || (r.vectorDrawn && !mode.vectorWanted(env.dpr()))) r.redrawAll();
      };
      // The bundled faces are fetched only once the setting wants vector text (Classic never downloads them).
      let facesWatched = false;
      const watchFacesIfWanted = (): void => {
        if (facesWatched || !mode.vectorWanted(env.dpr())) return;
        facesWatched = true;
        offs.push(env.watchFaces(guard(redrawIfChanged)));
      };
      offs.push(env.watchDpr(guard((r) => { watchFacesIfWanted(); redrawIfChanged(r); })));
      offs.push(mode.watch(guard((r) => { watchFacesIfWanted(); redrawIfChanged(r); })));
      watchFacesIfWanted();
      watcherRegistry?.register(this, offs);
      // A heal of the glyph sheet (or a sheet loading at last) lets a Classic redraw that had to wait go ahead. The
      // block keeps `this` out of this constructor's closure context: the guard closures above share that context and
      // the env holds them, so an arrow that captured `this` here would keep every renderer alive for good. `self` is
      // the weak reference made above (the listener list is the renderer's own, so it dies with it).
      this.onHeal(() => self.deref()?.retryBitmapRedraw());
    }
  }

  /** A redraw to bitmap text was held back because the glyph sheet was not usable yet (see redrawAll). */
  private bitmapRedrawWaiting = false;

  private retryBitmapRedraw(): void {
    if (!this.bitmapRedrawWaiting || this.plan()) return;
    this.redrawAll();
  }

  /** The glyph sheet arriving can end a held-back redraw to bitmap. */
  override initSpritesheet(width: number, height: number, rgbaData: Uint8Array): void {
    super.initSpritesheet(width, height, rgbaData);
    this.retryBitmapRedraw();
  }

  /** Stop listening for dpr and face changes (a renderer that is dropped does this on its own when collected). */
  dispose(): void {
    for (const off of this.unwatch) off();
    this.unwatch.length = 0;
  }

  /** The vector family this font draws with, or null when its DID and character count name none (bitmap only). */
  get vectorFamily(): VectorFamily | null { return this.family; }

  /** True when text drawn now takes the vector path (known family, faces settled, calibration possible). */
  get vectorActive(): boolean { return this.plan() !== null; }

  /**
   * The calibrated plan, or null while the vector path is not available. Built once per face epoch, after the faces
   * settle: before that a measure would read a stand-in face, so nothing is cached and the bitmap path draws; and a
   * face that lands after the wait gave up on it (a new epoch) makes the old measure stale, so it is made again.
   */
  private plan(): Plan | null {
    if (!this.family || !this.mode.vectorWanted(this.env.dpr())) return null;
    const epoch = this.env.facesEpoch();
    if (epoch !== this.planEpoch) {
      this.planEpoch = epoch;
      this.plan_ = null;
      this.planTried = false;
    }
    if (this.plan_) return this.plan_;
    if (this.planTried || !this.env.facesReady()) return null;
    this.planTried = true;
    const stack = FAMILY_CSS_STACK[this.family];
    let dat = 0;
    let native = 0;
    for (const ch of CALIBRATION_SAMPLE) {
      if (!this.getChar(ch.charCodeAt(0))) continue;
      dat += this.measureText(ch);
      native += this.env.nativeAdvance(`${CALIBRATION_PX}px ${stack}`, ch);
    }
    const px = calibratePx(dat, native);
    if (px <= 0) return null;
    this.plan_ = { family: this.family, cssFont: `${px}px ${stack}` };
    return this.plan_;
  }

  /** Vector text needs no glyph sheet, so a font whose sheet is blank or still loading draws anyway. */
  override get isReady(): boolean {
    return this.plan() !== null || super.isReady;
  }

  /**
   * The vector path has no glyph sheet to rebuild, so a blank or lost sheet is not a reason to come back: while a
   * plan is active this is false (LayoutRenderer's heal retry timer would otherwise loop on it for good).
   */
  override get needsRebuild(): boolean {
    return this.plan() ? false : super.needsRebuild;
  }

  /** There are no tint sheets to warm on the vector path. */
  override prewarmTint(color: string, outlineColor: string | undefined, limit: number): number {
    return this.plan() ? 0 : super.prewarmTint(color, outlineColor, limit);
  }

  /**
   * The canvas for `cssW` x `cssH` layout units at `scale`. On the vector path its backing store is
   * ceil(css * dpr) per axis (backingSize caps it) and its transform maps CSS px onto it (the ratio of the two sizes, which is dpr
   * to within the rounding of ceil, so the glyphs fill the canvas exactly). During an in-place redraw it is the
   * canvas being redrawn, resized and cleared, with its element, listeners and other style kept.
   */
  protected override createTextCanvas(cssW: number, cssH: number, scale: number): HTMLCanvasElement {
    const reuse = this.reuse;
    this.reuse = null;
    const cw = Math.max(1, Math.ceil(cssW * scale));
    const ch = Math.max(1, Math.ceil(cssH * scale));
    if (!this.plan()) {
      if (!reuse) return super.createTextCanvas(cssW, cssH, scale);
      reuse.width = cw;
      reuse.height = ch;
      delete reuse.dataset[DW_CSS_W];
      delete reuse.dataset[DW_CSS_H];
      delete reuse.dataset[DW_VTEXT];
      if (reuse.dataset[DW_PIX] === '1') reuse.style.imageRendering = 'pixelated';
      return reuse;
    }
    return this.sizeForVector(reuse ?? this.env.createCanvas(), cw, ch);
  }

  /** Give `canvas` a ceil(css * dpr) backing store, its CSS-size stamps and a transform that maps CSS px onto it. */
  private sizeForVector(canvas: HTMLCanvasElement, cw: number, ch: number): HTMLCanvasElement {
    const { width: bw, height: bh } = backingSize(cw, ch, this.env.dpr());
    canvas.width = bw;   // also clears the bitmap and resets the context's transform
    canvas.height = bh;
    canvas.dataset[DW_CSS_W] = String(cw);
    canvas.dataset[DW_CSS_H] = String(ch);
    canvas.dataset[DW_VTEXT] = '1';
    this.vectorDrawn = true;
    // A consumer that set `pixelated` on it wants it back whenever the canvas holds bitmap text again.
    if (canvas.style.imageRendering === 'pixelated') canvas.dataset[DW_PIX] = '1';
    if (canvas.dataset[DW_PIX] === '1') canvas.style.imageRendering = 'auto';
    canvas.style.width = `${cw}px`;
    canvas.style.height = `${ch}px`;
    canvas.getContext('2d')?.setTransform(bw / cw, 0, 0, bh / ch, 0, 0);
    return canvas;
  }

  /**
   * Make a canvas the caller owns (a HUD readout drawn with renderToCanvas, which no createTextCanvas made) ready for
   * `cssW` x `cssH` CSS px of text: on the vector path its backing store is ceil(css * dpr) with the CSS-px transform
   * set, and `renderToCanvas` then draws sharp; on the bitmap path it is css px, as such a canvas always was. The
   * canvas is cleared, except that a bitmap canvas already this size is left for its owner to clear. Not remembered for an in-place redraw: its owner draws it again on a heal.
   */
  prepareCanvas(canvas: HTMLCanvasElement, cssW: number, cssH: number): void {
    const cw = Math.max(1, Math.ceil(cssW));
    const ch = Math.max(1, Math.ceil(cssH));
    if (this.plan()) {
      // Drawn again every update (an FPS line): when it already has this size, clear it instead of resetting the backing store.
      const { width: bw, height: bh } = backingSize(cw, ch, this.env.dpr());
      const ctx = canvas.getContext('2d');
      if (ctx && canvas.dataset[DW_VTEXT] === '1' && canvas.width === bw && canvas.height === bh
        && canvas.dataset[DW_CSS_W] === String(cw) && canvas.dataset[DW_CSS_H] === String(ch)) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, bw, bh);
        ctx.setTransform(bw / cw, 0, 0, bh / ch, 0, 0);
        return;
      }
      this.sizeForVector(canvas, cw, ch);
      return;
    }
    if (canvas.dataset[DW_VTEXT] !== '1' && canvas.width === cw && canvas.height === ch) return;   // a bitmap canvas of this size: the owner clears it
    canvas.width = cw;
    canvas.height = ch;
    delete canvas.dataset[DW_CSS_W];
    delete canvas.dataset[DW_CSS_H];
    delete canvas.dataset[DW_VTEXT];
    if (canvas.dataset[DW_PIX] === '1') canvas.style.imageRendering = 'pixelated';
  }

  /**
   * Draw `text` at (x, y) with the browser face. The glyph pen positions are the dat layout's
   * (`glyph.x - horizontalOffsetBefore` is where a glyph's advance cell starts), the baseline is the dat's
   * `baselineOffset` below the line top, and the face is sized so its advances match the dat's.
   */
  override renderToCanvas(
    ctx: CanvasRenderingContext2D,
    text: string,
    x: number,
    y: number,
    color?: string,
    outlineColor?: string,
  ): TextLayout {
    const plan = this.plan();
    if (!plan) return super.renderToCanvas(ctx, text, x, y, color, outlineColor);
    const layout = this.layoutText(text);
    const inked: Drawn[] = layout.glyphs
      .filter((g) => isInked(g.charDesc.unicode))
      .map((g) => ({ ch: String.fromCharCode(g.charDesc.unicode), pen: x + g.x - g.charDesc.horizontalOffsetBefore }));
    if (inked.length === 0) return layout;

    const baseline = y + this.dat.baselineOffset;
    ctx.save();
    try {
      ctx.font = plan.cssFont;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      if (outlineColor) this.drawOutline(ctx, inked, baseline, outlineColor);
      ctx.fillStyle = color || '#ffffff';
      for (const g of inked) ctx.fillText(g.ch, g.pen, baseline);
    } finally {
      ctx.restore();
    }
    return layout;
  }

  /**
   * The outline pass, under the text. A font with a halo surface (border pixels) gets a soft shadow in the outline
   * colour reaching its border pixels; a font without one gets a stroke that reaches 1 CSS px past the glyph (the
   * bitmap path's 8-neighbour ring reaches the same).
   */
  private drawOutline(ctx: CanvasRenderingContext2D, glyphs: ReadonlyArray<Drawn>, baseline: number, outlineColor: string): void {
    const border = Math.max(this.dat.numHorizontalBorderPixels, this.dat.numVerticalBorderPixels);
    if (this.dat.backgroundSurfaceDataId && border > 0) {
      // Canvas shadows are not transformed (HTML spec: shadowBlur and shadowOffset ignore the CTM), so the blur
      // is given in device px: border CSS px times the transform's scale.
      const k = ctx.getTransform?.().a ?? 1;
      ctx.shadowColor = outlineColor;
      ctx.shadowBlur = border * k;
      ctx.fillStyle = outlineColor;
      // Two passes: one pass of a thin glyph's shadow is too faint to read as the retail halo.
      for (let pass = 0; pass < 2; pass++) {
        for (const g of glyphs) ctx.fillText(g.ch, g.pen, baseline);
      }
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
    } else {
      ctx.strokeStyle = outlineColor;
      ctx.lineJoin = 'round';
      ctx.lineWidth = 2;   // centred on the outline: 1 CSS px shows past the fill drawn over it
      for (const g of glyphs) ctx.strokeText(g.ch, g.pen, baseline);
    }
  }

  /** renderTextToCanvas, remembered so the canvas can be redrawn in place. */
  override renderTextToCanvas(text: string, color?: string, scale = 1, outlineColor?: string): HTMLCanvasElement {
    const canvas = super.renderTextToCanvas(text, color, scale, outlineColor);
    this.track(canvas, (c) => {
      this.reuse = c;
      super.renderTextToCanvas(text, color, scale, outlineColor);
    });
    return canvas;
  }

  /** renderWrappedRunsToCanvasWithLayout (which every wrapped and multi-run render goes through), remembered the same way. */
  override renderWrappedRunsToCanvasWithLayout(
    runs: ReadonlyArray<WrappedRun>,
    maxWidth: number,
    scale = 1,
    outlineColor?: string,
    hJustify: number = 2,
  ): { canvas: HTMLCanvasElement; layout: WrappedRunsLayout } {
    const out = super.renderWrappedRunsToCanvasWithLayout(runs, maxWidth, scale, outlineColor, hJustify);
    const kept = runs.map((r) => ({ ...r }));
    this.track(out.canvas, (c) => {
      this.reuse = c;
      super.renderWrappedRunsToCanvasWithLayout(kept, maxWidth, scale, outlineColor, hJustify);
    });
    return out;
  }

  private track(canvas: HTMLCanvasElement, replay: Replay): void {
    if (!this.replays.has(canvas)) {
      this.tracked.push(new WeakRef(canvas));
      if (this.tracked.length > this.sweepAt) {
        this.tracked = this.tracked.filter((r) => r.deref() !== undefined);
        this.sweepAt = Math.max(64, this.tracked.length * 2);
      }
    }
    this.replays.set(canvas, replay);
  }

  /** How many canvases are remembered for a redraw (collected ones are only counted out when swept). */
  get trackedCanvasCount(): number { return this.tracked.filter((r) => r.deref() !== undefined).length; }

  /**
   * Draw every remembered canvas again, in place, attached or not; then tell the onHeal listeners so label and chat
   * paths that built their own pictures repaint. A detached canvas that is still alive (a hidden or cached panel's) is
   * drawn too, so it shows the right look when it is put back; these events are rare. Only a collected canvas is
   * forgotten.
   *
   * When the setting has taken vector text away but the bitmap glyph sheet is not usable yet (blank or still loading),
   * nothing is redrawn and nothing is cleared: the vector pixels stay on screen until the sheet heals or arrives,
   * which runs this again.
   */
  redrawAll(): void {
    if (!this.plan() && !super.isReady) {
      this.bitmapRedrawWaiting = true;
      return;
    }
    this.bitmapRedrawWaiting = false;
    const before = this.tracked;
    this.tracked = [];
    for (const ref of before) {
      const canvas = ref.deref();
      if (!canvas) continue;
      const replay = this.replays.get(canvas);
      if (!replay) continue;
      this.tracked.push(ref);
      try {
        replay(canvas);
      } catch (e) {
        console.warn('[AC] vector text redraw failed:', e);
      } finally {
        this.reuse = null;
      }
    }
    this.vectorDrawn = this.plan() !== null;
    this.fireHeal();
  }
}
