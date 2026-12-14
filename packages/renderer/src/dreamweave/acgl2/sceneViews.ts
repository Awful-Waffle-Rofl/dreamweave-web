/**
 * The host seam for scene views drawn by acgl2: a window of DreamWeave's own that shows a small 3D scene of meshes (today the Dungeon 3D View) on a free camera. A scene
 * view is a second acgl2 viewport (`Acgl2.viewports`, the same mechanism as the CreatureMode views in creatureViews.ts) whose content is its own `MarkerPass`
 * (`Viewport.markers`: meshes and items handed over as data, drawn after the viewport's objects), drawn into an offscreen target at the size of the DOM canvas it paints and read
 * back into that canvas (straight alpha, display-encoded, top row first, so the bytes go to `ImageData` as they are).
 *
 * There is no other draw: `open()` answers null whenever acgl2 cannot draw a view (the switch is off, the instance is not built or failed, its context is lost), and a view
 * that a fault or the switch closed answers false from everything and stays closed (`view.closed`). A caller shows a blank view and a notice; it never draws the scene
 * another way.
 *
 * The gate (`open`, and again on every `draw`): the switch is wanted, the instance is built and has `viewports`, its context is not lost. A throw ends as `false`, logs once and
 * closes that view for good.
 *
 * The acgl2 module is loaded lazily, so this file restates the marker constants it needs (`MARKER_*` in packages/acgl2/src/world/Markers.ts;
 * tests/verify-acgl2-host-scene-views.ts pins them equal).
 *
 * GL state: `draw` runs `resetState()` and `invalidateGlState()` first and `resetState()` after (packages/acgl2/README.md "Host contract").
 */

export const SCENE_BLEND_NORMAL = 0;
export const SCENE_SHADE_COLOR = 0;
export const SCENE_SHADE_LIT = 3;
export const SCENE_CULL_NONE = 0;
export const SCENE_DEPTH_DEFAULT = 0;
export const SCENE_DEPTH_WRITE = 1;
export const SCENE_DEPTH_OFF = 2;

/** acgl2's `MarkerItem`, restated structurally. */
export interface SceneItemShape {
  mesh: number;
  x: number; y: number; z: number; yaw: number;
  sx: number; sy: number; sz: number;
  r: number; g: number; b: number; a: number;
  blend: number; shade: number; tex: number; cull: number;
  far: boolean;
  depth: number;
  offsetFactor: number; offsetUnits: number;
  order: number;
  count: number;
}

/** The slice of a viewport's `MarkerPass` a scene view uses. */
export interface SceneMarkers {
  defineMesh(id: number, positions: ArrayLike<number>, indices: ArrayLike<number>, normals?: ArrayLike<number> | null, colors?: ArrayLike<number> | null, dynamic?: boolean): boolean;
  removeMesh(id: number): boolean;
  /** The lit shade's hemisphere light: linear colours already multiplied by their intensity. */
  setHemisphere(sky: readonly [number, number, number], ground: readonly [number, number, number]): void;
  begin(): void;
  next(): SceneItemShape;
  /** The pass's books of the last draw (debug report only). */
  readonly stats?: { readonly meshes: number; readonly items: number; readonly draws: number; readonly skipped: number; readonly meshUploads: number };
}

/** What a scene view calls on a viewport (`Viewport` satisfies it; tests give a recording fake). */
export interface SceneViewportLike {
  readonly markers: SceneMarkers;
  setLookAt(eye: readonly [number, number, number], target: readonly [number, number, number], fovDeg: number, near: number, far: number): void;
  /** The light: the AC direction it TRAVELS along (x east, y north, z up) and its intensity. */
  setLight(direction: readonly [number, number, number], intensity: number): void;
  setAmbient(level: number): void;
  offscreen(width: number, height: number): { readonly target: object; read(into: Uint8Array | Uint8ClampedArray): boolean };
  render(target: object, timeSec?: number): unknown;
  dispose(): void;
}

export interface SceneViewportSetLike {
  create(init: { rect: { x: number; y: number; width: number; height: number }; clearColor?: readonly [number, number, number, number] | null; cullNone?: boolean; outputSrgb?: boolean; far?: number }): SceneViewportLike;
}

export interface SceneViewHostDeps {
  /** The acgl2 instance's viewport set and its GL-state call, or null while there is no built instance (or the switch is off). */
  instance(): { readonly viewports?: SceneViewportSetLike | null; invalidateGlState(): void } | null;
  /** The switch is wanted (`setEnabled(true)` was called and nothing failed). */
  wanted(): boolean;
  contextLost(): boolean;
  /** The host renderer's `resetState` (the context is shared with it). */
  resetState(): void;
  log(msg: string, err?: unknown): void;
}

export interface SceneView {
  /** The mesh and item list of the view (see `SceneMarkers`). */
  readonly markers: SceneMarkers;
  setLookAt(eye: readonly [number, number, number], target: readonly [number, number, number], fovDeg: number, near: number, far: number): void;
  setLight(direction: readonly [number, number, number], intensity: number): void;
  /**
   * Draw the queued items into `canvas` (a 2D canvas) at the canvas's own size, over opaque black. False: nothing was drawn and the canvas is untouched
   * (a lost context, an empty canvas, a closed view, or a fault, which also closes the view).
   */
  draw(canvas: HTMLCanvasElement): boolean;
  /** True once the view is closed for good: by `close()`, by the switch going off, by a failed instance, or by a fault. */
  readonly closed: boolean;
  /** Free the viewport and its meshes. Safe to call twice. */
  close(): void;
}

/** What the host exposes (`Acgl2Installation.sceneViews`). */
export interface Acgl2SceneViews {
  /** A scene view, or null when acgl2 cannot draw one (the gate above). */
  open(): SceneView | null;
}

const ORIGIN_RECT = { x: 0, y: 0, width: 1, height: 1 };
const OPAQUE_BLACK: readonly [number, number, number, number] = [0, 0, 0, 1];

export class SceneViewsHost implements Acgl2SceneViews {
  private readonly live = new Set<SceneViewImpl>();
  constructor(private readonly deps: SceneViewHostDeps) {}

  open(): SceneView | null {
    if (!this.gate()) return null;
    try {
      const vp = this.deps.instance()!.viewports!.create({ rect: { ...ORIGIN_RECT }, clearColor: OPAQUE_BLACK, cullNone: true, outputSrgb: true });
      const v = new SceneViewImpl(this, vp);
      this.live.add(v);
      return v;
    } catch (err) {
      this.deps.log('[acgl2] scene views: open threw; no scene view this time', err);
      return null;
    }
  }

  /** Every open view goes (the switch went off or the instance failed): `give` false when the instance is dead and its viewports went with it. */
  closeAll(give: boolean): void {
    for (const v of [...this.live]) v.shut(give);
  }

  get openCount(): number { return this.live.size; }

  /** The open views' marker-pass books (`acDebug.acgl2Info().sceneViews`). */
  report(): Array<{ meshes: number; items: number; draws: number; skipped: number; meshUploads: number }> {
    const out: Array<{ meshes: number; items: number; draws: number; skipped: number; meshUploads: number }> = [];
    for (const v of this.live) { const st = v.markers.stats; if (st) out.push({ meshes: st.meshes, items: st.items, draws: st.draws, skipped: st.skipped, meshUploads: st.meshUploads }); }
    return out;
  }

  /** @internal */ gate(): boolean {
    const d = this.deps;
    if (!d.wanted() || d.contextLost()) return false;
    const a = d.instance();
    return a !== null && !!a.viewports;
  }

  /** @internal */ forget(v: SceneViewImpl): void { this.live.delete(v); }
  /** @internal */ get env(): SceneViewHostDeps { return this.deps; }
}

const INERT_ITEM = (): SceneItemShape => ({
  mesh: -1, x: 0, y: 0, z: 0, yaw: 0, sx: 1, sy: 1, sz: 1, r: 1, g: 1, b: 1, a: 1, blend: 0, shade: 0, tex: -1, cull: 0, far: false, depth: 0, offsetFactor: 0, offsetUnits: 0, order: 0, count: 0,
});
const INERT_SCRATCH = INERT_ITEM();
/** What a closed view's `markers` answers: every call is accepted and does nothing (no mesh is held, nothing draws). */
const INERT_MARKERS: SceneMarkers = {
  defineMesh: () => false, removeMesh: () => false, setHemisphere: () => {}, begin: () => {}, next: () => Object.assign(INERT_SCRATCH, INERT_ITEM()),
};

class SceneViewImpl implements SceneView {
  private isClosed = false;
  private off: { readonly target: object; read(into: Uint8Array | Uint8ClampedArray): boolean } | null = null;
  private offW = 0;
  private offH = 0;
  private image: ImageData | null = null;
  private imageCanvas: HTMLCanvasElement | null = null;

  constructor(private readonly host: SceneViewsHost, private readonly vp: SceneViewportLike) {}

  get closed(): boolean { return this.isClosed; }
  /** The viewport's marker pass, or an inert one once this view is closed (its viewport is disposed: a caller holding the view past a fault or the switch must not throw). */
  get markers(): SceneMarkers { return this.isClosed ? INERT_MARKERS : this.vp.markers; }

  private usable(): boolean { return !this.isClosed && this.host.gate(); }

  setLookAt(eye: readonly [number, number, number], target: readonly [number, number, number], fovDeg: number, near: number, far: number): void {
    if (!this.usable()) return;
    try { this.vp.setLookAt(eye, target, fovDeg, near, far); } catch (err) { this.fault('setLookAt', err); }
  }

  setLight(direction: readonly [number, number, number], intensity: number): void {
    if (!this.usable()) return;
    try { this.vp.setLight(direction, intensity); this.vp.setAmbient(0); } catch (err) { this.fault('setLight', err); }
  }

  draw(canvas: HTMLCanvasElement): boolean {
    if (!this.usable()) return false;
    const w = canvas.width, h = canvas.height;
    if (!(w > 0 && h > 0)) return false;
    const env = this.host.env;
    let ran = false;
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) return false;
      const a = env.instance()!;
      env.resetState();
      a.invalidateGlState();
      ran = true;
      if (this.off === null || this.offW !== w || this.offH !== h) { this.off = this.vp.offscreen(w, h); this.offW = w; this.offH = h; }
      this.vp.render(this.off.target, 0);
      if (this.image === null || this.imageCanvas !== canvas || this.image.width !== w || this.image.height !== h) { this.image = ctx.createImageData(w, h); this.imageCanvas = canvas; }
      const read = this.off.read(this.image.data);
      env.resetState();
      if (!read) return false; // a lost context: the canvas keeps the last good frame
      ctx.putImageData(this.image, 0, 0);
      return true;
    } catch (err) {
      if (ran) { try { env.resetState(); } catch { /* the host is going away */ } }
      this.fault('draw', err);
      return false;
    }
  }

  close(): void { this.shut(true); }

  /** @internal */ shut(give: boolean): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.host.forget(this);
    this.off = null; this.image = null; this.imageCanvas = null;
    if (give) { try { this.vp.dispose(); } catch { /* the instance is going away */ } }
  }

  private fault(what: string, err: unknown): void {
    this.host.env.log(`[acgl2] scene view: ${what} threw; this view is closed`, err);
    this.shut(true);
  }
}
