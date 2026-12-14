/**
 * acgl2 M6 object casters: the server-object feed marks creatures, players and what they hold as CHARACTERS, so their parts cast into the near shadow cascade whatever
 * their size (three's rule: a part of a character casts near-only at any size; everything else under 0.5 m never casts). Before this, nothing called
 * `DynamicParts.setObjectCharacter`, so every part of a creature fell under the 0.5 m radius rule and the characters cast nothing on a takeover frame.
 *
 * The feed here drives the REAL object layer (ServerObjects over a real world rig), and the assertion is on what the shadow pass reads: `world.casters`.
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { ItemType, ObjectDescriptionFlag } from '@ac/shared';
import { PLACEMENT_RESTING, acFrameMatrix, resolveSetupParts, type ResolvedSetupPart, type SetupPartsSource } from '../packages/world-geom/src/index.js';
import { PIPE_MESH_OPAQUE, ServerObjects, type ObjectRec, type ServerObjectLib } from '../packages/acgl2/src/index.js';
import { SURF_OPAQUE, partCasterBits } from '../packages/acgl2/src/world/PartCaster.js';
import { Acgl2ObjectFeed, type FeedObject } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import type { Acgl2ObjectKnobs } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { addChain, addMesh, blockId, rig, type Rig } from './_harness/acgl2WorldRig.ts';
import { recordFromRoot } from './_harness/objectRecordFixture.ts';

const KNOBS = (): Acgl2ObjectKnobs => ({ off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true, partWatch: true, dynFeed: 0, listFix: true, feedFx: true });

const TINY_SETUP = 0x02000900;
const IDENT = { x: 0, y: 0, z: 0, w: 1 };

/** A Setup of two parts, each a 0.1 m sphere: under the 0.5 m rule, neither would cast. */
function tinySetup(): SetupPartsSource {
  const fr = (x: number): unknown => ({ origin: { x, y: 0, z: 0 }, orientation: IDENT });
  return {
    parts: [0x01000001, 0x01000002],
    placementFrames: new Map([[PLACEMENT_RESTING, { frames: [fr(0), fr(0.2)], hooks: [] }]]),
    defaultScale: [], parentIndex: [], holdingLocations: new Map(), connectionPoints: new Map(),
  } as unknown as SetupPartsSource;
}

function world() {
  const r: Rig = rig();
  r.w.addBlock(blockId(0, 0));
  // The library's own casterBits over the rig's meshes (every batch opaque), as the real ModelLib computes it.
  (r.w.store as { casterBits?: (chain: number, character: boolean) => number }).casterBits = (chain, character) => {
    const m = r.meshes[r.chains[chain].levelMesh[0]];
    return partCasterBits(m.batchEnd - m.batchStart, () => SURF_OPAQUE, m.radius, character);
  };
  const mesh = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.1 });
  const chains = new Map<number, number>();
  const setup = tinySetup();
  const build = (objId: number, parts: readonly ResolvedSetupPart[]): ObjectRec => {
    const rec: ObjectRec = { objId, parts: [], key: objId * 2, refs: 0 };
    for (const p of parts) {
      let c = chains.get(p.gfxObjId);
      if (c === undefined) { c = addChain(r, [mesh]); chains.set(p.gfxObjId, c); }
      rec.parts.push({ gfxId: p.gfxObjId, chain: c, local: acFrameMatrix(p.frame.origin, p.frame.orientation, p.scale), index: p.partIndex, scale: p.scale ?? null });
    }
    return rec;
  };
  const lib: ServerObjectLib = {
    setupOf: () => setup,
    objectFor: (id) => build(id, resolveSetupParts(setup)),
    objectForParts: (id, _key) => build(id, resolveSetupParts(setup)),
  };
  const so = new ServerObjects(r.w.dyn!, lib);
  return { r, so };
}

function creature(guid: number, flags = 0, itemType: number = ItemType.Creature): FeedObject {
  const mesh = new THREE.Group();
  mesh.name = `server_${guid.toString(16)}`;
  for (let i = 0; i < 2; i++) { const p = new THREE.Group(); p.name = `part_${i}`; p.add(new THREE.Mesh()); mesh.add(p); }
  mesh.position.set(100, 1, 100);
  return {
    guid, setupId: TINY_SETUP, itemType, objectDescFlags: flags, mesh, record: recordFromRoot(mesh), basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], wielderId: 0,
    placement: undefined, translucency: 0, physics: undefined,
  } as unknown as FeedObject;
}

function listedRows(r: Rig): number[] {
  const out: number[] = [];
  r.w.casters.begin(0);
  for (let i = r.w.casters.next(); i >= 0; i = r.w.casters.next()) out.push(i);
  return out;
}

function feedOf(objs: FeedObject[]) {
  const w = world();
  const map = new Map<number, FeedObject>(objs.map((o) => [o.guid, o]));
  const errors: string[] = [];
  const feed = new Acgl2ObjectFeed({ objects: () => map, frames: () => null }, (where, err) => { errors.push(`${where}: ${String(err)}`); });
  feed.attach(w.so, null);
  let n = 0;
  return { ...w, feed, map, errors, run: (): void => feed.update(++n, KNOBS()) };
}

describe('the feed marks characters for the shadow caster rule', () => {
  it('a creature whose parts are all under 0.5 m is listed in world.casters (both parts, near cascade)', () => {
    const t = feedOf([creature(1)]);
    t.run();
    expect(t.errors).toEqual([]);
    expect(t.feed.counts.held).toBe(1);
    expect(listedRows(t.r).length).toBe(2);
  });

  it('a player (the Player description flag) is listed too', () => {
    const t = feedOf([creature(2, ObjectDescriptionFlag.Player)]);
    t.run();
    expect(listedRows(t.r).length).toBe(2);
  });

  it('control: an item with the same tiny parts is NOT listed (the size rule still applies to non-characters)', () => {
    const t = feedOf([creature(3, 0, ItemType.Misc)]);
    t.run();
    expect(t.feed.counts.held).toBe(1); // it IS drawn by acgl2 ...
    expect(listedRows(t.r)).toEqual([]); // ... and casts nothing
  });

  it('the mark is applied again when the object is rebuilt (a changed setup tears it down; addObject resets the mark)', () => {
    const o = creature(4);
    const t = feedOf([o]);
    t.run();
    expect(listedRows(t.r).length).toBe(2);
    (o as { placement: number | undefined }).placement = 3; // a changed placement rebuilds the layer object
    t.run();
    expect(t.feed.counts.creates).toBe(2);
    expect(listedRows(t.r).length).toBe(2);
  });

  it('a kind change without a rebuild re-marks: creature -> item drops the casters, item -> creature brings them back', () => {
    const o = creature(5);
    const t = feedOf([o]);
    t.run();
    expect(listedRows(t.r).length).toBe(2);
    (o as { itemType: number }).itemType = ItemType.Misc;
    t.run();
    expect(t.feed.counts.creates).toBe(1);
    expect(listedRows(t.r)).toEqual([]);
    (o as { itemType: number }).itemType = ItemType.Creature;
    t.run();
    expect(t.feed.counts.creates).toBe(1);
    expect(listedRows(t.r).length).toBe(2);
  });

  it('the layer answers false for a handle that is not live, and true once for a live one', () => {
    const t = feedOf([creature(6)]);
    t.run();
    const h = t.feed.handleOf(6);
    expect(t.so.setObjectCharacter(h, true)).toBe(true);
    expect(t.so.setObjectCharacter(h + 1000003, true)).toBe(false);
    t.so.remove(h);
    expect(t.so.setObjectCharacter(h, true)).toBe(false);
  });
});
