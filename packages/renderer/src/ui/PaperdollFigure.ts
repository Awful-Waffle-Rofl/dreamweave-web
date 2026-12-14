/**
 * The local player's figure for the paperdoll's acgl2 view (A4.8c.3; `UIHost.paperdollFigure`). The player has no ServerObject, so the figure is the model's setup,
 * scale and DRAWN look, with the look's appearance (`ServerObjectManager.appearanceOf`) computed again only when it can have changed: the drawn ObjDesc is another
 * object (a new look), or the model was rebuilt in place (streamed files landed under the same look object, so the earlier appearance may have been built
 * from palettes that were not resident yet).
 */
import type { FeedAppearance } from '../dreamweave/acgl2/objectFeed.js';
import type { AppearanceData } from '../models/AppearanceOverrides.js';
import type { PaperdollFigureSource } from './UIHost.js';
import type { ExamineFigureSource } from './ExamineCreatureView.js';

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

export interface ExamineFigureDeps {
  /** The local player's guid, or null before login. */
  selfGuid(): number | null;
  /** The paperdoll's figure source (`createPaperdollFigureSource`). */
  paperdollFigure(): PaperdollFigureSource | null;
  /** The motion table's default-state part frames (`ExamineFigurePoser.restFrames`). */
  restFrames(motionTableId: number): ExamineFigureSource['frames'];
  /** The local player's motion table. */
  selfMotionTableId(): number;
  /** Every other guid: the ServerObject's own figure, its motion table and its live part frames, or null for an object that is gone. */
  other(guid: number): { figure: ExamineFigureSource['figure']; motionTableId: number; liveFrames: ExamineFigureSource['frames'] } | null;
}

/**
 * The examine portrait's figure for `guid` (`UIHost.examineFigureOf`). The local player has no ServerObject, so its figure is the paperdoll's (the model's setup, scale and
 * drawn look) posed in its motion table's default state; null before the model is built. Any other guid is `other`'s figure, posed the same way: the motion table's rest
 * frames win (BUG.examine-copies-live-pose: a creature examined mid-run shows no live frame), and its live frames only stand in when the table has none.
 */
export function createExamineFigureSource(d: ExamineFigureDeps): (guid: number) => ExamineFigureSource | null {
  return (guid) => {
    const self = d.selfGuid();
    if (self !== null && guid === self) {
      const f = d.paperdollFigure();
      if (!f) return null;
      return { figure: { setupId: f.setupId, objScale: f.objScale, desc: f.desc, appearance: f.appearance }, frames: d.restFrames(d.selfMotionTableId()) };
    }
    const o = d.other(guid);
    if (!o) return null;
    return { figure: o.figure, frames: d.restFrames(o.motionTableId) ?? o.liveFrames };
  };
}
