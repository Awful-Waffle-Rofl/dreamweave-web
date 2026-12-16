/**
 * The examine portrait drawn by acgl2 (A4.8c.4): the examined object's figure on the host's `creatureViews` seam (dreamweave/acgl2/creatureViews.ts) (no other
 * draw exists). The camera is framed from the figure's own bounding box (`figureBoundsAc`, via `boundsOf`: its Setup, part changes, the part frames the view is posed
 * with and the GfxObj vertex boxes; `examineCameraPosition`, retail's `BasicCreatureExamineUI::Init @ 004ab9c0`). No scene graph is built for it.
 *
 * Contract (shared with the paperdoll, chargen and barber wirings): a view comes from `views.open('examine')`, reopened by
 * `if (view === null || view.closed) view = views.open('examine')`; a null view, a missing figure, a refused figure or a false from `draw` all end as
 * `false` here, and the caller then leaves the canvas empty (`blankViewCanvas`). There is no fallback.
 *
 * One view, created lazily, closed with the panel (`close`). The part frames handed to the view are a snapshot COPY, kept in buffers this object reuses.
 */
import type { Acgl2CreatureViews, CreatureFigure, CreatureView } from '../dreamweave/acgl2/creatureViews.js';
import type { FeedFrame } from '../dreamweave/acgl2/objectFeed.js';
import { EXAMINE_HEADING_DEG, EXAMINE_LIGHT_DIRECTION, EXAMINE_LIGHT_INTENSITY, examineCameraPosition } from './CreatureViewCamera.js';

/** What the host knows of an examined object: its figure (Setup, scale, ObjDesc, dress, its own translucencyOriginal) and the part frames to pose it with. */
export interface ExamineFigureSource {
  figure: CreatureFigure;
  /** Indexed by Setup part index, AC axes. Valid until the host's next step: `ExamineAcgl2View` copies it at once. */
  frames: ArrayLike<FeedFrame | null | undefined> | null;
}

export interface ExamineAcgl2Deps {
  /** The host's views (`UIHost.creatureViews`), read on every draw. */
  views(): Acgl2CreatureViews | null | undefined;
  /** The examined object's figure source, or null (the local player has no ServerObject; an object that is gone). */
  figureOf(guid: number): ExamineFigureSource | null | undefined;
  /** The figure's framing box (`UIHost.figureBoundsOf`): AC axes [minX, minY, minZ, maxX, maxY, maxZ] of the figure at `frames`, headed `headingDeg`, seeded at the origin; false when it has none. */
  boundsOf(figure: CreatureFigure, frames: ExamineFigureSource['frames'], headingDeg: number, out: number[]): boolean;
}

interface MutableFrame {
  origin: { x: number; y: number; z: number };
  orientation: { x: number; y: number; z: number; w: number };
}

export class ExamineAcgl2View {
  private view: CreatureView | null = null;
  private readonly pool: MutableFrame[] = [];
  private readonly snapshot: Array<FeedFrame | null> = [];
  private readonly box: number[] = [0, 0, 0, 0, 0, 0];
  private readonly min: [number, number, number] = [0, 0, 0];
  private readonly max: [number, number, number] = [0, 0, 0];

  constructor(private readonly deps: ExamineAcgl2Deps) {}

  /**
   * Draw `guid`'s figure into `canvas`, the camera framed from the AC bounding box of the headed figure at the pose it is drawn in. False: nothing was drawn and the
   * caller leaves the canvas empty (`blankViewCanvas`).
   */
  draw(canvas: HTMLCanvasElement, guid: number): boolean {
    const views = this.deps.views();
    if (!views) return false;
    const src = this.deps.figureOf(guid);
    if (!src) return false;
    // The box before the view: a figure with no Setup or geometry makes no viewport.
    const frames = this.copyFrames(src.frames);
    if (!this.deps.boundsOf(src.figure, frames, EXAMINE_HEADING_DEG, this.box)) return false;
    if (this.view === null || this.view.closed) this.view = views.open('examine');
    const view = this.view;
    if (view === null) return false;
    if (!view.setFigure(src.figure)) return false;
    if (!view.setPose(frames, EXAMINE_HEADING_DEG)) return false;
    const b = this.box;
    this.min[0] = b[0]; this.min[1] = b[1]; this.min[2] = b[2];
    this.max[0] = b[3]; this.max[1] = b[4]; this.max[2] = b[5];
    view.setCamera(examineCameraPosition(this.min, this.max, canvas.width, canvas.height));
    view.setLight(EXAMINE_LIGHT_DIRECTION, EXAMINE_LIGHT_INTENSITY);
    return view.draw(canvas);
  }

  /** The panel closed, or the session ended: give the viewport back. */
  close(): void {
    const v = this.view;
    this.view = null;
    v?.close();
  }

  /** A copy of `src` in this object's own buffers (the host's array is rewritten by its next step). */
  private copyFrames(src: ArrayLike<FeedFrame | null | undefined> | null): ArrayLike<FeedFrame | null> | null {
    if (!src) return null;
    const n = src.length, out = this.snapshot, pool = this.pool;
    while (pool.length < n) pool.push({ origin: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } });
    out.length = n;
    for (let i = 0; i < n; i++) {
      const f = src[i];
      if (!f) { out[i] = null; continue; }
      const c = pool[i];
      c.origin.x = f.origin.x; c.origin.y = f.origin.y; c.origin.z = f.origin.z;
      c.orientation.x = f.orientation.x; c.orientation.y = f.orientation.y; c.orientation.z = f.orientation.z; c.orientation.w = f.orientation.w;
      out[i] = c;
    }
    return out;
  }
}
