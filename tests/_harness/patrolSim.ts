/**
 * A patrol route walked by the real RoutineEngine + AgentApi against the fake host, with the real host's position model:
 * self() is the last SENT movement frame (MovementSync.shouldSendPositionEvent: a position event when more than
 * TIME_BETWEEN_POSITION_EVENTS_MS has passed and the frame changed, so about 1 Hz while running) with the live yaw, and
 * bodyPosition() is the body this frame (main.ts agentHost.bodyPosition = movementSync.peekFrame). The body runs at a
 * set speed and the agent is ticked at a set rate. Metrics are read from the body's per-tick samples.
 */
import { vi } from 'vitest';
import { AgentApi, compassToYaw, parseMapCoords, yawToCompass } from '../../packages/renderer/src/agent/AgentApi.ts';
import { mapCoordsText } from '../../packages/renderer/src/agent/RoutineEngine.ts';
import { shouldSendPositionEvent, type SentPositionEvent } from '../../packages/renderer/src/network/MovementSync.ts';
import { buildAutoProfile } from '../../packages/renderer/src/dreamweave/autoplay/profile.ts';
import { tourRoute } from '../../packages/renderer/src/dreamweave/autoplay/dungeonTour.ts';
import { ringRoute } from '../../packages/renderer/src/dreamweave/autoplay/patrolRing.ts';
import { FakeHost, HOLTBURG } from './agentFake.ts';

export const OX = ((HOLTBURG >>> 24) & 0xff) * 192;
export const OY = ((HOLTBURG >>> 16) & 0xff) * 192;
/** An interior cell of the same landblock (a dungeon's, once the host says it is sealed). */
export const DUNGEON_CELL = 0xa9b40105;

export interface Pt { x: number; y: number }

/** The contact plane every frame of the sim stands on (flat ground): equal planes, so only the 1 s rule and a cell change send. */
const FLAT = { nx: 0, ny: 0, nz: 1, d: 0 };

export interface RealHostPosition {
  /** One client frame, run after the agent's tick: a changed key set is a MoveToState (restarts the 1 s window), then the position rule. */
  frame(): void;
  /** AutonomousPositions sent so far. */
  sends(): number;
}

/**
 * Give the fake the real host's two positions: self() the last position SENT, bodyPosition() the live body. What is sent is
 * decided by the real MovementSync.shouldSendPositionEvent (1 s since the last position or movement event with the frame
 * changed; at once on a cell change), a movement key going down or up stamps the window as a MoveToState does
 * (MovementSync.sendMoveToState: lastSentTime = now, lastSentPosition not touched), and reportPosition() sends at once
 * (sendAutonomousPositionNow). Call `frame()` once per tick after `api.tick()`.
 */
export function installRealHostPosition(host: FakeHost): RealHostPosition {
  let snap = { ...host.me };
  let last: SentPositionEvent | null = null;
  let lastSentTime = host.t;
  let keySig = [...host.keys].sort().join();
  let n = 0;
  const cur = (): Omit<SentPositionEvent, 'contactPlane'> => ({
    cellId: host.me.cell >>> 0, x: host.me.x, y: host.me.y, z: host.me.z,
    qw: Math.cos(host.me.yaw / 2), qx: 0, qy: 0, qz: Math.sin(host.me.yaw / 2),
  });
  const send = (): void => { last = { ...cur(), contactPlane: FLAT }; lastSentTime = host.t; snap = { ...host.me }; n++; };
  send();
  host.self = () => ({ ...snap, yaw: host.me.yaw });
  host.bodyPosition = () => ({ cell: host.me.cell, x: host.me.x, y: host.me.y, z: host.me.z });
  host.reportPosition = send;
  return {
    sends: () => n,
    frame: () => {
      const sig = [...host.keys].sort().join();
      if (sig !== keySig) { keySig = sig; lastSentTime = host.t; }
      if (shouldSendPositionEvent(last, lastSentTime, cur(), () => FLAT, host.t)) send();
    },
  };
}

export interface Sample { x: number; y: number; heading: number; w: boolean; walk: number }
export interface PointStat {
  /** Metres run during this point's walk that took the body AWAY from the point (a run past it, a turn back, an arc out). */
  awayM: number;
  /** The closest the body got to the point during its walk (m). */
  minM: number;
  /** Where the walk ended, distance from the point (m). */
  endM: number;
}
export interface Metrics {
  /** Walks that ended (one per route point visited), and how many of them said ok. */
  walks: number;
  ok: number;
  /** Sim seconds from the first step to the last walk's end. */
  seconds: number;
  /** Metres the body ran, and the route's own length (start through the points in order). */
  ranM: number;
  idealM: number;
  /** Direction reversals between consecutive moving ticks (a turn back). */
  reversals: number;
  /** Ticks standing still between the first step and the last walk's end. */
  stopTicks: number;
  /** "turning back for it" lines the walk logged. */
  turnBacks: number;
  points: PointStat[];
  samples: Sample[];
}

export interface RunOpts {
  speed: number;
  tickMs: number;
  /** Route points, global metres. */
  points: Pt[];
  /** Per-point height (m), a dungeon tour's; omit outdoors. */
  z?: number[];
  dungeon?: boolean;
  start: Pt;
  startHeading: number;
  /** Walks to finish (default: one per point). */
  walks?: number;
  /** Seconds before the run is given up. */
  budgetS?: number;
}

const loadout = { items: [{ name: 'Yaoji', id: 0x50000301 }], consumables: [], unexamined: [] };

/** Drive the real engine through `o.points` once and measure what the body did. Call inside a vitest test with fake timers on. */
export async function runPatrol(host: FakeHost, api: AgentApi, o: RunOpts, how: { live?: boolean; rolling?: boolean } = {}): Promise<Metrics> {
  host.me.cell = o.dungeon ? DUNGEON_CELL : HOLTBURG;
  host.me.x = o.start.x - OX; host.me.y = o.start.y - OY;
  host.me.z = o.z ? o.z[0] : 94;
  host.me.yaw = compassToYaw(o.startHeading);
  if (o.dungeon) host.cellSealed = () => true;
  host.physics = (dtMs: number): void => {
    if (!host.keys.has('KeyW')) return;
    const v = host.keys.has('ShiftLeft') === host.runDefault ? 3.12 : o.speed;
    host.me.x += -Math.sin(host.me.yaw) * v * dtMs / 1000;
    host.me.y += -Math.cos(host.me.yaw) * v * dtMs / 1000;
  };
  const position = installRealHostPosition(host);
  // The control: a host without bodyPosition, so a walk can only judge from the sent frame (what the walk did before it read the body).
  if (how.live === false) host.bodyPosition = undefined;
  const log: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { log.push(a.join(' ')); });

  const route = o.dungeon
    ? { ...tourRoute(o.points.map((p, i) => ({ x: p.x - OX, y: p.y - OY, z: o.z![i] })), HOLTBURG), }
    : { ...ringRoute({ x: 0, y: 0 }), points: o.points.map(mapCoordsText) };
  const profile = buildAutoProfile(loadout, route);
  // The control for the dungeon half: the profile as it was, a tour not rolled.
  if (how.rolling === false) profile.settings!.DreamWeaveRollingRoute = false;
  api.routine.routeNoDrops = !!o.dungeon;

  const samples: Sample[] = [];
  let walkIdx = 0;
  const ends: Array<{ at: number; ok: boolean; x: number; y: number }> = [];
  const real = api.walkTo.bind(api);
  const targets: Pt[] = [];
  const walkSpy = vi.spyOn(api, 'walkTo').mockImplementation(async (t, opts) => {
    targets.push(parseMapCoords(String(t))!);
    const r = await real(t, opts);
    ends.push({ at: samples.length, ok: r.ok, x: host.me.x + OX, y: host.me.y + OY });
    walkIdx++;
    return r;
  });
  const want = o.walks ?? o.points.length;
  api.routine.start(profile, 'player');
  const tickLimit = ((o.budgetS ?? 240) * 1000) / o.tickMs;
  for (let i = 0; i < tickLimit && ends.length < want; i++) {
    host.t += o.tickMs;
    vi.advanceTimersByTime(o.tickMs);
    host.physics(o.tickMs);
    api.tick();
    position.frame();
    samples.push({ x: host.me.x + OX, y: host.me.y + OY, heading: yawToCompass(host.me.yaw), w: host.keys.has('KeyW'), walk: walkIdx });
    await vi.advanceTimersByTimeAsync(0);
  }
  api.routine.stop();
  walkSpy.mockRestore();
  return measure(o, samples, ends, log, targets);
}

function measure(o: RunOpts, samples: Sample[], ends: Array<{ at: number; ok: boolean; x: number; y: number }>, log: string[], targets: Pt[]): Metrics {
  const dt = o.tickMs / 1000;
  const first = samples.findIndex((s, i) => i > 0 && Math.hypot(s.x - samples[i - 1].x, s.y - samples[i - 1].y) > 0.01);
  const last = ends.length ? ends[ends.length - 1].at : samples.length - 1;
  let ranM = 0, reversals = 0, stopTicks = 0;
  for (let i = Math.max(1, first); i <= Math.min(last, samples.length - 1); i++) {
    const a = samples[i - 1], b = samples[i];
    const step = Math.hypot(b.x - a.x, b.y - a.y);
    ranM += step;
    if (step < 0.01) stopTicks++;
    if (i + 1 < samples.length) {
      const c = samples[i + 1];
      const v1 = { x: b.x - a.x, y: b.y - a.y }, v2 = { x: c.x - b.x, y: c.y - b.y };
      if (Math.hypot(v1.x, v1.y) > 0.05 && Math.hypot(v2.x, v2.y) > 0.05 && v1.x * v2.x + v1.y * v2.y < 0) reversals++;
    }
  }
  let idealM = 0, p0 = { x: o.start.x, y: o.start.y };
  for (let k = 0; k < ends.length; k++) { const p = targets[k]; idealM += Math.hypot(p.x - p0.x, p.y - p0.y); p0 = p; }
  const points: PointStat[] = [];
  for (let k = 0; k < ends.length; k++) {
    const pt = targets[k];
    const from = Math.min(k === 0 ? 0 : ends[k - 1].at, samples.length - 1);
    const to = Math.min(ends[k].at, samples.length - 1);
    let away = 0, minD = Infinity, prevD = Math.hypot(samples[from].x - pt.x, samples[from].y - pt.y);
    for (let i = from; i <= to; i++) {
      const d = Math.hypot(samples[i].x - pt.x, samples[i].y - pt.y);
      minD = Math.min(minD, d);
      if (i > from && d > prevD) away += d - prevD;
      prevD = d;
    }
    points.push({ awayM: away, minM: minD, endM: Math.hypot(ends[k].x - pt.x, ends[k].y - pt.y) });
  }
  return {
    walks: ends.length, ok: ends.filter((e) => e.ok).length, seconds: (last - Math.max(0, first)) * dt, ranM, idealM, reversals, stopTicks,
    turnBacks: log.filter((l) => /turning back for it/.test(l)).length, points, samples,
  };
}

/** A circle of `n` points of radius `r` round `c`, the first due north, clockwise. */
export function ring(c: Pt, r: number, n: number): Pt[] {
  return Array.from({ length: n }, (_, i) => ({ x: c.x + r * Math.sin((2 * Math.PI * i) / n), y: c.y + r * Math.cos((2 * Math.PI * i) / n) }));
}

/** A corridor with two 90 degree corners: east, north, west, points `step` m apart (global metres), all at height `z`. */
export function corridor(from: Pt, legM: number, step: number): Pt[] {
  const pts: Pt[] = [];
  for (let d = step; d <= legM; d += step) pts.push({ x: from.x + d, y: from.y });
  const e = pts[pts.length - 1];
  for (let d = step; d <= legM; d += step) pts.push({ x: e.x, y: e.y + d });
  const n = pts[pts.length - 1];
  for (let d = step; d <= legM; d += step) pts.push({ x: n.x - d, y: n.y });
  return pts;
}
