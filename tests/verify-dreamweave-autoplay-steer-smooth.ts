/**
 * DreamWeave fork, auto-play Patrol: the facing changes smoothly, and a fight never turns the route round.
 *
 * Owner reports (2026-12-07, auto-play with Patrol on): "Turning seems choppy/jittery." and "sometimes the nav will flip back and
 * go in reverse despite not finishing the full route."
 *
 * - Choppy turning: the walk assigned its stepped heading (AgentHost.setYaw) on the agent's ~10 Hz tick, so the body's facing
 *   changed in 10 Hz jumps of up to 13 degrees while the page draws about 60 frames a second. Now the host turns the body toward
 *   the wanted heading on its own frames (AgentHost.steerYaw -> CameraController.steerYawToward -> update()). The real
 *   CameraController is driven here frame by frame, with the agent ticked every sixth frame, and the largest per-frame change
 *   of facing is measured; the control (a host with no steerYaw, the old path) shows the 10 Hz jump.
 * - Reversal: routeResume.ts (the leg nearest, the far end of it) and the engine after a fight.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { AgentApi, compassToYaw, yawToCompass } from '../packages/renderer/src/agent/AgentApi.ts';
import { mapCoordsText } from '../packages/renderer/src/agent/RoutineEngine.ts';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { turnRateDegPerS, turnRateRadPerS } from '../packages/renderer/src/dreamweave/autoplay/steer.ts';
import { RESUME_SLACK_M, distToSegment, forwardResumeIndex } from '../packages/renderer/src/dreamweave/autoplay/routeResume.ts';
import { FakeHost, HOLTBURG } from './_harness/agentFake.ts';

const OX = ((HOLTBURG >>> 24) & 0xff) * 192;
const OY = ((HOLTBURG >>> 16) & 0xff) * 192;
const turned = (a: number, b: number): number => { const d = (((b - a) % 360) + 360) % 360; return d > 180 ? d - 360 : d; };

describe('CameraController: an agent steer target is turned toward on every frame', () => {
  let c: CameraController;
  let now = 100;
  beforeEach(() => { c = new CameraController(new THREE.PerspectiveCamera()); c.frameRate.push(1 / 60); now = 100; c.clock = () => now; });
  const frame = (dt = 1 / 60): void => { now += dt; c.update(dt); };

  it('turns by at most rate x dt a frame, the short way round, and stops exactly on the target', () => {
    c.playerYaw = 0;
    c.steerYawToward(Math.PI * 1.5, 2); // 270 degrees right is 90 left: through zero, the other way
    const seen: number[] = [];
    // The agent renews the target on its own ticks, every sixth frame.
    for (let i = 0; i < 90 && (i === 0 || c.yawSteerTarget !== null); i++) {
      if (i % 6 === 0) c.steerYawToward(Math.PI * 1.5, 2);
      const before = c.playerYaw; frame(); seen.push(c.playerYaw - before);
    }
    expect(seen.length).toBeGreaterThan(5);
    for (const s of seen) { expect(s).toBeLessThanOrEqual(1e-9); expect(Math.abs(s)).toBeLessThanOrEqual(2 / 60 + 1e-9); }
    expect(Math.abs(seen[0])).toBeCloseTo(2 / 60, 9);
    expect(((c.playerYaw % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)).toBeCloseTo(Math.PI * 1.5, 9);
    expect(c.yawSteerTarget).toBeNull();
  });

  it('a turn key, setting the heading outright (clearYawSteer), or an old target (not renewed in time) drops it', () => {
    c.playerYaw = 0;
    c.steerYawToward(3, 1);
    c.clearYawSteer();
    frame();
    expect(c.playerYaw).toBe(0);
    c.steerYawToward(3, 1);
    now += 5;
    frame();
    expect(c.playerYaw).toBe(0);
    expect(c.yawSteerTarget).toBeNull();
    c.steerYawToward(3, 1);
    c.simulateKeyDown('KeyD');
    const before = c.playerYaw;
    frame();
    // The player's own turn goes on at its own rate; the target is gone.
    expect(c.yawSteerTarget).toBeNull();
    expect(c.playerYaw - before).toBeGreaterThan(0);
  });
});

describe('the real walk, the body turned a frame at a time (agent ticked every sixth frame)', () => {
  let host: FakeHost;
  let api: AgentApi;
  let cam: CameraController;
  const FRAME_S = 1 / 60;
  const RUN_MPS = 11;

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    cam = new CameraController(new THREE.PerspectiveCamera());
    cam.frameRate.push(FRAME_S);
    cam.clock = () => host.t / 1000;
    host.physics = (dtMs: number): void => {
      if (!host.keys.has('KeyW')) return;
      host.me.x += -Math.sin(host.me.yaw) * RUN_MPS * dtMs / 1000;
      host.me.y += -Math.cos(host.me.yaw) * RUN_MPS * dtMs / 1000;
    };
  });
  afterEach(() => { vi.useRealTimers(); });

  /** main.ts's wiring: setYaw drops a steer target and assigns; steerYaw hands one to the camera, which turns on update(). */
  const wire = (steerYaw: boolean): void => {
    host.setYaw = (y: number) => { cam.clearYawSteer(); cam.playerYaw = y; host.me.yaw = y; };
    if (steerYaw) (host as unknown as { steerYaw: AgentApi['host']['steerYaw'] }).steerYaw = (y, r) => cam.steerYawToward(y, r);
  };

  interface Frame { heading: number; w: boolean }
  /** Walk to each point; the page's frames run at 60 Hz (camera, then body), the agent ticks every sixth. */
  async function frames(points: Array<{ x: number; y: number }>, startHeading: number, rolling: boolean): Promise<{ frames: Frame[]; ok: boolean }> {
    api.steerTurns = true;
    host.me.x = 96; host.me.y = 96;
    cam.playerYaw = host.me.yaw = compassToYaw(startHeading);
    const out: Frame[] = [{ heading: startHeading, w: false }];
    let ok = true;
    for (const pt of points) {
      let res: { ok: boolean } | null = null;
      void api.walkTo(mapCoordsText(pt), { within: 2, ...(rolling ? { rolling: true } : {}) }).then((r) => { res = r; });
      for (let f = 1; f <= 60 * 90 && !res; f++) {
        host.t += 1000 * FRAME_S;
        cam.update(FRAME_S);
        host.me.yaw = cam.playerYaw;
        host.physics(1000 * FRAME_S);
        if (f % 6 === 0) { vi.advanceTimersByTime(100); api.tick(); await Promise.resolve(); await Promise.resolve(); }
        out.push({ heading: yawToCompass(host.me.yaw), w: host.keys.has('KeyW') });
      }
      ok &&= !!res && (res as { ok: boolean }).ok;
    }
    return { frames: out, ok };
  }
  const maxFrameTurn = (fr: Frame[]): number => Math.max(...fr.slice(1).map((f, i) => Math.abs(turned(fr[i].heading, f.heading))));
  const patrolLeg = [{ x: OX + 96 + 40, y: OY + 96 }, { x: OX + 96 + 40, y: OY + 96 + 40 }, { x: OX + 96, y: OY + 96 + 40 }];

  it('a stand-turn and the legs after it: no frame turns more than the run rate allows, and the turn is spread over frames', async () => {
    wire(true);
    // Facing north, the first point due east (a 90 degree turn: made standing), then on round a square.
    const { frames: fr, ok } = await frames(patrolLeg, 0, true);
    expect(ok).toBe(true);
    const bound = turnRateDegPerS(true) * FRAME_S;
    expect(maxFrameTurn(fr)).toBeLessThanOrEqual(bound + 1e-6);
    // It really turned (the first leg is 90 degrees from the start heading) over many frames, not one.
    const turning = fr.filter((f, i) => i > 0 && Math.abs(turned(fr[i - 1].heading, f.heading)) > 1e-6).length;
    expect(turning).toBeGreaterThan(25);
  });

  it('control, the old path (a host with no steerYaw): the facing jumps a whole agent tick\'s turn in one frame', async () => {
    wire(false);
    const { frames: fr } = await frames(patrolLeg, 0, true);
    // A 90 degree stand-turn at 86 deg/s is 8.6 degrees per 100 ms tick: five times what one frame may turn.
    expect(maxFrameTurn(fr)).toBeGreaterThan(turnRateDegPerS(false) * FRAME_S * 3);
  });

  it('the stand-turn lets W go for the turn and not on and off again, and no frame ever turns the wrong way', async () => {
    wire(true);
    const { frames: fr } = await frames([patrolLeg[0]], 0, false);
    const w = fr.map((f) => f.w);
    let flips = 0;
    for (let i = 1; i < w.length; i++) if (w[i] !== w[i - 1]) flips++;
    // W up for the turn (the frames' start), down once the turn is within 60 degrees: one press, then the run until it arrives.
    expect(flips).toBeLessThanOrEqual(2);
    let wrong = 0;
    for (let i = 1; i < fr.length; i++) if (turned(fr[i - 1].heading, fr[i].heading) < -1e-6) wrong++;
    expect(wrong).toBe(0);
  });

  it('the rate it asks for is the client\'s own: 1.5 rad/s standing, x1.5 running', () => {
    expect(turnRateRadPerS(false)).toBeCloseTo(1.5, 12);
    expect(turnRateRadPerS(true)).toBeCloseTo(2.25, 12);
  });
});

describe('routeResume.ts: the way on after a fight is never against the route', () => {
  // A square, clockwise from the north-west corner: 0 (0,40), 1 (40,40), 2 (40,0), 3 (0,0).
  const sq = [{ x: 0, y: 40 }, { x: 40, y: 40 }, { x: 40, y: 0 }, { x: 0, y: 0 }];

  it('distToSegment: the perpendicular, or the nearer end', () => {
    expect(distToSegment({ x: 5, y: 3 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBe(3);
    expect(distToSegment({ x: 14, y: 3 }, { x: 0, y: 0 }, { x: 10, y: 0 })).toBe(5);
    expect(distToSegment({ x: 3, y: 4 }, { x: 0, y: 0 }, { x: 0, y: 0 })).toBe(5);
  });

  it('just past a point on its way to the next: on to the next, not back to the point it ran by (the nearest point is behind)', () => {
    // Heading for point 2 (40,0) from point 1 (40,40); a fight left the character 3 m beyond point 1, 2 m inside the square.
    const me = { x: 38, y: 37 };
    const nearest = sq.reduce((b, p, i) => (Math.hypot(p.x - me.x, p.y - me.y) < Math.hypot(sq[b].x - me.x, sq[b].y - me.y) ? i : b), 0);
    expect(nearest).toBe(1); // the old pick: back to the point it has just run by
    expect(forwardResumeIndex(sq, 2, me)).toBe(2);
  });

  it('every resume is a leg\'s far end: on a sweep of positions round the square it is never the point just behind the character', () => {
    for (let k = 0; k < 4; k++) {
      const a = sq[k], b = sq[(k + 1) % 4];
      for (const f of [0.1, 0.3, 0.5, 0.7, 0.9]) {
        // On the leg k to k+1, pushed 2 m off it toward the middle; the run was heading for k+1.
        const mid = { x: 20, y: 20 };
        const on = { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
        const len = Math.hypot(mid.x - on.x, mid.y - on.y);
        const me = { x: on.x + ((mid.x - on.x) / len) * 2, y: on.y + ((mid.y - on.y) / len) * 2 };
        expect(forwardResumeIndex(sq, (k + 1) % 4, me), `leg ${k} at ${f}`).toBe((k + 1) % 4);
      }
    }
  });

  it('the leg the run was heading along when its point was already given up on (next advanced past it): that point is still ahead', () => {
    // The walk to point 1 was cut short by the fight, and the engine moved on to 2; the character is still short of 1.
    expect(forwardResumeIndex(sq, 2, { x: 30, y: 38 })).toBe(1);
  });

  it('carried far off along a later leg: it goes on to that leg\'s far end (nearer by more than the slack), not the point it was heading for', () => {
    // Heading for point 1 along 0-1; the fight carried it to the middle of leg 2-3 (the far side).
    expect(forwardResumeIndex(sq, 1, { x: 20, y: 3 })).toBe(3);
    // The same distance from the leg it was on and a later one (a tie, or nearer by less than the slack): it keeps the route's order.
    expect(forwardResumeIndex(sq, 1, { x: 20, y: 20 })).toBe(1);
    expect(forwardResumeIndex(sq, 1, { x: 20, y: 20 - RESUME_SLACK_M / 2 })).toBe(1);
  });

  it('degenerate routes', () => {
    expect(forwardResumeIndex([], 0, { x: 0, y: 0 })).toBe(0);
    expect(forwardResumeIndex([{ x: 5, y: 5 }], 0, { x: 0, y: 0 })).toBe(0);
    expect(forwardResumeIndex([{ x: 0, y: 0 }, { x: 10, y: 0 }], 1, { x: 9, y: 1 })).toBe(1);
  });
});
