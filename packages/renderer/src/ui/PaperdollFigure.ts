/**
 * The local player's figure for the paperdoll's acgl2 view (A4.8c.3; `UIHost.paperdollFigure`). The player has no ServerObject, so the figure is the model's setup,
 * scale and DRAWN look, with the look's appearance (`ServerObjectManager.appearanceOf`) computed again only when it can have changed: the drawn ObjDesc is another
 * object (a new look), or the model was rebuilt in place (streamed files landed under the same look object, so the earlier appearance may have been built
 * from palettes that were not resident yet).
 */
import type { FeedAppearance } from '../dreamweave/acgl2/objectFeed.js';
import type { AppearanceData } from '../models/AppearanceOverrides.js';
import type { PaperdollFigureSource } from './UIHost.js';

export interface PaperdollFigureDeps {
  setupId(): number;
  /** The model's scale (its ObjScale), 0 or absent when there is no model. */
  modelScale(): number | null;
  /** The look the model shows now (`playerAppearanceDrawn`). */
  drawn(): AppearanceData | null;
  /** `playerModelRebuilds`. */
  rebuilds(): number;
  appearanceOf(desc: AppearanceData): FeedAppearance | null;
}

export function createPaperdollFigureSource(d: PaperdollFigureDeps): () => PaperdollFigureSource | null {
  const now: PaperdollFigureSource = { setupId: 0, objScale: 1, desc: { animPartChanges: [], textureChanges: [], subPalettes: [] }, appearance: null };
  let desc: object | null = null;
  let rebuilds = -1;
  return () => {
    const app = d.drawn();
    const scale = d.modelScale();
    const setupId = d.setupId();
    if (scale === null || !app || !setupId) return null;
    now.setupId = setupId;
    now.objScale = scale || 1;
    const r = d.rebuilds();
    if (desc !== app || rebuilds !== r) {
      desc = app;
      rebuilds = r;
      now.desc = app;
      now.appearance = d.appearanceOf(app);
    }
    return now;
  };
}
