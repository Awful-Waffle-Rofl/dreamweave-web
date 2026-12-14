/**
 * A recording stand-in for acgl2's scene view (dreamweave/acgl2/sceneViews.ts) for the Dungeon 3D View tests: it keeps the meshes the view defines, the items it
 * queues for each draw and the camera, and counts draws and closes. No GL.
 */
import type { SceneItemShape, SceneView } from '../../packages/renderer/src/dreamweave/acgl2/sceneViews.ts';

export interface RecordedItem extends SceneItemShape { }

const blank = (): SceneItemShape => ({
  mesh: -1, x: 0, y: 0, z: 0, yaw: 0, sx: 1, sy: 1, sz: 1, r: 1, g: 1, b: 1, a: 1, blend: 0, shade: 0, tex: -1, cull: 0, far: false, depth: 0, offsetFactor: 0, offsetUnits: 0, order: 0, count: 0,
});

type FakeMarkers = SceneView['markers'];

export class FakeSceneView implements SceneView {
  closed = false;
  closes = 0;
  draws = 0;
  /** The meshes now defined: id to positions (copied) and the index count. */
  readonly meshes = new Map<number, { positions: Float32Array; indices: number }>();
  /** The items of each draw, copied at the draw. */
  readonly frames: RecordedItem[][] = [];
  lookAt: { eye: number[]; target: number[]; fovDeg: number; near: number; far: number } | null = null;
  light: { direction: number[]; intensity: number } | null = null;
  hemisphere: { sky: number[]; ground: number[] } | null = null;
  /** What `draw` answers (false = a lost context or a fault). */
  drawResult = true;
  /** The canvas of the last draw. */
  lastCanvas: HTMLCanvasElement | null = null;
  private pool: SceneItemShape[] = [];
  private count = 0;

  /** Make `defineMesh` throw (a viewport that cannot take its shapes). */
  failDefine = false;

  /** Like acgl2's viewport pass once its viewport is disposed: reading it from a closed view throws (the real `SceneViewImpl` answers an inert pass instead; callers must not rely on that). */
  get markers(): FakeMarkers {
    if (this.closed) throw new Error('markers read on a closed view');
    return this.pass;
  }

  private readonly pass = {
    defineMesh: (id: number, positions: ArrayLike<number>, indices: ArrayLike<number>): boolean => {
      if (this.failDefine) throw new Error('defineMesh broke');
      if (positions.length === 0 || indices.length % 3 !== 0) return false;
      this.meshes.set(id, { positions: Float32Array.from(positions as ArrayLike<number>), indices: indices.length });
      return true;
    },
    removeMesh: (id: number): boolean => this.meshes.delete(id),
    setHemisphere: (sky: readonly number[], ground: readonly number[]): void => { this.hemisphere = { sky: [...sky], ground: [...ground] }; },
    begin: (): void => { this.count = 0; },
    next: (): SceneItemShape => {
      if (this.count === this.pool.length) this.pool.push(blank());
      const it = this.pool[this.count++]!;
      Object.assign(it, blank());
      return it;
    },
  };

  setLookAt(eye: readonly number[], target: readonly number[], fovDeg: number, near: number, far: number): void { this.lookAt = { eye: [...eye], target: [...target], fovDeg, near, far }; }
  setLight(direction: readonly number[], intensity: number): void { this.light = { direction: [...direction], intensity }; }

  draw(canvas: HTMLCanvasElement): boolean {
    if (this.closed) return false;
    this.draws++;
    this.lastCanvas = canvas;
    this.frames.push(this.pool.slice(0, this.count).map((i) => ({ ...i })));
    return this.drawResult;
  }

  close(): void {
    this.closes++;
    this.closed = true;
  }

  /** The last draw's items (empty before the first). */
  get last(): RecordedItem[] { return this.frames[this.frames.length - 1] ?? []; }
}

/** A host that hands out FakeSceneViews, or null while `refuse` is set. */
export function fakeSceneViews(): { open: () => SceneView | null; views: FakeSceneView[]; refuse: boolean } {
  const host = {
    views: [] as FakeSceneView[],
    refuse: false,
    open: (): SceneView | null => {
      if (host.refuse) return null;
      const v = new FakeSceneView();
      host.views.push(v);
      return v;
    },
  };
  return host;
}
