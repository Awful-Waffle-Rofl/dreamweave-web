/**
 * acgl2 horizon ring (M6, C4-hz): the DreamWeave Enhanced horizon ring (`dreamweave/gfx/horizon`) drawn by acgl2.
 *
 * Nothing of the ring is a three object. The gfx `horizon` feature keeps everything but the draw: which sectors exist, when each is (re)built, the retry for pending blocks, the fog reach it
 * publishes to haze, the preset gate (Medium and up), the hide in map view, sealed interiors and arrivals. It writes the sectors and whether the ring is shown this frame to the
 * three-free record `@ac/world-geom/records/horizonRing.js`. There is no second simulation: once per acgl2 frame this adopter reads the record and mirrors it into acgl2's `HorizonRing`: a sector
 * seen for the first time, or one whose version changed (a rebuilt sector), is copied across; a sector that left the record is dropped; and `active` tells acgl2 to draw them. The
 * record's `version` says nothing changed since the last frame, so a steady frame does no work and allocates nothing.
 *
 * A frame this adopter does not take (acgl2 off, a lost context, an indoor view with no cell feed, the record not shown, a sector acgl2 cannot take) leaves `active` false: the ring is absent that
 * frame (there is no other renderer to hand it to).
 *
 * Differences from the pre-acgl2 draw (README "Horizon ring"): acgl2's lighting is the landscape sum only (no hemisphere tint, HDR ceiling or light set, none of which acgl2's terrain
 * takes either), and the fog colour is acgl2's (the plain fog colour, or the haze colour tint while the `haze` effect is on: `Acgl2.beginFrame` sets it, docs/acgl2-dropped-enhanced.md section 14).
 */
import { horizonRing as sharedRecord, type HorizonRingRecord } from '@ac/world-geom/records/horizonRing.js';

/** The slice of acgl2's `HorizonRing` this reads (checked by shape: the instance comes from a dynamic import). */
export interface HorizonRingTarget {
  active: boolean;
  set(key: number, positions: ArrayLike<number>, normals: ArrayLike<number>, colors: ArrayLike<number>, indices: ArrayLike<number>): boolean;
  remove(key: number): boolean;
  /** acgl2 sets the ring's haze itself (`Acgl2.beginFrame`); the adopter no longer calls it. */
  setHaze(cube: WebGLTexture | null, kOn: number, probe: boolean): void;
}

export class HorizonAdopter {
  private target: HorizonRingTarget | null = null;
  /** The target whose copies `held` describes: a release keeps them, so the same target resuming skips the full re-copy (its idle GPU objects are its own to free). */
  private mirroredInto: HorizonRingTarget | null = null;
  /** The sector version each key holds in `mirroredInto`. */
  private readonly held = new Map<number, number>();
  /** The record version `held` was last brought up to (-1: none). */
  private seenVersion = -1;
  /** Sectors acgl2 refused (a shape it cannot take) at the last sync: while any exists the ring is absent. */
  private bad = 0;
  /** Debug: sectors mirrored, cumulative. */
  mirrored = 0;
  uploads = 0;

  constructor(private readonly record: HorizonRingRecord = sharedRecord) {}

  /** Number of sectors acgl2 holds for the ring now. */
  get sectors(): number { return this.held.size; }

  /**
   * Once per frame acgl2 draws, after the gfx horizon hook ran (the record's `shown` is this frame's) and before acgl2's `drawOpaque`. `target` null (acgl2 has no ring) is `release()`.
   */
  frame(target: HorizonRingTarget | null): void {
    if (target === null) { this.release(); return; }
    if (this.target !== target) {
      if (this.target) this.target.active = false;
      if (this.mirroredInto !== target) { this.held.clear(); this.seenVersion = -1; } // a different instance starts empty: copy everything again
      this.target = target; this.mirroredInto = target;
    }
    const r = this.record;
    // Sync first: a ring that is cleared or shed while hidden frees acgl2's CPU copies now, not when it shows again.
    if (this.seenVersion !== r.version) this.sync(target, r);
    if (!r.shown) { target.active = false; return; }
    if (this.bad > 0) { target.active = false; return; }
    // The ring's haze colour is acgl2's own: `Acgl2.beginFrame` hands the ring the haze probe's cube and strength while the `haze` effect is on, and the plain fog colour otherwise (section 14).
    target.active = r.sectors.size > 0;
  }

  /** Bring the target's sectors up to the record: copy new or rebuilt ones, drop the ones that left. */
  private sync(target: HorizonRingTarget, r: HorizonRingRecord): void {
    let bad = 0;
    for (const s of r.sectors.values()) {
      if (this.held.get(s.key) === s.version) continue;
      if (target.set(s.key, s.positions, s.normals, s.colors, s.indices)) { this.held.set(s.key, s.version); this.mirrored++; this.uploads++; } else { this.held.delete(s.key); bad++; }
    }
    for (const key of this.held.keys()) {
      if (r.sectors.has(key)) continue;
      target.remove(key);
      this.held.delete(key);
    }
    this.bad = bad;
    this.seenVersion = r.version;
  }

  /** acgl2 stops drawing the ring. Its copies stay (the next adopting frame checks each sector's version; a sector that left the record meanwhile is removed then). */
  release(): void {
    if (this.target) this.target.active = false;
    this.target = null;
  }
}
