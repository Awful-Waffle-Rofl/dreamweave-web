/**
 * Sharp text, part 4: the one place a font renderer is chosen. DreamWeave gets the vector renderer, which draws the
 * bitmap text until its faces load, for a font with no known family, and whenever the player's text setting asks
 * for the bitmap (textMode.ts: Classic, or Auto at ratio 1); every other edition gets ACFontRenderer, exactly as
 * before. The setting is read by the renderer itself, so changing it redraws existing text in place with no swap.
 */
import type { ACFont } from '@ac/dat-parser/file-types/ACFont.js';
import { ACFontRenderer } from '../../../ui/ACFontRenderer.js';
import { vectorUiTextAvailable } from '../../edition.js';
import type { VectorTextEnv } from './env.js';
import { textElementCssSize } from './canvasCss.js';
import { FAMILY_CSS_STACK } from './faces.js';
import type { TextModeSource } from './textMode.js';
import { VectorFontRenderer } from './VectorFontRenderer.js';

export function makeFontRenderer(font: ACFont, env?: VectorTextEnv, mode?: TextModeSource): ACFontRenderer {
  return vectorUiTextAvailable() ? new VectorFontRenderer(font, env, mode) : new ACFontRenderer(font);
}

/**
 * Stop a font renderer listening for ratio, face and setting changes when the game lets it go. Only a vector
 * renderer has anything to stop (and it also stops on its own once collected); safe on any renderer, or null.
 */
export function disposeFontRenderer(renderer: ACFontRenderer | null | undefined): void {
  if (renderer instanceof VectorFontRenderer) renderer.dispose();
}

/**
 * The CSS font-family stack a run drawn by `renderer` right now was drawn with, for the invisible text layer laid
 * over it (chat selection), or undefined when it was drawn from the bitmap (the layer's default family stays).
 */
export function selectionFontFamily(renderer: ACFontRenderer | null | undefined): string | undefined {
  return renderer instanceof VectorFontRenderer && renderer.vectorActive && renderer.vectorFamily
    ? FAMILY_CSS_STACK[renderer.vectorFamily]
    : undefined;
}

/**
 * Ready a canvas the caller owns, and draws itself with `renderer.renderToCanvas` (a HUD readout), for text: with a vector
 * renderer its backing store becomes ceil(css * dpr) with the CSS-px transform set (sharp at any zoom), or css px again when
 * the setting wants bitmap. The CSS size is the canvas's inline style size, else its own size. Returns that CSS size to
 * lay the text out in; for any other renderer the canvas is left alone and its own size is returned (as it always was).
 */
export function prepareReadoutCanvas(renderer: ACFontRenderer | null | undefined, canvas: HTMLCanvasElement): { width: number; height: number } {
  if (!(renderer instanceof VectorFontRenderer)) return { width: canvas.width, height: canvas.height };
  const css = textElementCssSize(canvas);
  const width = css.width > 0 ? css.width : canvas.width;
  const height = css.height > 0 ? css.height : canvas.height;
  renderer.prepareCanvas(canvas, width, height);
  return { width, height };
}
