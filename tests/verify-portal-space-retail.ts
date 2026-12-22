/**
 * Portal space as retail draws and times it (behavioural: drives the real
 * PortalSpaceModel / PortalSpaceClock helpers / GameUI).
 *
 * Ground truth, decompiled EoL client (acclient-decompiled.annotated.c):
 * - gmSmartBoxUI::PostInit @ 004d6b60 — teleportObj = makeObject(GetDIDByEnum
 *   (0x10000001)); the CreatureMode viewport 0x10000436: DISTANT_LIGHT 2.0
 *   along (0.3, −1.9, 0.65), camera (0.24, −2.7, 0.88), UseSmartboxFOV.
 * - gmSmartBoxUI::UseTime @ 004d6e30 — set_sequence_animation(GetDIDByEnum
 *   (0x10000002), …, TELEPORT_ANIM_FPS 40); the eased random roll
 *   (RandDouble(0.6,1.8) s toward RandDouble(0,360)°, a new spew notice per
 *   segment); the fades as view-plane-distance overrides toward
 *   TRANSITION_VIEW_PLANE_DISTANCE 0.001 over TELEPORT_ANIM_FADE_TIME 1 s;
 *   CONTINUE ≥ 2 s, released 1.1–1.3 s before the 120-frame animation's
 *   end or at 5 s.
 * - BeginTeleportAnimation @ 004d6300 (a teleport goes straight to
 *   TAS_TUNNEL), EndTeleportAnimation @ 004d65a0 (→ TAS_TUNNEL_CONTINUE).
 * - UIGlobals::Init @ 004ee470 / GetAnimLevel @ 004ee540 — the ease table.
 * Replaces the invented fly-down-a-cylinder tunnel (fog, weave, texture
 * scroll, sprite specks, 2 s / 3 s hide timers, CSS opacity fades).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import {
  ANIM_LEVELS, getAnimLevel, animFraction, fovForViewDistanceRatio, TeleportAnimation, TeleportAnimState,
  TRANSITION_VIEW_PLANE_DISTANCE, PORTAL_SPACE_NOTICE, worldViewDistanceRatio,
  TELEPORT_ANIM_CONTINUE_FLOOR_TIME, TELEPORT_ANIM_WARM_HOLD_MAX_TIME,
} from '../packages/renderer/src/effects/PortalSpaceModel.js';
import {
  resolvePortalSpaceDids, portalAnimFrame, PORTAL_SETUP_ID, PORTAL_ANIMATION_ID, PORTAL_DID_MAPPER,
  PORTAL_SETUP_ENUM, PORTAL_ANIMATION_ENUM,
} from '../packages/renderer/src/effects/PortalSpaceClock.js';
import { PORTAL_CAMERA_POSITION, PORTAL_LIGHT_DIRECTION, PORTAL_LIGHT_INTENSITY } from '../packages/acgl2/src/index.js';

describe('UIGlobals::GetAnimLevel — the retail ease table', () => {
  it('100 levels rising from 0 to 1024: the cumulative-sine S-curve', () => {
    expect(ANIM_LEVELS).toHaveLength(100);
    expect(ANIM_LEVELS[0]).toBe(0);
    expect(ANIM_LEVELS[99]).toBe(1024);
    for (let i = 1; i < 100; i++) expect(ANIM_LEVELS[i]).toBeGreaterThanOrEqual(ANIM_LEVELS[i - 1]);
    // Slow–fast–slow: the middle step is far larger than the first and last.
    expect(ANIM_LEVELS[50] - ANIM_LEVELS[49]).toBeGreaterThan(8 * (ANIM_LEVELS[1] - ANIM_LEVELS[0]));
    expect(Math.abs(ANIM_LEVELS[49] + ANIM_LEVELS[50] - 1024)).toBeLessThan(40);
  });
  it('clamps t to [0, 1] and reads index trunc(99·t)', () => {
    expect(getAnimLevel(-3)).toBe(0);
    expect(getAnimLevel(Number.NaN)).toBe(0);
    expect(getAnimLevel(7)).toBe(1024);
    expect(getAnimLevel(0.5)).toBe(ANIM_LEVELS[49]);
    expect(getAnimLevel(0.999)).toBe(ANIM_LEVELS[98]);
    expect(animFraction(1)).toBe(1);
  });
});

describe('the view-distance override → field of view', () => {
  it('ratio 1 is the game projection; the fully zoomed-out 1/0.001 is ~180° (capped at 179)', () => {
    expect(fovForViewDistanceRatio(50, 1)).toBeCloseTo(50, 9);
    expect(fovForViewDistanceRatio(50, 1 / TRANSITION_VIEW_PLANE_DISTANCE)).toBe(179);
    expect(fovForViewDistanceRatio(50, 2)).toBeGreaterThan(50);
    expect(fovForViewDistanceRatio(50, 2)).toBeCloseTo(2 * Math.atan(Math.tan((25 * Math.PI) / 180) * 2) * 180 / Math.PI, 9);
  });
});

describe('TeleportAnimation — gmSmartBoxUI::UseTime', () => {
  it('a teleport goes straight to the tunnel: shown at once, a roll segment and the notice on the first pass', () => {
    const a = new TeleportAnimation(() => 0.5);
    a.begin(TeleportAnimState.Tunnel, 10);
    const f = a.update(10, 0);
    expect(f.state).toBe(TeleportAnimState.Tunnel);
    expect(f.tunnelShown).toBe(true);
    expect(f.tunnelVisible).toBe(true);
    expect(f.postNotice).toBe(true);
    expect(f.viewDistanceRatio).toBeNull(); // no fade on a teleport's way in
    expect(a.update(10.1, 4).tunnelShown).toBe(false);
  });

  it('the roll eases toward RandDouble(0,360) over RandDouble(0.6,1.8) s, then starts the next segment (and notice)', () => {
    const seq = [0, 0.5, 1, 0.25]; // duration 0.6 s → 180°, then duration 1.8 s → 90°
    let i = 0;
    const a = new TeleportAnimation(() => seq[i++ % seq.length]);
    a.begin(TeleportAnimState.Tunnel, 0);
    a.update(0.001, 0); // segment 1: 0° → 180° over 0.6 s
    const mid = a.update(0.301, 0);
    expect(mid.postNotice).toBe(false);
    expect(mid.rollDeg).toBeCloseTo(180 * getAnimLevel(0.3 / 0.6) / 1024, 9);
    const next = a.update(0.7, 0); // past 0.601: the end angle, a new segment
    expect(next.rollDeg).toBe(180);
    expect(next.postNotice).toBe(true);
    const later = a.update(0.7 + 0.9, 0); // segment 2: 180° → 90° over 1.8 s
    expect(later.rollDeg).toBeCloseTo(180 + (90 - 180) * getAnimLevel(0.5) / 1024, 9);
  });

  it('every roll duration lies in [0.6, 1.8)', () => {
    const durations: number[] = [];
    const a = new TeleportAnimation();
    a.begin(TeleportAnimState.Tunnel, 0);
    let last = 0;
    for (let t = 0; t < 400; t += 0.05) {
      if (a.update(t, 0).postNotice) { if (t > 0) durations.push(t - last); last = t; }
    }
    expect(durations.length).toBeGreaterThan(100);
    for (const d of durations) { expect(d).toBeGreaterThanOrEqual(0.6 - 1e-9); expect(d).toBeLessThan(1.8 + 0.05 + 1e-9); }
  });

  // Browser-UX exception to retail (CLAUDE.md): retail's CONTINUE padding (2 s minimum, then the 1.1-1.3 s-before-loop-end window or 5 s) is gone.
  it('end → CONTINUE leaves on the first pass after the 0.3 s floor when nothing holds it: no 2 s minimum, no loop alignment, no 5 s cap', () => {
    // Every animFrame, including the ones retail's 1.1-1.3 s window and its 5 s cap keyed on, now releases at the floor.
    for (const frame of [0, 72, 119]) {
      const a = new TeleportAnimation(() => 0.5);
      a.begin(TeleportAnimState.Tunnel, 0);
      a.update(0, frame);
      a.end(1);
      expect(a.update(1.0, frame).state).toBe(TeleportAnimState.TunnelContinue); // the end() instant: the floor has not passed
      expect(a.update(1 + TELEPORT_ANIM_CONTINUE_FLOOR_TIME - 0.01, frame).state).toBe(TeleportAnimState.TunnelContinue);
      expect(a.update(1 + TELEPORT_ANIM_CONTINUE_FLOOR_TIME, frame).state).toBe(TeleportAnimState.TunnelFadeOut);
    }
  });

  it('the floor is short (retail padded 2-5 s) but not zero', () => {
    expect(TELEPORT_ANIM_CONTINUE_FLOOR_TIME).toBeGreaterThan(0);
    expect(TELEPORT_ANIM_CONTINUE_FLOOR_TIME).toBeLessThanOrEqual(0.5);
  });

  it('a warm hold keeps CONTINUE up; it leaves on the first pass after the hold drops, with no further wait', () => {
    const a = new TeleportAnimation(() => 0.5);
    a.begin(TeleportAnimState.Tunnel, 0);
    a.update(0, 0);
    a.end(0);
    // Held well past the floor, past retail's old 5 s cap, and at a frame retail's window would have released on.
    for (const t of [0.3, 1, 2.5, 5, 5.5, 12, 29.9]) expect(a.update(t, 72, true).state).toBe(TeleportAnimState.TunnelContinue);
    const f = a.update(30.5, 0, false);
    expect(f.state).toBe(TeleportAnimState.TunnelFadeOut); // the hold dropped: gone at once
    // The hold dropping early (at 3 s) is gone at 3 s, not at retail's 5 s.
    const b = new TeleportAnimation(() => 0.5);
    b.begin(TeleportAnimState.Tunnel, 0);
    b.update(0, 0, true);
    b.end(0);
    expect(b.update(2.9, 0, true).state).toBe(TeleportAnimState.TunnelContinue);
    expect(b.update(3.0, 0, false).state).toBe(TeleportAnimState.TunnelFadeOut);
  });

  it('a hold that never drops still lets go at TELEPORT_ANIM_WARM_HOLD_MAX_TIME', () => {
    const a = new TeleportAnimation(() => 0.5);
    a.begin(TeleportAnimState.Tunnel, 0);
    a.update(0, 0, true);
    a.end(0);
    expect(a.update(TELEPORT_ANIM_WARM_HOLD_MAX_TIME - 0.01, 0, true).state).toBe(TeleportAnimState.TunnelContinue);
    expect(a.update(TELEPORT_ANIM_WARM_HOLD_MAX_TIME, 0, true).state).toBe(TeleportAnimState.TunnelFadeOut);
  });

  it('a hold that drops inside the floor still waits out the floor', () => {
    const a = new TeleportAnimation(() => 0.5);
    a.begin(TeleportAnimState.Tunnel, 0);
    a.update(0, 0, true);
    a.end(0);
    expect(a.update(0.1, 0, true).state).toBe(TeleportAnimState.TunnelContinue);
    expect(a.update(0.2, 0, false).state).toBe(TeleportAnimState.TunnelContinue);
    expect(a.update(TELEPORT_ANIM_CONTINUE_FLOOR_TIME, 0, false).state).toBe(TeleportAnimState.TunnelFadeOut);
  });

  it('the floor counts from the tunnel\'s first visible pass when end() came first (the login: end() lands before any pass)', () => {
    const a = new TeleportAnimation(() => 0.5);
    a.begin(TeleportAnimState.Tunnel, 0);
    a.end(0.1); // before the loop's first pass
    const first = a.update(5, 0, false); // the pass that first shows the tunnel, long after end()
    expect(first.tunnelShown).toBe(true);
    expect(first.state).toBe(TeleportAnimState.TunnelContinue); // measured from end() it would release here, on the frame the tunnel appears
    expect(a.update(5 + 0.29, 0, false).state).toBe(TeleportAnimState.TunnelContinue);
    expect(a.update(5 + TELEPORT_ANIM_CONTINUE_FLOOR_TIME, 0, false).state).toBe(TeleportAnimState.TunnelFadeOut);
  });

  it('retailContinue (a logoff, or an arrival with ?portalfastexit=0): at least 2 s, then the loop window or the 5 s cap', () => {
    const mk = (): TeleportAnimation => {
      const a = new TeleportAnimation(() => 0.5);
      a.begin(TeleportAnimState.Tunnel, 0);
      a.update(0, 0, false, true);
      a.end(1);
      return a;
    };
    // At least 2 s, whatever the loop frame says.
    const a = mk();
    expect(a.update(1.3, 72, false, true).state).toBe(TeleportAnimState.TunnelContinue); // the floor an arrival would release at
    expect(a.update(2.9, 72, false, true).state).toBe(TeleportAnimState.TunnelContinue); // 1.9 s in, frame 72 is in the window but 2 s has not passed
    expect(a.update(3.0, 72, false, true).state).toBe(TeleportAnimState.TunnelFadeOut); // 2 s in, 1.2 s left on the loop
    // Outside the window: held to the 5 s cap.
    const b = mk();
    expect(b.update(5.9, 0, false, true).state).toBe(TeleportAnimState.TunnelContinue); // 4.9 s in, 3 s left
    expect(b.update(6.0, 0, false, true).state).toBe(TeleportAnimState.TunnelFadeOut); // the 5 s cap
  });

  it('retailContinue does NOT drop the warm hold (as origin/main did for an arrival): held CONTINUE stays up past the 5 s cap and the loop window, to the 30 s hold cap', () => {
    const mk = (): TeleportAnimation => {
      const a = new TeleportAnimation(() => 0.5);
      a.begin(TeleportAnimState.Tunnel, 0);
      a.update(0, 0, false, true);
      a.end(1);
      return a;
    };
    const a = mk();
    for (const t of [2.0, 3.0, 6.0, 12.0, 30.9]) expect(a.update(t, 72, true, true).state).toBe(TeleportAnimState.TunnelContinue); // 72: a frame inside retail's window
    expect(a.update(31.0, 72, true, true).state).toBe(TeleportAnimState.TunnelFadeOut); // 30 s after end(1): the backstop
    // The hold dropping at 6 s hands over to retail's rule: past the 5 s cap, so it leaves at once.
    const b = mk();
    expect(b.update(6.0, 0, true, true).state).toBe(TeleportAnimState.TunnelContinue);
    expect(b.update(6.1, 0, false, true).state).toBe(TeleportAnimState.TunnelFadeOut);
    // The hold dropping at 2.5 s with the loop outside its window: retail's rule still waits for the 5 s cap.
    const c = mk();
    expect(c.update(2.5, 0, true, true).state).toBe(TeleportAnimState.TunnelContinue);
    expect(c.update(2.6, 0, false, true).state).toBe(TeleportAnimState.TunnelContinue);
    expect(c.update(6.0, 0, false, true).state).toBe(TeleportAnimState.TunnelFadeOut);
  });

  it('begin() during CONTINUE (a back-to-back teleport) goes back into the tunnel; the next end() starts a fresh CONTINUE with its own floor', () => {
    const a = new TeleportAnimation(() => 0.5);
    a.begin(TeleportAnimState.Tunnel, 0);
    a.update(0, 0);
    a.end(1);
    expect(a.update(1.1, 0).state).toBe(TeleportAnimState.TunnelContinue);
    a.begin(TeleportAnimState.Tunnel, 1.2); // the second teleport begins inside the first one's floor
    const back = a.update(1.25, 0);
    expect(back.state).toBe(TeleportAnimState.Tunnel);
    expect(back.tunnelVisible).toBe(true); // the tunnel never went away
    expect(back.tunnelShown).toBe(false); // ...so it is not re-shown
    expect(a.update(9, 0).state).toBe(TeleportAnimState.Tunnel); // no stale release of the first CONTINUE
    a.end(9.5);
    expect(a.update(9.5 + TELEPORT_ANIM_CONTINUE_FLOOR_TIME - 0.05, 0).state).toBe(TeleportAnimState.TunnelContinue);
    expect(a.update(9.5 + TELEPORT_ANIM_CONTINUE_FLOOR_TIME, 0).state).toBe(TeleportAnimState.TunnelFadeOut);
  });

  it('begin() during the fade-out (an arrival right behind another) goes back into the tunnel, which is still up', () => {
    const a = new TeleportAnimation(() => 0.5);
    a.begin(TeleportAnimState.Tunnel, 0);
    a.update(0, 0);
    a.end(0);
    expect(a.update(TELEPORT_ANIM_CONTINUE_FLOOR_TIME, 0).state).toBe(TeleportAnimState.TunnelFadeOut);
    a.begin(TeleportAnimState.Tunnel, 0.6);
    const f = a.update(0.7, 0);
    expect(f.state).toBe(TeleportAnimState.Tunnel);
    expect(f.tunnelVisible).toBe(true);
    expect(f.viewDistanceRatio).toBeNull(); // no zoom override: back at the tunnel's own view
  });

  it('end() twice: a second end() during TunnelFadeOut restarts CONTINUE (retail EndTeleportAnimation takes any running animation), and one during Off does nothing', () => {
    const a = new TeleportAnimation(() => 0.5);
    a.begin(TeleportAnimState.Tunnel, 0);
    a.update(0, 0);
    a.end(0);
    expect(a.update(TELEPORT_ANIM_CONTINUE_FLOOR_TIME, 0).state).toBe(TeleportAnimState.TunnelFadeOut);
    const t = TELEPORT_ANIM_CONTINUE_FLOOR_TIME + 0.4;
    expect(a.update(t, 0).state).toBe(TeleportAnimState.TunnelFadeOut);
    a.end(t); // a second arrival's position lands mid zoom-out
    const again = a.update(t + 0.01, 0);
    expect(again.state).toBe(TeleportAnimState.TunnelContinue);
    expect(again.tunnelVisible).toBe(true); // the tunnel is still up: no tear-down, no second tunnelShown
    expect(again.tunnelHidden).toBe(false);
    expect(again.viewDistanceRatio).toBeNull();
    expect(a.update(t + TELEPORT_ANIM_CONTINUE_FLOOR_TIME, 0).state).toBe(TeleportAnimState.TunnelFadeOut); // its own floor
    // From Off, end() is ignored.
    const o = new TeleportAnimation(() => 0.5);
    o.end(3);
    expect(o.state).toBe(TeleportAnimState.Off);
    expect(o.update(9, 0).finished).toBe(false);
  });

  it('the original exit is intact after the early release: 1 s zoom-out, tear-down with the exit sound, 1 s zoom-in, then OFF (total end-to-OFF = floor + 2 s)', () => {
    const a = new TeleportAnimation(() => 0.5);
    a.begin(TeleportAnimState.Tunnel, 0);
    a.update(0, 0);
    a.end(0);
    const t0 = TELEPORT_ANIM_CONTINUE_FLOOR_TIME;
    expect(a.update(t0, 0).state).toBe(TeleportAnimState.TunnelFadeOut);
    expect(a.update(t0 + 0.99, 0).tunnelHidden).toBe(false); // the zoom-out is a full second
    expect(a.update(t0 + 0.99, 0).state).toBe(TeleportAnimState.TunnelFadeOut);
    const torn = a.update(t0 + 1 + 1e-6, 0);
    expect(torn.tunnelHidden).toBe(true); // GameUI plays Sound_UI_ExitPortal on this frame
    expect(torn.state).toBe(TeleportAnimState.WorldFadeIn);
    expect(a.update(t0 + 1.99, 0).finished).toBe(false); // the zoom-in is a full second
    const done = a.update(t0 + 2 + 1e-4, 0);
    expect(done.finished).toBe(true); // LoginComplete goes out here
    expect(done.state).toBe(TeleportAnimState.Off);
  });

  it('the roll keeps running through the shortened CONTINUE and the fade-out (each new segment still posts the notice)', () => {
    const a = new TeleportAnimation(() => 0.5);
    a.begin(TeleportAnimState.Tunnel, 0);
    a.update(0, 0); // segment 1: 0.6 + 0.5 * 1.2 = 1.2 s
    a.end(0.5);
    const mid = a.update(0.7, 0);
    expect(mid.state).toBe(TeleportAnimState.TunnelContinue);
    expect(mid.rollDeg).toBeGreaterThan(0);
    const out = a.update(1.3, 0); // segment 1 ended at 1.2 s: segment 2 starts; the floor (0.5 + 0.3) has passed, so this pass releases
    expect(out.state).toBe(TeleportAnimState.TunnelFadeOut);
    expect(out.postNotice).toBe(true);
  });

  it('the exit: the tunnel zooms out over 1 s, is torn down, the world zooms back in over 1 s, then OFF', () => {
    const a = new TeleportAnimation(() => 0.5);
    a.begin(TeleportAnimState.Tunnel, 0);
    a.update(0, 0);
    a.end(0);
    expect(a.update(5, 0).state).toBe(TeleportAnimState.TunnelFadeOut);
    const half = a.update(5.5, 0);
    expect(half.tunnelVisible).toBe(true);
    const v = (TRANSITION_VIEW_PLANE_DISTANCE - 1) * getAnimLevel(0.5) / 1024 + 1;
    expect(half.viewDistanceRatio).toBeCloseTo(1 / v, 9);
    const torn = a.update(6.0, 0);
    expect(torn.tunnelHidden).toBe(true);
    expect(torn.tunnelVisible).toBe(false);
    expect(torn.state).toBe(TeleportAnimState.WorldFadeIn);
    const zoomIn = a.update(6.5, 0);
    expect(zoomIn.tunnelVisible).toBe(false);
    const w = (1 - TRANSITION_VIEW_PLANE_DISTANCE) * getAnimLevel(0.5) / 1024 + TRANSITION_VIEW_PLANE_DISTANCE;
    expect(zoomIn.viewDistanceRatio).toBeCloseTo(1 / w, 9);
    const done = a.update(7.0, 0);
    expect(done.finished).toBe(true);
    expect(done.state).toBe(TeleportAnimState.Off);
    expect(done.viewDistanceRatio).toBeNull();
  });

  it('worldViewDistanceRatio: null under the tunnel, the zoom start under its fade-out, the fade ratio outside', () => {
    const a = new TeleportAnimation(() => 0.5);
    a.begin(TeleportAnimState.Tunnel, 0);
    expect(worldViewDistanceRatio(a.update(0, 0))).toBeNull();
    a.end(0);
    expect(worldViewDistanceRatio(a.update(0.1, 0))).toBeNull(); // CONTINUE (inside the floor)
    const fadeOut = a.update(5, 0);
    expect(fadeOut.state).toBe(TeleportAnimState.TunnelFadeOut);
    expect(worldViewDistanceRatio(fadeOut)).toBe(1 / TRANSITION_VIEW_PLANE_DISTANCE);
    expect(worldViewDistanceRatio(a.update(5.5, 0))).toBe(1 / TRANSITION_VIEW_PLANE_DISTANCE);
    // The tear-down pass hands the world the same ratio: no step between the last covered and first uncovered frame.
    const torn = a.update(6.0, 0);
    expect(torn.tunnelHidden).toBe(true);
    expect(worldViewDistanceRatio(torn)).toBeCloseTo(1 / TRANSITION_VIEW_PLANE_DISTANCE, 9);
    const zoomIn = a.update(6.5, 0);
    expect(worldViewDistanceRatio(zoomIn)).toBe(zoomIn.viewDistanceRatio);
    expect(worldViewDistanceRatio(a.update(7.0, 0))).toBeNull();
    // The logoff's tunnel fade-in covers the world too: no override.
    const logoff = new TeleportAnimation(() => 0.5);
    logoff.begin(TeleportAnimState.WorldFadeOut, 0);
    logoff.update(1.0, 0);
    const shown = logoff.update(1.01, 0);
    expect(shown.state).toBe(TeleportAnimState.TunnelFadeIn);
    expect(worldViewDistanceRatio(shown)).toBeNull();
  });

  it('the logoff path zooms the WORLD out first, then fades the tunnel in', () => {
    const a = new TeleportAnimation(() => 0.5);
    a.begin(TeleportAnimState.WorldFadeOut, 0);
    const out = a.update(0.5, 0);
    expect(out.tunnelVisible).toBe(false);
    expect(out.viewDistanceRatio!).toBeGreaterThan(1);
    const into = a.update(1.0, 0);
    expect(into.state).toBe(TeleportAnimState.TunnelFadeIn);
    const shown = a.update(1.01, 0);
    expect(shown.tunnelShown).toBe(true);
    expect(shown.viewDistanceRatio!).toBeGreaterThan(100); // just zoomed out
    expect(a.update(2.0, 0).state).toBe(TeleportAnimState.Tunnel);
  });
});

describe('PortalSpaceClock helpers', () => {
  it('resolves the DidMapper enums (shipped values without a mapper) and loops the 40 fps animation', () => {
    expect(resolvePortalSpaceDids(null)).toEqual({ setup: PORTAL_SETUP_ID, animation: PORTAL_ANIMATION_ID });
    const mapper = { client: { enumToId: new Map([[PORTAL_SETUP_ENUM, 0x02000999], [PORTAL_ANIMATION_ENUM, 0x03000999]]) } };
    expect(resolvePortalSpaceDids(mapper as never)).toEqual({ setup: 0x02000999, animation: 0x03000999 });
    expect(portalAnimFrame(1, 120)).toBe(40);
    expect(portalAnimFrame(3.0, 120)).toBe(0);
    expect(portalAnimFrame(3.024, 120)).toBe(0);
    expect(portalAnimFrame(3.026, 120)).toBe(1);
  });
  it('the CreatureMode constants are PostInit\'s', () => {
    expect(Array.from(PORTAL_CAMERA_POSITION)).toEqual([0.24, -2.7, 0.88]);
    expect(Array.from(PORTAL_LIGHT_DIRECTION)).toEqual([0.3, -1.9, 0.65]);
    expect(PORTAL_LIGHT_INTENSITY).toBe(2.0);
  });
});

const PORTAL_DAT = 'dat/client_portal.dat';
const EXE = 'reference/client-eol/acclient.exe';

describe.skipIf(!fs.existsSync(PORTAL_DAT))('real DAT: the portal-space object and its animation', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let db: any; let dat: any;
  beforeAll(async () => {
    dat = await import('@ac/dat-parser');
    const b = fs.readFileSync(PORTAL_DAT);
    db = new dat.DatDatabase(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  });
  it('DidMapper 0x25000010 maps 0x10000001 → Setup 0x02000306 and 0x10000002 → Animation 0x030005AC', async () => {
    const { readDidMapper } = await import('../packages/dat-parser/src/file-types/DidMapper.js');
    const m = readDidMapper(new dat.DatReader(db.getFileData(PORTAL_DID_MAPPER)));
    expect(resolvePortalSpaceDids(m)).toEqual({ setup: 0x02000306, animation: 0x030005ac });
  });
  it('the animation has 120 frames (UseTime\'s 0x78) over the Setup\'s 2 parts', async () => {
    const { Animation } = await import('../packages/dat-parser/src/file-types/Animation.js');
    const { SetupModel } = await import('../packages/dat-parser/src/file-types/SetupModel.js');
    const anim = new Animation(new dat.DatReader(db.getFileData(PORTAL_ANIMATION_ID)));
    const setup = new SetupModel(new dat.DatReader(db.getFileData(PORTAL_SETUP_ID)));
    expect(anim.partFrames).toHaveLength(120);
    expect(setup.parts).toEqual([0x0100080b, 0x0100080b]);
    for (const f of anim.partFrames) expect(f.frames).toHaveLength(2);
  });
});

describe.skipIf(!fs.existsSync(EXE))('acclient.exe: the ease table\'s constants', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let rd: (va: number, kind: 'f64' | 'f32') => number;
  beforeAll(() => {
    const f = fs.readFileSync(EXE);
    const pe = f.readUInt32LE(0x3c);
    const n = f.readUInt16LE(pe + 6);
    const opt = f.readUInt16LE(pe + 20);
    const base = f.readUInt32LE(pe + 24 + 28);
    const secs: Array<[number, number, number]> = [];
    for (let i = 0; i < n; i++) {
      const o = pe + 24 + opt + i * 40;
      secs.push([f.readUInt32LE(o + 12) + base, Math.max(f.readUInt32LE(o + 8), f.readUInt32LE(o + 16)), f.readUInt32LE(o + 20)]);
    }
    rd = (va, kind) => {
      for (const [s, sz, raw] of secs) {
        if (va >= s && va < s + sz) return kind === 'f64' ? f.readDoubleLE(raw + va - s) : f.readFloatLE(raw + va - s);
      }
      throw new Error('unmapped');
    };
  });
  it('Init: π ≈ 3.141592, 1/99, ×1024; GetAnimLevel: ×−99 after clamping to [0, 1]', () => {
    expect(rd(0x7c3550, 'f64')).toBe(3.141592);
    expect(rd(0x7c3548, 'f64')).toBeCloseTo(1 / 99, 15);
    expect(rd(0x7aac78, 'f64')).toBe(1024);
    expect(rd(0x7c3558, 'f32')).toBe(-99);
    expect(rd(0x794610, 'f64')).toBe(0);
    expect(rd(0x7928c0, 'f64')).toBe(1);
  });
});

describe('GameUI drives it (happy-dom)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let H: any;
  const ratios: Array<number | null> = [];
  /** What UIHost.portalTunnelHold reports: the arrival's GPU warm / ring still owes work. */
  let warmHold = false;
  beforeAll(async () => {
    const { mountGameUI } = await import('./_harness/gameui.js');
    H = await mountGameUI();
    H.ui.setUIHost({ gameFov: 90, setViewDistanceRatio: (r: number | null) => ratios.push(r), portalTunnelHold: () => warmHold });
    H.ui.playUISound = () => {};
  });
  afterAll(() => H?.teardown());

  it('show → tunnel overlay + notice on the first pass; end → tunnel zooms out after the 0.3 s floor, is torn down, world zoom-in, then OFF', () => {
    const ui = H.ui;
    warmHold = false;
    const notices: string[] = [];
    const orig = ui.displayErrorText.bind(ui);
    ui.displayErrorText = (t: string) => { notices.push(t); return orig(t); };
    ui.showPortalSpace();
    expect(ui.portalSpaceState).toBe(TeleportAnimState.Tunnel);
    expect(notices).toEqual([]); // not on Begin — on the first UseTime pass
    const t0 = performance.now() / 1000;
    ui.teleportTick(t0);
    expect(ui.portalSpaceCovering).toBe(true);
    expect(notices).toEqual([PORTAL_SPACE_NOTICE]);
    ui.endPortalSpace();
    ui.teleportTick(t0 + 0.1);
    expect(ui.portalSpaceState).toBe(TeleportAnimState.TunnelContinue); // inside the floor
    ui.teleportTick(t0 + 0.5); // past the floor (with slack for the real clock endPortalSpace stamps), nothing held: fade out. Retail waited 2-5 s here.
    expect(ui.portalSpaceState).toBe(TeleportAnimState.TunnelFadeOut);
    expect(ui.portalSpaceCovering).toBe(true);
    ui.teleportTick(t0 + 1.6); // the 1 s zoom-out is over: the tunnel is torn down, the world zooms in
    expect(ui.portalSpaceCovering).toBe(false);
    expect(ui.portalSpaceState).toBe(TeleportAnimState.WorldFadeIn);
    ratios.length = 0;
    ui.teleportTick(t0 + 2.1);
    expect(ratios.at(-1)!).toBeGreaterThan(1);
    ui.teleportTick(t0 + 2.7);
    expect(ui.portalSpaceState).toBe(TeleportAnimState.Off);
    expect(ratios.at(-1)).toBeNull();
  });

  it('UIHost.portalTunnelHold keeps CONTINUE up (the GPU warm / arrival ring), and CONTINUE leaves on the first pass after it drops', () => {
    const ui = H.ui;
    ui.showPortalSpace();
    const t0 = performance.now() / 1000;
    ui.teleportTick(t0);
    warmHold = true;
    ui.endPortalSpace();
    for (const dt of [0.5, 2.5, 6, 20]) {
      ui.teleportTick(t0 + dt);
      expect(ui.portalSpaceState).toBe(TeleportAnimState.TunnelContinue);
    }
    warmHold = false;
    ui.teleportTick(t0 + 20.1);
    expect(ui.portalSpaceState).toBe(TeleportAnimState.TunnelFadeOut);
    ui.hidePortalSpace();
  });

  it('a logoff fade keeps retail\'s CONTINUE (at least 2 s, 5 s cap) and never waits on the warm hold', () => {
    const ui = H.ui;
    warmHold = true;
    try {
      ui.noteLogOffRequested(false);
      // Past the request's 3 s delay, on a whole second: the steps below are exactly the 1 s fade, and from a fractional
      // start t1, (t1 + 1.0) - t1 or (t1 + 2.0) - (t1 + 1.0) can round to just under 1, so a fade did not end.
      const t1 = Math.ceil(performance.now() / 1000) + 4;
      expect(ui.pollLogOffRequest(t1)).toBe(true);
      expect(ui.portalSpaceState).toBe(TeleportAnimState.WorldFadeOut);
      ui.teleportTick(t1 + 1.0); // WorldFadeOut -> TunnelFadeIn
      ui.teleportTick(t1 + 2.0); // TunnelFadeIn -> Tunnel
      expect(ui.portalSpaceState).toBe(TeleportAnimState.Tunnel);
      ui.teleportTick(t1 + 2.1); // the loop ends a logoff's tunnel itself: CONTINUE
      expect(ui.portalSpaceState).toBe(TeleportAnimState.TunnelContinue);
      ui.teleportTick(t1 + 2.5); // an arrival would be gone by now
      expect(ui.portalSpaceState).toBe(TeleportAnimState.TunnelContinue);
      ui.teleportTick(t1 + 4.0); // 1.9 s in
      expect(ui.portalSpaceState).toBe(TeleportAnimState.TunnelContinue);
      ui.teleportTick(t1 + 7.2); // past the 5 s cap, warmHold true and ignored
      expect(ui.portalSpaceState).toBe(TeleportAnimState.TunnelFadeOut);
    } finally {
      warmHold = false;
      ui.hidePortalSpace();
    }
  });

  it('?portalfastexit=0 (portalFastExitOverride = false) gives an arrival retail\'s padding back: at least 2 s, and the page default is the fast exit', async () => {
    const { portalFastExitOn } = await import('../packages/renderer/src/dreamweave/perf/perfSwitch.js');
    expect(portalFastExitOn()).toBe(true); // no ?portalfastexit= on the test page: on in every edition
    const ui = H.ui;
    warmHold = false;
    ui.portalFastExitOverride = false;
    try {
      ui.showPortalSpace();
      const t0 = performance.now() / 1000;
      ui.teleportTick(t0);
      ui.endPortalSpace();
      ui.teleportTick(t0 + 0.5); // an arrival with the fast exit would be gone by now
      expect(ui.portalSpaceState).toBe(TeleportAnimState.TunnelContinue);
      ui.teleportTick(t0 + 1.9);
      expect(ui.portalSpaceState).toBe(TeleportAnimState.TunnelContinue);
      ui.teleportTick(t0 + 6.0); // the 5 s cap
      expect(ui.portalSpaceState).toBe(TeleportAnimState.TunnelFadeOut);
    } finally {
      ui.portalFastExitOverride = null;
      ui.hidePortalSpace();
    }
  });

  it('?portalfastexit=0 keeps the warm hold: an arrival with portalFastExitOverride = false and warmHold = true is still in CONTINUE at t0+6, and leaves after the hold drops', () => {
    const ui = H.ui;
    ui.portalFastExitOverride = false;
    warmHold = true;
    try {
      ui.showPortalSpace();
      const t0 = performance.now() / 1000;
      ui.teleportTick(t0);
      ui.endPortalSpace();
      for (const dt of [0.5, 2.5, 6.0]) {
        ui.teleportTick(t0 + dt);
        expect(ui.portalSpaceState).toBe(TeleportAnimState.TunnelContinue); // past retail's 5 s cap, held
      }
      warmHold = false;
      ui.teleportTick(t0 + 6.1);
      expect(ui.portalSpaceState).toBe(TeleportAnimState.TunnelFadeOut);
    } finally {
      warmHold = false;
      ui.portalFastExitOverride = null;
      ui.hidePortalSpace();
    }
  });

  // 2026-12-02 owner capture: one frame of the world at its own projection
  // flashed between the tunnel's fade-out and the arrival zoom. The world
  // draws under the fade-out, so it must already be at the zoom's start.
  it('the world draws its fade-out frames at the arrival zoom, continuous with the tear-down pass', () => {
    const ui = H.ui;
    ui.showPortalSpace();
    const t0 = performance.now() / 1000;
    ui.teleportTick(t0);
    ratios.length = 0;
    ui.teleportTick(t0 + 0.5);
    expect(ratios.at(-1)).toBeNull(); // TAS_TUNNEL: the world is hidden, not drawn
    ui.endPortalSpace();
    ui.teleportTick(t0 + 6.0);
    expect(ui.portalSpaceState).toBe(TeleportAnimState.TunnelFadeOut);
    expect(ui.worldHiddenByPortalSpace).toBe(false); // the world draws under the tunnel now
    const wide = 1 / TRANSITION_VIEW_PLANE_DISTANCE;
    expect(ratios.at(-1)).toBeCloseTo(wide, 6);
    ui.teleportTick(t0 + 6.5);
    expect(ratios.at(-1)).toBeCloseTo(wide, 6);
    ui.teleportTick(t0 + 7.1); // torn down: the first uncovered frame
    expect(ui.portalSpaceCovering).toBe(false);
    expect(ratios.at(-1)).toBeCloseTo(wide, 6);
    ui.hidePortalSpace();
  });

  it('hidePortalSpace tears it down at once', () => {
    const ui = H.ui;
    ui.showPortalSpace();
    ui.teleportTick(performance.now() / 1000);
    expect(ui.portalSpaceCovering).toBe(true);
    ui.hidePortalSpace();
    expect(ui.portalSpaceCovering).toBe(false);
    expect(ui.portalSpaceState).toBe(TeleportAnimState.Off);
  });
});

// 2026-10-12 (Coldeve): Chrome stops requestAnimationFrame in a hidden or
// covered tab, so the teleport loop never reached TAS_OFF and LoginComplete
// never went out; ACE held the player in portal space for 6 min until the
// tab was looked at. main.ts pumps the loop on the BackgroundTicker beat.
describe('the teleport loop keeps running when rAF stops (hidden tab)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let H: any;
  let origRaf: typeof requestAnimationFrame;
  let origCancel: typeof cancelAnimationFrame;
  const frames = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  beforeAll(async () => {
    const { mountGameUI } = await import('./_harness/gameui.js');
    H = await mountGameUI();
    // After the mount: the harness installs happy-dom's own rAF. This one only fires when a test says so.
    origRaf = globalThis.requestAnimationFrame;
    origCancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { const id = nextId++; frames.set(id, cb); return id; }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => { frames.delete(id); }) as typeof cancelAnimationFrame;
    H.ui.setUIHost({ gameFov: 90, setViewDistanceRatio: () => {} });
    H.ui.playUISound = () => {};
  });
  afterAll(() => {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancel;
    H?.teardown();
  });

  function arrive(): { finished: number[]; inProgress: boolean[]; setClock: (t: number) => void } {
    const ui = H.ui;
    ui.hidePortalSpace(); // each test starts from a torn-down loop
    frames.clear();
    const finished: number[] = [];
    const inProgress: boolean[] = [];
    let t = 1000;
    ui.portalClock = () => t;
    ui.callbacks.onTeleportAnimationFinished = () => finished.push(t);
    ui.callbacks.onTeleportInProgressChanged = (v: boolean) => inProgress.push(v);
    ui.showPortalSpace();
    ui.endPortalSpace();
    return { finished, inProgress, setClock: (v) => { t = v; } };
  }

  it('hidden: no frame ever fires, the background beat alone finishes the animation once', () => {
    const { finished, inProgress, setClock } = arrive();
    expect(frames.size).toBe(1); // the loop asked for a frame the hidden tab never delivers
    for (let s = 0; s <= 12; s += 0.05) { setClock(1000 + s); H.ui.pumpTeleportLoop(); }
    expect(finished).toHaveLength(1);
    expect(H.ui.portalSpaceState).toBe(TeleportAnimState.Off);
    expect(inProgress.at(-1)).toBe(false);
    expect(frames.size).toBe(0); // the pending frame was cancelled: a later visible frame can't re-finish it
    H.ui.pumpTeleportLoop();
    expect(finished).toHaveLength(1);
  });

  it('visible: rAF frames finish it exactly as before; the pump is a no-op once off', () => {
    const { finished, setClock } = arrive();
    for (let s = 0; s <= 12 && frames.size > 0; s += 1 / 60) {
      setClock(1000 + s);
      const [id, cb] = [...frames][0];
      frames.delete(id);
      cb(0);
    }
    expect(finished).toHaveLength(1);
    expect(H.ui.portalSpaceState).toBe(TeleportAnimState.Off);
    expect(frames.size).toBe(0);
    H.ui.pumpTeleportLoop();
    expect(finished).toHaveLength(1);
  });

  it('a pump between frames shares the same loop: one finish, no orphaned frame', () => {
    const { finished, setClock } = arrive();
    for (let s = 0; s <= 12; s += 0.1) {
      setClock(1000 + s);
      if (Math.round(s * 10) % 2 === 0) H.ui.pumpTeleportLoop();
      else if (frames.size > 0) { const [id, cb] = [...frames][0]; frames.delete(id); cb(0); }
    }
    expect(finished).toHaveLength(1);
    expect(frames.size).toBe(0);
  });
});

describe('the "In Portal Space" notice after arrival (checked, retail; 2026-11-03 throttled-login follow-up)', () => {
  // gmSmartBoxUI::UseTime @ 004d6e30 posts the notice at every roll segment in TAS_TUNNEL_FADE_IN, TUNNEL,
  // TUNNEL_CONTINUE and TUNNEL_FADE_OUT, and gmSpewBoxUI's item lives 5 s (SPEW_ITEM_LIFETIME_MS, the item
  // template's timer). So a line posted in the zoom-out stays up to ~3-4 s into the world: seen 2 s after
  // entering the world in a throttled AC1999 login (hold-ac1999-cast-400ms.png), not an ordering bug.
  it('notices post through TUNNEL_FADE_OUT and never once the tunnel is torn down', () => {
    for (let seed = 1; seed <= 40; seed++) {
      let a = seed;
      const rand = () => { a = (a * 1103515245 + 12345) % 2147483648; return a / 2147483648; };
      const anim = new TeleportAnimation(rand);
      anim.begin(TeleportAnimState.Tunnel, 0);
      let lastPost = -1, hiddenAt = -1, offAt = -1, fadeOutPosts = 0;
      for (let t = 0; t < 20 && offAt < 0; t += 1 / 60) {
        if (t >= 3 && anim.state === TeleportAnimState.Tunnel) anim.end(t);
        const before = anim.state;
        const f = anim.update(t, Math.floor(t * 40) % 120);
        if (f.postNotice) {
          expect(hiddenAt).toBe(-1);
          lastPost = t;
          if (before === TeleportAnimState.TunnelFadeOut) fadeOutPosts++;
        }
        if (f.tunnelHidden) hiddenAt = t;
        if (f.finished) offAt = t;
      }
      expect(offAt).toBeGreaterThan(0);
      // The last post comes within one roll segment (< 1.8 s) of the release, then the zoom-out (1 s) and
      // the world zoom-in (1 s): so the last 5 s spew line outlives TAS_OFF by about 1.2-4 s.
      expect(offAt - lastPost).toBeLessThan(2 + 1.8 + 2 / 60);
      expect(fadeOutPosts).toBeLessThanOrEqual(2);
    }
  });
});
