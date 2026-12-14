/**
 * The host seam for retail's CreatureMode views drawn by acgl2 (A4.8c.2): the paperdoll, the examine portrait, the chargen views and the barber. A view is a
 * second acgl2 viewport drawn into an offscreen target at the size of the DOM canvas it paints, read back into that canvas (`Viewport.offscreen`: straight alpha,
 * display-encoded, top row first, so the bytes go to `ImageData` as they are).
 *
 * GameUI's paperdoll, examine, chargen and barber draw through it and nothing else. Its contract with them is `open(kind)`, which answers null whenever acgl2
 * cannot draw the view, and `view.draw(canvas)`, which answers false whenever it did not: the caller then leaves its panel area empty (`blankViewCanvas`), with no
 * other draw. A view that the switch, a failure or a fault closed stays closed (`view.closed`): the caller reopens it with
 * `if (view === null || view.closed) view = views.open(kind)`. There is no other fallback and no keep-in-sync path.
 *
 * The gate (`open`, and again on every `draw`): the switch is wanted, the instance is built, it has `viewports`, its context is not lost and no view has faulted.
 * It does NOT need `handle.enabled` (acgl2 drawing the world frame): chargen has no world frame. A refusal (a full band, a create that fails), a
 * figure that dressed only in part (`complete(h)` false: the refused parts would show the model's own surfaces) and any throw all end as `false`; a throw
 * also logs once and closes the views for the session.
 *
 * GL state: the context is shared with three.js, so every draw runs `renderer.resetState()` and `invalidateGlState()` first and `renderer.resetState()` after
 * (packages/acgl2/README.md "Host contract").
 */
import type { FeedAppearance, FeedDesc, FeedFrame } from './objectFeed.js';

/** The four host views. */
export type CreatureViewKind = 'paperdoll' | 'examine' | 'chargen' | 'barber';
export const CREATURE_VIEW_KINDS: readonly CreatureViewKind[] = ['paperdoll', 'examine', 'chargen', 'barber'];

/** What the views call on a viewport (`Viewport` satisfies it; tests give a recording fake). */
export interface Acgl2ViewportLike {
  /** The viewport's server objects (A3.2). */
  readonly objects: {
    create(init: { setupId: number; objScale?: number; desc?: FeedDesc | null; physicsState: number }): number;
    remove(h: number): boolean;
    setTranslucency(h: number, part: number, t: number): boolean;
    setLuminosity(h: number, part: number, v: number): boolean;
    setDiffuse(h: number, part: number, d: number): boolean;
    /** Hang item `itemH` on holder `holderH` at the holder Setup's HoldingLocations entry `location` (the front door's held items). Absent: no held item. */
    attach?(holderH: number, itemH: number, location: number, placement?: number): boolean;
  };
  /** `CreatureMode::SetCameraPosition` + `SetCameraDirection((0, roll, 0))`, AC axes. */
  setCamera(position: readonly [number, number, number], rollDeg?: number): void;
  /** `UIElement_Viewport::SetLight`: the AC direction the light travels along, and its intensity. */
  setLight(direction: readonly [number, number, number], intensity: number): void;
  /** Pose the object at the viewport's origin facing `headingDeg` with the animation's part frames. */
  placeAtOrigin(h: number, headingDeg: number, frames?: ArrayLike<FeedFrame | null | undefined> | null): boolean;
  /** The target the viewport draws into, and the readback of it into a caller-owned buffer (false while the context is lost). */
  offscreen(width: number, height: number): { readonly target: object; read(into: Uint8Array | Uint8ClampedArray): boolean };
  render(target: object, timeSec?: number): unknown;
  dispose(): void;
}

/** The viewport set of the acgl2 instance (`Acgl2.viewports`). */
export interface Acgl2ViewportSetLike {
  /** A viewport that clears its target to transparent (the DOM canvas is composited over the page) and writes display-encoded colour. */
  create(init: { rect: { x: number; y: number; width: number; height: number }; clearColor?: readonly [number, number, number, number] | null; outputSrgb?: boolean }): Acgl2ViewportLike;
}

/** The slice of `Acgl2.particles` a view's emitters use. */
export interface ViewParticlesLike {
  start(emitterInfoId: number, parent: number, partIndex: number, offset: { x: number; y: number; z: number } | null, opts: { inLandCell: boolean }): number;
  stop(h: number): boolean;
  destroy(h: number): boolean;
  update(dt: number): void;
  /** The emitter behind a handle (finished ones are removed: undefined). */
  emitterOf(h: number): { readonly isDone: boolean } | undefined;
}

/** The slice of the host's installation the views use. Each member is read when it is needed (the instance comes and goes). */
export interface CreatureViewHostDeps {
  /** The acgl2 instance's viewport set, its appearance layer and its GL-state call, or null while there is no built instance (or the switch is off). */
  instance(): {
    readonly viewports?: Acgl2ViewportSetLike | null;
    readonly appearance?: { set(h: number, input: FeedAppearance | null): boolean; complete?(h: number): boolean } | null;
    /** The particle manager (a viewport object's emitter belongs to that viewport's layer): the front door's DefaultScript emitters. */
    readonly particles?: ViewParticlesLike | null;
    invalidateGlState(): void;
  } | null;
  /** The switch is wanted (`setEnabled(true)` was called and nothing failed). */
  wanted(): boolean;
  contextLost(): boolean;
  /** `THREE.WebGLRenderer.resetState`. */
  resetState(): void;
  /**
   * OPTIONAL. A canvas of the instance's own (its GL context's, hidden), sized `width` x `height` with a premultiplied-alpha, multisampled default framebuffer, for a
   * host that owns the context outright (the front door's standalone stage). A draw then renders the viewport into it as an image target
   * (`{ framebuffer: null, image: true }`: display-encoded, cleared transparent, alpha = coverage, colour premultiplied, which is what a premultiplied canvas holds)
   * and the 2D canvas takes it with `drawImage` in the same task: no `readPixels`, no CPU un-premultiply, the pixels stay on the GPU. Absent (the in-game host, whose
   * GL canvas is the visible game canvas) = the offscreen target and its readback.
   */
  presentCanvas?(width: number, height: number): HTMLCanvasElement | null;
  log(msg: string, err?: unknown): void;
}

/** A figure on a view: the Setup, its scale, the part changes and the surface dressing of its ObjDesc, and a uniform translucency. */
export interface CreatureFigure {
  setupId: number;
  objScale?: number;
  /** The ObjDesc's part changes (`create` takes them). */
  desc?: FeedDesc | null;
  /** The ObjDesc's palette and texture changes (`appearance.set`). Absent or empty: the model's own surfaces. */
  appearance?: FeedAppearance | null;
  /** Retail `makeObject` gives a fresh object, so a view's figure starts at translucency 0; pass a value only for the examine copy's own. */
  translucency?: number;
}

export interface CreatureView {
  /** Replace the figure. False (the view then holds none, and `draw` is false): refused, or only partly dressed. */
  setFigure(figure: CreatureFigure): boolean;
  /** The figure's heading at the origin and the animation's part frames (copied by the viewport at once; the caller's array is not kept). */
  setPose(frames: ArrayLike<FeedFrame | null | undefined> | null, headingDeg: number): boolean;
  setCamera(position: readonly [number, number, number], rollDeg?: number): void;
  setLight(direction: readonly [number, number, number], intensity: number): void;
  /**
   * Retail's part selection lighting (`UpdatePartSelectionLighting @ 004a4360`): luminosity and diffuse on `parts` (Setup part indexes; null = every part).
   * `levels` null restores the figure's own lighting (luminosity 0, diffuse 1: `CPhysicsObj::RestoreLighting`).
   */
  setPartLighting(parts: readonly number[] | null, levels: { luminosity: number; diffuse: number } | null): boolean;
  /**
   * Hang `item` (its own object: setup, scale, part changes and dressing as `setFigure`) on the figure at the figure Setup's HoldingLocations entry `location`
   * (`placement`: the item's own Setup placement). False (nothing is left behind): no figure, no such location, a refused or partly dressed item. Items go with the figure.
   */
  attachItem(item: CreatureFigure, location: number, placement?: number): boolean;
  /**
   * Start a particle emitter (a PhysicsScript CreateParticle hook) on the figure: `emitterInfoId` is a ParticleEmitterInfo, `partIndex` the Setup part (-1 = the figure
   * itself), `offset` in the part's frame. Returns the emitter's handle, or 0 when it was not started (no figure, no particle manager, no hardware model for it).
   * Emitters go with the figure.
   */
  startEmitter(emitterInfoId: number, partIndex: number, offset: { x: number; y: number; z: number } | null): number;
  /** Stop an emitter (no new particles; the live ones play out) / destroy it with its particles. False for a handle that is gone. */
  stopEmitter(h: number): boolean;
  destroyEmitter(h: number): boolean;
  /** Whether the emitter is still running (not finished, not destroyed). */
  emitterLive(h: number): boolean;
  /** Advance every emitter by `dt` seconds (call before `draw`). Cheap with none. */
  stepParticles(dt: number): void;
  /** Draw into `canvas` at the canvas's own size. False: nothing was drawn and the canvas is untouched; the caller blanks its panel area (`blankViewCanvas`). */
  draw(canvas: HTMLCanvasElement): boolean;
  /**
   * True once the view is closed for good: by `close()`, by the switch going off, by a failed instance, or by a fault. A closed view answers false from everything
   * and never comes back; a refusal (a full band, a partly dressed figure) leaves it open. The caller's rule, before every use:
   * `if (view === null || view.closed) view = views.open(kind)`, and a null from `open` means that view is absent for now (ask again later, not every frame:
   * each `open` that succeeds makes a viewport).
   */
  readonly closed: boolean;
  /** Remove the figure and give the viewport back. Safe to call twice. */
  close(): void;
}

/** A refused view leaves its panel area empty: clear whatever an earlier draw read back into `canvas`. Never throws (a canvas without a 2D context is already empty). */
export function blankViewCanvas(canvas: HTMLCanvasElement): void {
  try { canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height); } catch { /* nothing to clear */ }
}

/** What the host exposes (`Acgl2Installation.creatureViews`; `UIHost.creatureViews`). */
export interface Acgl2CreatureViews {
  /** A view of `kind`, or null when acgl2 is not to draw it (the gate above). */
  open(kind: CreatureViewKind): CreatureView | null;
}

const PHYSICS_STATE_NONE = 0;
const ORIGIN_RECT = { x: 0, y: 0, width: 1, height: 1 };

export class CreatureViewsHost implements Acgl2CreatureViews {
  private readonly live = new Set<ViewImpl>();
  /** A throw in a view turns every view off for the session (the callers keep their own draw for it). */
  private faulted = false;
  constructor(private readonly deps: CreatureViewHostDeps) {}

  open(kind: CreatureViewKind): CreatureView | null {
    if (!this.gate(kind)) return null;
    try {
      const set = this.deps.instance()!.viewports!;
      const vp = set.create({ rect: { ...ORIGIN_RECT }, clearColor: [0, 0, 0, 0], outputSrgb: true });
      const v = new ViewImpl(this, kind, vp);
      this.live.add(v);
      return v;
    } catch (err) {
      this.fault('open', err);
      return null;
    }
  }

  /** Every open view goes (the switch went off or the instance failed): `give` false when the instance is dead and its viewports went with it. */
  closeAll(give: boolean): void {
    for (const v of [...this.live]) v.shut(give);
  }

  get openCount(): number { return this.live.size; }

  /** @internal */ gate(kind: CreatureViewKind): boolean {
    const d = this.deps;
    if (!d.wanted() || d.contextLost() || this.faulted) return false;
    const a = d.instance();
    return a !== null && !!a.viewports;
  }

  /** @internal */ fault(what: string, err: unknown): void {
    this.deps.log(`[acgl2] creature views: ${what} threw; the views stay empty for this session`, err);
    this.faulted = true;
    // The other open views are gated off for the session now, but each figure holds band rows the world feed shares: give them all back (the faulting view's own `shut` after this is a no-op).
    this.closeAll(true);
  }

  /** @internal */ forget(v: ViewImpl): void { this.live.delete(v); }
  /** @internal */ get env(): CreatureViewHostDeps { return this.deps; }
}

class ViewImpl implements CreatureView {
  private figure = -1;
  private readonly items: number[] = [];
  private readonly emitters: number[] = [];
  private isClosed = false;
  private off: { readonly target: object; read(into: Uint8Array | Uint8ClampedArray): boolean } | null = null;
  private offW = 0;
  private offH = 0;
  private image: ImageData | null = null;
  private imageCanvas: HTMLCanvasElement | null = null;

  constructor(private readonly host: CreatureViewsHost, private readonly kind: CreatureViewKind, private readonly vp: Acgl2ViewportLike) {}

  get closed(): boolean { return this.isClosed; }

  private usable(): boolean { return !this.isClosed && this.host.gate(this.kind); }

  setFigure(f: CreatureFigure): boolean {
    if (!this.usable()) return false;
    try {
      // Build the new figure BEFORE the old one goes: a build the viewport or the appearance layer refuses leaves the previous figure, its items and its
      // emitters on the view (the picture keeps animating) instead of leaving the view empty.
      const h = this.build(f);
      if (h < 0) return false;
      this.dropFigure();
      this.figure = h;
      return true;
    } catch (err) {
      this.host.fault('setFigure', err);
      this.shut(true);
      return false;
    }
  }

  /** One object on the viewport, dressed: its handle, or -1 with nothing left behind (refused, or only partly dressed: never drawn undressed). */
  private build(f: CreatureFigure): number {
    const h = this.vp.objects.create({ setupId: f.setupId, objScale: f.objScale, desc: f.desc ?? null, physicsState: PHYSICS_STATE_NONE });
    if (h < 0) return -1;
    const a = this.host.env.instance();
    const wantsDress = !!f.appearance && ((f.appearance.perPartTextureOverrides?.size ?? 0) > 0 || (f.appearance.paletteColors?.length ?? 0) > 0);
    if (wantsDress) {
      const dresser = a?.appearance ?? null;
      // No appearance layer, a dead handle, or a partial dress: the figure is refused, never drawn undressed.
      if (!dresser || !dresser.set(h, f.appearance!) || dresser.complete?.(h) === false) { this.vp.objects.remove(h); return -1; }
    }
    if (f.translucency !== undefined && f.translucency !== 0) this.vp.objects.setTranslucency(h, -1, f.translucency);
    return h;
  }

  attachItem(item: CreatureFigure, location: number, placement?: number): boolean {
    if (this.figure < 0 || !this.usable() || !this.vp.objects.attach) return false;
    try {
      const h = this.build(item);
      if (h < 0) return false;
      if (!this.vp.objects.attach(this.figure, h, location, placement)) { this.vp.objects.remove(h); return false; }
      this.items.push(h);
      return true;
    } catch (err) { this.host.fault('attachItem', err); this.shut(true); return false; }
  }

  startEmitter(emitterInfoId: number, partIndex: number, offset: { x: number; y: number; z: number } | null): number {
    if (this.figure < 0 || !this.usable()) return 0;
    const ps = this.host.env.instance()?.particles ?? null;
    if (!ps) return 0;
    try {
      const h = ps.start(emitterInfoId, this.figure, partIndex, offset, { inLandCell: false });
      if (h > 0) this.emitters.push(h);
      return h > 0 ? h : 0;
    } catch (err) { this.host.fault('startEmitter', err); this.shut(true); return 0; }
  }

  stopEmitter(h: number): boolean {
    if (!this.usable()) return false;
    try { return this.host.env.instance()?.particles?.stop(h) ?? false; } catch (err) { this.host.fault('stopEmitter', err); this.shut(true); return false; }
  }

  destroyEmitter(h: number): boolean {
    if (!this.usable()) return false;
    try {
      const i = this.emitters.indexOf(h);
      if (i >= 0) this.emitters.splice(i, 1);
      return this.host.env.instance()?.particles?.destroy(h) ?? false;
    } catch (err) { this.host.fault('destroyEmitter', err); this.shut(true); return false; }
  }

  emitterLive(h: number): boolean {
    if (!this.usable()) return false;
    const e = this.host.env.instance()?.particles?.emitterOf(h);
    return e !== undefined && !e.isDone;
  }

  stepParticles(dt: number): void {
    if (this.emitters.length === 0 || !this.usable()) return;
    try { this.host.env.instance()?.particles?.update(dt); } catch (err) { this.host.fault('stepParticles', err); this.shut(true); }
  }

  setPose(frames: ArrayLike<FeedFrame | null | undefined> | null, headingDeg: number): boolean {
    if (this.figure < 0 || !this.usable()) return false;
    try { return this.vp.placeAtOrigin(this.figure, headingDeg, frames); } catch (err) { this.host.fault('setPose', err); this.shut(true); return false; }
  }

  setCamera(position: readonly [number, number, number], rollDeg = 0): void {
    if (!this.usable()) return;
    try { this.vp.setCamera(position, rollDeg); } catch (err) { this.host.fault('setCamera', err); this.shut(true); }
  }

  setLight(direction: readonly [number, number, number], intensity: number): void {
    if (!this.usable()) return;
    try { this.vp.setLight(direction, intensity); } catch (err) { this.host.fault('setLight', err); this.shut(true); }
  }

  setPartLighting(parts: readonly number[] | null, levels: { luminosity: number; diffuse: number } | null): boolean {
    if (this.figure < 0 || !this.usable()) return false;
    try {
      const lum = levels ? levels.luminosity : 0, dif = levels ? levels.diffuse : 1;
      const o = this.vp.objects;
      if (parts === null) return o.setLuminosity(this.figure, -1, lum) && o.setDiffuse(this.figure, -1, dif);
      let ok = true;
      for (const p of parts) ok = o.setLuminosity(this.figure, p, lum) && o.setDiffuse(this.figure, p, dif) && ok;
      return ok;
    } catch (err) { this.host.fault('setPartLighting', err); this.shut(true); return false; }
  }

  draw(canvas: HTMLCanvasElement): boolean {
    if (this.figure < 0 || !this.usable()) return false;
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
      const gc = env.presentCanvas?.(w, h) ?? null;
      if (gc !== null) {
        this.vp.render({ framebuffer: null, image: true, width: w, height: h }, 0);
        env.resetState();
        if (env.contextLost()) return false; // lost during the render: the canvas keeps the last good frame
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(gc, 0, 0);
        return true;
      }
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
      this.host.fault('draw', err);
      this.shut(true);
      return false;
    }
  }

  close(): void { this.shut(true); }

  /** @internal */ shut(give: boolean): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.host.forget(this);
    this.off = null; this.image = null; this.imageCanvas = null;
    if (give) { try { this.dropFigure(); this.vp.dispose(); } catch { /* the instance is going away */ } }
    this.figure = -1;
  }

  private dropFigure(): void {
    const ps = this.host.env.instance()?.particles ?? null;
    for (const e of this.emitters.splice(0)) { try { ps?.destroy(e); } catch { /* the instance is going away */ } }
    for (const it of this.items.splice(0)) { try { this.vp.objects.remove(it); } catch { /* the instance is going away */ } }
    if (this.figure >= 0) { const h = this.figure; this.figure = -1; this.vp.objects.remove(h); }
  }
}
