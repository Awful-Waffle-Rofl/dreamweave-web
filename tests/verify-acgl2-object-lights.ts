/**
 * acgl2 object lights (A3.4), dat-free: retail's reach test, the cell-id lookup, the light lists, and the lights a server object carries (`ServerObjects.collectLights`):
 * where they are, which list they go to, and when they are there (LightingOn, a posed object, an env cell in the pool, hidden / removed).
 *
 * Expected values come from the retail rule (`Render::remove_object_light @ 0054d450`: a light is kept when d^2 - (falloff + r)^2 < 0.0002) and from the Setup's
 * numbers written down here, not from the code under test. The per-part pick through the real Acgl2 is tests/verify-acgl2-object-lights-dat.ts.
 */
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { PLACEMENT_RESTING, acFrameMatrix, lightColourRule, resolveSetupParts, type ResolvedSetupPart, type SetupPartsSource } from '../packages/world-geom/src/index.js';
import { PIPE_MESH_OPAQUE, ServerObjects, type ObjectRec, type ServerObjectLib } from '../packages/acgl2/src/index.js';
import { CellIdLookup, DYNAMIC_LIGHT_BUDGET, LightList, PHYSICS_LIGHTING_ON, PHYSICS_STATIC, lightReaches, pickCellLights, pickObjectLights } from '../packages/acgl2/src/world/ObjectLights.js';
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
const HOLDER_ID = 0x02000300;
/** A one-part holder whose part sits at AC (0.5, 0, 1) and which holds at location 1 with the hold frame origin AC (0.1, 0, 0), identity rotations. */
const HOLDER_SETUP = {
  parts: [G(2)],
  placementFrames: new Map([[PLACEMENT_RESTING, { frames: [{ origin: { x: 0.5, y: 0, z: 1 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }], hooks: [] }]]),
  defaultScale: [], parentIndex: [], connectionPoints: new Map(), lights: new Map(),
  holdingLocations: new Map([[1, { partId: 0, frame: { origin: { x: 0.1, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } } }]]),
} as unknown as SetupPartsSource;
const PLAIN_ID = 0x02000200;
const PLAIN_SETUP = { ...(LAMP_SETUP as object), lights: new Map() } as unknown as SetupPartsSource;

function lights() {
  const r = rig({ dynamicParts: 16 });
  const mesh = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 });
  const chain = addChain(r, [mesh]);
  const setups = new Map<number, SetupPartsSource>([[LAMP_ID, LAMP_SETUP], [PLAIN_ID, PLAIN_SETUP], [HOLDER_ID, HOLDER_SETUP]]);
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
  const pool = { ids: new Set<number>([0xa9b40151]), has(id: number) { return this.ids.has(id >>> 0); }, hasAt(a: ArrayLike<number>, i: number) { return this.has(a[i]); } };
  const collect = () => { const s = new LightList(), d = new LightList(); so.collectLights(pool, s, d); return { s, d }; };
  return { so, pool, collect };
}
const entry = (x: number, y: number, z: number): Float64Array => Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
const CELL = [0xa9b40151];

describe('the lights of a server object (collectLights)', () => {
  it('a lamp posed in a pool cell adds both its lights as DYNAMIC lights: the offset in render axes (x, z, y), the DAT colour bytes / 255, ranked from the object origin', () => {
    const { so, collect } = lights();
    const h = so.create({ setupId: LAMP_ID, physicsState: PHYSICS_LIGHTING_ON });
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
    const h = so.create({ setupId: LAMP_ID, objScale: 3, physicsState: PHYSICS_LIGHTING_ON });
    so.setPose(h, entry(100, 5, 200), null, CELL, 1);
    const { d } = collect();
    for (let k = 0; k < 3; k++) expect(d.data[k]).toBeCloseTo([101, 8, 202][k], 12);
  });

  it('rotation turns the offset: a quarter turn about +Y sends render (1, 3, 2) to (2, 3, -1)', () => {
    const { so, collect } = lights();
    const h = so.create({ setupId: LAMP_ID, physicsState: PHYSICS_LIGHTING_ON });
    const c = Math.cos(Math.PI / 2), s = Math.sin(Math.PI / 2);
    so.setPose(h, Float64Array.from([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1]), null, CELL, 1);
    const { d } = collect();
    expect(d.data[0]).toBeCloseTo(2, 9); expect(d.data[1]).toBeCloseTo(3, 9); expect(d.data[2]).toBeCloseTo(-1, 9);
  });

  it('Static is sampled when the lights are BUILT (InitLights @ 00518c00 reads owner->state & 1): created with LightingOn|Static the lights stay DYNAMIC (the part array is built under the constructor state, then set_state finds no edge); a LightingOn edge with Static set rebuilds them as static', () => {
    const { so, collect } = lights();
    const h = so.create({ setupId: LAMP_ID, physicsState: PHYSICS_LIGHTING_ON | PHYSICS_STATIC });
    so.setPose(h, entry(0, 0, 0), null, CELL, 1);
    let r = collect();
    expect([r.s.count, r.d.count], 'no edge at creation: built dynamic').toEqual([0, 2]);
    so.setPhysicsState(h, PHYSICS_LIGHTING_ON); so.setPhysicsState(h, PHYSICS_LIGHTING_ON | PHYSICS_STATIC); // no LightingOn edge: nothing moves
    r = collect();
    expect([r.s.count, r.d.count], 'a Static change alone moves nothing').toEqual([0, 2]);
    so.setPhysicsState(h, 0);                                                      // LightingOn cleared: destroyed
    expect(collect().d.count).toBe(0);
    so.setPhysicsState(h, PHYSICS_LIGHTING_ON | PHYSICS_STATIC);                   // the edge: InitLights again, Static set now
    r = collect();
    expect([r.s.count, r.d.count], 'rebuilt static').toEqual([2, 0]);
    so.setPhysicsState(h, PHYSICS_LIGHTING_ON);                                    // Static cleared, no edge: stays static
    r = collect();
    expect([r.s.count, r.d.count]).toEqual([2, 0]);
  });

  it('an object created with no physicsState carries no light (the host that has the server state passes it); an explicit state without LightingOn too', () => {
    const { so, collect } = lights();
    const h = so.create({ setupId: LAMP_ID });
    const h2 = so.create({ setupId: LAMP_ID, physicsState: PHYSICS_STATIC });
    so.setPose(h, entry(0, 0, 0), null, CELL, 1); so.setPose(h2, entry(1, 0, 0), null, CELL, 1);
    expect(so.litObjects).toBe(0);
    const r = collect();
    expect([r.s.count, r.d.count]).toEqual([0, 0]);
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
    const h = so.create({ setupId: LAMP_ID, physicsState: PHYSICS_LIGHTING_ON });
    so.setPose(h, entry(0, 0, 0), null, null, 0);
    expect(collect().d.count).toBe(0);
    so.setPose(h, entry(0, 0, 0), null, [0xa9b40152], 1);
    expect(collect().d.count).toBe(0);
    so.setPose(h, entry(0, 0, 0), null, [0xa9b40152, 0xa9b40151], 2); // any of its cells in the pool is enough
    expect(collect().d.count).toBe(2);
    pool.ids.clear();
    expect(collect().d.count).toBe(0);
  });

  // C1b-3f-4. Retail `CPhysicsObj::set_hidden @ 00514c60` and `set_nodraw @ 0050fca0` flip the state bit and the parts' no-draw (and `CObjCell::hide_object @ 0052be30` tells
  // the voyeurs): nothing there touches the LIGHTLIST, which `CPartArray::AddLightsToCell @ 00517ea0` filed in the object's cell. Only `CPhysicsObj::leave_cell @ 00510f50`
  // (-> `CPartArray::RemoveLightsFromCell @ 00517ef0`) takes them out of it.
  it('a hidden object keeps its lights where its last pose put them (retail set_hidden / set_nodraw); the pool still decides by the object\'s cells', () => {
    const { so, pool, collect } = lights();
    const h = so.create({ setupId: LAMP_ID, physicsState: PHYSICS_LIGHTING_ON });
    so.setPose(h, entry(100, 5, 200), null, CELL, 1);
    expect(so.hide(h)).toBe(true);
    expect(so.isFiled(h)).toBe(false); // not drawn ...
    const { d } = collect();
    expect(d.count).toBe(2); // ... still lit
    expect(Array.from(d.data.subarray(0, 3))).toEqual([101, 8, 202]); // at the pose it was hidden at
    expect(Array.from(d.rank.subarray(0, 3))).toEqual([100, 5, 200]);
    pool.ids.clear(); // its cell leaves the visible set: no light, as for a drawn object
    expect(collect().d.count).toBe(0);
    pool.ids.add(0xa9b40151);
    expect(collect().d.count).toBe(2);
    so.setPose(h, entry(1, 0, 0), null, CELL, 1); // drawn again: the same two lights, at the new pose
    expect(collect().d.count).toBe(2);
    expect(collect().d.data[0]).toBe(2);
  });
  it('hide(h, true) is leave_cell: the object is in no cell, its lights are in none, and only the next pose puts them back', () => {
    const { so, collect } = lights();
    const h = so.create({ setupId: LAMP_ID, physicsState: PHYSICS_LIGHTING_ON });
    so.setPose(h, entry(0, 0, 0), null, CELL, 1);
    so.hide(h, true);
    expect(collect().d.count).toBe(0);
    expect(so.litObjects).toBe(1); // the lights are still the object's (LightingOn), just in no cell
    so.setPose(h, entry(0, 0, 0), null, CELL, 1);
    expect(collect().d.count).toBe(2);
  });
  it('created and never posed there are no lights; hide keeps them; remove takes them out for good', () => {
    const { so, collect } = lights();
    const h = so.create({ setupId: LAMP_ID, physicsState: PHYSICS_LIGHTING_ON });
    expect(collect().d.count).toBe(0); // created, not posed
    so.setPose(h, entry(0, 0, 0), null, CELL, 1);
    expect(collect().d.count).toBe(2);
    so.hide(h);
    expect(collect().d.count).toBe(2);
    so.remove(h);
    expect([so.litObjects, collect().d.count]).toEqual([0, 0]);
  });
  it('LightingOn cleared on a hidden object destroys its lights (set_state), set again rebuilds them in the cell it was hidden in', () => {
    const { so, collect } = lights();
    const h = so.create({ setupId: LAMP_ID, physicsState: PHYSICS_LIGHTING_ON });
    so.setPose(h, entry(0, 0, 0), null, CELL, 1);
    so.hide(h);
    so.setPhysicsState(h, 0);
    expect(collect().d.count).toBe(0);
    so.setPhysicsState(h, PHYSICS_LIGHTING_ON);
    expect(collect().d.count).toBe(2);
  });
  it('a torch held by a hidden holder still lights, in the holder\'s cells (its child\'s lights stay, SetNoDrawInternal only no-draws the parts); detach takes the item\'s lights out', () => {
    const { so, collect } = lights();
    const holder = so.create({ setupId: HOLDER_ID, physicsState: 0 });
    const torch = so.create({ setupId: LAMP_ID, physicsState: PHYSICS_LIGHTING_ON });
    so.setPose(holder, entry(10, 0, 0), null, CELL, 1);
    expect(so.attach(holder, torch, 1)).toBe(true);
    expect(collect().d.count).toBe(2);
    so.hide(holder);
    expect(collect().d.count).toBe(2); // holder not drawn, torch still in the holder's cell
    so.hide(holder, true);
    expect(collect().d.count).toBe(0); // the holder left the world: so did the torch
    so.setPose(holder, entry(10, 0, 0), null, CELL, 1);
    expect(collect().d.count).toBe(2);
    so.detach(torch);
    expect(collect().d.count).toBe(0);
  });

  it('a spell tint replaces a WHITE Setup light\'s colour and leaves a coloured one (rgb rule); 1999\'s intensity-only rule keeps every light white, tint or not', () => {
    const { so, collect } = lights();
    const tint = [0.9, 0.3, 0.1] as const;
    const h = so.create({ setupId: LAMP_ID, physicsState: PHYSICS_LIGHTING_ON, lightTint: tint });
    const plain = so.create({ setupId: LAMP_ID, physicsState: PHYSICS_LIGHTING_ON });
    so.setPose(h, entry(0, 0, 0), null, CELL, 1); so.setPose(plain, entry(500, 0, 0), null, CELL, 1);
    const d = collect().d;
    // order: tinted object (red light, white light), then the untinted one
    expect(Array.from(d.data.subarray(3, 6))).toEqual([1, 0, 0]);      // the red DAT light is not white: its own colour
    expect(Array.from(d.data.subarray(11, 14))).toEqual([0.9, 0.3, 0.1]); // the white one takes the tint
    expect(Array.from(d.data.subarray(19, 22))).toEqual([1, 0, 0]);
    expect(Array.from(d.data.subarray(27, 30))).toEqual([1, 1, 1]);    // no tint: white stays white
    const rule = lightColourRule.value;
    try {
      lightColourRule.value = 'intensityOnly';
      const t = so.create({ setupId: LAMP_ID, physicsState: PHYSICS_LIGHTING_ON, lightTint: tint });
      so.setPose(t, entry(900, 0, 0), null, CELL, 1);
      const e = collect().d;
      const last = e.count - 2;
      expect(Array.from(e.data.subarray(last * 8 + 3, last * 8 + 6))).toEqual([1, 1, 1]); // the red light is white under 1999
      expect(Array.from(e.data.subarray((last + 1) * 8 + 3, (last + 1) * 8 + 6))).toEqual([1, 1, 1]); // and the tint is not read
    } finally { lightColourRule.value = rule; }
  });

  it('the lights follow the pose: a moved object moves its lights, with no allocation once the lists have grown', () => {
    const { so, collect } = lights();
    const a = so.create({ setupId: LAMP_ID, physicsState: PHYSICS_LIGHTING_ON }), b = so.create({ setupId: LAMP_ID, physicsState: PHYSICS_LIGHTING_ON });
    so.setPose(a, entry(0, 0, 0), null, CELL, 1); so.setPose(b, entry(50, 0, 0), null, CELL, 1);
    const s = new LightList(), d = new LightList();
    const pool = { hasAt: () => true };
    so.collectLights(pool, s, d);
    expect(d.count).toBe(4);
    so.setPose(a, entry(10, 0, 0), null, CELL, 1);
    d.clear(); so.collectLights(pool, s, d);
    expect(d.data[0]).toBe(11);
    void collect;
  });
});

describe('Setup.lights is typed (A3.4)', () => {
  it('SetupPartsSource.lights is SetupModel.lights, so a rename of the dat-parser field fails the build and not just the dat tests', () => {
    expectTypeOf<SetupPartsSource['lights']>().toEqualTypeOf<SetupModel['lights'] | undefined>();
    expectTypeOf<NonNullable<SetupModel['lights']> extends ReadonlyMap<number, { color: number; intensity: number; falloff: number }> ? true : false>().toEqualTypeOf<true>();
  });
});

describe('a held lamp (the torch in a hand)', () => {
  const held = (holderScale: number, itemScale: number) => {
    const L = lights();
    const holder = L.so.create({ setupId: HOLDER_ID, objScale: holderScale });
    const item = L.so.create({ setupId: LAMP_ID, objScale: itemScale, physicsState: PHYSICS_LIGHTING_ON });
    L.so.setPose(holder, entry(10, 0, 0), null, CELL, 1);
    return { ...L, holder, item };
  };
  it('lights at the holder part frame x the hold frame x the offset, none of it scaled by either ObjScale but the holder part\'s own position (holder x2, item x3 and x1 land on the same point)', () => {
    // render axes (x, z, y): holder (10,0,0) + 2 * part (0.5, 1, 0) + hold (0.1, 0, 0) + offset AC (1, 2, 3) = (12.1, 5, 2); the second light AC (0, 0, 1) = (11.1, 3, 0)
    for (const itemScale of [1, 3]) {
      const { so, collect, holder, item } = held(2, itemScale);
      expect(so.attach(holder, item, 1)).toBe(true);
      const d = collect().d;
      expect(d.count, `item x${itemScale}`).toBe(2);
      expect([d.data[0], d.data[1], d.data[2]].map((v) => +v.toFixed(9))).toEqual([12.1, 5, 2]);
      expect([d.data[8], d.data[9], d.data[10]].map((v) => +v.toFixed(9))).toEqual([11.1, 3, 0]);
    }
  });
  it('follows the holder: a new holder pose moves the light', () => {
    const { so, collect, holder, item } = held(2, 3);
    so.attach(holder, item, 1);
    so.setPose(holder, entry(20, 0, 5), null, CELL, 1);
    const d = collect().d;
    expect([d.data[0], d.data[1], d.data[2]].map((v) => +v.toFixed(9))).toEqual([22.1, 5, 7]);
  });
  it('holder hide keeps the light (the holder\'s cells), leaving the world takes it out and the next pose brings it back; detach takes it out for good; removing the holder removes the item and its light', () => {
    const { so, collect, holder, item } = held(1, 1);
    so.attach(holder, item, 1);
    expect(collect().d.count).toBe(2);
    so.hide(holder);
    expect(collect().d.count).toBe(2);
    so.hide(holder, true);
    expect(collect().d.count).toBe(0);
    so.setPose(holder, entry(10, 0, 0), null, CELL, 1);
    expect(collect().d.count).toBe(2);
    expect(so.detach(item)).toBe(true);
    expect(collect().d.count).toBe(0);
    expect(so.litObjects, 'a detached item still has its lights, hidden').toBe(1);
    expect(so.attach(holder, item, 1)).toBe(true);
    expect(collect().d.count).toBe(2);
    so.remove(holder);
    expect([so.litObjects, collect().d.count]).toEqual([0, 0]);
    expect(so.isLive(item)).toBe(false);
  });
  it('an item attached to a holder that is outdoors (no env cell) lights nothing', () => {
    const { so, collect, holder, item } = held(1, 1);
    so.setPose(holder, entry(10, 0, 0), null, null, 0);
    so.attach(holder, item, 1);
    expect(collect().d.count).toBe(0);
  });
});

describe('pickObjectLights (Render::minimize_object_lighting @ 0054d480)', () => {
  /** Static lights on the +x axis at x = 1, 2, ... n, falloff 100 (all reach a sphere at the origin of radius 0.5 unless the test says otherwise). Block index = 100 + i. */
  const statics = (n: number, falloff = 100): { data: Float64Array; idx: Int32Array } => {
    const data = new Float64Array(n * 8), idx = new Int32Array(n);
    for (let i = 0; i < n; i++) { data[i * 8] = i + 1; data[i * 8 + 7] = falloff; idx[i] = 100 + i; }
    return { data, idx };
  };
  const dynamics = (xs: number[], falloff = 100): { sel: Float64Array; idx: Int32Array } => {
    const sel = new Float64Array(xs.length * 4), idx = new Int32Array(xs.length);
    xs.forEach((x, i) => { sel[i * 4] = x; sel[i * 4 + 3] = falloff; idx[i] = 200 + i; });
    return { sel, idx };
  };
  const run = (d: { sel: Float64Array; idx: Int32Array }, nd: number, s: { data: Float64Array; idx: Int32Array }, ns: number, r = 0.5): number[] => {
    const out = new Int32Array(16); // room to spare: a cap that let a ninth light through must show
    const n = pickObjectLights(d.sel, d.idx, nd, s.data, s.idx, ns, [0, 0, 0, r], out);
    return Array.from(out.subarray(0, n));
  };

  it('takes at most 8 lights in all: with 20 reaching static lights the nearest 8 of the sorted list, in order', () => {
    expect(run(dynamics([]), 0, statics(20), 20)).toEqual([100, 101, 102, 103, 104, 105, 106, 107]);
  });
  it('the dynamic lights come first and use up slots: 3 dynamic + 20 static = 3 dynamic and the first 5 static', () => {
    expect(run(dynamics([1, 2, 3]), 3, statics(20), 20)).toEqual([200, 201, 202, 100, 101, 102, 103, 104]);
  });
  it('9 reaching dynamic lights fill the 8 slots and leave no static one', () => {
    expect(run(dynamics([1, 2, 3, 4, 5, 6, 7, 8, 9]), 9, statics(3), 3)).toEqual([200, 201, 202, 203, 204, 205, 206, 207]);
  });
  it('a light that does not reach is skipped and does not use a slot: of statics at x = 1..10 with falloff 4 and sphere radius 0.5, only those within 4.5 are taken', () => {
    expect(run(dynamics([]), 0, statics(10, 4), 10)).toEqual([100, 101, 102, 103]);
    expect(run(dynamics([20, 3]), 2, statics(10, 4), 10, 0.5)).toEqual([200, 201, 100, 101, 102, 103]); // both dynamic lights (falloff 100) reach; four statics within 4.5
  });
  it('a dynamic light out of reach is dropped, a static one behind it still counts', () => {
    const d = dynamics([50], 10); // 50 > 10 + 0.5
    expect(run(d, 1, statics(2, 100), 2)).toEqual([100, 101]);
  });
  it('a light the Lights block refused (index -1) is skipped without using a slot', () => {
    const s = statics(3); s.idx[0] = -1;
    expect(run(dynamics([]), 0, s, 3)).toEqual([101, 102]);
  });
  it('the sphere radius counts: a light 6 away with falloff 4 reaches a part of radius 2.5 and not one of radius 1.5', () => {
    const s = statics(1, 4); s.data[0] = 6;
    expect(run(dynamics([]), 0, s, 1, 2.5)).toEqual([100]);
    expect(run(dynamics([]), 0, s, 1, 1.5)).toEqual([]);
  });
});

describe('CellIdLookup: grow only', () => {
  const ids = (n: number): Uint32Array => Uint32Array.from({ length: n }, (_v, i) => 0xa9b40100 + i);
  it('a pool that oscillates across a size class (128 / 129 / 128 / 129 ids) keeps the same tables and still answers exactly', () => {
    const set = new CellIdLookup();
    const keysOf = (): Int32Array => (set as unknown as { keys: Int32Array }).keys;
    set.reset(ids(128), 128);
    set.reset(ids(129), 129); // 129 ids need 512 slots: the one growth
    const grown = keysOf();
    for (const n of [128, 129, 128, 5, 129, 128]) {
      set.reset(ids(n), n);
      expect(keysOf(), `n=${n}`).toBe(grown);
      expect(set.has(0xa9b40100 + n - 1)).toBe(true);
      expect(set.has(0xa9b40100 + n)).toBe(false);
    }
  });
  it('and a pool that outgrows the table gets a bigger one that answers for every id', () => {
    const set = new CellIdLookup();
    set.reset(ids(10), 10);
    const small = (set as unknown as { keys: Int32Array }).keys;
    set.reset(ids(600), 600);
    expect((set as unknown as { keys: Int32Array }).keys).not.toBe(small);
    for (let i = 0; i < 600; i++) expect(set.has(0xa9b40100 + i)).toBe(true);
    expect(set.has(0xa9b40100 + 600)).toBe(false);
  });
});

describe('an undrawn object keeps its lights and they follow it (setDrawn; retail NoDraw and a hidden parent\'s children, set_nodraw @ 0050fca0, set_parent @ 00515a90)', () => {
  const LIT = PHYSICS_LIGHTING_ON;
  const at = (d: LightList, i = 0): number[] => [d.data[i * 8], d.data[i * 8 + 1], d.data[i * 8 + 2]].map((v) => +v.toFixed(9));

  it('an object set undrawn before its first pose is composed into its cell and lights, its parts are filed nowhere; setDrawn(true) and the next pose draws it', () => {
    const { so, collect } = lights();
    const h = so.create({ setupId: LAMP_ID, physicsState: LIT });
    expect(so.setDrawn(h, false)).toBe(true);
    expect(so.setPose(h, entry(10, 0, 0), null, CELL, 1)).toBe(true);
    expect(so.isFiled(h)).toBe(false);
    expect(collect().d.count).toBe(2);
    expect(at(collect().d)).toEqual([11, 3, 2]);
    expect(so.setPose(h, entry(20, 0, 5), null, CELL, 1)).toBe(true);
    expect(at(collect().d)).toEqual([21, 3, 7]); // the lights followed the new pose, the parts were never filed
    expect(so.isFiled(h)).toBe(false);
    expect(so.setDrawn(h, true)).toBe(true);
    so.setPose(h, entry(20, 0, 5), null, CELL, 1);
    expect(so.isFiled(h)).toBe(true);
    expect(collect().d.count).toBe(2);
  });

  it('turning an object that is drawn undrawn unfiles its parts at once and keeps its lights where its last pose put them', () => {
    const { so, collect } = lights();
    const h = so.create({ setupId: LAMP_ID, physicsState: LIT });
    so.setPose(h, entry(10, 0, 0), null, CELL, 1);
    expect(so.isFiled(h)).toBe(true);
    so.setDrawn(h, false);
    expect(so.isFiled(h)).toBe(false);
    expect(collect().d.count).toBe(2);
    expect(so.setDrawn(999999, false)).toBe(false);
  });

  it('with no cell an undrawn object is in no cell: no lights, and setPose says so', () => {
    const { so, collect } = lights();
    const h = so.create({ setupId: LAMP_ID, physicsState: LIT });
    so.setDrawn(h, false);
    expect(so.setPose(h, entry(10, 0, 0), null, null, 0)).toBe(false);
    expect(collect().d.count).toBe(0);
  });

  it('leaving the world takes an undrawn object\'s lights out (hide(h, true) is leave_cell), and a pool that lacks its cell lights nothing', () => {
    const { so, collect, pool } = lights();
    const h = so.create({ setupId: LAMP_ID, physicsState: LIT });
    so.setDrawn(h, false);
    so.setPose(h, entry(10, 0, 0), null, CELL, 1);
    pool.ids.clear();
    expect(collect().d.count).toBe(0);
    pool.ids.add(0xa9b40151);
    expect(collect().d.count).toBe(2);
    so.hide(h, true);
    expect(collect().d.count).toBe(0);
  });

  it('an item that is undrawn under a DRAWN holder still lights, at the held position and following the holder; its parts are filed nowhere while the holder is', () => {
    const L = lights();
    const holder = L.so.create({ setupId: HOLDER_ID });
    const item = L.so.create({ setupId: LAMP_ID, physicsState: LIT });
    L.so.setPose(holder, entry(10, 0, 0), null, CELL, 1);
    expect(L.so.attach(holder, item, 1)).toBe(true);
    expect(L.so.isFiled(item)).toBe(true);
    expect(L.so.setDrawn(item, false)).toBe(true);
    expect(L.so.isFiled(item)).toBe(false);
    expect(L.so.isFiled(holder)).toBe(true);
    expect(L.collect().d.count).toBe(2);
    // holder (10, 0, 0) + part (0.5, 1, 0) in render axes + hold (0.1, 0, 0) + offset AC (1, 2, 3) = (11.6, 4, 2) (the held-lamp test above has the same sum at holder x2: 12.1, 5, 2)
    expect(at(L.collect().d)).toEqual([11.6, 4, 2]);
    L.so.setPose(holder, entry(20, 0, 5), null, CELL, 1);
    expect(at(L.collect().d)).toEqual([21.6, 4, 7]);
    expect(L.so.isFiled(item)).toBe(false);
    expect(L.so.setDrawn(item, true)).toBe(true);
    L.so.setPose(holder, entry(20, 0, 5), null, CELL, 1);
    expect(L.so.isFiled(item)).toBe(true);
  });

  it('an item under an undrawn holder lights too (the holder is in its cell) and is drawn only once the holder is', () => {
    const L = lights();
    const holder = L.so.create({ setupId: HOLDER_ID });
    const item = L.so.create({ setupId: LAMP_ID, physicsState: LIT });
    L.so.setDrawn(holder, false);
    L.so.setPose(holder, entry(10, 0, 0), null, CELL, 1);
    expect(L.so.attach(holder, item, 1)).toBe(true);
    expect([L.so.isFiled(holder), L.so.isFiled(item)]).toEqual([false, false]);
    expect(L.collect().d.count).toBe(2);
    expect(at(L.collect().d)).toEqual([11.6, 4, 2]);
    L.so.setDrawn(holder, true);
    L.so.setPose(holder, entry(10, 0, 0), null, CELL, 1);
    expect([L.so.isFiled(holder), L.so.isFiled(item)]).toEqual([true, true]);
  });

  it('F5: attaching to a Hidden holder (hide(h), lights kept) gives the item its holder\'s world state: it lights, at the held position, and is not drawn; a holder that LEFT the world gives it none', () => {
    const L = lights();
    const holder = L.so.create({ setupId: HOLDER_ID });
    const item = L.so.create({ setupId: LAMP_ID, physicsState: LIT });
    L.so.setPose(holder, entry(10, 0, 0), null, CELL, 1);
    L.so.hide(holder);
    expect(L.so.attach(holder, item, 1)).toBe(true);
    expect(L.so.isFiled(item)).toBe(false);
    expect(L.collect().d.count).toBe(2);
    expect(at(L.collect().d)).toEqual([11.6, 4, 2]);
    L.so.hide(holder, true);
    const item2 = L.so.create({ setupId: LAMP_ID, physicsState: LIT });
    expect(L.so.attach(holder, item2, 1)).toBe(true);
    expect(L.collect().d.count).toBe(0);
  });

  it('a Hidden holder (hide(h)) keeps an undrawn item\'s lights, and the holder\'s leaving the world takes them', () => {
    const L = lights();
    const holder = L.so.create({ setupId: HOLDER_ID });
    const item = L.so.create({ setupId: LAMP_ID, physicsState: LIT });
    L.so.setPose(holder, entry(10, 0, 0), null, CELL, 1);
    L.so.attach(holder, item, 1);
    L.so.setDrawn(item, false);
    L.so.hide(holder);
    expect(L.collect().d.count).toBe(2);
    L.so.hide(holder, true);
    expect(L.collect().d.count).toBe(0);
  });
});

describe('pickCellLights (a drawn cell\'s geometry takes the dynamic lights that reach its box)', () => {
  /** A box of 10 x 4 x 10 m centred on the origin: x -5..5, y -2..2, z -5..5. Dynamic lights are x y z falloff; block index = 300 + j. */
  const BOX = [-5, -2, -5, 5, 2, 5];
  const lights = (rows: Array<[number, number, number, number]>): { sel: Float64Array; idx: Int32Array } => {
    const sel = new Float64Array(rows.length * 4), idx = new Int32Array(rows.length);
    rows.forEach((r, j) => { sel.set(r, j * 4); idx[j] = 300 + j; });
    return { sel, idx };
  };
  const run = (l: { sel: Float64Array; idx: Int32Array }, box = BOX): number[] => {
    const out = new Int32Array(16); // room to spare: a cap that let a ninth light through must show
    const n = pickCellLights(l.sel, l.idx, l.idx.length, box, out);
    return Array.from(out.subarray(0, n));
  };

  it('the shader range is 1.5 x falloff, measured to the box: a light 5.9 m off the +x face with falloff 4 (range 6) is taken, 6.1 m is not', () => {
    expect(run(lights([[5 + 5.9, 0, 0, 4]]))).toEqual([300]);
    expect(run(lights([[5 + 6.1, 0, 0, 4]]))).toEqual([]);
  });
  it('a light inside the box has distance 0 and is taken whatever its range; a corner distance is the 3-D one (3 + 4 + 0 off the +x +y corner is 5)', () => {
    expect(run(lights([[0, 0, 0, 0.1]]))).toEqual([300]);
    expect(run(lights([[5 + 3, 2 + 4, 0, 3.4]]))).toEqual([300]); // range 5.1 > 5
    expect(run(lights([[5 + 3, 2 + 4, 0, 3.3]]))).toEqual([]); // range 4.95 < 5
  });
  it('keeps the list order (nearest the player first) and stops at 8: ten reaching lights give the first eight', () => {
    expect(run(lights(Array.from({ length: 10 }, () => [0, 0, 0, 10] as [number, number, number, number])))).toEqual([300, 301, 302, 303, 304, 305, 306, 307]);
  });
  it('a light out of reach does not use a slot, one the Lights block refused (index -1) neither', () => {
    const l = lights([[100, 0, 0, 4], [0, 0, 0, 4], [1, 0, 0, 4], [2, 0, 0, 4]]);
    l.idx[1] = -1;
    expect(run(l)).toEqual([302, 303]);
  });
});

describe('the dynamic light budget', () => {
  it('is above retail\'s largest cap (10, deg_mul +1) and inside what the Lights block can hold beside a 60-light static pool', () => {
    expect(DYNAMIC_LIGHT_BUDGET).toBeGreaterThan(10);
    expect(DYNAMIC_LIGHT_BUDGET + 60).toBeLessThan(256); // MAX_LIGHTS
  });
});
