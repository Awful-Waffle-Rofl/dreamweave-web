/**
 * Nav-to: what the trip watch takes from the client's body, in one place a test can drive. main.ts supplies both to wireNav
 * (`body`, `teleports`), which requires them. No DOM, no clock.
 */
import type { PlayerPosition } from '../../network/MovementSync.js';
import type { WatchPos } from './navWatch.js';

export interface NavBody {
  /** The game runs and the player is in the world: not loading, not in portal space, no teleport pending. */
  inWorld(): boolean;
  /** MovementSync, or null before there is one. */
  movement(): { peekFrame(pos: PlayerPosition): { cellId: number; x: number; y: number; z: number } } | null;
  /** The body as the client reports it to the server (main.ts syncPositionNow). */
  position(): PlayerPosition;
  /** The outdoor ground height at a world point (x east, y north), or null while its terrain is not loaded. */
  groundAt?(x: number, y: number): number | null;
}

/**
 * Where the player is, named as the client names it to the server: the land cell outdoors, the env cell in a building or a
 * dungeon, landblock-local metres. False when there is nothing to report. Allocates (position and frame), four times a second
 * while a trip is held.
 */
export function navPositionReader(body: NavBody): (out: WatchPos) => boolean {
  return (out) => {
    if (!body.inWorld()) return false;
    const movement = body.movement();
    if (!movement) return false;
    const f = movement.peekFrame(body.position());
    if (f.cellId === 0) return false; // a dungeon whose cell is not known yet
    out.cell = f.cellId; out.x = f.x; out.y = f.y; out.z = f.z;
    return true;
  };
}

/** A position the server sent for the player: its own full cell id, landblock-local point and facing. */
export interface ServerTeleport {
  landblock: number;
  x: number;
  y: number;
  z: number;
  rw: number;
  rx: number;
  ry: number;
  rz: number;
}

/**
 * Places the player for a position that answers a teleport, then tells the listener (the trip watch), in one call. That holds
 * for a caller that goes through this: nothing here stops main.ts placing the player itself or giving wireNav another
 * listener, and no test imports main.ts.
 */
export class TeleportHandoff {
  private listener: ((d: ServerTeleport) => void) | null = null;

  constructor(private readonly place: (d: ServerTeleport) => void) {}

  listen(fn: (d: ServerTeleport) => void): void {
    this.listener = fn;
  }

  /**
   * Only a position that answers a teleport is taken (a forced correction is not a landing): the player is placed, then the
   * listener is told. True when it was taken.
   */
  take(d: ServerTeleport, teleporting: boolean): boolean {
    if (!teleporting) return false;
    this.place(d);
    this.listener?.(d);
    return true;
  }
}
