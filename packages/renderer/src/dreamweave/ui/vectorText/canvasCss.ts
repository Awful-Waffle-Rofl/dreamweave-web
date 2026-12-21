/**
 * On-screen (CSS) size of a text canvas.
 *
 * A text canvas normally holds one backing pixel per CSS pixel, so its `.width` / `.height` ARE its CSS size.
 * A canvas whose backing store is sized to devicePixelRatio stamps its CSS size in `data-dw-css-w` /
 * `data-dw-css-h`; every reader that wants layout pixels goes through this helper instead of reading
 * `.width` / `.height` directly, so both kinds of canvas lay out the same.
 */
export const DW_CSS_W = 'dwCssW';
export const DW_CSS_H = 'dwCssH';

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
