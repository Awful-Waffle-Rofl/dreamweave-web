/**
 * A crowded fight: every projectile in flight tests every creature every frame, and used to turn, scale and allocate each creature's collision shapes before asking how far away it
 * was (40 projectiles x 60 creatures: 2,400 shape builds a frame, tools/bench-missile-sweep.ts). ServerObjectManager now lists what the missiles of a frame can hit once
 * (dreamweave/perf/missileTargets.ts), each with the furthest its shapes could reach (dreamweave/perf/missileReach.ts), and a sweep runs its tests on the near ones only. That may only
 * save work: every contact must be the one the full loop finds (same object, time, normal, silent flag).
 *
 * `missileTargetsNow` is the seam: an instance that answers with every object, reach unlimited, runs the loop as it was.
 */
import { describe, expect, it } from 'vitest';
import { ItemType, PhysicsState } from '@ac/shared';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { makeSom } from './_harness/somFixture.js';
import { createMissileBody, type MissileContact, type MissileSweep, type V3 } from '../packages/renderer/src/world/MissilePhysics.js';
import { missileReachBound } from '../packages/renderer/src/dreamweave/perf/missileReach.js';
import { MissileTargets } from '../packages/renderer/src/dreamweave/perf/missileTargets.js';
import type { ServerObject, ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';

interface Shape { x: number; y: number; z: number; radius: number }
interface Shapes { cylinders: Shape[]; spheres: Shape[]; reach: number }
/** The private parts of the manager the sweep is made of. */
interface Inner {
  objects: Map<number, ServerObject>;
  projectiles: Map<number, ReturnType<typeof createMissileBody>>;
  missileSweepFor(guid: number): MissileSweep;
  creatureMissileShapes(o: ServerObject): Shapes | null;
  missileTargetsNow(): MissileTargets<ServerObject>;
  updateProjectiles(dt: number): void;
}
const inner = (som: ServerObjectManager): Inner => som as unknown as Inner;

/** Turn the listing off: every sweep looks at every object, where it is now, as the loop did before. */
function lookAtEverything(som: ServerObjectManager): void {
  inner(som).missileTargetsNow = () => {
    const all = new MissileTargets<ServerObject>();
    for (const o of inner(som).objects.values()) all.add(o, 0, 0, Infinity);
    return all;
  };
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const at = (x: number, y: number, z: number): V3 => ({ x, y, z });
const MISSILE = 0x80004000, ME = 0x50000001;
const NOT_LOADED = 0x0200dead, THROWS = 0x0200beef;
/** Collision shapes as client_portal.dat Setups have them (the id in the comment), the far off-centre ones included. */
const SETUPS = new Map<number, unknown>([
  [1, { cylSpheres: [], spheres: [{ origin: at(0, 0, 0.475), radius: 0.48 }, { origin: at(0, 0, 1.35), radius: 0.48 }] }], // 0x02000001 human
  [2, { cylSpheres: [], spheres: [{ origin: at(-3.6277, -0.6, -0.3105), radius: 1.434 }, { origin: at(0.1136, 0.175, 0.3), radius: 2.81 }, { origin: at(2.3435, 0.175, 0.3), radius: 2.81 }] }], // 0x0200035f
  [3, { cylSpheres: [{ origin: at(2.26, 0, 0.015), radius: 0.402, height: 3.722 }, { origin: at(-2.26, 0, 0.015), radius: 0.402, height: 3.722 }], spheres: [{ origin: at(0, 0, 1), radius: 9 }] }], // 0x020005f2, plus a Sphere the CylSpheres hide
  [4, { cylSpheres: [{ origin: at(0, 0, 0), radius: 1.1, height: 3.46 }], spheres: [] }], // 0x020007c3
  [5, { cylSpheres: [], spheres: [{ origin: at(0, 4.5, 0.8), radius: 0.4 }] }], // one small sphere far off centre
  [6, { cylSpheres: [], spheres: [] }], // nothing to hit
]);
const loadSetupModel = (id: number): unknown => { if (id === THROWS) throw new Error('dat read failed'); return SETUPS.get(id) ?? null; };

type Quat = [number, number, number, number];
function heading(r: () => number): Quat { const h = r() * Math.PI * 2; return [0, -Math.sin(h / 2), 0, Math.cos(h / 2)]; }
function anyQuat(r: () => number, length: number): Quat {
  const q = [r() - 0.5, r() - 0.5, r() - 0.5, r() - 0.5];
  const l = Math.hypot(...q) / length;
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
}

function put(som: ServerObjectManager, guid: number, over: { setupId: number; x: number; y: number; z: number; quat?: Quat; scale?: number; state?: number; itemType?: number }): ServerObject {
  const record = Object.assign(new ObjectRecord(), { geometry: true });
  if (over.quat) for (let i = 0; i < 4; i++) record.quat[i] = over.quat[i];
  record.objScale = over.scale ?? 1;
  const o = {
    guid, name: `thing ${guid}`, itemType: over.itemType ?? ItemType.Creature, physicsState: over.state ?? 0, setupId: over.setupId, record,
    worldX: over.x, worldY: over.z, worldZ: over.y, collisionRadius: 0.6, collisionHeight: 1.7,
  } as unknown as ServerObject;
  inner(som).objects.set(guid, o);
  return o;
}

/** The sweep with the listing on, and with it off (every object looked at, as before). `dropped`: creatures the listing kept the sweep from looking at. */
function both(som: ServerObjectManager, from: V3, to: V3, radius: number): { on: MissileContact | null; off: MissileContact | null; dropped: number } {
  const s = inner(som);
  const targets = s.missileTargetsNow();
  let dropped = 0;
  const reach = Math.hypot(to.x - from.x, to.y - from.y) + radius;
  for (let i = 0; i < targets.count; i++) if ((targets.at(i).itemType & ItemType.Creature) && targets.outOfReach(i, from.x, from.y, reach)) dropped++;
  const on = s.missileSweepFor(MISSILE)(from, to, radius);
  lookAtEverything(som);
  const off = s.missileSweepFor(MISSILE)(from, to, radius);
  delete (s as Partial<Inner>).missileTargetsNow;
  return { on, off, dropped };
}

describe('missile sweep: dropping far creatures before building their shapes changes no contact', () => {
  it('1,500 random crowds, 12 sweeps each: the contacts are exactly equal', () => {
    const seen = { sweeps: 0, dropped: 0, hits: 0, silent: 0, environment: 0, start: 0, tied: 0, notLoaded: 0, me: 0, bsp: 0, offCentre: 0, small: 0, large: 0, stretched: 0 };
    const different: string[] = [];
    for (let scene = 0; scene < 1500; scene++) {
      const r = rng(1000 + scene);
      const { som } = makeSom({ setup: loadSetupModel });
      som.setPlayerGuid(ME);
      const s = inner(som);
      s.projectiles.set(MISSILE, createMissileBody({ pos: at(0, 0, 0), vel: at(0, 0, 0), orient: { w: 1, x: 0, y: 0, z: 0 }, state: PhysicsState.Missile, radius: 0.2 }));
      put(som, MISSILE, { setupId: 1, x: 0, y: 0, z: 1, state: PhysicsState.Missile, itemType: 0 });
      som.missileLocalPlayer = () => ({ x: 3, y: -3, z: 0, radius: 0.68, height: 1.83 });
      // A creature with a physics BSP goes through the object sweep: a hit half way along when it is near.
      som.missileObjectSweep = (o, from) => (Math.hypot(o.worldX - from.x, o.worldZ - from.y) < 2 ? { t: 0.5, normal: at(0, 0, 1) } : null);
      if (scene % 5 === 0) som.missileEnvironmentSweep = () => ({ t: 0.9, normal: at(0, -1, 0) });

      const ids = new Map<number, ServerObject>();
      const n = 10 + Math.floor(r() * 10);
      for (let i = 0; i < n; i++) {
        const k = r();
        const setupId = k < 0.06 ? NOT_LOADED : k < 0.1 ? THROWS : 1 + Math.floor(r() * SETUPS.size);
        const q = r();
        const m = r();
        const guid = 0x80002000 + i;
        const o = {
          setupId, x: (r() - 0.5) * 30, y: (r() - 0.5) * 30, z: (r() - 0.5) * 2,
          quat: q < 0.6 ? heading(r) : q < 0.8 ? anyQuat(r, 1) : anyQuat(r, 0.5 + r()),
          scale: 0.4 + r() * 2,
          state: m < 0.1 ? PhysicsState.Ethereal : m < 0.25 ? PhysicsState.IgnoreCollisions : m < 0.35 ? PhysicsState.Static : m < 0.45 ? PhysicsState.HasPhysicsBSP : 0,
        };
        ids.set(guid, put(som, guid, o));
        // Now and then a twin in exactly the same place: a tie, which goes to the first in the map.
        if (r() < 0.2) ids.set(guid + 0x100, put(som, guid + 0x100, o));
      }

      const creatures = [...ids.values()];
      for (let i = 0; i < 12; i++) {
        // Aim at one shape of one creature, from inside it, from just outside, or from further off; now and then at our own character.
        const o = creatures[Math.floor(r() * creatures.length)];
        const built = s.creatureMissileShapes(o);
        const all = built ? [...built.cylinders, ...built.spheres] : [];
        const sh = i === 0 ? { x: 3, y: -3, z: 1, radius: 0.68 } : all.length > 0 ? all[Math.floor(r() * all.length)] : { x: o.worldX, y: o.worldZ, z: o.worldY, radius: 0.6 };
        const a = r() * Math.PI * 2, mode = r();
        const out = mode < 0.15 ? sh.radius * r() * 0.9 : mode < 0.9 ? sh.radius + 0.2 + r() * 0.8 : 5 + r() * 10;
        const from = at(sh.x + Math.cos(a) * out, sh.y + Math.sin(a) * out, sh.z + (r() - 0.5) * 0.4);
        const b = a + Math.PI + (r() - 0.5) * 1.6, len = 0.1 + r() * 1.5;
        const to = at(from.x + Math.cos(b) * len, from.y + Math.sin(b) * len, from.z + (r() - 0.5) * 0.3);
        const res = both(som, from, to, 0.05 + r() * 0.3);
        const c = res.off;
        seen.sweeps++; seen.dropped += res.dropped;
        // Object.is on every field: -0 and NaN count too.
        const same = c === null || res.on === null ? c === res.on
          : Object.is(res.on.t, c.t) && res.on.objectGuid === c.objectGuid && res.on.silent === c.silent && Object.keys(res.on).join() === Object.keys(c).join()
            && (c.normal === null || res.on.normal === null ? c.normal === res.on.normal
              : Object.is(res.on.normal.x, c.normal.x) && Object.is(res.on.normal.y, c.normal.y) && Object.is(res.on.normal.z, c.normal.z));
        if (!same) different.push(`scene ${scene} sweep ${i}: ${JSON.stringify(res.on)} instead of ${JSON.stringify(c)}`);

        if (!c) continue;
        seen.hits++;
        if (c.silent) seen.silent++;
        if (c.t === 0) seen.start++;
        if (c.objectGuid === undefined) { seen.environment++; continue; }
        if (c.objectGuid === ME) { seen.me++; continue; }
        const hit = ids.get(c.objectGuid)!;
        if (ids.has(c.objectGuid + 0x100)) seen.tied++;
        if (hit.setupId === NOT_LOADED || hit.setupId === THROWS) seen.notLoaded++;
        if (hit.physicsState & PhysicsState.HasPhysicsBSP) seen.bsp++;
        if (hit.setupId === 5) seen.offCentre++;
        if (hit.record!.objScale < 1) seen.small++; else seen.large++;
        if (Math.hypot(...hit.record!.quat) > 1.01) seen.stretched++;
      }
    }
    expect(different.length, different.slice(0, 5).join('\n')).toBe(0);
    // The scenes reached every case the comparison is about: an equality over sweeps that hit nothing would prove nothing.
    expect(seen.sweeps).toBe(18000);
    expect(seen.dropped).toBeGreaterThan(50000);
    expect(seen.hits).toBeGreaterThan(5000);
    for (const k of ['silent', 'environment', 'start', 'tied', 'notLoaded', 'me', 'bsp', 'offCentre', 'small', 'large', 'stretched'] as const) expect(seen[k], k).toBeGreaterThan(50);
  });

  it('a tie goes to the creature created first, with far creatures between the two', () => {
    const { som } = makeSom({ setup: loadSetupModel });
    put(som, 0x80002005, { setupId: 1, x: 0, y: 3, z: 0 });
    for (let i = 0; i < 5; i++) put(som, 0x80002010 + i, { setupId: 2, x: 60 + i, y: 0, z: 0 });
    put(som, 0x80002001, { setupId: 1, x: 0, y: 3, z: 0 });
    const res = both(som, at(0, 0, 1), at(0, 4, 1), 0.2);
    expect(res.dropped).toBe(5);
    expect(res.on!.objectGuid).toBe(0x80002005);
    expect(res.on).toStrictEqual(res.off);
  });

  it('in a crowd of 300 every creature is still hit where it stands, the first listed and the last', () => {
    const { som } = makeSom({ setup: loadSetupModel });
    for (let i = 0; i < 300; i++) put(som, 0x80002000 + i, { setupId: 1, x: 20 + (i % 20) * 5, y: 20 + Math.floor(i / 20) * 5, z: 0 });
    const hit: number[] = [], aimedAt: number[] = [];
    for (let i = 0; i < 300; i++) {
      const x = 20 + (i % 20) * 5, y = 20 + Math.floor(i / 20) * 5;
      const res = both(som, at(x, y - 1.5, 1), at(x, y, 1), 0.2);
      expect(res.on).toStrictEqual(res.off);
      hit.push(res.on!.objectGuid!); aimedAt.push(0x80002000 + i);
    }
    expect(hit).toEqual(aimedAt);
  });

  it('a shape far off the creature\'s centre is hit where the creature itself is out of reach', () => {
    const { som } = makeSom({ setup: loadSetupModel });
    // The sphere stands 6.75 m north of the creature at this scale, 0.6 m in radius.
    put(som, 0x80002001, { setupId: 5, x: 0, y: 0, z: 0, scale: 1.5 });
    const res = both(som, at(0, 8.2, 1.2), at(0, 7.2, 1.2), 0.2);
    expect(res.on).toStrictEqual(res.off);
    expect(res.on!.objectGuid).toBe(0x80002001);
    expect(8.2 - res.on!.t).toBeCloseTo(6.75 + 0.6 + 0.2, 9);
  });
});

describe('missileReachBound: never less than the reach of the shapes it stands in for', () => {
  it('20,000 random Setups, rotations (unit or not, tilted or not) and scales', () => {
    const r = rng(7);
    let short = 0, tight = 0, stretchedPast = 0;
    let setup: { cylSpheres: unknown[]; spheres: unknown[] } = { cylSpheres: [], spheres: [] };
    const { som } = makeSom({ setup: () => setup });
    for (let i = 0; i < 20000; i++) {
      const shape = () => ({ origin: at((r() - 0.5) * 8, (r() - 0.5) * 8, (r() - 0.5) * 8), radius: r() * 2, height: r() * 4 });
      const list = Array.from({ length: Math.floor(r() * 4) }, shape), other = Array.from({ length: Math.floor(r() * 3) }, shape);
      setup = r() < 0.5 ? { cylSpheres: list, spheres: other } : { cylSpheres: [], spheres: list };
      const scale = 0.1 + r() * 4;
      const o = put(som, 1, { setupId: 9, x: 0, y: 0, z: 0, scale, quat: i % 3 === 0 ? heading(r) : anyQuat(r, i % 3 === 1 ? 1 : 0.2 + r() * 2) });
      const reach = inner(som).creatureMissileShapes(o)!.reach;
      const bound = missileReachBound(setup as never, scale, o.record!.quat);
      if (!(bound >= reach)) short++;
      if (reach > 0 && bound < reach * 1.05) tight++;
      if (reach > missileReachBound(setup as never, scale, [0, 0, 0, 1])) stretchedPast++;
    }
    expect(short).toBe(0);
    expect(tight).toBeGreaterThan(500); // it is a close bound, not a huge one
    expect(stretchedPast).toBeGreaterThan(500); // and a rotation longer than 1 does need the widening
  });

  it('a Setup read again under the same id gets its own bound', () => {
    let setup: unknown = { cylSpheres: [], spheres: [{ origin: at(0, 0, 0), radius: 0.3 }] };
    const { som } = makeSom({ setup: () => setup });
    put(som, 0x80002001, { setupId: 1, x: 0, y: 0, z: 0 });
    const from = at(0, 5, 0), to = at(0, 4, 0);
    expect(both(som, from, to, 0.2)).toEqual({ on: null, off: null, dropped: 1 });
    setup = { cylSpheres: [], spheres: [{ origin: at(0, 0, 0), radius: 4 }] };
    const res = both(som, from, to, 0.2);
    expect(res.on!.objectGuid).toBe(0x80002001);
    expect(res.on).toStrictEqual(res.off);
  });

  it('a rotation that is not a number drops nothing', () => {
    expect(100 > missileReachBound({ spheres: [{ origin: at(0, 0, 1), radius: 1 }] }, 1, [NaN, 0, 0, 1])).toBe(false);
  });
});

describe('missile sweep: the work saved', () => {
  it('far creatures cause no shape build; one near the path causes one a sweep', () => {
    const { som } = makeSom({ setup: loadSetupModel });
    const s = inner(som);
    const built: number[] = [];
    const real = s.creatureMissileShapes.bind(som);
    s.creatureMissileShapes = (o) => { built.push(o.guid); return real(o); };
    for (let i = 0; i < 60; i++) {
      const a = (i / 60) * Math.PI * 2, d = 12 + i;
      put(som, 0x80002000 + i, { setupId: 1 + (i % SETUPS.size), x: Math.cos(a) * d, y: Math.sin(a) * d, z: 0, quat: heading(rng(i)) });
    }
    expect(s.missileSweepFor(MISSILE)(at(0, 0, 1), at(0, 0.5, 1), 0.2)).toBeNull();
    expect(built).toEqual([]);
    put(som, 0x80003000, { setupId: 1, x: 0, y: 1, z: 0 });
    expect(s.missileSweepFor(MISSILE)(at(0, 0, 1), at(0, 0.5, 1), 0.2)!.objectGuid).toBe(0x80003000);
    expect(built).toEqual([0x80003000]);
  });
});

/* A whole frame: the missiles share one list */

/** ACE's Flame Bolt, less Inelastic: a hit bounces it, so it goes on sweeping. */
const BOLT_STATE = 0x28b48 & ~PhysicsState.Inelastic;

function fly(som: ServerObjectManager, guid: number, pos: V3, vel: V3, over: { state?: number; itemType?: number; bodyState?: number } = {}): void {
  put(som, guid, { setupId: 1, x: pos.x, y: pos.y, z: pos.z, state: over.state ?? BOLT_STATE, itemType: over.itemType ?? 0 });
  inner(som).projectiles.set(guid, createMissileBody({ pos, vel, orient: { w: 1, x: 0, y: 0, z: 0 }, state: over.bodyState ?? BOLT_STATE, radius: 0.2 }));
}

describe('updateProjectiles: one list of targets for all the missiles of a frame changes nothing', () => {
  it('200 random fights, 40 frames each: every missile ends every frame exactly where the full loop puts it, and the same scripts play in the same order', () => {
    const seen = { scripts: 0 };
    let firstDifference = '';
    for (let scene = 0; scene < 200 && !firstDifference; scene++) {
      const build = (listed: boolean) => {
        const r = rng(50000 + scene);
        const { som } = makeSom({ setup: loadSetupModel });
        som.setPlayerGuid(ME);
        som.missileLocalPlayer = () => ({ x: 3, y: -3, z: 0, radius: 0.68, height: 1.83 });
        som.missileObjectSweep = (o, from, to) => (Math.hypot(o.worldX - to.x, o.worldZ - to.y) < 1 ? { t: 0.5, normal: at(0, -1, 0) } : null);
        const spot = (z: number) => at((r() - 0.5) * 24, (r() - 0.5) * 24, z);
        const crowd: number[] = [];
        const addCreature = (guid: number): void => {
          const p = spot((r() - 0.5) * 2), m = r();
          const state = m < 0.1 ? PhysicsState.Ethereal : m < 0.2 ? PhysicsState.IgnoreCollisions : m < 0.3 ? PhysicsState.Static : m < 0.4 ? PhysicsState.HasPhysicsBSP : 0;
          const o = put(som, guid, { setupId: r() < 0.08 ? NOT_LOADED : 1 + Math.floor(r() * SETUPS.size), ...p, quat: r() < 0.7 ? heading(r) : anyQuat(r, 0.5 + r()), scale: 0.5 + r() * 1.5, state, itemType: r() < 0.8 ? ItemType.Creature : ItemType.Container });
          // Carried, out of the world, or released out of range: no obstacle if it is a thing, but the loop has never asked that of a creature.
          const w = r();
          if (w < 0.1) o.wielderId = 0x80002000; else if (w < 0.2) o.outOfWorld = true; else if (w < 0.3) o.lostCell = true;
          crowd.push(guid);
        };
        for (let i = 0; i < 20; i++) addCreature(0x80002000 + i);
        for (let i = 0; i < 12; i++) {
          const a = r() * Math.PI * 2, speed = 8 + r() * 40;
          // Some missiles are solid to the others: the server took their Missile bit away while they still fly.
          const solid = r() < 0.3 ? { state: 0, itemType: r() < 0.5 ? ItemType.Creature : 0 } : {};
          // A spent (ethereal) missile still meets what is Static.
          const bodyState = r() < 0.25 ? BOLT_STATE | PhysicsState.Ethereal : BOLT_STATE;
          fly(som, 0x80004000 + i, spot(0.9 + r() * 0.4), at(Math.cos(a) * speed, Math.sin(a) * speed, 0), { ...solid, bodyState });
        }
        const scripts: string[] = [];
        // What a hit's script does here: change some other object at once, which the missiles stepped after it must meet.
        som.onMissileDefaultScript = (o) => {
          scripts.push(`${o.guid}`);
          const other = inner(som).objects.get(crowd[Math.floor(r() * crowd.length)]);
          const what = Math.floor(r() * 4);
          if (!other) return;
          if (what === 0) { const p = spot(0); other.worldX = p.x; other.worldZ = p.y; }
          else if (what === 1) other.physicsState ^= PhysicsState.Ethereal;
          else if (what === 2) other.record!.objScale *= 1.5;
          else addCreature(0x80003000 + scripts.length);
        };
        if (!listed) lookAtEverything(som);
        return {
          som, scripts,
          frame: (): void => {
            // Between frames the crowd moves, and now and then one goes.
            for (const g of crowd) { const o = inner(som).objects.get(g); if (o) { o.worldX += (r() - 0.5) * 0.2; o.worldZ += (r() - 0.5) * 0.2; } }
            if (r() < 0.1) inner(som).objects.delete(crowd[Math.floor(r() * crowd.length)]);
            // Mostly 60 fps; now and then a long frame, stepped in several quanta.
            inner(som).updateProjectiles(r() < 0.1 ? 0.3 + r() * 0.3 : 1 / 60);
          },
          state: (): string => JSON.stringify([...inner(som).projectiles].map(([g, b]) => [g, b.pos, b.vel, b.orient, b.state, b.carry])) + scripts.join(),
        };
      };
      const on = build(true), off = build(false);
      for (let f = 0; f < 40; f++) {
        on.frame(); off.frame();
        if (on.state() !== off.state()) { firstDifference = `scene ${scene} frame ${f}`; break; }
      }
      seen.scripts += off.scripts.length;
    }
    expect(firstDifference).toBe('');
    expect(seen.scripts).toBeGreaterThan(500);
  });

  it('a missile that is solid to the others is hit where it has got to this frame, not where the frame began', () => {
    const run = (listed: boolean) => {
      const { som } = makeSom({ setup: loadSetupModel });
      // Flown first: a creature-shaped missile, 6 m west of the lane, across it in this one frame. The bolt after it meets it there.
      fly(som, 0x80004001, at(-6, 1, 0), at(40, 0, 0), { state: 0, itemType: ItemType.Creature });
      fly(som, 0x80004002, at(0, 0, 1), at(0, 10, 0));
      if (!listed) lookAtEverything(som);
      inner(som).updateProjectiles(0.15);
      return som.getMissileBody(0x80004002)!;
    };
    const b = run(true);
    expect(b.pos.y).toBeLessThan(0.5); // 1.5 m on had it met nothing
    expect(b).toStrictEqual(run(false));
  });

  it('what a hit\'s script changes is seen by the missiles flown after it in the same frame', () => {
    const { som } = makeSom({ setup: loadSetupModel });
    const target = put(som, 0x80002001, { setupId: 1, x: 0, y: 1, z: 0 });
    const far = put(som, 0x80002002, { setupId: 1, x: 50, y: 50, z: 0 });
    fly(som, 0x80004001, at(0, 0, 1), at(0, 10, 0));
    fly(som, 0x80004002, at(20, 0, 1), at(0, 10, 0));
    const played: number[] = [];
    som.onMissileDefaultScript = (o) => {
      played.push(o.guid);
      if (o.guid !== 0x80004001) return;
      far.worldX = 20; far.worldZ = 1; // into the second missile's way
      target.physicsState |= PhysicsState.Ethereal;
    };
    inner(som).updateProjectiles(0.1);
    expect(played).toEqual([0x80004001, 0x80004002]);
  });

  it('60 far creatures are read once a frame, not once a missile, and nothing is kept after it', () => {
    let loads = 0;
    const { som } = makeSom({ setup: (id: number) => { loads++; return loadSetupModel(id); } });
    for (let i = 0; i < 60; i++) put(som, 0x80002000 + i, { setupId: 1, x: 100 + i, y: 0, z: 0 });
    for (let i = 0; i < 40; i++) fly(som, 0x80004000 + i, at(0, i, 1), at(0, 10, 0));
    inner(som).updateProjectiles(1 / 60);
    expect(loads).toBe(60);
    expect((som as unknown as { missileTargets: MissileTargets<ServerObject> }).missileTargets.count).toBe(0);
    // Between frames a sweep looks at the world as it is now.
    put(som, 0x80003000, { setupId: 1, x: 0, y: 3, z: 0 });
    expect(inner(som).missileSweepFor(0x80004000)(at(0, 0, 1), at(0, 4, 1), 0.2)!.objectGuid).toBe(0x80003000);
  });
});
