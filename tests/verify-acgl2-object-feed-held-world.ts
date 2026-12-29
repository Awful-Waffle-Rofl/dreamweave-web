/**
 * The object feed over the real acgl2 object layer and dynamic band: after every frame, each drawn held copy lies in the hand of a drawn holder, and none is drawn alone.
 */
import { describe, expect, it } from 'vitest';
import { ItemType } from '@ac/shared';
import { Acgl2ObjectFeed, type FeedObject, type ObjectFeedSources } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import type { Acgl2ObjectKnobs } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { PIPE_MESH_OPAQUE, ServerObjects, type ObjectRec, type PoseFrame, type ServerObjectLib } from '../packages/acgl2/src/index.js';
import { PhysicsState } from '@ac/shared';
import { PLACEMENT_RESTING, acFrameMatrix, resolveSetupParts, type SetupPartsSource } from '../packages/world-geom/src/index.js';
import { addChain, addMesh, blockId, rig } from './_harness/acgl2WorldRig.ts';
import { noteDatMiss } from '@ac/dat-parser/streaming/DatMiss.js';
import { TestNode } from './_harness/testNode.js';
import { recordFromRoot } from './_harness/objectRecordFixture.ts';
import { hangCopy, takeCopyOff } from './_harness/heldCopyFixture.ts';

const fr = (x: number, y: number, z: number, o = { x: 0, y: 0, z: 0, w: 1 }): PoseFrame => ({ origin: { x, y, z }, orientation: o });
const G = (n: number): number => 0x01000000 + n;

// ------------------------------------------------------------------------------------------------------------- the real band

/** Meshes by GfxObj: [centre, radius]. 1 sits on its part's origin; 2 is 3 m above it; 3 is a long blade running 4 m out; 4 is a wide low-detail level of 1. */
const MESHES: Record<number, [[number, number, number], number]> = {
  1: [[0, 0, 0], 0.5], 2: [[0, 0, 3], 0.5], 3: [[4, 0, 0], 4], 4: [[0, 0, 0], 7],
};
const setupOf = (parts: number[], frames: PoseFrame[], holds: Record<number, { partId: number; frame: PoseFrame }> = {}, scales: Array<{ x: number; y: number; z: number }> = []): SetupPartsSource => ({
  parts: parts.map(G), placementFrames: new Map([[PLACEMENT_RESTING, { frames, hooks: [] }]]), defaultScale: scales, parentIndex: [],
  holdingLocations: new Map(Object.entries(holds).map(([k, v]) => [Number(k), v])), connectionPoints: new Map(),
}) as unknown as SetupPartsSource;

const BODY = 0x02000001, SWORD = 0x02000002, TALL = 0x02000003, LOD = 0x02000004, PEBBLE = 0x02000005;
const SETUPS = new Map<number, SetupPartsSource>([
  [BODY, setupOf([1, 2], [fr(0, 0, 0), fr(0, 0, 1)], { 1: { partId: 0, frame: fr(0.5, 0, 0) } })], // reach 1 + 3.5 = 4.5
  [SWORD, setupOf([3], [fr(0, 0, 0)])], // reach 4 + 4 = 8
  [TALL, setupOf([1, 2], [fr(0, 0, 0), fr(0, 0, 9)])], // reach 9 + 3.5 = 12.5
  [LOD, setupOf([1], [fr(0, 0, 0)])], // its chain has a second level of radius 7
  [PEBBLE, setupOf([1], [fr(0, 0, 0)])], // reach 0.5, shadow radius 2.5
]);

function band() {
  const r = rig();
  const chains = new Map<string, number>(), records = new Map<string, ObjectRec>();
  const chain = (gfx: number[]): number => {
    let c = chains.get(gfx.join());
    if (c === undefined) {
      const meshes = gfx.map((g) => {
        const m = addMesh(r, [PIPE_MESH_OPAQUE]), [[cx, cy, cz], radius] = MESHES[g];
        Object.assign(r.meshes[m], { cx, cy, cz, radius });
        return m;
      });
      c = addChain(r, meshes);
      chains.set(gfx.join(), c);
    }
    return c;
  };
  const objectFor = (id: number): ObjectRec => {
    let rec = records.get(String(id));
    if (!rec) {
      const parts = resolveSetupParts(SETUPS.get(id)!);
      rec = {
        objId: id, key: id * 2, refs: 0,
        parts: parts.map((p) => ({
          gfxId: p.gfxObjId, chain: chain(id === LOD ? [1, 4] : [p.gfxObjId - G(0)]), local: acFrameMatrix(p.frame.origin, p.frame.orientation, p.scale),
          index: p.partIndex, scale: p.scale ?? null,
        })),
      };
      records.set(String(id), rec);
    }
    return rec;
  };
  const lib: ServerObjectLib = { setupOf: (id) => SETUPS.get(id) ?? null, objectFor: (id) => objectFor(id), objectForParts: (id) => objectFor(id) };
  const so = new ServerObjects(r.w.dyn!, lib);
  return { r, so, dyn: r.w.dyn! };
}


const KNOBS: Acgl2ObjectKnobs = { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true, dynFeed: 0, listFix: true, feedFx: true };
let seed = 1;
let checked = 0;
const rnd = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };

function run(s: number, budgetOn: boolean): string[] {
  seed = s + 7;
  const { so, r } = band();
  r.w.addBlock(blockId(0, 0));
  const clock = { t: 1000 };
  const world = new Map<number, any>();
  const frames = new Map<number, PoseFrame[]>();
  const items = new Set<number>(); // layer handles created for a sword
  const made = new Set<number>();
  const whole = new Set<number>();
  const need = new Map<number, number>();
  const target: any = new Proxy(so, { get(t, k) {
    if (k === 'create') return (init: any) => { clock.t += 1 + rnd(5); const h = so.create(init); if (h >= 0) { made.add(h); if (init.setupId === SWORD) items.add(h); else items.delete(h); } return h; };
    if (k === 'remove') return (h: number) => { made.delete(h); items.delete(h); whole.delete(h); need.delete(h); return so.remove(h); };
    const v = (t as any)[k]; return typeof v === 'function' ? v.bind(t) : v; } });
  const dresser = {
    set(h: number) { if (!need.has(h)) need.set(h, rnd(4) === 0 ? 1 + rnd(2) : 0); const n = need.get(h)!; if (n > 0) { need.set(h, n - 1); noteDatMiss(); return true; } clock.t += 3 + rnd(12); whole.add(h); return true; },
    complete: (h: number) => whole.has(h),
  };
  const creature = (guid: number, x: number, over: any = {}) => {
    const mesh = new TestNode();
    for (let i = 0; i < 4; i++) { const p = new TestNode(); p.name = `part_${i}`; p.add(new TestNode()); mesh.add(p); }
    const record = recordFromRoot(mesh); record.pos[0] = x;
    return { guid, setupId: BODY, itemType: ItemType.Creature, objectDescFlags: 0, mesh, record, basePalette: 0, subPalettes: rnd(5) === 0 ? [] : [{ paletteId: 1, offset: 0, length: 1 }], textureChanges: [], animPartChanges: [], wielderId: 0, physicsState: 0, physics: { scale: 1 }, ...over };
  };
  const nodes = new Map<number, TestNode>();
  const give = (holder: any, guid: number) => {
    const item = creature(guid, 0, { itemType: ItemType.MeleeWeapon, wielderId: holder.guid, setupId: SWORD });
    world.set(guid, item);
    const node = new TestNode(); node.name = 'wielded_1'; node.userData.wieldedGuid = guid; node.userData.acWieldedPlacement = 0;
    hangCopy(holder.mesh.getObjectByName('part_1')!, node);
    nodes.set(guid, node);
  };
  let me = 0x50000001;
  const player = creature(me, 0, { subPalettes: [] });
  const sources: ObjectFeedSources = {
    objects: () => world, frames: (g) => frames.get(g) ?? null, appearanceOf: () => ({ paletteColors: [1] }), now: () => (clock.t += 0.01),
    player: () => ({ guid: me, obj: player, frames: null, record: player.record, heldItem: (g: number) => world.get(g) }) as any,
    ...(budgetOn ? { workBudgetMs: () => 6 } : {}),
  };
  const errors: string[] = [];
  const feed = new Acgl2ObjectFeed(sources, (w, e) => errors.push(`${w}: ${String(e)}`));
  feed.attach(target, dresser as any);
  const apply = (d: any): void => {
    clock.t += 2;
    if (!d.physicsParentId) world.set(d.guid, creature(d.guid, d.x));
    else { const h = world.get(d.physicsParentId); if (h) give(h, d.guid); else world.set(d.guid, creature(d.guid, 0, { wielderId: d.physicsParentId, setupId: SWORD })); }
  };
  const data = (guid: number, x: number, parent = 0) => ({ guid, x, physicsParentId: parent });
  const bad: string[] = [];
  const m = new Float64Array(16);
  let next = 0x80000001, nextItem = 0x80100001;
  const spread = s % 2 === 0;
  // What arrives, in order: each character, then its held items. All on the first frame, or a few messages a frame (the create line's way).
  const pending: any[] = [];
  for (let c = 0; c < 14; c++) {
    const g = next++; pending.push(data(g, 3 + 2 * c));
    for (let i = rnd(3); i > 0; i--) pending.push(data(nextItem++, 0, g));
  }
  for (let f = 0; f < 140 && bad.length < 4; f++) {
    for (let n = spread ? rnd(4) : f === 0 ? pending.length : 0; n > 0 && pending.length; n--) apply(pending.shift());
    const chars = [...world.values()].filter((o) => !o.wielderId);
    if (chars.length && rnd(6) === 0) {
      const c = chars[rnd(chars.length)]; const held = [...world.values()].filter((o) => o.wielderId === c.guid && nodes.has(o.guid));
      const what = rnd(5);
      // Hidden keeps the holder drawn without its items; NoDraw takes the holder, and what it holds, out of the draw.
      if (what === 0) c.physicsState = c.physicsState ? 0 : f % 2 ? PhysicsState.Hidden : PhysicsState.NoDraw;
      else if (what === 1 && held.length) { const it = held[rnd(held.length)]; takeCopyOff(nodes.get(it.guid)!); nodes.delete(it.guid); world.delete(it.guid); }
      else if (what === 2 && held.length) { const it = held[rnd(held.length)]; takeCopyOff(nodes.get(it.guid)!); nodes.delete(it.guid); world.delete(it.guid); give(c, nextItem++); }
      else if (what === 3) world.set(c.guid, { ...c, textureChanges: [{ partIndex: 0, oldTexture: 1, newTexture: rnd(9) }] });
      else give(c, nextItem++);
    }
    if (rnd(9) === 0) feed.filesArrived();
    for (const o of world.values()) if (!o.wielderId) frames.set(o.guid, [fr(0, 0, rnd(3) * 0.1), fr(0, 0, 1)]);
    feed.update(f + 1, KNOBS);
    clock.t += 16;
    for (const h of made) {
      if (!so.isFiled(h)) continue;
      const holder = so.holderOf(h);
      if (!items.has(h)) continue;
      if (holder < 0) { bad.push(`frame ${f}: item ${h} drawn alone`); continue; }
      if (!so.isFiled(holder)) { bad.push(`frame ${f}: item ${h} drawn, holder ${holder} not drawn`); continue; }
      const a = new Float64Array(16);
      const dyn = (so as any).dyn;
      dyn.partWorldInto(h, 0, m); dyn.partWorldInto(holder, 0, a);
      checked++;
      const d = Math.hypot(m[12] - a[12], m[13] - a[13], m[14] - a[14]);
      if (d > 2) bad.push(`frame ${f}: item ${h} is ${d.toFixed(1)} m from holder ${holder}`);
    }
  }
  if (errors.length) bad.push(errors[0]!);
  feed.dispose();
  return bad;
}

describe('a held copy is only ever drawn in the hand of a drawn holder', () => {
  for (const budget of [true, false]) {
    it(`${budget ? 'with' : 'without'} the time budget: arrivals, swaps, unwields, look changes, Hidden holders and late textures, on the real layer`, () => {
      const out: string[] = [];
      checked = 0;
      for (let s = 1; s <= 40 && out.length < 6; s++) out.push(...run(s, budget).map((x) => `seed ${s}: ${x}`));
      expect(out).toEqual([]);
      expect(checked).toBeGreaterThan(20000); // drawn copies looked at: the check is not vacuous
    });
  }
});
