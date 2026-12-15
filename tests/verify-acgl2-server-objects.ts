/**
 * @ac/acgl2 server objects (A3.2): the object-build layer over the dynamic band. No dats: hand-built Setups on the fake GL.
 *
 * Expected values are three.js's own `matrixWorld`: the object is built as the three.js path builds it (a Group at the object's transform and ObjScale, a
 * `part_<N>` child per part posed from its frame and Setup scale, a held copy hung under the holder's part node by `attachHeldChild`, which cancels the
 * holder's scale chain), `updateMatrixWorld` runs, and each node's matrix is compared with the f64 world matrix the band holds for the same part. The
 * function side is fed only plain numbers (entry, frames), never a three object. The real-dat counterpart over recorded CreateObjects is
 * `verify-acgl2-server-objects-dat.ts`.
 *
 * What the tests pin: the part set (AnimPartChanges applied, unchanged and out-of-range changes ignored, geometry-less parts dropped, records shared per
 * distinct variant), ObjScale and placement, held items following every pose of their holder (rotation, scale chain, holding location, item placement),
 * attach / detach / hide / remove, and zero allocation per pose with held items (with a positive control).
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { PLACEMENT_RESTING, acFrameMatrix, resolveSetupParts, type ResolvedSetupPart, type SetupPartsSource } from '../packages/world-geom/src/index.js';
import { PIPE_MESH_OPAQUE, REC_INTS, ServerObjects, type ObjDesc, type ObjectRec, type PoseFrame, type ServerObjectLib } from '../packages/acgl2/src/index.js';
import { Acgl2ObjectFeed, type Acgl2ObjectTarget, type FeedObject } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import { setPartTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.ts';
import { recordFromRoot } from './_harness/objectRecordFixture.ts';
import { ItemType } from '@ac/shared';
import { attachHeldChild } from '../packages/renderer/src/dreamweave/frontdoor/preview/heldMesh.js'; // the three held-copy kit, kept for the preview figure: here the oracle
import { addChain, addMesh, blockId, frame as camera, rig, type Rig } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const EPS = 1e-9;
const TARGET = { framebuffer: null, width: 640, height: 480 };

// ------------------------------------------------------------------------------------------------------------- hand-built Setups

type V3 = { x: number; y: number; z: number };
type Q = { x: number; y: number; z: number; w: number };
const IDENT: Q = { x: 0, y: 0, z: 0, w: 1 };
const qAc = (x: number, y: number, z: number, angle: number): Q => {
  const n = Math.hypot(x, y, z), s = Math.sin(angle / 2) / n;
  return { x: x * s, y: y * s, z: z * s, w: Math.cos(angle / 2) };
};
const fr = (x: number, y: number, z: number, q: Q = IDENT): PoseFrame => ({ origin: { x, y, z }, orientation: q });

interface SetupSpec {
  parts: number[];
  /** placement key -> one frame per part */
  placements: Record<number, PoseFrame[]>;
  scales?: Array<V3 | null>;
  holds?: Record<number, { partId: number; frame: PoseFrame }>;
}

function setupOf(spec: SetupSpec): SetupPartsSource {
  return {
    parts: spec.parts,
    placementFrames: new Map(Object.entries(spec.placements).map(([k, v]) => [Number(k), { frames: v, hooks: [] }])),
    defaultScale: spec.scales ? spec.scales.map((s) => s ?? { x: 1, y: 1, z: 1 }) : [],
    parentIndex: [],
    holdingLocations: new Map(Object.entries(spec.holds ?? {}).map(([k, v]) => [Number(k), v])),
    connectionPoints: new Map(),
  } as unknown as SetupPartsSource;
}

const G = (n: number): number => 0x01000000 + n;
const HOLDER_ID = 0x02000100, ITEM_ID = 0x02000200, NOGEO_ID = 0x02000300;

/** A four-part holder (part 3 is the hand: scaled, with two holding locations); part 4 has no geometry. */
const HOLDER = setupOf({
  parts: [G(10), G(11), G(12), G(13), G(14)],
  placements: {
    [PLACEMENT_RESTING]: [fr(0, 0, 0), fr(0.1, 0, 0.9, qAc(0, 0, 1, 0.4)), fr(0.3, -0.1, 1.2, qAc(1, 0, 0, -0.9)), fr(-0.35, 0.05, 1.05, qAc(0.2, 0.7, 0.4, 2.0)), fr(0.5, 0.2, 0.3)],
    0: [fr(0, 0, 0), fr(0.1, 0.2, 0.7), fr(0.3, -0.1, 1.0), fr(-0.3, 0.05, 1.1), fr(0.5, 0.2, 0.3)],
  },
  scales: [null, null, null, { x: 1.2, y: 0.7, z: 1.5 }, null],
  holds: {
    1: { partId: 3, frame: fr(0.07, -0.02, 0.11, qAc(1, 0, 0, Math.PI / 2)) },
    3: { partId: 1, frame: fr(-0.05, 0.1, 0.0, qAc(0, 0, 1, 2.8)) },
    7: { partId: 4, frame: fr(0, 0, -0.2) }, // the part with no geometry still holds
  },
});
/** A two-part item with two placements (a held sword at rest and at the ready). */
const ITEM = setupOf({
  parts: [G(20), G(21)],
  placements: {
    [PLACEMENT_RESTING]: [fr(0, 0, 0), fr(0.02, 0.4, -0.1, qAc(0, 1, 0, 0.8))],
    3: [fr(0.1, 0, 0.05, qAc(1, 0, 0, 0.5)), fr(0.02, 0.6, -0.3, qAc(0, 0, 1, -1.1))],
  },
  scales: [null, { x: 1, y: 2, z: 0.5 }],
});
/** A Setup whose only part has no geometry. */
const NOGEO = setupOf({ parts: [G(14)], placements: { [PLACEMENT_RESTING]: [fr(1, 2, 3)] } });
const SETUPS = new Map<number, SetupPartsSource>([[HOLDER_ID, HOLDER], [ITEM_ID, ITEM], [NOGEO_ID, NOGEO]]);

/** A model library over the rig's arena: a chain per GfxObj (none for `noGeometry`), records cached per key as ModelLib caches them. */
function fakeLib(r: Rig, noGeometry: number[] = [G(14)]) {
  const chainOf = new Map<number, number>();
  const records = new Map<number | string, ObjectRec | null>();
  const calls = { objectFor: 0, objectForParts: 0, setupOf: 0 };
  const mesh = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 });
  const build = (objId: number, key: number | string, parts: readonly ResolvedSetupPart[]): ObjectRec | null => {
    const have = records.get(key);
    if (have !== undefined) return have;
    const rec: ObjectRec = { objId, parts: [], key, refs: 0 };
    for (const p of parts) {
      if (noGeometry.includes(p.gfxObjId)) continue;
      let c = chainOf.get(p.gfxObjId);
      if (c === undefined) { c = addChain(r, [mesh]); chainOf.set(p.gfxObjId, c); }
      rec.parts.push({ gfxId: p.gfxObjId, chain: c, local: acFrameMatrix(p.frame.origin, p.frame.orientation, p.scale), index: p.partIndex, scale: p.scale ?? null });
    }
    const out = rec.parts.length > 0 ? rec : null;
    records.set(key, out);
    return out;
  };
  const lib: ServerObjectLib = {
    setupOf(id) { calls.setupOf++; return SETUPS.get(id) ?? null; },
    objectFor(id) {
      calls.objectFor++;
      if (((id >>> 24) & 0xff) === 0x01) { // a bare GfxObj: one part at the origin
        return build(id, id * 2, [{ partIndex: 0, gfxObjId: id, texOverrides: undefined, elided: false, chain: null, frame: fr(0, 0, 0), scale: undefined }]);
      }
      return build(id, id * 2, resolveSetupParts(SETUPS.get(id)!));
    },
    objectForParts(id, key, parts) { calls.objectForParts++; return key === null ? lib.objectFor(id, false) : build(id, `${id}|${key}`, parts); },
  };
  return { lib, calls, records };
}

function world(opts: { dynamicParts?: number } = {}) {
  const r = rig(opts);
  const { lib, calls, records } = fakeLib(r);
  const so = new ServerObjects(r.w.dyn!, lib);
  return { r, so, dyn: r.w.dyn!, calls, records };
}

// ------------------------------------------------------------------------------------------------------------------ three side

const maxDiff = (a: ArrayLike<number>, b: ArrayLike<number>): number => { let m = 0; for (let i = 0; i < 16; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };

/** SetupModelRenderer's poseSetupPart and part scale swap (both private there). */
function poseNode(node: THREE.Object3D, f: PoseFrame, scale?: V3 | null): void {
  const o = f.origin, q = f.orientation;
  node.position.set(o.x, o.z, o.y);
  node.quaternion.set(-q.x, -q.z, -q.y, q.w);
  if (scale) node.scale.set(scale.x, scale.z, scale.y);
}

interface Xform { name: string; pos: [number, number, number]; quat: [number, number, number, number]; objScale: number }
const rq = (() => { const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0.3, 0.8, 0.5).normalize(), 1.1); return [q.x, q.y, q.z, q.w] as [number, number, number, number]; })();
const XFORMS: Xform[] = [
  { name: 'unit', pos: [0, 0, 0], quat: [0, 0, 0, 1], objScale: 1 },
  { name: 'scaled 1.7', pos: [4, 1, -2], quat: [0, 0, 0, 1], objScale: 1.7 },
  { name: 'rotated', pos: [12, -3, 40], quat: rq, objScale: 1 },
  { name: 'rotated, scaled 0.6', pos: [-7, 2.5, 9], quat: rq, objScale: 0.6 },
];

/** The object's world matrix WITHOUT its ObjScale: what the host passes. */
const entryOf = (x: Xform): Float64Array => Float64Array.from(new THREE.Matrix4().compose(new THREE.Vector3(...x.pos), new THREE.Quaternion(...x.quat), new THREE.Vector3(1, 1, 1)).elements);

/** A three Group for a Setup's parts posed from `frames` (by part index; missing = the placement frame), at transform `x`. */
function threeObject(setup: SetupPartsSource, placement: number, frames: Array<PoseFrame | null> | null, x: Xform): THREE.Group {
  const g = new THREE.Group();
  g.position.set(...x.pos); g.quaternion.set(...x.quat); g.scale.setScalar(x.objScale);
  for (const p of resolveSetupParts(setup, placement)) {
    const n = new THREE.Group();
    n.name = `part_${p.partIndex}`;
    poseNode(n, frames?.[p.partIndex] ?? p.frame, p.scale);
    g.add(n);
  }
  return g;
}

/** The band's f64 world matrix of every part row of `h`, keyed by Setup part index, compared with three's `part_<index>` nodes under `root`. */
function expectPartsEqualThree(w: ReturnType<typeof world>, h: number, root: THREE.Object3D, label: string): number {
  const rec = w.so.recOf(h)!;
  const out = new Float64Array(16);
  let n = 0;
  for (let k = 0; k < rec.parts.length; k++) {
    expect(w.dyn.partWorldInto(h, k, out), `${label}: part ${k} posed`).toBe(true);
    const node = root.getObjectByName(`part_${rec.parts[k].index}`)!;
    expect(node, `${label}: three part_${rec.parts[k].index}`).toBeTruthy();
    const d = maxDiff(out, node.matrixWorld.elements);
    expect(d, `${label}: part ${rec.parts[k].index}`).toBeLessThanOrEqual(EPS);
    n++;
  }
  return n;
}

// ------------------------------------------------------------------------------------------------------------------------ build

describe('server objects: the build', () => {
  it('the parts are resolveSetupParts at the placement with the ObjDesc\'s AnimPartChanges: a changed part takes the replacement, an unchanged or out-of-range one is ignored, a part with no geometry has no row', () => {
    const w = world();
    const desc: ObjDesc = { animPartChanges: [{ partIndex: 1, partId: G(40) }, { partIndex: 2, partId: G(12) }, { partIndex: 9, partId: G(41) }] };
    const h = w.so.create({ setupId: HOLDER_ID, desc });
    expect(h).toBeGreaterThanOrEqual(0);
    const rec = w.so.recOf(h)!;
    expect(rec.parts.map((p) => [p.index, p.gfxId])).toEqual([[0, G(10)], [1, G(40)], [2, G(12)], [3, G(13)]]); // part 4 (G(14)) has no geometry
    const want = resolveSetupParts(HOLDER, PLACEMENT_RESTING, { partChanges: new Map([[1, G(40)]]) });
    expect(w.so.resolvedOf(h)!.map((p) => [p.partIndex, p.gfxObjId])).toEqual(want.map((p) => [p.partIndex, p.gfxObjId]));
    expect(w.so.resolvedOf(h)!.length).toBe(5); // the whole Setup, geometry or not: a holding location may name a part with none
    expect(w.so.descOf(h)).toBe(desc);
    // each part's local frame is the placement frame with the Setup's default scale
    for (const p of rec.parts) {
      const rp = want[p.index];
      expect(maxDiff(p.local, acFrameMatrix(rp.frame.origin, rp.frame.orientation, rp.scale))).toBe(0);
      expect(p.scale).toEqual(rp.scale ?? null);
    }
  });

  it('a part named twice takes its LAST change (as the three.js path\'s Map does), including a last change back to the Setup\'s own GfxObj', () => {
    const w = world();
    const gfxOf = (h: number, index: number): number | undefined => w.so.recOf(h)!.parts.find((p) => p.index === index)?.gfxId;
    const a = w.so.create({ setupId: HOLDER_ID, desc: { animPartChanges: [{ partIndex: 1, partId: G(40) }, { partIndex: 1, partId: G(11) }] } });
    const b = w.so.create({ setupId: HOLDER_ID, desc: { animPartChanges: [{ partIndex: 1, partId: G(11) }, { partIndex: 1, partId: G(40) }] } });
    expect(gfxOf(a, 1)).toBe(G(11));
    expect(gfxOf(b, 1)).toBe(G(40));
    expect(w.so.resolvedOf(a)![1].gfxObjId).toBe(resolveSetupParts(HOLDER, PLACEMENT_RESTING, { partChanges: new Map([[1, G(11)]]) })[1].gfxObjId);
  });

  it('records are shared per distinct (placement, effective changes): the same change twice shares one, a change equal to the Setup\'s own is the shared Resting record, another change or placement is another', () => {
    const w = world();
    const a = w.so.create({ setupId: HOLDER_ID, desc: { animPartChanges: [{ partIndex: 1, partId: G(40) }] } });
    const b = w.so.create({ setupId: HOLDER_ID, desc: { animPartChanges: [{ partIndex: 1, partId: G(40) }, { partIndex: 0, partId: G(10) }] } });
    const c = w.so.create({ setupId: HOLDER_ID, desc: { animPartChanges: [{ partIndex: 1, partId: G(41) }] } });
    const d = w.so.create({ setupId: HOLDER_ID, desc: { animPartChanges: [{ partIndex: 1, partId: G(40) }] }, placement: 0 });
    const plain = w.so.create({ setupId: HOLDER_ID });
    const plain2 = w.so.create({ setupId: HOLDER_ID, desc: { animPartChanges: [{ partIndex: 0, partId: G(10) }] } });
    expect(w.so.recOf(a)).toBe(w.so.recOf(b));
    expect(w.so.recOf(c)).not.toBe(w.so.recOf(a));
    expect(w.so.recOf(d)).not.toBe(w.so.recOf(a));
    expect(w.so.recOf(plain)).toBe(w.so.recOf(plain2));
    expect(w.so.recOf(plain)).not.toBe(w.so.recOf(a));
    expect(w.calls.objectFor).toBe(2); // plain and plain2 go to the shared Resting record
    expect(w.so.stats).toEqual({ objects: 6, attached: 0 });
  });

  it('the object poses at its placement key: rest rows are entry x that placement\'s frames', () => {
    const w = world();
    const x = XFORMS[2];
    for (const placement of [PLACEMENT_RESTING, 0, 3, 77]) { // 77: no such key, falls back to Default as placementFrameOf does
      const h = w.so.create({ setupId: HOLDER_ID, placement });
      expect(w.so.setPose(h, entryOf(x))).toBe(true);
      expectPartsEqualThree(w, h, ((): THREE.Group => { const g = threeObject(HOLDER, placement, null, x); g.scale.setScalar(1); g.updateMatrixWorld(true); return g; })(), `placement ${placement}`);
    }
  });

  it('ObjScale is applied by the layer: every part matches a three.js group scaled by ObjScale, rest and animated; a bad scale is 1', () => {
    const w = world();
    const frames: PoseFrame[] = [fr(0, 0, 0), fr(0.2, 0.1, 0.8, qAc(0, 0, 1, 0.9)), fr(0.3, 0, 1.3, qAc(1, 0, 0, -0.4)), fr(-0.4, 0.1, 1.0, qAc(0.2, 0.7, 0.4, 1.2)), fr(0, 0, 0)];
    let n = 0;
    for (const x of XFORMS) for (const f of [null, frames]) {
      const h = w.so.create({ setupId: HOLDER_ID, objScale: x.objScale });
      expect(w.so.setPose(h, entryOf(x), f)).toBe(true);
      const g = threeObject(HOLDER, PLACEMENT_RESTING, f, x);
      g.updateMatrixWorld(true);
      n += expectPartsEqualThree(w, h, g, `${x.name} ${f ? 'animated' : 'rest'}`);
    }
    expect(n).toBe(XFORMS.length * 2 * 4);
    for (const bad of [0, -2, NaN, Infinity]) {
      const h = w.so.create({ setupId: HOLDER_ID, objScale: bad });
      w.so.setPose(h, entryOf(XFORMS[0]));
      const g = threeObject(HOLDER, PLACEMENT_RESTING, null, XFORMS[0]);
      g.updateMatrixWorld(true);
      expectPartsEqualThree(w, h, g, `objScale ${bad}`);
    }
  });

  it('a bare GfxObj is one part with no holding locations; an unknown Setup and a Setup with no geometry return -1; a full band refuses, counts it and leaks nothing', () => {
    const w = world({ dynamicParts: 8 });
    const g = w.so.create({ setupId: G(99) });
    expect(g).toBeGreaterThanOrEqual(0);
    expect(w.so.recOf(g)!.parts.map((p) => [p.index, p.gfxId])).toEqual([[0, G(99)]]);
    const g2 = w.so.create({ setupId: G(98) });
    expect(w.so.attach(g, g2, 1)).toBe(false); // no holding locations
    expect(w.so.remove(g2)).toBe(true);
    expect(w.so.create({ setupId: 0x02000999 })).toBe(-1); // not in the library
    expect(w.so.create({ setupId: NOGEO_ID })).toBe(-1); // no part has geometry
    expect(w.so.remove(g)).toBe(true);
    const a = w.so.create({ setupId: HOLDER_ID }), b = w.so.create({ setupId: HOLDER_ID });
    expect(a).toBeGreaterThanOrEqual(0); expect(b).toBeGreaterThanOrEqual(0);
    expect(w.dyn.stats.refused).toBe(0);
    expect(w.so.create({ setupId: HOLDER_ID })).toBe(-1); // 4 + 4 rows used of 8, the third needs 4 more
    expect(w.dyn.stats.refused).toBe(1);
    expect(w.so.stats.objects).toBe(2);
    expect(w.so.remove(a)).toBe(true);
    expect(w.so.create({ setupId: HOLDER_ID })).toBeGreaterThanOrEqual(0);
  });

  it('A3.1 seam: onObjDesc gets the handle, the whole ObjDesc and the record after create; no desc, no call', () => {
    const w = world();
    const seen: Array<{ h: number; desc: ObjDesc; rec: ObjectRec }> = [];
    w.so.onObjDesc = (h, desc, rec) => { seen.push({ h, desc, rec }); };
    const desc: ObjDesc = { animPartChanges: [{ partIndex: 1, partId: G(40) }], textureChanges: [{ partIndex: 0, oldTexture: 1, newTexture: 2 }], basePalette: 0x04000001, subPalettes: [{ paletteId: 0x04000002, offset: 8, length: 16 }] };
    const a = w.so.create({ setupId: HOLDER_ID, desc });
    w.so.create({ setupId: HOLDER_ID });
    expect(seen).toHaveLength(1);
    expect(seen[0].h).toBe(a);
    expect(seen[0].desc).toBe(desc);
    expect(seen[0].rec).toBe(w.so.recOf(a));
    expect(w.so.descOf(a)).toBe(desc);
  });
});

describe('server objects: isFiled (A3.3)', () => {
  it('is true once a pose put a part into a loaded block, false for a dead handle, an unposed object, one posed outside every loaded block and one hidden; an item reads as its holder', () => {
    const w = world();
    w.r.w.addBlock(blockId(0, 0));
    const h = w.so.create({ setupId: HOLDER_ID }), item = w.so.create({ setupId: ITEM_ID });
    expect(w.so.isFiled(h)).toBe(false); // created, never posed
    expect(w.so.attach(h, item, 1)).toBe(true);
    expect(w.so.setPose(h, entryOf({ ...XFORMS[0], pos: [50, 1, 50] }))).toBe(true);
    expect(w.so.isFiled(h)).toBe(true);
    expect(w.so.isFiled(item)).toBe(true);
    // posed where no block is loaded: setPose still answers true for a live handle, nothing is filed
    expect(w.so.setPose(h, entryOf({ ...XFORMS[0], pos: [5 * 192 + 50, 1, 5 * 192 + 50] }))).toBe(true);
    expect(w.so.isFiled(h)).toBe(false);
    expect(w.so.setPose(h, entryOf({ ...XFORMS[0], pos: [50, 1, 50] }))).toBe(true);
    expect(w.so.isFiled(h)).toBe(true);
    w.so.hide(h);
    expect(w.so.isFiled(h)).toBe(false);
    expect(w.so.isFiled(-1)).toBe(false);
    w.so.setPose(h, entryOf({ ...XFORMS[0], pos: [50, 1, 50] }));
    w.so.remove(h);
    expect(w.so.isFiled(h)).toBe(false); // a dead handle
  });
});

// --------------------------------------------------------------------------------------------------------------------------- held

interface HeldCase { holdLoc: number; itemPlacement: number | undefined; itemScale: number; x: Xform; frames: Array<PoseFrame | null> | null }

/** Build the three.js side of a held item as main.ts attachWieldedToCreature does, and return its root and the item group. */
function threeHeld(c: HeldCase): { root: THREE.Group; item: THREE.Group } {
  const root = threeObject(HOLDER, PLACEMENT_RESTING, c.frames, c.x);
  const loc = HOLDER.holdingLocations.get(c.holdLoc)!;
  const item = new THREE.Group();
  if (c.itemScale !== 1) item.scale.setScalar(c.itemScale);
  const key = c.itemPlacement ?? PLACEMENT_RESTING;
  for (const p of resolveSetupParts(ITEM, key)) { const n = new THREE.Group(); n.name = `part_${p.partIndex}`; poseNode(n, p.frame, p.scale); item.add(n); }
  item.position.set(loc.frame.origin.x, loc.frame.origin.z, loc.frame.origin.y);
  item.quaternion.set(-loc.frame.orientation.x, -loc.frame.orientation.z, -loc.frame.orientation.y, loc.frame.orientation.w);
  const partMesh = root.getObjectByName(`part_${loc.partId}`)!;
  attachHeldChild(root, partMesh, item, c.holdLoc, 7001);
  root.updateMatrixWorld(true);
  return { root, item };
}

describe('server objects: held items', () => {
  const FRAMES: Array<PoseFrame | null> = [fr(0, 0, 0), fr(0.25, 0.1, 0.8, qAc(0, 0, 1, 0.9)), fr(0.3, 0, 1.3, qAc(1, 0, 0, -0.4)), fr(-0.4, 0.1, 1.0, qAc(0.2, 0.7, 0.4, 1.2)), fr(0.5, 0.2, 0.3, qAc(0, 1, 0, 0.7))];

  it('every holding location x holder transform x item scale x item placement x rest and animated holder equals three.js\'s matrixWorld of the attached copy, for every item part', () => {
    let n = 0, held = 0;
    for (const x of XFORMS) for (const loc of [1, 3, 7]) for (const itemScale of [1, 2.3]) for (const itemPlacement of [undefined, 3]) for (const frames of [null, FRAMES]) {
      const c: HeldCase = { holdLoc: loc, itemPlacement, itemScale, x, frames };
      const w = world();
      const holder = w.so.create({ setupId: HOLDER_ID, objScale: x.objScale });
      const item = w.so.create({ setupId: ITEM_ID, objScale: itemScale });
      expect(w.so.attach(holder, item, loc, itemPlacement)).toBe(true);
      expect(w.so.setPose(holder, entryOf(x), frames)).toBe(true);
      const t = threeHeld(c);
      const label = `${x.name} loc ${loc} item scale ${itemScale} placement ${itemPlacement} ${frames ? 'animated' : 'rest'}`;
      held += expectPartsEqualThree(w, item, t.item, label);
      n++;
    }
    expect(n).toBe(4 * 3 * 2 * 2 * 2);
    expect(held).toBe(n * 2);
  });

  it('N1: a holder rescaled after create (setScale) poses itself and its held item exactly like a holder created at that scale, and like three.js; a dead handle and a bad scale', () => {
    let n = 0;
    for (const x of XFORMS) for (const frames of [null, FRAMES]) {
      const w = world();
      const holder = w.so.create({ setupId: HOLDER_ID, objScale: 1 });
      const item = w.so.create({ setupId: ITEM_ID, objScale: 1.4 });
      expect(w.so.attach(holder, item, 1, 3)).toBe(true);
      expect(w.so.setPose(holder, entryOf({ ...x, objScale: 1 }), frames)).toBe(true);
      expect(w.so.setScale(holder, x.objScale)).toBe(true);
      expect(w.so.setPose(holder, entryOf(x), frames)).toBe(true);
      const t = threeHeld({ holdLoc: 1, itemPlacement: 3, itemScale: 1.4, x, frames });
      expectPartsEqualThree(w, item, t.item, `${x.name} rescaled item`);
      expectPartsEqualThree(w, holder, t.root, `${x.name} rescaled holder`);
      n++;
    }
    expect(n).toBe(XFORMS.length * 2);
    const w = world();
    const h = w.so.create({ setupId: HOLDER_ID, objScale: 2 });
    expect(w.so.setScale(h, 0)).toBe(true); // a bad scale is 1, as at create
    w.so.setPose(h, entryOf({ ...XFORMS[0], objScale: 1 }));
    const t = threeObject(HOLDER, PLACEMENT_RESTING, null, { ...XFORMS[0], objScale: 1 });
    t.updateMatrixWorld(true);
    expectPartsEqualThree(w, h, t, 'bad scale');
    w.so.remove(h);
    expect(w.so.setScale(h, 2)).toBe(false);
  });

  it('the held item follows its holder: a holder part that moves, the holder walking and ObjScale all re-pose it, and each pose equals three.js', () => {
    const w = world();
    const x = XFORMS[3];
    const holder = w.so.create({ setupId: HOLDER_ID, objScale: x.objScale });
    const item = w.so.create({ setupId: ITEM_ID, objScale: 1.4 });
    expect(w.so.attach(holder, item, 1, 3)).toBe(true);
    const o = new Float64Array(16), before = new Float64Array(16);
    let moved = 0;
    for (let step = 0; step < 6; step++) {
      const frames: Array<PoseFrame | null> = FRAMES.map((f, i) => (i === 3 ? fr(-0.4 + step * 0.05, 0.1, 1.0 + step * 0.03, qAc(0.2, 0.7, 0.4, 1.2 + step * 0.3)) : f));
      const xs: Xform = { ...x, pos: [x.pos[0] + step, x.pos[1], x.pos[2] - step * 0.5] };
      w.dyn.partWorldInto(item, 0, before);
      w.so.setPose(holder, entryOf(xs), frames);
      const t = threeHeld({ holdLoc: 1, itemPlacement: 3, itemScale: 1.4, x: xs, frames });
      expectPartsEqualThree(w, item, t.item, `step ${step}`);
      expectPartsEqualThree(w, holder, t.root, `step ${step} holder`);
      w.dyn.partWorldInto(item, 0, o);
      if (step > 0 && maxDiff(before, o) > 1e-3) moved++;
    }
    expect(moved).toBe(5);
    // only the holding part moving (the holder's entry fixed) re-poses the item: part 3 is the hand
    const A = new Float64Array(16), B = new Float64Array(16);
    const f1 = FRAMES.slice(), f2 = FRAMES.map((f, i) => (i === 3 ? fr(-0.1, 0.3, 1.4, qAc(0, 1, 0, 0.3)) : f));
    w.so.setPose(holder, entryOf(x), f1); w.dyn.partWorldInto(item, 1, A);
    w.so.setPose(holder, entryOf(x), f2); w.dyn.partWorldInto(item, 1, B);
    expect(maxDiff(A, B)).toBeGreaterThan(0.05);
    // and a part the item does not hang on moving does not move it
    const f3 = f2.map((f, i) => (i === 0 ? fr(0, 0, 0.3) : f));
    w.so.setPose(holder, entryOf(x), f3); w.dyn.partWorldInto(item, 1, A);
    expect(maxDiff(A, B)).toBe(0);
  });

  it('a held item hangs on a holding location whose part has no geometry (no row, a frame from the pose or the placement)', () => {
    const w = world();
    const x = XFORMS[2];
    const holder = w.so.create({ setupId: HOLDER_ID });
    const item = w.so.create({ setupId: ITEM_ID });
    expect(w.so.attach(holder, item, 7, undefined)).toBe(true);
    w.so.setPose(holder, entryOf(x), FRAMES);
    expectPartsEqualThree(w, item, threeHeld({ holdLoc: 7, itemPlacement: undefined, itemScale: 1, x, frames: FRAMES }).item, 'no-geometry hand, animated');
    w.so.setPose(holder, entryOf(x), null);
    expectPartsEqualThree(w, item, threeHeld({ holdLoc: 7, itemPlacement: undefined, itemScale: 1, x, frames: null }).item, 'no-geometry hand, rest');
  });

  it('attach to a holder already posed poses the item at once; to one not yet posed leaves it unfiled until the holder is posed; the item shares the holder\'s cells', () => {
    const w = world();
    w.r.w.addBlock(blockId(0, 0));
    const holder = w.so.create({ setupId: HOLDER_ID }), item = w.so.create({ setupId: ITEM_ID });
    const out = new Float64Array(16);
    expect(w.so.attach(holder, item, 1)).toBe(true);
    expect(w.dyn.partWorldInto(item, 0, out)).toBe(false);
    w.so.setPose(holder, entryOf({ ...XFORMS[0], pos: [50, 1, 50] }));
    expect(w.dyn.partWorldInto(item, 0, out)).toBe(true);
    const item2 = w.so.create({ setupId: ITEM_ID });
    expect(w.so.attach(holder, item2, 3)).toBe(true);
    expect(w.dyn.partWorldInto(item2, 0, out)).toBe(true);
    expect(w.so.itemsOf(holder)).toEqual([item, item2]);
    expect(w.so.holderOf(item)).toBe(holder);
    // indoors: the holder's cell set is the item's
    const cellId = ((1 << 24) | (2 << 16) | 0x0105) >>> 0;
    w.r.w.addBlock(blockId(1, 2));
    const cells = new Uint32Array([cellId]);
    w.so.setPose(holder, entryOf({ ...XFORMS[0], pos: [192 + 30, 1, 2 * 192 + 30] }), null, cells, 1);
    const rowsOf = (h: number): { first: number; count: number } => { const o = { first: -1, count: -1 }; w.dyn.rowsOf(h, o); return o; };
    for (const h of [holder, item, item2]) for (let k = 0; k < w.so.recOf(h)!.parts.length; k++) expect(w.dyn.filedCells(rowsOf(h).first + k)).toEqual([cellId | 0]);
  });
});

describe('server objects: review fixes (#471)', () => {
  it('F1: a host that reuses ONE scratch cell array for every object cannot move a holder\'s items: attach after the scratch was reused files the item in the holder\'s own cell, and nCells counts', () => {
    const w = world();
    w.r.w.addBlock(blockId(1, 2)); w.r.w.addBlock(blockId(3, 4));
    const A = ((1 << 24) | (2 << 16) | 0x0105) >>> 0, B = ((3 << 24) | (4 << 16) | 0x0107) >>> 0, C = ((1 << 24) | (2 << 16) | 0x0106) >>> 0;
    const holder = w.so.create({ setupId: HOLDER_ID }), other = w.so.create({ setupId: HOLDER_ID }), item = w.so.create({ setupId: ITEM_ID });
    const scratch = new Uint32Array(2);
    scratch[0] = A;
    expect(w.so.setPose(holder, entryOf({ ...XFORMS[0], pos: [192 + 30, 1, 2 * 192 + 30] }), null, scratch, 1)).toBe(true);
    scratch[0] = B; // the host's next object, same scratch
    expect(w.so.setPose(other, entryOf({ ...XFORMS[0], pos: [3 * 192 + 30, 1, 4 * 192 + 30] }), null, scratch, 1)).toBe(true);
    expect(w.so.attach(holder, item, 1)).toBe(true);
    const rowOf = (h: number): number => { const o = { first: -1, count: -1 }; w.dyn.rowsOf(h, o); return o.first; };
    expect(w.dyn.filedCells(rowOf(item))).toEqual([A | 0]);
    expect(w.dyn.filedCells(rowOf(holder))).toEqual([A | 0]);
    // the holder's next pose with the same scratch rewritten and a longer array: only the first nCells ids count, for the holder and its item
    scratch[0] = A; scratch[1] = C;
    w.so.setPose(holder, entryOf({ ...XFORMS[0], pos: [192 + 31, 1, 2 * 192 + 30] }), null, scratch, 1);
    expect(w.dyn.filedCells(rowOf(item))).toEqual([A | 0]);
    w.so.setPose(holder, entryOf({ ...XFORMS[0], pos: [192 + 31, 1, 2 * 192 + 30] }), null, scratch, 2);
    expect(w.dyn.filedCells(rowOf(item)).sort()).toEqual([A | 0, C | 0].sort());
    scratch[1] = B; scratch[0] = B; // reused again: still the holder's cells
    w.so.setPose(other, entryOf({ ...XFORMS[0], pos: [3 * 192 + 30, 1, 4 * 192 + 30] }), null, scratch, 1);
    w.so.detach(item); w.so.attach(holder, item, 3);
    expect(w.dyn.filedCells(rowOf(item)).sort()).toEqual([A | 0, C | 0].sort());
    // outdoors again: no cells, the grid
    w.so.setPose(holder, entryOf({ ...XFORMS[0], pos: [192 + 31, 1, 2 * 192 + 30] }), null, null);
    expect(w.dyn.filedCells(rowOf(item))).toEqual([]);
  });

  it('F4: an onObjDesc that throws leaves no object behind: the error reaches the caller, the band rows and model references are given back', () => {
    const w = world();
    const boom = new Error('bad palette');
    w.so.onObjDesc = () => { throw boom; };
    expect(() => w.so.create({ setupId: HOLDER_ID, desc: { basePalette: 1 } })).toThrow(boom);
    expect(w.so.stats).toEqual({ objects: 0, attached: 0 });
    expect(w.dyn.stats.objects).toBe(0);
    expect(w.dyn.stats.bandUsed).toBe(0);
    expect(w.r.refs.retained).toBe(w.r.refs.released);
    w.so.onObjDesc = null;
    expect(w.so.create({ setupId: HOLDER_ID })).toBeGreaterThanOrEqual(0); // the rows are free again
    expect(w.dyn.stats.bandUsed).toBe(4);
  });
});

// ------------------------------------------------------------------------------------------------------------------- lifecycle

describe('server objects: attach, detach, hide, remove', () => {
  it('refusals: a dead handle, itself, an unknown location, a holder that is itself held, an item that holds; an attached item cannot be posed or hidden', () => {
    const w = world();
    const a = w.so.create({ setupId: HOLDER_ID }), b = w.so.create({ setupId: HOLDER_ID }), c = w.so.create({ setupId: ITEM_ID });
    expect(w.so.attach(a, a, 1)).toBe(false);
    expect(w.so.attach(a, c, 99)).toBe(false);
    expect(w.so.attach(a, -1, 1)).toBe(false);
    expect(w.so.attach(12345, c, 1)).toBe(false);
    expect(w.so.attach(c, a, 1)).toBe(false); // an ITEM setup has no holding locations
    expect(w.so.attach(a, b, 1)).toBe(true);
    expect(w.so.attach(b, c, 1)).toBe(false); // b is held: retail parents to the creature, never to a child
    expect(w.so.attach(c, a, 1)).toBe(false);
    expect(w.so.attach(w.so.create({ setupId: HOLDER_ID }), a, 1)).toBe(false); // a holds b
    expect(w.so.setPose(b, entryOf(XFORMS[0]))).toBe(false);
    expect(w.so.hide(b)).toBe(false);
    expect(w.so.detach(a)).toBe(false); // not attached
    expect(w.so.stats.attached).toBe(1);
  });

  it('attaching to another holder takes the item off the first; detach leaves it unfiled until it is posed itself', () => {
    const w = world();
    const h1 = w.so.create({ setupId: HOLDER_ID }), h2 = w.so.create({ setupId: HOLDER_ID }), item = w.so.create({ setupId: ITEM_ID });
    w.so.setPose(h1, entryOf(XFORMS[0])); w.so.setPose(h2, entryOf(XFORMS[2]));
    expect(w.so.attach(h1, item, 1)).toBe(true);
    expect(w.so.attach(h2, item, 3)).toBe(true);
    expect(w.so.itemsOf(h1)).toEqual([]);
    expect(w.so.itemsOf(h2)).toEqual([item]);
    expect(w.so.stats.attached).toBe(1);
    const out = new Float64Array(16);
    expect(w.so.detach(item)).toBe(true);
    expect(w.so.holderOf(item)).toBe(-1);
    expect(w.dyn.partWorldInto(item, 0, out)).toBe(false);
    w.so.setPose(h2, entryOf(XFORMS[1])); // no longer reaches the item
    expect(w.dyn.partWorldInto(item, 0, out)).toBe(false);
    expect(w.so.setPose(item, entryOf(XFORMS[1]))).toBe(true);
    expect(w.dyn.partWorldInto(item, 0, out)).toBe(true);
    expect(w.so.stats.attached).toBe(0);
  });

  it('hide unfiles the holder and its items, and the holder\'s next pose brings both back; removing a holder removes its items, frees every row and balances the model references', () => {
    const w = world();
    w.r.w.addBlock(blockId(0, 0));
    const nodes0 = w.r.w.nodeCount, live0 = w.r.w.liveParts;
    const holder = w.so.create({ setupId: HOLDER_ID }), item = w.so.create({ setupId: ITEM_ID }), item2 = w.so.create({ setupId: ITEM_ID });
    w.so.attach(holder, item, 1); w.so.attach(holder, item2, 3);
    w.so.setPose(holder, entryOf({ ...XFORMS[0], pos: [60, 1, 60] }));
    const out = new Float64Array(16);
    expect(w.r.w.nodeCount).toBeGreaterThan(nodes0);
    expect(w.so.hide(holder)).toBe(true);
    for (const h of [holder, item, item2]) expect(w.dyn.partWorldInto(h, 0, out)).toBe(false);
    expect(w.dyn.stats.filedNodes).toBe(0);
    w.so.setPose(holder, entryOf({ ...XFORMS[0], pos: [60, 1, 60] }));
    for (const h of [holder, item, item2]) expect(w.dyn.partWorldInto(h, 0, out)).toBe(true);
    expect(w.so.remove(holder)).toBe(true);
    expect(w.so.stats).toEqual({ objects: 0, attached: 0 });
    for (const h of [holder, item, item2]) { expect(w.so.isLive(h)).toBe(false); expect(w.dyn.isLive(h)).toBe(false); }
    expect(w.dyn.stats.objects).toBe(0);
    expect(w.dyn.stats.bandUsed).toBe(0);
    expect(w.dyn.stats.filedNodes).toBe(0);
    expect(w.r.w.nodeCount).toBe(nodes0);
    expect(w.r.w.liveParts).toBe(live0);
    expect(w.r.refs.retained).toBe(w.r.refs.released);
    expect(w.so.remove(holder)).toBe(false);
    expect(w.so.setPose(holder, entryOf(XFORMS[0]))).toBe(false);
  });

  it('removing an attached item detaches it from its holder; a handle kept past remove is refused after its slot is reused', () => {
    const w = world();
    const holder = w.so.create({ setupId: HOLDER_ID }), item = w.so.create({ setupId: ITEM_ID });
    w.so.attach(holder, item, 1);
    expect(w.so.remove(item)).toBe(true);
    expect(w.so.itemsOf(holder)).toEqual([]);
    expect(w.so.stats).toEqual({ objects: 1, attached: 0 });
    const again = w.so.create({ setupId: ITEM_ID });
    expect(again).not.toBe(item);
    expect(w.so.isLive(item)).toBe(false);
    expect(w.so.attach(holder, item, 1)).toBe(false);
    expect(w.so.attach(holder, again, 1)).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------------------------- allocation

describe('server objects: no allocation per pose', () => {
  for (const undrawn of [false, true]) it(`posing 20 holders with held items (rest and animated, indoors and out${undrawn ? ', NOT DRAWN: composed and put in their cells for their lights only, `lightItem` for the items' : ''}) then cull and draw allocates nothing once warm; the probe sees an allocation when one is added`, () => {
    const w = world();
    [0, 1, 2].forEach((bx) => w.r.w.addBlock(blockId(bx, 0)));
    const hs: number[] = [];
    for (let k = 0; k < 20; k++) {
      const h = w.so.create({ setupId: HOLDER_ID, objScale: 1 + (k % 3) * 0.2 });
      const it = w.so.create({ setupId: ITEM_ID, objScale: 1.1 });
      expect(w.so.attach(h, it, k % 2 ? 1 : 3, k % 4 === 0 ? 3 : undefined)).toBe(true);
      hs.push(h);
      if (undrawn) expect(w.so.setDrawn(h, false)).toBe(true);
    }
    type MutFrame = { origin: { x: number; y: number; z: number }; orientation: { x: number; y: number; z: number; w: number } };
    const frames: MutFrame[] = [0, 1, 2, 3, 4].map((k) => ({ origin: { x: k * 0.1, y: 0, z: 0.5 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }));
    const entry = new Float64Array(16);
    entry[0] = entry[5] = entry[10] = entry[15] = 1;
    const cellsA = new Uint32Array([((1 << 24) | 0x0105) >>> 0]), cellsB = new Uint32Array([((2 << 24) | 0x0107) >>> 0]);
    const f = camera([288, 30, -120]);
    let t = 0;
    const once = (): void => {
      t++;
      for (let k = 0; k < hs.length; k++) {
        entry[12] = 5 + ((t * 0.9 + k * 17) % 570); entry[13] = 1; entry[14] = 20 + k * 5;
        const fr3 = frames[3], a = t * 0.01 + k;
        fr3.orientation.z = Math.sin(a) * 0.3; fr3.orientation.w = Math.sqrt(1 - fr3.orientation.z * fr3.orientation.z);
        fr3.origin.z = 1 + Math.sin(a * 1.7) * 0.2;
        w.so.setPose(hs[k], entry, k & 1 ? frames : null, k % 5 === 0 ? (t & 64 ? cellsA : cellsB) : null);
      }
      w.r.a.beginFrame(f); w.r.a.drawOpaque(TARGET); w.r.a.drawAlpha(TARGET);
    };
    try {
      for (let i = 0; i < 4; i++) once();
      w.r.fake.setQuiet(true);
      for (let i = 0; i < 6000; i++) once();
      const growth = w.r.w.growEvents;
      // allocPerFrame warms until three clean windows agree, discards windows that scavenged and subtracts the probe's own cost (the old youngGrowth probe read 1946136 B here on Node 20 after a fixed 6000-call warm-up).
      const got = allocPerFrame(once, {});
      console.log(`posing 20 holders: ${describeAlloc(got)}`);
      expect(got.dirty, describeAlloc(got)).toBeLessThan(30);
      expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-8);
      expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
      expect(w.r.w.growEvents).toBe(growth);
      const ctl = positiveControl();
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
      let keep: Float64Array | null = null;
      const control = allocPerFrame(() => { once(); keep = new Float64Array(32); }, {});
      void keep;
      expect(control.bytesPerFrame, describeAlloc(control)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME); // one Float64Array per frame on top of the pose loop
      // every item really was posed in that loop (an idle loop's zero is not evidence)
      // every holder part and item part moved in that loop; an undrawn holder files nothing (its pose is the lights' only), which is the same fact the other way round
      expect(w.dyn.stats.posed).toBe(undrawn ? 0 : 20 * (4 + 2));
    } finally {
      w.r.fake.setQuiet(false);
    }
  }, 180_000);
});

// ------------------------------------------------------------------------------------------------------------------ A5.4: the player's parts never degrade

describe('server objects: noDegrade (A5.4, CPhysicsPart::UpdateViewerDistance @ 0050e030)', () => {
  const lod = (g: number, min: number, ideal: number, max: number) => ({ gfxObjId: g, degradeMode: 1, minDist: min, idealDist: ideal, maxDist: max }) as never;

  /** A world whose every chain has two levels: level 0 (one batch) up to 20 m, level 1 (two batches) beyond it. The camera sits ~300 m away, far past both Degrade Distance and the level-0 range. */
  function degradeWorld() {
    const w = world();
    w.r.w.addBlock(blockId(0, 0));
    return { w, far: addMesh(w.r, [PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE], { radius: 1 }) };
  }
  /** Give the chains the library has made so far the two levels (a chain is made when its first object is created). */
  function twoLevels(w: ReturnType<typeof world>, farMesh: number): void {
    const nearMesh = w.r.chains[0].levelMesh[0];
    for (const c of w.r.chains) { c.degrades = [lod(1, 0, 20, 20), lod(2, 20, 1e9, 1e9)]; c.levelMesh = Int32Array.from([nearMesh, farMesh]); }
  }
  const entry = (x: number, z: number): Float64Array => { const m = new Float64Array(16); m[0] = m[5] = m[10] = m[15] = 1; m[12] = x; m[13] = 1; m[14] = z; return m; };
  /** Draw records the object's own rows put in the opaque list this frame (a part at level 0 draws 1, at level 1 draws 2). */
  function recordsOf(w: ReturnType<typeof world>, h: number): number {
    const o = { first: 0, count: 0 };
    expect(w.dyn.rowsOf(h, o)).toBe(true);
    let n = 0;
    for (let k = 0; k < w.r.w.opaqueCount; k++) { const id = w.r.w.opaqueList[k * REC_INTS + 2]; if (id >= o.first && id < o.first + o.count) n++; }
    return n;
  }
  const cam = camera([96, 5, -200]);

  it('create({ noDegrade }) draws every part of the object at level 0 where the same object degrades without it; the setter flips it both ways; a held item is its own object and still degrades', () => {
    const { w, far } = degradeWorld();
    const plain = w.so.create({ setupId: ITEM_ID });
    const keep = w.so.create({ setupId: ITEM_ID, noDegrade: true });
    const holder = w.so.create({ setupId: HOLDER_ID, noDegrade: true });
    const held = w.so.create({ setupId: ITEM_ID });
    twoLevels(w, far); // every chain is made by now
    expect(w.so.attach(holder, held, 1)).toBe(true);
    expect(w.so.setPose(plain, entry(60, 100))).toBe(true);
    expect(w.so.setPose(keep, entry(96, 100))).toBe(true);
    expect(w.so.setPose(holder, entry(130, 100))).toBe(true);
    w.r.w.cull(cam);
    const nParts = (h: number): number => { const o = { first: 0, count: 0 }; w.dyn.rowsOf(h, o); return o.count; };
    expect(nParts(plain)).toBe(2);
    expect(recordsOf(w, plain)).toBe(2 * 2); // level 1: two batches a part
    expect(recordsOf(w, keep)).toBe(2 * 1); // noDegrade: level 0 at the same distance
    expect(recordsOf(w, holder)).toBe(nParts(holder) * 1);
    expect(recordsOf(w, held)).toBe(nParts(held) * 2); // the holder's flag does not reach the item it holds
    // the setter, both ways, and on a dead handle
    expect(w.so.setNoDegrade(plain, true)).toBe(true);
    w.r.w.cull(cam);
    expect(recordsOf(w, plain)).toBe(2 * 1);
    expect(w.so.setNoDegrade(plain, false)).toBe(true);
    w.r.w.cull(cam);
    expect(recordsOf(w, plain)).toBe(2 * 2);
    expect(w.so.setNoDegrade(keep, false)).toBe(true);
    w.r.w.cull(cam);
    expect(recordsOf(w, keep)).toBe(2 * 2);
    expect(w.so.remove(plain)).toBe(true);
    expect(w.so.setNoDegrade(plain, true)).toBe(false);
  });

  it('the doorway-cull exemption (World.doorExempt) covers a never-degrading object AND the items it holds, follows attach, detach and the setter, and never reaches another object', () => {
    const { w } = degradeWorld();
    const exempt = (h: number): number[] => { const o = { first: 0, count: 0 }; expect(w.dyn.rowsOf(h, o)).toBe(true); return Array.from({ length: o.count }, (_, k) => w.r.w.doorExempt[o.first + k]); };
    const player = w.so.create({ setupId: HOLDER_ID, noDegrade: true });
    const sword = w.so.create({ setupId: ITEM_ID });
    const other = w.so.create({ setupId: ITEM_ID });
    expect(exempt(player).every((v) => v === 1)).toBe(true);
    expect(exempt(sword).every((v) => v === 0)).toBe(true);
    expect(w.so.attach(player, sword, 1)).toBe(true);
    expect(exempt(sword).every((v) => v === 1)).toBe(true); // held by the player: exempt, though it still degrades
    expect(exempt(other).every((v) => v === 0)).toBe(true);
    expect(w.so.detach(sword)).toBe(true);
    expect(exempt(sword).every((v) => v === 0)).toBe(true);
    expect(w.so.attach(player, sword, 1)).toBe(true);
    expect(w.so.setNoDegrade(player, false)).toBe(true); // the player flag cleared: its held item follows
    expect(exempt(player).every((v) => v === 0)).toBe(true);
    expect(exempt(sword).every((v) => v === 0)).toBe(true);
    expect(w.so.setNoDegrade(player, true)).toBe(true);
    expect(exempt(sword).every((v) => v === 1)).toBe(true);
    // an item held by a plain object is not exempt, and a row reused by a later object starts clean
    const plain = w.so.create({ setupId: HOLDER_ID }), tool = w.so.create({ setupId: ITEM_ID });
    expect(w.so.attach(plain, tool, 1)).toBe(true);
    expect(exempt(tool).every((v) => v === 0)).toBe(true);
    // a row freed by an exempt object and reused by the next one starts clean (the first fit hands the same rows back)
    const gone = w.so.create({ setupId: ITEM_ID, noDegrade: true });
    const g = { first: 0, count: 0 }; expect(w.dyn.rowsOf(gone, g)).toBe(true);
    expect(exempt(gone).every((v) => v === 1)).toBe(true);
    expect(w.so.remove(gone)).toBe(true);
    const reused = w.so.create({ setupId: ITEM_ID });
    const rr = { first: 0, count: 0 }; expect(w.dyn.rowsOf(reused, rr)).toBe(true);
    expect(rr.first).toBe(g.first);
    expect(exempt(reused).every((v) => v === 0)).toBe(true);
  });

  it('pickLevel agrees with the frame: level 0 for a flagged row at any distance, the distance level for an unflagged one; a removed flagged object\'s row does not carry the flag to the next object', () => {
    const { w, far } = degradeWorld();
    const a = w.so.create({ setupId: ITEM_ID, noDegrade: true });
    twoLevels(w, far);
    const o = { first: 0, count: 0 };
    expect(w.so.setPose(a, entry(96, 100))).toBe(true);
    w.dyn.rowsOf(a, o);
    const row = o.first;
    expect(w.r.w.pickLevel(row, 96, 5, -200, 0, 625)).toBe(0);
    expect(w.so.setNoDegrade(a, false)).toBe(true);
    expect(w.r.w.pickLevel(row, 96, 5, -200, 0, 625)).toBe(1);
    expect(w.so.setNoDegrade(a, true)).toBe(true);
    expect(w.so.remove(a)).toBe(true);
    const b = w.so.create({ setupId: ITEM_ID }); // first fit: the same rows
    w.dyn.rowsOf(b, o);
    expect(o.first).toBe(row);
    expect(w.so.setPose(b, entry(96, 100))).toBe(true);
    w.r.w.cull(cam);
    expect(recordsOf(w, b)).toBe(2 * 2);
  });

  it('toggling the flag and drawing flagged and unflagged objects allocates nothing once warm; a control that allocates per frame reads far above it', () => {
    const { w, far } = degradeWorld();
    const hs = [0, 1, 2, 3].map((k) => w.so.create({ setupId: ITEM_ID, noDegrade: (k & 1) === 0 }));
    twoLevels(w, far);
    hs.forEach((h, k) => expect(w.so.setPose(h, entry(60 + k * 20, 100))).toBe(true));
    let t = 0;
    const once = (): void => {
      t++;
      w.so.setNoDegrade(hs[t & 3], (t & 4) === 0);
      w.r.w.cull(cam);
    };
    for (let i = 0; i < 4; i++) once();
    w.r.fake.setQuiet(true);
    try {
      const r = allocPerFrame(once, {});
      expect(r.dirty, describeAlloc(r)).toBeLessThan(30);
      expect(Math.abs(r.bytesPerFrame), describeAlloc(r)).toBeLessThan(1);
      let keep: unknown = null;
      const control = allocPerFrame(() => { once(); keep = { a: t, b: () => keep }; }, {});
      void keep;
      expect(control.bytesPerFrame, describeAlloc(control)).toBeGreaterThan(48); // an object plus a closure: 96 measured
    } finally {
      w.r.fake.setQuiet(false);
    }
  }, 120_000);
});


describe('the feed over the REAL layer: a hidden `part_N` lands on the Setup part index even when AnimPartChanges drops a part from the layer\'s rows', () => {
  it('a creature whose part 1 has no geometry (AnimPartChanges): part_3 hidden reads translucency 1 on part 3 of the real band, and parts 0 and 2 stay 0', () => {
    const w = world();
    w.r.w.addBlock(blockId(0, 0));
    // HOLDER: parts G(10)..G(14). AnimPartChanges turns part 1 into G(14), which has no geometry, so the layer's rows are the parts 0, 2, 3 (row 1 is Setup part 2).
    const desc = { animPartChanges: [{ partIndex: 1, partId: G(14) }] };
    const root = new THREE.Group();
    root.name = 'server_80000a01';
    for (const i of [0, 2, 3]) { const p = new THREE.Group(); p.name = `part_${i}`; p.add(new THREE.Mesh()); root.add(p); }
    root.position.set(50, 1, 50);
    const obj = { guid: 0x80000a01, setupId: HOLDER_ID, itemType: ItemType.Creature, objectDescFlags: 0, mesh: root, record: recordFromRoot(root), basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: desc.animPartChanges, wielderId: 0, placement: undefined, translucency: 0, physics: { scale: 1 } } as unknown as FeedObject & { mesh: THREE.Group };
    const objs = new Map<number, FeedObject>([[obj.guid, obj]]);
    const feed = new Acgl2ObjectFeed({ objects: () => objs, frames: () => null });
    feed.attach(w.so as unknown as Acgl2ObjectTarget);
    const knobs = { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true, };
    let f = 0;
    feed.update(++f, knobs); feed.update(++f, knobs);
    const h = feed.handleOf(obj.guid);
    expect(h).toBeGreaterThanOrEqual(0);
    expect(w.so.recOf(h)!.parts.map((p) => p.index)).toEqual([0, 2, 3]); // the premise: row 1 is Setup part 2
    setPartTranslucency(root.getObjectByName('part_3')!, 1);
    feed.update(++f, knobs); feed.update(++f, knobs);
    expect(w.dyn.partTranslucencyOf(h, 3)).toBe(1);
    expect(w.dyn.partTranslucencyOf(h, 2)).toBe(0);
    expect(w.dyn.partTranslucencyOf(h, 0)).toBe(0);
    // and the same on part 2, which is row 1: it must not land on part 3's row
    setPartTranslucency(root.getObjectByName('part_3')!, 0);
    setPartTranslucency(root.getObjectByName('part_2')!, 1);
    feed.update(++f, knobs); feed.update(++f, knobs);
    expect(w.dyn.partTranslucencyOf(h, 2)).toBe(1);
    expect(w.dyn.partTranslucencyOf(h, 3)).toBe(0);
  });
});
