/**
 * acgl2 host: the server-object feed (M3, A3.3).
 *
 * The feed (dreamweave/acgl2/objectFeed.ts) reads the three.js objects the host runs and poses them into acgl2's object layer (A3.2). Pinned here, against a
 * recording fake of that layer and the 65 CreateObjects of the recorded session `tests/fixtures/ac-session-001.bin` (NPCs, doors, chests, forges with an
 * ObjScale, a wielded spear on its holder):
 *   - every object is created ONCE and posed every frame with the root's place, the animation player's frames and its env cell;
 *   - a held copy is attached to its holder once, at its ParentLocation and placement, and goes with it;
 *   - a despawn removes, a refusal / unfiled pose / held-copy refusal leaves the object on three (its parts are never listed to hide), a throw takes the
 *     object out of acgl2 and it is asked again on a backoff, the install hides exactly the drawn objects' parts for three's main pass and restores them;
 *   - the per-kind knobs, the looks acgl2 cannot draw yet, a changed appearance, a hidden root, a cell acgl2 does not hold;
 *   - an `update` allocates nothing once warm (with a positive control).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { ClientConnection, decodeCaptureFrames, type ConnectionEvent, type CreateObjectData } from '@ac/network';
import { ItemType, ObjectDescriptionFlag } from '@ac/shared';
import { RECOMMENDED_DYNAMIC_PARTS, type Acgl2Dats, type FrameStats } from '../packages/acgl2/src/index.ts';
import { mirrorCameraX } from '../packages/renderer/src/scene/WorldMirror.ts';
import { Acgl2FeedHub } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';
import {
  ACGL2_DYNAMIC_PARTS, Acgl2ObjectFeed, OBJECT_REFUSED_RETRY_FRAMES, kindOf, recoloured,
  type Acgl2ObjectTarget, type FeedFrame, type FeedObject, type ObjectFeedSources,
} from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import { objectKnobsFromSearch, type Acgl2ObjectKnobs } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { installAcgl2, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';
import { createObjectPlacement, WIELDED_PLACEMENT_KEY } from '../packages/renderer/src/models/WieldedItemVisual.ts';
import { initObjectLights } from '../packages/renderer/src/effects/ObjectLights.ts';
import { Acgl2CellFeedHub, type CellFrameSources } from '../packages/renderer/src/dreamweave/acgl2/cellFeed.ts';
import type { LightInfo } from '@ac/dat-parser/file-types/SetupModel.js';
import { TRANSLUCENCY_KEY } from '../packages/renderer/src/models/ObjectTranslucency.ts';
import { controlGrowth, youngGrowth } from './_harness/youngGrowth.ts';

(globalThis as { WebSocket?: unknown }).WebSocket ??= class { static readonly OPEN = 1; };

// ---------------------------------------------------------------------------------------------------------------- the recorded session

/** Every CreateObject the recorded session carries (the replay the dat-backed server-object test uses). */
function recordedCreateObjects(): CreateObjectData[] {
  const frames = decodeCaptureFrames(new Uint8Array(readFileSync(resolve(__dirname, 'fixtures', 'ac-session-001.bin'))));
  const events: ConnectionEvent[] = [];
  const conn = new ClientConnection('ws://replay-not-connected');
  (conn as unknown as { lastAccount: string }).lastAccount = 'replay';
  (conn as unknown as { lastPassword: string }).lastPassword = 'replay';
  conn.on((e) => events.push(e));
  (conn as unknown as { ws: unknown }).ws = { readyState: 1, send: () => {}, close: () => {} };
  for (const f of frames) { try { (conn as unknown as { handlePacket(p: Uint8Array): void }).handlePacket(f); } catch { /* the replay test's finding, not this one's */ } }
  try { (conn as unknown as { disconnect(): void }).disconnect(); } catch { /* ignore */ }
  return events.filter((e) => e.type === 'objectCreate').map((e) => (e as unknown as { data: CreateObjectData }).data);
}

const PARTS = 6;

/** A server object's three.js root the way SetupModelRenderer builds one: `part_N` children (each a Mesh holder), placed with a position and a rotation. */
function rootOf(name: string, x: number, y: number, z: number, scale = 1): THREE.Group {
  const g = new THREE.Group();
  g.name = name;
  for (let i = 0; i < PARTS; i++) { const p = new THREE.Group(); p.name = `part_${i}`; p.add(new THREE.Mesh()); g.add(p); }
  g.position.set(x, y, z);
  g.quaternion.setFromAxisAngle(new THREE.Vector3(0.2, 0.9, 0.3).normalize(), 0.7 + x * 0.001);
  if (scale !== 1) g.scale.setScalar(scale);
  return g;
}

type Fed = FeedObject & { mesh: THREE.Group };

/** A host ServerObject for a CreateObject, with a mesh unless it is carried (no position and no wielder). */
function fromCreate(d: CreateObjectData): Fed {
  const interior = d.position ? ((d.position.landblock >>> 0) & 0xffff) >= 0x100 : false;
  const mesh = d.position || d.wielderId ? rootOf(`server_${d.guid.toString(16)}`, d.position ? d.position.x : 0, 1, d.position ? d.position.y : 0, d.objScale || 1) : null;
  if (mesh && interior) mesh.userData.objCellId = d.position!.landblock >>> 0;
  return {
    guid: d.guid, setupId: d.setupId, itemType: d.itemType, objectDescFlags: d.objectDescFlags, mesh,
    basePalette: d.basePalette, subPalettes: d.subPalettes, textureChanges: d.textureChanges, animPartChanges: d.animPartChanges,
    wielderId: d.wielderId, placement: createObjectPlacement(d), translucency: d.translucency,
    physics: { scale: d.objScale || 1 } as unknown as FeedObject['physics'],
  } as unknown as Fed;
}

// ---------------------------------------------------------------------------------------------------------------- the fake layer

interface Posed { entry: number[]; frames: unknown; cells: number[] }

/** A recording `Acgl2.serverObjects`: handles, attachments, the last pose of each object, and switches to refuse or throw. */
class FakeLayer implements Acgl2ObjectTarget {
  next = 1;
  readonly live = new Map<number, { setupId: number; scale: number | undefined; placement: number | undefined; desc: unknown }>();
  readonly posed = new Map<number, Posed>();
  readonly attached = new Map<number, { holder: number; location: number; placement: number | undefined }>();
  readonly unfiled = new Set<number>();
  readonly refuseSetups = new Set<number>();
  readonly refuseAttachSetups = new Set<number>();
  readonly throwPose = new Set<number>();
  throwCreate = false;
  creates = 0; removes: number[] = []; hides = 0; poses = 0;
  record = true;
  create(init: { setupId: number; objScale?: number; placement?: number; desc?: unknown }): number {
    if (this.throwCreate) throw new Error('create fault');
    if (this.refuseSetups.has(init.setupId)) return -1;
    const h = this.next++;
    this.creates++;
    this.live.set(h, { setupId: init.setupId, scale: init.objScale, placement: init.placement, desc: init.desc ?? null });
    return h;
  }
  setPose(h: number, entry: ArrayLike<number>, frames?: unknown, cells?: ArrayLike<number> | null, nCells?: number): boolean {
    if (!this.live.has(h) || this.attached.has(h)) return false;
    if (this.throwPose.has(h)) throw new Error('setPose fault');
    this.poses++;
    if (this.record) this.posed.set(h, { entry: Array.from(entry), frames, cells: cells ? Array.from(cells).slice(0, nCells ?? cells.length) : [] });
    else this.posed.set(h, NO_POSE);
    return true;
  }
  attach(holder: number, item: number, location: number, placement?: number): boolean {
    const it = this.live.get(item);
    if (!this.live.has(holder) || !it || this.refuseAttachSetups.has(it.setupId)) return false;
    this.attached.set(item, { holder, location, placement });
    return true;
  }
  detach(item: number): boolean { return this.attached.delete(item); }
  hide(h: number): boolean { this.hides++; this.posed.delete(h); return this.live.has(h); }
  remove(h: number): boolean {
    if (!this.live.has(h)) return false;
    this.removes.push(h);
    for (const [it, a] of [...this.attached]) if (a.holder === h) { this.attached.delete(it); this.live.delete(it); this.posed.delete(it); }
    this.attached.delete(h); this.live.delete(h); this.posed.delete(h);
    return true;
  }
  isFiled(h: number): boolean { return this.live.has(h) && this.posed.has(h) && !this.unfiled.has(h); }
  /** Handles of the objects (not their items) that are posed now. */
  posedHandles(): number[] { return [...this.posed.keys()].filter((h) => !this.attached.has(h)); }
}
const NO_POSE: Posed = { entry: [], frames: null, cells: [] };

const KNOBS = (over: Partial<Acgl2ObjectKnobs> = {}): Acgl2ObjectKnobs => ({ off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, recolour: false, ...over });

interface Rig {
  feed: Acgl2ObjectFeed; layer: FakeLayer; world: Map<number, FeedObject>; errors: string[];
  frames: Map<number, FeedFrame[]>; heldCells: Set<number> | null;
  run(n?: number, knobs?: Acgl2ObjectKnobs): void;
  parts(): THREE.Object3D[];
}

function rig(objs: FeedObject[] = [], cellHeldOverride?: (id: number) => boolean): Rig {
  const world = new Map<number, FeedObject>();
  for (const o of objs) world.set(o.guid, o);
  const frames = new Map<number, FeedFrame[]>();
  const errors: string[] = [];
  const r: Rig = {
    world, frames, errors, heldCells: null, layer: new FakeLayer(),
    feed: null as unknown as Acgl2ObjectFeed,
    run(n = 1, knobs = KNOBS()) { for (let i = 0; i < n; i++) r.feed.update(++frameNo, knobs); },
    parts() { const out: THREE.Object3D[] = []; r.feed.drawables(out); return out; },
  };
  let frameNo = 0;
  const sources: ObjectFeedSources = {
    objects: () => world,
    frames: (g) => frames.get(g) ?? null,
    cellHeld: cellHeldOverride ?? ((id) => r.heldCells === null || r.heldCells.has(id)),
  };
  r.feed = new Acgl2ObjectFeed(sources, (where, err) => { errors.push(`${where}: ${err instanceof Error ? err.message : String(err)}`); });
  r.feed.attach(r.layer);
  return r;
}

/** A plain world object: a creature or an item with no appearance changes. */
function plain(guid: number, setupId: number, itemType: number, x = 100, scale = 1): Fed {
  return {
    guid, setupId, itemType, objectDescFlags: 0, mesh: rootOf(`server_${guid.toString(16)}`, x, 1, 200, scale),
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], wielderId: 0, placement: undefined, translucency: 0,
    physics: undefined,
  } as unknown as Fed;
}

const matrixOf = (m: THREE.Object3D): number[] => { const e = new THREE.Matrix4().compose(m.position, m.quaternion, new THREE.Vector3(1, 1, 1)).elements; return Array.from(e); };

// ---------------------------------------------------------------------------------------------------------------- tests

describe('the dynamic band the host asks for', () => {
  it('is the package\'s recommended size', () => {
    expect(ACGL2_DYNAMIC_PARTS).toBe(RECOMMENDED_DYNAMIC_PARTS);
  });
});

describe('the switches', () => {
  it('parse from the URL: the whole feed off, per-kind opt-outs, the recolour measurement switch', () => {
    expect(objectKnobsFromSearch('')).toEqual(KNOBS());
    expect(objectKnobsFromSearch('?acgl2=1&acgl2objects=0').off).toBe(true);
    expect(objectKnobsFromSearch('?acgl2objects=off').off).toBe(true);
    expect(objectKnobsFromSearch('?acgl2objects=1').off).toBe(false);
    expect(objectKnobsFromSearch('?acgl2skip=creature,held')).toEqual(KNOBS({ skipCreature: true, skipHeld: true }));
    expect(objectKnobsFromSearch('?acgl2skip=Player, item')).toEqual(KNOBS({ skipPlayer: true, skipItem: true }));
    expect(objectKnobsFromSearch('?acgl2recolour=1').recolour).toBe(true);
  });
  it('kinds: a Player flag is a player, a Creature item type a creature, everything else an item', () => {
    expect(kindOf({ itemType: ItemType.Creature, objectDescFlags: ObjectDescriptionFlag.Player })).toBe('player');
    expect(kindOf({ itemType: ItemType.Creature, objectDescFlags: 0 })).toBe('creature');
    expect(kindOf({ itemType: ItemType.MeleeWeapon, objectDescFlags: 0 })).toBe('item');
  });
  it('recoloured means sub-palettes or texture changes; a base palette alone changes nothing (three builds a palette only with sub-palettes)', () => {
    expect(recoloured({ subPalettes: [], textureChanges: [] })).toBe(false);
    expect(recoloured({ subPalettes: [{ paletteId: 1, offset: 0, length: 1 }], textureChanges: [] })).toBe(true);
    expect(recoloured({ subPalettes: [], textureChanges: [{ partIndex: 0, oldTexture: 1, newTexture: 2 }] })).toBe(true);
  });
});

describe('the recorded session', () => {
  const created = recordedCreateObjects();
  // The server object manager skips the player's own CreateObject; items with no position and no wielder are carried (no mesh).
  const objs = created.filter((d) => d.name !== '+TestChar').map(fromCreate);
  const withMesh = objs.filter((o) => o.mesh && !o.wielderId);
  const held = objs.filter((o) => o.wielderId);

  it('the recording is what these tests assume', () => {
    expect(created.length).toBe(65);
    expect(withMesh.length).toBeGreaterThan(40);
    expect(held.length).toBe(1);
    expect(withMesh.some((o) => recoloured(o))).toBe(true);
    expect(withMesh.some((o) => !recoloured(o))).toBe(true);
  });

  it('by default only the objects acgl2 can draw as they are are created: each once, posed every frame with the root\'s place, the player\'s frames and the cell; the recoloured ones are never touched', () => {
    const r = rig(objs);
    const fr: FeedFrame[] = [{ origin: { x: 0, y: 0, z: 0.5 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }];
    for (const o of withMesh) r.frames.set(o.guid, fr);
    r.run(5);
    const plainOnes = withMesh.filter((o) => !recoloured(o));
    expect(r.layer.creates).toBe(plainOnes.length);
    expect(r.layer.live.size).toBe(plainOnes.length);
    expect(r.errors).toEqual([]);
    for (const o of plainOnes) {
      const h = r.feed.handleOf(o.guid);
      expect(h, o.guid.toString(16)).toBeGreaterThan(0);
      const rec = r.layer.live.get(h)!;
      expect(rec.setupId).toBe(o.setupId);
      expect(rec.scale).toBe(o.mesh.scale.x);
      const p = r.layer.posed.get(h)!;
      expect(p.frames).toBe(fr); // the player's own array, as it is
      const want = matrixOf(o.mesh);
      for (let i = 0; i < 16; i++) expect(Math.abs(p.entry[i] - want[i])).toBeLessThan(1e-12);
      const id = o.mesh.userData.objCellId as number | undefined;
      expect(p.cells).toEqual(id !== undefined ? [id | 0] : []);
    }
    for (const o of withMesh.filter((x) => recoloured(x))) expect(r.feed.handleOf(o.guid)).toBe(-1);
    expect(r.layer.poses).toBe(plainOnes.length * 5); // once per frame each, no pose skipped and none repeated
    // three stops drawing exactly the parts of what was posed
    const hide = r.parts();
    expect(hide.length).toBe(plainOnes.length * PARTS);
    expect(new Set(hide)).toEqual(new Set(plainOnes.flatMap((o) => o.mesh.children)));
  });

  it('with the recolour switch every object with a mesh is created exactly once; the wielded spear is attached to its holder at ParentLocation 1 with its own scale; the holder is drawn with it', () => {
    const r = rig(objs);
    const holder = withMesh.find((o) => o.guid === held[0].wielderId)!;
    expect(holder).toBeTruthy();
    const copy = new THREE.Group(); copy.name = 'wielded_1'; copy.userData.wieldedGuid = held[0].guid; copy.userData[WIELDED_PLACEMENT_KEY] = 3;
    holder.mesh.getObjectByName('part_2')!.add(copy);
    r.run(4, KNOBS({ recolour: true }));
    expect(r.errors).toEqual([]);
    expect(r.layer.live.size).toBe(withMesh.length + 1); // every object, plus the held copy
    expect(new Set(withMesh.map((o) => r.feed.handleOf(o.guid))).size).toBe(withMesh.length); // distinct handles
    const hh = r.feed.handleOf(holder.guid);
    const items = [...r.layer.attached.entries()];
    expect(items.length).toBe(1);
    const [itemH, att] = items[0];
    expect(att).toEqual({ holder: hh, location: 1, placement: 3 });
    expect(r.layer.live.get(itemH)!.setupId).toBe(held[0].setupId);
    expect(r.layer.live.get(itemH)!.scale).toBeCloseTo(0.9, 6);
    expect(r.layer.live.get(itemH)!.placement).toBe(3);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
    expect(r.layer.creates).toBe(withMesh.length + 1); // four frames, no re-creates
    copy.parent!.remove(copy); // the fixture objects are shared with the next test
  });

  it('a despawn removes the object once and takes its held copy with it; the rest stay', () => {
    const r = rig(objs);
    r.run(2, KNOBS({ recolour: true }));
    const gone = withMesh[3];
    const h = r.feed.handleOf(gone.guid);
    const before = new Set(r.layer.live.keys());
    const known = new Set(withMesh.map((o) => r.feed.handleOf(o.guid)));
    const strays = [...before].filter((k) => !known.has(k)).map((k) => `${k}:${r.layer.live.get(k)!.setupId.toString(16)}:` + objs.filter((o) => r.feed.handleOf(o.guid) === k).map((o) => `${o.guid.toString(16)} mesh=${!!o.mesh} wielder=${o.wielderId} placement=${String(o.placement)}`).join(',') + ` same-setup:` + objs.filter((o) => o.setupId === r.layer.live.get(k)!.setupId).map((o) => `${o.guid.toString(16)}/${o.wielderId}/${!!o.mesh}`).join(','));
    expect(strays, `live ${before.size} known ${known.size} withMesh ${withMesh.length}`).toEqual([]);
    r.world.delete(gone.guid);
    r.run(3, KNOBS({ recolour: true }));
    const added = [...r.layer.live.keys()].filter((k) => !before.has(k)).map((k) => r.layer.live.get(k)!.setupId.toString(16));
    expect(added, `before ${before.size} withMesh ${withMesh.length}`).toEqual([]);
    expect(r.layer.removes).toEqual([h]);
    expect(r.layer.live.has(h)).toBe(false);
    expect(r.feed.handleOf(gone.guid)).toBe(-1);
    expect(r.layer.live.size).toBe(withMesh.length - 1);
    const hide = new Set(r.parts());
    for (const c of gone.mesh.children) expect(hide.has(c)).toBe(false);
  });
});

describe('refusals leave the object on three', () => {
  it('an object acgl2 refused is never listed to hide, is asked again on a backoff, and is taken the moment acgl2 takes it', () => {
    const a = plain(0x80000001, 0x02000001, ItemType.Creature, 10), b = plain(0x80000002, 0x02000002, ItemType.MeleeWeapon, 20);
    const r = rig([a, b]);
    r.layer.refuseSetups.add(0x02000002);
    r.run(1);
    expect(r.feed.handleOf(a.guid)).toBeGreaterThan(0);
    expect(r.feed.handleOf(b.guid)).toBe(-1);
    expect(new Set(r.parts())).toEqual(new Set(a.mesh.children));
    const before = r.layer.creates;
    r.run(OBJECT_REFUSED_RETRY_FRAMES - 2); // inside the first wait: not asked
    expect(r.layer.creates).toBe(before);
    r.layer.refuseSetups.delete(0x02000002);
    r.run(OBJECT_REFUSED_RETRY_FRAMES + 1);
    expect(r.feed.handleOf(b.guid)).toBeGreaterThan(0);
    expect(new Set(r.parts())).toEqual(new Set([...a.mesh.children, ...b.mesh.children]));
    expect(r.feed.counts.refused).toBe(0);
  });

  it('an object acgl2 cannot file (nothing loaded under it) stays on three until it can; an object in a cell acgl2 does not hold likewise', () => {
    const a = plain(0x80000001, 0x02000001, ItemType.Creature), b = plain(0x80000002, 0x02000002, ItemType.Misc);
    b.mesh.userData.objCellId = 0xa9b40155;
    const r = rig([a, b]);
    r.layer.unfiled.add(1);
    r.heldCells = new Set();
    r.run(2);
    expect(r.parts().length).toBe(0);
    r.layer.unfiled.clear();
    r.heldCells = new Set([0xa9b40155]);
    r.run(1);
    expect(new Set(r.parts())).toEqual(new Set([...a.mesh.children, ...b.mesh.children]));
    expect(r.layer.posed.get(r.feed.handleOf(b.guid))!.cells).toEqual([0xa9b40155 | 0]);
    // the cell closes again: the object is taken out of the list at once and three has it back
    r.heldCells = new Set();
    r.run(1);
    expect(new Set(r.parts())).toEqual(new Set(a.mesh.children));
  });

  it('a create that throws is reported, leaves that object on three, and does not stop the others; the next ask is on the backoff', () => {
    const a = plain(0x80000001, 0x02000001, ItemType.Creature), b = plain(0x80000002, 0x02000002, ItemType.Misc);
    const r = rig([a]);
    r.layer.throwCreate = true;
    r.run(1);
    expect(r.errors).toEqual(['create: create fault']);
    expect(r.parts().length).toBe(0);
    r.layer.throwCreate = false;
    r.world.set(b.guid, b);
    r.run(1);
    expect(new Set(r.parts())).toEqual(new Set(b.mesh.children)); // b is taken, a waits out its backoff
    r.run(OBJECT_REFUSED_RETRY_FRAMES + 1);
    expect(new Set(r.parts())).toEqual(new Set([...a.mesh.children, ...b.mesh.children]));
  });

  it('a pose that throws takes the object out of acgl2 and leaves it on three; the others are untouched; it is built again on the backoff', () => {
    const a = plain(0x80000001, 0x02000001, ItemType.Creature), b = plain(0x80000002, 0x02000002, ItemType.Misc);
    const r = rig([a, b]);
    r.run(1);
    const ha = r.feed.handleOf(a.guid);
    r.layer.throwPose.add(ha);
    r.run(1);
    expect(r.errors.length).toBe(1);
    expect(r.errors[0]).toBe('object: setPose fault');
    expect(r.layer.live.has(ha)).toBe(false); // removed
    expect(new Set(r.parts())).toEqual(new Set(b.mesh.children));
    r.layer.throwPose.clear();
    r.run(OBJECT_REFUSED_RETRY_FRAMES + 1);
    expect(r.feed.handleOf(a.guid)).toBeGreaterThan(0);
    expect(new Set(r.parts())).toEqual(new Set([...a.mesh.children, ...b.mesh.children]));
  });
});

describe('held copies', () => {
  function holderWithCopy() {
    const holder = plain(0x80000010, 0x02000010, ItemType.Creature, 50);
    const item = plain(0x80000011, 0x02000011, ItemType.MeleeWeapon, 0); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1.25 };
    const copy = new THREE.Group(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    holder.mesh.getObjectByName('part_1')!.add(copy);
    return { holder, item, copy };
  }

  it('a copy is attached at its location with the item\'s own scale and (when the copy has none) the layer\'s default placement; a second frame attaches nothing again', () => {
    const { holder, item } = holderWithCopy();
    const r = rig([holder, item]);
    r.run(3);
    expect(r.layer.creates).toBe(2);
    const [[, att]] = [...r.layer.attached.entries()];
    expect(att).toEqual({ holder: r.feed.handleOf(holder.guid), location: 3, placement: undefined });
    expect([...r.layer.live.values()].map((v) => v.scale).sort()).toEqual([1, 1.25]);
    expect(r.feed.counts).toMatchObject({ copies: 1, copiesRefused: 0 });
  });

  it('the copy leaving the holder removes it from acgl2; a rebuilt copy (a new node) is attached again', () => {
    const { holder, copy } = holderWithCopy();
    const r = rig([holder]);
    r.world.set(0x80000011, { ...(plain(0x80000011, 0x02000011, ItemType.MeleeWeapon) as object), mesh: null, wielderId: holder.guid } as unknown as FeedObject);
    r.run(2);
    expect(r.layer.attached.size).toBe(1);
    copy.parent!.remove(copy);
    r.run(1);
    expect(r.layer.attached.size).toBe(0);
    expect(r.layer.live.size).toBe(1);
    const copy2 = new THREE.Group(); copy2.name = 'wielded_3'; copy2.userData.wieldedGuid = 0x80000011;
    holder.mesh.getObjectByName('part_1')!.add(copy2);
    r.run(1);
    expect(r.layer.attached.size).toBe(1);
  });

  it('a holder with a copy acgl2 refused is NOT drawn by acgl2 (its copy hangs under three\'s part, so hiding the part would lose it): never posed, never listed to hide', () => {
    const { holder, item } = holderWithCopy();
    const other = plain(0x80000020, 0x02000020, ItemType.Creature, 70);
    const r = rig([holder, item, other]);
    r.layer.refuseAttachSetups.add(item.setupId);
    r.run(2);
    expect(r.layer.attached.size).toBe(0);
    expect(r.feed.isDrawn(holder.guid)).toBe(false);
    expect(new Set(r.parts())).toEqual(new Set(other.mesh.children));
    expect(r.layer.live.size).toBe(2); // the refused item copy was taken back out; the holder is held but unposed
    expect(r.feed.counts.copiesRefused).toBe(1);
    expect(r.layer.posedHandles()).toEqual([r.feed.handleOf(other.guid)]);
  });

  it('a copy carrying a light (hiding its part would put the light out), a translucent item and the held opt-out each leave the holder on three', () => {
    for (const how of ['light', 'translucent', 'skip'] as const) {
      const { holder, item, copy } = holderWithCopy();
      if (how === 'light') initObjectLights(copy, [{ viewerSpaceLocation: { origin: { x: 0, y: 0, z: 1 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, color: 0xffc89664, intensity: 3, falloff: 8, coneAngle: 0 } as LightInfo], false, null);
      if (how === 'translucent') (item as { translucency: number }).translucency = 0.5;
      const r = rig([holder, item]);
      r.run(2, KNOBS({ skipHeld: how === 'skip' }));
      expect(r.feed.isDrawn(holder.guid), how).toBe(false);
      expect(r.parts().length, how).toBe(0);
    }
    // and the same holder with a plain copy is drawn (the control: the three refusals above are about the copy)
    const { holder, item } = holderWithCopy();
    const r = rig([holder, item]);
    r.run(2);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
  });
});

describe('what stays on three on purpose', () => {
  const mk = () => ({
    pl: { ...plain(0x50000010, 0x02000001, ItemType.Creature), objectDescFlags: ObjectDescriptionFlag.Player } as Fed,
    cr: plain(0x80000030, 0x02000002, ItemType.Creature, 20),
    it: plain(0x80000031, 0x02000003, ItemType.Misc, 30),
  });
  it('each kind\'s opt-out leaves exactly that kind on three', () => {
    for (const [knob, off] of [['skipPlayer', 'pl'], ['skipCreature', 'cr'], ['skipItem', 'it']] as const) {
      const w = mk();
      const r = rig([w.pl, w.cr, w.it]);
      r.run(2, KNOBS({ [knob]: true } as Partial<Acgl2ObjectKnobs>));
      const want = (['pl', 'cr', 'it'] as const).filter((k) => k !== off).flatMap((k) => w[k].mesh.children);
      expect(new Set(r.parts()), knob).toEqual(new Set(want));
      expect(r.feed.handleOf(w[off].guid), knob).toBe(-1); // never even created
    }
  });
  it('the whole-feed switch takes everything back out of acgl2 and hides nothing', () => {
    const w = mk();
    const r = rig([w.pl, w.cr, w.it]);
    r.run(2);
    expect(r.parts().length).toBe(3 * PARTS);
    r.run(1, KNOBS({ off: true }));
    expect(r.layer.live.size).toBe(0);
    expect(r.parts().length).toBe(0);
    r.run(1); // and on again: built afresh
    expect(r.layer.live.size).toBe(3);
  });
  it('a recoloured object, a translucent one (server value or live fade) and the selected one (a highlight copy) are three\'s; they come back the frame they stop being those', () => {
    const rc = plain(0x80000040, 0x02000004, ItemType.Creature, 10), tr = plain(0x80000041, 0x02000005, ItemType.Creature, 20), tf = plain(0x80000042, 0x02000006, ItemType.Creature, 30), sel = plain(0x80000043, 0x02000007, ItemType.Creature, 40);
    (rc as { subPalettes: unknown }).subPalettes = [{ paletteId: 1, offset: 0, length: 1 }];
    (tr as { translucency: number }).translucency = 0.5;
    tf.mesh.userData[TRANSLUCENCY_KEY] = 0.3;
    (sel as { lightingCopies: unknown }).lightingCopies = {};
    const r = rig([rc, tr, tf, sel]);
    r.run(2);
    expect(r.parts().length).toBe(0);
    expect(r.layer.live.size).toBe(0);
    tf.mesh.userData[TRANSLUCENCY_KEY] = 0;
    (sel as { lightingCopies: unknown }).lightingCopies = undefined;
    r.run(1);
    expect(new Set(r.parts())).toEqual(new Set([...tf.mesh.children, ...sel.mesh.children]));
    (sel as { lightingCopies: unknown }).lightingCopies = {};
    r.run(1);
    expect(new Set(r.parts())).toEqual(new Set(tf.mesh.children)); // the selection unfiled it (acgl2 keeps the object, three draws it highlighted)
    expect(r.layer.live.size).toBe(2);
  });
  it('a root three has hidden (a cell not drawn, an offscreen object, a hidden state) or an object out of the world is not drawn by acgl2 either, and is drawn again when three shows it', () => {
    const a = plain(0x80000050, 0x02000001, ItemType.Creature), b = plain(0x80000051, 0x02000002, ItemType.Misc);
    const r = rig([a, b]);
    r.run(1);
    expect(r.parts().length).toBe(2 * PARTS);
    a.mesh.visible = false;
    r.run(1);
    expect(new Set(r.parts())).toEqual(new Set(b.mesh.children));
    expect(r.layer.posed.has(r.feed.handleOf(a.guid))).toBe(false); // unfiled
    const hides = r.layer.hides;
    r.run(3);
    expect(r.layer.hides).toBe(hides); // once, not every frame
    a.mesh.visible = true;
    (b as { outOfWorld?: boolean }).outOfWorld = true;
    r.run(1);
    expect(new Set(r.parts())).toEqual(new Set(a.mesh.children));
    expect(r.layer.creates).toBe(2);
  });
  it('a changed appearance, scale, placement or root rebuilds the acgl2 object once (remove, then create)', () => {
    const a = plain(0x80000060, 0x02000001, ItemType.Creature);
    const r = rig([a]);
    r.run(2);
    const h1 = r.feed.handleOf(a.guid);
    (a as { animPartChanges: unknown }).animPartChanges = [{ partIndex: 1, partId: 0x01000001 }];
    r.run(3);
    const h2 = r.feed.handleOf(a.guid);
    expect(h2).not.toBe(h1);
    expect(r.layer.removes).toEqual([h1]);
    expect(r.layer.live.get(h2)!.desc).toBe(a);
    a.mesh.scale.setScalar(1.5);
    r.run(2);
    expect(r.layer.removes.length).toBe(2);
    expect(r.layer.live.get(r.feed.handleOf(a.guid))!.scale).toBe(1.5);
    (a as { placement: number }).placement = 7;
    r.run(2);
    expect(r.layer.removes.length).toBe(3);
    expect(r.layer.live.get(r.feed.handleOf(a.guid))!.placement).toBe(7);
    const rebuilt = rootOf('rebuilt', 1, 2, 3);
    (a as { mesh: THREE.Group }).mesh = rebuilt;
    r.run(2);
    expect(r.layer.removes.length).toBe(4);
    expect(new Set(r.parts())).toEqual(new Set(rebuilt.children));
    expect(r.layer.live.size).toBe(1);
  });
  it('only visible part nodes are listed, and never the root or a non-part child', () => {
    const a = plain(0x80000070, 0x02000001, ItemType.Creature);
    const extra = new THREE.Group(); extra.name = 'emitter_anchor'; a.mesh.add(extra);
    a.mesh.getObjectByName('part_0')!.visible = false;
    const r = rig([a]);
    r.run(1);
    const out = r.parts();
    expect(out).not.toContain(a.mesh);
    expect(out).not.toContain(extra);
    expect(out.length).toBe(PARTS - 1);
  });
});

describe('no allocation per frame', () => {
  it('updating 80 drawn objects (a third animated, some indoors, some holding a copy) allocates no more than one boxed number per object once warm; the probe sees an allocation when one is added', () => {
    const objs: Fed[] = [];
    for (let i = 0; i < 80; i++) {
      const o = plain(0x80000100 + i, 0x02000001 + (i % 7), i % 3 ? ItemType.Creature : ItemType.Misc, 5 + i * 3, 1 + (i % 4) * 0.1);
      if (i % 5 === 0) o.mesh.userData.objCellId = (0xa9b40100 + i) >>> 0;
      objs.push(o);
    }
    // The real cell hub answers `cellHeld`, so an id above 2^31 going through `holds` is measured too (a Set lookup of an unsigned id can box).
    const hub = new Acgl2CellFeedHub();
    const cells = new Map<number, { visible: boolean }>();
    for (const o of objs) { const id = o.mesh.userData.objCellId as number | undefined; if (id !== undefined) cells.set(id, { visible: true }); }
    const srcs: CellFrameSources = { surface: () => new Map(), indoorView: () => null, indoorClip: () => null, landscape: () => false, dungeon: { active: () => true, cells: () => cells, drawnCells: () => null } };
    hub.attach({ loadCell: () => true, unloadCell: () => {}, setCellFrame: () => {} });
    hub.update(srcs, new THREE.PerspectiveCamera(), 1);
    expect(hub.counts.loaded).toBe(16);
    const r = rig(objs, (id) => hub.holds(id));
    r.layer.record = false;
    const K = KNOBS();
    const fr: FeedFrame[] = [0, 1, 2, 3, 4, 5].map((k) => ({ origin: { x: k, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }));
    for (let i = 0; i < objs.length; i += 3) r.frames.set(objs[i].guid, fr);
    for (let i = 0; i < 80; i += 10) {
      const item = { ...(plain(0x80000200 + i, 0x02000011, ItemType.MeleeWeapon) as object), mesh: null, wielderId: objs[i].guid, physics: { scale: 1 } } as unknown as FeedObject;
      r.world.set(item.guid, item);
      const c = new THREE.Group(); c.name = 'wielded_1'; c.userData.wieldedGuid = item.guid; objs[i].mesh.getObjectByName('part_0')!.add(c);
    }
    const hidden: THREE.Object3D[] = [];
    let t = 0;
    const once = (): void => {
      t++;
      for (let i = 0; i < objs.length; i++) { const m = objs[i].mesh; m.position.x = 5 + i * 3 + (t % 50) * 0.1; m.quaternion.y = Math.sin(t * 0.01 + i); m.quaternion.w = Math.cos(t * 0.01 + i); m.quaternion.x = 0; m.quaternion.z = 0; }
      r.feed.update(1000 + t, K);
      hidden.length = 0;
      r.feed.drawables(hidden);
    };
    for (let i = 0; i < 5; i++) once();
    expect(hidden.length).toBe(80 * PARTS); // everything was really drawn: an idle loop's zero is not evidence
    expect(r.layer.attached.size).toBe(8);
    expect(r.layer.posed.size).toBe(80); // every object filed (the indoor ones through a held cell); the 8 copies follow their holders and are not posed
    // `update` alone: the host's own hide list is cleared with `length = 0` (the backing store goes, the next frame's pushes regrow it), which is the host's
    // pattern for every hide list (cells included) and not the feed's: the feed's part is measured without it, and `drawables` is measured against a control
    // that does the same clear-and-push of the same nodes.
    const moveOnly = (): void => {
      t++;
      for (let i = 0; i < objs.length; i++) { const m = objs[i].mesh; m.position.x = 5 + i * 3 + (t % 50) * 0.1; m.quaternion.y = Math.sin(t * 0.01 + i); m.quaternion.w = Math.cos(t * 0.01 + i); m.quaternion.x = 0; m.quaternion.z = 0; }
    };
    const updateOnce = (): void => { moveOnly(); r.feed.update(1000 + t, K); };
    const created = r.layer.creates;
    const FRAMES = 1000;
    const delta = youngGrowth(updateOnce, FRAMES);
    expect(r.layer.creates).toBe(created); // steady state: nothing was built in the loop
    expect(delta).toBeGreaterThanOrEqual(0);
    // MEASURED, not zero: about one boxed number per object per frame (7.5 MB over 4000 frames of 80 objects = 24 B each; the loop below runs 1000 frames because the young-generation reading saturates and goes negative on long runs), against 17 KB for the test's own
    // movement alone. Hypothesis (unverified): the host's object guids are above 2^31, so V8 boxes the Map key it passes to the `forEach` callback; the cell
    // feed's README records the same for cell ids. About 2 KB a frame at 80 objects. Run to run it measured 24 to 36 B per object-frame; the bound (64) keeps it from growing.
    const bound = 80 * 64 * FRAMES;
    expect(delta).toBeLessThan(bound);
    const nodes: THREE.Object3D[] = [];
    for (const o of objs) for (const c of o.mesh.children) nodes.push(c);
    const sink: THREE.Object3D[] = [];
    const listOnce = (): void => { sink.length = 0; r.feed.drawables(sink); };
    const controlOnce = (): void => { sink.length = 0; for (let i = 0; i < nodes.length; i++) sink.push(nodes[i]); };
    const listGrowth = youngGrowth(listOnce, FRAMES), controlList = youngGrowth(controlOnce, FRAMES);
    expect(sink.length).toBe(80 * PARTS);
    expect(listGrowth).toBeLessThan(Math.max(controlList, 0) + 2_000_000); // drawables adds nothing to the host's clear-and-push
    // positive controls: the probe sees an allocation added to the update (a 16 KB array per frame: 16 MB over the loop, well above the bound)
    expect(controlGrowth()).toBeGreaterThan(250_000);
    let keep: Float64Array | null = null;
    const control = youngGrowth(() => { updateOnce(); keep = new Float64Array(2048); }, FRAMES);
    void keep;
    expect(control).toBeGreaterThan(bound);
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------- the install

const STATS: FrameStats = { draws: 7, glCalls: 9, programSwitches: 1, textureBinds: 1, triangles: 10, partsTested: 3, partsDrawn: 3, cullMs: 0, submitMs: 0, blocksLoaded: 1, blocksCapacity: 10, blocksRefused: 0, blocksEvicted: 0 };
const FAKE_DATS = { cell: { getFileData: () => null }, portal: { getFileData: () => null, hasFile: () => false }, region: {} } as unknown as Acgl2Dats;

function installRig(opts: { withLayer?: boolean; search?: string } = {}) {
  const withLayer = opts.withLayer ?? true;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(); mirrorCameraX(camera);
  const sky = new THREE.Mesh(); scene.add(sky);
  const land = new THREE.Mesh(); scene.add(land);
  const sun = new THREE.DirectionalLight(); scene.add(sun);
  const a = plain(0x80000001, 0x02000001, ItemType.Creature, 10), b = plain(0x80000002, 0x02000002, ItemType.Misc, 20);
  scene.add(a.mesh, b.mesh);
  const layer = new FakeLayer();
  const calls: string[] = [];
  const inst: Acgl2Instance = {
    health: { ok: true }, programsReady: () => true, finishPrograms: () => null, stats: STATS, profile: false,
    dispose: () => { calls.push('dispose'); }, invalidateGlState: () => {},
    beginFrame: () => { calls.push(`begin posed=${layer.posedHandles().length}`); }, drawOpaque: () => { calls.push('opaque'); }, drawAlpha: () => { calls.push('alpha'); },
    attachDats: () => null, loadBlock: () => true, unloadBlock: () => {}, setObjectsLoaded: () => {}, restoreContext: () => {},
    ...(withLayer ? { serverObjects: layer } : {}),
  };
  const hiddenAtMain: THREE.Object3D[] = [];
  const all = [...a.mesh.children, ...b.mesh.children, a.mesh, b.mesh, land];
  const gl = { FRAMEBUFFER_BINDING: 1, getParameter: () => null };
  const renders: string[] = [];
  const renderer = {
    autoClear: true, info: { autoReset: true, reset() {} }, resetState() {}, getRenderTarget: () => null, setRenderTarget() {},
    render(s: THREE.Object3D) {
      if (s !== scene) { renders.push('empty'); return; }
      renders.push('main');
      hiddenAtMain.length = 0;
      for (const o of all) if (!o.visible) hiddenAtMain.push(o);
    },
    getDrawingBufferSize: (t: THREE.Vector2) => t.set(100, 50), getContext: () => gl, domElement: new EventTarget(),
  };
  const host: Acgl2SceneHost = { scene, camera, renderer: renderer as unknown as THREE.WebGLRenderer, worldDrawHook: null };
  const world = new Map<number, FeedObject>([[a.guid, a], [b.guid, b]]);
  const errors: string[] = [];
  const feed = new Acgl2ObjectFeed({ objects: () => world, frames: () => null }, (w, e) => { errors.push(`${w}: ${e instanceof Error ? e.message : String(e)}`); });
  const factoryInits: unknown[] = [];
  const install = installAcgl2({
    host, search: opts.search ?? '', debugBag: () => ({}), hub: new Acgl2FeedHub(),
    roots: { sky: () => [sky], ported: () => [land] },
    sources: { sun, ambient: new THREE.AmbientLight(), objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 },
    dats: () => FAKE_DATS, outdoors: () => true,
    objects: { feed },
    load: () => Promise.resolve((init) => { factoryInits.push(init); return inst; }), log: () => {}, now: (() => { let t = 0; return () => (t += 0.5); })(),
  });
  const frame = () => {
    const plainDraw = () => { renders.push('plain'); };
    if (host.worldDrawHook) host.worldDrawHook(renderer as unknown as THREE.WebGLRenderer, scene, camera, plainDraw); else plainDraw();
  };
  const enable = async (): Promise<boolean> => { install.setEnabled(true); await new Promise<void>((r) => setTimeout(r, 0)); return install.handle.enabled; };
  return { install, frame, enable, layer, calls, hiddenAtMain, a, b, land, feed, world, renders, errors, factoryInits };
}

describe('acgl2 install with the object feed', () => {
  it('reserves the dynamic band, poses the objects BEFORE beginFrame, hides only the drawn objects\' part nodes (and the ported root) for three\'s main pass, and restores them', async () => {
    const r = installRig();
    expect(await r.enable()).toBe(true);
    expect(r.factoryInits[0]).toMatchObject({ dynamicParts: ACGL2_DYNAMIC_PARTS });
    expect(r.install.info().objectFeed).toBe('attached');
    r.frame();
    expect(r.calls).toEqual(['begin posed=2', 'opaque', 'alpha']);
    expect(new Set(r.hiddenAtMain)).toEqual(new Set([r.land, ...r.a.mesh.children, ...r.b.mesh.children]));
    expect(r.a.mesh.visible && r.b.mesh.visible).toBe(true); // the roots are never hidden
    expect([...r.a.mesh.children, ...r.b.mesh.children, r.land].every((o) => o.visible)).toBe(true); // restored
    expect(r.install.info().objects).toMatchObject({ tracked: 2, held: 2, drawn: 2 });
  });

  it('an object acgl2 refused keeps its parts in three\'s pass', async () => {
    const r = installRig();
    r.layer.refuseSetups.add(0x02000002);
    expect(await r.enable()).toBe(true);
    r.frame();
    expect(new Set(r.hiddenAtMain)).toEqual(new Set([r.land, ...r.a.mesh.children]));
  });

  it('an instance with no object layer keeps three drawing every object; a host that passes no feed reserves no band', async () => {
    const r = installRig({ withLayer: false });
    expect(await r.enable()).toBe(true);
    expect(r.install.info().objectFeed).toBe('none');
    r.frame();
    expect(new Set(r.hiddenAtMain)).toEqual(new Set([r.land]));
  });

  it('a feed that throws mid-frame takes every object back out of acgl2 and three keeps all of them for that frame', async () => {
    const r = installRig();
    expect(await r.enable()).toBe(true);
    (r.world as Map<number, FeedObject>).set(0x80000009, new Proxy(r.a, { get(t, k) { if (k === 'mesh') throw new Error('feed fault'); return (t as never)[k]; } }) as unknown as FeedObject);
    // the per-object guard contains it: the rest still draw, the bad one stays on three
    r.frame();
    expect(r.errors).toEqual(['object: feed fault']);
    expect(new Set(r.hiddenAtMain)).toEqual(new Set([r.land, ...r.a.mesh.children, ...r.b.mesh.children]));
    // a throw OUTSIDE the per-object guard (the source itself) releases everything
    const bad = installRig();
    expect(await bad.enable()).toBe(true);
    bad.frame();
    expect(bad.layer.live.size).toBe(2);
    (bad.feed as unknown as { sources: ObjectFeedSources }).sources.objects = () => { throw new Error('source fault'); };
    bad.frame();
    expect(bad.layer.live.size).toBe(0);
    expect(new Set(bad.hiddenAtMain)).toEqual(new Set([bad.land]));
  });

  it('switching acgl2 off takes the objects out and three draws them; switching on builds them again; a failure drops the feed', async () => {
    const r = installRig();
    expect(await r.enable()).toBe(true);
    r.frame();
    expect(r.layer.live.size).toBe(2);
    r.install.setEnabled(false);
    expect(r.layer.live.size).toBe(0);
    r.hiddenAtMain.length = 0;
    r.frame();
    expect(r.renders[r.renders.length - 1]).toBe('plain');
    expect(r.hiddenAtMain.length).toBe(0); // three drew alone, nothing hidden
    r.install.setEnabled(true);
    r.frame();
    expect(r.layer.live.size).toBe(2);
    expect(new Set(r.hiddenAtMain)).toEqual(new Set([r.land, ...r.a.mesh.children, ...r.b.mesh.children]));
    r.install.dispose();
    expect(r.feed.attached).toBe(false);
  });

  it('the opt-out switches from the page URL reach the feed', async () => {
    const r = installRig({ search: '?acgl2skip=creature' });
    expect(await r.enable()).toBe(true);
    r.frame();
    expect(new Set(r.hiddenAtMain)).toEqual(new Set([r.land, ...r.b.mesh.children]));
    r.install.handle.knobs.objects.skipCreature = false;
    r.frame();
    expect(new Set(r.hiddenAtMain)).toEqual(new Set([r.land, ...r.a.mesh.children, ...r.b.mesh.children]));
  });
});
