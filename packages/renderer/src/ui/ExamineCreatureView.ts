/**
 * The examine portrait drawn by acgl2 (A4.8c.4): the examined object's figure on the host's `creatureViews` seam (dreamweave/acgl2/creatureViews.ts) (no other
 * draw exists). The host's clone of the examined mesh stays, on the CPU only: its bounding box frames the camera (`examineCameraPosition`, retail's
 * `BasicCreatureExamineUI::Init @ 004ab9c0`) until acgl2 can give the box itself (C1b, which owns the model build, retires the clone).
 *
 * Contract (shared with the paperdoll, chargen and barber wirings): a view comes from `views.open('examine')`, reopened by
 * `if (view === null || view.closed) view = views.open('examine')`; a null view, a missing figure, a refused figure or a false from `draw` all end as
 * `false` here, and the caller then leaves the canvas empty (`blankViewCanvas`). There is no fallback.
 *
 * One view, created lazily, closed with the panel (`close`). The part frames handed to the view are a snapshot COPY, kept in buffers this object reuses.
 */
import type { Acgl2CreatureViews, CreatureFigure, CreatureView } from '../dreamweave/acgl2/creatureViews.js';
import type { FeedFrame } from '../dreamweave/acgl2/objectFeed.js';
import { EXAMINE_HEADING_DEG, EXAMINE_LIGHT_DIRECTION, EXAMINE_LIGHT_INTENSITY, examineCameraPosition, type AcVec3 } from './CreatureViewCamera.js';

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
}

interface MutableFrame {
  origin: { x: number; y: number; z: number };
  orientation: { x: number; y: number; z: number; w: number };
}

export class ExamineAcgl2View {
  private view: CreatureView | null = null;
  private readonly pool: MutableFrame[] = [];
  private readonly snapshot: Array<FeedFrame | null> = [];
  private readonly min: [number, number, number] = [0, 0, 0];
  private readonly max: [number, number, number] = [0, 0, 0];

  constructor(private readonly deps: ExamineAcgl2Deps) {}

  /**
   * Draw `guid`'s figure into `canvas`, the camera framed from the AC bounding box `min`..`max` of the headed figure. False: nothing was drawn and the
   * caller leaves the canvas empty (`blankViewCanvas`).
   */
  draw(canvas: HTMLCanvasElement, guid: number, min: AcVec3, max: AcVec3): boolean {
    const views = this.deps.views();
    if (!views) return false;
    if (this.view === null || this.view.closed) this.view = views.open('examine');
    const view = this.view;
    if (view === null) return false;
    const src = this.deps.figureOf(guid);
    if (!src) return false;
    if (!view.setFigure(src.figure)) return false;
    if (!view.setPose(this.copyFrames(src.frames), EXAMINE_HEADING_DEG)) return false;
    this.min[0] = min[0]; this.min[1] = min[1]; this.min[2] = min[2];
    this.max[0] = max[0]; this.max[1] = max[1]; this.max[2] = max[2];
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
