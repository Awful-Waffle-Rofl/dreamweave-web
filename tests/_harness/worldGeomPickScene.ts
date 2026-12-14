/**
 * Scenes and rays for the @ac/world-geom pick golden test (tests/verify-world-geom-pick.ts) and its generator
 * (tools/wg-pick-golden-gen.ts).
 *
 * The question: for a crowd of server objects (parts, held copies, the player's own model) and a ray, which object does
 * ServerObjectManager.pickAtScreenPos find, how far, and does PickOcclusion say the player is found first. The old answer
 * is read off the shipped three.js path: the real ServerObjectManager over real THREE meshes and a real Raycaster.
 *
 * Two scenes:
 *  - synthetic (always runs): hand-built boxes, tetrahedra, single- and double-sided quads, scaled and rotated roots, a
 *    held copy, a hidden object, a UI-hidden one, and the player's model;
 *  - real (needs the dats): ~40 real Setups of portal.dat placed as a crowd with a seeded generator, some holding real
 *    items, with the human as the player's own model.
 * Rays: a screen grid and aimed rays from two cameras (through the real SceneManager camera, mirror included), rays
 * down and across every object, rays that start inside an object, grazing and near/far-limited rays.
 *
 * This file imports nothing from the extraction: it must run at the pre-extraction commit.
 */
import * as THREE from 'three';
import { ObjectDescriptionFlag } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import type { DatDatabase } from '../../packages/dat-parser/src/DatDatabase.js';
import { MaterialFactory } from '../../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../../packages/renderer/src/models/SetupModelRenderer.js';
import { TextureManager } from '../../packages/renderer/src/models/TextureManager.js';
import { attachHeldChild, buildWieldedItemMesh, itemVisualDescOf } from '../../packages/renderer/src/models/WieldedItemVisual.js';
import { SceneManager } from '../../packages/renderer/src/scene/SceneManager.js';
import { ServerObjectManager } from '../../packages/renderer/src/world/ServerObjectManager.js';
import { selfHitUnderRay } from '../../packages/renderer/src/world/PickOcclusion.js';
import { ownBodyParts, pickRayOf } from '../../packages/renderer/src/world/OwnBodyPick.js';
import { nearestPartHit, occluderNearer } from '@ac/world-geom/pickGeom.js';
import { heldCopyGuidAt } from '../../packages/renderer/src/models/WieldedItemVisual.js';
import { setPickPrefilterOverride } from '../../packages/renderer/src/dreamweave/perf/pickRootPrefilter.js';
import { canon } from './worldGeomGolden.js';

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const SELF_GUID = 0x50000001;

/** One scene: the manager holding the crowd, the player's own model, and what the generator needs to aim rays. */
export interface PickScene {
  name: string;
  som: ServerObjectManager;
  /** The player's own model (not a server object): PickOcclusion's self rule runs against it. */
  self: THREE.Object3D;
  /** The server objects, in creation order, with their roots. */
  objects: Array<{ guid: number; root: THREE.Object3D }>;
  /** Where the crowd stands (three space). */
  center: THREE.Vector3;
  radius: number;
  /** A guid -> the guids its held copies resolve to (those known to the manager). */
  heldKnown: number[];
}

function makeSOM(): ServerObjectManager {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new ServerObjectManager({} as any, {} as any, { add: () => {}, remove: () => {} } as any);
}

function createData(guid: number, extra: Partial<CreateObjectData> = {}): CreateObjectData {
  return {
    guid, name: `obj${guid.toString(16)}`, weenieClassId: 1, itemType: 0x1,
    position: { landblock: 0xa9b40001, x: 0, y: 0, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 }, setupId: 0x02000001, motionTableId: 0, iconId: 0,
    physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
    containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0,
    validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0,
    uiEffects: 0, usable: 0, useRadius: 0.6,
    velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0,
    objScale: 1.0, translucency: 0, defaultScript: 0, defaultScriptIntensity: 1.0,
    iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0,
    ...extra,
  } as unknown as CreateObjectData;
}

interface Placed { guid: number; model: THREE.Object3D; pos: [number, number, number]; yaw: number; scale: number; scale3?: [number, number, number]; hidden?: boolean; uiHidden?: boolean }
interface HeldSpec { holder: number; guid: number; known: boolean }

/** Build the manager for placed models: every model becomes a server object, held copies are attached by the caller. */
function assemble(name: string, placed: Placed[], self: THREE.Object3D, selfPos: [number, number, number], heldKnown: number[], extraKnown: number[]): PickScene {
  const som = makeSOM();
  const models = new Map<number, THREE.Object3D>(placed.map((p) => [p.guid, p.model]));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (som as any).buildMesh = (d: CreateObjectData) => models.get(d.guid) ?? new THREE.Group();
  for (const p of placed) som.createObject(createData(p.guid, p.uiHidden ? { objectDescFlags: ObjectDescriptionFlag.UiHidden } : {}));
  for (const g of extraKnown) som.createObject(createData(g, { wielderId: 0, parentLocation: 1 } as Partial<CreateObjectData>));
  const objects: PickScene['objects'] = [];
  const min = new THREE.Vector3(Infinity, Infinity, Infinity), max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  for (const p of placed) {
    const root = som.getObject(p.guid)!.mesh!;
    root.position.set(...p.pos);
    root.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), p.yaw);
    if (p.scale3) root.scale.set(...p.scale3); else root.scale.setScalar(p.scale);
    root.visible = !p.hidden;
    root.updateMatrixWorld(true);
    objects.push({ guid: p.guid, root });
    min.min(root.position); max.max(root.position);
  }
  self.position.set(...selfPos);
  self.updateMatrixWorld(true);
  const center = min.clone().add(max).multiplyScalar(0.5);
  return { name, som, self, objects, center, radius: Math.max(8, min.distanceTo(max) / 2), heldKnown };
}

// ---------------------------------------------------------------- synthetic scene

const mat = (side: THREE.Side): THREE.Material => new THREE.MeshBasicMaterial({ side });

function quad(side: THREE.Side, w: number, h: number): THREE.Mesh {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-w, -h, 0, w, -h, 0, w, h, 0, -w, h, 0]), 3));
  g.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1));
  return new THREE.Mesh(g, mat(side));
}

function part(name: string, ...meshes: THREE.Mesh[]): THREE.Group {
  const p = new THREE.Group();
  p.name = name;
  for (const m of meshes) p.add(m);
  return p;
}

function boxAt(x: number, y: number, z: number, s: number, side: THREE.Side = THREE.FrontSide): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(s, s, s), mat(side));
  m.position.set(x, y, z);
  return m;
}

function tetraAt(x: number, y: number, z: number, r: number): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.TetrahedronGeometry(r), mat(THREE.FrontSide));
  m.position.set(x, y, z);
  m.rotation.set(0.4, 0.9, 0.2);
  return m;
}

function sphereAt(x: number, y: number, z: number, r: number): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.SphereGeometry(r, 10, 8), mat(THREE.DoubleSide));
  m.position.set(x, y, z);
  return m;
}


/** A mesh with three's own bounding box computed, so Mesh.raycast runs its local box test (the pure side gets it as `box`). */
function boxed(m: THREE.Mesh): THREE.Mesh { m.geometry.computeBoundingBox(); return m; }

/** A triangle soup with degenerate members: a zero-area triangle (two equal corners), a collinear one, a repeated index, and two real triangles. */
function degenerateMesh(side: THREE.Side): THREE.Mesh {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    -1, 0, 0, 1, 0, 0, 0, 1.2, 0,          // 0-2: a real triangle
    0.5, 0.2, 0, 0.5, 0.2, 0, 0.9, 0.7, 0, // 3-5: zero area (corners 3 and 4 equal)
    -0.9, 0.1, 0, 0, 0.1, 0, 0.9, 0.1, 0,  // 6-8: collinear
    0, 0.3, 0.2, 0.7, 0.3, 0.2, 0.3, 1.0, 0.2, // 9-11: a second real triangle, in front
  ]), 3));
  g.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0, 0, 1, 2, 2, 2]), 1));
  return new THREE.Mesh(g, mat(side));
}

function syntheticModel(i: number, rnd: () => number): THREE.Group {
  const root = new THREE.Group();
  const kind = i % 5;
  if (kind === 0) {
    root.add(part('part_0', boxAt(0, 1, 0, 1.2), boxAt(0, 2, 0, 0.6)));
  } else if (kind === 1) {
    const q = quad(i % 2 ? THREE.DoubleSide : THREE.FrontSide, 1, 1.5);
    q.position.y = 1.5;
    root.add(part('part_0', q, tetraAt(0, 0.5, 0, 0.6)));
  } else if (kind === 2) {
    root.add(part('part_0', sphereAt(0, 1, 0, 0.7)));
    const arm = part('part_1', boxAt(0.8, 1.4, 0, 0.3));
    arm.rotation.z = rnd();
    arm.scale.set(1, 1 + rnd(), 1);
    root.add(arm);
  } else if (kind === 3) {
    // A degrade-level style pair: both levels in the tree, one hidden (three raycasts hidden nodes).
    const near = boxAt(0, 1, 0, 1);
    const far = boxAt(0, 1, 0, 1.3);
    far.visible = false;
    root.add(part('part_0', near, far));
  } else {
    const flat = quad(THREE.FrontSide, 1.2, 1.2);
    flat.rotation.x = -Math.PI / 2;
    flat.position.y = 0.05;
    root.add(part('part_0', flat, boxAt(0, 1.1, 0, 0.5)));
  }
  return root;
}

export function buildSyntheticScene(): PickScene {
  const rnd = mulberry32(0x5eed1);
  const placed: Placed[] = [];
  for (let i = 0; i < 36; i++) {
    const gx = (i % 6) * 3.1 + rnd() * 1.4, gz = Math.floor(i / 6) * 3.1 + rnd() * 1.4;
    placed.push({
      guid: 0x80000100 + i, model: syntheticModel(i, rnd), pos: [gx, rnd() * 0.5, gz], yaw: rnd() * Math.PI * 2, scale: 0.6 + rnd() * 1.4,
      hidden: i === 7, uiHidden: i === 13 || i === 14,
    });
  }

  // Wider geometry for the three-equality proof: BackSide meshes, mirrored and non-uniformly scaled roots, degenerate
  // triangles, and meshes whose geometry has a computed boundingBox (Mesh.raycast's local box test).
  const backQuad = quad(THREE.BackSide, 1.2, 1.2); backQuad.position.y = 1.2;
  const backBox = boxed(boxAt(0, 1.0, 0, 1.4, THREE.BackSide));
  const mirror1 = new THREE.Group(); mirror1.add(part('part_0', boxed(tetraAt(0, 1, 0, 0.8)), boxAt(0.9, 0.5, 0, 0.5)));
  const mirror2 = new THREE.Group(); mirror2.add(part('part_0', quad(THREE.FrontSide, 1, 1), quad(THREE.DoubleSide, 0.6, 0.6)));
  (mirror2.children[0].children[0] as THREE.Mesh).position.set(0, 1, 0.3);
  (mirror2.children[0].children[1] as THREE.Mesh).position.set(0.4, 1.6, -0.2);
  const skew = new THREE.Group(); skew.add(part('part_0', boxed(boxAt(0, 1, 0, 1)), boxed(sphereAt(0.9, 1.6, 0, 0.5))));
  const degen = new THREE.Group(); degen.add(part('part_0', degenerateMesh(THREE.FrontSide), (() => { const m = degenerateMesh(THREE.DoubleSide); m.position.set(0, 0, -0.5); return m; })()));
  const back2 = new THREE.Group(); back2.add(part('part_0', boxed(tetraAt(0, 1, 0, 1)), (() => { const m = boxed(tetraAt(0, 1, 0, 0.5)); (m.material as THREE.Material).side = THREE.BackSide; return m; })()));
  const wide: Array<[number, THREE.Object3D, [number, number, number], number, [number, number, number]?]> = [
    [0x80000300, (() => { const g = new THREE.Group(); g.add(part('part_0', backQuad)); return g; })(), [22, 0, 2], 0.5],
    [0x80000301, (() => { const g = new THREE.Group(); g.add(part('part_0', backBox)); return g; })(), [22, 0, 6], 1.9],
    [0x80000302, mirror1, [22, 0, 10], 0.2, [-1, 1, 1]],
    [0x80000303, mirror2, [22, 0, 14], 1.1, [1, 1, -1.3]],
    [0x80000304, skew, [22, 0, 18], 0.7, [1.5, 0.6, 1.2]],
    [0x80000305, degen, [26, 0, 4], 2.4],
    [0x80000306, back2, [26, 0, 8], 0.9, [-0.8, 1.2, 1]],
  ];
  for (const [guid, model, pos, yaw, scale3] of wide) placed.push({ guid, model, pos, yaw, scale: 1, scale3 });
  // A holder with a held sword copy known to the manager, one unknown, and a nested copy.
  const holder = new THREE.Group();
  const hp = part('part_0', boxAt(0, 1, 0, 1));
  holder.add(hp);
  const sword = new THREE.Group(); sword.add(boxAt(0.2, 2, 0.1, 0.5));
  attachHeldChild(holder, hp, sword, 1, 0x80000f01);
  const stray = new THREE.Group(); stray.add(boxAt(-0.7, 1.2, 0, 0.4));
  attachHeldChild(holder, hp, stray, 2, 0x80000f02);
  const nested = new THREE.Group(); nested.add(boxAt(0.2, 2.6, 0.1, 0.3));
  attachHeldChild(holder, sword, nested, 1, 0x80000f03);
  placed.push({ guid: 0x80000200, model: holder, pos: [8, 0, 8], yaw: 0.3, scale: 1.1 });
  // A holder whose sword is UI-hidden: the sword is nothing found, not its holder.
  const holder2 = new THREE.Group();
  const hp2 = part('part_0', boxAt(0, 1, 0, 1));
  holder2.add(hp2);
  const sword2 = new THREE.Group(); sword2.add(boxAt(0.2, 2, 0.1, 0.6));
  attachHeldChild(holder2, hp2, sword2, 1, 0x80000f11);
  placed.push({ guid: 0x80000201, model: holder2, pos: [12, 0, 4], yaw: 2.1, scale: 1 });

  const self = new THREE.Group();
  const sp = part('part_0', boxAt(0, 1, 0, 1.1), sphereAt(0, 2, 0, 0.4));
  self.add(sp);
  const selfSword = new THREE.Group(); selfSword.add(boxAt(0.7, 1.4, 0, 0.5));
  attachHeldChild(self, sp, selfSword, 1, 0x80000f21);
  const scene = assemble('synthetic', placed, self, [9.5, 0, 6.5], [0x80000f01, 0x80000f03, 0x80000f11, 0x80000f21], [0x80000f01, 0x80000f03]);
  // The UI-hidden held sword: known to the manager, hidden by its flags.
  scene.som.createObject(createData(0x80000f11, { wielderId: 0x80000201, parentLocation: 1, physicsParentId: 0x80000201, objectDescFlags: ObjectDescriptionFlag.UiHidden } as Partial<CreateObjectData>));
  return scene;
}

// ---------------------------------------------------------------- real scene (dats)

/** Real Setups chosen by a fixed rule from portal.dat: holders with locations, items, and an even sample of the rest. */
const REAL_HOLDERS = [0x0200004e, 0x02000040, 0x02000038, 0x020004d6, 0x02000001];
const REAL_ITEMS = [0x020000a9, 0x02000124, 0x02000162, 0x020000ce];

export function buildRealScene(portal: DatDatabase): PickScene {
  const mf = new MaterialFactory(portal, new TextureManager(portal));
  const smr = new SetupModelRenderer(portal, new ModelRenderer(portal, mf));
  const rnd = mulberry32(0xa9b4);
  const ids = portal.listFileIds(0x02).sort((a, b) => a - b);
  const sample: number[] = [];
  for (let k = 0; k < 34; k++) sample.push(ids[Math.floor(((k + 0.5) * ids.length) / 34)]);
  const setups = [...REAL_HOLDERS, ...REAL_ITEMS, ...sample];
  const placed: Placed[] = [];
  const heldKnown: number[] = [];
  const extraKnown: number[] = [];
  let guid = 0x80001000;
  for (const setupId of setups) {
    let model: THREE.Object3D | null = null;
    try { model = smr.createSetupMeshWithOverrides(setupId); } catch { model = null; }
    if (!model) continue;
    const i = placed.length;
    // Holders hold an item at their first holding location; every other holder's item is known to the manager.
    if (REAL_HOLDERS.includes(setupId)) {
      const holder = smr.loadSetupModel(setupId)!;
      for (const [location, loc] of holder.holdingLocations) {
        const partNode = model.getObjectByName(`part_${loc.partId}`);
        if (!partNode) continue;
        const itemId = REAL_ITEMS[location % REAL_ITEMS.length];
        const item = buildWieldedItemMesh(smr, itemVisualDescOf({ setupId: itemId, objScale: 1 })!, 0, () => null);
        if (!item) continue;
        item.position.set(loc.frame.origin.x, loc.frame.origin.z, loc.frame.origin.y);
        item.quaternion.set(-loc.frame.orientation.x, -loc.frame.orientation.z, -loc.frame.orientation.y, loc.frame.orientation.w);
        const held = 0x80002000 + i * 16 + location;
        attachHeldChild(model, partNode, item, location, held);
        if (location % 2 === 0) { heldKnown.push(held); extraKnown.push(held); }
        if (location > 3) break;
      }
    }
    const gx = rnd() * 36, gz = rnd() * 36;
    placed.push({ guid: guid++, model, pos: [gx, rnd() * 0.4, gz], yaw: rnd() * Math.PI * 2, scale: 0.8 + rnd() * 0.8, hidden: i % 17 === 5, uiHidden: i % 19 === 8 });
  }
  const self = smr.createSetupMeshWithOverrides(0x02000001)!;
  const selfSword = buildWieldedItemMesh(smr, itemVisualDescOf({ setupId: REAL_ITEMS[0], objScale: 1 })!, 0, () => null);
  const sloc = smr.loadSetupModel(0x02000001)!.holdingLocations;
  const [location, loc] = [...sloc][0];
  if (selfSword) {
    selfSword.position.set(loc.frame.origin.x, loc.frame.origin.z, loc.frame.origin.y);
    selfSword.quaternion.set(-loc.frame.orientation.x, -loc.frame.orientation.z, -loc.frame.orientation.y, loc.frame.orientation.w);
    attachHeldChild(self, self.getObjectByName(`part_${loc.partId}`)!, selfSword, location, 0x80003001);
  }
  return assemble('real', placed, self, [18, 0, 18], heldKnown, extraKnown);
}

// ---------------------------------------------------------------- rays

export interface RayCase { name: string; origin: [number, number, number]; direction: [number, number, number]; near: number; far: number }

/** The mirrored world camera of a real SceneManager, looking from `eye` at `target`. */
function cameraRays(label: string, eye: THREE.Vector3, target: THREE.Vector3, cols: number, rows: number, w: number, h: number): RayCase[] {
  const sm = new SceneManager();
  sm.resize(w, h);
  sm.camera.position.copy(eye);
  sm.camera.lookAt(target);
  sm.camera.updateMatrixWorld(true);
  const out: RayCase[] = [];
  const rc = new THREE.Raycaster();
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const ndc = new THREE.Vector2(((c + 0.5) / cols) * 2 - 1, 1 - ((r + 0.5) / rows) * 2);
    rc.setFromCamera(ndc, sm.camera);
    out.push({ name: `${label} ${c},${r}`, origin: rc.ray.origin.toArray() as [number, number, number], direction: rc.ray.direction.toArray() as [number, number, number], near: rc.near, far: rc.far });
  }
  return out;
}

export function raysFor(scene: PickScene): RayCase[] {
  const c = scene.center, R = scene.radius;
  const out: RayCase[] = [];
  out.push(...cameraRays('high', new THREE.Vector3(c.x - R * 0.2, 14, c.z - R * 1.1), c, 24, 14, 1280, 720));
  out.push(...cameraRays('low', new THREE.Vector3(c.x + R * 1.2, 1.7, c.z + R * 0.3), new THREE.Vector3(c.x, 1, c.z), 20, 12, 1920, 1080));
  // Aimed at the player's own model (the self rule): a grid from the camera side, and a second from the far side.
  const sp = scene.self.position;
  out.push(...cameraRays('self-a', new THREE.Vector3(sp.x - 2.4, 2.4, sp.z - 2.8), new THREE.Vector3(sp.x, 1.0, sp.z), 20, 20, 1000, 1000));
  out.push(...cameraRays('self-b', new THREE.Vector3(sp.x + 1.6, 1.4, sp.z + 2.0), new THREE.Vector3(sp.x, 1.0, sp.z), 20, 20, 1000, 1000));
  const rnd = mulberry32(0xbeef);
  for (const o of scene.objects) {
    const p = o.root.position;
    out.push({ name: `down ${o.guid.toString(16)}`, origin: [p.x, 60, p.z], direction: [0, -1, 0], near: 0, far: Infinity });
    out.push({ name: `across ${o.guid.toString(16)}`, origin: [p.x - 40, 1.2, p.z], direction: [1, 0, 0], near: 0, far: Infinity });
    out.push({ name: `inside ${o.guid.toString(16)}`, origin: [p.x, p.y + 1, p.z], direction: [rnd() - 0.5, rnd() * 0.3, rnd() - 0.5], near: 0, far: Infinity });
    out.push({ name: `from-behind ${o.guid.toString(16)}`, origin: [p.x, 1.2, p.z + 40], direction: [0, 0, -1], near: 0, far: Infinity });
    out.push({ name: `limited ${o.guid.toString(16)}`, origin: [p.x, 30, p.z], direction: [0, -1, 0], near: 25, far: 29.5 });
    // Tilted rays toward a point on the object: oblique hits and near-grazes.
    const a = rnd() * Math.PI * 2;
    out.push({ name: `oblique ${o.guid.toString(16)}`, origin: [p.x + Math.cos(a) * 12, 6, p.z + Math.sin(a) * 12], direction: [-Math.cos(a), -0.45, -Math.sin(a)], near: 0, far: Infinity });
  }
  // The player's own spot, from the camera side and from above.
  const s = scene.self.position;
  for (const [k, d] of [['behind-self', [0, -0.3, -1]], ['above-self', [0, -1, 0]], ['side-self', [-1, -0.2, 0]]] as const) {
    out.push({ name: k, origin: [s.x - d[0] * 8, s.y + 1.2 - d[1] * 8, s.z - d[2] * 8], direction: [d[0], d[1], d[2]], near: 0, far: Infinity });
  }
  return out;
}

export function raycasterOf(c: RayCase): THREE.Raycaster {
  const dir = new THREE.Vector3(...c.direction).normalize();
  const rc = new THREE.Raycaster(new THREE.Vector3(...c.origin), dir, c.near, c.far);
  return rc;
}

// ---------------------------------------------------------------- the old answer

/** The old answer for one ray, as one canonical line: the pick, the self rule with and without a target, and the occluder rule. */
export function oldAnswerLine(scene: PickScene, c: RayCase, selfVisible: boolean): string {
  scene.self.visible = selfVisible;
  const rc = raycasterOf(c);
  setPickPrefilterOverride(false);
  const off = scene.som.pickAtScreenPos(rc);
  setPickPrefilterOverride(true);
  const on = scene.som.pickAtScreenPos(rc);
  setPickPrefilterOverride(null);
  const a = off ? `${off.obj.guid}@${canon(off.distance)}` : 'none';
  const b = on ? `${on.obj.guid}@${canon(on.distance)}` : 'none';
  if (a !== b) throw new Error(`${c.name}: the pick pre-filter changed the answer (${a} vs ${b})`);
  // The shipped own-body find: the player's model as plain parts (OwnBodyPick), cast with the pick's own distance as the comparison.
  const selfParts = selfVisible ? ownBodyParts(scene.self, (n) => heldCopyGuidAt(n as THREE.Object3D, scene.self)) : null;
  const pr = pickRayOf(rc);
  const selfHit = selfHitUnderRay(pr, selfParts, off?.distance);
  const selfAlone = selfHitUnderRay(pr, selfParts, undefined);
  const heldOnSelf = selfAlone ? selfAlone.id : 0;
  const target = off ? scene.som.getObject(off.obj.guid)?.mesh : undefined;
  const targetDistance = target ? rc.intersectObject(target, true)[0]?.distance : undefined;
  const occ = !!(selfParts && target && occluderNearer(nearestPartHit(pr, selfParts)?.distance, targetDistance));
  const finds = !!selfHitUnderRay(pr, selfParts, targetDistance);
  return [
    a,
    `self:${selfHit ? canon(selfHit.distance) : 'none'}`,
    `alone:${selfAlone ? `${canon(selfAlone.distance)}/${heldOnSelf}` : 'none'}`,
    `occ:${occ ? 1 : 0}${finds ? 1 : 0}`,
  ].join(' ');
}

/** Every ray's old answer, the player's model visible then hidden. */
export function oldAnswers(scene: PickScene): Record<string, string> {
  const out: Record<string, string> = {};
  const rays = raysFor(scene);
  for (const visible of [true, false]) for (const c of rays) out[`${visible ? 'v' : 'h'} ${c.name}`] = oldAnswerLine(scene, c, visible);
  scene.self.visible = true;
  return out;
}

export type { Placed, HeldSpec };
