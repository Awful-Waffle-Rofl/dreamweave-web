import type { WorldReadiness } from '@ac/acgl2';
import { isWorldReady } from '@ac/acgl2';

/**
 * The portal-tunnel hold's acgl2 signal (C0w: replaces the three renderer warm-up's `slicing` flag).
 *
 * An arrival (login, teleport) arms the gate. While it is armed the tunnel stays up until acgl2 reports its world ready (programs linked, no upload debt, no block
 * owed a file: `isWorldReady`), or `WORLD_READY_CAP_MS` after the arrival, whichever comes first: a file that never arrives cannot hold the tunnel forever. The hold
 * releases once and stays released until the next arrival (the predicate never refills: blocks that stream in later are the world's business, not the tunnel's).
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
}

/** The longest the tunnel waits for acgl2 after an arrival, ms. Above an arrival's measured startGame (about 2 s at a 4x CPU throttle) and below the arrival ring's own 15 s safety cap. */
export const WORLD_READY_CAP_MS = 6000;

export interface WorldReadyGate {
  /** An arrival began: hold the tunnel for acgl2 from `now`. Re-arming restarts the cap. */
  arm(now: number): void;
  /** Once per frame, while the world is covered: settle the uploads when any are owed. Cheap when idle. */
  tick(now: number): void;
  /** The tunnel's hold question (GameUI `portalTunnelHold`): true until acgl2 is ready or the cap passes. Releases for good on the first false. */
  hold(now: number): boolean;
  /** Armed and not yet released (debug). */
  readonly armed: boolean;
}

export function createWorldReadyGate(source: () => WorldReadySource | null, capMs: number = WORLD_READY_CAP_MS): WorldReadyGate {
  let armedAt = -1;
  let armed = false;
  const release = (): false => { armed = false; return false; };
  return {
    arm(now) { armedAt = now; armed = true; },
    tick(now) {
      if (!armed || now - armedAt >= capMs) return;
      const s = source();
      const r = s?.readiness();
      if (s && r && r.uploadDebt > 0) s.settle();
    },
    hold(now) {
      if (!armed) return false;
      if (now - armedAt >= capMs) return release();
      const r = source()?.readiness() ?? null;
      if (r === null || isWorldReady(r)) return release();
      return true;
    },
    get armed() { return armed; },
  };
}
