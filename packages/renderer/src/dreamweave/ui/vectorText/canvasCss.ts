/**
 * On-screen (CSS) size of a text canvas.
 *
 * A text canvas normally holds one backing pixel per CSS pixel, so its `.width` / `.height` ARE its CSS size.
 * A canvas whose backing store is sized to devicePixelRatio stamps its CSS size in `data-dw-css-w` /
 * `data-dw-css-h`; every reader that wants layout pixels goes through this helper instead of reading
 * `.width` / `.height` directly, so both kinds of canvas lay out the same.
 */
import { vectorUiTextAvailable } from '../../edition.js';

export const DW_CSS_W = 'dwCssW';
export const DW_CSS_H = 'dwCssH';
/** `data-dw-vtext`: set to '1' on a canvas the vector renderer sized to devicePixelRatio. */
export const DW_VTEXT = 'dwVtext';
/** `data-dw-pix`: set to '1' on a text canvas whose consumer wants it `pixelated` while it holds bitmap text. */
export const DW_PIX = 'dwPix';

export function textCanvasCssSize(c: HTMLCanvasElement): { width: number; height: number } {
  const w = c.dataset?.[DW_CSS_W];
  const h = c.dataset?.[DW_CSS_H];
  if (w !== undefined && h !== undefined && w !== '' && h !== '') {
    const cw = Number(w);
    const ch = Number(h);
    if (Number.isFinite(cw) && Number.isFinite(ch)) return { width: cw, height: ch };
  }
  return { width: c.width, height: c.height };
}

/**
 * A text element's size in CSS px: its inline `style.width` / `style.height` when set, else the canvas's CSS size
 * (0 for a non-canvas element with no inline size).
 */
export function textElementCssSize(el: HTMLElement): { width: number; height: number } {
  const isCanvas = el.tagName === 'CANVAS';
  const css = isCanvas ? textCanvasCssSize(el as HTMLCanvasElement) : { width: 0, height: 0 };
  return {
    width: parseFloat(el.style.width) || css.width || 0,
    height: parseFloat(el.style.height) || css.height || 0,
  };
}

/** The inline CSS width / height strings a box laid over a text canvas takes: the canvas's own style, else its CSS size in px. */
export function textCanvasCssStyle(canvas: HTMLCanvasElement): { width: string; height: string } {
  const css = textCanvasCssSize(canvas);
  return { width: canvas.style.width || `${css.width}px`, height: canvas.style.height || `${css.height}px` };
}

/**
 * Set `image-rendering` on a text canvas the way a consumer wants it: a bitmap canvas (one backing pixel per CSS
 * pixel) is `pixelated`, as it always was; a vector canvas (`data-dw-vtext`, backing sized to devicePixelRatio) is
 * `auto`, because `pixelated` would turn its smooth glyph edges into blocks whenever the browser rescales it.
 * In the DreamWeave edition the canvas also remembers that its consumer wanted `pixelated` (`data-dw-pix`), so the
 * renderer can restore it when it redraws the canvas in place as bitmap text (the Classic setting, or Auto back at
 * ratio 1); other editions keep their DOM as it was.
 */
export function applyTextImageRendering(canvas: HTMLCanvasElement): void {
  if (vectorUiTextAvailable()) canvas.dataset[DW_PIX] = '1';
  canvas.style.imageRendering = canvas.dataset[DW_VTEXT] === '1' ? 'auto' : 'pixelated';
}
