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
import { FACE_SNAP_DEG, turnRateDegPerS, turnRateRadPerS } from '../packages/renderer/src/dreamweave/autoplay/steer.ts';
import { RESUME_SLACK_M, distToSegment, forwardResumeIndex } from '../packages/renderer/src/dreamweave/autoplay/routeResume.ts';
import { agentYawHost } from '../packages/renderer/src/dreamweave/autoplay/agentYawHost.ts';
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

describe('agentYawHost: the heading entry points over the camera, as main.ts wires them', () => {
  let c: CameraController;
  let now = 100;
  beforeEach(() => { c = new CameraController(new THREE.PerspectiveCamera()); c.frameRate.push(1 / 60); now = 100; c.clock = () => now; });
  const frame = (): void => { now += 1 / 60; c.update(1 / 60); };

  it('setYaw after a steer target holds the heading it gave: the older target does not pull it back', () => {
    const h = agentYawHost(c);
    c.playerYaw = 0;
    h.steerYaw(2, 1.5);
    h.setYaw(0.5);
    frame(); frame();
    expect(c.playerYaw).toBe(0.5);
    expect(c.yawSteerTarget).toBeNull();
  });

  it('steerYaw hands the target to the camera (and puts it behind the body); null drops it', () => {
    const h = agentYawHost(c);
    c.cameraYawOffset = 0.7;
    h.steerYaw(1, 1.5);
    expect(c.yawSteerTarget).toBe(1);
    expect(c.cameraYawOffset).toBe(0);
    h.steerYaw(null);
    expect(c.yawSteerTarget).toBeNull();
    c.playerYaw = 0;
    frame();
    expect(c.playerYaw).toBe(0);
  });

  it('a server motion that is not a turn (a swing, a server Ready: loseControlToServer) leaves the target live, and the camera turns it', () => {
    const h = agentYawHost(c);
    c.playerYaw = 0;
    c.loseControlToServer();
    h.steerYaw(2, 1.5);
    frame();
    expect(c.playerYaw).toBeCloseTo(1.5 / 60, 9);
    expect(c.yawSteerTarget).toBe(2);
  });

  it('the server turning the body (a MoveTo or sticky step: serverTurnedBody) takes it and drops the target', () => {
    const h = agentYawHost(c);
    c.playerYaw = 0;
    h.steerYaw(2, 1.5);
    c.serverTurnedBody(0.4);
    frame();
    expect(c.playerYaw).toBe(0.4);
    expect(c.yawSteerTarget).toBeNull();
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
    const h = agentYawHost(cam);
    host.setYaw = (y: number) => { h.setYaw(y); host.me.yaw = y; };
    if (steerYaw) (host as unknown as { steerYaw: typeof h.steerYaw }).steerYaw = h.steerYaw;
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

  it('with the server flag set by a swing / Ready (it stays up until a movement key goes down): a stand-turn walk still turns and completes', async () => {
    wire(true);
    cam.loseControlToServer();
    const { frames: fr, ok } = await frames(patrolLeg, 0, true);
    expect(ok).toBe(true);
    expect(Math.abs(turned(fr[fr.length - 1].heading, 0))).toBeGreaterThan(10); // it went round the square, not stood at its start
    expect(fr.some((f) => f.w)).toBe(true);
    expect(maxFrameTurn(fr)).toBeLessThanOrEqual(turnRateDegPerS(true) * FRAME_S + 1e-6);
  });

  it('a finished walk leaves no steer target behind', async () => {
    wire(true);
    const { ok } = await frames([patrolLeg[0]], 0, false);
    expect(ok).toBe(true);
    expect(cam.yawSteerTarget).toBeNull();
  });

  it('a walk that ends mid-turn (its timeout, or cancelled) drops the steer target', async () => {
    wire(true);
    api.steerTurns = true;
    host.me.x = 96; host.me.y = 96;
    cam.playerYaw = host.me.yaw = compassToYaw(0);
    // A 90 degree stand-turn takes about a second: the walk's own timeout ends it half way.
    let res: { ok: boolean } | null = null;
    void api.walkTo(mapCoordsText(patrolLeg[0]), { within: 2, timeoutMs: 500 }).then((r) => { res = r; });
    for (let f = 1; f <= 60 * 3 && !res; f++) {
      host.t += 1000 * FRAME_S; cam.update(FRAME_S); host.me.yaw = cam.playerYaw;
      if (f % 6 === 0) { vi.advanceTimersByTime(100); api.tick(); await Promise.resolve(); await Promise.resolve(); }
    }
    expect(res).not.toBeNull();
    expect(Math.abs(turned(yawToCompass(host.me.yaw), 90))).toBeGreaterThan(20); // still turning when it ended
    expect(cam.yawSteerTarget).toBeNull();
    // Stopped by a hit mid-turn (the walk answers, not cancelled).
    cam.playerYaw = host.me.yaw = compassToYaw(0);
    res = null;
    void api.walkTo(mapCoordsText(patrolLeg[0]), { within: 2 }).then((r) => { res = r; });
    for (let f = 1; f <= 60 * 3 && !res; f++) {
      host.t += 1000 * FRAME_S; cam.update(FRAME_S); host.me.yaw = cam.playerYaw;
      if (f === 12) api.pushChat('The Drudge Servant slashes your lower leg for 30 points of slashing damage!', 0x15);
      if (f % 6 === 0) { vi.advanceTimersByTime(100); api.tick(); await Promise.resolve(); await Promise.resolve(); }
    }
    expect(res).toMatchObject({ ok: false });
    expect(cam.yawSteerTarget).toBeNull();
    // Cancelled mid-turn.
    cam.playerYaw = host.me.yaw = compassToYaw(0);
    res = null;
    void api.walkTo(mapCoordsText(patrolLeg[0]), { within: 2 }).then((r) => { res = r; });
    for (let f = 1; f <= 30; f++) {
      host.t += 1000 * FRAME_S; cam.update(FRAME_S); host.me.yaw = cam.playerYaw;
      if (f % 6 === 0) { vi.advanceTimersByTime(100); api.tick(); await Promise.resolve(); await Promise.resolve(); }
    }
    expect(cam.yawSteerTarget).not.toBeNull();
    api.stopMoving();
    expect(cam.yawSteerTarget).toBeNull();
  });

  it.each([false, true])('facing a cast target (server flag %s): turned a frame at a time to the end, no final snap over FACE_SNAP_DEG', async (flag) => {
    wire(true);
    if (flag) cam.loseControlToServer();
    api.steerTurns = true;
    host.me.x = 96; host.me.y = 96;
    cam.playerYaw = host.me.yaw = compassToYaw(0);
    // A monster 70 degrees to the right, 10 m off.
    host.add({ guid: 0x80004001, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 96 + 10 * Math.sin(70 * Math.PI / 180), y: 96 + 10 * Math.cos(70 * Math.PI / 180) });
    let res: { ok: boolean } | null = null;
    void api.faceAtRate(0x80004001).then((r) => { res = r; });
    const heads = [0];
    for (let f = 1; f <= 60 * 5 && !res; f++) {
      host.t += 1000 * FRAME_S;
      cam.update(FRAME_S);
      host.me.yaw = cam.playerYaw;
      if (f % 6 === 0) { vi.advanceTimersByTime(100); await Promise.resolve(); await Promise.resolve(); }
      heads.push(yawToCompass(host.me.yaw));
    }
    expect(res).toMatchObject({ ok: true });
    const steps = heads.slice(1).map((h, i) => Math.abs(turned(heads[i], h)));
    // The standing rate a frame, plus the residue under FACE_SNAP_DEG that is assigned (never the old 10 degrees).
    expect(Math.max(...steps)).toBeLessThanOrEqual(turnRateDegPerS(false) * FRAME_S + FACE_SNAP_DEG + 1e-6);
    expect(Math.abs(turned(heads[heads.length - 1], 70))).toBeLessThan(FACE_SNAP_DEG + 0.5);
    expect(steps.filter((d) => d > 0.1).length).toBeGreaterThan(30);
  });

  it('a rolling arrival then stopMoving(): no target is left to pull the body', async () => {
    wire(true);
    const { ok } = await frames([patrolLeg[0]], 0, true);
    expect(ok).toBe(true);
    // The rolling arrival holds the run (rollHold), so the walk's own end leaves a target alone; stopMoving must not.
    cam.steerYawToward(compassToYaw(200), 1.5);
    expect(cam.yawSteerTarget).not.toBeNull();
    api.stopMoving();
    expect(cam.yawSteerTarget).toBeNull();
  });

  it('a cast facing that is replaced (live() false) leaves no target', async () => {
    wire(true);
    api.steerTurns = true;
    host.me.x = 96; host.me.y = 96;
    cam.playerYaw = host.me.yaw = compassToYaw(0);
    host.add({ guid: 0x80004002, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 96 + 10 * Math.sin(70 * Math.PI / 180), y: 96 + 10 * Math.cos(70 * Math.PI / 180) });
    let live = true;
    let res: { ok: boolean; message: string } | null = null;
    void api.faceAtRate(0x80004002, () => live).then((r) => { res = r; });
    for (let f = 1; f <= 30; f++) {
      host.t += 1000 * FRAME_S; cam.update(FRAME_S); host.me.yaw = cam.playerYaw;
      if (f % 6 === 0) { vi.advanceTimersByTime(100); await Promise.resolve(); await Promise.resolve(); }
    }
    expect(cam.yawSteerTarget).not.toBeNull();
    live = false;
    for (let f = 31; f <= 60 && !res; f++) {
      host.t += 1000 * FRAME_S; cam.update(FRAME_S); host.me.yaw = cam.playerYaw;
      if (f % 6 === 0) { vi.advanceTimersByTime(100); await Promise.resolve(); await Promise.resolve(); }
    }
    expect(res).toMatchObject({ ok: false, message: 'turn interrupted' });
    expect(cam.yawSteerTarget).toBeNull();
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

  it('a walk cut short before a point leaves that point as next: still on the leg to it, it goes on to it (a 2-point route does not flip back)', () => {
    const two = [{ x: 0, y: 0 }, { x: 40, y: 0 }];
    // Heading for B (index 1), stopped at (30, 0): on to B, not back to A.
    expect(forwardResumeIndex(two, 1, { x: 30, y: 0 })).toBe(1);
    expect(forwardResumeIndex(two, 1, { x: 30, y: 2 })).toBe(1);
    // The square, heading for point 1: 2.1 m from it, on its leg (the case the engine used to advance past).
    expect(forwardResumeIndex(sq, 1, { x: 38, y: 38.5 })).toBe(1);
    // Mid-leg, on it.
    expect(forwardResumeIndex(sq, 1, { x: 20, y: 38 })).toBe(1);
  });

  it('heights: a leg on another storey (both ends over a storey off the character) is not the one it is on', () => {
    // Two squares' legs stacked in x,y: the lower floor at 0 m, the upper at 6 m (points 0-1 low, 2-3 high, along the same line).
    const pts = [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 1 }, { x: 0, y: 1 }];
    const zs = [0, 0, 6, 6];
    // On the low floor at (20, 0.9): the high leg 2-3 is 0.1 m away in plan, the low leg 0-1 is 0.9 m. Plan only: it would take the high one.
    expect(forwardResumeIndex(pts, 1, { x: 20, y: 0.9 })).toBe(3);
    expect(forwardResumeIndex(pts, 1, { x: 20, y: 0.9, z: 0 }, zs)).toBe(1);
    // On the high floor it goes the other way.
    expect(forwardResumeIndex(pts, 1, { x: 20, y: 0.1, z: 6 }, zs)).toBe(3);
    // When every leg is another floor's (the height is off all of them) the plan decides.
    expect(forwardResumeIndex(pts, 1, { x: 20, y: 0.9, z: 50 }, zs)).toBe(3);
  });

  it('degenerate routes', () => {
    expect(forwardResumeIndex([], 0, { x: 0, y: 0 })).toBe(0);
    expect(forwardResumeIndex([{ x: 5, y: 5 }], 0, { x: 0, y: 0 })).toBe(0);
    expect(forwardResumeIndex([{ x: 0, y: 0 }, { x: 10, y: 0 }], 1, { x: 9, y: 1 })).toBe(1);
  });
});
