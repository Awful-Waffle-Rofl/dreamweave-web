/**
 * Nav-to routes whose walks bend: a byte encoder written from the NavRoute v1 field list (nav/navWire.ts), outdoor places by
 * metres from one origin, and the real nav session (wireNav, the real position reader and MovementSync) on a hand-driven clock.
 */
import { NAV_ROUTE, NavOp } from '../../packages/renderer/src/dreamweave/nav/navWire.js';
import { wireNav } from '../../packages/renderer/src/dreamweave/nav/wireNav.js';
import { TeleportHandoff } from '../../packages/renderer/src/dreamweave/nav/navHost.js';
import { MovementSync, type PlayerPosition } from '../../packages/renderer/src/network/MovementSync.js';
import type { WatchPos } from '../../packages/renderer/src/dreamweave/nav/navWatch.js';
import { PinStore } from '../../packages/renderer/src/dreamweave/pins/pinStore.js';
import type { PinEntry } from '../../packages/renderer/src/dreamweave/pins/pinWire.js';
import { QuestTrackerStore } from '../../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { landblockX, landblockY } from '@ac/shared';

// ---------------------------------------------------------------- the wire

const u8 = (n: number): number[] => [n & 255];
const u16 = (n: number): number[] => [n & 255, (n >>> 8) & 255];
const u32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const f32 = (n: number): number[] => Array.from(new Uint8Array(new Float32Array([n]).buffer));
const str = (s: string): number[] => { const b = Array.from(new TextEncoder().encode(s)); return [...u16(b.length), ...b]; };

export interface WireStep {
  kind?: number;
  flags?: number;
  at: WatchPos;
  realm?: number;
  distance?: number;
  to?: WatchPos;
  label: string;
}

/** One via: cell u32, x f32, y f32. */
export const viaBytes = (v: { cell: number; x: number; y: number }): number[] => [...u32(v.cell), ...f32(v.x), ...f32(v.y)];
/** The optional block: viaCount u8, then the vias. */
export const viaBlock = (vias: ReadonlyArray<{ cell: number; x: number; y: number }>, count = vias.length): number[] =>
  [...u8(count), ...vias.flatMap(viaBytes)];

/** One step entry without its length prefix; `tail` is whatever follows the label inside the entry. */
export function entryBody(step: WireStep, tail: number[] = []): number[] {
  const to = step.to ?? { cell: 0, x: 0, y: 0, z: 0 };
  return [
    ...u8(step.kind ?? 0), ...u8(step.flags ?? 0), ...u32(step.at.cell), ...f32(step.at.x), ...f32(step.at.y), ...f32(step.at.z),
    ...u16(step.realm ?? 1), ...f32(step.distance ?? 0), ...u32(to.cell), ...f32(to.x), ...f32(to.y), ...f32(to.z),
    ...str(step.label), ...tail,
  ];
}

/** A Snapshot: the 16-byte header, then each entry behind its u16 length. */
export function snapshot(indicator: number, requestId: number, entries: ReadonlyArray<number[]>, current = 0): Uint8Array {
  return Uint8Array.from([
    ...u32(1), 0, indicator, ...u16(entries.length), ...u32(0x65000000), current, 0, ...u16(requestId),
    ...entries.flatMap((e) => [...u16(e.length), ...e]),
  ]);
}

// ---------------------------------------------------------------- places

/** Landblock 0xA9B4, the origin every place here is measured from. */
const ORIGIN_X = 0xa9 * 192;
const ORIGIN_Y = 0xb4 * 192;

/** The outdoor place `east`, `north` metres from the origin. */
export function at(east: number, north: number, z = 0): WatchPos {
  const gx = ORIGIN_X + east, gy = ORIGIN_Y + north;
  const lbx = Math.floor(gx / 192), lby = Math.floor(gy / 192);
  const x = gx - lbx * 192, y = gy - lby * 192;
  const cell = ((lbx << 24) | (lby << 16) | (Math.floor(x / 24) * 8 + Math.floor(y / 24) + 1)) >>> 0;
  return { cell, x, y, z };
}

/** The metres east and north of the origin of a cell id and landblock-local point. */
export const eastNorth = (p: { cell: number; x: number; y: number }): [number, number] =>
  [((p.cell >>> 24) & 0xff) * 192 + p.x - ORIGIN_X, ((p.cell >>> 16) & 0xff) * 192 + p.y - ORIGIN_Y];

// ---------------------------------------------------------------- the session

const movement = new MovementSync({ sendMessage: () => {} }, () => 1);

function bodyAt(p: WatchPos): PlayerPosition {
  const indoor = (p.cell & 0xffff) >= 0x100;
  const lbx = landblockX(p.cell), lby = landblockY(p.cell);
  return {
    worldX: lbx * 192 + p.x, worldZ: lby * 192 + p.y, groundY: p.z, playerYaw: 0, landblock: 0, localX: 0, localY: 0, localZ: 0,
    inDungeon: false, surfaceCell: indoor ? p.cell : 0, onGround: true,
  };
}

export function navRig(start: WatchPos = at(0, 0)) {
  let now = 1000;
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const sent: Uint8Array[] = [];
  const pins = new PinStore();
  const tracker = new QuestTrackerStore(() => now);
  let place: WatchPos | null = { ...start };
  /** The terrain: null (not loaded) until a test sets it. */
  const terrain: { height: number | null; asked: Array<[number, number]> } = { height: null, asked: [] };
  const teleports = new TeleportHandoff(() => {});
  const session = wireNav({
    send: (b) => { sent.push(b); }, log: () => {},
    body: {
      inWorld: () => place !== null, movement: () => movement, position: () => bodyAt(place!),
      groundAt: (x, y) => { terrain.asked.push([x - ORIGIN_X, y - ORIGIN_Y]); return terrain.height; },
    },
    teleports, pins, tracker,
    now: () => now,
    after: (fn, ms) => { const e = { at: now + ms, fn, live: true }; timers.push(e); return () => { e.live = false; }; },
    every: (fn, ms) => {
      let cancelled = false;
      const next = (due: number): void => { timers.push({ at: due, fn: () => { if (cancelled) return; next(due + ms); fn(); }, live: true }); };
      next(now + ms);
      return () => { cancelled = true; };
    },
  });
  const pass = (ms: number): void => {
    const until = now + ms;
    for (;;) {
      const due = timers.filter((e) => e.live && e.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      now = due.at; due.live = false; due.fn();
    }
    now = until;
  };
  session.onLoginComplete();
  const requests = (): Uint8Array[] => sent.filter((b) => b[8] === NavOp.Start || b[8] === NavOp.StartGuide);
  return {
    session, pins, tracker, pass, terrain, requests,
    /** The player is at `p` (null: not in the world), and the trip has had time to look. */
    go(p: WatchPos | null, ms = 300): void { place = p ? { ...p } : null; pass(ms); },
    /** The server's answer to the last request: these steps. */
    answer(steps: ReadonlyArray<number[]>): void {
      const req = requests().at(-1)!;
      const payload = snapshot(req[9]!, req[10]! | (req[11]! << 8), steps);
      session.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: NAV_ROUTE, payload } });
    },
    /** The server's teleport: the message, the tunnel, then the new area on screen. */
    teleport(to: WatchPos): void {
      place = null;
      teleports.take({ landblock: to.cell, x: to.x, y: to.y, z: to.z, rw: 1, rx: 0, ry: 0, rz: 0 }, true);
      pass(1000);
      place = { ...to };
      pass(2000);
    },
    setPins: (...entries: PinEntry[]) => pins.apply({ kind: 'snapshot', serverNowUnix: 0, entries }),
    get state() { return session.store.state; },
  };
}
