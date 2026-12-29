import type { WorldReadiness } from '@ac/acgl2';
import { isWorldReady } from '@ac/acgl2';

/**
 * The portal-tunnel hold's acgl2 signal (C0w: replaces the three renderer warm-up's `slicing` flag).
 *
 * An arrival (login, teleport) arms the gate. While it is armed the tunnel stays up until acgl2 reports its world ready (programs linked, no upload debt, no block
 * owed a file: `isWorldReady`) AFTER at least one `tick` has looked at it (a reading taken before the arrival's content was fed proves nothing), or
 * `WORLD_READY_CAP_MS` after the arrival, whichever comes first: a file that never arrives cannot hold the tunnel forever. The hold releases once and stays released
 * until the next arrival (the predicate never refills: blocks that stream in later are the world's business, not the tunnel's). `tick` also releases the gate at the cap.
 *
 * With covered loading (coverLoad.ts) acgl2 IS told about the destination under the cover, so the gate also waits for the blocks the player
 * stands in and next to (`WorldReadySource.owed`), at most `WORLD_READY_CONTENT_WAIT_MS` longer. Blocks farther out keep loading afterwards.
 *
 * `WorldLoader.waitingBlocks` counts the blocks still owed a streamed file (0 for a whole-file dat), so the gate also waits for those, up to the cap; the programs are linked
 * at build. Blocks the host has not fed yet are held by the arrival ring (ArrivalRing.holdTunnel), not by this gate.
 *
 * Under the cover the world draws nothing, so nothing would flush acgl2's uploads: `tick` settles them each covered frame until the debt is 0.
 *
 * With acgl2 not drawing (switch off, failed, context lost) the source reports null, there is nothing to wait for, and the hold is false: a failed acgl2 is a blank
 * world plus the player notice, never a held tunnel.
 */
export interface WorldReadySource {
  /** Null while acgl2 is not drawing (off, failed, context lost). */
  readiness(): WorldReadiness | null;
  /** Issue the pending uploads without drawing (`Acgl2.settleUploads`, with the GL state handed over and back). */
  settle(): void;
  /**
   * Content the destination still lacks (coverLoad.ts): blocks the player stands in and next to (Chebyshev distance 1) that are not handed to
   * acgl2, not built or waiting for a file, and their env cells. Undefined while covered loading is off: the gate then judges `readiness()` alone.
   */
  owed?(): number | undefined;
}

/** The most the owed content may add to the hold, ms, counted from the first time the programs and uploads alone would have released it. */
export const WORLD_READY_CONTENT_WAIT_MS = 300;

/** The longest the tunnel waits for acgl2 after an arrival, ms. Above an arrival's measured startGame (about 2 s at a 4x CPU throttle) and below the arrival ring's own 15 s safety cap. */
export const WORLD_READY_CAP_MS = 6000;

export interface WorldReadyGate {
  /** An arrival began: hold the tunnel for acgl2 from `now`. Re-arming restarts the cap. */
  arm(now: number): void;
  /** Once per frame, while the world is covered and not awaiting its reveal: settle the uploads when any are owed (and note acgl2 was looked at). Releases the gate at the cap. */
  tick(now: number): void;
  /** The tunnel's hold question (GameUI `portalTunnelHold`): true until acgl2 is ready or the cap passes. Releases for good on the first false. */
  hold(now: number): boolean;
  /** Armed and not yet released (debug). */
  readonly armed: boolean;
}

export function createWorldReadyGate(source: () => WorldReadySource | null, capMs: number = WORLD_READY_CAP_MS): WorldReadyGate {
  let armedAt = -1;
  let armed = false;
  /** `tick` has looked at a live acgl2 since the arrival: until then a reading of "ready" only means nothing had been fed yet. */
  let ticked = false;
  /** When the hold first waited for owed content alone (-1: not yet). */
  let contentFrom = -1;
  const release = (): false => { armed = false; return false; };
  return {
    arm(now) { armedAt = now; armed = true; ticked = false; contentFrom = -1; },
    tick(now) {
      if (!armed) return;
      if (now - armedAt >= capMs) { release(); return; } // the gate never outlives its cap, whether or not the tunnel asked again
      const s = source();
      const r = s?.readiness();
      if (!s || !r) return;
      ticked = true;
      if (r.uploadDebt > 0) s.settle();
    },
    hold(now) {
      if (!armed) return false;
      if (now - armedAt >= capMs) return release();
      const s = source();
      const r = s?.readiness() ?? null;
      if (r === null) return release();
      if (!ticked) return true;
      const owed = s?.owed?.();
      if (owed === undefined) return isWorldReady(r) ? release() : true;
      if (!r.programsReady || r.uploadDebt > 0) return true;
      if (owed === 0) return release(); // far blocks may still wait for a file: not the tunnel's business
      if (contentFrom < 0) contentFrom = now;
      return now - contentFrom >= WORLD_READY_CONTENT_WAIT_MS ? release() : true;
    },
    get armed() { return armed; },
  };
}
