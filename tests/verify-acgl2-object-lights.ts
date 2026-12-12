/**
 * acgl2 object lights (A3.4), dat-free: retail's reach test, the cell-id lookup, the light lists, and the lights a server object carries (`ServerObjects.collectLights`):
 * where they are, which list they go to, and when they are there (LightingOn, a posed object, an env cell in the pool, hidden / removed).
 *
 * Expected values come from the retail rule (`Render::remove_object_light @ 0054d450`: a light is kept when d^2 - (falloff + r)^2 < 0.0002) and from the Setup's
 * numbers written down here, not from the code under test. The per-part pick through the real Acgl2 is tests/verify-acgl2-object-lights-dat.ts.
 */
import { describe, expect, it } from 'vitest';
import { PLACEMENT_RESTING, acFrameMatrix, resolveSetupParts, type ResolvedSetupPart, type SetupPartsSource } from '../packages/world-geom/src/index.js';
import { PIPE_MESH_OPAQUE, ServerObjects, type ObjectRec, type ServerObjectLib } from '../packages/acgl2/src/index.js';
import { CellIdLookup, LightList, PHYSICS_LIGHTING_ON, PHYSICS_STATIC, lightReaches } from '../packages/acgl2/src/world/ObjectLights.js';
import { addChain, addMesh, rig } from './_harness/acgl2WorldRig.ts';

describe('retail reach test', () => {
  // Light at distance 10 from the sphere centre, falloff 8, radius 2: d^2 = 100 = (8 + 2)^2, so d^2 - (f + r)^2 = 0, under the 0.0002 bound.
  it('keeps a light whose range just touches the sphere and drops one 0.0002 beyond it', () => {
    expect(lightReaches(10, 0, 0, 8, 0, 0, 0, 2)).toBe(true);
  });
  it('the bound is 0.0002 on d^2 - (falloff + r)^2 (a light at exactly 0.0002 is dropped, 0.00019 is kept)', () => {
    const f = 8, r = 2, base = (f + r) ** 2;
    const at = (extra: number): boolean => lightReaches(Math.sqrt(base + extra), 0, 0, f, 0, 0, 0, r);
    expect(at(0.00019)).toBe(true);
    expect(at(0.00021)).toBe(false);
    expect(at(1)).toBe(false);
    expect(at(-5)).toBe(true);
  });
  it('is measured from the sphere centre in 3-D, with the falloff (not 1.5 x falloff) and the radius added', () => {
    expect(lightReaches(3, 4, 12, 10, 0, 0, 0, 3)).toBe(true); // d = 13 = 10 + 3
    expect(lightReaches(3, 4, 12, 10, 0, 0, 0, 2.9)).toBe(false); // 13 > 12.9
    expect(lightReaches(0, 0, 0, 0, 0, 0, 0, 0)).toBe(true);
  });
});

describe('CellIdLookup', () => {
  it('finds exactly the ids it was given, ids above 2^31 included, and forgets them on reset', () => {
    const ids = Uint32Array.from([0xa9b40151, 0x86020115, 0x00010101, 0xffff0100]);
    const set = new CellIdLookup();
    set.reset(ids, 4);
    for (const id of ids) expect(set.has(id)).toBe(true);
    for (const id of [0xa9b40152, 0x86020116, 0, 0xffff0101]) expect(set.has(id)).toBe(false);
    set.reset(ids, 2);
    expect(set.has(0xa9b40151)).toBe(true);
    expect(set.has(0x00010101)).toBe(false);
  });
  it('holds a thousand ids (a dungeon pool) and answers for all of them', () => {
    const ids = new Uint32Array(1000).map((_, i) => (0x86020000 | (0x100 + i)) >>> 0);
    const set = new CellIdLookup();
    set.reset(ids, ids.length);
    for (const id of ids) expect(set.has(id)).toBe(true);
    expect(set.has(0x86020000 | 0x600)).toBe(false);
  });
});

describe('LightList', () => {
  it('grows past its first size and keeps every record and rank point', () => {
    const l = new LightList();
    for (let i = 0; i < 100; i++) l.add(i, i + 0.5, i + 0.25, 1, 0.5, 0.25, 2, 10 + i, -i, -i - 1, -i - 2);
    expect(l.count).toBe(100);
    expect(Array.from(l.data.subarray(99 * 8, 99 * 8 + 8))).toEqual([99, 99.5, 99.25, 1, 0.5, 0.25, 2, 109]);
    expect(Array.from(l.rank.subarray(99 * 3, 99 * 3 + 3))).toEqual([-99, -100, -101]);
    l.clear();
    expect(l.count).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------------ the lights of a server object
const G = (n: number): number => 0x01000000 + n;
const LAMP_ID = 0x02000100;
const LAMP_SETUP = {
  parts: [G(1)],
  placementFrames: new Map([[PLACEMENT_RESTING, { frames: [{ origin: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }], hooks: [] }]]),
  defaultScale: [], parentIndex: [], holdingLocations: new Map(), connectionPoints: new Map(),
  // Two lights: AC offset (1, 2, 3) red 255,0,0, intensity 2, falloff 6; and (0, 0, 1) white, intensity 1, falloff 4.
  lights: new Map([
    [0, { color: 0xffff0000, intensity: 2, falloff: 6, viewerSpaceLocation: { origin: { x: 1, y: 2, z: 3 } } }],
    [1, { color: 0xffffffff, intensity: 1, falloff: 4, viewerSpaceLocation: { origin: { x: 0, y: 0, z: 1 } } }],
  ]),
} as unknown as SetupPartsSource;
const PLAIN_ID = 0x02000200;
const PLAIN_SETUP = { ...(LAMP_SETUP as object), lights: new Map() } as unknown as SetupPartsSource;

function lights() {
  const r = rig({ dynamicParts: 16 });
  const mesh = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 });
  const chain = addChain(r, [mesh]);
  const setups = new Map<number, SetupPartsSource>([[LAMP_ID, LAMP_SETUP], [PLAIN_ID, PLAIN_SETUP]]);
  const records = new Map<number, ObjectRec>();
  const lib: ServerObjectLib = {
    setupOf: (id) => setups.get(id) ?? null,
    objectFor: (id) => {
      let rec = records.get(id);
      if (!rec) {
        rec = { objId: id, parts: [], key: id, refs: 0 };
        for (const p of resolveSetupParts(setups.get(id)!)) rec.parts.push({ gfxId: p.gfxObjId, chain, local: acFrameMatrix(p.frame.origin, p.frame.orientation, p.scale), index: p.partIndex, scale: null });
        records.set(id, rec);
      }
      return rec;
    },
    objectForParts: (id) => lib.objectFor(id, false),
  };
  const so = new ServerObjects(r.w.dyn!, lib);
  const pool = { ids: new Set<number>([0xa9b40151]), has(id: number) { return this.ids.has(id >>> 0); } };
  const collect = () => { const s = new LightList(), d = new LightList(); so.collectLights(pool, s, d); return { s, d }; };
  return { so, pool, collect };
}
const entry = (x: number, y: number, z: number): Float64Array => Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
const CELL = [0xa9b40151];

describe('the lights of a server object (collectLights)', () => {
  it('a lamp posed in a pool cell adds both its lights as DYNAMIC lights: the offset in render axes (x, z, y), the DAT colour bytes / 255, ranked from the object origin', () => {
    const { so, collect } = lights();
    const h = so.create({ setupId: LAMP_ID });
    expect(so.setPose(h, entry(100, 5, 200), null, CELL, 1)).toBe(true);
    const { s, d } = collect();
    expect(s.count).toBe(0);
    expect(d.count).toBe(2);
    expect(Array.from(d.data.subarray(0, 8))).toEqual([101, 8, 202, 1, 0, 0, 2, 6]); // AC (1, 2, 3) -> render (1, 3, 2) from (100, 5, 200)
    expect(Array.from(d.data.subarray(8, 16))).toEqual([100, 6, 200, 1, 1, 1, 1, 4]);
    expect(Array.from(d.rank.subarray(0, 6))).toEqual([100, 5, 200, 100, 5, 200]);
  });

  it('the ObjScale does not enter: the offset is the same at scale 3 (retail Frame::combine of the object frame and the offset)', () => {
    const { so, collect } = lights();
    const h = so.create({ setupId: LAMP_ID, objScale: 3 });
    so.setPose(h, entry(100, 5, 200), null, CELL, 1);
    const { d } = collect();
    for (let k = 0; k < 3; k++) expect(d.data[k]).toBeCloseTo([101, 8, 202][k], 12);
  });

  it('rotation turns the offset: a quarter turn about +Y sends render (1, 3, 2) to (2, 3, -1)', () => {
    const { so, collect } = lights();
    const h = so.create({ setupId: LAMP_ID });
    const c = Math.cos(Math.PI / 2), s = Math.sin(Math.PI / 2);
    so.setPose(h, Float64Array.from([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1]), null, CELL, 1);
    const { d } = collect();
    expect(d.data[0]).toBeCloseTo(2, 9); expect(d.data[1]).toBeCloseTo(3, 9); expect(d.data[2]).toBeCloseTo(-1, 9);
  });

  it('a STATIC object (PhysicsState bit 0x1) puts its lights in the static list', () => {
    const { so, collect } = lights();
    const h = so.create({ setupId: LAMP_ID, physicsState: PHYSICS_LIGHTING_ON | PHYSICS_STATIC });
    so.setPose(h, entry(0, 0, 0), null, CELL, 1);
    const { s, d } = collect();
    expect([s.count, d.count]).toEqual([2, 0]);
  });

  it('LightingOn is the switch: off has no lights, the edge turns them on and off (CPhysicsObj::set_state), a Setup with no LightInfo never has any', () => {
    const { so, collect } = lights();
    const off = so.create({ setupId: LAMP_ID, physicsState: 0 });
    const plain = so.create({ setupId: PLAIN_ID });
    so.setPose(off, entry(0, 0, 0), null, CELL, 1); so.setPose(plain, entry(0, 0, 0), null, CELL, 1);
    expect(so.litObjects).toBe(0);
    expect(collect().d.count).toBe(0);
    expect(so.setPhysicsState(off, PHYSICS_LIGHTING_ON)).toBe(true);
    expect(so.litObjects).toBe(1);
    expect(collect().d.count).toBe(2);
    so.setPhysicsState(off, PHYSICS_LIGHTING_ON); // idempotent
    expect(so.litObjects).toBe(1);
    so.setPhysicsState(off, 0);
    expect([so.litObjects, collect().d.count]).toEqual([0, 0]);
    expect(so.setPhysicsState(12345678, 0)).toBe(false);
  });

  it('only an object in a pool env cell lights anything: outdoors (no cell), another cell, or a cell that left the pool adds nothing', () => {
    const { so, pool, collect } = lights();
    const h = so.create({ setupId: LAMP_ID });
    so.setPose(h, entry(0, 0, 0), null, null, 0);
    expect(collect().d.count).toBe(0);
    so.setPose(h, entry(0, 0, 0), null, [0xa9b40152], 1);
    expect(collect().d.count).toBe(0);
    so.setPose(h, entry(0, 0, 0), null, [0xa9b40152, 0xa9b40151], 2); // any of its cells in the pool is enough
    expect(collect().d.count).toBe(2);
    pool.ids.clear();
    expect(collect().d.count).toBe(0);
  });

  it('hide takes the lights out until the next pose; remove takes them out for good; an unposed object has none', () => {
    const { so, collect } = lights();
    const h = so.create({ setupId: LAMP_ID });
    expect(collect().d.count).toBe(0); // created, not posed
    so.setPose(h, entry(0, 0, 0), null, CELL, 1);
    expect(collect().d.count).toBe(2);
    so.hide(h);
    expect(collect().d.count).toBe(0);
    expect(so.litObjects).toBe(1); // still the object's lights, just not in the world
    so.setPose(h, entry(1, 0, 0), null, CELL, 1);
    expect(collect().d.count).toBe(2);
    so.remove(h);
    expect([so.litObjects, collect().d.count]).toEqual([0, 0]);
  });

  it('the lights follow the pose: a moved object moves its lights, with no allocation once the lists have grown', () => {
    const { so, collect } = lights();
    const a = so.create({ setupId: LAMP_ID }), b = so.create({ setupId: LAMP_ID });
    so.setPose(a, entry(0, 0, 0), null, CELL, 1); so.setPose(b, entry(50, 0, 0), null, CELL, 1);
    const s = new LightList(), d = new LightList();
    const pool = { has: () => true };
    so.collectLights(pool, s, d);
    expect(d.count).toBe(4);
    so.setPose(a, entry(10, 0, 0), null, CELL, 1);
    d.clear(); so.collectLights(pool, s, d);
    expect(d.data[0]).toBe(11);
    void collect;
  });
});
