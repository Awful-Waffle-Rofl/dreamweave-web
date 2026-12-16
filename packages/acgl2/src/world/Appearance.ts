/**
 * Appearance -> surfaces (A3.1). A creature or player is drawn from the SAME models as everything else, but its ObjDesc changes what its surfaces show: texture
 * changes name another texture for one part, a composite palette recolours the palette-indexed textures of every part. The host (or the object build, A3.2)
 * hands this class an object handle and the ObjDesc as the three.js path already converts it (`buildAppearanceOverrides`: `perPartTextureOverrides` and
 * `paletteColors`; the part changes are the object build's, they decide WHICH GfxObjs the object has), and it:
 *
 *  - walks the object's parts and, per part, every surface slot its chain draws with (every degrade level), asks `ModelLib.overrideFor` which image that
 *    (part, surface) shows now (world-geom `surfaceTextureSource`, the choice three.js's MaterialFactory makes), keyed `t:<texture>:<palette>:<clip>:<clamp>`
 *    with the palette as its content hash (`hashPaletteColors`, once per ObjDesc) or its file id;
 *  - gets, for each, a surface-record row and a texture layer that every object asking for the same image shares, and builds the object's `SurfaceRemap` from
 *    them (one pair per (part, surface slot): an ObjDesc's texture changes belong to ONE part, and two parts can draw the same surface differently);
 *  - on an ObjDesc change takes the new references BEFORE giving the old ones back (an image both have is never released and decoded again), and on removal
 *    (`DynamicParts.onRemoved`, so no path forgets) gives every reference back. A binding nobody uses waits in the library's grace list
 *    (`ModelLib.overrideGraceLimit`) before its layer is freed, so a creature that returns soon does not decode again.
 *
 * Nothing here runs in the frame path: `set` / `release` are object events, and `queue` + `pump` spread a crowd's decodes over frames (an object drawn before its
 * turn shows the surfaces its model has). The frame path reads only the `SurfaceRemap`.
 */
import { hashPaletteColors } from '@ac/world-geom';
import { SurfaceRemap, type DynamicParts } from './DynamicParts.js';
import { OVERRIDE_REFUSED, type ModelLib, type OverrideBinding } from './ModelLib.js';

/** An ObjDesc's appearance as `buildAppearanceOverrides` (renderer) returns it, minus the part changes. The arrays must not be mutated after they are passed. */
export interface AppearanceInput {
  /** Setup part index (`ObjectPart.index`) -> (old SurfaceTexture id -> new). A change applies to its own part only. */
  perPartTextureOverrides?: Map<number, Map<number, number>>;
  /** The composite palette (base palette with the ObjDesc's sub-palette ranges applied): recolours every palette-indexed texture of every part. */
  paletteColors?: number[];
}

/** One (part, surface slot) the ObjDesc changed, as the object's remap carries it. */
export interface ResolvedSurface {
  /** Position in the object's `ObjectRec.parts`, and the Setup part index. */
  part: number;
  partIndex: number;
  /** The surface slot the model draws with, and the surface it belongs to. */
  from: number;
  surfaceId: number;
  clamp: boolean;
  /** The image the (part, surface) shows: `t:<texture>:<palette>:<clip>:<clamp>`. */
  image: string;
  /** What the draw record gets instead of `from`. */
  slot: number;
  bucket: number;
}

interface ObjState {
  input: AppearanceInput;
  bindings: OverrideBinding[];
  resolved: ResolvedSurface[];
  /** (part, surface) pairs the texture arrays had no room for: the part keeps the model's own surface until a retry. */
  refused: number;
}

export interface AppearanceStats {
  /** Objects with an appearance, override bindings they hold (a binding shared by two objects counts twice), pairs refused for want of room, objects waiting in the queue. */
  objects: number;
  held: number;
  refused: number;
  pending: number;
}

/**
 * Where an object's remap goes: `(h, remap)`, false for a dead handle. The default is the world band's (`DynamicParts.setRemap`). A viewport object's rows are
 * read by the VIEWPORT's own fill (`Viewport.setRemap`), so a host with viewports passes a router that picks by the handle's owner (`Acgl2` does).
 */
export type RemapSink = (h: number, remap: SurfaceRemap | null) => boolean;

export class AppearanceLib {
  private readonly state = new Map<number, ObjState>();
  private readonly pendingInput = new Map<number, AppearanceInput | null>();
  /** Objects with at least one refused pair, and the layer-freed count when they were last tried. */
  private readonly incomplete = new Set<number>();
  private triedAt = 0;

  private readonly sink: RemapSink;

  constructor(private readonly dyn: DynamicParts, private readonly lib: ModelLib, sink?: RemapSink) {
    this.sink = sink ?? ((h, r) => dyn.setRemap(h, r));
    if (dyn.onRemoved) throw new Error('AppearanceLib: the dynamic parts already have a removal listener');
    dyn.onRemoved = (h) => this.drop(h);
  }

  /**
   * Make `input` the appearance of object `h` (null or empty = the model's own surfaces). Resolves, acquires and sets the object's remap at once; false for a
   * handle that is not live. Idempotent: the same input again changes nothing visible and holds the same references.
   */
  set(h: number, input: AppearanceInput | null): boolean {
    const rec = this.dyn.recOf(h);
    if (!rec) return false;
    this.pendingInput.delete(h);
    const old = this.state.get(h);
    const has = !!input && ((input.perPartTextureOverrides?.size ?? 0) > 0 || input.paletteColors !== undefined); // an empty palette array counts, as in surfaceTextureSource
    if (!has) {
      this.sink(h, null);
      if (old) { this.giveBack(old); this.state.delete(h); this.incomplete.delete(h); }
      return true;
    }
    const palette = input!.paletteColors;
    const hash = palette ? hashPaletteColors(palette) : '';
    const bindings: OverrideBinding[] = [];
    const resolved: ResolvedSurface[] = [];
    const pairs: Array<{ from: number; toSlot: number; toBucket: number; part: number }> = [];
    let refused = 0;
    try {
    for (let k = 0; k < rec.parts.length; k++) {
      const part = rec.parts[k];
      const tex = input!.perPartTextureOverrides?.get(part.index);
      if (!tex && !palette) continue;
      for (const from of this.lib.chainSlots(part.chain)) {
        const ob = this.lib.overrideFor(from, tex, palette, hash);
        if (ob === null) continue;
        if (ob === OVERRIDE_REFUSED) { refused++; continue; }
        bindings.push(ob); // before anything else can throw: the reference overrideFor just took is on the list the catch gives back
        const surf = this.lib.slotSurface(from)!;
        pairs.push({ from, toSlot: ob.slot, toBucket: ob.bucket, part: k });
        resolved.push({ part: k, partIndex: part.index, from, surfaceId: surf.surfaceId, clamp: surf.clamp, image: ob.key.slice(ob.key.indexOf('|') + 1), slot: ob.slot, bucket: ob.bucket });
      }
    }
    this.sink(h, pairs.length > 0 ? new SurfaceRemap(pairs) : null);
    } catch (e) {
      this.giveBack({ bindings }); // what this call took: the object keeps its previous appearance and remap, nothing is left held
      throw e;
    }
    if (old) this.giveBack(old); // after the new references are held: an image both objects' sets name is never released in between
    this.state.set(h, { input: input!, bindings, resolved, refused });
    if (refused > 0) { this.incomplete.add(h); this.triedAt = this.lib.retryStamp; } else this.incomplete.delete(h);
    return true;
  }

  /** `ModelLib.overrideEpoch` as of the last `refreshLevels`. */
  private seenEpoch = 0;

  /**
   * Override bindings that moved between the portal and the highres level (Very High) changed their bucket: every object's remap copied the old one, so each is rebuilt from the
   * bindings it holds (same slots, current buckets). One integer compare per call while nothing moved; called every frame by `Acgl2.beginFrame`. Returns how many objects were rebuilt.
   */
  refreshLevels(): number {
    const e = this.lib.overrideEpoch;
    if (e === this.seenEpoch) return 0;
    this.seenEpoch = e;
    let n = 0;
    for (const [h, st] of this.state) {
      let stale = false;
      for (let i = 0; i < st.bindings.length; i++) if (st.resolved[i].bucket !== st.bindings[i].bucket) { st.resolved[i].bucket = st.bindings[i].bucket; stale = true; }
      if (!stale) continue;
      const pairs = st.resolved.map((r) => ({ from: r.from, toSlot: r.slot, toBucket: r.bucket, part: r.part }));
      if (this.sink(h, pairs.length > 0 ? new SurfaceRemap(pairs) : null)) n++;
    }
    return n;
  }

  /** Forget the object's appearance (its remap and its references). `DynamicParts.removeObject` does this itself. */
  release(h: number): void {
    const old = this.state.get(h);
    this.pendingInput.delete(h);
    if (!old) return;
    this.sink(h, null);
    this.drop(h);
  }

  /** `DynamicParts.onRemoved`: the object is going. */
  private drop(h: number): void {
    this.pendingInput.delete(h);
    this.incomplete.delete(h);
    const old = this.state.get(h);
    if (!old) return;
    this.state.delete(h);
    this.giveBack(old);
  }

  private giveBack(st: { bindings: OverrideBinding[] }): void {
    for (const b of st.bindings) this.lib.releaseOverride(b);
  }

  /** Ask for an appearance without deciding it now: `pump` resolves the queue, `maxObjects` an object at a time. The latest request for a handle wins. */
  queue(h: number, input: AppearanceInput | null): boolean {
    if (!this.dyn.isLive(h)) return false;
    this.pendingInput.set(h, input);
    return true;
  }

  isPending(h: number): boolean { return this.pendingInput.has(h); }

  /** Resolve up to `maxObjects` queued appearances (oldest request first), then retry the objects the arrays had no room for when a layer was freed since. Returns how many were resolved. */
  pump(maxObjects = 1): number {
    if (this.pendingInput.size === 0) { this.retryRefused(); return 0; } // nothing queued: no allocation (the host may call this every frame)
    let done = 0;
    for (const h of this.pendingInput.keys()) { // deleting the visited key while iterating a Map is safe
      if (done >= maxObjects) break;
      const input = this.pendingInput.get(h) ?? null;
      this.pendingInput.delete(h);
      if (this.set(h, input)) done++;
    }
    this.retryRefused();
    return done;
  }

  /** Objects whose (part, surface) pairs were refused for want of texture room get another try once a layer was freed since the last. Returns how many were tried. */
  retryRefused(): number {
    if (this.incomplete.size === 0) return 0;
    const freed = this.lib.retryStamp;
    if (freed === this.triedAt) return 0;
    this.triedAt = freed;
    let n = 0;
    for (const h of [...this.incomplete]) { const st = this.state.get(h); if (st && this.set(h, st.input)) n++; }
    return n;
  }

  /** What the object's remap changes, per (part, surface slot) (tests, diagnostics). Empty for an object with none. */
  resolvedOf(h: number): readonly ResolvedSurface[] { return this.state.get(h)?.resolved ?? []; }

  /** Whether every (part, surface) the ObjDesc changes got its texture (false while some were refused for want of room). */
  complete(h: number): boolean { return !this.incomplete.has(h); }

  get stats(): AppearanceStats {
    let held = 0, refused = 0;
    for (const st of this.state.values()) { held += st.bindings.length; refused += st.refused; }
    return { objects: this.state.size, held, refused, pending: this.pendingInput.size };
  }
}
