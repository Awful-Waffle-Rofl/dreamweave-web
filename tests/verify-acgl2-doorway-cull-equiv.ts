/**
 * The doorway rect cull's `update`, old vs new: a fixed scene (5 rooms, 40 furniture meshes each, some under rotated parent groups, 2 server-object parts per room) seen from
 * 6 camera poses under the flood on / off and the planes stage on / off. Each run pins every mesh's `visible` after the update (one bit per mesh, as hex), after `afterRender`
 * (the one-draw hides come back), the counters, and a checksum of every furniture mesh's `matrixWorld` (the cull brings the chain current itself). The expected values were taken
 * from the update BEFORE the M6 frame-cost changes (origin/acgl2-m6-three-cpu), so a cheaper update that changes one mesh's verdict or one matrix fails here.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { DoorwayRectCull, markWallDrawn, type DoorwayCullBlock, type DoorwayCullGate } from '../packages/renderer/src/dreamweave/world/doorwayRectCull.js';
import type { CellPortalData, CellPortalView } from '../packages/renderer/src/scene/IndoorView.js';
import { portalPunchMarkMaterial, setCellStencilClip } from '../packages/renderer/src/world/PortalPunch.js';
import { syncFurnitureClip } from '../packages/renderer/src/dreamweave/world/furnitureClip.js';
import { syncObjectClip } from '../packages/renderer/src/dreamweave/world/objectClip.js';

const LB = 0xa9b4;
const OUT = 0xffff;
const shared = new THREE.MeshLambertMaterial();

function quad(z: number, x0: number, x1: number, y0: number, y1: number): THREE.Vector3[] {
  return [new THREE.Vector3(x0, y0, z), new THREE.Vector3(x0, y1, z), new THREE.Vector3(x1, y1, z), new THREE.Vector3(x1, y0, z)];
}
/** A CellPortalView at three z = `z`: seen through from the origin when `viewerPositive` (the eye is at dist -z, positive for z < 0). */
function portal(other: number, z: number, x0: number, x1: number, y0: number, y1: number, requirePositive: boolean): CellPortalView {
  return { other, plane: { nx: 0, ny: 1, nz: 0, d: -z }, requirePositive, verts: quad(z, x0, x1, y0, y1) };
}

function cellDataFor(graph: ReadonlyMap<number, readonly CellPortalView[]>, perBlock?: ReadonlyMap<number, ReadonlyMap<number, readonly CellPortalView[]>>): (cellId: number) => CellPortalData | null {
  return (cellId) => {
    const portals = (perBlock?.get(cellId >>> 16) ?? graph).get(cellId & 0xffff);
    if (!portals) return null;
    const vertices = new Map<number, { origin: { x: number; y: number; z: number } }>();
    const polygons = new Map<number, { vertexIndices: number[] }>();
    const cellPortals: { flags: number; polygonId: number; otherCellId: number }[] = [];
    let vi = 0;
    portals.forEach((p, i) => {
      const idx: number[] = [];
      for (const v of p.verts) { vertices.set(vi, { origin: { x: v.x, y: v.z, z: v.y } }); idx.push(vi++); } // three (x, y, z) -> AC (x, z, y)
      polygons.set(i, { vertexIndices: idx });
      cellPortals.push({ flags: (p.requirePositive ? 2 : 0) | (p.other === OUT ? 4 : 0), polygonId: i, otherCellId: p.other });
    });
    return {
      cellStruct: { vertexArray: { vertices }, polygons },
      position: { origin: { x: -(((cellId >>> 24) & 0xff) * 192), y: -(((cellId >>> 16) & 0xff) * 192), z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } },
      outsidePortalPolygonIds: [], cellPortals,
    } as CellPortalData;
  };
}


function door(): THREE.Group {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -2, -10, 1, -2, -10, 1, 2, -10, -1, -2, -10, 1, 2, -10, -1, 2, -10], 3));
  const p = new THREE.Group();
  p.add(new THREE.Mesh(g, portalPunchMarkMaterial()));
  return p;
}


/** A small deterministic generator (the test must not depend on Math.random). */
function lcg(seed: number): () => number { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }

interface Scene { reg: Map<number, DoorwayCullBlock>; meshes: THREE.Mesh[]; furniture: THREE.Mesh[]; graph: Map<number, CellPortalView[]>; gate: DoorwayCullGate & { cells: number[] } }

interface SceneOpts { rooms?: number[]; furnitureOnly?: boolean; reverseObjects?: boolean }

function scene(opts: SceneOpts = {}): Scene {
  const graph = new Map<number, CellPortalView[]>([
    [0x100, [portal(OUT, -10, -1, 1, -2, 2, false), portal(0x101, -12, -0.5, 0.5, -1, 1, true), portal(0x102, -12, 5, 6, -1, 1, true)]],
    [0x101, [portal(0x100, -12, -0.5, 0.5, -1, 1, false), portal(0x103, -13, 80, 81, -1, 1, true)]],
    [0x102, [portal(0x100, -12, 5, 6, -1, 1, false), portal(0x105, -13, 90, 91, -1, 1, true)]],
    [0x103, [portal(0x101, -13, 80, 81, -1, 1, false)]],
    [0x105, [portal(0x102, -13, 90, 91, -1, 1, false)]],
  ]);
  const rnd = lcg(12345);
  const meshes: THREE.Mesh[] = [], furniture: THREE.Mesh[] = [];
  const groups = new Map<number, THREE.Group>();
  const objects: { guid: number; mesh: THREE.Group }[] = [];
  let guid = 1;
  for (const idx of opts.rooms ?? [0x100, 0x101, 0x102, 0x103, 0x105]) {
    const group = new THREE.Group();
    group.name = `cell_${idx.toString(16)}`;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, -1, -14, 0.5, -1, -14, 0.5, 1, -14, -0.5, -1, -14, 0.5, 1, -14, -0.5, 1, -14], 3));
    const wall = new THREE.Mesh(geo, [new THREE.MeshLambertMaterial()]);
    wall.userData.cellGeometry = true;
    if (opts.furnitureOnly !== true) { group.add(wall); meshes.push(wall); }
    for (let i = 0; i < 40; i++) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(0.1 + rnd() * 0.5, 0.1 + rnd() * 0.5, 0.1 + rnd() * 0.5), shared);
      m.position.set((rnd() - 0.5) * 6, (rnd() - 0.5) * 4, -6 - rnd() * 10);
      if (i % 3 === 0) {
        const holder = new THREE.Group();
        holder.position.set((rnd() - 0.5) * 2, 0, 0);
        holder.rotation.set(0, rnd() * 3, 0);
        holder.add(m);
        group.add(holder);
        if (i % 6 === 0) { const outer = new THREE.Group(); outer.position.set(0.3, 0.1, -0.2); group.remove(holder); outer.add(holder); group.add(outer); }
      } else group.add(m);
      meshes.push(m); furniture.push(m);
    }
    groups.set(idx, group);
    group.updateMatrixWorld(true);
    setCellStencilClip(group, true);
    for (const m of meshes) if (!m.userData.cellGeometry) markWallDrawn(m);
    markWallDrawn(wall);
    for (let p = 0; p < (opts.furnitureOnly === true ? 0 : 2); p++) {
      const root = new THREE.Group(); root.name = `server_${idx.toString(16)}_${p}`;
      const part = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), shared); part.name = `part_${idx.toString(16)}_${p}`;
      root.add(part); root.position.set(p * 0.8 - 0.4, 0, -14);
      root.userData.objCellId = ((LB << 16) | idx) >>> 0;
      root.updateMatrixWorld(true);
      markWallDrawn(part);
      meshes.push(part);
      objects.push({ guid: guid++, mesh: root });
    }
  }
  if (opts.reverseObjects === true) objects.reverse();
  const gate = { punch: door(), cells: [...groups.keys()], punchComplete: true } as DoorwayCullGate & { cells: number[] };
  const reg = new Map<number, DoorwayCullBlock>([[LB, { meshes: new Map([...groups].map(([i, g]) => [i, g as THREE.Object3D])), gates: [gate] }]]);
  syncFurnitureClip(true, reg);
  syncObjectClip(true, objects, reg, []);
  return { reg, meshes, furniture, graph, gate };
}

const POSES: Array<[number, number, number, number]> = [[0, 0, 0, 0], [1.5, 0.5, 0, 0], [-2, -0.3, 1, 0.1], [0.3, 1, -2, -0.05], [4, 0, 0, 0.4], [-0.5, 0, 3, 0]];

function bits(list: readonly THREE.Object3D[]): string {
  let out = '';
  for (let i = 0; i < list.length; i += 4) {
    let n = 0;
    for (let k = 0; k < 4; k++) if (i + k < list.length && list[i + k].visible) n |= 1 << k;
    out += n.toString(16);
  }
  return out;
}

function matrixSum(list: readonly THREE.Object3D[]): number {
  let s = 0;
  for (const m of list) for (let i = 0; i < 16; i++) s += m.matrixWorld.elements[i] * (1 + (i % 5) * 0.37);
  return Math.round(s * 1e6) / 1e6;
}

interface Cfg { name: string; flood: 'on' | 'off' | 'dry'; planes: 'on' | 'off' | 'dry'; scene?: SceneOpts; doorDry?: boolean }
const CFGS: Cfg[] = [
  { name: 'union only', flood: 'off', planes: 'off' },
  { name: 'flood on', flood: 'on', planes: 'off' },
  { name: 'flood on, planes on', flood: 'on', planes: 'on' },
  { name: 'flood dry, planes dry', flood: 'dry', planes: 'dry' },
  // The first object stands in the last cell: its 'gate' ask follows the last furniture's ask of the same cell and flood result (a memo must key on the scope).
  { name: 'flood on, planes on, first object in the last cell', flood: 'on', planes: 'on', scene: { reverseObjects: true } },
  // A dry door rule next to the live flood (the would-configuration runs its own flood). This does NOT pin the memo's flood-result key: removing the key leaves it green. The two-block case below pins it.
  { name: 'flood on, planes on, door rule dry', flood: 'on', planes: 'on', doorDry: true },
  // One room, furniture only: the last ask of one update is the first ask of the next (a memo must not outlive the update).
  { name: 'one room, furniture only', flood: 'on', planes: 'on', scene: { rooms: [0x100], furnitureOnly: true } },
];

function runConfig(cfg: Cfg): string[] {
  const s = scene(cfg.scene);
  const cull = new DoorwayRectCull();
  cull.floodMode = cfg.flood;
  cull.planesMode = cfg.planes;
  cull.floodData = cellDataFor(s.graph);
  cull.floodGeneration = 1;
  if (cfg.doorDry === true) { cull.doorMode = 'dry'; cull.doorSource = () => {}; }
  const lines: string[] = [];
  const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 1000);
  for (const [x, y, z, yaw] of POSES) {
    camera.position.set(x, y, z);
    camera.rotation.set(0, yaw, 0);
    camera.updateMatrixWorld();
    // move one nested chain between poses, so a stale ancestor shows up as a different matrix
    s.furniture[7].parent!.position.x += 0.05; s.furniture[20].parent!.position.z -= 0.03;
    cull.update(s.reg, camera);
    const st = cull.stats;
    lines.push(`${bits(s.meshes)} ${matrixSum(s.furniture)} c${st.culled} f${st.furnitureCulled} p${st.objectPartsCulled} fl${st.floodCulled} pl${st.planesCulled} k${st.furnitureClipped}`);
    cull.afterRender();
    lines.push(`after ${bits(s.meshes)}`);
  }
  return lines;
}

// Taken from the update before the M6 frame-cost change (no memo): in block A every furniture mesh of 0x103 is culled, in block B most are kept, and the hidden (0x105) and unclipped (0x102) cells are left alone.
const TWO_BLOCKS = 'ffffffffffff000000ffffffffffff00014e k48 f43 fl9 pl0';
const GOLDEN: Record<string, string[]> = {
  "union only": [
    "18f69bb2e4e85e1cdaa5df3ef72d26eff1f4563a18d17bccaffac7 -3821.212269 c0 f89 p0 fl0 pl0 k200",
    "after fffffffffffffffffffffffffffffffffffffffffffffffffffff7",
    "58f69bb6e4e8de3ecaa5bf2eff3d2eeef1f6523a11d973c8bffb87 -3820.708269 c0 f84 p0 fl0 pl0 k200",
    "after fffffffffffffffffffffffffffffffffffffffffffffffffffff7",
    "98f69bb2e4e81c04d6a5df1bb5ad22cf71c4543a48d15bdea7dac7 -3820.204269 c0 f101 p0 fl0 pl0 k200",
    "after fffffffffffffffffffffffffffffffffffffffffffffffffffff7",
    "38f69fb6e6e95ebccaa5df3eff3d6eeff1f4573a10d173cceffa87 -3819.700269 c0 f80 p0 fl0 pl0 k200",
    "after fffffffffffffffffffffffffffffffffffffffffffffffffffff7",
    "58c69ba625aaa52e82b8ad2c7a7f2eeeed725232015973c03f7b93 -3819.196269 c0 f99 p5 fl0 pl0 k200",
    "after fffffffffffffffffffffffffffffffffffffffffffffffffffff7",
    "18f69bb6e4e81c0cd6b5cf1af72d26eff1f0563a08d17bc4affac7 -3818.692269 c0 f96 p0 fl0 pl0 k200",
    "after fffffffffffffffffffffffffffffffffffffffffffffffffffff7",
  ],
  "flood on": [
    "18f69bb2e4e85e1cdaa5db3ef72d26ef5184502a10d01008008007 -3821.212269 c3 f118 p0 fl32 pl0 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "58f69bb6e4e8de3ecaa5bb2eff3d2eee5184520a10d01008008007 -3820.708269 c3 f113 p0 fl32 pl0 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "98f69bb2e4e81c04d6a5db1bb5ad22cf5184540a48d01008008007 -3820.204269 c3 f124 p0 fl26 pl0 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "38f69fb6e6e95ebccaa5db3eff3d6eef5184510a10d01008408007 -3819.700269 c3 f107 p0 fl30 pl0 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "58c69ba625aaa52e82b8a92c7a7f2eee4412522201501000000003 -3819.196269 c3 f126 p5 fl30 pl0 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "18f69bb6e4e81c0cd6b5cb1af72d26ef5180502a00d01000008007 -3818.692269 c3 f125 p0 fl32 pl0 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
  ],
  "flood on, planes on": [
    "10b40b92a4e01c00d2a5433c6324246b1100502800d00000000006 -3821.212269 c3 f153 p0 fl32 pl35 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "50b40b96a4e09c2ac2a5032c6a342c6a1100520800d00000000006 -3820.708269 c3 f149 p0 fl32 pl36 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "90b40b92a4e01c00d6a5431921a4204b1100500848d00000000006 -3820.204269 c3 f154 p0 fl26 pl30 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "10b40b96a4e01c20c2a5433c6b342c6b1100500800d00000000006 -3819.700269 c3 f150 p0 fl30 pl43 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "5084038225a2a52a82a8212c6a762c6a0412522000500000000002 -3819.196269 c3 f150 p5 fl30 pl24 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "10b40b96a4e01c08d6a543186324246b1100502800d00000000006 -3818.692269 c3 f152 p0 fl32 pl27 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
  ],
  "flood dry, planes dry": [
    "18f69bb2e4e85e1cdaa5df3ef72d26eff1f4563a18d17bccaffac7 -3821.212269 c0 f89 p0 fl32 pl35 k200",
    "after fffffffffffffffffffffffffffffffffffffffffffffffffffff7",
    "58f69bb6e4e8de3ecaa5bf2eff3d2eeef1f6523a11d973c8bffb87 -3820.708269 c0 f84 p0 fl32 pl36 k200",
    "after fffffffffffffffffffffffffffffffffffffffffffffffffffff7",
    "98f69bb2e4e81c04d6a5df1bb5ad22cf71c4543a48d15bdea7dac7 -3820.204269 c0 f101 p0 fl26 pl30 k200",
    "after fffffffffffffffffffffffffffffffffffffffffffffffffffff7",
    "38f69fb6e6e95ebccaa5df3eff3d6eeff1f4573a10d173cceffa87 -3819.700269 c0 f80 p0 fl30 pl43 k200",
    "after fffffffffffffffffffffffffffffffffffffffffffffffffffff7",
    "58c69ba625aaa52e82b8ad2c7a7f2eeeed725232015973c03f7b93 -3819.196269 c0 f99 p5 fl30 pl24 k200",
    "after fffffffffffffffffffffffffffffffffffffffffffffffffffff7",
    "18f69bb6e4e81c0cd6b5cf1af72d26eff1f0563a08d17bc4affac7 -3818.692269 c0 f96 p0 fl32 pl27 k200",
    "after fffffffffffffffffffffffffffffffffffffffffffffffffffff7",
  ],
  "flood on, planes on, first object in the last cell": [
    "10b40b92a4e01c00d2a5433c6324246b1100502800d00000000006 -3821.212269 c3 f153 p0 fl32 pl35 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "50b40b96a4e09c2ac2a5032c6a342c6a1100520800d00000000006 -3820.708269 c3 f149 p0 fl32 pl36 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "90b40b92a4e01c00d6a5431921a4204b1100500848d00000000006 -3820.204269 c3 f154 p0 fl26 pl30 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "10b40b96a4e01c20c2a5433c6b342c6b1100500800d00000000006 -3819.700269 c3 f150 p0 fl30 pl43 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "5084038225a2a52a82a8212c6a762c6a0412522000500000000002 -3819.196269 c3 f150 p5 fl30 pl24 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "10b40b96a4e01c08d6a543186324246b1100502800d00000000006 -3818.692269 c3 f152 p0 fl32 pl27 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
  ],
  "flood on, planes on, door rule dry": [
    "10b40b92a4e01c00d2a5433c6324246b1100502800d00000000006 -3821.212269 c3 f153 p0 fl32 pl35 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "50b40b96a4e09c2ac2a5032c6a342c6a1100520800d00000000006 -3820.708269 c3 f149 p0 fl32 pl36 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "90b40b92a4e01c00d6a5431921a4204b1100500848d00000000006 -3820.204269 c3 f154 p0 fl26 pl30 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "10b40b96a4e01c20c2a5433c6b342c6b1100500800d00000000006 -3819.700269 c3 f150 p0 fl30 pl43 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "5084038225a2a52a82a8212c6a762c6a0412522000500000000002 -3819.196269 c3 f150 p5 fl30 pl24 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
    "10b40b96a4e01c08d6a543186324246b1100502800d00000000006 -3818.692269 c3 f152 p0 fl32 pl27 k200",
    "after fffffffffffffffffffffbffffffffffdffffffffffefffffffff7",
  ],
  "one room, furniture only": [
    "08528d4152 -598.395532 c0 f27 p0 fl0 pl7 k40",
    "after ffffffffff",
    "28528d4352 -597.891532 c0 f25 p0 fl0 pl7 k40",
    "after ffffffffff",
    "48528d4152 -597.387532 c0 f26 p0 fl0 pl7 k40",
    "after ffffffffff",
    "08528d4352 -596.883532 c0 f26 p0 fl0 pl10 k40",
    "after ffffffffff",
    "2042814192 -596.379532 c0 f30 p0 fl0 pl8 k40",
    "after ffffffffff",
    "08528d4352 -595.875532 c0 f26 p0 fl0 pl7 k40",
    "after ffffffffff",
  ],
};

describe('doorway cull update: old vs new on a fixed scene', () => {
  for (const cfg of CFGS) {
    it(cfg.name, () => {
      const got = runConfig(cfg);
      expect(got).toEqual(GOLDEN[cfg.name]);
    });
  }
});

// Two blocks that reuse the cell indexes 0x100, 0x101, 0x103 with different flood data: the last ask of block A and the first of block B name the same cell and scope but not the
// same flood result, so a memo that keys on cell and scope alone answers B with A's rectangles. The furniture is identical in both blocks; only block B's door-room portal is wider.
// Each block also holds a hidden cell (0x105) and a cell with no stencil clip (0x102), listed before the judged one, so those branches of the walk sit in the pin.
const LB2 = 0xa9b5;

function twoBlocks(): { reg: Map<number, DoorwayCullBlock>; meshes: THREE.Mesh[]; data: (cellId: number) => CellPortalData | null } {
  const chain = (w: number): Map<number, CellPortalView[]> => new Map<number, CellPortalView[]>([
    [0x100, [portal(OUT, -10, -1, 1, -2, 2, false), portal(0x101, -12, -w, w, -2 * w, 2 * w, true)]],
    [0x101, [portal(0x100, -12, -w, w, -2 * w, 2 * w, false), portal(0x103, -13, 80, 81, -1, 1, true)]],
    [0x103, [portal(0x101, -13, 80, 81, -1, 1, false)]],
  ]);
  const graphA = chain(0.3), graphB = chain(1);
  const meshes: THREE.Mesh[] = [];
  const reg = new Map<number, DoorwayCullBlock>();
  for (const key of [LB, LB2]) {
    const rnd = lcg(777); // the same furniture in both blocks: only the rooms differ
    const cells = new Map<number, THREE.Object3D>();
    for (const idx of [0x105, 0x102, 0x103]) {
      const group = new THREE.Group();
      for (let i = 0; i < 24; i++) {
        const m = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.3), shared);
        m.position.set((rnd() - 0.5) * 12, (rnd() - 0.5) * 6, -8 - rnd() * 8);
        group.add(m); meshes.push(m); markWallDrawn(m);
      }
      group.updateMatrixWorld(true);
      if (idx !== 0x102) setCellStencilClip(group, true);
      if (idx === 0x105) group.visible = false;
      cells.set(idx, group);
    }
    const gate = { punch: door(), cells: [0x100, 0x101, 0x103], punchComplete: true } as DoorwayCullGate & { cells: number[] };
    reg.set(key, { meshes: cells, gates: [gate] });
  }
  syncFurnitureClip(true, reg);
  return { reg, meshes, data: cellDataFor(graphA, new Map([[LB, graphA], [LB2, graphB]])) };
}

describe('doorway cull update: two blocks sharing cell indexes', () => {
  it('judges each block against its own rooms', () => {
    const t = twoBlocks();
    const cull = new DoorwayRectCull();
    cull.floodMode = 'on'; cull.planesMode = 'on';
    cull.floodData = t.data; cull.floodGeneration = 1;
    const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 1000);
    camera.position.set(0, 0, 0); camera.updateMatrixWorld();
    cull.update(t.reg, camera);
    const got = `${bits(t.meshes)} k${cull.stats.furnitureClipped} f${cull.stats.furnitureCulled} fl${cull.stats.floodCulled} pl${cull.stats.planesCulled}`;
    cull.afterRender();
    expect(got).toBe(TWO_BLOCKS);
  });
});
