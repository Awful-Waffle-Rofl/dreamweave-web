/**
 * Scenes and rays for the @ac/world-geom pick golden test (tests/verify-world-geom-pick.ts).
 *
 * The question: for a crowd of server objects (parts, held copies, the player's own model) and a ray, which object is found,
 * how far, and is the player found first. The pinned answers (tests/_harness/worldGeomPickGoldenValues.ts) were recorded from
 * the three.js path (the real ServerObjectManager over real THREE meshes and a real Raycaster) before that path was deleted (P5);
 * the scenes here are what the pure functions are fed (tests/_harness/worldGeomPickParts.ts). C14z+: the meshes are plain arrays and pose nodes (tests/_harness/plainScene.ts, three's geometry
 * and matrices bit for bit), the rays come from the camera RECORD (`rayThroughNdcInto`, pinned to three's setFromCamera by tests/verify-acgl2-pick-ray.ts).
 *
 * Two scenes:
 *  - synthetic (always runs): hand-built boxes, tetrahedra, single- and double-sided quads, scaled and rotated roots, a
 *    held copy, a hidden object, a UI-hidden one, and the player's model;
 *  - real (needs the dats): ~40 real Setups of portal.dat placed as a crowd with a seeded generator, some holding real
 *    items, with the human as the player's own model.
 * Rays: a screen grid and aimed rays from two cameras (through the real SceneManager camera, mirror included), rays
 * down and across every object, rays that start inside an object, grazing and near/far-limited rays.
 *
 */
import { Vec3 } from '@ac/world-geom/math/vec3obj.js';
import { rayThroughNdcInto } from '@ac/world-geom/cameraMatrices.js';
import type { PickRay } from '@ac/world-geom/pickGeom.js';
import { ObjectDescriptionFlag } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import type { DatDatabase } from '../../packages/dat-parser/src/DatDatabase.js';
import { MaterialFactory } from '../../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../../packages/renderer/src/models/SetupModelRenderer.js';
import { TextureManager } from '../../packages/renderer/src/models/TextureManager.js';
import { itemVisualDescOf } from '../../packages/renderer/src/models/WieldedItemVisual.js';
import { attachHeldChild, buildWieldedItemMesh } from './heldMeshOracle.js'; // the three held-copy kit now lives with its one user, the front-door preview (C1b-3d-3); C13c moved it to the test harness
import { SceneManager } from '../../packages/renderer/src/scene/SceneManager.js';
import { ServerObjectManager } from '../../packages/renderer/src/world/ServerObjectManager.js';
import {
  BackSide, DoubleSide, FrontSide, PlainMesh, PoseNode, boxGeometry, computeBoundingBox, lookAtQuat, sphereGeometry, tetrahedronGeometry,
} from './plainScene.js';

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
  self: PoseNode;
  /** The server objects, in creation order, with their roots. */
  objects: Array<{ guid: number; root: PoseNode }>;
  /** Where the crowd stands (three space). */
  center: Vec3;
  radius: number;
  /** A guid -> the guids its held copies resolve to (those known to the manager). */
  heldKnown: number[];
}

function makeSOM(): ServerObjectManager {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new ServerObjectManager({} as any, {} as any);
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

interface Placed { guid: number; model: PoseNode; pos: [number, number, number]; yaw: number; scale: number; scale3?: [number, number, number]; hidden?: boolean; uiHidden?: boolean }
interface HeldSpec { holder: number; guid: number; known: boolean }

/** Build the manager for placed models: every model becomes a server object, held copies are attached by the caller. */
function assemble(name: string, placed: Placed[], self: PoseNode, selfPos: [number, number, number], heldKnown: number[], extraKnown: number[]): PickScene {
  const som = makeSOM();
  for (const p of placed) som.createObject(createData(p.guid, p.uiHidden ? { objectDescFlags: ObjectDescriptionFlag.UiHidden } : {}));
  for (const g of extraKnown) som.createObject(createData(g, { wielderId: 0, parentLocation: 1 } as Partial<CreateObjectData>));
  const objects: PickScene['objects'] = [];
  const min = new Vec3(Infinity, Infinity, Infinity), max = new Vec3(-Infinity, -Infinity, -Infinity);
  for (const p of placed) {
    const root = p.model; // a server object has no scene node any more (C1b-3f-5): the fixture's own three model is the pick subject
    root.position.set(...p.pos);
    root.quaternion.setFromAxisAngle({ x: 0, y: 1, z: 0 }, p.yaw);
    if (p.scale3) root.scale.set(...p.scale3); else root.scale.setScalar(p.scale);
    root.visible = !p.hidden;
    root.updateMatrixWorld(true);
    objects.push({ guid: p.guid, root });
    min.set(Math.min(min.x, root.position.x), Math.min(min.y, root.position.y), Math.min(min.z, root.position.z));
    max.set(Math.max(max.x, root.position.x), Math.max(max.y, root.position.y), Math.max(max.z, root.position.z));
  }
  self.position.set(...selfPos);
  self.updateMatrixWorld(true);
  const center = min.clone().add(max).multiplyScalar(0.5);
  return { name, som, self, objects, center, radius: Math.max(8, min.distanceTo(max) / 2), heldKnown };
}

// ---------------------------------------------------------------- synthetic scene

function quad(side: number, w: number, h: number): PlainMesh {
  return new PlainMesh({ positions: new Float32Array([-w, -h, 0, w, -h, 0, w, h, 0, -w, h, 0]), index: Uint16Array.from([0, 1, 2, 0, 2, 3]) }, side);
}

function part(name: string, ...meshes: PlainMesh[]): PoseNode {
  const p = new PoseNode();
  p.name = name;
  for (const m of meshes) p.add(m);
  return p;
}

function boxAt(x: number, y: number, z: number, s: number, side: number = FrontSide): PlainMesh {
  const m = new PlainMesh(boxGeometry(s, s, s), side);
  m.position.set(x, y, z);
  return m;
}

function tetraAt(x: number, y: number, z: number, r: number): PlainMesh {
  const m = new PlainMesh(tetrahedronGeometry(r), FrontSide);
  m.position.set(x, y, z);
  m.setEuler(0.4, 0.9, 0.2);
  return m;
}

function sphereAt(x: number, y: number, z: number, r: number): PlainMesh {
  const m = new PlainMesh(sphereGeometry(r, 10, 8), DoubleSide);
  m.position.set(x, y, z);
  return m;
}


/** A mesh with three's own bounding box computed, so Mesh.raycast runs its local box test (the pure side gets it as `box`). */
function boxed(m: PlainMesh): PlainMesh { m.geometry.boundingBox = computeBoundingBox(m.geometry); return m; }

/** A triangle soup with degenerate members: a zero-area triangle (two equal corners), a collinear one, a repeated index, and two real triangles. */
function degenerateMesh(side: number): PlainMesh {
  return new PlainMesh({
    positions: new Float32Array([
    -1, 0, 0, 1, 0, 0, 0, 1.2, 0,          // 0-2: a real triangle
    0.5, 0.2, 0, 0.5, 0.2, 0, 0.9, 0.7, 0, // 3-5: zero area (corners 3 and 4 equal)
    -0.9, 0.1, 0, 0, 0.1, 0, 0.9, 0.1, 0,  // 6-8: collinear
    0, 0.3, 0.2, 0.7, 0.3, 0.2, 0.3, 1.0, 0.2, // 9-11: a second real triangle, in front
    ]),
    index: Uint16Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0, 0, 1, 2, 2, 2]),
  }, side);
}

function syntheticModel(i: number, rnd: () => number): PoseNode {
  const root = new PoseNode();
  const kind = i % 5;
  if (kind === 0) {
    root.add(part('part_0', boxAt(0, 1, 0, 1.2), boxAt(0, 2, 0, 0.6)));
  } else if (kind === 1) {
    const q = quad(i % 2 ? DoubleSide : FrontSide, 1, 1.5);
    q.position.y = 1.5;
    root.add(part('part_0', q, tetraAt(0, 0.5, 0, 0.6)));
  } else if (kind === 2) {
    root.add(part('part_0', sphereAt(0, 1, 0, 0.7)));
    const arm = part('part_1', boxAt(0.8, 1.4, 0, 0.3));
    arm.setEuler(0, 0, rnd());
    arm.scale.set(1, 1 + rnd(), 1);
    root.add(arm);
  } else if (kind === 3) {
    // A degrade-level style pair: both levels in the tree, one hidden (three raycasts hidden nodes).
    const near = boxAt(0, 1, 0, 1);
    const far = boxAt(0, 1, 0, 1.3);
    far.visible = false;
    root.add(part('part_0', near, far));
  } else {
    const flat = quad(FrontSide, 1.2, 1.2);
    flat.setEuler(-Math.PI / 2, 0, 0);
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
  const backQuad = quad(BackSide, 1.2, 1.2); backQuad.position.y = 1.2;
  const backBox = boxed(boxAt(0, 1.0, 0, 1.4, BackSide));
  const mirror1 = new PoseNode(); mirror1.add(part('part_0', boxed(tetraAt(0, 1, 0, 0.8)), boxAt(0.9, 0.5, 0, 0.5)));
  const mirror2 = new PoseNode(); mirror2.add(part('part_0', quad(FrontSide, 1, 1), quad(DoubleSide, 0.6, 0.6)));
  (mirror2.children[0].children[0] as PlainMesh).position.set(0, 1, 0.3);
  (mirror2.children[0].children[1] as PlainMesh).position.set(0.4, 1.6, -0.2);
  const skew = new PoseNode(); skew.add(part('part_0', boxed(boxAt(0, 1, 0, 1)), boxed(sphereAt(0.9, 1.6, 0, 0.5))));
  const degen = new PoseNode(); degen.add(part('part_0', degenerateMesh(FrontSide), (() => { const m = degenerateMesh(DoubleSide); m.position.set(0, 0, -0.5); return m; })()));
  const back2 = new PoseNode(); back2.add(part('part_0', boxed(tetraAt(0, 1, 0, 1)), (() => { const m = boxed(tetraAt(0, 1, 0, 0.5)); m.material.side = BackSide; return m; })()));
  const wide: Array<[number, PoseNode, [number, number, number], number, [number, number, number]?]> = [
    [0x80000300, (() => { const g = new PoseNode(); g.add(part('part_0', backQuad)); return g; })(), [22, 0, 2], 0.5],
    [0x80000301, (() => { const g = new PoseNode(); g.add(part('part_0', backBox)); return g; })(), [22, 0, 6], 1.9],
    [0x80000302, mirror1, [22, 0, 10], 0.2, [-1, 1, 1]],
    [0x80000303, mirror2, [22, 0, 14], 1.1, [1, 1, -1.3]],
    [0x80000304, skew, [22, 0, 18], 0.7, [1.5, 0.6, 1.2]],
    [0x80000305, degen, [26, 0, 4], 2.4],
    [0x80000306, back2, [26, 0, 8], 0.9, [-0.8, 1.2, 1]],
  ];
  for (const [guid, model, pos, yaw, scale3] of wide) placed.push({ guid, model, pos, yaw, scale: 1, scale3 });
  // A holder with a held sword copy known to the manager, one unknown, and a nested copy.
  const holder = new PoseNode();
  const hp = part('part_0', boxAt(0, 1, 0, 1));
  holder.add(hp);
  const sword = new PoseNode(); sword.add(boxAt(0.2, 2, 0.1, 0.5));
  attachHeldChild(holder, hp, sword, 1, 0x80000f01);
  const stray = new PoseNode(); stray.add(boxAt(-0.7, 1.2, 0, 0.4));
  attachHeldChild(holder, hp, stray, 2, 0x80000f02);
  const nested = new PoseNode(); nested.add(boxAt(0.2, 2.6, 0.1, 0.3));
  attachHeldChild(holder, sword, nested, 1, 0x80000f03);
  placed.push({ guid: 0x80000200, model: holder, pos: [8, 0, 8], yaw: 0.3, scale: 1.1 });
  // A holder whose sword is UI-hidden: the sword is nothing found, not its holder.
  const holder2 = new PoseNode();
  const hp2 = part('part_0', boxAt(0, 1, 0, 1));
  holder2.add(hp2);
  const sword2 = new PoseNode(); sword2.add(boxAt(0.2, 2, 0.1, 0.6));
  attachHeldChild(holder2, hp2, sword2, 1, 0x80000f11);
  placed.push({ guid: 0x80000201, model: holder2, pos: [12, 0, 4], yaw: 2.1, scale: 1 });

  const self = new PoseNode();
  const sp = part('part_0', boxAt(0, 1, 0, 1.1), sphereAt(0, 2, 0, 0.4));
  self.add(sp);
  const selfSword = new PoseNode(); selfSword.add(boxAt(0.7, 1.4, 0, 0.5));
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

// ---------------------------------------------------------------- rays

export interface RayCase { name: string; origin: [number, number, number]; direction: [number, number, number]; near: number; far: number }

/** The mirrored world camera of a real SceneManager, looking from `eye` at `target` (Object3D.lookAt of a camera, then the record's unprojection). */
function cameraRays(label: string, eye: { x: number; y: number; z: number }, target: { x: number; y: number; z: number }, cols: number, rows: number, w: number, h: number): RayCase[] {
  const sm = new SceneManager();
  sm.resize(w, h);
  sm.publishCameraPose(eye.x, eye.y, eye.z, lookAtQuat(eye, target));
  const out: RayCase[] = [];
  const ray = { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 0 } };
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const ndcX = ((c + 0.5) / cols) * 2 - 1, ndcY = 1 - ((r + 0.5) / rows) * 2;
    rayThroughNdcInto(ray, sm.cameraRecord, ndcX, ndcY);
    out.push({ name: `${label} ${c},${r}`, origin: [ray.origin.x, ray.origin.y, ray.origin.z], direction: [ray.direction.x, ray.direction.y, ray.direction.z], near: 0, far: Infinity });
  }
  return out;
}

export function raysFor(scene: PickScene): RayCase[] {
  const c = scene.center, R = scene.radius;
  const out: RayCase[] = [];
  out.push(...cameraRays('high', { x: c.x - R * 0.2, y: 14, z: c.z - R * 1.1 }, c, 24, 14, 1280, 720));
  out.push(...cameraRays('low', { x: c.x + R * 1.2, y: 1.7, z: c.z + R * 0.3 }, { x: c.x, y: 1, z: c.z }, 20, 12, 1920, 1080));
  // Aimed at the player's own model (the self rule): a grid from the camera side, and a second from the far side.
  const sp = scene.self.position;
  out.push(...cameraRays('self-a', { x: sp.x - 2.4, y: 2.4, z: sp.z - 2.8 }, { x: sp.x, y: 1.0, z: sp.z }, 20, 20, 1000, 1000));
  out.push(...cameraRays('self-b', { x: sp.x + 1.6, y: 1.4, z: sp.z + 2.0 }, { x: sp.x, y: 1.0, z: sp.z }, 20, 20, 1000, 1000));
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

/** The ray a case makes: the direction normalised as Raycaster's `set` does it (Vector3.normalize: multiply by 1 / length). */
export function rayOf(c: RayCase): PickRay {
  const d = new Vec3(c.direction[0], c.direction[1], c.direction[2]).normalize();
  return { origin: { x: c.origin[0], y: c.origin[1], z: c.origin[2] }, direction: { x: d.x, y: d.y, z: d.z }, near: c.near, far: c.far };
}

export type { Placed, HeldSpec };
