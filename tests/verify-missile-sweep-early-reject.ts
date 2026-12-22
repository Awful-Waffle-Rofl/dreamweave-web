/**
 * A crowded fight: every projectile in flight tests every creature every frame, and used to turn, scale and allocate each creature's collision shapes before asking how far away it
 * was (40 projectiles x 60 creatures: 2,400 shape builds a frame, tools/bench-missile-sweep.ts). ServerObjectManager now drops a creature first when it is past the furthest its shapes
 * could reach (dreamweave/perf/missileReach.ts). That may only save work: every contact must be the one the full loop finds (same object, time, normal, silent flag).
 *
 * `missileCreatureTooFar` is the seam: an instance that answers false runs the loop as it was.
 */
import { describe, expect, it } from 'vitest';
import { ItemType, PhysicsState } from '@ac/shared';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { makeSom } from './_harness/somFixture.js';
import { createMissileBody, type MissileContact, type MissileSweep, type V3 } from '../packages/renderer/src/world/MissilePhysics.js';
import { missileReachBound } from '../packages/renderer/src/dreamweave/perf/missileReach.js';
import type { ServerObject, ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';

interface Shape { x: number; y: number; z: number; radius: number }
interface Shapes { cylinders: Shape[]; spheres: Shape[]; reach: number }
/** The private parts of the manager the sweep is made of. */
interface Inner {
  objects: Map<number, ServerObject>;
  projectiles: Map<number, ReturnType<typeof createMissileBody>>;
  missileSweepFor(guid: number): MissileSweep;
  creatureMissileShapes(o: ServerObject, setup?: unknown): Shapes | null;
  missileCreatureTooFar(o: ServerObject, setup: unknown, d: number, reach: number): boolean;
}
const inner = (som: ServerObjectManager): Inner => som as unknown as Inner;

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

/** The sweep with the early reject on, and with it off (every creature's shapes built, as before). */
function both(som: ServerObjectManager, from: V3, to: V3, radius: number): { on: MissileContact | null; off: MissileContact | null; dropped: number } {
  const s = inner(som);
  const real = s.missileCreatureTooFar.bind(som);
  let dropped = 0;
  s.missileCreatureTooFar = (...a) => { const far = real(...a); if (far) dropped++; return far; };
  const on = s.missileSweepFor(MISSILE)(from, to, radius);
  s.missileCreatureTooFar = () => false;
  const off = s.missileSweepFor(MISSILE)(from, to, radius);
  delete (s as Partial<Inner>).missileCreatureTooFar;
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
    s.creatureMissileShapes = (o, setup) => { built.push(o.guid); return real(o, setup); };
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
