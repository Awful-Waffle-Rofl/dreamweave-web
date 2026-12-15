/**
 * Generator of tests/_harness/doorwayCullGoldenValues.ts: runs tests/_harness/doorwayCullScenarios.ts through the PRE-ACGL2 client's three-based doorway cull
 * (fdf0e334, packages/renderer/src/dreamweave/world/doorwayRectCull.ts `DoorwayRectCull.update`, with its flood and planes stages) and prints, per camera pose and
 * stage combination, one character per item: 1 = the cull hid it, 0 = it kept it.
 *
 * It only runs in a checkout of fdf0e334 (it imports the three-based renderer files that tree has and acgl2 does not), with this file and the scenarios module
 * copied in:
 *   git worktree add --detach <dir> fdf0e334; cp tools/doorway-cull-golden-gen.ts <dir>/tools/; cp tests/_harness/doorwayCullScenarios.ts <dir>/tests/_harness/
 *   (in <dir>) npx tsx tools/doorway-cull-golden-gen.ts
 * The scenarios module imports a CellPortalData type from world-geom/portalFlood.js, which fdf0e334 has too (it is a type: erased at run time).
 */
import * as THREE from 'three';
import { DoorwayRectCull, markWallDrawn, type DoorwayCullBlock } from '../packages/renderer/src/dreamweave/world/doorwayRectCull.js';
import { portalPunchMarkMaterial, setCellStencilClip } from '../packages/renderer/src/world/PortalPunch.js';
import { syncFurnitureClip } from '../packages/renderer/src/dreamweave/world/furnitureClip.js';
import { syncObjectClip } from '../packages/renderer/src/dreamweave/world/objectClip.js';
import { DOOR_TRIS, ITEMS, LB, POSES, ROOMS, cellDataOf, viewProjOf, type Pose } from '../tests/_harness/doorwayCullScenarios.js';

type Mode = 'on' | 'off';
const VARIANTS: { name: string; flood: Mode; planes: Mode; data: boolean }[] = [
  { name: 'flood+planes', flood: 'on', planes: 'on', data: true },
  { name: 'flood', flood: 'on', planes: 'off', data: true },
  { name: 'union+planes', flood: 'off', planes: 'on', data: true },
  { name: 'union', flood: 'off', planes: 'off', data: true },
  { name: 'nodata', flood: 'on', planes: 'on', data: false },
];

function cameraOf(p: Pose): THREE.PerspectiveCamera {
  const c = new THREE.PerspectiveCamera(90, 1, 0.1, 1000);
  c.position.set(p.pos[0], p.pos[1], p.pos[2]);
  c.rotation.y = p.yaw;
  c.updateMatrixWorld(true);
  return c;
}

function door(): THREE.Group {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([...DOOR_TRIS], 3));
  const group = new THREE.Group();
  group.add(new THREE.Mesh(g, portalPunchMarkMaterial()));
  return group;
}

const shared = new THREE.MeshLambertMaterial();

function run(pose: Pose, v: (typeof VARIANTS)[number]): string {
  const cam = cameraOf(pose);
  // The plain-math matrix the new tests use must be the one three builds.
  const vp = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).elements;
  const mine = viewProjOf(pose);
  for (let i = 0; i < 16; i++) if (Math.abs(vp[i] - mine[i]) > 1e-9) throw new Error(`viewProjOf differs from three at ${i}: ${vp[i]} vs ${mine[i]}`);
  const groups = new Map<number, THREE.Group>();
  for (const room of ROOMS) { const g = new THREE.Group(); g.name = `cell_${room.toString(16)}`; groups.set(room, g); }
  const meshes = new Map<ItemId, THREE.Mesh>();
  const objects: { guid: number; mesh: THREE.Group }[] = [];
  let guid = 1;
  for (const it of ITEMS) {
    const g = groups.get(it.room)!;
    if (it.kind === 'wall') {
      const geo = new THREE.BoxGeometry(it.h[0] * 2, it.h[1] * 2, it.h[2] * 2);
      const m = new THREE.Mesh(geo, [new THREE.MeshLambertMaterial()]);
      m.userData.cellGeometry = true;
      m.position.set(it.c[0], it.c[1], it.c[2]);
      g.add(m);
      meshes.set(it.id, m);
    } else if (it.kind === 'furn') {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 0, 0, 0, 0], 3));
      geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), it.r);
      const m = new THREE.Mesh(geo, shared);
      m.position.set(it.c[0], it.c[1], it.c[2]);
      g.add(m);
      meshes.set(it.id, m);
    } else {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 0, 0, 0, 0], 3));
      geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), it.r);
      const part = new THREE.Mesh(geo, shared);
      const root = new THREE.Group();
      root.add(part);
      root.position.set(it.c[0], it.c[1], it.c[2]);
      root.userData.objCellId = ((LB << 16) | it.room) >>> 0;
      root.updateMatrixWorld(true);
      objects.push({ guid: guid++, mesh: root });
      meshes.set(it.id, part);
    }
  }
  for (const g of groups.values()) { g.updateMatrixWorld(true); setCellStencilClip(g, true); }
  for (const m of meshes.values()) markWallDrawn(m);
  const gate = { punch: door(), cells: [...ROOMS], punchComplete: true };
  const reg = new Map<number, DoorwayCullBlock>([[LB, { meshes: groups, gates: [gate] }]]);
  syncFurnitureClip(true, reg);
  syncObjectClip(true, objects, reg, []);
  const cull = new DoorwayRectCull();
  cull.floodMode = v.flood;
  cull.planesMode = v.planes;
  cull.floodData = v.data ? cellDataOf : () => null;
  cull.floodGeneration = 1;
  cull.update(reg, cam);
  return ITEMS.map((it) => (meshes.get(it.id)!.visible ? '0' : '1')).join('');
}
type ItemId = string;

const out: Record<string, Record<string, string>> = {};
for (const pose of POSES) {
  out[pose.name] = {};
  for (const v of VARIANTS) out[pose.name][v.name] = run(pose, v);
}
console.log('GOLDEN_JSON_BEGIN');
console.log(JSON.stringify({ items: ITEMS.length, verdicts: out }, null, 1));
console.log('GOLDEN_JSON_END');
