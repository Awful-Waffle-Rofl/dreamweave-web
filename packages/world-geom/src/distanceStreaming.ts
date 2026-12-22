/**
 * What the terrain grid streams around, decided by the CHARACTER and not the camera (owner distance rule, P2): the grid is centred on the distance
 * anchor's block (distanceAnchor.ts), so a character walking back and forth over a landblock line streams nothing until it is `ANCHOR_HYSTERESIS_M`
 * inside the next block, and then once. The trade: the grid's lead ahead of the character is up to 48 m shorter than centring on the raw block
 * (528 m at radius 3, not 576 m). Map View is the exception: the anchor is suspended there and the centre is the raw player position, with the
 * cadence the streaming had before the anchor (every 96 m or block crossing).
 *
 * The OBJECT ring is not centred here: loading objects must never come later than before, so it stays on the character's block and only its
 * hiding has hysteresis (LandblockObjectStreamer, keyed on the character position).
 *
 * Pure and three-free: the host hands in what it streams (`StreamingTargets`), so the walk can be driven without a world.
 */
import type { DistanceAnchorView } from './distanceAnchor.js';

/** The side of a landblock, metres (the same grid the terrain streamer reads). */
const BLOCK_M = 192;
/** Raw (Map View / no anchor) cadence: the terrain was refreshed after this many metres, or on every block crossing. */
export const RAW_STREAM_REFRESH_M = 96;

/** The terrain grid's streaming centre: the world position it is built around, and its landblock (masked to 8 bits, as `TerrainManager.worldToBlock`). */
export interface StreamCentre {
  x: number;
  z: number;
  bx: number;
  by: number;
  /** True when the centre is the anchor's block centre; false when it is the raw player position (Map View, no anchor yet). */
  anchored: boolean;
}

/** What the host streams. */
export interface StreamingTargets {
  /** Load and unload the terrain grid around this world position. */
  terrain(worldX: number, worldZ: number): void;
}

const NONE = 0, ANCHOR = 1, RAW = 2;

/**
 * The per-frame streaming decision. `frame` resolves this frame's centre and streams when it is due; the host reads `centre` afterwards for
 * anything else that follows the same grid centre. `centreNow` is for a caller that streams right away itself (an
 * arrival, a draw-distance change): it resolves the centre and records it as streamed, so the next `frame` does not stream it again.
 */
export class StreamingStep {
  readonly centre: StreamCentre = { x: 0, z: 0, bx: 0, by: 0, anchored: false };
  private mode = NONE;
  private lastBx = 0;
  private lastBy = 0;
  private lastEpoch = -1;
  private lastX = 0;
  private lastZ = 0;

  constructor(private readonly targets: StreamingTargets) {}

  /** One frame: true when the terrain grid was (re)streamed. In anchor mode that is a change of anchor block (or epoch); otherwise the raw 96 m / block-crossing rule. */
  frame(anchor: DistanceAnchorView, px: number, pz: number): boolean {
    const c = this.centre;
    let due: boolean;
    if (anchor.placed && !anchor.suspended) {
      this.resolveAnchored(anchor, c);
      due = this.mode !== ANCHOR || anchor.epoch !== this.lastEpoch || anchor.bx !== this.lastBx || anchor.by !== this.lastBy;
    } else {
      this.resolveRaw(px, pz, c);
      const dx = px - this.lastX, dz = pz - this.lastZ;
      due = this.mode !== RAW
        || dx * dx + dz * dz > RAW_STREAM_REFRESH_M * RAW_STREAM_REFRESH_M
        || Math.floor(px / BLOCK_M) !== Math.floor(this.lastX / BLOCK_M)
        || Math.floor(pz / BLOCK_M) !== Math.floor(this.lastZ / BLOCK_M);
    }
    if (!due) return false;
    this.record(anchor, px, pz);
    this.targets.terrain(c.x, c.z);
    return true;
  }

  /** The centre for a caller that streams now (the host's arrival, blip and draw-distance paths); records it as streamed. The returned object is reused. */
  centreNow(anchor: DistanceAnchorView, px: number, pz: number): StreamCentre {
    const c = this.centre;
    if (anchor.placed && !anchor.suspended) this.resolveAnchored(anchor, c);
    else this.resolveRaw(px, pz, c);
    this.record(anchor, px, pz);
    return c;
  }

  private resolveAnchored(anchor: DistanceAnchorView, c: StreamCentre): void {
    c.x = anchor.pos[0]; c.z = anchor.pos[2];
    c.bx = anchor.bx & 0xff; c.by = anchor.by & 0xff;
    c.anchored = true;
  }

  private resolveRaw(px: number, pz: number, c: StreamCentre): void {
    c.x = px; c.z = pz;
    c.bx = Math.floor(px / BLOCK_M) & 0xff; c.by = Math.floor(pz / BLOCK_M) & 0xff;
    c.anchored = false;
  }

  private record(anchor: DistanceAnchorView, px: number, pz: number): void {
    if (this.centre.anchored) {
      this.mode = ANCHOR; this.lastBx = anchor.bx; this.lastBy = anchor.by; this.lastEpoch = anchor.epoch;
    } else {
      this.mode = RAW; this.lastX = px; this.lastZ = pz;
    }
  }
}
