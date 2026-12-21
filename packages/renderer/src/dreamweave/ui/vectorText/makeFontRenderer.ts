/**
 * Sharp text, part 3: the one place a font renderer is chosen. DreamWeave gets the vector renderer (which still
 * draws the bitmap text until its faces load, and for a font with no known family); every other edition gets
 * ACFontRenderer, exactly as before. Nothing calls this yet.
 */
import type { ACFont } from '@ac/dat-parser/file-types/ACFont.js';
import { ACFontRenderer } from '../../../ui/ACFontRenderer.js';
import { vectorUiTextAvailable } from '../../edition.js';
import type { VectorTextEnv } from './env.js';
import { VectorFontRenderer } from './VectorFontRenderer.js';

export function makeFontRenderer(font: ACFont, env?: VectorTextEnv): ACFontRenderer {
  return vectorUiTextAvailable() ? new VectorFontRenderer(font, env) : new ACFontRenderer(font);
}
