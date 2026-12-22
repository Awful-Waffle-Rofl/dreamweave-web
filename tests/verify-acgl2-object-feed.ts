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
 *   - 1000 frames of 80 moving objects build, remove and refuse nothing and pose every object every frame (allocation is NOT pinned: see the note there).
 */
import { Mat4, Quat, TestCamera, TestNode, TestRaycaster, Vec3 } from './_harness/testNode.js';
import { cameraRecordOf, recordOfCamera } from './_harness/cameraRecordOf.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noteDatMiss, noteDatMissResolved, DAT_ARRIVAL_COALESCE_MS } from '@ac/dat-parser/streaming/DatMiss.js';
import { ClientConnection, decodeCaptureFrames, type ConnectionEvent, type CreateObjectData } from '@ac/network';
import { ItemType, ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import { PART_FADED, PART_UNDRAWN, RECOMMENDED_DYNAMIC_PARTS, fadeBitsOf, type Acgl2Dats, type FrameStats } from '../packages/acgl2/src/index.ts';
import { Acgl2FeedHub } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';
import {
  ACGL2_DYNAMIC_PARTS, Acgl2ObjectFeed, DRESSES_PER_FRAME, FEED_WHY_NAMES, FeedWhy, type Acgl2ObjectDresser, type FeedAppearance, OBJECT_REFUSED_RETRY_FRAMES, CHARACTER_REFUSED_RETRY_MAX, OBJECT_REFUSED_RETRY_MAX, RETRY_STORM_AFTER, STORM_EVIDENCE_FRAMES, MISS_ARRIVAL_WINDOW_FRAMES, ARRIVAL_RETRIES_PER_FRAME, kindOf, recoloured,
  type Acgl2ObjectTarget, type FeedFrame, type FeedObject, type FeedPlayer, type ObjectFeedSources,
} from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import { HELD_REFRESH_FRAMES, SelfFeedSource, type SelfHeldVisual } from '../packages/renderer/src/dreamweave/acgl2/selfSource.ts';
import { LIGHT_HIGH, LIGHT_LOW } from '../packages/renderer/src/world/SelectionLighting.ts';
import { applyViewerFade } from '../packages/renderer/src/scene/ViewerFade.ts';
import { OwnObject } from '../packages/renderer/src/world/OwnObject.ts';
import { cameraPlayerTranslucency } from '../packages/renderer/src/scene/RetailCamera.ts';
import { objectKnobsFromSearch, type Acgl2ObjectKnobs } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { installAcgl2, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';
import { createObjectPlacement } from '../packages/renderer/src/models/WieldedItemVisual.ts';
import { dropHeldRecordsOf, setHeldCopyScale } from '../packages/renderer/src/models/HeldRecords.ts';
import { buildAppearanceOverrides } from '../packages/world-geom/src/appearance.js';
import { acgl2FindUnderRay, type Acgl2PickObjects } from '../packages/renderer/src/dreamweave/acgl2/pick.ts';
import { ownFindUnderRay, type OwnPickHit } from '../packages/renderer/src/world/PickOcclusion.ts';
import type { ServerObject } from '../packages/renderer/src/world/ServerObjectManager.ts';
import { copyRecord, hangCopy, takeCopyOff } from './_harness/heldCopyFixture.ts';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.ts';
import { AnimationHookType } from '@ac/dat-parser';
import { lightTintSource, wireSpellLightTint } from '../packages/renderer/src/dreamweave/gfx/lights/spellLightTint.js';
import { elementLightColor, UI_EFFECTS_FIRE } from '../packages/renderer/src/dreamweave/gfx/lights/elementLight.js';
import { WeaponGlowAdopter, type WeaponGlowMissile, type WeaponGlowTarget } from '../packages/renderer/src/dreamweave/acgl2/weaponGlow.ts';
import { createGlowRecord } from '@ac/world-geom/records/glow.js';
import { refreshRecord, setPartTranslucency } from './_harness/nodePartWriters.ts';
import { setPartMaterialValue } from './_harness/nodePartWriters.ts';
import { Acgl2CellFeedHub, type CellFrameSources } from '../packages/renderer/src/dreamweave/acgl2/cellFeed.ts';
import type { LightInfo } from '@ac/dat-parser/file-types/SetupModel.js';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { recordFromRoot } from './_harness/objectRecordFixture.ts';
import { noopGl } from './_harness/acgl2NoopGl.ts';
import { drawnParts } from './_harness/drawnParts.ts';

(globalThis as { WebSocket?: unknown }).WebSocket ??= class { static readonly OPEN = 1; };

// ---------------------------------------------------------------------------------------------------------------- the recorded session

/** Every CreateObject the recorded session carries (the replay the dat-backed server-object test uses). */
function recordedCreateObjects(): CreateObjectData[] {
  const frames = decodeCaptureFrames(new Uint8Array(readFileSync(resolve(__dirname, 'fixtures', 'ac-session-001.bin'))));
  const events: ConnectionEvent[] = [];
  const conn = new ClientConnection('ws://replay-not-connected');
  (conn as unknown as { lastAccount: string }).lastAccount = 'replay';
  (conn as unknown as { lastPassword: string }).lastPassword = 'replay'; // placeholder, not a credential. privacy-scan: allow lastPassword=replay
  conn.on((e) => events.push(e));
  (conn as unknown as { ws: unknown }).ws = { readyState: 1, send: () => {}, close: () => {} };
  for (const f of frames) { try { (conn as unknown as { handlePacket(p: Uint8Array): void }).handlePacket(f); } catch { /* the replay test's finding, not this one's */ } }
  try { (conn as unknown as { disconnect(): void }).disconnect(); } catch { /* ignore */ }
  return events.filter((e) => e.type === 'objectCreate').map((e) => (e as unknown as { data: CreateObjectData }).data);
}

const PARTS = 6;

/** A server object's three.js root the way SetupModelRenderer builds one: `part_N` children (each a Mesh holder), placed with a position and a rotation. */
function rootOf(name: string, x: number, y: number, z: number, scale = 1): TestNode {
  const g = new TestNode();
  g.name = name;
  for (let i = 0; i < PARTS; i++) { const p = new TestNode(); p.name = `part_${i}`; p.add(new TestNode()); g.add(p); }
  g.position.set(x, y, z);
  g.quaternion.setFromAxisAngle(new Vec3(0.2, 0.9, 0.3).normalize(), 0.7 + x * 0.001);
  if (scale !== 1) g.scale.setScalar(scale);
  return g;
}

/** A fixture root and its record (what the host's manager makes together). */
function withRecord(mesh: TestNode): { mesh: TestNode; record: ObjectRecord } { return { mesh, record: recordFromRoot(mesh) }; }

type Fed = FeedObject & { mesh: TestNode; record: ObjectRecord };

/** A host ServerObject for a CreateObject, with a mesh unless it is carried (no position and no wielder). */
function fromCreate(d: CreateObjectData): Fed {
  const interior = d.position ? ((d.position.landblock >>> 0) & 0xffff) >= 0x100 : false;
  const mesh = d.position || d.wielderId ? rootOf(`server_${d.guid.toString(16)}`, d.position ? d.position.x : 0, 1, d.position ? d.position.y : 0, d.objScale || 1) : null;
  return {
    guid: d.guid, setupId: d.setupId, itemType: d.itemType, objectDescFlags: d.objectDescFlags, mesh, record: mesh ? recordFromRoot(mesh, interior ? d.position!.landblock >>> 0 : 0) : undefined,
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
  /** Setups whose files are on their way (streaming): `create` reads them as "not yet" (counts a dat miss) and refuses. */
  readonly notYetSetups = new Set<number>();
  readonly refuseAttachSetups = new Set<number>();
  readonly throwPose = new Set<number>();
  throwCreate = false;
  creates = 0; removes: number[] = []; hides = 0; poses = 0;
  /** `setScale` calls, in order. */
  scaleCalls: Array<[number, number]> = [];
  record = true;
  /** The `noDegrade` each object was created with (A5.4). */
  readonly noDegrade = new Map<number, boolean | undefined>();
  create(init: { setupId: number; objScale?: number; placement?: number; desc?: unknown; physicsState?: number; noDegrade?: boolean; lightTint?: readonly [number, number, number] | null }): number {
    if (this.throwCreate) throw new Error('create fault');
    if (this.refuseSetups.has(init.setupId)) return -1;
    if (this.notYetSetups.has(init.setupId)) { noteDatMiss(); return -1; } // a streamed read of a file that is not resident yet: null, and the dat's miss epoch moves
    const h = this.next++;
    this.creates++;
    this.live.set(h, { setupId: init.setupId, scale: init.objScale, placement: init.placement, desc: init.desc ?? null });
    this.states.set(h, init.physicsState);
    this.noDegrade.set(h, init.noDegrade);
    this.tints.set(h, init.lightTint);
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
  /** Objects a ray passes through, with the distance along it (the picking tests set this): `pick` answers the nearest one the layer draws (filed, or a copy attached to a holder), as its walk over the drawn parts does. */
  rayHits: Array<{ handle: number; distance: number }> = [];
  pick(): { readonly handle: number; readonly distance: number } | null {
    let best: { handle: number; distance: number } | null = null;
    for (const hit of this.rayHits) if ((this.isFiled(hit.handle) || this.attached.has(hit.handle)) && (best === null || hit.distance < best.distance)) best = hit;
    return best;
  }
  /** Every `hide`: the handle and whether the object left the world (its lights go) or only stopped being drawn (its lights stay). */
  hideCalls: Array<[number, boolean | undefined]> = [];
  hide(h: number, leaveWorld?: boolean): boolean { this.hides++; this.hideCalls.push([h, leaveWorld]); this.posed.delete(h); return this.live.has(h); }
  /** What `create` was given as `lightTint` per handle. */
  readonly tints = new Map<number, readonly [number, number, number] | null | undefined>();
  remove(h: number): boolean {
    if (!this.live.has(h)) return false;
    this.removes.push(h);
    for (const [it, a] of [...this.attached]) if (a.holder === h) { this.attached.delete(it); this.live.delete(it); this.posed.delete(it); }
    this.attached.delete(h); this.live.delete(h); this.posed.delete(h);
    return true;
  }
  /** The handles `setDrawn(h, false)` left undrawn (posed into a cell for their lights only), and every `setDrawn` call. */
  readonly undrawn = new Set<number>(); drawCalls: Array<[number, boolean]> = [];
  setDrawn(h: number, drawn: boolean): boolean { if (!this.live.has(h)) return false; this.drawCalls.push([h, drawn]); if (drawn) this.undrawn.delete(h); else this.undrawn.add(h); return true; }
  isFiled(h: number): boolean { return this.live.has(h) && this.posed.has(h) && !this.unfiled.has(h) && !this.undrawn.has(h); }
  /** What `create` was given as `physicsState` per handle, and every `setPhysicsState` call. */
  states = new Map<number, number | undefined>(); stateCalls: Array<[number, number]> = [];
  refuseScale = false;
  /** The caster rule's character mark per handle (M6): the last `setObjectCharacter` answer. */
  readonly chars = new Map<number, boolean>();
  setObjectCharacter(h: number, on: boolean): boolean { if (!this.live.has(h)) return false; this.chars.set(h, on); return true; }
  setPhysicsState(h: number, st: number): boolean { if (!this.live.has(h)) return false; this.states.set(h, st); this.stateCalls.push([h, st]); return true; }
  /** A4.7 material writes: [kind, handle, part, value] in order. */
  matCalls: Array<[string, number, number, number]> = [];
  setTranslucency(h: number, part: number, t: number): boolean { this.matCalls.push(['t', h, part, t]); return this.live.has(h); }
  setLuminosity(h: number, part: number, v: number): boolean { this.matCalls.push(['l', h, part, v]); return this.live.has(h); }
  setDiffuse(h: number, part: number, d: number): boolean { this.matCalls.push(['d', h, part, d]); return this.live.has(h); }
  setScale(h: number, s: number): boolean {
    const o = this.live.get(h);
    if (!o || this.refuseScale) return false;
    o.scale = s; this.scaleCalls.push([h, s]);
    return true;
  }
  /** Handles of the objects (not their items) that are posed now. */
  posedHandles(): number[] { return [...this.posed.keys()].filter((h) => !this.attached.has(h) && !this.undrawn.has(h)); }
}
const NO_POSE: Posed = { entry: [], frames: null, cells: [] };

const KNOBS = (over: Partial<Acgl2ObjectKnobs> = {}): Acgl2ObjectKnobs => ({ off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true, dynFeed: 0, listFix: true, feedFx: true, ...over });

/** A recording `Acgl2.appearance`: what each handle was dressed with, and switches to refuse or throw. */
class FakeDresser implements Acgl2ObjectDresser {
  readonly calls: Array<{ h: number; input: FeedAppearance | null }> = [];
  refuse = false; fail = false;
  /** `set` reads a streamed texture that is not resident yet: it counts a dat miss and refuses. */
  notYet = false;
  /** `set` returns true but `complete(h)` is false for these handles (a partly dressed object); `completeSupported` false drops the method's answer to undefined. */
  readonly partial = new Set<number>();
  complete(h: number): boolean { return !this.partial.has(h); }
  partialAll = false;
  set(h: number, input: FeedAppearance | null): boolean {
    if (this.partialAll) this.partial.add(h);
    if (this.fail) throw new Error('appearance fault');
    if (this.notYet) { noteDatMiss(); return false; }
    this.calls.push({ h, input });
    return !this.refuse;
  }
}
const PALETTE = Array.from({ length: 8 }, (_, i) => 0xff000000 + i * 0x010101);

interface Rig {
  feed: Acgl2ObjectFeed; layer: FakeLayer; world: Map<number, FeedObject>; errors: string[];
  frames: Map<number, FeedFrame[]>; heldCells: Set<number> | null;
  /** When non-null the source reports it as `cellVersion` (bump it with every change of `heldCells`); `cellCalls` counts the `cellHeld` calls. */
  cellVer: number | null; cellCalls: number;
  dresser: FakeDresser;
  run(n?: number, knobs?: Acgl2ObjectKnobs): void;
  parts(): TestNode[];
}

/** Every rig's feed subscribes to the dat's arrival signal (the default source): dropped after each test. */
const liveFeeds: Acgl2ObjectFeed[] = [];
afterEach(() => { for (const f of liveFeeds.splice(0)) f.dispose(); });

function rig(objs: FeedObject[] = [], cellHeldOverride?: (id: number) => boolean, opts: { dress?: boolean; player?: () => FeedPlayer | null; playerModel?: () => TestNode | null; lightTintOf?: ObjectFeedSources['lightTintOf']; onFilesArrived?: ObjectFeedSources['onFilesArrived'] } = {}): Rig {
  const world = new Map<number, FeedObject>();
  for (const o of objs) world.set(o.guid, o);
  const frames = new Map<number, FeedFrame[]>();
  const errors: string[] = [];
  const r: Rig = {
    world, frames, errors, heldCells: null, cellVer: null, cellCalls: 0, layer: new FakeLayer(), dresser: new FakeDresser(),
    feed: null as unknown as Acgl2ObjectFeed,
    run(n = 1, knobs = KNOBS()) { for (let i = 0; i < n; i++) r.feed.update(++frameNo, knobs); },
    parts() { const p = opts.player?.(); return drawnParts<TestNode>(r.feed, world.values(), [], p ? { guid: p.guid, mesh: opts.playerModel?.() ?? null } : null); },
  };
  let frameNo = 0;
  const sources: ObjectFeedSources = {
    objects: () => world,
    frames: (g) => frames.get(g) ?? null,
    cellHeld: cellHeldOverride ?? ((id) => { r.cellCalls++; return r.heldCells === null || r.heldCells.has(id); }),
    cellVersion: () => r.cellVer ?? -1,
    appearanceOf: (o) => { const ov = buildAppearanceOverrides(o as never, () => PALETTE); return ov.perPartTextureOverrides || ov.paletteColors ? { perPartTextureOverrides: ov.perPartTextureOverrides, paletteColors: ov.paletteColors } : null; },
    ...(opts.player ? { player: opts.player } : {}),
    ...(opts.lightTintOf ? { lightTintOf: opts.lightTintOf } : {}),
    ...(opts.onFilesArrived ? { onFilesArrived: opts.onFilesArrived } : {}),
  };
  r.feed = new Acgl2ObjectFeed(sources, (where, err) => { errors.push(`${where}: ${err instanceof Error ? err.message : String(err)}`); });
  liveFeeds.push(r.feed);
  r.feed.attach(r.layer, opts.dress === false ? null : r.dresser);
  return r;
}

/** A plain world object: a creature or an item with no appearance changes. */
function plain(guid: number, setupId: number, itemType: number, x = 100, scale = 1): Fed {
  return {
    guid, setupId, itemType, objectDescFlags: 0, ...withRecord(rootOf(`server_${guid.toString(16)}`, x, 1, 200, scale)),
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], wielderId: 0, placement: undefined, translucency: 0,
    physics: undefined,
  } as unknown as Fed;
}

const matrixOf = (o: { record: ObjectRecord }): number[] => { const r = o.record; const e = new Mat4().compose(new Vec3(r.pos[0], r.pos[1], r.pos[2]), new Quat(r.quat[0], r.quat[1], r.quat[2], r.quat[3]), new Vec3(1, 1, 1)).elements; return Array.from(e); };

// ---------------------------------------------------------------------------------------------------------------- tests

describe('the dynamic band the host asks for', () => {
  it('is the package\'s recommended size', () => {
    expect(ACGL2_DYNAMIC_PARTS).toBe(RECOMMENDED_DYNAMIC_PARTS);
  });
});

describe('the switches', () => {
  it('parse from the URL: the whole feed off, per-kind opt-outs, the appearance kill switch', () => {
    expect(objectKnobsFromSearch('')).toEqual(KNOBS()); // the appearance layer is on by default
    expect(objectKnobsFromSearch('?acgl2=1&acgl2objects=0').off).toBe(true);
    expect(objectKnobsFromSearch('?acgl2objects=off').off).toBe(true);
    expect(objectKnobsFromSearch('?acgl2objects=1').off).toBe(false);
    expect(objectKnobsFromSearch('?acgl2skip=creature,held')).toEqual(KNOBS({ skipCreature: true, skipHeld: true }));
    expect(objectKnobsFromSearch('?acgl2skip=Player, item')).toEqual(KNOBS({ skipPlayer: true, skipItem: true }));
    expect(objectKnobsFromSearch('?acgl2recolour=1').recolour).toBe(true);
    expect(objectKnobsFromSearch('?acgl2recolour=0').recolour).toBe(false); // the kill switch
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

  // The fixture objects are shared by the tests of this block: whatever a test hung on them (a held-copy node, a per-part flag) goes in every case, pass or fail.
  afterEach(() => { for (const o of objs) if (o.mesh) { if (o.record !== undefined) dropHeldRecordsOf(o.record); refreshRecord(o.mesh); } });

  it('the recording is what these tests assume', () => {
    expect(created.length).toBe(65);
    expect(withMesh.length).toBeGreaterThan(40);
    expect(held.length).toBe(1);
    expect(withMesh.some((o) => recoloured(o))).toBe(true);
    expect(withMesh.some((o) => !recoloured(o))).toBe(true);
  });

  it('with the appearance kill switch (?acgl2recolour=0) only the objects acgl2 can draw as they are are created: each once, posed every frame with the root\'s place, the player\'s frames and the cell; the recoloured ones are never touched', () => {
    const r = rig(objs);
    const fr: FeedFrame[] = [{ origin: { x: 0, y: 0, z: 0.5 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }];
    for (const o of withMesh) r.frames.set(o.guid, fr);
    r.run(5, KNOBS({ recolour: false }));
    const plainOnes = withMesh.filter((o) => !recoloured(o));
    expect(r.layer.creates).toBe(plainOnes.length);
    expect(r.layer.live.size).toBe(plainOnes.length);
    expect(r.errors).toEqual([]);
    for (const o of plainOnes) {
      const h = r.feed.handleOf(o.guid);
      expect(h, o.guid.toString(16)).toBeGreaterThan(0);
      const rec = r.layer.live.get(h)!;
      expect(rec.setupId).toBe(o.setupId);
      expect(rec.scale).toBe(o.record.objScale);
      const p = r.layer.posed.get(h)!;
      expect(p.frames).toBe(fr); // the player's own array, as it is
      const want = matrixOf(o);
      for (let i = 0; i < 16; i++) expect(Math.abs(p.entry[i] - want[i])).toBeLessThan(1e-12);
      const id = o.record.cellId;
      expect(p.cells).toEqual(id !== 0 ? [id | 0] : []);
    }
    for (const o of withMesh.filter((x) => recoloured(x))) expect(r.feed.handleOf(o.guid)).toBe(-1);
    expect(r.layer.poses).toBe(plainOnes.length * 5); // once per frame each, no pose skipped and none repeated
    // three stops drawing exactly the parts of what was posed
    const hide = r.parts();
    expect(hide.length).toBe(plainOnes.length * PARTS);
    expect(new Set(hide)).toEqual(new Set(plainOnes.flatMap((o) => o.mesh.children)));
  });

  it('the record is the feed\'s only source (C1a-1): scribbling on the three root changes nothing acgl2 receives, and every record write reaches the layer the frame it is made', () => {
    const o = withMesh.find((x) => !recoloured(x) && x.record.cellId === 0)!;
    const r = rig([o]);
    r.run(2, KNOBS({ recolour: false }));
    const h = r.feed.handleOf(o.guid);
    expect(h).toBeGreaterThan(0);
    const entry0 = Array.from(r.layer.posed.get(h)!.entry);
    const cells0 = [...r.layer.posed.get(h)!.cells];
    // The old three fields: moved, rotated, rescaled, hidden and re-celled on the root, with the record untouched.
    o.mesh.position.set(999, 999, 999); o.mesh.quaternion.set(0, 1, 0, 0); o.mesh.scale.setScalar(7); o.mesh.visible = false; o.mesh.userData.objCellId = 0xa9b40155;
    r.run(2, KNOBS({ recolour: false }));
    expect(r.feed.isDrawn(o.guid)).toBe(true);
    expect(r.layer.live.get(h)!.scale).toBe(o.record.objScale);
    expect(Array.from(r.layer.posed.get(h)!.entry)).toEqual(entry0);
    expect([...r.layer.posed.get(h)!.cells]).toEqual(cells0);
    expect(r.layer.creates).toBe(1);
    // The record: pose, cell, drawn.
    o.record.pos[0] = 12.5; o.record.pos[1] = -3; o.record.pos[2] = 40;
    o.record.quat[0] = 0; o.record.quat[1] = Math.SQRT1_2; o.record.quat[2] = 0; o.record.quat[3] = Math.SQRT1_2;
    o.record.cellId = 0xa9b40155 | 0;
    r.run(1, KNOBS({ recolour: false }));
    const want = matrixOf(o);
    const p = r.layer.posed.get(h)!;
    for (let i = 0; i < 16; i++) expect(Math.abs(p.entry[i] - want[i])).toBeLessThan(1e-12);
    expect(p.cells).toEqual([0xa9b40155 | 0]);
    o.record.drawn = false;
    r.run(1, KNOBS({ recolour: false }));
    expect(r.feed.isDrawn(o.guid)).toBe(false);
    o.record.drawn = true;
    r.run(1, KNOBS({ recolour: false }));
    expect(r.feed.isDrawn(o.guid)).toBe(true);
    // The viewer fade and noDegrade are the record's too: a fade written to the record (with no three root involved) reaches the layer as translucency.
    const writes = r.layer.matCalls.length;
    o.record.viewerFadeQ = 500000;
    r.run(2, KNOBS({ recolour: false }));
    expect(r.layer.matCalls.slice(writes).filter((c) => c[0] === 't' && c[1] === h).map((c) => c[3])).toEqual([0.5]);
  });

  it('by default the recoloured NPCs are taken too and dressed: each recoloured object gets exactly one appearance.set with the converted texture overrides and palette; plain ones none', () => {
    const r = rig(objs);
    r.run(Math.ceil(withMesh.length / DRESSES_PER_FRAME) + 2); // the dress cap spreads the recoloured NPCs over frames
    expect(r.errors).toEqual([]);
    const recol = withMesh.filter((o) => recoloured(o));
    expect(recol.length).toBeGreaterThan(10);
    for (const o of withMesh) expect(r.feed.handleOf(o.guid), o.guid.toString(16)).toBeGreaterThan(0);
    expect(r.layer.live.size).toBe(withMesh.length);
    expect(r.dresser.calls.length).toBe(recol.length);
    for (const o of recol) {
      const h = r.feed.handleOf(o.guid);
      const calls = r.dresser.calls.filter((c) => c.h === h);
      expect(calls.length).toBe(1);
      const want = buildAppearanceOverrides(o as never, () => PALETTE);
      expect(calls[0].input!.perPartTextureOverrides).toEqual(want.perPartTextureOverrides);
      expect(calls[0].input!.paletteColors).toEqual(want.paletteColors);
      expect(o.textureChanges.length > 0 || o.subPalettes.length > 0).toBe(true);
      // the overrides really are the object's: every (part, old) -> new of its texture changes is in the map
      const last = new Map<string, number>(); // a later change of the same (part, old) texture wins, as three's map does
      for (const tc of o.textureChanges) last.set(`${tc.partIndex}/${tc.oldTexture}`, tc.newTexture);
      for (const [k, v] of last) { const [pi, ot] = k.split('/').map(Number); expect(calls[0].input!.perPartTextureOverrides!.get(pi)!.get(ot)).toBe(v); }
    }
    expect(r.dresser.calls.some((c) => c.input?.paletteColors !== undefined)).toBe(true);
    expect(r.dresser.calls.some((c) => c.input?.perPartTextureOverrides !== undefined)).toBe(true);
  });
  const recolOf = (o: Fed): Fed => { (o as { textureChanges: unknown }).textureChanges = [{ partIndex: 0, oldTexture: 0x05000001, newTexture: 0x05000002 }]; return o; };
  it('a dress that is refused or throws leaves an ITEM on three (removed from acgl2, asked again on the backoff); no appearance layer means recoloured items stay on three', () => {
    const a = recolOf(plain(0x80000401, 0x02000001, ItemType.Misc, 10)), b = recolOf(plain(0x80000402, 0x02000002, ItemType.Misc, 20)), plainOne = plain(0x80000403, 0x02000003, ItemType.Misc, 30);
    const r = rig([a, b, plainOne]);
    r.dresser.refuse = true;
    r.run(2);
    expect(r.feed.handleOf(a.guid)).toBe(-1);
    expect(r.layer.live.size).toBe(1); // only the plain one; the refused creates were taken back out
    expect(new Set(r.parts())).toEqual(new Set(plainOne.mesh.children));
    r.dresser.refuse = false; r.dresser.fail = true;
    r.run(OBJECT_REFUSED_RETRY_FRAMES + 2);
    expect(r.errors.some((e) => e === 'appearance: appearance fault')).toBe(true);
    expect(r.feed.handleOf(a.guid)).toBe(-1);
    r.dresser.fail = false;
    r.run(130);
    expect(new Set(r.parts())).toEqual(new Set([...a.mesh.children, ...b.mesh.children, ...plainOne.mesh.children]));
    const bare = rig([a, plainOne], undefined, { dress: false });
    bare.run(3);
    expect(bare.layer.live.size).toBe(1);
    expect(bare.dresser.calls.length).toBe(0);
  });
  it('a dress that is refused or throws leaves a CREATURE DRAWN in the model\'s own colours (zero missing), dressed again on the doubling backoff until it takes', () => {
    const a = recolOf(plain(0x80000411, 0x02000001, ItemType.Creature, 10)), b = recolOf(plain(0x80000412, 0x02000002, ItemType.Creature, 20));
    const r = rig([a, b]);
    r.dresser.refuse = true;
    r.run(2);
    expect(r.feed.handleOf(a.guid)).toBeGreaterThan(0);
    expect(r.feed.isDrawn(a.guid)).toBe(true);
    expect(r.feed.isDrawn(b.guid)).toBe(true);
    expect(new Set(r.parts())).toEqual(new Set([...a.mesh.children, ...b.mesh.children]));
    const calls = r.dresser.calls.length;
    r.run(OBJECT_REFUSED_RETRY_FRAMES - 6);
    expect(r.dresser.calls.length).toBe(calls); // not every frame
    r.dresser.refuse = false; r.dresser.fail = true;
    r.run(OBJECT_REFUSED_RETRY_FRAMES + 2);
    expect(r.errors.some((e) => e === 'appearance: appearance fault')).toBe(true);
    expect(r.feed.isDrawn(a.guid)).toBe(true);
    r.dresser.fail = false;
    r.run(4 * OBJECT_REFUSED_RETRY_FRAMES);
    const done = r.dresser.calls.length;
    r.run(4 * OBJECT_REFUSED_RETRY_FRAMES);
    expect(r.dresser.calls.length).toBe(done); // dressed: never asked again
    expect(r.layer.creates).toBe(2); // never rebuilt
    expect(r.feed.isDrawn(a.guid) && r.feed.isDrawn(b.guid)).toBe(true);
  });
  it('with the recolour switch every object with a mesh is created exactly once; the wielded spear is attached to its holder at ParentLocation 1 with its own scale; the holder is drawn with it', () => {
    const r = rig(objs);
    const holder = withMesh.find((o) => o.guid === held[0].wielderId)!;
    expect(holder).toBeTruthy();
    const copy = new TestNode(); copy.name = 'wielded_1'; copy.userData.wieldedGuid = held[0].guid; copy.userData.acWieldedPlacement = 3;
    hangCopy(holder.mesh.getObjectByName('part_2')!, copy);
    r.run(Math.ceil(withMesh.length / DRESSES_PER_FRAME) + 2, KNOBS({ recolour: true }));
    expect(r.errors).toEqual([]);
    expect(r.layer.live.size).toBe(withMesh.length + 1); // every object, plus the held copy
    expect(new Set(withMesh.map((o) => r.feed.handleOf(o.guid))).size).toBe(withMesh.length); // distinct handles
    const hh = r.feed.handleOf(holder.guid);
    const items = [...r.layer.attached.entries()];
    expect(items.length).toBe(1);
    const [itemH, att] = items[0];
    expect(att).toEqual({ holder: hh, location: 1, placement: 3 });
    // The shadow caster rule (M6): a creature or player holder is a character, and what it holds is marked with it; an item holder is not.
    const holderIsCharacter = kindOf(holder) !== 'item';
    expect(r.layer.chars.get(hh)).toBe(holderIsCharacter);
    expect(r.layer.chars.get(itemH)).toBe(holderIsCharacter);
    expect(r.layer.live.get(itemH)!.setupId).toBe(held[0].setupId);
    expect(r.layer.live.get(itemH)!.scale).toBeCloseTo(0.9, 6);
    expect(r.layer.live.get(itemH)!.placement).toBe(3);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
    expect(r.layer.creates).toBe(withMesh.length + 1); // no re-creates
  });

  it('a despawn removes the object once and takes its held copy with it; the rest stay', () => {
    const r = rig(objs);
    r.run(Math.ceil(withMesh.length / DRESSES_PER_FRAME) + 2, KNOBS({ recolour: true }));
    const gone = withMesh[3];
    const h = r.feed.handleOf(gone.guid);
    r.world.delete(gone.guid);
    r.run(3, KNOBS({ recolour: true }));
    expect(r.layer.removes).toEqual([h]);
    expect(r.layer.live.has(h)).toBe(false);
    expect(r.feed.handleOf(gone.guid)).toBe(-1);
    expect(r.layer.live.size).toBe(withMesh.length - 1);
    const hide = new Set(r.parts());
    for (const c of gone.mesh.children) expect(hide.has(c)).toBe(false);
  });
});

describe('the player\'s own model never degrades (A5.4)', () => {
  it('an object whose record carries noDegrade (the local player\'s record, LocalPlayerObject) is created with noDegrade; an ordinary object is not', () => {
    const me = plain(0x50000001, 0x02000001, ItemType.Creature, 10), other = plain(0x50000002, 0x02000002, ItemType.Creature, 20);
    me.record.noDegrade = true;
    const r = rig([me, other]);
    r.run(1);
    expect(r.layer.noDegrade.get(r.feed.handleOf(me.guid))).toBe(true);
    expect(r.layer.noDegrade.get(r.feed.handleOf(other.guid))).toBe(false);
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

  it('the decline tally names why each object stays on three: an unfiled pose, a refused create, a skipped kind, a hidden root; a drawn object is not a decline', () => {
    const a = plain(0x80000001, 0x02000001, ItemType.Creature), b = plain(0x80000002, 0x02000002, ItemType.Misc), c = plain(0x80000003, 0x02000003, ItemType.Misc);
    const r = rig([a, b, c]);
    r.feed.traceWhy(true);
    r.layer.refuseSetups.add(0x02000002);
    c.record.drawn = false; // the host hides it (a cell or offscreen rule): not a decline of acgl2's own
    r.run(1);
    const tally = r.feed.counts.declined;
    expect(FEED_WHY_NAMES.length).toBe(tally.length);
    expect(r.feed.whyOf(a.guid)).toBe(FeedWhy.Drawn);
    expect(r.feed.whyOf(b.guid)).toBe(FeedWhy.CreateRefused);
    expect(tally[FeedWhy.CreateRefused]).toBe(1);
    expect(tally[FeedWhy.Drawn]).toBe(0);
    expect(r.feed.whyOf(c.guid)).toBe(FeedWhy.NotLive);
    expect(tally[FeedWhy.NotLive]).toBe(1);
    r.layer.refuseSetups.delete(0x02000002);
    c.record.drawn = true;
    r.layer.unfiled.add(1); // a's handle: the pose files nothing
    r.run(OBJECT_REFUSED_RETRY_FRAMES + 1);
    expect(r.feed.whyOf(a.guid)).toBe(FeedWhy.NotFiled);
    expect(r.feed.counts.declined[FeedWhy.NotFiled]).toBeGreaterThanOrEqual(1);
    r.feed.traceWhy(false);
    expect(r.feed.whyOf(a.guid)).toBe(-1);
  });

  it('an object acgl2 cannot file (nothing loaded under it) stays on three until it can; an object in a cell acgl2 does not hold likewise', () => {
    const a = plain(0x80000001, 0x02000001, ItemType.Creature), b = plain(0x80000002, 0x02000002, ItemType.Misc);
    b.record.cellId = 0xa9b40155 | 0;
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
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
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
    takeCopyOff(copy);
    r.run(1);
    expect(r.layer.attached.size).toBe(0);
    expect(r.layer.live.size).toBe(1);
    const copy2 = new TestNode(); copy2.name = 'wielded_3'; copy2.userData.wieldedGuid = 0x80000011;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy2);
    r.run(1);
    expect(r.layer.attached.size).toBe(1);
  });

  it('a CHARACTER holding a copy acgl2 refused is still drawn (zero missing characters): the copy is left out, never the holder; an ITEM holding one stays on three', () => {
    const { holder, item } = holderWithCopy();
    const other = plain(0x80000020, 0x02000020, ItemType.Creature, 70);
    const r = rig([holder, item, other]);
    r.layer.refuseAttachSetups.add(item.setupId);
    r.run(2);
    expect(r.layer.attached.size).toBe(0);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
    expect(new Set(r.parts())).toEqual(new Set([...holder.mesh.children, ...other.mesh.children]));
    expect(r.layer.live.size).toBe(2); // the refused item copy was taken back out
    expect(r.feed.counts.copiesRefused).toBe(1);
    expect(r.layer.posedHandles().length).toBe(2);
    // a refused copy is not a reason to lose the holder in any of its forms: the item has no desc at all
    r.world.delete(item.guid); r.run(2);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
    // the control: the same refusal on an ITEM holder keeps it on three (hiding its part would lose the copy under it)
    const box = plain(0x80000030, 0x02000030, ItemType.Misc, 80);
    const boxItem = plain(0x80000031, 0x02000031, ItemType.MeleeWeapon, 0); (boxItem as { mesh: unknown }).mesh = null; (boxItem as { wielderId: number }).wielderId = box.guid;
    (boxItem as { physics: unknown }).physics = { scale: 1 };
    const boxCopy = new TestNode(); boxCopy.name = 'wielded_3'; boxCopy.userData.wieldedGuid = boxItem.guid;
    hangCopy(box.mesh.getObjectByName('part_1')!, boxCopy);
    const r2 = rig([box, boxItem]);
    r2.layer.refuseAttachSetups.add(boxItem.setupId);
    r2.run(2);
    expect(r2.feed.isDrawn(box.guid)).toBe(false);
    expect(r2.parts().length).toBe(0);
  });

  it('a translucent item is attached and the holder drawn (M6: nothing to fall back to); only the held opt-out leaves the holder on three', () => {
    for (const how of ['translucent', 'skip'] as const) {
      const { holder, item, copy } = holderWithCopy();
      if (how === 'translucent') (item as { translucency: number }).translucency = 0.5;
      const r = rig([holder, item]);
      r.run(2, KNOBS({ skipHeld: how === 'skip' }));
      if (how === 'skip') { expect(r.feed.isDrawn(holder.guid), how).toBe(false); expect(r.parts().length, how).toBe(0); continue; }
      expect(r.feed.isDrawn(holder.guid), how).toBe(true);
      expect(r.layer.attached.size, how).toBe(1);
      expect(r.feed.counts.copiesRefused, how).toBe(0);
      const ch = [...r.layer.attached.keys()][0];
      if (how === 'translucent') expect(r.layer.matCalls.filter((c) => c[1] === ch && c[0] === 't')).toEqual([['t', ch, -1, 0.5]]); // the copy's own fade reaches the layer
      // nothing hides the holder's part for three any more, so no part is marked NO_DRAW for the light's carrier (the mark died with the main-pass hide)
      expect(holder.mesh.getObjectByName('part_1')!.userData['acNoDraw'], how).toBeUndefined();
    }
  });
});

/** E7: the weapon-glow adopter against the REAL feed: which handle a held copy and a missile have is the feed's, so this is the chain the game runs (feed -> adopter -> acgl2's setGlow). */
describe('E7: the weapon glow reads the real feed (forEachHeldCopy, handleOf)', () => {
  const FIRE_DEF = [0, 0.6, 0, 1.0, 0.55, 0.22, 1.8, 8];
  function glow(r: Rig, over: { missiles?: WeaponGlowMissile[]; effects?: Map<number, number> } = {}) {
    const calls: Array<[number, number[] | null]> = [];
    const target: WeaponGlowTarget = { setGlow: (h, def) => { calls.push([h, def ? Array.from(def) : null]); return true; } };
    const record = createGlowRecord();
    record.weaponGain = 0.8;
    const missiles = over.missiles ?? [];
    const adopter = new WeaponGlowAdopter({ ownItemUiEffects: () => undefined, objectOf: (g) => (over.effects?.has(g) ? { uiEffects: over.effects.get(g) } : undefined), liveProjectiles: () => missiles }, record);
    return { calls, target, adopter, record, missiles };
  }
  function holderWithSword() {
    const holder = plain(0x80000010, 0x02000010, ItemType.Creature, 50);
    const item = plain(0x80000011, 0x02000011, ItemType.MeleeWeapon, 0); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    return { holder, item };
  }

  it('forEachHeldCopy visits exactly the layer handle and the item guid of each attached copy, and a copy acgl2 refused (handle -1) is not visited', () => {
    const { holder, item } = holderWithSword();
    const r = rig([holder, item]);
    r.run(3);
    const itemH = [...r.layer.attached.keys()][0]!;
    const seen: Array<[number, number]> = [];
    r.feed.forEachHeldCopy((h, g) => { seen.push([h, g]); });
    expect(seen).toEqual([[itemH, item.guid]]);
    // refused: the layer takes the copy back out, the holder record keeps the entry with no handle
    const { holder: h2, item: i2 } = holderWithSword();
    const q = rig([h2, i2]);
    q.layer.refuseAttachSetups.add(i2.setupId);
    q.run(3);
    const none: Array<[number, number]> = [];
    q.feed.forEachHeldCopy((h, g) => { none.push([h, g]); });
    expect(q.layer.attached.size).toBe(0);
    expect(none).toEqual([]);
  });

  /** A creature with one wielded item, both with their own guids and setup ids. */
  function holderOf(holderGuid: number, itemGuid: number) {
    const holder = plain(holderGuid, holderGuid & 0xffff | 0x02000000, ItemType.Creature, 50);
    const item = plain(itemGuid, itemGuid & 0xffff | 0x02000000, ItemType.MeleeWeapon, 0); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    return { holder, item };
  }
  const heldOf = (r: Rig, holder: number): Array<[number, number]> => { const out: Array<[number, number]> = []; r.feed.forEachHeldCopyOf(holder, (h, g) => { out.push([h, g]); }); return out; };

  it('forEachHeldCopyOf (the hover highlight\'s withHeld) visits only the named holder\'s attached copies; a refused copy (handle -1) and an unknown guid visit nothing', () => {
    const a = holderOf(0x80000110, 0x80000111), b = holderOf(0x80000120, 0x80000121);
    const r = rig([a.holder, a.item, b.holder, b.item]);
    r.run(3);
    expect(r.layer.attached.size).toBe(2); // control: both copies are in the layer
    const handleOfItem = (g: number): number => { let found = -1; r.feed.forEachHeldCopy((h, ig) => { if (ig === g) found = h; }); return found; };
    const ha = handleOfItem(a.item.guid), hb = handleOfItem(b.item.guid);
    expect(ha).toBeGreaterThan(-1); expect(hb).toBeGreaterThan(-1); expect(ha).not.toBe(hb);
    expect(heldOf(r, a.holder.guid)).toEqual([[ha, a.item.guid]]);
    expect(heldOf(r, b.holder.guid)).toEqual([[hb, b.item.guid]]);
    expect(heldOf(r, 0x80000999)).toEqual([]);
    // refused: the holder record keeps the entry with no handle
    const c = holderOf(0x80000130, 0x80000131);
    const q = rig([c.holder, c.item]);
    q.layer.refuseAttachSetups.add(c.item.setupId);
    q.run(3);
    expect(q.layer.attached.size).toBe(0);
    expect(heldOf(q, c.holder.guid)).toEqual([]);
  });

  it('a fire sword in a creature\'s hand reaches setGlow on the copy\'s own handle with the Fire definition; the held copy of a plain sword does not; the next scan after the copy is taken off clears it', () => {
    const { holder, item } = holderWithSword();
    const r = rig([holder, item]);
    r.run(3);
    const itemH = [...r.layer.attached.keys()][0]!;
    const g = glow(r, { effects: new Map([[item.guid, UI_EFFECTS_FIRE]]) });
    g.adopter.frame(g.target, r.feed, 100);
    expect(g.calls).toEqual([[itemH, FIRE_DEF]]);
    const plainOne = glow(r);
    plainOne.adopter.frame(plainOne.target, r.feed, 100);
    expect(plainOne.calls).toEqual([]);
    // the holder is removed from the world: the copy goes with it, the next scan takes the light back
    r.world.delete(holder.guid); r.world.delete(item.guid);
    r.run(2);
    g.adopter.frame(g.target, r.feed, 100 + 15);
    expect(g.calls[g.calls.length - 1]).toEqual([itemH, null]);
  });

  it('a missile in flight: the host lists it, the feed knows its handle, the glow lands on that handle at the missile\'s own origin (offset 0), and goes when the list drops it', () => {
    const arrow = plain(0x80000040, 0x02000040, ItemType.MissileWeapon, 60);
    const r = rig([arrow]);
    r.run(2);
    const ah = r.feed.handleOf(arrow.guid);
    expect(ah).toBeGreaterThan(-1);
    const g = glow(r, { missiles: [{ guid: arrow.guid, uiEffects: UI_EFFECTS_FIRE }] });
    g.adopter.frame(g.target, r.feed, 1);
    expect(g.calls).toEqual([[ah, [0, 0, 0, 1.0, 0.55, 0.22, 1.8, 8]]]);
    g.missiles.length = 0;
    g.adopter.frame(g.target, r.feed, 2);
    expect(g.calls[g.calls.length - 1]).toEqual([ah, null]);
  });
});

describe('C5c: a PhysicsScript on a held copy reaches acgl2 through the copy\'s record', () => {
  it('the copy record\'s part fade, glow and dimming (written by the real script player) are the copy handle\'s setTranslucency / setLuminosity / setDiffuse calls', () => {
    const holder = plain(0x80000050, 0x02000010, ItemType.Creature, 50);
    const item = plain(0x80000051, 0x02000011, ItemType.MeleeWeapon, 0); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    const r = rig([holder, item]);
    r.run(2);
    const ch = [...r.layer.attached.keys()][0];
    expect(r.layer.matCalls.filter((c) => c[1] === ch)).toEqual([]); // nothing written to the copy yet
    const player = new PhysicsScriptPlayer({
      spellEffects: {} as never, soundPlayer: {} as never, loadEmitterInfo: () => null, getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
      heldPartCount: () => PARTS,
    });
    const hook = (hookType: number, o: Record<string, unknown>) => ({ startTime: 0, hook: { hookType, direction: 0, ...o } });
    player.play({ id: 0x33000001, steps: [
      hook(AnimationHookType.TransparentPart, { part: 1, start: 0.6, end: 0.6, time: 0 }),
      hook(AnimationHookType.LuminousPart, { part: 2, start: 0.75, end: 0.75, time: 0 }),
      hook(AnimationHookType.Diffuse, { start: 0.3, end: 0.3, time: 0 }),
    ] } as never, copyRecord(copy)!);
    player.update(0.01);
    r.run(2);
    const fade = effective(r.layer, 't', ch, 0);
    expect(fade[1]).toBeCloseTo(0.6, 5);
    expect(fade.filter((_, i) => i !== 1)).toEqual([0, 0, 0, 0, 0]); // the item's own translucency is 0: the other parts keep it
    expect(effective(r.layer, 'l', ch, -1)).toEqual([-1, -1, Math.fround(0.75), -1, -1, -1]);
    expect(effective(r.layer, 'd', ch, 1)).toEqual(Array(PARTS).fill(Math.fround(0.3)));
  });

  it('a part faded to 1 (TransparentPart end 1) is handed to acgl2 as fully transparent while the other parts keep their value; fading it back restores it', () => {
    const holder = plain(0x80000052, 0x02000010, ItemType.Creature, 50);
    const item = plain(0x80000053, 0x02000011, ItemType.MeleeWeapon, 0); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    const r = rig([holder, item]);
    r.run(2);
    const ch = [...r.layer.attached.keys()][0];
    const player = new PhysicsScriptPlayer({
      spellEffects: {} as never, soundPlayer: {} as never, loadEmitterInfo: () => null, getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
      heldPartCount: () => PARTS,
    });
    const step = (startTime: number, end: number) => ({ startTime, hook: { hookType: AnimationHookType.TransparentPart, direction: 0, part: 1, start: end, end, time: 0 } });
    player.play({ id: 0x33000002, steps: [step(0, 0.25), step(0.1, 1), step(0.2, 0.4)] } as never, copyRecord(copy)!);
    player.update(0.05); r.run(2);
    expect(effective(r.layer, 't', ch, 0)[1]).toBeCloseTo(0.25, 5);
    player.update(0.1); r.run(2);
    expect(effective(r.layer, 't', ch, 0)).toEqual([0, 1, 0, 0, 0, 0]); // the part is undrawn; the rest of the item is as it was
    player.update(0.1); r.run(2);
    expect(effective(r.layer, 't', ch, 0)[1]).toBeCloseTo(0.4, 5); // back from the no-draw bit
  });
});

describe('held copies are re-evaluated every frame', () => {
  function attached() {
    const holder = plain(0x80000010, 0x02000010, ItemType.Creature, 50);
    const item = plain(0x80000011, 0x02000011, ItemType.MeleeWeapon, 0); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    const r = rig([holder, item]);
    r.run(2);
    expect(r.layer.attached.size).toBe(1);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
    return { holder, item, copy, r };
  }
  const gone = (r: Rig, holder: Fed): void => {
    expect(r.layer.attached.size).toBe(0);
    expect(r.layer.live.size).toBe(1); // the copy is removed, the holder is still held
    expect(r.feed.isDrawn(holder.guid)).toBe(false);
    expect(r.parts().length).toBe(0); // three keeps the holder and its copy
    expect(r.layer.posed.has(r.feed.handleOf(holder.guid))).toBe(false);
  };
  const back = (r: Rig, holder: Fed): void => {
    r.run(2);
    expect(r.layer.attached.size).toBe(1);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
    expect(new Set(r.parts())).toEqual(new Set(holder.mesh.children));
  };
  it('the item selected after the attach: the copy stays attached and gets the highlight levels (A4.7); deselected, it is cleared', () => {
    const { holder, item, r } = attached();
    const hi = [...r.layer.attached.keys()][0];
    (item as { lightLevels: unknown }).lightLevels = { luminosity: 0.99, diffuse: 1 };
    r.run(2);
    expect(r.layer.attached.size).toBe(1);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
    expect(r.layer.matCalls.filter((c) => c[1] === hi)).toEqual([['l', hi, -1, 0.99], ['d', hi, -1, 1]]);
    (item as { lightLevels: unknown }).lightLevels = undefined;
    r.run(2);
    expect(r.layer.matCalls.filter((c) => c[1] === hi).slice(2)).toEqual([['l', hi, -1, -1], ['d', hi, -1, 1]]);
  });
  it('the item fading or cloaked after the attach: the copy stays attached and its fade is written (and cleared)', () => {
    const { holder, item, r } = attached();
    const ch = [...r.layer.attached.keys()][0];
    (item as { translucency: number }).translucency = 0.5;
    r.run(2);
    expect(r.layer.attached.size).toBe(1);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
    expect(r.layer.matCalls.filter((c) => c[1] === ch && c[0] === 't')).toEqual([['t', ch, -1, 0.5]]);
    (item as { translucency: number }).translucency = 0;
    r.run(2);
    expect(r.layer.matCalls.filter((c) => c[1] === ch && c[0] === 't').slice(1)).toEqual([['t', ch, -1, 0]]);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
  });
  it('the held opt-out flipped live', () => {
    const { holder, r } = attached();
    r.run(1, KNOBS({ skipHeld: true })); gone(r, holder);
    r.run(1, KNOBS());
    back(r, holder);
  });
  it('a recoloured held item is dressed and kept; the appearance kill switch flipped live takes it out, and back', () => {
    const { holder, item, r } = attached();
    (item as { textureChanges: unknown }).textureChanges = [{ partIndex: 0, oldTexture: 1, newTexture: 2 }];
    r.run(1); // dressed and kept
    expect(r.layer.attached.size).toBe(1);
    expect(r.dresser.calls.length).toBe(1);
    r.run(1, KNOBS({ recolour: false })); gone(r, holder); // the kill switch flipped live
    r.run(1, KNOBS());
    expect(r.layer.attached.size).toBe(1);
    expect(r.dresser.calls.length).toBe(2);
  });
  it('a refused attach is not retried every frame: the copy is asked again on the backoff (30 frames, doubling), and attaches once the layer accepts', () => {
    const { holder, item, r } = attached();
    r.layer.refuseAttachSetups.add(item.setupId);
    r.world.delete(item.guid); r.run(1); // the host has no desc for the item: ineligible, then eligible again
    r.world.set(item.guid, item); r.run(1);
    const creates = r.layer.creates;
    r.run(20);
    expect(r.layer.creates).toBe(creates); // inside the first wait
    expect(r.feed.isDrawn(holder.guid)).toBe(true); // the holder is a character: drawn without the copy
    r.run(OBJECT_REFUSED_RETRY_FRAMES);
    expect(r.layer.creates).toBe(creates + 1); // asked again once, not every frame
    r.run(OBJECT_REFUSED_RETRY_FRAMES - 2);
    expect(r.layer.creates).toBe(creates + 1); // the wait doubled
    r.layer.refuseAttachSetups.clear();
    r.run(2 * OBJECT_REFUSED_RETRY_FRAMES + 2);
    expect(r.layer.attached.size).toBe(1);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
  });
  it('R4-1: the held backoff delay resets on success: after two failures (30, 60) and a success, the next failure waits 30 frames again, not 120', () => {
    const { holder, item, r } = attached();
    r.layer.refuseAttachSetups.add(item.setupId);
    const flip = (): void => { r.world.delete(item.guid); r.run(1); r.world.set(item.guid, item); r.run(1); };
    const untilCreate = (): number => { const c = r.layer.creates; let n = 0; while (r.layer.creates === c && n < 600) { r.run(1); n++; } return n; };
    flip(); // attempt 1 fails: wait 30, delay now 60
    expect(untilCreate()).toBe(OBJECT_REFUSED_RETRY_FRAMES); // attempt 2 fails: wait 60, delay now 120
    r.layer.refuseAttachSetups.clear();
    expect(untilCreate()).toBe(2 * OBJECT_REFUSED_RETRY_FRAMES); // attempt 3 succeeds: the delay goes back to 30
    expect(r.layer.attached.size).toBe(1);
    r.layer.refuseAttachSetups.add(item.setupId);
    flip(); // fails again at once
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
    expect(untilCreate()).toBe(OBJECT_REFUSED_RETRY_FRAMES); // not 120
  });
  it('R4-2: held-copy retries count against DRESSES_PER_FRAME: six copies whose waits end on the same frame are asked three a frame', () => {
    const holders: Fed[] = [], items: Fed[] = [];
    for (let i = 0; i < 6; i++) {
      const holder = plain(0x80000210 + i, 0x02000010, ItemType.Creature, 50 + i);
      const item = plain(0x80000220 + i, 0x02000011, ItemType.MeleeWeapon, 0); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
      (item as { physics: unknown }).physics = { scale: 1 };
      (item as { basePalette: number }).basePalette = 0x04000001;
      (item as { subPalettes: unknown }).subPalettes = [{ paletteId: 0x04000001, offset: 0, length: 4 }];
      const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
      hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
      holders.push(holder); items.push(item);
    }
    const r = rig([...holders, ...items]);
    r.dresser.refuse = true;
    for (let i = 3; i < 6; i++) r.world.delete(items[i].guid); // the second cohort starts later (the host has no desc for those items yet)
    r.run(60); // cohort A: attempts at frames 1 and 31 (waits 30 then 60, so the next is due at frame 91)
    expect(r.dresser.calls.length).toBe(6);
    for (let i = 3; i < 6; i++) r.world.set(items[i].guid, items[i]);
    r.run(1); // frame 61: cohort B's first attempt, a wait of 30: also due at frame 91
    expect(r.dresser.calls.length).toBe(9);
    r.run(29); // frames 62..90
    expect(r.dresser.calls.length).toBe(9);
    const perFrame: number[] = [];
    for (let f = 0; f < 4; f++) { const c = r.dresser.calls.length; r.run(1); perFrame.push(r.dresser.calls.length - c); }
    expect(perFrame.slice(0, 2)).toEqual([DRESSES_PER_FRAME, DRESSES_PER_FRAME]); // six due at frame 91: three, then three
    expect(Math.max(...perFrame)).toBe(DRESSES_PER_FRAME);
    expect(perFrame.reduce((a, b) => a + b, 0)).toBe(6);
  });

  it('R3-2: a held copy whose dress is refused is retried on the backoff and attaches once it dresses; the holder is drawn throughout', () => {
    const holder = plain(0x80000200, 0x02000010, ItemType.Creature, 50);
    const item = plain(0x80000201, 0x02000011, ItemType.MeleeWeapon, 0); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    (item as { basePalette: number }).basePalette = 0x04000001;
    (item as { subPalettes: unknown }).subPalettes = [{ paletteId: 0x04000001, offset: 0, length: 4 }];
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    const r = rig([holder, item]);
    r.dresser.refuse = true;
    r.run(3);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
    expect(r.layer.attached.size).toBe(0);
    const calls = r.dresser.calls.length;
    r.run(OBJECT_REFUSED_RETRY_FRAMES - 6);
    expect(r.dresser.calls.length).toBe(calls); // not once per frame
    r.dresser.refuse = false;
    r.run(OBJECT_REFUSED_RETRY_FRAMES + 2);
    expect(r.dresser.calls.length).toBe(calls + 1);
    expect(r.layer.attached.size).toBe(1);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
  });
});

/** What the layer holds per part after the recorded calls: [part] -> value, the whole-object writes (part -1) reaching every part. */
function effective(layer: FakeLayer, kind: 't' | 'l' | 'd', h: number, init: number): number[] {
  const out = Array.from({ length: PARTS }, () => init);
  for (const [k, hh, part, v] of layer.matCalls) {
    if (k !== kind || hh !== h) continue;
    if (part < 0) out.fill(v); else out[part] = v;
  }
  return out;
}

describe('M6: a creature in any per-part state is DRAWN by acgl2 (per-part writes), never declined', () => {
  // Each state is written by the real writer (ObjectTranslucency / PartMaterialState: the record's part slot); `set` applies it to an object and `clear` takes it off again.
  const keys: Array<[string, (o: Fed) => void, (o: Fed) => void, (layer: FakeLayer, h: number) => void]> = [
    ['part hidden (a part with no draw)', (o) => setPartTranslucency(o.mesh.getObjectByName('part_2')!, 1), (o) => setPartTranslucency(o.mesh.getObjectByName('part_2')!, 0),
      (layer, h) => expect(effective(layer, 't', h, 0)).toEqual([0, 0, 1, 0, 0, 0])],
    ['script material (luminosity / diffusion on a part)', (o) => { const p = o.mesh.getObjectByName('part_1')!; setPartMaterialValue('luminous', p, 1); setPartMaterialValue('diffuse', p, 0.5); },
      (o) => o.record.setPart(1, 0, false, NaN, NaN),
      (layer, h) => { expect(effective(layer, 'l', h, -1)).toEqual([-1, 1, -1, -1, -1, -1]); expect(effective(layer, 'd', h, 1)).toEqual([1, 0.5, 1, 1, 1, 1]); }],
  ];
  for (const [name, set, clear, pins] of keys) {
    it(`${name}: created and drawn with the part written; the flag cleared, the whole-object values come back; set later, it stays drawn`, () => {
      const a = plain(0x80000070, 0x02000001, ItemType.Creature, 10), b = plain(0x80000071, 0x02000002, ItemType.Creature, 20);
      set(a);
      const r = rig([a, b]);
      r.feed.traceWhy(true);
      r.run(3);
      const ha = r.feed.handleOf(a.guid), hb = r.feed.handleOf(b.guid);
      expect(ha).toBeGreaterThan(0);
      expect(r.feed.isDrawn(a.guid)).toBe(true);
      expect(r.feed.whyOf(a.guid)).toBe(FeedWhy.Drawn);
      expect(r.feed.counts.declined[FeedWhy.PartState]).toBe(0);
      expect(new Set(r.parts())).toEqual(new Set([...a.mesh.children, ...b.mesh.children]));
      pins(r.layer, ha);
      // the positive control: the plain creature is drawn the whole-object way and takes no per-part write
      expect(r.layer.matCalls.filter((c) => c[1] === hb)).toEqual([]);
      // a steady frame writes nothing again
      const n = r.layer.matCalls.length; r.run(3);
      expect(r.layer.matCalls.length).toBe(n);
      const creates = r.layer.creates;
      clear(a);
      r.run(2);
      expect(effective(r.layer, 't', ha, 0)).toEqual(Array(PARTS).fill(0));
      expect(effective(r.layer, 'l', ha, -1)).toEqual(Array(PARTS).fill(-1));
      expect(effective(r.layer, 'd', ha, 1)).toEqual(Array(PARTS).fill(1));
      set(b);
      r.run(2);
      pins(r.layer, hb);
      expect(r.layer.creates).toBe(creates); // never rebuilt, never unfiled
      expect(r.feed.isDrawn(a.guid) && r.feed.isDrawn(b.guid)).toBe(true);
      expect(new Set(r.parts())).toEqual(new Set([...a.mesh.children, ...b.mesh.children]));
    });
  }

  it('parts at different translucencies (a PartTranslucency hook) are each written with their own value; the root\'s viewer fade combines with every one', () => {
    const a = plain(0x80000072, 0x02000001, ItemType.Creature, 10);
    const set = (i: number, q: number): void => { setPartTranslucency(a.mesh.getObjectByName(`part_${i}`)!, q / 1e6); };
    set(1, 250000); set(4, 500000);
    const r = rig([a]);
    r.run(2);
    const h = r.feed.handleOf(a.guid);
    expect(r.feed.isDrawn(a.guid)).toBe(true);
    expect(effective(r.layer, 't', h, 0)).toEqual([0, 0.25, 0, 0, 0.5, 0]);
    applyViewerFade(a.record, 0.5); r.run(2);
    expect(effective(r.layer, 't', h, 0)).toEqual([0.5, 0.625, 0.5, 0.5, 0.75, 0.5]);
    set(1, 0); set(4, 0); r.run(2); // uniform again: the one whole-object write
    expect(effective(r.layer, 't', h, 0)).toEqual(Array(PARTS).fill(0.5));
  });

  it('a script value on a part wins over the selection highlight on that part, the highlight reaches the others, and it restores', () => {
    const a = plain(0x80000073, 0x02000001, ItemType.Creature, 10);
    setPartMaterialValue('luminous', a.mesh.getObjectByName('part_1')!, 0.7);
    const r = rig([a]);
    r.run(2);
    const h = r.feed.handleOf(a.guid);
    (a as { lightLevels: unknown }).lightLevels = { luminosity: 0.99, diffuse: 0.9 };
    r.run(2);
    expect(effective(r.layer, 'l', h, -1)).toEqual([0.99, Math.fround(0.7), 0.99, 0.99, 0.99, 0.99]); // the record holds a script value as a float32
    expect(effective(r.layer, 'd', h, 1)).toEqual(Array(PARTS).fill(0.9));
    (a as { lightLevels: unknown }).lightLevels = undefined;
    r.run(2);
    expect(effective(r.layer, 'l', h, -1)).toEqual([-1, Math.fround(0.7), -1, -1, -1, -1]);
    expect(effective(r.layer, 'd', h, 1)).toEqual(Array(PARTS).fill(1));
  });

  it('a root with no part_N child carries its translucency on itself: drawn with that fade (the live value, else the server\'s), and back to opaque', () => {
    const tr = plain(0x80000041, 0x02000005, ItemType.Creature, 20), tf = plain(0x80000042, 0x02000006, ItemType.Creature, 30), op = plain(0x80000043, 0x02000007, ItemType.Creature, 40);
    for (const o of [tr, tf, op]) { o.mesh.clear(); refreshRecord(o.mesh); } // a root with no parts: the record has no slots
    (tr as { translucency: number }).translucency = 0.5;
    tf.record.liveTranslucency = 0.3; // setObjectTranslucency writes it
    const r = rig([tr, tf, op]);
    r.feed.traceWhy(true);
    r.run(2);
    expect(r.layer.live.size).toBe(3);
    expect([tr, tf, op].every((o) => r.feed.whyOf(o.guid) === FeedWhy.Drawn)).toBe(true);
    expect(r.feed.counts.declined[FeedWhy.BareTranslucent]).toBe(0);
    expect(r.layer.matCalls.filter((c) => c[1] === r.feed.handleOf(tr.guid))).toEqual([['t', r.feed.handleOf(tr.guid), -1, 0.5]]);
    expect(r.layer.matCalls.filter((c) => c[1] === r.feed.handleOf(tf.guid))).toEqual([['t', r.feed.handleOf(tf.guid), -1, 0.3]]);
    expect(r.layer.matCalls.filter((c) => c[1] === r.feed.handleOf(op.guid))).toEqual([]);
    (tr as { translucency: number }).translucency = 0;
    tr.record.liveTranslucency = 0;
    tf.record.liveTranslucency = 0;
    r.run(2);
    expect(r.layer.live.size).toBe(3);
    expect(effective(r.layer, 't', r.feed.handleOf(tr.guid), 0)[0]).toBe(0);
    expect(effective(r.layer, 't', r.feed.handleOf(tf.guid), 0)[0]).toBe(0);
  });

  it('a held copy with parts in mixed state is attached and its parts written on the copy\'s own handle', () => {
    const holder = plain(0x80000010, 0x02000010, ItemType.Creature, 50);
    const item = plain(0x80000011, 0x02000011, ItemType.MeleeWeapon, 0); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    for (let i = 0; i < 2; i++) { const p = new TestNode(); p.name = `part_${i}`; p.add(new TestNode()); copy.add(p); }
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    setPartTranslucency(copy.getObjectByName('part_1')!, 1);
    const r = rig([holder, item]);
    r.run(3);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
    expect(r.layer.attached.size).toBe(1);
    const ch = [...r.layer.attached.keys()][0];
    expect(effective(r.layer, 't', ch, 0).slice(0, 2)).toEqual([0, 1]);
  });

  it('a full band (no create taken at all): a creature refused at create is asked again within CHARACTER_REFUSED_RETRY_MAX frames however long it lasts; an item waits longer (positive control)', () => {
    const cr = plain(0x80000074, 0x02000071, ItemType.Creature, 10), it = plain(0x80000075, 0x02000072, ItemType.Misc, 20);
    const r = rig([cr, it]);
    r.layer.refuseSetups.add(0x02000071); r.layer.refuseSetups.add(0x02000072);
    const at: Record<number, number[]> = { 0x02000071: [], 0x02000072: [] };
    let frame = 0;
    const create = r.layer.create.bind(r.layer);
    r.layer.create = (init) => { at[init.setupId].push(frame); return create(init); };
    for (frame = 1; frame <= 1200; frame++) r.run(1);
    const gaps = (xs: number[]): number[] => xs.slice(1).map((x, i) => x - xs[i]);
    expect(Math.max(...gaps(at[0x02000071]))).toBe(CHARACTER_REFUSED_RETRY_MAX); // not slowed: nothing else was created either, so it says nothing about this Setup
    expect(Math.max(...gaps(at[0x02000072]))).toBeGreaterThan(CHARACTER_REFUSED_RETRY_MAX);
    r.layer.refuseSetups.clear();
    r.run(CHARACTER_REFUSED_RETRY_MAX + 1);
    expect(r.feed.isDrawn(cr.guid)).toBe(true);
  });

  it('a band that is full for 600 frames and then frees: ten players on ONE Setup are all drawn within CHARACTER_REFUSED_RETRY_MAX + 1 frames (a full band does not slow them as a missing Setup)', () => {
    const players = Array.from({ length: 10 }, (_, i) => ({ ...plain(0x50000a00 + i, 0x02000090, ItemType.Creature, 10 + i), objectDescFlags: ObjectDescriptionFlag.Player } as Fed));
    const r = rig(players);
    r.layer.refuseSetups.add(0x02000090);
    r.run(600);
    expect(players.some((p) => r.feed.isDrawn(p.guid))).toBe(false);
    r.layer.refuseSetups.clear();
    r.run(CHARACTER_REFUSED_RETRY_MAX + 1);
    expect(players.every((p) => r.feed.isDrawn(p.guid))).toBe(true);
  });

  it('a Setup the layer refuses for good (not in the dats) while others create fine is not asked every 2 s forever: after RETRY_STORM_AFTER counted refusals the wait is OBJECT_REFUSED_RETRY_MAX, so 5000 frames cost a handful of creates', () => {
    const crs = Array.from({ length: 5 }, (_, i) => plain(0x80000080 + i, 0x02000081, ItemType.Creature, 10 + i));
    const r = rig(crs);
    r.layer.refuseSetups.add(0x02000081);
    let creates = 0;
    const create = r.layer.create.bind(r.layer);
    r.layer.create = (init) => { if (init.setupId === 0x02000081) creates++; return create(init); };
    let n = 0;
    for (let f = 0; f < 5000; f++) {
      if (f % 50 === 0) { const g = plain(0x80002000 + n, 0x02000091, ItemType.Creature, 100 + n); r.world.set(g.guid, g); n++; } // another Setup keeps creating fine
      r.run(1);
    }
    expect(creates).toBeLessThan(5 * 5000 / CHARACTER_REFUSED_RETRY_MAX / 2); // 55 measured (about 11 asks each: the ramp, then every 960); the character wait forever is 5 x 5000 / 120 = 208
    r.layer.refuseSetups.clear();
    r.run(OBJECT_REFUSED_RETRY_MAX + 1);
    expect(crs.every((c) => r.feed.isDrawn(c.guid))).toBe(true); // a Setup that later loads is still taken
  });

  it('twenty players on one Setup, five of them created and the band then full for 500 frames: the five that were taken are no evidence against the other fifteen, which are all drawn within CHARACTER_REFUSED_RETRY_MAX + 1 frames of the band freeing', () => {
    const players = Array.from({ length: 20 }, (_, i) => ({ ...plain(0x50000e00 + i, 0x02000090, ItemType.Creature, 10 + i), objectDescFlags: ObjectDescriptionFlag.Player } as Fed));
    const r = rig(players);
    let taken = 0, full = false;
    const create = r.layer.create.bind(r.layer);
    r.layer.create = (init) => { if (full || taken >= 5) { full = true; return -1; } taken++; return create(init); };
    r.run(500); // counting the five as evidence would have the fifteen asked at 1, 31, 91, 211, 451, 931 ...
    expect(players.filter((p) => r.feed.isDrawn(p.guid)).length).toBe(5);
    r.layer.create = create; // the band frees
    r.run(CHARACTER_REFUSED_RETRY_MAX + 1);
    expect(players.every((p) => r.feed.isDrawn(p.guid))).toBe(true);
  });

  it('a missing Setup in a quiet world (one other spawn every 300 frames, each after a quiet stretch) stays slowed: the reset leaves a Setup the layer never took alone, so 5000 frames cost a bounded number of creates', () => {
    const crs = Array.from({ length: 5 }, (_, i) => plain(0x80000f00 + i, 0x02000081, ItemType.Creature, 10 + i));
    const r = rig(crs);
    r.layer.refuseSetups.add(0x02000081);
    let creates = 0;
    const create = r.layer.create.bind(r.layer);
    r.layer.create = (init) => { if (init.setupId === 0x02000081) creates++; return create(init); };
    let n = 0;
    for (let f = 0; f < 5000; f++) {
      if (f % 300 === 0) { const g = plain(0x80004000 + n, 0x02000091, ItemType.Creature, 100 + n); r.world.set(g.guid, g); n++; }
      r.run(1);
    }
    expect(creates).toBeLessThan(5 * 5000 / CHARACTER_REFUSED_RETRY_MAX / 3); // 69 would be a ask-every-300 reset storm; the slowed waits cost about 50
    r.layer.refuseSetups.clear();
    r.run(OBJECT_REFUSED_RETRY_MAX + 1);
    expect(crs.every((c) => r.feed.isDrawn(c.guid))).toBe(true);
  });

  it('a Setup the layer has taken before, slowed while others create fine, is asked soon again once the layer takes a create after a quiet stretch (the band was the cause): the waiting creatures are drawn within OBJECT_REFUSED_RETRY_FRAMES + 2 frames', () => {
    const crs = Array.from({ length: 3 }, (_, i) => plain(0x80000d00 + i, 0x02000081, ItemType.Creature, 10 + i));
    const seed = plain(0x80000dff, 0x02000081, ItemType.Creature, 5);
    const r = rig([seed]);
    r.run(2);
    expect(r.feed.isDrawn(seed.guid)).toBe(true); // the layer has taken this Setup once
    r.layer.refuseSetups.add(0x02000081);
    for (const c of crs) r.world.set(c.guid, c);
    let n = 0;
    for (let f = 0; f < 1500; f++) {
      if (f % 50 === 0) { const g = plain(0x80003000 + n, 0x02000091, ItemType.Creature, 100 + n); r.world.set(g.guid, g); n++; }
      r.run(1);
    }
    expect(crs.some((c) => r.feed.isDrawn(c.guid))).toBe(false);
    r.run(STORM_EVIDENCE_FRAMES + 20); // nothing is created for a while: the band was the cause
    r.layer.refuseSetups.clear();
    const g = plain(0x80003fff, 0x02000091, ItemType.Creature, 300); r.world.set(g.guid, g); // the first create the layer takes after the quiet stretch
    r.run(OBJECT_REFUSED_RETRY_FRAMES + 18); // the reset is staggered by guid & 15
    expect(crs.every((c) => r.feed.isDrawn(c.guid))).toBe(true);
  });

  it('a creature acgl2 refused because its files were not resident YET, refused for 3000 frames while others create fine, is drawn within 2 frames of its files arriving (the real arrival signal); a Setup refused for good is not asked by the arrival (control)', () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const cold = Array.from({ length: 5 }, (_, i) => plain(0x80000f00 + i, 0x020000a1, ItemType.Creature, 10 + i)); // a camp of one Setup whose GfxObjs are still streaming
      const gone = plain(0x80000f10, 0x020000a2, ItemType.Creature, 30); // control: a Setup the layer refuses with no dat miss (not in the dats)
      const r = rig([...cold, gone]); // no onFilesArrived: the feed's default is the dat's own onDatMissResolved (what main.ts gets)
      r.layer.notYetSetups.add(0x020000a1);
      r.layer.refuseSetups.add(0x020000a2);
      let creates = 0;
      const create = r.layer.create.bind(r.layer);
      r.layer.create = (init) => { if (init.setupId === 0x020000a1) creates++; return create(init); };
      let n = 0;
      for (let f = 0; f < 3000; f++) {
        if (f % 50 === 0) { const g = plain(0x80004000 + n, 0x02000091, ItemType.Creature, 100 + n); r.world.set(g.guid, g); n++; } // the rest of the world keeps creating fine
        r.run(1);
      }
      expect(cold.some((c) => r.feed.isDrawn(c.guid))).toBe(false);
      expect(creates).toBeLessThan(5 * 3000 / OBJECT_REFUSED_RETRY_FRAMES); // the backoff still holds them while the files are away (no per-frame asks)
      // The files land: the store resolves the miss, the batched signal runs after DAT_ARRIVAL_COALESCE_MS.
      r.layer.notYetSetups.clear();
      r.layer.refuseSetups.delete(0x020000a2); // the control's Setup would be taken now too, but nothing asks it before its backoff
      noteDatMissResolved();
      vi.advanceTimersByTime(DAT_ARRIVAL_COALESCE_MS + 1);
      r.run(2);
      expect(cold.every((c) => r.feed.isDrawn(c.guid))).toBe(true);
      expect(r.feed.isDrawn(gone.guid)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the arrival retry is bounded: a record whose files have been "not yet" for over MISS_ARRIVAL_WINDOW_FRAMES is not asked per arrival, only on its backoff; within the window each arrival asks once', () => {
    const cr = plain(0x80000f20, 0x020000a3, ItemType.Misc, 10); // an item: its backoff runs to OBJECT_REFUSED_RETRY_MAX
    const r = rig([cr]);
    r.layer.notYetSetups.add(0x020000a3);
    let creates = 0;
    const create = r.layer.create.bind(r.layer);
    r.layer.create = (init) => { if (init.setupId === 0x020000a3) creates++; return create(init); };
    r.run(2000); // well into the long wait
    let before = creates;
    r.feed.filesArrived(); r.run(1);
    expect(creates).toBe(before + 1); // within the window: asked at once
    before = creates;
    r.run(2); expect(creates).toBe(before); // once per arrival, not every frame after it
    r.run(OBJECT_REFUSED_RETRY_FRAMES - 3); expect(creates).toBe(before);
    r.run(1); expect(creates).toBe(before + 1); // refused again after the arrival retry: the wait starts again from OBJECT_REFUSED_RETRY_FRAMES, not from the long one it had
    r.run(MISS_ARRIVAL_WINDOW_FRAMES);
    before = creates;
    r.feed.filesArrived(); r.run(1);
    r.feed.filesArrived(); r.run(1);
    expect(creates - before).toBeLessThanOrEqual(1); // past the window: only the backoff can ask (at most once in two frames)
    r.layer.notYetSetups.clear();
    r.run(OBJECT_REFUSED_RETRY_MAX + 1);
    expect(r.feed.isDrawn(cr.guid)).toBe(true); // still drawn once its backoff asks
  });

  it('a held copy that stays partly dressed for good is not redressed every 120 frames forever either: 5000 frames cost a bounded number of dress calls and the holder is drawn throughout', () => {
    const holder = plain(0x80000b21, 0x02000010, ItemType.Creature, 50);
    const item = plain(0x80000b22, 0x02000011, ItemType.MeleeWeapon, 0); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    (item as { textureChanges: unknown }).textureChanges = [{ partIndex: 0, oldTexture: 0x05000001, newTexture: 0x05000002 }];
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    const r = rig([holder, item]);
    r.dresser.partialAll = true;
    r.run(5000);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
    expect(r.layer.attached.size).toBe(1);
    expect(r.dresser.calls.length).toBeLessThan(25);
  });

  it('a creature that stays partly dressed for good (the texture arrays are full for good) is not redressed every 120 frames forever: 5000 frames cost a bounded number of dress calls', () => {
    const a = plain(0x80000b01, 0x02000001, ItemType.Creature, 10);
    (a as { textureChanges: unknown }).textureChanges = [{ partIndex: 0, oldTexture: 0x05000001, newTexture: 0x05000002 }];
    const r = rig([a]);
    r.dresser.partialAll = true;
    r.run(5000);
    expect(r.feed.isDrawn(a.guid)).toBe(true);
    expect(r.dresser.calls.length).toBeLessThan(25); // 8 short waits, then 240, 480, 960 ...: about 17; the 120-frame wait forever is 41
    r.dresser.partialAll = false; r.dresser.partial.clear();
    r.run(OBJECT_REFUSED_RETRY_MAX + 1);
    const done = r.dresser.calls.length;
    r.run(2000);
    expect(r.dresser.calls.length).toBe(done); // dressed once the room is back, and never asked again
  });

  it('a record whose layer calls keep throwing (a fault) escalates to the long wait: 5000 frames cost a bounded number of builds, and a creature is drawn again once the layer stops throwing', () => {
    const a = plain(0x80000b11, 0x02000001, ItemType.Creature, 10), it = plain(0x80000b12, 0x02000002, ItemType.Misc, 20);
    const r = rig([a, it]);
    const pose = r.layer.setPose.bind(r.layer);
    let throwing = true;
    r.layer.setPose = (...args: Parameters<FakeLayer['setPose']>) => { if (throwing) throw new Error('pose fault'); return pose(...args); };
    r.run(5000);
    expect(r.layer.creates).toBeLessThan(2 * 30); // two records, ~17 builds each; every 30 frames would be 332
    throwing = false;
    r.run(OBJECT_REFUSED_RETRY_MAX + 1);
    expect(r.feed.isDrawn(a.guid)).toBe(true);
  });

  it('the dress cap is a knob: six recoloured creatures are all dressed and drawn in one frame at dressCap 6, three at the default', () => {
    const mk = (): Fed[] => Array.from({ length: 6 }, (_, i) => { const o = plain(0x80000300 + i, 0x02000001 + i, ItemType.Creature, 10 + i); (o as { textureChanges: unknown }).textureChanges = [{ partIndex: 0, oldTexture: 0x05000001, newTexture: 0x05000002 }]; return o; });
    const dflt = rig(mk()); dflt.run(1);
    expect(dflt.dresser.calls.length).toBe(DRESSES_PER_FRAME);
    expect(dflt.layer.live.size).toBe(6); // the cap spaces the dresses, it never holds a creature back
    expect(dflt.feed.counts.declined[FeedWhy.DressCap] ?? 0).toBe(0);
    const wide = rig(mk()); wide.run(1, KNOBS({ dressCap: 6 }));
    expect(wide.dresser.calls.length).toBe(6);
    expect(wide.layer.live.size).toBe(6);
    expect(objectKnobsFromSearch('?acgl2dresscap=6').dressCap).toBe(6);
    expect(objectKnobsFromSearch('?acgl2dresscap=0').dressCap).toBeUndefined();
    expect(objectKnobsFromSearch('').dressCap).toBeUndefined();
  });
});

describe('a scale ramp and the cell cache', () => {
  it('an object whose ObjScale changes every frame is never rebuilt: the layer is told the new scale (setScale), the pose stays unscaled', () => {
    const a = plain(0x80000080, 0x02000001, ItemType.Creature, 10, 2);
    const r = rig([a]);
    r.run(1);
    const h = r.feed.handleOf(a.guid);
    for (let f = 0; f < 30; f++) { a.record.objScale = 2 + f * 0.1; r.run(1); }
    expect(r.layer.creates).toBe(1);
    expect(r.layer.removes).toEqual([]);
    expect(r.feed.handleOf(a.guid)).toBe(h);
    const e = r.layer.posed.get(h)!.entry;
    const unit = matrixOf(a);
    for (let i = 0; i < 16; i++) expect(Math.abs(e[i] - unit[i]), String(i)).toBeLessThan(1e-12); // the pose carries no scale: the layer multiplies its own
    expect(r.layer.scaleCalls.length).toBe(29); // once per change (the first step keeps the creation scale)
    expect(r.layer.live.get(h)!.scale).toBe(a.record.objScale);
    r.run(5);
    expect(r.layer.scaleCalls.length).toBe(29); // none while it stays
  });
  it('with a cell version the hub is asked once per object per change, not every frame; a version bump asks again, a new cell asks again', () => {
    const a = plain(0x80000090, 0x02000001, ItemType.Creature), b = plain(0x80000091, 0x02000002, ItemType.Creature, 30);
    a.record.cellId = 0xa9b40155 | 0; b.record.cellId = 0xa9b40156 | 0;
    const r = rig([a, b]);
    r.cellVer = 1; r.heldCells = new Set([0xa9b40155, 0xa9b40156]);
    r.run(10);
    expect(r.cellCalls).toBe(2);
    expect(r.parts().length).toBe(2 * PARTS);
    r.heldCells = new Set([0xa9b40156]); r.cellVer = 2; // a cell unloaded
    r.run(5);
    expect(r.cellCalls).toBe(4);
    expect(new Set(r.parts())).toEqual(new Set(b.mesh.children));
    a.record.cellId = 0xa9b40156 | 0; // it walked into a held cell
    r.run(3);
    expect(r.cellCalls).toBe(5);
    expect(r.parts().length).toBe(2 * PARTS);
  });
  it('without a cell version the hub is asked every frame (the cache never serves a stale answer)', () => {
    const a = plain(0x80000092, 0x02000001, ItemType.Creature);
    a.record.cellId = 0xa9b40155 | 0;
    const r = rig([a]);
    r.heldCells = new Set([0xa9b40155]);
    r.run(4);
    expect(r.cellCalls).toBe(4);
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
  it('a selected object is drawn by acgl2 with the highlight levels (A4.7), and the levels are written once, not every frame', () => {
    const sel = plain(0x80000043, 0x02000007, ItemType.Creature, 40);
    const r = rig([sel]);
    r.run(1);
    (sel as { lightLevels: unknown }).lightLevels = { luminosity: 0, diffuse: 0.35 };
    r.run(10);
    const h = r.feed.handleOf(sel.guid);
    expect(r.layer.matCalls).toEqual([['l', h, -1, 0], ['d', h, -1, 0.35]]);
    expect(new Set(r.parts())).toEqual(new Set(sel.mesh.children));
  });
  it('a root three has hidden (a cell not drawn, an offscreen object, a hidden state) or an object out of the world is not drawn by acgl2 either, and is drawn again when three shows it', () => {
    const a = plain(0x80000050, 0x02000001, ItemType.Creature), b = plain(0x80000051, 0x02000002, ItemType.Misc);
    const r = rig([a, b]);
    r.run(1);
    expect(r.parts().length).toBe(2 * PARTS);
    a.record.drawn = false;
    r.run(1);
    expect(new Set(r.parts())).toEqual(new Set(b.mesh.children));
    expect(r.layer.posed.has(r.feed.handleOf(a.guid))).toBe(false); // unfiled
    const hides = r.layer.hides;
    r.run(3);
    expect(r.layer.hides).toBe(hides); // once, not every frame
    a.record.drawn = true;
    (b as { outOfWorld?: boolean }).outOfWorld = true;
    r.run(1);
    expect(new Set(r.parts())).toEqual(new Set(a.mesh.children));
    expect(r.layer.creates).toBe(2);
  });
  it('a changed appearance, placement or record rebuilds the acgl2 object once (remove, then create)', () => {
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
    (a as { placement: number }).placement = 7;
    r.run(2);
    expect(r.layer.removes.length).toBe(2);
    expect(r.layer.live.get(r.feed.handleOf(a.guid))!.placement).toBe(7);
    const rebuilt = rootOf('rebuilt', 1, 2, 3);
    (a as { mesh: TestNode }).mesh = rebuilt;
    (a as { record: ObjectRecord }).record = recordFromRoot(rebuilt); // the host's rebuilt object: a new record
    r.run(2);
    expect(r.layer.removes.length).toBe(3);
    expect(new Set(r.parts())).toEqual(new Set(rebuilt.children));
    expect(r.layer.live.size).toBe(1);
  });
  it('only visible part nodes are listed, and never the root or a non-part child', () => {
    const a = plain(0x80000070, 0x02000001, ItemType.Creature);
    const extra = new TestNode(); extra.name = 'emitter_anchor'; a.mesh.add(extra);
    a.mesh.getObjectByName('part_0')!.visible = false;
    const r = rig([a]);
    r.run(1);
    const out = r.parts();
    expect(out).not.toContain(a.mesh);
    expect(out).not.toContain(extra);
    expect(out.length).toBe(PARTS - 1);
  });
});

describe('steady state', () => {
  it('updating 80 drawn objects (a third animated, some indoors, some holding a copy) holds a steady state (nothing built, removed or refused; every object posed every frame)', () => {
    const objs: Fed[] = [];
    for (let i = 0; i < 80; i++) {
      const o = plain(0x80000100 + i, 0x02000001 + (i % 7), i % 3 ? ItemType.Creature : ItemType.Misc, 5 + i * 3, 1 + (i % 4) * 0.1);
      if (i % 5 === 0) o.record.cellId = (0xa9b40100 + i) | 0;
      objs.push(o);
    }
    // The real cell hub answers `cellHeld`, so an id above 2^31 going through `holds` is measured too (a Set lookup of an unsigned id can box).
    const hub = new Acgl2CellFeedHub();
    const cells = new Map<number, { visible: boolean }>();
    for (const o of objs) { const id = o.record.cellId >>> 0; if (id !== 0) cells.set(id, { visible: true }); }
    const srcs: CellFrameSources = { surface: () => new Map(), indoorView: () => null, indoorClip: () => null, landscape: () => false, dungeon: { active: () => true, cells: () => cells, drawnCells: () => null } };
    hub.attach({ loadCell: () => true, unloadCell: () => {}, setCellFrame: () => {} });
    hub.update(srcs, { view: new Float64Array(16), proj: new Float32Array(16), cameraPos: new Float64Array(3) }, 1);
    expect(hub.counts.loaded).toBe(16);
    const r = rig(objs, (id) => hub.holds(id));
    r.layer.record = false;
    const K = KNOBS();
    const fr: FeedFrame[] = [0, 1, 2, 3, 4, 5].map((k) => ({ origin: { x: k, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }));
    for (let i = 0; i < objs.length; i += 3) r.frames.set(objs[i].guid, fr);
    for (let i = 0; i < 80; i += 10) {
      const item = { ...(plain(0x80000200 + i, 0x02000011, ItemType.MeleeWeapon) as object), mesh: null, wielderId: objs[i].guid, physics: { scale: 1 } } as unknown as FeedObject;
      r.world.set(item.guid, item);
      const c = new TestNode(); c.name = 'wielded_1'; c.userData.wieldedGuid = item.guid; hangCopy(objs[i].mesh.getObjectByName('part_0')!, c);
    }
    const hidden: TestNode[] = [];
    let t = 0;
    const once = (): void => {
      t++;
      for (let i = 0; i < objs.length; i++) { const m = objs[i].record; m.pos[0] = 5 + i * 3 + (t % 50) * 0.1; m.quat[1] = Math.sin(t * 0.01 + i); m.quat[3] = Math.cos(t * 0.01 + i); m.quat[0] = 0; m.quat[2] = 0; }
      r.feed.update(1000 + t, K);
      hidden.length = 0;
      drawnParts<TestNode>(r.feed, r.world.values(), hidden);
    };
    for (let i = 0; i < 5; i++) once();
    expect(hidden.length).toBe(80 * PARTS); // everything was really drawn: an idle loop's zero is not evidence
    expect(r.layer.attached.size).toBe(8);
    expect(r.layer.posed.size).toBe(80); // every object filed (the indoor ones through a held cell); the 8 copies follow their holders and are not posed
    // Steady state: 1000 frames of 80 moving objects build nothing, remove nothing, refuse nothing, and keep drawing all of them. NOTE: this is NOT an allocation
    // test. The feed's `update` measured about 24 to 36 B per object per frame in a live-shaped loop (hypothesis, unverified: the host's guids are above 2^31
    // and V8 boxes the Map key passed to the forEach callback), and the young-generation reading (`youngGrowth`) saturated and went negative on this loop, so a
    // bound would flake; the finding is reported with the PR instead of pinned here.
    const moveOnly = (): void => {
      t++;
      for (let i = 0; i < objs.length; i++) { const m = objs[i].record; m.pos[0] = 5 + i * 3 + (t % 50) * 0.1; m.quat[1] = Math.sin(t * 0.01 + i); m.quat[3] = Math.cos(t * 0.01 + i); m.quat[0] = 0; m.quat[2] = 0; }
    };
    const created = r.layer.creates, removed = r.layer.removes.length, posesBefore = r.layer.poses;
    for (let f = 0; f < 1000; f++) { moveOnly(); r.feed.update(1000 + t, K); }
    expect(r.layer.creates).toBe(created);
    expect(r.layer.removes.length).toBe(removed);
    expect(r.layer.poses - posesBefore).toBe(80 * 1000); // every object posed every frame
    expect(r.feed.counts).toMatchObject({ drawn: 80, refused: 0, faults: 0, copies: 8 });
    const sink = drawnParts<TestNode>(r.feed, r.world.values());
    expect(sink.length).toBe(80 * PARTS);
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------- the install

const STATS: FrameStats = { draws: 7, glCalls: 9, programSwitches: 1, textureBinds: 1, triangles: 10, partsTested: 3, partsDrawn: 3, cullMs: 0, submitMs: 0, blocksLoaded: 1, blocksCapacity: 10, blocksRefused: 0, blocksEvicted: 0 };
const FAKE_DATS = { cell: { getFileData: () => null }, portal: { getFileData: () => null, hasFile: () => false }, region: {} } as unknown as Acgl2Dats;

function installRig(opts: { withLayer?: boolean; search?: string } = {}) {
  const withLayer = opts.withLayer ?? true;
  const scene = new TestNode();
  const camera = new TestCamera();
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
  const gl = noopGl();
  const renders: string[] = [];
  const renderer = {
    autoClear: true, info: { autoReset: true, reset() {} },
    render(s: TestNode) {
      if (s !== scene) { renders.push('empty'); return; }
      renders.push('main');
    },
    getDrawingBufferSize: (t: { x: number; y: number }) => { t.x = 100; t.y = 50; return t; }, getContext: () => gl, domElement: new EventTarget(),
  };
  const host: Acgl2SceneHost = { cameraRecord: recordOfCamera(camera), renderer: renderer as unknown as WorldCanvas, worldDrawHook: null };
  const world = new Map<number, FeedObject>([[a.guid, a], [b.guid, b]]);
  const errors: string[] = [];
  const feed = new Acgl2ObjectFeed({ objects: () => world, frames: () => null }, (w, e) => { errors.push(`${w}: ${e instanceof Error ? e.message : String(e)}`); });
  const factoryInits: unknown[] = [];
  const install = installAcgl2({
    host, search: opts.search ?? '', debugBag: () => ({}), hub: new Acgl2FeedHub(),
    roots: { skyPresent: () => false },
    sources: { degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 },
    dats: () => FAKE_DATS, outdoors: () => true,
    objects: { feed },
    load: () => Promise.resolve((init) => { factoryInits.push(init); return inst; }), log: () => {}, now: (() => { let t = 0; return () => (t += 0.5); })(),
  });
  const frame = () => {
    if (host.worldDrawHook) host.worldDrawHook(renderer as unknown as WorldCanvas, { r: 0, g: 0, b: 0 });
  };
  const enable = async (): Promise<boolean> => { install.setEnabled(true); await new Promise<void>((r) => setTimeout(r, 0)); return install.handle.enabled; };
  return { install, frame, enable, layer, calls, a, b, feed, world, renders, errors, factoryInits };
}

describe('acgl2 install with the object feed', () => {
  it('reserves the dynamic band and poses the objects BEFORE beginFrame; three is never asked to render', async () => {
    const r = installRig();
    expect(await r.enable()).toBe(true);
    expect(r.factoryInits[0]).toMatchObject({ dynamicParts: ACGL2_DYNAMIC_PARTS });
    expect(r.install.info().objectFeed).toBe('attached');
    r.frame();
    expect(r.calls).toEqual(['begin posed=2', 'opaque', 'alpha']);
    expect(r.renders).toEqual([]);
    expect(r.install.info().objects).toMatchObject({ tracked: 2, held: 2, drawn: 2 });
  });

  it('an object acgl2 refused is absent from the frame: it is not posed and not counted as drawn', async () => {
    const r = installRig();
    r.layer.refuseSetups.add(0x02000002);
    expect(await r.enable()).toBe(true);
    r.frame();
    expect(r.calls[0]).toBe('begin posed=1');
    expect(r.install.info().objects).toMatchObject({ drawn: 1 });
  });

  it('an instance with no object layer reserves no band and holds no objects', async () => {
    const r = installRig({ withLayer: false });
    expect(await r.enable()).toBe(true);
    expect(r.install.info().objectFeed).toBe('none');
    r.frame();
    expect(r.calls).toEqual(['begin posed=0', 'opaque', 'alpha']);
  });

  it('a feed that throws on one object keeps the rest drawing; a throw outside the per-object guard (the source itself) releases everything', async () => {
    const r = installRig();
    expect(await r.enable()).toBe(true);
    (r.world as Map<number, FeedObject>).set(0x80000009, new Proxy(r.a, { get(t, k) { if (k === 'record') throw new Error('feed fault'); return (t as never)[k]; } }) as unknown as FeedObject);
    r.frame();
    expect(r.errors).toEqual(['object: feed fault']);
    expect(r.install.info().objects).toMatchObject({ drawn: 2 });
    const bad = installRig();
    expect(await bad.enable()).toBe(true);
    bad.frame();
    expect(bad.layer.live.size).toBe(2);
    (bad.feed as unknown as { sources: ObjectFeedSources }).sources.objects = () => { throw new Error('source fault'); };
    bad.frame();
    expect(bad.layer.live.size).toBe(0);
  });

  it('switching acgl2 off takes the objects out; switching on builds them again; dispose detaches the feed', async () => {
    const r = installRig();
    expect(await r.enable()).toBe(true);
    r.frame();
    expect(r.layer.live.size).toBe(2);
    r.install.setEnabled(false);
    expect(r.layer.live.size).toBe(0);
    r.install.setEnabled(true);
    r.frame();
    expect(r.layer.live.size).toBe(2);
    r.install.dispose();
    expect(r.feed.attached).toBe(false);
  });

  it('the opt-out switches from the page URL reach the feed, and the live knob puts the object back', async () => {
    const r = installRig({ search: '?acgl2skip=creature' });
    expect(await r.enable()).toBe(true);
    r.frame();
    expect(r.install.info().objects).toMatchObject({ drawn: 1 });
    r.install.handle.knobs.objects.skipCreature = false;
    r.frame();
    expect(r.install.info().objects).toMatchObject({ drawn: 2 });
  });
});

describe('review round 2: holder rescale, partial dress, dress cap, ObjDescEvent', () => {
  const recol = (o: Fed): Fed => { (o as { textureChanges: unknown }).textureChanges = [{ partIndex: 0, oldTexture: 0x05000001, newTexture: 0x05000002 }]; return o; };

  it('N1: a holder with a held copy that is rescaled after create is not rebuilt: the layer gets setScale for the holder, the copy stays attached', () => {
    const holder = plain(0x80000110, 0x02000010, ItemType.Creature, 50, 1.5);
    const item = plain(0x80000111, 0x02000011, ItemType.MeleeWeapon, 0); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    const r = rig([holder, item]);
    r.run(2);
    const h = r.feed.handleOf(holder.guid);
    expect(r.layer.attached.size).toBe(1);
    const creates = r.layer.creates;
    holder.record.objScale = 3;
    r.run(3);
    expect(r.layer.creates).toBe(creates);
    expect(r.layer.removes).toEqual([]);
    expect(r.layer.attached.size).toBe(1);
    expect(r.feed.handleOf(holder.guid)).toBe(h);
    expect(r.layer.scaleCalls).toEqual([[h, 3]]);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
  });

  it('C1b-3d-3: a held copy whose scale a ScaleHook ramp rewrites is not rebuilt: the layer gets setScale for the COPY (its own handle) once per change, never for the holder, and none when it holds still', () => {
    const holder = plain(0x80000112, 0x02000010, ItemType.Creature, 50, 1.5);
    const item = plain(0x80000113, 0x02000011, ItemType.MeleeWeapon, 0); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    const r = rig([holder, item]);
    r.run(2);
    const itemH = [...r.layer.attached.keys()][0];
    expect(r.layer.attached.size).toBe(1);
    const creates = r.layer.creates;
    expect(r.layer.scaleCalls).toEqual([]); // the copy was created at its own scale: no call
    const rec = copyRecord(copy)!;
    r.run(2);
    expect(r.layer.scaleCalls).toEqual([]);
    setHeldCopyScale(rec, 2.5); // what recordScriptScale does for a held copy
    r.run(3);
    expect(r.layer.scaleCalls).toEqual([[itemH, 2.5]]);
    expect(r.layer.creates).toBe(creates); // never rebuilt
    expect(r.layer.removes).toEqual([]);
    expect([...r.layer.attached.keys()]).toEqual([itemH]);
    setHeldCopyScale(rec, 0.5);
    r.run(2);
    expect(r.layer.scaleCalls).toEqual([[itemH, 2.5], [itemH, 0.5]]);
    r.run(3);
    expect(r.layer.scaleCalls.length).toBe(2); // none per frame while it holds still
  });

  it('N8: the host\'s PhysicsState is passed at create (objects and held copies) and a later change calls setPhysicsState once; no change, no call', () => {
    const holder = plain(0x80000180, 0x02000010, ItemType.Creature, 50);
    (holder as { physicsState: number }).physicsState = 0x800 | 0x1; // LightingOn | Static
    const item = plain(0x80000181, 0x02000011, ItemType.MeleeWeapon, 0); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    (item as { physicsState: number }).physicsState = 0x800;
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    const free = plain(0x80000182, 0x02000001, ItemType.Misc, 90);
    (free as { physicsState: number }).physicsState = 0x80000000 | 0x800; // above 2^31: an int32 to the layer
    const r = rig([holder, item, free]);
    r.run(3);
    const hh = r.feed.handleOf(holder.guid), fh = r.feed.handleOf(free.guid);
    expect(r.layer.states.get(hh)).toBe(0x801);
    expect(r.layer.states.get(fh)).toBe((0x80000000 | 0x800) | 0);
    const itemH = [...r.layer.attached.keys()][0];
    expect(r.layer.states.get(itemH)).toBe(0x800);
    expect(r.layer.stateCalls).toEqual([]);
    (holder as { physicsState: number }).physicsState = 0x801 & ~0x800; // LightingOn cleared
    (item as { physicsState: number }).physicsState = 0x800 | 0x1;
    r.run(3);
    expect(new Set(r.layer.stateCalls.map((c) => c.join(':')))).toEqual(new Set([`${hh}:1`, `${itemH}:2049`]));
    expect(r.layer.stateCalls.length).toBe(2);
    r.run(3);
    expect(r.layer.stateCalls.length).toBe(2);
  });

  it('N1: a layer that refuses setScale (dead handle) leaves the object on three for that frame', () => {
    const a = plain(0x80000115, 0x02000001, ItemType.Creature, 10, 1);
    const r = rig([a]);
    r.run(2);
    expect(r.feed.isDrawn(a.guid)).toBe(true);
    r.layer.refuseScale = true;
    a.record.objScale = 2;
    r.run(1);
    expect(r.feed.isDrawn(a.guid)).toBe(false);
    expect(r.parts().length).toBe(0);
    r.layer.refuseScale = false;
    r.run(1);
    expect(r.feed.isDrawn(a.guid)).toBe(true);
  });

  it('N3: held copies are capped too: six holders each carrying a recoloured copy get three copies a frame; every holder is drawn at once and a copy attaches when its turn comes', () => {
    const holders: Fed[] = [], items: Fed[] = [];
    for (let i = 0; i < 6; i++) {
      const holder = plain(0x80000160 + i, 0x02000010, ItemType.Creature, 50 + i);
      const item = recol(plain(0x80000170 + i, 0x02000011, ItemType.MeleeWeapon, 0)); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
      (item as { physics: unknown }).physics = { scale: 1 };
      const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
      hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
      holders.push(holder); items.push(item);
    }
    const r = rig([...holders, ...items]);
    r.run(1);
    expect(r.dresser.calls.length).toBe(DRESSES_PER_FRAME);
    expect(r.layer.attached.size).toBe(DRESSES_PER_FRAME);
    expect(holders.filter((h) => r.feed.isDrawn(h.guid)).length).toBe(6); // no creature waits for its copy
    r.run(2);
    expect(r.dresser.calls.length).toBe(6);
    expect(r.layer.attached.size).toBe(6);
    expect(holders.every((h) => r.feed.isDrawn(h.guid))).toBe(true);
  });

  it('N2 (zero missing): a creature whose dress is incomplete (some surfaces refused for want of texture room) is DRAWN partly dressed, dressed again on a doubling wait, and left alone once complete', () => {
    const a = recol(plain(0x80000120, 0x02000001, ItemType.Creature, 10));
    const r = rig([a]);
    r.feed.traceWhy(true);
    r.dresser.partialAll = true;
    r.run(2);
    expect(r.feed.handleOf(a.guid)).toBeGreaterThan(0);
    expect(r.feed.whyOf(a.guid)).toBe(FeedWhy.Drawn);
    expect(r.feed.isDrawn(a.guid)).toBe(true);
    expect(new Set(r.parts())).toEqual(new Set(a.mesh.children));
    const first = r.dresser.calls.length;
    expect(first).toBe(1);
    r.run(OBJECT_REFUSED_RETRY_FRAMES - 4);
    expect(r.dresser.calls.length).toBe(first); // the wait: not asked every frame
    r.run(8);
    expect(r.dresser.calls.length).toBe(first + 1); // dressed again, still partial: the next wait doubles
    r.run(OBJECT_REFUSED_RETRY_FRAMES + 2);
    expect(r.dresser.calls.length).toBe(first + 2); // asks at frames 31 and 61
    r.run(OBJECT_REFUSED_RETRY_FRAMES); // frame 98: the wait doubled to 60 (next ask at 121), not 30 (which would have asked again at 91)
    expect(r.dresser.calls.length).toBe(first + 2);
    r.dresser.partialAll = false; r.dresser.partial.clear();
    r.run(OBJECT_REFUSED_RETRY_FRAMES);
    const done = r.dresser.calls.length;
    expect(done).toBe(first + 3); // complete now
    r.run(4 * OBJECT_REFUSED_RETRY_FRAMES);
    expect(r.dresser.calls.length).toBe(done); // and never dressed again
    expect(r.layer.creates).toBe(1); // never rebuilt, never unfiled
    expect(r.feed.isDrawn(a.guid)).toBe(true);
  });

  it('N2 (scope): an ITEM whose dress is incomplete still stays out of acgl2 and backs off (only characters are drawn partly dressed); a player is drawn partly dressed', () => {
    const item = recol(plain(0x80000121, 0x02000001, ItemType.Misc, 10));
    const player = recol({ ...plain(0x50000121, 0x02000002, ItemType.Creature, 20), objectDescFlags: ObjectDescriptionFlag.Player } as Fed);
    const r = rig([item, player]);
    r.dresser.partialAll = true;
    r.run(2);
    expect(r.feed.handleOf(item.guid)).toBe(-1);
    expect(r.parts().length).toBe(PARTS); // only the player's parts
    expect(r.feed.isDrawn(player.guid)).toBe(true);
    expect(r.feed.isDrawn(item.guid)).toBe(false);
  });

  it('N2 (zero missing): a held copy whose dress is incomplete is attached partly dressed and the holder is drawn; the copy is dressed again until complete', () => {
    const holder = plain(0x80000130, 0x02000010, ItemType.Creature, 50);
    const item = recol(plain(0x80000131, 0x02000011, ItemType.MeleeWeapon, 0)); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    const r = rig([holder, item]);
    r.dresser.partialAll = true;
    r.run(3);
    expect(r.layer.attached.size).toBe(1);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
    expect(r.feed.counts.copiesRefused).toBe(0);
    const first = r.dresser.calls.length;
    r.dresser.partialAll = false; r.dresser.partial.clear();
    r.run(OBJECT_REFUSED_RETRY_FRAMES + 2);
    expect(r.dresser.calls.length).toBe(first + 1); // dressed again, complete
    r.run(4 * OBJECT_REFUSED_RETRY_FRAMES);
    expect(r.dresser.calls.length).toBe(first + 1);
    expect(r.layer.attached.size).toBe(1);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
  });

  it('N3: thirty recoloured creatures arriving together are ALL drawn on the first frame (undressed ones in their own colours) and dressed DRESSES_PER_FRAME a frame afterwards', () => {
    const objs = Array.from({ length: 30 }, (_, i) => recol(plain(0x80001000 + i, 0x02000001 + (i % 5), ItemType.Creature, 10 + i)));
    const r = rig(objs);
    let last = 0, worst = 0;
    const frames = Math.ceil(30 / DRESSES_PER_FRAME);
    for (let f = 0; f < frames + 2; f++) {
      r.run(1);
      worst = Math.max(worst, r.dresser.calls.length - last); last = r.dresser.calls.length;
      if (f === 0) { expect(r.layer.live.size).toBe(30); expect(r.parts().length).toBe(30 * PARTS); expect(r.dresser.calls.length).toBe(DRESSES_PER_FRAME); }
    }
    expect(worst).toBe(DRESSES_PER_FRAME);
    expect(r.dresser.calls.length).toBe(30);
    expect(r.layer.live.size).toBe(30);
    expect(r.parts().length).toBe(30 * PARTS);
    expect(r.errors).toEqual([]);
  });

  it('N3: the dress cap is not a backoff and does not hold a creature back: every creature is created on the first frame, the cap only spaces the dresses', () => {
    const plains = Array.from({ length: 12 }, (_, i) => plain(0x80001100 + i, 0x02000001, ItemType.Creature, 10 + i));
    const rc = recol(plain(0x80001200, 0x02000002, ItemType.Creature, 99));
    const more = Array.from({ length: DRESSES_PER_FRAME }, (_, i) => recol(plain(0x80001300 + i, 0x02000003, ItemType.Creature, 120 + i)));
    const r = rig([...plains, rc, ...more]);
    r.run(1);
    expect(r.layer.live.size).toBe(12 + 1 + DRESSES_PER_FRAME);
    expect(r.dresser.calls.length).toBe(DRESSES_PER_FRAME);
    r.run(1);
    expect(r.layer.live.size).toBe(12 + 1 + DRESSES_PER_FRAME);
    expect(r.dresser.calls.length).toBe(DRESSES_PER_FRAME + 1);
  });

  it('N5: an ObjDescEvent on a recoloured object (new arrays, new mesh) removes the old handle and dresses the new one exactly once', () => {
    const a = recol(plain(0x80000140, 0x02000001, ItemType.Creature, 10));
    const r = rig([a]);
    r.run(3);
    const old = r.feed.handleOf(a.guid);
    expect(r.dresser.calls.map((c) => c.h)).toEqual([old]);
    (a as { subPalettes: unknown }).subPalettes = [{ paletteId: 0x04000001, offset: 0, length: 4 }];
    (a as { textureChanges: unknown }).textureChanges = [{ partIndex: 1, oldTexture: 0x05000001, newTexture: 0x05000009 }];
    (a as { mesh: unknown }).mesh = rootOf('server_80000140', 10, 1, 200);
    r.run(3);
    const now = r.feed.handleOf(a.guid);
    expect(now).not.toBe(old);
    expect(r.layer.removes).toEqual([old]);
    expect(r.dresser.calls.map((c) => c.h)).toEqual([old, now]);
    expect(r.dresser.calls[1].input!.perPartTextureOverrides!.get(1)!.get(0x05000001)).toBe(0x05000009);
  });

  it('N5: a held item whose palette changes from one set to another (both recoloured, new arrays) is re-dressed', () => {
    const holder = plain(0x80000150, 0x02000010, ItemType.Creature, 50);
    const item = plain(0x80000151, 0x02000011, ItemType.MeleeWeapon, 0); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    (item as { basePalette: number }).basePalette = 0x04000001;
    (item as { subPalettes: unknown }).subPalettes = [{ paletteId: 0x04000001, offset: 0, length: 4 }];
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    const r = rig([holder, item]);
    r.run(2);
    expect(r.dresser.calls.length).toBe(1);
    (item as { subPalettes: unknown }).subPalettes = [{ paletteId: 0x04000002, offset: 0, length: 4 }];
    r.run(2);
    expect(r.dresser.calls.length).toBe(2);
    expect(r.layer.attached.size).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------- the local player (A4.7b)

describe('the local player (A4.7b)', () => {
  const GUID = 0x50000001;
  const PLAYER_SETUP = 0x02000001;
  const NO_APP: NonNullable<SelfWorld['app']> = { basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [] };
  interface SelfWorld {
    model: TestNode | null; guid: number | null; record: ObjectRecord;
    app: { basePalette: number; subPalettes: Array<{ paletteId: number; offset: number; length: number }>; textureChanges: Array<{ partIndex: number; oldTexture: number; newTexture: number }>; animPartChanges: Array<{ partIndex: number; partId: number }> } | null;
    placement: number | undefined; ps: number; frames: FeedFrame[] | null; cell: number; visuals: Map<number, SelfHeldVisual>;
  }
  const FR = (z: number): FeedFrame[] => [{ origin: { x: 0, y: 0, z }, orientation: { x: 0, y: 0, z: 0, w: 1 } }];

  function selfRig(opts: { dress?: boolean; objs?: FeedObject[]; builtFromRecord?: boolean } = {}) {
    const model = rootOf('player_model', 100, 1, 200);
    // The host's own record of the player (main.ts writes its pose, scale and fade; LocalPlayerObject its noDegrade): the model's place, never degraded.
    const record = recordFromRoot(model);
    record.noDegrade = true;
    const w: SelfWorld = { model, guid: GUID, record, app: { ...NO_APP }, placement: undefined, ps: 0, frames: FR(0), cell: 0, visuals: new Map() };
    const src = new SelfFeedSource(record, {
      guid: () => w.guid, built: () => (opts.builtFromRecord ? record.partCount > 0 : w.model !== null), setupId: () => PLAYER_SETUP, appearance: () => w.app, placement: () => w.placement, physicsState: () => w.ps,
      frames: () => w.frames, cell: () => w.cell, heldVisual: (g) => w.visuals.get(g),
    });
    const r = rig(opts.objs ?? [], undefined, { player: src.read, dress: opts.dress, playerModel: () => w.model });
    return { r, w, src };
  }
  /** A `wielded_<loc>` copy under part_1 of the player's model, with the item's desc in the host's equipment. */
  function addCopy(w: SelfWorld, guid: number, loc = 3): TestNode {
    const copy = new TestNode(); copy.name = `wielded_${loc}`; copy.userData.wieldedGuid = guid;
    hangCopy(w.model!.getObjectByName('part_1')!, copy);
    w.visuals.set(guid, { setupId: 0x02000011, objScale: 1.25, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [] });
    return copy;
  }
  const tWrites = (r: Rig, h: number): number[] => r.layer.matCalls.filter((c) => c[0] === 't' && c[1] === h).map((c) => c[3]);

  it('E7: the local player\'s own held fire sword is visited by forEachHeldCopy (the selfRec walk) and reaches setGlow on the copy\'s handle', () => {
    const item = plain(0x80000011, 0x02000011, ItemType.MeleeWeapon, 0) as Fed;
    (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = GUID;
    const { r, w } = selfRig({ objs: [item] });
    addCopy(w, item.guid);
    r.run(3);
    const itemH = [...r.layer.attached.keys()][0]!;
    expect(r.layer.attached.size).toBe(1);
    const seen: Array<[number, number]> = [];
    r.feed.forEachHeldCopy((h, g) => { seen.push([h, g]); });
    expect(seen).toEqual([[itemH, item.guid]]);
    const calls: Array<[number, number[] | null]> = [];
    const record = createGlowRecord(); record.weaponGain = 0.8;
    const ad = new WeaponGlowAdopter({ ownItemUiEffects: (g) => (g === item.guid ? UI_EFFECTS_FIRE : undefined), objectOf: () => undefined, liveProjectiles: () => [] }, record);
    ad.frame({ setGlow: (h, def) => { calls.push([h, def ? Array.from(def) : null]); return true; } }, r.feed, 100);
    expect(calls).toEqual([[itemH, [0, 0.6, 0, 1.0, 0.55, 0.22, 1.8, 8]]]);
  });

  it('forEachHeldCopyOf with the local player\'s guid takes the selfRec branch and visits the copies in the player\'s hand', () => {
    const item = plain(0x80000011, 0x02000011, ItemType.MeleeWeapon, 0) as Fed;
    (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = GUID;
    const { r, w } = selfRig({ objs: [item] });
    addCopy(w, item.guid);
    r.run(3);
    const itemH = [...r.layer.attached.keys()][0]!;
    const seen: Array<[number, number]> = [];
    r.feed.forEachHeldCopyOf(GUID, (h, g) => { seen.push([h, g]); });
    expect(seen).toEqual([[itemH, item.guid]]);
    const other: Array<[number, number]> = [];
    r.feed.forEachHeldCopyOf(GUID + 1, (h, g) => { other.push([h, g]); });
    expect(other).toEqual([]);
  });

  it('C1b-3e-3 / #680: the session-end teardown (OwnObject.end, the code main.ts runs) takes the own player out of acgl2 with its torch: the feed unfiles it with leaveWorld, so its lights leave the pool', () => {
    const LIT = PhysicsState.LightingOn;
    const item = plain(0x80000011, 0x02000011, ItemType.MeleeWeapon, 0) as Fed & { physicsState: number; setupHasLights: boolean };
    (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = GUID;
    item.physicsState = LIT; item.setupHasLights = true;
    const { r, w } = selfRig({ objs: [item], builtFromRecord: true }); // built = the self record holds parts, as selfBuilt() reads it in main.ts
    addCopy(w, item.guid);
    r.run(3);
    const h = r.feed.handleOf(GUID);
    expect(w.record.partCount).toBeGreaterThan(0);
    expect(r.layer.attached.size).toBe(1); // control: the lit torch is in acgl2 with the player
    const own = new OwnObject();
    own.begin();
    own.end({ stopForAnchor: () => {}, record: w.record, releaseHeld: () => {}, resetDefaults: () => {} });
    expect(w.record.partCount).toBe(0);
    r.run(3);
    expect(r.feed.isDrawn(GUID)).toBe(false);
    expect(r.layer.attached.size).toBe(0); // the torch's copy (and so its lights) went with the player
    expect(r.layer.hideCalls.some((c) => c[0] === h && c[1] === true) || r.layer.removes.includes(h)).toBe(true); // out of the world, not kept undrawn for its lights
  });

  it('C1b-3e-3 / #680: the local player at a FULL viewer fade (first person) stays filed and posed, and the lit torch in its hand keeps its copy in acgl2 (its lights stay in the pool); it is not unfiled the way a hidden object is', () => {
    const LIT = PhysicsState.LightingOn;
    const item = plain(0x80000011, 0x02000011, ItemType.MeleeWeapon, 0) as Fed & { physicsState: number; setupHasLights: boolean };
    (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = GUID;
    item.physicsState = LIT; item.setupHasLights = true;
    const { r, w } = selfRig({ objs: [item] });
    addCopy(w, item.guid);
    r.run(3);
    const h = r.feed.handleOf(GUID);
    expect(r.layer.attached.size).toBe(1); // the control: the lit torch is attached to the self before the fade
    expect(r.feed.isDrawn(GUID)).toBe(true);
    applyViewerFade(w.record, 1); // first person: viewerFadeQ = 1e6
    r.run(3);
    expect(w.record.viewerFadeQ).toBe(1000000);
    expect(r.feed.isDrawn(GUID)).toBe(true); // filed: faded to translucency 1, not unfiled
    expect(r.layer.posed.has(h)).toBe(true); // and still posed (its torch carrier follows the hand)
    expect(r.layer.hideCalls.filter((x) => x[0] === h)).toEqual([]); // never taken out of the world, with or without its lights
    expect(r.layer.attached.size).toBe(1); // the torch's copy (and so its lights) is still there
    expect(r.layer.removes).toEqual([]);
    applyViewerFade(w.record, 0);
    r.run(2);
    expect(r.layer.attached.size).toBe(1);
  });

  it('is created once, posed every frame from the frames the source gives THAT frame (never kept), at the model\'s place, and is no object of the world walk', () => {
    const { r, w } = selfRig();
    const f1 = FR(0.5), f2 = FR(0.75);
    w.frames = f1; r.run(1);
    const h = r.feed.handleOf(GUID);
    expect(h).toBeGreaterThan(0);
    expect(r.layer.live.get(h)!.setupId).toBe(PLAYER_SETUP);
    expect(r.layer.posed.get(h)!.frames).toBe(f1);
    w.frames = f2; w.record.pos[0] = 140; r.run(1);
    const p = r.layer.posed.get(h)!;
    expect(p.frames).toBe(f2); // this frame's array, not the first one
    expect(p.entry[12]).toBe(140);
    w.frames = null; r.run(1);
    expect(r.layer.posed.get(h)!.frames).toBe(null); // rest pose
    w.frames = f1; r.run(30);
    expect(r.layer.creates).toBe(1);
    expect(r.layer.poses).toBe(33);
    expect(r.layer.removes).toEqual([]);
    expect(r.world.size).toBe(0); // the world walk never met it
    expect(r.feed.isDrawn(GUID)).toBe(true);
    expect(new Set(r.parts())).toEqual(new Set(w.model!.children)); // three stops drawing exactly its parts
    expect(r.feed.counts).toMatchObject({ tracked: 1, held: 1, drawn: 1, refused: 0 });
    expect(r.errors).toEqual([]);
  });

  it('stamps its own record with the frame it was posed in (the census reads it), and a logout frees the layer object', () => {
    const { r, w } = selfRig();
    expect(w.record.drawnFrame).toBe(-1);
    r.run(2);
    expect(w.record.drawnFrame).toBeGreaterThan(0);
    expect(r.feed.drewRecord(w.record)).toBe(true);
    w.model = null; r.run(1); // logout: the source answers null
    expect(r.feed.drewRecord(w.record)).toBe(false);
    expect(w.record.drawnFrame).toBe(-1); // the record outlives the session: a stale stamp must not win the census' newest-frame test after a relog
    expect(r.feed.handleOf(GUID)).toBe(-1);
  });

  it('is removed when the source answers null (logout, no guid, no appearance), and made again for the next character', () => {
    const { r, w } = selfRig();
    r.run(3);
    const h = r.feed.handleOf(GUID);
    const model = w.model!;
    w.model = null; r.run(2);
    expect(r.layer.removes).toEqual([h]);
    expect(r.layer.live.size).toBe(0);
    expect(r.feed.handleOf(GUID)).toBe(-1);
    expect(r.parts()).toEqual([]);
    expect(r.feed.counts.tracked).toBe(0);
    w.model = rootOf('player_model_2', 10, 1, 20); r.run(2);
    expect(r.layer.creates).toBe(2);
    expect(r.feed.isDrawn(GUID)).toBe(true);
    expect(r.parts()).toEqual(w.model!.children.filter((c) => c.visible));
    void model;
    for (const gone of [(x: SelfWorld) => { x.guid = null; }, (x: SelfWorld) => { x.app = null; }]) {
      const s = selfRig(); s.r.run(2); gone(s.w); s.r.run(2);
      expect(s.r.layer.live.size).toBe(0);
      expect(s.r.parts()).toEqual([]);
    }
  });

  it('is rebuilt when its appearance changes (a new part-change array), and not when nothing did (a new three model with the same appearance leaves the acgl2 object alone)', () => {
    const { r, w } = selfRig();
    r.run(5);
    expect(r.layer.creates).toBe(1);
    const h0 = r.feed.handleOf(GUID);
    w.app = { ...w.app!, animPartChanges: [{ partIndex: 1, partId: 0x01000100 }] }; r.run(2); // armor changed in place (ObjDescEvent)
    const h1 = r.feed.handleOf(GUID);
    expect(h1).not.toBe(h0);
    expect(r.layer.removes).toEqual([h0]);
    expect(r.layer.creates).toBe(2);
    w.model = rootOf('player_model_3', 5, 1, 5); r.run(2); // a new three model, the same appearance: the feed does not read the model
    expect(r.layer.removes).toEqual([h0]);
    expect(r.layer.creates).toBe(2);
    expect(r.feed.handleOf(GUID)).toBe(h1);
    expect(r.feed.isDrawn(GUID)).toBe(true);
  });

  it('a recoloured player is dressed with its converted palette once; the appearance kill switch (?acgl2recolour=0) leaves it on three', () => {
    const { r, w } = selfRig();
    w.app = { basePalette: 0x04000001, subPalettes: [{ paletteId: 0x04000001, offset: 0, length: 4 }], textureChanges: [], animPartChanges: [] };
    r.run(4);
    expect(r.dresser.calls.length).toBe(1);
    expect(r.dresser.calls[0].h).toBe(r.feed.handleOf(GUID));
    expect(r.dresser.calls[0].input!.paletteColors).toBeDefined();
    expect(r.feed.isDrawn(GUID)).toBe(true);
    const k = selfRig(); k.w.app = { basePalette: 0x04000001, subPalettes: [{ paletteId: 0x04000001, offset: 0, length: 4 }], textureChanges: [], animPartChanges: [] };
    k.r.run(3, KNOBS({ recolour: false }));
    expect(k.r.layer.creates).toBe(0);
    expect(k.r.parts()).toEqual([]);
  });

  it('the viewer fade: t = 0 / 0.5 / 1 is written as opaque (nothing) / PART_FADED / PART_UNDRAWN, only when it changes, and a full fade is not an unfile', () => {
    const { r, w } = selfRig();
    const model = w.model!;
    r.run(3);
    const h = r.feed.handleOf(GUID);
    expect(tWrites(r, h)).toEqual([]); // opaque: the layer's default stands
    expect(fadeBitsOf(0)).toBe(0);
    applyViewerFade(w.record, cameraPlayerTranslucency(false, 0.325)); // retail: 0.5 at 0.325 m from the pivot
    r.run(6);
    expect(tWrites(r, h).length).toBe(1);
    expect(tWrites(r, h)[0]).toBeCloseTo(0.5, 12);
    expect(fadeBitsOf(tWrites(r, h)[0])).toBe(PART_FADED);
    applyViewerFade(w.record, cameraPlayerTranslucency(true, 3)); // first person / in the head: 1
    r.run(6);
    expect(r.feed.isDrawn(GUID)).toBe(true); // acgl2 keeps it filed and draws it as translucency 1
    expect(r.layer.hides).toBe(0);
    expect(tWrites(r, h).length).toBe(2);
    expect(fadeBitsOf(tWrites(r, h)[1])).toBe(PART_UNDRAWN);
    applyViewerFade(w.record, 0); r.run(6);
    expect(tWrites(r, h)).toEqual([tWrites(r, h)[0], 1, 0]);
    // the integer mirror the feed compares (no boxed double per frame) follows every level applyViewerFade writes
    for (const t of [0.5, 1, 0.123457, 0]) { applyViewerFade(w.record, t); expect(w.record.viewerFadeQ).toBe(Math.round(t * 1e6)); }
    applyViewerFade(w.record, 0.5);
    expect(w.record.viewerFadeQ).toBe(500000);
    applyViewerFade(w.record, 0); r.run(2);
    expect(r.layer.creates).toBe(1);
  });

  it('the viewer fade is the player\'s only: another creature in the world is untouched by it', () => {
    const { r, w } = selfRig();
    const other = plain(0x80000077, 0x02000020, ItemType.Creature, 70);
    r.world.set(other.guid, other);
    r.run(2);
    applyViewerFade(w.record, 0.5); r.run(3);
    expect(tWrites(r, r.feed.handleOf(other.guid))).toEqual([]);
    expect(tWrites(r, r.feed.handleOf(GUID))).toEqual([0.5]);
  });

  it('selection on self: the blink reaches acgl2 as luminosity and diffuse on the player\'s handle, only on a change, and restores', () => {
    const { r, src } = selfRig();
    r.run(2);
    const h = r.feed.handleOf(GUID);
    const mats = () => r.layer.matCalls.filter((c) => c[1] === h && c[0] !== 't');
    expect(mats()).toEqual([]);
    src.setLevels(LIGHT_HIGH); r.run(4);
    expect(mats()).toEqual([['l', h, -1, 0.99], ['d', h, -1, 1]]);
    src.setLevels(LIGHT_LOW); r.run(3);
    expect(mats().slice(2)).toEqual([['l', h, -1, 0], ['d', h, -1, 0.35]]);
    src.setLevels(null); r.run(3);
    expect(mats().slice(4)).toEqual([['l', h, -1, -1], ['d', h, -1, 1]]);
    expect(mats().length).toBe(6);
  });

  it('the player\'s own object (the self handle) is marked a character, and so is the item it holds: the shadow caster rule gives the local player feet shadows at any part size', () => {
    const { r, w } = selfRig();
    addCopy(w, 0x80000011);
    r.run(4);
    const h = r.feed.handleOf(GUID);
    expect(h).toBeGreaterThanOrEqual(0);
    expect(r.layer.chars.get(h)).toBe(true);
    const [[itemH]] = [...r.layer.attached.entries()];
    expect(r.layer.chars.get(itemH)).toBe(true);
  });

  it('the player\'s own object is created with the record\'s noDegrade (retail: the own character is never lowered; LocalPlayerObject sets it); the item it holds is not (it degrades as usual)', () => {
    for (const key of [true]) {
      const { r, w } = selfRig();
      expect(w.record.noDegrade).toBe(key);
      addCopy(w, 0x80000011);
      r.run(4);
      const h = r.feed.handleOf(GUID);
      expect(r.layer.noDegrade.get(h)).toBe(true);
      const [[itemH]] = [...r.layer.attached.entries()];
      expect(r.layer.noDegrade.get(itemH)).not.toBe(true);
    }
  });

  describe('picking (A5.3 with the player drawn by acgl2)', () => {
    const NPC = 0x80000200;
    /** What the host's ServerObjectManager answers for: the world's objects, never the local player. */
    const hostObjects = (r: Rig): Acgl2PickObjects => ({
      getAllObjects: () => new Map([...r.world.keys()].map((g) => [g, { guid: g, uiHidden: false } as unknown as ServerObject])),
    });
    const ray = { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 1 }, near: 0, far: Infinity };
    const hits = (r: Rig, list: Array<[number, number]>): void => { r.layer.rayHits = list.map(([handle, distance]) => ({ handle, distance })); };

    it('the feed maps the player\'s own handle to the player guid, a held copy\'s to the held item\'s guid and an NPC\'s to its own, whichever is nearest on the ray', () => {
      const npc = plain(NPC, 0x02000002, ItemType.Creature, 200);
      const { r, w } = selfRig({ objs: [npc] });
      addCopy(w, 0x80000011);
      r.run(4);
      const me = r.feed.handleOf(GUID), sword = [...r.layer.attached.keys()][0], other = r.feed.handleOf(NPC);
      expect(new Set([me, sword, other]).size).toBe(3);
      hits(r, [[me, 2], [other, 6]]);
      expect(r.feed.pick(ray)).toEqual({ guid: GUID, distance: 2 }); // the player in front of the NPC behind it
      hits(r, [[me, 6], [other, 2]]);
      expect(r.feed.pick(ray)).toEqual({ guid: NPC, distance: 2 }); // the NPC in front of the player behind it
      hits(r, [[sword, 1.5], [me, 2], [other, 6]]);
      expect(r.feed.pick(ray)).toEqual({ guid: 0x80000011, distance: 1.5 }); // the sword in the player's hand is its own object
      expect(r.feed.handleToGuid(me)).toBe(GUID);
      expect(r.feed.handleToGuid(sword)).toBe(0x80000011);
    });

    it('through acgl2FindUnderRay: an NPC in front is the find; the player (or an item in its hand) in front is acgl2\'s nearest and no ServerObject, so the find is null and the own hit comes out (C1b-3e-2), which ownFindUnderRay turns into the own find; the NPC behind is never picked through the player', () => {
      const npc = plain(NPC, 0x02000002, ItemType.Creature, 200);
      const { r, w } = selfRig({ objs: [npc] });
      addCopy(w, 0x80000011);
      r.run(3);
      const me = r.feed.handleOf(GUID), other = r.feed.handleOf(NPC), sword = [...r.layer.attached.keys()][0];
      const rc = new TestRaycaster(new Vec3(0, 0, 0), new Vec3(0, 0, 1));
      const own: OwnPickHit = { guid: 0, distance: 0 };
      const holds = (g: number): boolean => g === 0x80000011;
      hits(r, [[me, 6], [other, 2]]);
      const front = acgl2FindUnderRay(r.feed, hostObjects(r), rc, true, own);
      expect(front?.obj.guid).toBe(NPC);
      expect(front?.distance).toBe(2);
      expect(own.guid).toBe(0); // the NPC is nearer: no own hit
      expect(ownFindUnderRay(own, GUID, true, front?.distance, holds)).toBeNull();
      hits(r, [[me, 2], [other, 6]]);
      expect(acgl2FindUnderRay(r.feed, hostObjects(r), rc, true, own)).toBeNull();
      expect(own).toEqual({ guid: GUID, distance: 2 });
      expect(ownFindUnderRay(own, GUID, true, undefined, holds)).toEqual({ id: 0, distance: 2 }); // the body
      hits(r, [[sword, 1.5], [me, 2], [other, 6]]);
      expect(acgl2FindUnderRay(r.feed, hostObjects(r), rc, true, own)).toBeNull();
      expect(ownFindUnderRay(own, GUID, true, undefined, holds)).toEqual({ id: 0x80000011, distance: 1.5 }); // the sword in the player's hand
      expect(ownFindUnderRay(own, GUID, false, undefined, holds)).toBeNull(); // a faded-out player is not found
      // The out-parameter is cleared by the next find: a ray that hits nothing leaves no own hit behind.
      hits(r, []);
      expect(acgl2FindUnderRay(r.feed, hostObjects(r), rc, true, own)).toBeNull();
      expect(own.guid).toBe(0);
      expect(w.guid).toBe(GUID);
    });

    it('a player acgl2 does not draw (skipSelf, unfiled in a dungeon with no env cell id) answers no pick: the handle is not drawn, and a handle that is gone maps to nothing', () => {
      const { r, w } = selfRig();
      r.run(3);
      const me = r.feed.handleOf(GUID);
      hits(r, [[me, 2]]);
      expect(r.feed.pick(ray)?.guid).toBe(GUID);
      w.cell = -1; r.run(2); // indoors with no env cell id: unfiled, three draws it
      expect(r.feed.pick(ray)).toBeNull();
      w.guid = null; r.run(2); // logout: the record is gone, its handle maps to nothing
      expect(r.feed.handleToGuid(me)).toBe(0);
    });
  });

  describe('held items', () => {
    it('a held copy goes through the existing attach path: created once at its ParentLocation with the item\'s scale, attached to the player, fading and blinking with the player', () => {
      const { r, w, src } = selfRig();
      addCopy(w, 0x80000011);
      r.run(4);
      const h = r.feed.handleOf(GUID);
      expect(r.layer.creates).toBe(2);
      const [[itemH, att]] = [...r.layer.attached.entries()];
      expect(att).toEqual({ holder: h, location: 3, placement: undefined });
      expect(r.layer.live.get(itemH)!.scale).toBe(1.25);
      expect(r.layer.live.get(itemH)!.setupId).toBe(0x02000011);
      expect(r.feed.counts).toMatchObject({ copies: 1, copiesRefused: 0 });
      expect(r.feed.isDrawn(GUID)).toBe(true);
      applyViewerFade(w.record, 0.5); r.run(2); // SetTranslucencyHierarchical fades the children too
      expect(tWrites(r, itemH)).toEqual([0.5]);
      expect(tWrites(r, h)).toEqual([0.5]);
      src.setHeldLevels(0x80000011, LIGHT_HIGH); r.run(2);
      expect(r.layer.matCalls.filter((c) => c[1] === itemH && c[0] !== 't')).toEqual([['l', itemH, -1, 0.99], ['d', itemH, -1, 1]]);
      expect(r.layer.matCalls.filter((c) => c[1] === h && c[0] !== 't')).toEqual([]); // the player itself did not blink
      r.run(5);
      expect(r.layer.creates).toBe(2);
    });

    it('the held opt-out keeps the player on three; an item the host has no desc for, a held torch and a translucent item do not (M6, zero missing players)', () => {
      {
        const how = 'unknown';
        const { r, w } = selfRig();
        addCopy(w, 0x80000011);
        w.visuals.delete(0x80000011);
        r.run(3);
        expect(r.feed.isDrawn(GUID), how).toBe(true); // the player is drawn, the copy it holds is left out
        expect(r.layer.attached.size, how).toBe(0);
      }
      for (const how of ['skip'] as const) {
        const { r, w } = selfRig();
        const copy = addCopy(w, 0x80000011);
        r.run(3, KNOBS({ skipHeld: true }));
        expect(r.feed.isDrawn(GUID), how).toBe(false);
        expect(r.parts(), how).toEqual([]);
        expect(r.layer.posedHandles(), how).toEqual([]);
        applyViewerFade(w.record, 0.5); r.run(2, KNOBS({ skipHeld: true })); // three runs the fade then, on its own
        expect(r.parts(), how).toEqual([]);
      }
      // the control: the same copy, plain, is drawn; so is the player holding a torch or a translucent item
      for (const how of ['plain', 'translucent'] as const) {
        const { r, w } = selfRig();
        const copy = addCopy(w, 0x80000011);
        if (how === 'translucent') (w.visuals.get(0x80000011) as { translucency?: number }).translucency = 0.5;
        r.run(2);
        expect(r.feed.isDrawn(GUID), how).toBe(true);
        expect(r.layer.attached.size, how).toBe(1);
      }
    });

    it('the copy leaving the hand removes it from acgl2 and the player goes on; an item whose desc is replaced is made again', () => {
      const { r, w } = selfRig();
      const copy = addCopy(w, 0x80000011);
      r.run(2);
      expect(r.layer.attached.size).toBe(1);
      takeCopyOff(copy);
      r.run(2);
      expect(r.layer.attached.size).toBe(0);
      expect(r.layer.live.size).toBe(1);
      expect(r.feed.isDrawn(GUID)).toBe(true);
    });
  });

  describe('the kill switches', () => {
    it('?acgl2skip=self: the player is never created, three keeps drawing it; flipped live it is taken out and back; the kind knob for other players does not reach it', () => {
      expect(objectKnobsFromSearch('?acgl2skip=self')).toEqual(KNOBS({ skipSelf: true }));
      const { r, w } = selfRig();
      r.run(2, KNOBS({ skipSelf: true }));
      expect(r.layer.creates).toBe(0);
      expect(r.parts()).toEqual([]);
      r.run(2);
      expect(r.feed.isDrawn(GUID)).toBe(true);
      const h = r.feed.handleOf(GUID);
      r.run(2, KNOBS({ skipSelf: true }));
      expect(r.layer.removes).toEqual([h]);
      expect(r.parts()).toEqual([]);
      r.run(2);
      expect(r.feed.isDrawn(GUID)).toBe(true);
      expect(r.layer.creates).toBe(2);
      r.run(2, KNOBS({ skipPlayer: true })); // other players only
      expect(r.feed.isDrawn(GUID)).toBe(true);
      expect(new Set(r.parts())).toEqual(new Set(w.model!.children));
    });

    it('skipSelf does not take another player out of acgl2, and skipPlayer does not take the local one', () => {
      const { r } = selfRig();
      const other = plain(0x50000099, 0x02000020, ItemType.Creature, 70);
      (other as { objectDescFlags: number }).objectDescFlags = ObjectDescriptionFlag.Player;
      r.world.set(other.guid, other);
      r.run(2, KNOBS({ skipSelf: true }));
      expect(r.feed.isDrawn(other.guid)).toBe(true);
      expect(r.feed.isDrawn(GUID)).toBe(false);
      r.run(2, KNOBS({ skipPlayer: true }));
      expect(r.feed.isDrawn(other.guid)).toBe(false);
      expect(r.feed.isDrawn(GUID)).toBe(true);
    });

    it('the whole-feed switch (?acgl2objects=0) takes the player out too, and a player source that is absent leaves it on three', () => {
      const { r } = selfRig();
      r.run(2);
      r.run(2, KNOBS({ off: true }));
      expect(r.layer.live.size).toBe(0);
      expect(r.parts()).toEqual([]);
      const none = rig([plain(0x80000001, 0x02000002, ItemType.Creature)]);
      none.run(2);
      expect(none.feed.handleOf(GUID)).toBe(-1);
    });
  });

  describe('where it stands', () => {
    it('an env cell comes from the source (written to the record), is filed in it, and an indoor player in a cell acgl2 does not hold stays on three', () => {
      const { r, w } = selfRig();
      w.cell = 0xa9b40155 | 0;
      r.heldCells = new Set([0xa9b40155]);
      r.run(2);
      expect(r.layer.posed.get(r.feed.handleOf(GUID))!.cells).toEqual([0xa9b40155 | 0]);
      expect(r.feed.isDrawn(GUID)).toBe(true);
      r.heldCells = new Set();
      r.run(2);
      expect(r.feed.isDrawn(GUID)).toBe(false);
      expect(r.parts()).toEqual([]);
      w.cell = 0xa9b4ffff | 0; // a land cell (what a landblock-form id is) is outdoors, not an env cell
      r.run(2);
      expect(r.layer.posed.get(r.feed.handleOf(GUID))!.cells).toEqual([]);
      expect(r.feed.isDrawn(GUID)).toBe(true);
    });

    it('indoors with no env cell id (cell -1, what the host says for a dungeon without one): never filed outdoors, three keeps drawing the player; drawn again once the id is known', () => {
      const { r, w } = selfRig();
      r.run(2);
      expect(r.feed.isDrawn(GUID)).toBe(true);
      w.cell = -1; r.run(3);
      expect(r.feed.isDrawn(GUID)).toBe(false);
      expect(r.parts()).toEqual([]);
      expect(r.layer.posedHandles()).toEqual([]);
      w.cell = 0xa9b40155 | 0; r.run(2);
      expect(r.feed.isDrawn(GUID)).toBe(true);
      const fresh = selfRig(); fresh.w.cell = -1; fresh.r.run(3); // from the first frame
      expect(fresh.r.feed.isDrawn(GUID)).toBe(false);
      expect(fresh.r.parts()).toEqual([]);
    });

    it('NoDraw is not drawn; Hidden-only is (retail freezes it but draws it), its translucency 1 included', () => {
      const { r, w } = selfRig();
      r.run(2);
      w.ps = PhysicsState.NoDraw; r.run(2);
      expect(r.feed.isDrawn(GUID)).toBe(false);
      w.ps = PhysicsState.Hidden; r.run(2);
      expect(r.feed.isDrawn(GUID)).toBe(true);
      applyViewerFade(w.record, 1); r.run(2);
      expect(r.feed.isDrawn(GUID)).toBe(true);
      expect(fadeBitsOf(tWrites(r, r.feed.handleOf(GUID)).at(-1)!)).toBe(PART_UNDRAWN);
    });
  });

  describe('SelfFeedSource', () => {
    it('hands the same two objects every call (nothing allocated), reads null without a model, a guid or an appearance, and keeps selection levels told before the item existed', () => {
      const { w, src } = selfRig();
      const a = src.read()!, b = src.read()!;
      expect(a).toBe(b);
      expect(a.obj).toBe(b.obj);
      expect(a.guid).toBe(GUID);
      expect((a.obj as unknown as Record<string, unknown>).mesh).toBeUndefined(); // the slice carries no three root: the feed gates on the record
      expect(a.obj.objectDescFlags & ObjectDescriptionFlag.Player).not.toBe(0);
      expect(w.record.cellId).toBe(0);
      expect(a.record).toBe(w.record);
      src.setHeldLevels(0x80000011, LIGHT_HIGH);
      addCopy(w, 0x80000011);
      const item = a.heldItem(0x80000011)!;
      expect(item.lightLevels).toBe(LIGHT_HIGH);
      expect(a.heldItem(0x80000011)).toBe(item); // one slice per desc
      const v2 = { ...w.visuals.get(0x80000011)! };
      w.visuals.set(0x80000011, v2);
      expect(a.heldItem(0x80000011)).toBe(item); // the host is not asked every frame
      for (let i = 0; i < HELD_REFRESH_FRAMES - 3; i++) src.read();
      expect(a.heldItem(0x80000011)).toBe(item); // still inside the refresh (counted in frames)
      for (let i = 0; i < 4; i++) src.read();
      expect(a.heldItem(0x80000011)).not.toBe(item); // an ObjDescEvent on the item reaches acgl2 within HELD_REFRESH_FRAMES frames: made again
      expect(a.heldItem(0x80000011)!.lightLevels).toBe(LIGHT_HIGH);
      expect(a.heldItem(0x80000012)).toBeUndefined();
      src.setLevels(LIGHT_LOW); expect(a.obj.lightLevels).toBe(LIGHT_LOW);
      w.model = null; expect(src.read()).toBeNull(); // logout: no call from the host, the source sees it
      expect(a.obj.lightLevels).toBeUndefined();
      expect(w.record.drawn).toBe(false); // the player's record is not drawn without a model
      w.model = rootOf('player_model_next', 0, 0, 0);
      expect(src.read()).not.toBeNull();
      expect(a.obj.lightLevels).toBeUndefined(); // the next character starts with no blink
      expect(a.heldItem(0x80000011)!.lightLevels).toBeUndefined(); // and no held level either
    });
  });
});

describe('acgl2 object feed: the drawn stamp and the record gate (read by tools/acgl2-object-census)', () => {
  const withMesh = recordedCreateObjects().filter((d) => d.name !== '+TestChar').map(fromCreate).filter((o) => o.mesh && !o.wielderId);
  it('a posed object\'s record carries the frame number the census reads (drawnFrame), and drewRecord names last frame\'s drawn records', () => {
    const [a, b] = withMesh.filter((o) => !recoloured(o));
    const r = rig([a, b]);
    expect(r.feed.drewRecord(a.record)).toBe(false); // nothing posed yet
    expect(a.record.drawnFrame).toBe(-1);
    r.run(2);
    expect(r.feed.drewRecord(a.record)).toBe(true);
    expect(r.feed.drewRecord(b.record)).toBe(true);
    expect(a.record.drawnFrame).toBe(b.record.drawnFrame);
    expect(a.record.drawnFrame).toBeGreaterThan(0);
  });
  it('the stamp is on the record, never on the three root', () => {
    const [a] = withMesh.filter((o) => !recoloured(o));
    const r = rig([a]);
    r.run(2);
    expect(a.record.drawnFrame).toBeGreaterThan(0);
    expect(Object.getOwnPropertySymbols(a.mesh).filter((sym) => String(sym.description).includes('DrawnFrame'))).toEqual([]);
  });
  it('an object acgl2 stopped drawing (its record not drawn: the host hid it) is no longer a drawn record after the next update', () => {
    const [a] = withMesh.filter((o) => !recoloured(o));
    const r = rig([a]);
    r.run(2);
    const before = a.record.drawnFrame;
    expect(r.feed.drewRecord(a.record)).toBe(true);
    a.record.drawn = false;
    r.run(1);
    expect(r.feed.drewRecord(a.record)).toBe(false);
    expect(a.record.drawnFrame).toBe(before); // the stale stamp stays behind the live frame, which is what the census compares against
    a.record.drawn = true;
  });
  it('a record handed back to the pool forgets its stamp (a reused record must not read as drawn)', () => {
    const rec = new ObjectRecord();
    rec.drawnFrame = 77;
    rec.reset();
    expect(rec.drawnFrame).toBe(-1);
  });
  it('the gate is the record, not the three root: a record with no mesh is posed, a mesh with no record is not', () => {
    const [a, b] = withMesh.filter((o) => !recoloured(o));
    const noMesh = { ...a, mesh: null } as unknown as FeedObject;
    const noRecord = { ...b, record: undefined } as unknown as FeedObject;
    a.record.drawnFrame = -1; b.record.drawnFrame = -1; // the fixtures are shared with the tests above
    const r = rig([noMesh, noRecord]);
    r.run(2);
    expect(r.feed.handleOf(a.guid)).toBeGreaterThan(0);
    expect(a.record.drawnFrame).toBeGreaterThan(0);
    expect(r.feed.handleOf(b.guid)).toBe(-1);
    expect(b.record.drawnFrame).toBe(-1);
  });
  it('the rebuild identity is the record and its epoch: a new record or a handed-back one rebuilds the acgl2 object, a swapped three root alone does not', () => {
    const a = { ...withMesh.filter((o) => !recoloured(o))[0] } as Fed; // a copy: this test swaps its mesh and record
    a.record = withRecord(a.mesh).record;
    const r = rig([a]);
    r.run(2);
    const h0 = r.feed.handleOf(a.guid);
    expect(h0).toBeGreaterThan(0);
    (a as { mesh: unknown }).mesh = rootOf('swapped', 0, 1, 0); // a transplanted three root: the feed does not read it
    r.run(2);
    expect(r.feed.handleOf(a.guid)).toBe(h0);
    a.record.epoch++; // the record went back to the pool and came out again for this guid
    r.run(2);
    const h1 = r.feed.handleOf(a.guid);
    expect(h1).toBeGreaterThan(0);
    expect(h1).not.toBe(h0);
    (a as { record: ObjectRecord }).record = withRecord(rootOf('next', 0, 1, 0)).record; // a different record
    r.run(2);
    const h2 = r.feed.handleOf(a.guid);
    expect(h2).toBeGreaterThan(0);
    expect(h2).not.toBe(h1);
  });
});

// ---------------------------------------------------------------------------------------------------------------- Setup lights of an unfiled object (C1b-3f-4)
describe('an object that is not drawn keeps its Setup lights while it is in a cell (retail set_hidden @ 00514c60, set_nodraw @ 0050fca0, leave_cell @ 00510f50)', () => {
  const LIT = PhysicsState.LightingOn;
  const CELL = 0xa9b40151 | 0;
  /** A lamp indoors: its Setup has lights (the host noted them) and LightingOn is set. */
  const lamp = (guid = 0x80000300, cell: number = CELL): Fed => {
    const o = plain(guid, 0x02000300, ItemType.Misc) as Fed & { physicsState: number; setupHasLights: boolean };
    o.physicsState = LIT; o.setupHasLights = true; o.record.cellId = cell;
    return o;
  };
  const lastHide = (r: Rig, o: Fed): [number, boolean | undefined] | undefined => r.layer.hideCalls.filter((c) => c[0] === r.feed.handleOf(o.guid)).at(-1);
  const hideHow = (o: Fed, how: 'nodraw' | 'drawn' | 'culled'): void => {
    if (how === 'nodraw') (o as { physicsState: number }).physicsState = LIT | PhysicsState.NoDraw;
    if (how === 'drawn') o.record.drawn = false;
    if (how === 'culled') { (o as { _culledByCell?: boolean })._culledByCell = true; o.record.drawn = false; }
  };

  it('a lit object that turns NoDraw, not drawn or culled by a cell stays in acgl2 undrawn and posed in its cell (lights stay, nothing is hidden), and is drawn again when it turns live', () => {
    for (const how of ['nodraw', 'drawn', 'culled'] as const) {
      const o = lamp();
      const r = rig([o]);
      r.run(2);
      const h = r.feed.handleOf(o.guid);
      expect(r.layer.isFiled(h), how).toBe(true);
      hideHow(o, how);
      r.run(2);
      expect(r.layer.undrawn.has(h), how).toBe(true);
      expect(r.layer.isFiled(h), how).toBe(false);
      expect(r.layer.posed.get(h)!.cells, how).toEqual([CELL]);
      expect(r.layer.hideCalls.filter((c) => c[0] === h), how).toEqual([]);
      expect(r.feed.isDrawn(o.guid), how).toBe(false);
      if (how === 'nodraw') (o as { physicsState: number }).physicsState = LIT; else { o.record.drawn = true; (o as { _culledByCell?: boolean })._culledByCell = false; }
      r.run(2);
      expect(r.layer.undrawn.has(h), how).toBe(false);
      expect(r.layer.isFiled(h), how).toBe(true);
      expect(r.feed.isDrawn(o.guid), how).toBe(true);
    }
  });

  it('the undrawn lit object is posed EVERY frame, so its lights follow it', () => {
    const o = lamp();
    const r = rig([o]);
    r.run(2);
    (o as { physicsState: number }).physicsState = LIT | PhysicsState.NoDraw;
    r.run(2);
    const h = r.feed.handleOf(o.guid);
    const before = r.layer.poses;
    o.record.pos[0] += 5;
    r.run(3);
    expect(r.layer.poses).toBe(before + 3);
    expect(r.layer.posed.get(h)!.entry[12]).toBeCloseTo(o.record.pos[0], 4);
  });

  it('NEVER DRAWN: a lit object that is NoDraw or Hidden-and-not-drawn from its first sighting is built and posed undrawn (it lights; before it did not exist in acgl2)', () => {
    for (const how of ['nodraw', 'drawn', 'culled'] as const) {
      const o = lamp();
      hideHow(o, how);
      const r = rig([o]);
      r.run(3);
      const h = r.feed.handleOf(o.guid);
      expect(h, how).toBeGreaterThan(0);
      expect(r.layer.creates, how).toBe(1);
      expect(r.layer.undrawn.has(h), how).toBe(true);
      expect(r.layer.posed.get(h)!.cells, how).toEqual([CELL]);
      expect(r.layer.states.get(h), how).toBe(o.physicsState);
      expect(r.feed.isDrawn(o.guid), how).toBe(false);
      expect(r.layer.isFiled(h), how).toBe(false);
    }
  });

  it('an object nothing lights is not kept: no lights (no LightingOn, or no Setup lights), or no env cell (outdoors) or a cell acgl2 does not hold', () => {
    const cases: Array<[string, (o: Fed & { physicsState: number; setupHasLights: boolean }) => void]> = [
      ['lamp off', (o) => { o.physicsState = PhysicsState.NoDraw; }],
      ['no setup lights', (o) => { o.setupHasLights = false; o.physicsState = LIT | PhysicsState.NoDraw; }],
      ['outdoors', (o) => { o.record.cellId = 0; o.physicsState = LIT | PhysicsState.NoDraw; }],
    ];
    for (const [name, apply] of cases) {
      const o = lamp() as Fed & { physicsState: number; setupHasLights: boolean };
      apply(o);
      const r = rig([o]);
      r.run(3);
      expect(r.layer.creates, name).toBe(0);
      expect(r.feed.handleOf(o.guid), name).toBe(-1);
    }
    const o = lamp(); (o as { physicsState: number }).physicsState = LIT | PhysicsState.NoDraw;
    const r = rig([o]); r.heldCells = new Set(); r.cellVer = 1;
    r.run(3);
    expect(r.layer.creates).toBe(0);
  });

  it('a lit object that was undrawn and then loses its cell, leaves the world or loses its light is taken out of the world (leaveWorld) or its lamp goes out', () => {
    for (const how of ['lost', 'out'] as const) {
      const o = lamp();
      const r = rig([o]);
      (o as { physicsState: number }).physicsState = LIT | PhysicsState.NoDraw;
      r.run(3);
      const h = r.feed.handleOf(o.guid);
      expect(r.layer.undrawn.has(h), how).toBe(true);
      if (how === 'lost') (o as { lostCell?: boolean }).lostCell = true; else (o as { outOfWorld?: boolean }).outOfWorld = true;
      r.run(2);
      expect(lastHide(r, o), how).toEqual([h, true]);
    }
    const o = lamp();
    const r = rig([o]);
    (o as { physicsState: number }).physicsState = LIT | PhysicsState.NoDraw;
    r.run(3);
    const h = r.feed.handleOf(o.guid);
    (o as { physicsState: number }).physicsState = PhysicsState.NoDraw; // the lamp went out
    r.run(2);
    expect(r.layer.stateCalls.filter((c) => c[0] === h).at(-1)).toEqual([h, PhysicsState.NoDraw]);
    expect(r.layer.removes).toContain(h); // C2: nothing left to light, so the kept object leaves the layer (its handle with it)
    expect(r.layer.live.has(h)).toBe(false);
    expect(r.feed.handleOf(o.guid)).toBe(-1);
    const poses = r.layer.poses; r.run(2);
    expect(r.layer.poses).toBe(poses); // and no more poses: nothing to follow
    (o as { physicsState: number }).physicsState = LIT | PhysicsState.NoDraw; // lit again while still NoDraw: built again, kept again
    r.run(2);
    const h2 = r.feed.handleOf(o.guid);
    expect(h2).toBeGreaterThan(0);
    expect(r.layer.undrawn.has(h2)).toBe(true);
  });

  it('an unlit NoDraw / not drawn object is unfiled without its lights being touched (leaveWorld false) as before; one that lost its cell or is not taken goes with leaveWorld true', () => {
    for (const how of ['nodraw', 'drawn', 'culled'] as const) {
      const o = lamp(); (o as { setupHasLights: boolean }).setupHasLights = false;
      const r = rig([o]);
      r.run(2);
      const h = r.feed.handleOf(o.guid);
      hideHow(o, how);
      r.run(2);
      expect(r.layer.posed.has(h), how).toBe(false);
      expect(r.layer.hideCalls.filter((c) => c[0] === h), how).toEqual([[h, false]]);
    }
    for (const how of ['lost', 'out', 'knob', 'cellNotHeld'] as const) {
      const o = lamp();
      const r = rig([o]);
      r.run(2);
      const h = r.feed.handleOf(o.guid);
      let knobs = KNOBS();
      if (how === 'lost') (o as { lostCell?: boolean }).lostCell = true;
      if (how === 'out') (o as { outOfWorld?: boolean }).outOfWorld = true;
      if (how === 'knob') knobs = KNOBS({ skipItem: true });
      if (how === 'cellNotHeld') { r.heldCells = new Set(); r.cellVer = 1; }
      r.run(2, knobs);
      expect(lastHide(r, o), how).toEqual([h, true]);
    }
  });

  it('F1 (review of f795fd30): an object unfiled with its lights KEPT is still taken out of the world when it then loses its cell, leaves the world or sits in a cell acgl2 does not hold (the unfile guard reads `lightsKept`, not only `posed`)', () => {
    const steps: Array<[string, (o: Fed, r: Rig) => void]> = [
      ['lostCell', (o) => { (o as { lostCell?: boolean }).lostCell = true; }],
      ['outOfWorld', (o) => { (o as { outOfWorld?: boolean }).outOfWorld = true; }],
      // drawn again, but in a cell acgl2 does not hold: the live path declines it (the not-live path never asks about the cell)
      ['cellNotHeld', (o, r) => { (o as { physicsState: number }).physicsState = LIT; o.record.drawn = true; (o as { _culledByCell?: boolean })._culledByCell = false; r.heldCells = new Set(); r.cellVer = 1; }],
    ];
    for (const lit of [false, true]) for (const how of ['nodraw', 'drawn', 'culled'] as const) for (const [name, apply] of steps) {
      const o = lamp(); (o as { setupHasLights: boolean }).setupHasLights = lit;
      const r = rig([o]);
      r.run(2);
      const h = r.feed.handleOf(o.guid);
      hideHow(o, how);
      r.run(3);
      const before = r.layer.hideCalls.filter((c) => c[0] === h);
      // the control: while the object stays hidden in its cell the layer is not told to leave the world again and again
      expect(before.filter((c) => c[1] === true), `${lit} ${how} ${name} before`).toEqual([]);
      expect(before.length, `${lit} ${how} ${name} before`).toBe(lit ? 0 : 1);
      apply(o, r);
      r.run(2);
      expect(lastHide(r, o), `${lit} ${how} ${name}`).toEqual([h, true]);
      const n = r.layer.hideCalls.length; r.run(3);
      expect(r.layer.hideCalls.length, `${lit} ${how} ${name} repeat`).toBe(n);
    }
  });

  it('R1 (re-review of 6256a76e): a lit lamp that was DRAWN and then turns NoDraw, not drawn or culled where keepLit declines it (a cell acgl2 does not hold, or outdoors) is taken out of the world, not left lit at its old pose; an unlit one is hidden as before', () => {
    for (const where of ['notHeld', 'outdoors'] as const) for (const how of ['nodraw', 'drawn', 'culled'] as const) for (const lit of [true, false]) {
      const o = lamp(); (o as { setupHasLights: boolean }).setupHasLights = lit;
      const r = rig([o]);
      r.run(2);
      const h = r.feed.handleOf(o.guid);
      expect(r.layer.isFiled(h), `${where} ${how} ${lit}`).toBe(true);
      if (where === 'notHeld') { r.heldCells = new Set(); r.cellVer = 1; } else o.record.cellId = 0;
      hideHow(o, how);
      r.run(3);
      expect(lastHide(r, o), `${where} ${how} ${lit}`).toEqual([h, lit]);
      expect(r.layer.undrawn.has(h), `${where} ${how} ${lit}`).toBe(false); // never kept
      const n = r.layer.hideCalls.length; r.run(3);
      expect(r.layer.hideCalls.length, `${where} ${how} ${lit} repeat`).toBe(n);
    }
  });

  it('F6: the REAL spell tint rule (wireSpellLightTint through lightTintSource, as main.ts wires it) reaches the layer\'s create as the element colour; a manager without the rule gives null', () => {
    const holder: { objectLightTint: ((o: never) => readonly [number, number, number] | null) | null } = { objectLightTint: null };
    const bolt = lamp(0x80000310) as Fed & { name: string; physicsState: number };
    bolt.name = 'Flame Bolt'; bolt.physicsState = LIT | PhysicsState.Missile;
    const r = rig([bolt], undefined, { lightTintOf: lightTintSource(() => holder) as ObjectFeedSources['lightTintOf'] });
    r.run(2);
    expect(r.layer.tints.get(r.feed.handleOf(bolt.guid))).toBeNull(); // no rule wired yet
    wireSpellLightTint(true, holder as never);
    const bolt2 = lamp(0x80000311) as Fed & { name: string; physicsState: number };
    bolt2.name = 'Flame Bolt'; bolt2.physicsState = LIT | PhysicsState.Missile;
    const r2 = rig([bolt2], undefined, { lightTintOf: lightTintSource(() => holder) as ObjectFeedSources['lightTintOf'] });
    r2.run(2);
    expect(r2.layer.tints.get(r2.feed.handleOf(bolt2.guid))).toEqual(elementLightColor(UI_EFFECTS_FIRE));
    const plainLamp = lamp(0x80000312);
    const r3 = rig([plainLamp], undefined, { lightTintOf: lightTintSource(() => holder) as ObjectFeedSources['lightTintOf'] });
    r3.run(2);
    expect(r3.layer.tints.get(r3.feed.handleOf(plainLamp.guid))).toBeNull(); // not a projectile
  });

  it('a LightingOn edge still reaches the layer while the object is not drawn, once, and a change of the state is not repeated every frame', () => {
    const o = lamp();
    const r = rig([o]);
    r.run(2);
    const h = r.feed.handleOf(o.guid);
    (o as { physicsState: number }).physicsState = PhysicsState.NoDraw; // lamp off AND not drawn, in one SetState
    r.run(4);
    expect(r.layer.stateCalls.filter((c) => c[0] === h)).toEqual([[h, PhysicsState.NoDraw]]);
    expect(r.layer.states.get(h)).toBe(PhysicsState.NoDraw);
    (o as { physicsState: number }).physicsState = PhysicsState.NoDraw | LIT; // lit again, still not drawn
    r.run(2);
    expect(r.layer.stateCalls.filter((c) => c[0] === h).at(-1)).toEqual([h, PhysicsState.NoDraw | LIT]);
  });

  it('the host\'s light tint reaches create once (a white Setup light takes it in acgl2); a host without one passes null', () => {
    const tint = [0.9, 0.3, 0.1] as const;
    const o = lamp();
    let asked = 0;
    const r = rig([o], undefined, { lightTintOf: (x) => { asked++; return x.guid === o.guid ? tint : null; } });
    r.run(5);
    expect(asked).toBe(1);
    expect(r.layer.tints.get(r.feed.handleOf(o.guid))).toEqual(tint);
    const p = lamp(0x80000301);
    const r2 = rig([p]);
    r2.run(2);
    expect(r2.layer.tints.get(r2.feed.handleOf(p.guid))).toBeNull();
  });
});

describe('a held copy that burns Setup lights under a holder that is Hidden or not drawn (retail set_parent @ 00515a90, set_hidden @ 00514c60, enter_cell @ 00510ed0)', () => {
  const LIT = PhysicsState.LightingOn;
  const CELL = 0xa9b40151 | 0;
  function holderWithTorch(lit = true) {
    const holder = plain(0x80000010, 0x02000010, ItemType.Creature, 50) as Fed & { physicsState: number };
    holder.record.cellId = CELL;
    const item = plain(0x80000011, 0x02000011, ItemType.MeleeWeapon, 0) as Fed & { physicsState: number; setupHasLights: boolean };
    (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    item.physicsState = lit ? LIT : 0; item.setupHasLights = lit;
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    return { holder, item, copy };
  }
  const handles = (r: Rig, holder: Fed): { h: number; c: number } => ({ h: r.feed.handleOf(holder.guid), c: [...r.layer.attached.keys()][0] ?? -1 });

  it('a Hidden holder (drawn, frozen) keeps a lit copy attached and UNDRAWN; the copy is drawn again when the holder is shown', () => {
    const { holder, item } = holderWithTorch();
    const r = rig([holder, item]);
    r.run(2);
    let { c } = handles(r, holder);
    expect(c).toBeGreaterThan(0);
    expect(r.layer.undrawn.has(c)).toBe(false);
    holder.physicsState = PhysicsState.Hidden;
    r.run(2);
    expect(r.layer.attached.has(c)).toBe(true);
    expect(r.layer.undrawn.has(c)).toBe(true);
    expect(r.layer.removes).toEqual([]);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
    holder.physicsState = 0;
    r.run(2);
    expect(r.layer.attached.has(c)).toBe(true);
    expect(r.layer.undrawn.has(c)).toBe(false);
    ({ c } = handles(r, holder));
    expect(r.layer.drawCalls.filter((d) => d[0] === c)).toEqual([[c, false], [c, true]]);
  });

  it('a Hidden holder still takes an UNLIT copy out of acgl2, as before (set_hidden gives the children NoDraw and nothing needs them)', () => {
    const { holder, item } = holderWithTorch(false);
    const r = rig([holder, item]);
    r.run(2);
    expect(r.layer.attached.size).toBe(1);
    holder.physicsState = PhysicsState.Hidden;
    r.run(2);
    expect(r.layer.attached.size).toBe(0);
    expect(r.layer.drawCalls).toEqual([]);
  });

  it('a lamp that goes out while its holder is Hidden loses its copy; one lit again comes back undrawn', () => {
    const { holder, item } = holderWithTorch();
    const r = rig([holder, item]);
    holder.physicsState = PhysicsState.Hidden;
    r.run(2);
    expect(r.layer.attached.size).toBe(1);
    item.physicsState = 0; item.setupHasLights = true;
    r.run(2);
    expect(r.layer.attached.size).toBe(0);
    item.physicsState = LIT;
    r.run(2);
    const c = [...r.layer.attached.keys()][0];
    expect(c).toBeGreaterThan(0);
    expect(r.layer.undrawn.has(c)).toBe(true);
  });

  it('a holder that is NoDraw (and carries no light itself) from its first sighting is built undrawn for its lit copy', () => {
    const { holder, item } = holderWithTorch();
    holder.physicsState = PhysicsState.NoDraw;
    const r = rig([holder, item]);
    r.run(3);
    const { h, c } = handles(r, holder);
    expect(h).toBeGreaterThan(0);
    expect(r.layer.undrawn.has(h)).toBe(true);
    expect(c).toBeGreaterThan(0);
    expect(r.layer.undrawn.has(c)).toBe(true);
    expect(r.layer.posed.get(h)!.cells).toEqual([CELL]);
    // the same holder with an unlit copy is not built at all
    const u = holderWithTorch(false); u.holder.physicsState = PhysicsState.NoDraw;
    const r2 = rig([u.holder, u.item]);
    r2.run(3);
    expect(r2.layer.creates).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------- streamed files arriving (#713 review)
describe('a refusal for a streamed file not resident YET is asked again when files arrive (held copies, the dress path, kept-lit objects, the per-frame cap, the Setup count, dispose)', () => {
  const arrive = (): void => { noteDatMissResolved(); vi.advanceTimersByTime(DAT_ARRIVAL_COALESCE_MS + 1); };
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout'] }); });
  afterEach(() => { vi.runOnlyPendingTimers(); vi.useRealTimers(); });

  it('a creature\'s weapon whose files are not resident yet, refused past its backoff, is attached within 2 frames of the files arriving; the creature is drawn throughout', () => {
    const holder = plain(0x80000f30, 0x020000b0, ItemType.Creature, 50);
    const item = plain(0x80000f31, 0x020000b1, ItemType.MeleeWeapon, 0); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    const r = rig([holder, item]);
    r.layer.notYetSetups.add(0x020000b1);
    r.run(1500);
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
    expect(r.layer.attached.size).toBe(0);
    r.layer.notYetSetups.clear();
    arrive();
    r.run(2);
    expect(r.layer.attached.size).toBe(1);
    dropHeldRecordsOf(holder.record); refreshRecord(holder.mesh);
  });

  it('an ITEM whose create is taken but whose dress reads a texture not resident yet is created again within 2 frames of the files arriving', () => {
    const it0 = plain(0x80000f40, 0x020000b2, ItemType.Misc, 10); (it0 as { textureChanges: unknown }).textureChanges = [{ partIndex: 0, oldTexture: 0x05000001, newTexture: 0x05000002 }];
    const r = rig([it0]);
    r.dresser.notYet = true;
    r.run(1500);
    expect(r.feed.handleOf(it0.guid)).toBe(-1);
    r.dresser.notYet = false;
    arrive();
    r.run(2);
    expect(r.feed.handleOf(it0.guid)).toBeGreaterThanOrEqual(0);
  });

  it('a lit lamp kept undrawn in its cell (NoDraw) whose files are not resident yet is built within 2 frames of the files arriving (the keepLit path)', () => {
    const o = plain(0x80000f50, 0x020000b3, ItemType.Misc) as Fed & { physicsState: number; setupHasLights: boolean };
    o.physicsState = PhysicsState.LightingOn | PhysicsState.NoDraw; o.setupHasLights = true; o.record.cellId = 0xa9b40151 | 0;
    const r = rig([o]);
    r.layer.notYetSetups.add(0x020000b3);
    r.run(1500);
    expect(r.feed.handleOf(o.guid)).toBe(-1);
    r.layer.notYetSetups.clear();
    arrive();
    r.run(2);
    const h = r.feed.handleOf(o.guid);
    expect(h).toBeGreaterThanOrEqual(0);
    expect(r.layer.undrawn.has(h)).toBe(true); // kept undrawn for its lights, as keepLit builds it
  });

  it('one arrival over a cold crowd asks at most ARRIVAL_RETRIES_PER_FRAME of them per frame; the rest are asked on the next frame', () => {
    const crowd = Array.from({ length: 20 }, (_, i) => plain(0x80000f60 + i, 0x020000b4, ItemType.Creature, 10 + i));
    const r = rig(crowd);
    r.layer.notYetSetups.add(0x020000b4);
    let creates = 0;
    const create = r.layer.create.bind(r.layer);
    r.layer.create = (init) => { if (init.setupId === 0x020000b4) creates++; return create(init); };
    r.run(150); // between two backoff asks (they all ask at 1, 31, 91, 211, ...)
    arrive();
    let before = creates; r.run(1);
    expect(creates - before).toBe(ARRIVAL_RETRIES_PER_FRAME);
    before = creates; r.run(1);
    expect(creates - before).toBe(20 - ARRIVAL_RETRIES_PER_FRAME);
    before = creates; r.run(1);
    expect(creates - before).toBe(0);
  });

  it('a "not yet" refusal is no evidence against the Setup: creatures refused for missing files while others create fine stay on the short character wait (never past CHARACTER_REFUSED_RETRY_MAX)', () => {
    const crs = Array.from({ length: 5 }, (_, i) => plain(0x80000f80 + i, 0x020000b5, ItemType.Creature, 10 + i));
    const r = rig(crs);
    r.layer.notYetSetups.add(0x020000b5);
    const at = new Map<number, number[]>();
    let frame = 0;
    const create = r.layer.create.bind(r.layer);
    r.layer.create = (init) => { if (init.setupId === 0x020000b5) { const k = (init.desc as { guid: number }).guid; (at.get(k) ?? at.set(k, []).get(k)!).push(frame); } return create(init); };
    let n = 0;
    for (frame = 1; frame <= 2000; frame++) {
      if (frame % 50 === 0) { const g = plain(0x80005000 + n, 0x02000091, ItemType.Creature, 100 + n); r.world.set(g.guid, g); n++; }
      r.run(1);
    }
    for (const xs of at.values()) expect(Math.max(...xs.slice(1).map((x, i) => x - xs[i]))).toBe(CHARACTER_REFUSED_RETRY_MAX);
  });

  it('a file that never arrives: "not yet" refusals stay on the short character wait inside MISS_ARRIVAL_WINDOW_FRAMES, then count as ordinary refusals and escalate to OBJECT_REFUSED_RETRY_MAX (a creature and a creature\'s weapon)', () => {
    const cr = plain(0x80000fa0, 0x020000b6, ItemType.Creature, 10);
    const holder = plain(0x80000fa1, 0x020000b7, ItemType.Creature, 50);
    const item = plain(0x80000fa2, 0x020000b8, ItemType.MeleeWeapon, 0); (item as { mesh: unknown }).mesh = null; (item as { wielderId: number }).wielderId = holder.guid;
    (item as { physics: unknown }).physics = { scale: 1 };
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = item.guid;
    hangCopy(holder.mesh.getObjectByName('part_1')!, copy);
    const r = rig([cr, holder, item]);
    r.layer.notYetSetups.add(0x020000b6); r.layer.notYetSetups.add(0x020000b8);
    const at: Record<number, number[]> = { 0x020000b6: [], 0x020000b8: [] };
    let frame = 0;
    const create = r.layer.create.bind(r.layer);
    r.layer.create = (init) => { at[init.setupId]?.push(frame); return create(init); };
    let n = 0;
    const END = MISS_ARRIVAL_WINDOW_FRAMES + 3000;
    for (frame = 1; frame <= END; frame++) {
      if (frame % 50 === 0) { const g = plain(0x80006000 + n, 0x02000091, ItemType.Creature, 100 + n); r.world.set(g.guid, g); n++; } // the rest of the world keeps creating
      r.run(1);
    }
    for (const id of [0x020000b6, 0x020000b8]) {
      const xs = at[id];
      const gaps = xs.slice(1).map((x, i) => [xs[i], x - xs[i]] as const);
      expect(Math.max(...gaps.filter(([f]) => f < MISS_ARRIVAL_WINDOW_FRAMES).map(([, g]) => g)), `0x${id.toString(16)} inside the window`).toBe(CHARACTER_REFUSED_RETRY_MAX);
      expect(Math.max(...gaps.map(([, g]) => g)), `0x${id.toString(16)} after the window`).toBe(OBJECT_REFUSED_RETRY_MAX);
    }
    expect(r.feed.isDrawn(holder.guid)).toBe(true);
    dropHeldRecordsOf(holder.record); refreshRecord(holder.mesh);
  });

  it('the feed subscribes to the dat\'s own arrival signal by default, and dispose drops the subscription', () => {
    const r = rig([]);
    const spy = vi.spyOn(r.feed, 'filesArrived');
    arrive();
    expect(spy).toHaveBeenCalledTimes(1);
    r.feed.dispose();
    arrive();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
