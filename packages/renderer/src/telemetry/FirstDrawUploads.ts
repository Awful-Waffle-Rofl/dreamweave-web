/**
 * PERF.p1-warm-timeline - debug pages only: the textures and geometries the
 * WORLD's own draw uploaded for the first time, per frame, read from
 * three.js's existing renderer.info.memory counters around the scene render
 * (they rise only when three.js creates a GL texture / geometry: a first
 * upload, never a re-upload). No three.js patching and no per-draw work: two
 * counter reads per frame, and nothing at all when debug globals are off
 * (main.ts holds no recorder then). The ms is the frame's whole render phase:
 * an upload's own time is not separable without hooking three.js.
 */
export interface FirstDrawUploadFrame {
  t: number; tunnelState: number | null; covered: boolean; textures: number; geometries: number; renderMs: number;
}

export class FirstDrawUploads {
  readonly frames: FirstDrawUploadFrame[] = [];
  /** Totals over every frame (the ring keeps the last `keep`). */
  totals = { frames: 0, textures: 0, geometries: 0, renderMs: 0 };
  constructor(private readonly keep = 256) {}

  /** One frame's render phase: counters before and after it. */
  frame(t: number, tunnelState: number | null, covered: boolean,
    before: { textures: number; geometries: number }, after: { textures: number; geometries: number }, renderMs: number): void {
    const textures = Math.max(0, after.textures - before.textures);
    const geometries = Math.max(0, after.geometries - before.geometries);
    if (textures === 0 && geometries === 0) return;
    this.totals.frames++;
    this.totals.textures += textures;
    this.totals.geometries += geometries;
    this.totals.renderMs += renderMs;
    this.frames.push({ t, tunnelState, covered, textures, geometries, renderMs });
    if (this.frames.length > this.keep) this.frames.splice(0, this.frames.length - this.keep);
  }
}
