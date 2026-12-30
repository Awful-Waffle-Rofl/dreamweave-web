/**
 * Retail's teleport ("portal space") animation, ported from the decompiled
 * EoL client (reference/client-eol/decomp/acclient-decompiled.annotated.c).
 * Pure: no DOM, no three.js. acgl2's portal tunnel draws what this says (GameUI feeds
 * it through UIHost.portalTunnel), and main.ts / GameUI drive it with the teleport's start and end.
 *
 * gmSmartBoxUI owns the state machine (TeleportAnimState):
 *   TAS_OFF 0 · TAS_WORLD_FADE_OUT 1 · TAS_TUNNEL_FADE_IN 2 · TAS_TUNNEL 3 ·
 *   TAS_TUNNEL_CONTINUE 4 · TAS_TUNNEL_FADE_OUT 5 · TAS_WORLD_FADE_IN 6
 *
 * - A server teleport (SmartBox::teleport_in_progress turning true) calls
 *   BeginTeleportAnimation(TAS_TUNNEL) @ 004d6300: straight into the tunnel,
 *   no world fade. A logoff instead begins TAS_WORLD_FADE_OUT (UseTime
 *   @ 004d6e30), which zooms the world out and fades the tunnel in.
 * - The teleport completing (teleport_in_progress false) calls
 *   EndTeleportAnimation @ 004d65a0: TAS_TUNNEL → TAS_TUNNEL_CONTINUE.
 * - Retail's CONTINUE lasts at least 2 s (TELEPORT_ANIM_MIN_CONTINUE_TIME), then
 *   waits for the tunnel animation to be 1.1-1.3 s from its end (0x78 = 120
 *   frames at TELEPORT_ANIM_FPS 40), or at most 5 s
 *   (TELEPORT_ANIM_MAX_CONTINUE_TIME), before TAS_TUNNEL_FADE_OUT. After an
 *   arrival that is 2-5 s of pure padding once the destination is in. OURS DOES
 *   NOT PAD AN ARRIVAL (a browser-UX exception to retail, listed in CLAUDE.md):
 *   CONTINUE leaves TELEPORT_ANIM_CONTINUE_FLOOR_TIME (0.3 s) after the later of
 *   end() and the pass that first showed the tunnel, as soon as the host says the
 *   destination is ready (update()'s `holdContinue`: the GPU warm and the arrival
 *   ring). The hold's own caps (the ring's deadline, WORLD_READY_CAP_MS, PROGRAM_HOLD_CAP_MS while feature shaders link; a core still linking has neither) bound it;
 *   TELEPORT_ANIM_WARM_HOLD_MAX_TIME (30 s) is the absolute backstop.
 *   A LOGOFF keeps retail's CONTINUE timing exactly (update()'s `retailContinue`):
 *   session/LogoutFlow.ts relies on that window while ACE's logout runs.
 *   The 1 s TunnelFadeOut and the 1 s WorldFadeIn are retail's, unchanged.
 * - Every fade lasts TELEPORT_ANIM_FADE_TIME (1 s). A fade does not dim
 *   anything: it moves the view-plane distance (SmartBox::
 *   SetOverrideFovDistance) between the game's own and
 *   TRANSITION_VIEW_PLANE_DISTANCE (0.001), i.e. the field of view zooms
 *   out to nearly 180° and back, eased by UIGlobals::GetAnimLevel.
 * - While the tunnel shows, the camera rolls about its view axis toward a
 *   RandDouble(0, 360)° target over RandDouble(0.6, 1.8) s, eased the same
 *   way. Each new roll segment re-posts "In Portal Space - Please Wait..."
 *   to the spew box (DisplayStringInfo 0x1a).
 */

import type { TunnelView, TunnelViewSnapshot } from '@ac/acgl2/world/tunnelTypes.js';

export type { TunnelView, TunnelViewSnapshot } from '@ac/acgl2/world/tunnelTypes.js';

export enum TeleportAnimState {
  Off = 0,
  WorldFadeOut = 1,
  TunnelFadeIn = 2,
  Tunnel = 3,
  TunnelContinue = 4,
  TunnelFadeOut = 5,
  WorldFadeIn = 6,
}

/** TELEPORT_ANIM_FPS — the tunnel animation's frame rate. */
export const TELEPORT_ANIM_FPS = 40;
/** TELEPORT_ANIM_FADE_TIME (s). */
export const TELEPORT_ANIM_FADE_TIME = 1;
/** TELEPORT_ANIM_MIN_CONTINUE_TIME (s). Retail's; ours only for a logoff (`retailContinue`). */
export const TELEPORT_ANIM_MIN_CONTINUE_TIME = 2;
/** TELEPORT_ANIM_MAX_CONTINUE_TIME (s). Retail's; ours only for a logoff (`retailContinue`). */
export const TELEPORT_ANIM_MAX_CONTINUE_TIME = 5;
/**
 * Ours, not retail's: the shortest an ARRIVAL's CONTINUE lasts (s) once the destination is ready, counted from the later of end() and the pass
 * that first showed the tunnel (an end() that lands before the tunnel's first pass must not release on the frame it appears). Retail's minimum
 * is 2 s and its cap 5 s; after an arrival both were padding (see the header). The floor is not padding: the tunnel mounts on the loop's first
 * pass and the zoom-out's ease starts slowly, so releasing on the same frame the tunnel appears would show it for no time at its resting view,
 * and the roll and the enter sound would be cut off before the player sees either. 0.3 s is about 18 frames at 60 fps.
 */
export const TELEPORT_ANIM_CONTINUE_FLOOR_TIME = 0.3;
/**
 * Ours, not retail's (PERF.firefox-cover-compile-stall): the longest CONTINUE
 * waits for a sliced GPU warm (s). A tenth of ACE's 5 min MaximumTeleportTime
 * (Player_Tick.cs); at the ~160 ms a link seen in production it is ~180 programs.
 */
export const TELEPORT_ANIM_WARM_HOLD_MAX_TIME = 30;
/** TRANSITION_VIEW_PLANE_DISTANCE — the fully zoomed-out view-plane distance. */
export const TRANSITION_VIEW_PLANE_DISTANCE = 0.001;
/** The CONTINUE release reads 0x78 − get_curr_frame_number (the animation's 120 frames). Retail's; ours only for a logoff (`retailContinue`). */
export const TELEPORT_ANIM_FRAMES = 0x78;
/** The spew notice each roll segment posts (a literal in UseTime). */
export const PORTAL_SPACE_NOTICE = 'In Portal Space - Please Wait...';

/**
 * UIGlobals::Init @ 004ee470: s_pLevelArray, 100 shorts. Each entry is
 * ftol(sin(i · 3.141592 · (1/99)) · 1024), then the running sum scaled to
 * 0..1024 by integer division: an eased S-curve. The constants are the
 * .rdata doubles at 0x7c3550 / 0x7c3548 / 0x7aac78; ftol truncates, and
 * idiv truncates toward zero.
 */
export const ANIM_LEVELS: readonly number[] = (() => {
  const raw: number[] = [];
  let total = 0;
  for (let i = 0; i < 100; i++) {
    const v = Math.trunc(Math.sin(i * 3.141592 * 0.010101010101010102) * 1024);
    raw.push(v);
    total += v;
  }
  const out: number[] = [];
  let run = 0;
  for (let i = 0; i < 100; i++) {
    run += raw[i];
    out.push(Math.trunc((run * 1024) / total));
  }
  return out;
})();

/**
 * UIGlobals::GetAnimLevel @ 004ee540: clamp t to [0, 1] (0x794610 / 0x7928c0),
 * scale by −99.0 (0x7c3558), ftol, and read s_pLevelArray[−that] — the level
 * (0..1024) at index trunc(99·t). Callers scale by 2⁻¹⁰ (0x3f50000000000000).
 */
export function getAnimLevel(t: number): number {
  const c = !(t >= 0) ? 0 : t > 1 ? 1 : t;
  return ANIM_LEVELS[Math.trunc(c * 99)];
}

/** GetAnimLevel as a 0..1 fraction (the callers' × 2⁻¹⁰). */
export function animFraction(t: number): number {
  return getAnimLevel(t) / 1024;
}

// The view-plane distance zoom's field of view and near plane are three-free camera maths shared with the acgl2 renderer
// (@ac/world-geom cameraMatrices.ts, with their derivations); the portal renderer and SceneManager import them from here.
export { fovForViewDistanceRatio, nearForFovChange, ZOOM_NEAR_FLOOR } from '@ac/world-geom/cameraMatrices.js';

/**
 * The retail near plane for a vertical FOV (degrees), as `Render::set_vdst @ 0054b240`
 * sets it: with v = 1 / tan(fov/2), znear is `baseNear` while v >= 0.4 and
 * 0.25 * v below that, so the clipped edge of a tube wall of radius R lands at
 * screen radius v*R/(0.25 v) = 4R half-heights, always off screen. The portal
 * tunnel camera (CreatureMode::Render @ 004529d0 calls set_vdst) needs this
 * during the exit zoom; with a fixed near the wall is clipped to a shrinking disk.
 */
export function nearForRetailVdst(fovDeg: number, baseNear: number): number {
  const v = 1 / Math.tan((fovDeg * Math.PI) / 360);
  if (!(v > 0) || !Number.isFinite(v)) return baseNear;
  return v < 0.4 ? 0.25 * v : baseNear;
}

/** What the renderer and HUD should show at one moment. */
export interface TeleportAnimFrame {
  state: TeleportAnimState;
  /** m_pPortalSpace visible (the tunnel viewport); the SmartBox (world) is hidden while it is. */
  tunnelVisible: boolean;
  /** g / v while a fade overrides the view distance (1 = the game's own), else null. */
  viewDistanceRatio: number | null;
  /** teleportRotationCurAngle (degrees) — the roll about the view axis. */
  rollDeg: number;
  /** True on the frame a new roll segment begins (post the spew notice). */
  postNotice: boolean;
  /** True on the frame the tunnel appears (restart the animation at frame 0). */
  tunnelShown: boolean;
  /** True on the frame the tunnel is torn down (SmartBox::Show; play Sound_UI_ExitPortal). */
  tunnelHidden: boolean;
  /** True on the frame the animation returns to TAS_OFF (SendLoginCompleteNotification). */
  finished: boolean;
}

/** UseTime's roll test: the segment is still running at `now` (Ghidra's `(d < now) == (d == now)` is true only for d > now). */
function rollSegmentRunning(rotStart: number, rotDuration: number, now: number): boolean {
  return rotDuration + rotStart > now;
}

/** teleportRotationCurAngle inside a running segment: eased from its start to its end angle. */
function rollSegmentAngle(rotStart: number, rotDuration: number, rotStartAngle: number, rotEndAngle: number, now: number): number {
  const lvl = getAnimLevel((now - rotStart) / rotDuration);
  return (rotEndAngle - rotStartAngle) * lvl * (1 / 1024) + rotStartAngle;
}

/** teleportCurVDist while `state` is a fade, else null (no override this pass). */
function fadeViewDistance(state: TeleportAnimState, transitionStart: number, gameVDist: number, now: number): number | null {
  const S = TeleportAnimState;
  const fadeT = Math.min(1, (now - transitionStart) / TELEPORT_ANIM_FADE_TIME);
  if (state === S.WorldFadeOut || state === S.TunnelFadeOut) {
    return (TRANSITION_VIEW_PLANE_DISTANCE - gameVDist) * getAnimLevel(fadeT) * (1 / 1024) + gameVDist;
  }
  if (state === S.TunnelFadeIn || state === S.WorldFadeIn) {
    return (gameVDist - TRANSITION_VIEW_PLANE_DISTANCE) * getAnimLevel(fadeT) * (1 / 1024) + TRANSITION_VIEW_PLANE_DISTANCE;
  }
  return null;
}

/**
 * The tunnel's roll, fade ratio and field of view preference at `now`, from a snapshot, for a drawer that has no state machine (a worker while the main thread is
 * blocked). The same arithmetic as TeleportAnimation.update, with no state transition, no mutation and no random draw. It never moves to another state:
 *  - TunnelFadeIn clamps at the end of its fade (ratio 1); Tunnel and TunnelContinue have no fade (null), however long ago they began: the fast arrival exit's
 *    release (and every other) is the main thread's;
 *  - TunnelFadeOut clamps at the fully zoomed view;
 *  - past the end of the roll segment the roll rests at rotEndAngle (where update would draw the next segment).
 *
 * The snapshot taken BEFORE a pass, read at that pass's time, gives the pass's own rollDeg (tunnel states) and viewDistanceRatio. The snapshot taken AFTER a pass
 * that changed state already holds the new state, while update computed its fade before the transition: at TunnelFadeIn's end update says 1 and this says null, at
 * TunnelContinue's release update says null and this says 1 (both are the game's own projection).
 */
export function tunnelViewAt(s: TunnelViewSnapshot, now: number): TunnelView {
  const rollDeg = rollSegmentRunning(s.rotStart, s.rotDuration, now)
    ? rollSegmentAngle(s.rotStart, s.rotDuration, s.rotStartAngle, s.rotEndAngle, now)
    : s.rotEndAngle;
  const v = fadeViewDistance(s.state, s.transitionStart, s.gameVDist, now);
  return { rollDeg, viewDistanceRatio: v === null ? null : s.gameVDist / v, gameFovDeg: s.gameFovDeg };
}

/**
 * The view-distance ratio the WORLD camera takes on one UseTime pass (g / v;
 * null = the game's own projection). Outside the tunnel the fade's override
 * moves the world view (the world fade-in zoom). While the tunnel covers the
 * world it is null, except in TunnelFadeOut: the world draws again then,
 * under the still-opaque tunnel, so the canvas holds a current frame when the
 * tunnel unmounts (GameUI.worldHiddenByPortalSpace). That frame must already
 * be the fully zoomed-out view TAS_WORLD_FADE_IN starts from (the fade-out
 * pass that tears the tunnel down calls SetOverrideFovDistance(true,
 * teleportCurVDist) before SmartBox::Show, and teleportCurVDist is then
 * TRANSITION_VIEW_PLANE_DISTANCE): drawn at the game's own projection, it
 * showed for one frame between the tunnel and the zoom, a visible flash on
 * every exit whose world frame was presented before the teleport loop ran.
 * The ratio base is 1 (TeleportAnimation.begin captures gameVDist = 1); the
 * tear-down pass's own ratio equals this to within floating-point rounding.
 */
export function worldViewDistanceRatio(f: Pick<TeleportAnimFrame, 'state' | 'tunnelVisible' | 'viewDistanceRatio'>): number | null {
  if (!f.tunnelVisible) return f.viewDistanceRatio;
  return f.state === TeleportAnimState.TunnelFadeOut ? 1 / TRANSITION_VIEW_PLANE_DISTANCE : null;
}

/**
 * gmSmartBoxUI's teleport animation. `begin` / `end` are the teleport's edges;
 * `update(now, animFrame)` is one UseTime pass (seconds; the tunnel
 * animation's current frame number).
 */
export class TeleportAnimation {
  state = TeleportAnimState.Off;
  private transitionStart = 0;
  private gameVDist = 1;
  private curVDist = 1;
  private rotStart = 0;
  private rotDuration = 0;
  private rotStartAngle = 0;
  private rotEndAngle = 0;
  private rotCurAngle = 0;
  private tunnelShowing = false;
  /** The pass that first showed the tunnel: an arrival's CONTINUE floor counts from here when end() came first. */
  private tunnelShownAt = -Infinity;

  constructor(private readonly rand: () => number = Math.random) {}

  /** The state tunnelViewAt reads, with the field of view preference the view is drawn with: a fresh plain object, safe to post to a worker. */
  snapshot(gameFovDeg?: number): TunnelViewSnapshot {
    return {
      state: this.state,
      transitionStart: this.transitionStart,
      gameVDist: this.gameVDist,
      rotStart: this.rotStart,
      rotDuration: this.rotDuration,
      rotStartAngle: this.rotStartAngle,
      rotEndAngle: this.rotEndAngle,
      gameFovDeg,
    };
  }

  /** RandDouble(lo, hi). */
  private randDouble(lo: number, hi: number): number {
    return lo + this.rand() * (hi - lo);
  }

  /**
   * BeginTeleportAnimation @ 004d6300. From TAS_OFF the game's own view
   * distance is captured (GetOverrideFovDistance; our ratio base is 1). The
   * roll timer resets to 0, so the first UseTime starts a new segment.
   * (Sound_UI_EnterPortal plays here — the caller's job.)
   */
  begin(state: TeleportAnimState.Tunnel | TeleportAnimState.WorldFadeOut, now: number): void {
    if (this.state === TeleportAnimState.Off) this.gameVDist = 1;
    this.curVDist = this.gameVDist;
    this.rotStart = 0;
    this.rotDuration = 0;
    this.rotStartAngle = 0;
    this.rotEndAngle = 0;
    this.state = state;
    this.transitionStart = now;
  }

  /** EndTeleportAnimation @ 004d65a0: any running animation → TAS_TUNNEL_CONTINUE. */
  end(now: number): void {
    if (this.state === TeleportAnimState.Off) return;
    this.state = TeleportAnimState.TunnelContinue;
    this.transitionStart = now;
    this.curVDist = this.gameVDist; // SetOverrideFovDistance(false, 0)
  }

  /**
   * One gmSmartBoxUI::UseTime pass. `holdContinue`: the destination is not
   * ready yet. It is true while the world's GPU warm is not done
   * (RendererWarmup.tunnelHold: the sliced warm without KHR_parallel_shader_compile,
   * PERF.firefox-cover-compile-stall; with it, the arrival's compile and sweep,
   * PERF.p1-warm-misses) or while the arrival ring still owes blocks. CONTINUE
   * stays while it is true, up to TELEPORT_ANIM_WARM_HOLD_MAX_TIME, and
   * leaves on the first pass after it drops, no sooner than
   * TELEPORT_ANIM_CONTINUE_FLOOR_TIME after the later of end() and the pass
   * that showed the tunnel.
   *
   * `retailContinue` (a logoff, or an arrival with `?portalfastexit=0`): retail's
   * CONTINUE timing - at least TELEPORT_ANIM_MIN_CONTINUE_TIME, then the loop's
   * 1.1-1.3 s-from-the-end window (`animFrame`, the tunnel loop's frame) or
   * TELEPORT_ANIM_MAX_CONTINUE_TIME. `holdContinue` still wins there, exactly as in
   * origin/main (CONTINUE stays until the hold drops, 30 s at most, and then the
   * retail rule applies): the kill switch must not bring back the first-world-draw
   * stall. A logoff never holds (GameUI passes false for it), so its path is unchanged.
   *
   * Two browser-UX exceptions to retail (listed in CLAUDE.md), both for arrivals. The hold: retail had
   * no shader links to wait for, and without it the fade-out's first world draw
   * linked every remaining program in one frame (3.3 s on the live Firefox A/B)
   * with the tunnel frozen. No padding: retail's 2 s minimum and its wait for the
   * loop's window (or 5 s) are gone, so the exit starts as soon as the area is ready.
   */
  update(now: number, animFrame: number, holdContinue = false, retailContinue = false): TeleportAnimFrame {
    const out: TeleportAnimFrame = {
      state: this.state, tunnelVisible: this.tunnelShowing, viewDistanceRatio: null,
      rollDeg: this.rotCurAngle, postNotice: false, tunnelShown: false, tunnelHidden: false, finished: false,
    };
    const S = TeleportAnimState;
    if (this.state === S.Off) return out;

    let override: number | null = null;
    const s0 = this.state;
    if (s0 === S.TunnelFadeIn || s0 === S.Tunnel || s0 === S.TunnelContinue || s0 === S.TunnelFadeOut) {
      if (!this.tunnelShowing) {
        this.tunnelShowing = true;
        this.tunnelShownAt = now;
        out.tunnelShown = true;
      }
      if (rollSegmentRunning(this.rotStart, this.rotDuration, now)) {
        this.rotCurAngle = rollSegmentAngle(this.rotStart, this.rotDuration, this.rotStartAngle, this.rotEndAngle, now);
      } else {
        this.rotCurAngle = this.rotEndAngle;
        this.rotStart = now;
        this.rotDuration = this.randDouble(0.6, 1.8);
        this.rotStartAngle = this.rotCurAngle;
        this.rotEndAngle = this.randDouble(0, 360);
        out.postNotice = true;
      }
    }
    const fadeV = fadeViewDistance(this.state, this.transitionStart, this.gameVDist, now);
    if (fadeV !== null) {
      this.curVDist = fadeV;
      override = this.curVDist;
    }
    if (this.state === S.TunnelContinue) {
      const elapsed = now - this.transitionStart;
      let release: boolean;
      if (holdContinue) {
        // The hold wins on both branches, as origin/main's did: an arrival with `?portalfastexit=0` keeps the first-world-draw stall guard.
        // (A logoff never holds: GameUI passes holdContinue false for it.)
        release = elapsed >= TELEPORT_ANIM_WARM_HOLD_MAX_TIME;
      } else if (retailContinue) {
        const remaining = (TELEPORT_ANIM_FRAMES - animFrame) / TELEPORT_ANIM_FPS;
        release = elapsed >= TELEPORT_ANIM_MIN_CONTINUE_TIME
          && (elapsed >= TELEPORT_ANIM_MAX_CONTINUE_TIME
            || (TELEPORT_ANIM_FADE_TIME + 0.1 < remaining && remaining < TELEPORT_ANIM_FADE_TIME + 0.3));
      } else {
        // 1e-9: `now - from` of two nearby seconds values can read a hair under the floor (5.3 - 5 = 0.2999999999999998).
        release = now - Math.max(this.transitionStart, this.tunnelShownAt) >= TELEPORT_ANIM_CONTINUE_FLOOR_TIME - 1e-9;
      }
      if (release) {
        this.state = S.TunnelFadeOut;
        this.transitionStart = now;
      }
    }
    if (this.state === S.WorldFadeOut && now - this.transitionStart >= TELEPORT_ANIM_FADE_TIME) {
      this.state = S.TunnelFadeIn;
      this.transitionStart = now;
    }
    if (this.state === S.TunnelFadeIn && now - this.transitionStart >= TELEPORT_ANIM_FADE_TIME) {
      this.state = S.Tunnel;
      this.transitionStart = now;
    }
    if (this.state === S.TunnelFadeOut && now - this.transitionStart >= TELEPORT_ANIM_FADE_TIME) {
      // SetOverrideFovDistance(true, teleportCurVDist); hide the tunnel; SmartBox::Show.
      override = this.curVDist;
      this.tunnelShowing = false;
      out.tunnelHidden = true;
      this.state = S.WorldFadeIn;
      this.transitionStart = now;
    }
    if (this.state === S.WorldFadeIn && now - this.transitionStart >= TELEPORT_ANIM_FADE_TIME) {
      this.transitionStart = now - TELEPORT_ANIM_FADE_TIME;
      this.state = S.Off;
      override = null;
      out.finished = true;
    }
    out.state = this.state;
    out.tunnelVisible = this.tunnelShowing;
    out.rollDeg = this.rotCurAngle;
    out.viewDistanceRatio = override === null ? null : this.gameVDist / override;
    return out;
  }
}
