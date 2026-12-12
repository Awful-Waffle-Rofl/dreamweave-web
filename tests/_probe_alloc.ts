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


import { Acgl2CellFeedHub as _H } from '../packages/renderer/src/dreamweave/acgl2/cellFeed.ts';
describe('probe', () => {
  it('bisect', () => {
    const out: string[] = [];
    for (const variant of ['moveOnly', 'plain', 'frames', 'cells', 'cellsNoHeld', 'drawn0']) {
      const objs: Fed[] = [];
      for (let i = 0; i < 80; i++) {
        const o = plain(0x80000100 + i, 0x02000001 + (i % 7), ItemType.Creature, 5 + i * 3);
        if ((variant === 'cells' || variant === 'cellsNoHeld') && i % 5 === 0) o.mesh.userData.objCellId = (0xa9b40100 + i) >>> 0;
        objs.push(o);
      }
      const r = rig(objs, variant === 'cells' ? () => true : undefined);
      r.layer.record = false;
      const fr: FeedFrame[] = [0, 1].map((k) => ({ origin: { x: k, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }));
      if (variant === 'frames') for (const o of objs) r.frames.set(o.guid, fr);
      const K = KNOBS();
      let t = 0;
      const move = (): void => { t++; for (let i = 0; i < objs.length; i++) { const m = objs[i].mesh; m.position.x = 5 + i * 3 + (t % 50) * 0.1; m.quaternion.y = Math.sin(t * 0.01 + i); m.quaternion.w = Math.cos(t * 0.01 + i); } };
      const fn = variant === 'moveOnly' ? move : (): void => { move(); r.feed.update(1000 + t, K); };
      for (let i = 0; i < 5; i++) fn();
      out.push(variant + ' ' + youngGrowth(fn, 4000));
    }
    console.log('PROBE ' + out.join(' | '));
  });
});
