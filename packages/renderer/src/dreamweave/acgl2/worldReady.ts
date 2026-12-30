import type { WorldReadiness } from '@ac/acgl2';
import { isWorldReady } from '@ac/acgl2';

/**
 * The portal-tunnel hold's acgl2 signal (C0w: replaces the three renderer warm-up's `slicing` flag).
 *
 * An arrival (login, teleport) arms the gate. While it is armed the tunnel stays up until acgl2 reports its world ready (programs linked, no upload debt, no block
 * owed a file: `isWorldReady`) AFTER at least one `tick` has looked at it (a reading taken before the arrival's content was fed proves nothing), or
 * `WORLD_READY_CAP_MS` after the arrival (`PROGRAM_HOLD_CAP_MS` while shader programs are still linking through the link queue), whichever comes first: a file that never
 * arrives cannot hold the tunnel forever. The hold releases once and stays released
 * until the next arrival (the predicate never refills: blocks that stream in later are the world's business, not the tunnel's). `tick` also releases the gate at the cap.
 *
 * With covered loading (coverLoad.ts) acgl2 IS told about the destination under the cover, so the gate also waits for the blocks the player
 * stands in and next to (`WorldReadySource.owed`), at most `WORLD_READY_CONTENT_WAIT_MS` longer. Blocks farther out keep loading afterwards.
 *
 * `WorldLoader.waitingBlocks` counts the blocks still owed a streamed file (0 for a whole-file dat), so the gate also waits for those, up to the cap. The programs are linked
 * at build, or (link queue: a browser without parallel compile) still linking, and `prepare` starts the features' under the cover. Blocks the host has not fed yet are held by the arrival ring (ArrivalRing.holdTunnel), not by this gate.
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
  /**
   * The link queue is on (acgl2 `Acgl2Init.linkQueue`): the programs are waited for up to `PROGRAM_HOLD_CAP_MS`, past the upload cap. Absent or false: one cap.
   */
  readonly holdsForPrograms?: boolean;
  /** Start the programs the destination will draw with (`Acgl2.prepare`); asked once per arrival, again next tick while it answers false (nothing to ask yet). */
  prepare?(): boolean;
  /** The CORE programs are still linking (or the build waits to start): a world shown now is an empty clear frame, so no cap of the gate's releases while true. */
  coreBuilding?(): boolean;
  /** When each program became usable (`Acgl2.programReadyAt`), for `readings`. */
  programReadyAt?(): Readonly<Record<string, number>>;
}

/** The last arrival's times for the live tools (`performance.now()` ms; null: not seen), read as `__ac.worldReadyGate.readings`. */
export interface ArrivalReadings {
  /** The enter-world request went out (Play, or an automatic login); it stays for the portals of that session. */
  loginAt: number | null;
  /** The arrival began. */
  armedAt: number | null;
  /** The gate let the tunnel go. */
  releasedAt: number | null;
  /** The first frame since the arrival that shows the world after it was hidden. */
  revealedAt: number | null;
  /** The link queue's switch (`?linkqueue`). */
  linkQueue: boolean | null;
  /** Program name -> when it became usable. */
  programs: Readonly<Record<string, number>>;
}

/** The most the owed content may add to the hold, ms, counted from the first time the programs and uploads alone would have released it. */
export const WORLD_READY_CONTENT_WAIT_MS = 300;

/** The longest the tunnel waits for acgl2 after an arrival, ms. Above an arrival's measured startGame (about 2 s at a 4x CPU throttle) and below the arrival ring's own 15 s safety cap. */
export const WORLD_READY_CAP_MS = 6000;

/**
 * The longest the tunnel waits for shader programs after an arrival, ms (link queue on). A browser without parallel compile links them one at a time, about 3.3 s for the
 * High set on the measured PC; past this the world appears and the late FEATURE sets join as they link. Never while the CORE set is linking (`coreBuilding`). It must stay under the arrival's other limits: the arrival ring's
 * `ARRIVAL_SAFETY_CAP_MS` (15 s) and the tunnel animation's `TELEPORT_ANIM_WARM_HOLD_MAX_TIME` (30 s).
 */
export const PROGRAM_HOLD_CAP_MS = 10000;

export interface WorldReadyGate {
  /** An arrival began: hold the tunnel for acgl2 from `now`. Re-arming restarts the cap. */
  arm(now: number): void;
  /** Once per frame, while the world is covered and not awaiting its reveal: settle the uploads when any are owed (and note acgl2 was looked at). Releases the gate at the cap. */
  tick(now: number): void;
  /** The tunnel's hold question (GameUI `portalTunnelHold`): true until acgl2 is ready or the cap passes. Releases for good on the first false. */
  hold(now: number): boolean;
  /** Armed and not yet released (debug). */
  readonly armed: boolean;
  /** An enter-world request went out. */
  noteLogin(now: number): void;
  /** Once per frame: whether the world is hidden behind the tunnel. */
  noteFrame(now: number, worldHidden: boolean): void;
  readonly readings: ArrivalReadings;
}

export function createWorldReadyGate(source: () => WorldReadySource | null, capMs: number = WORLD_READY_CAP_MS, programCapMs: number = PROGRAM_HOLD_CAP_MS): WorldReadyGate {
  let armedAt = -1;
  let armed = false;
  /** `tick` has looked at a live acgl2 since the arrival: until then a reading of "ready" only means nothing had been fed yet. */
  let ticked = false;
  /** When the hold first waited for owed content alone (-1: not yet). */
  let contentFrom = -1;
  /** The source has been told to start the arrival's programs. */
  let prepared = false;
  /** The programs held the gate past `capMs`: their uploads were held meanwhile, so the drain is waited for too. */
  let heldForPrograms = false;
  /**
   * The programs were unready at the last look before `capMs`, so the links may end between that look and the first one past the cap, with their uploads still held. Taken
   * from the readings `tick` and `hold` make anyway (a reading builds an object). Only `tick` clears it, since it settles what that reading owes; `hold` only sets it.
   */
  let unreadyBeforeCap = false;
  let loginAt: number | null = null, releasedAt: number | null = null, revealedAt: number | null = null, sawHidden = false;
  const release = (now: number): false => { armed = false; releasedAt = now; return false; };
  /** Start the programs before any cap is judged (a first covered frame may come late), so what it starts is part of the answer. */
  const start = (s: WorldReadySource | null): void => { if (s && !prepared) prepared = s.prepare?.() ?? true; };
  /**
   * The caps: `capMs` for everything but the programs, `programCapMs` for those and the drain behind them. A core still linking is capped by neither: the arrival's
   * other limits end that wait (the tunnel animation's `TELEPORT_ANIM_WARM_HOLD_MAX_TIME`, 30 s).
   */
  const capped = (now: number, s: WorldReadySource | null): boolean => {
    const age = now - armedAt;
    if (age < capMs) return false;
    if (s?.holdsForPrograms !== true) return true;
    const r = s.readiness();
    if (r === null) return true;
    if (s.coreBuilding?.() === true) { heldForPrograms = true; return false; }
    if (age >= programCapMs) return true;
    if (!r.programsReady) { heldForPrograms = true; return false; }
    return !(heldForPrograms || unreadyBeforeCap) || r.uploadDebt === 0;
  };
  return {
    arm(now) { armedAt = now; armed = true; ticked = false; prepared = false; heldForPrograms = false; unreadyBeforeCap = false; contentFrom = -1; releasedAt = revealedAt = null; sawHidden = false; },
    noteLogin(now) { loginAt = now; },
    noteFrame(now, worldHidden) {
      if (armedAt < 0 || revealedAt !== null) return;
      if (worldHidden) sawHidden = true; else if (sawHidden) revealedAt = now;
    },
    get readings() {
      const s = source();
      return { loginAt, armedAt: armedAt < 0 ? null : armedAt, releasedAt, revealedAt, linkQueue: s?.holdsForPrograms ?? null, programs: s?.programReadyAt?.() ?? {} };
    },
    tick(now) {
      if (!armed) return;
      const s = source();
      start(s);
      if (capped(now, s)) { release(now); return; } // the gate never outlives its cap, whether or not the tunnel asked again
      const r = s?.readiness();
      if (!s || !r) return;
      ticked = true;
      if (now - armedAt < capMs) unreadyBeforeCap = !r.programsReady;
      if (r.uploadDebt > 0) s.settle();
    },
    hold(now) {
      if (!armed) return false;
      const s = source();
      start(s);
      if (capped(now, s)) return release(now);
      const r = s?.readiness() ?? null;
      if (r === null) return release(now);
      if (now - armedAt < capMs && !r.programsReady) unreadyBeforeCap = true;
      if (!ticked || now - armedAt >= capMs) return true; // past the upload cap only the programs are waited for (`capped` released otherwise)
      const owed = s?.owed?.();
      if (owed === undefined) return isWorldReady(r) ? release(now) : true;
      if (!r.programsReady || r.uploadDebt > 0) return true;
      if (owed === 0) return release(now); // far blocks may still wait for a file: not the tunnel's business
      if (contentFrom < 0) contentFrom = now;
      return now - contentFrom >= WORLD_READY_CONTENT_WAIT_MS ? release(now) : true;
    },
    get armed() { return armed; },
  };
}
