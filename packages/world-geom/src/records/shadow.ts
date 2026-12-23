/**
 * The sun-shadow record: what acgl2's near-cascade shadow consumes for ONE frame, as three-free data. The host's shadow fit (dreamweave/acgl2/shadowHost.ts, which runs
 * `NearCascadeFit` from packages/world-geom/src/shadowFit.ts on the frame's view and projection) WRITES it; the acgl2 install (dreamweave/acgl2/install.ts) READS it to hand
 * acgl2 the map matrix and the receiver state. The near volume and `drawn` below were read by the three-era offscreen-objects safety net (deleted by C2-ob); they have no reader now (a later trim removes them). Nothing else touches it.
 *
 * Three groups of fields, each with one writer:
 *
 *   The map (the fit, per frame). `valid` is true only between the fit and the end of the frame (the fit clears it at the start of every frame, `invalidate()` after the draw).
 *     `map` is world -> [0,1]^3 (f64, column-major, depth included: the shadow camera's ortho projection with the 0.5 bias folded in), `sx/sy/sz` the unit direction toward the
 *     sun the cascade was fitted with (quantized), `strength` the receiver's darkening, `offset` the normal offset in metres and `bias` the depth bias in map depth units, `size`
 *     the map's side in texels. acgl2 owns the depth texture itself (`Acgl2.drawShadowCasters(size, map)`): no texture, framebuffer or render target lives in this record.
 *
 *   The near volume (the fit, per fitted frame; `volumeValid` stays true once set). The snapped slice centre `cx/cy/cz`, the slice sphere's `radius` and view depth
 *     `centerDepth`, the `pullback` toward the sun (from the same direction `sx/sy/sz`) and the `texel` size: what the deleted three-era offscreen-objects rule (C2-ob) kept every creature that
 *     may cast into it drawn from. No reader now.
 *
 *   `drawn` (the acgl2 install, per frame): whether acgl2 drew its near-cascade casters in the LAST frame it drew. Read between frames by the deleted three-era offscreen-objects
 *     rule (C2-ob) to know whether a shadow caster was still needed. No reader now.
 *
 * `takeover` is the install's answer to "does acgl2 draw this frame AND its own shadow" (the knob and the frame); the fit runs only when it answers true. `onFit` is the listener
 * the (deleted, C2-ob) offscreen-objects safety net installed: the host calls it right after the fit and before any object is posed into acgl2 (a throwing listener is the host's to drop).
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export class ShadowRecord {
  /** Set by the acgl2 install: true = acgl2 draws this frame AND its own shadow, so the host fits the near cascade. null = nothing is fitted. */
  takeover: (() => boolean) | null = null;
  /** Called by the host right after a fit and before the object feed runs (null: nothing listens). */
  onFit: (() => void) | null = null;

  /** This frame's map is fitted (see the header: cleared at the start of every frame and by `invalidate`). */
  valid = false;
  readonly map = new Float64Array(16);
  sx = 0; sy = 1; sz = 0;
  strength = 0; offset = 0; bias = 0; size = 0;
  /** The soft receiver filter's tent half width in texels (0 = one hardware tap) and the largest receiver slope its plane bias follows (map depth per texel). */
  soft = 0; slope = 0;
  /** Whole-object shadows: acgl2 draws a caster only when its whole object's shadow fits the map (false: the old per-part box test). */
  wholeObjects = true;
  /** The fit is the character-anchored region (distance rule P8): acgl2 then decides a caster by its distance from the character and the camera frustum, not by whether its shadow fits the map. False: the camera slice and the containment rule. */
  charAnchored = false;
  /** The largest map side acgl2 could allocate (it fell back from `size`), 0 = none: the host's fit reads it and re-fits at that side. */
  sizeCap = 0;

  /** The near volume of the last fit; `volumeValid` is false until the first one and never goes false again. */
  volumeValid = false;
  cx = 0; cy = 0; cz = 0; radius = 0; centerDepth = 0; pullback = 0; texel = 0;

  /** Whether acgl2 drew its near-cascade casters in the last frame it drew. */
  drawn = false;

  /** The map of this frame is spent (the end of the frame, a frame that fits nothing). */
  invalidate(): void { this.valid = false; }

  /** Back to the state of a page that never fitted (tests, a re-install). The two install hooks are left alone: their owners clear them. */
  reset(): void {
    this.valid = false; this.map.fill(0);
    this.sx = 0; this.sy = 1; this.sz = 0;
    this.strength = 0; this.offset = 0; this.bias = 0; this.size = 0; this.soft = 0; this.slope = 0; this.wholeObjects = true; this.charAnchored = false; this.sizeCap = 0;
    this.volumeValid = false;
    this.cx = 0; this.cy = 0; this.cz = 0; this.radius = 0; this.centerDepth = 0; this.pullback = 0; this.texel = 0;
    this.drawn = false;
  }
}

/** The page's record (one per page, like the old live.ts state it replaces). */
export const shadowRecord = new ShadowRecord();
