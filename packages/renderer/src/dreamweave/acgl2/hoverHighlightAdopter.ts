/**
 * The host half of acgl2's hover highlight: WHICH acgl2 object handles carry the mark. acgl2 owns the look (`setHighlight`, style 0 off, 1 tint; only tint ships);
 * this adapter turns the record's hovered guid (the hover find writes it, hover/hoverTarget.ts) into handles:
 *  - a world object: `feed.handleOf(guid)`;
 *  - a held item (a sword in another creature's hand): the feed's held copies whose item guid matches (`forEachHeldCopy`; the item has no world record while held, so `handleOf` misses and only then is the walk made);
 *  - with `record.withHeld`, also the copies the hovered object carries (`forEachHeldCopyOf`).
 * At most MAX_HANDLES go to acgl2. A stale handle (< 0) is dropped. acgl2 is called when something changed (the handles, the look, the target) and once with n = 0 when the
 * mark goes, so a steady frame writes nothing and builds nothing. A core without `setHighlight` gets nothing.
 */
import type { HoverHighlightRecord } from '@ac/world-geom/records/hoverHighlight.js';
import { hoverHighlightRecord } from '@ac/world-geom/records/hoverHighlight.js';

export const MAX_HIGHLIGHT_HANDLES = 4;

/** The slice of the object feed this reads (`Acgl2ObjectFeed` satisfies it; tests give a fake). */
export interface HoverHighlightFeed {
  /** The layer's handle of the world object `guid`, or -1. */
  handleOf(guid: number): number;
  /** Every held copy in the layer: its handle and the item's guid. */
  forEachHeldCopy(visit: (h: number, itemGuid: number) => void): void;
  /** The held copies the object `holderGuid` carries: handle and item guid. */
  forEachHeldCopyOf(holderGuid: number, visit: (h: number, itemGuid: number) => void): void;
}

/** The slice of the acgl2 instance this writes. */
export interface HoverHighlightTarget {
  setHighlight?(handles: Int32Array, n: number, style: number, r: number, g: number, b: number, strength: number, pulseHz: number): void;
}

export class HoverHighlightAdopter {
  private readonly scratch = new Int32Array(MAX_HIGHLIGHT_HANDLES);
  private n = 0;
  private guid = 0;
  /** What acgl2 holds now (the last call that went out). */
  private sentTarget: HoverHighlightTarget | null = null;
  private sentN = 0;
  /** The target instance whose `setHighlight` threw and was reported (rethrown) already: one report per instance, however many throws follow. */
  private reported: HoverHighlightTarget | null = null;
  /** How many handles acgl2 is told to hold now (diagnostic and test read). */
  get marked(): number { return this.sentN; }
  private readonly sent = new Int32Array(MAX_HIGHLIGHT_HANDLES);
  private sentStyle = 0; private sentR = 0; private sentG = 0; private sentB = 0; private sentStrength = 0; private sentPulse = 0;

  constructor(readonly record: HoverHighlightRecord = hoverHighlightRecord) {}

  private add(h: number): void {
    if (h < 0 || this.n >= MAX_HIGHLIGHT_HANDLES) return;
    for (let i = 0; i < this.n; i++) if (this.scratch[i] === h) return;
    this.scratch[this.n++] = h;
  }
  private readonly onCopy = (h: number, itemGuid: number): void => { if (itemGuid === this.guid) this.add(h); };
  private readonly onCarried = (h: number): void => { this.add(h); };

  /** Once per frame acgl2 draws, after the object feed posed the objects. `target` or `feed` null is `release()`. */
  frame(target: HoverHighlightTarget | null, feed: HoverHighlightFeed | null): void {
    const rec = this.record;
    if (target === null || feed === null) { this.release(); return; }
    if (this.sentTarget !== target) { this.sentTarget = target; this.sentN = 0; } // a new instance holds none of ours
    this.n = 0;
    this.guid = rec.guid;
    if (rec.guid !== 0 && rec.style !== 0) {
      // A held item has no world record (the feed files no record for a wielded object), so only a miss walks the held copies: a world object never does.
      const h = feed.handleOf(rec.guid);
      this.add(h);
      if (h < 0) feed.forEachHeldCopy(this.onCopy);
      if (rec.withHeld) feed.forEachHeldCopyOf(rec.guid, this.onCarried);
    }
    rec.handleCount = this.n;
    if (this.n === 0 && this.sentN === 0) return;
    if (this.n === this.sentN && this.n > 0 && this.same()) return;
    this.send(target);
  }

  private same(): boolean {
    const r = this.record;
    if (r.style !== this.sentStyle || r.r !== this.sentR || r.g !== this.sentG || r.b !== this.sentB || r.strength !== this.sentStrength || r.pulseHz !== this.sentPulse) return false;
    for (let i = 0; i < this.n; i++) if (this.scratch[i] !== this.sent[i]) return false;
    return true;
  }

  private send(target: HoverHighlightTarget): void {
    const r = this.record;
    let failure: unknown = null, failed = false;
    try {
      target.setHighlight?.(this.scratch, this.n, r.style, r.r, r.g, r.b, r.strength, r.pulseHz);
    } catch (err) { failure = err; failed = true; }
    // The books record what was SENT, thrown or not: no retry on the next frame, the next CHANGE tries again. The first throw of a target instance goes up (the install logs it); later ones are swallowed.
    for (let i = 0; i < this.n; i++) this.sent[i] = this.scratch[i]!;
    this.sentN = this.n; this.sentStyle = r.style; this.sentR = r.r; this.sentG = r.g; this.sentB = r.b; this.sentStrength = r.strength; this.sentPulse = r.pulseHz;
    if (failed && this.reported !== target) { this.reported = target; throw failure; }
  }

  /** Take the mark back from acgl2 (it stopped drawing, the instance went, the feed went) and forget the books. */
  release(): void {
    const t = this.sentTarget;
    try {
      if (t !== null && this.sentN > 0) { this.n = 0; this.send(t); } // always one clear attempt, even after a throw
    } catch { /* the core is not taking calls: the books are forgotten below regardless */ } finally {
      this.sentTarget = null; this.sentN = 0; this.n = 0; this.record.handleCount = 0;
    }
  }
}
