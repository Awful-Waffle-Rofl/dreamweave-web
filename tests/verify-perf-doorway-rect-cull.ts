/**
 * DreamWeave perf - the doorway-rectangle cull of clipped building-cell walls
 * (packages/renderer/src/dreamweave/world/doorwayRectCull.ts; design:
 * docs/superpowers/specs/2026-12-03-doorway-rect-cull-design.md).
 *
 * A wall held to the punched pixels (Equal stencil test on PORTAL_PUNCH_STENCIL_BIT) can only write a pixel some
 * visible punch marked, so a wall whose screen box misses every visible punch's rectangle (widened by a margin) is
 * hidden: zero pixels change. Synthetic cases pin each condition; the DAT case builds the census world at Holtburg
 * (classic, census heading 7) and software-rasterizes every visible punch's pixel centres, asserting that no
 * triangle of a culled wall covers one.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  DOORWAY_CULL_MARGIN_NDC, DoorwayRectCull, doorwayCullEnabled, punchWorldTriangles, wallMeshClipped,
  type DoorwayCullBlock, type DoorwayCullConditions,
} from '../packages/renderer/src/dreamweave/world/doorwayRectCull.js';
import { portalPunchMarkMaterial, setCellStencilClip } from '../packages/renderer/src/world/PortalPunch.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

// Camera at the origin looking down -Z, 90 degree vertical fov, aspect 1: at depth d a point (x, y) is at NDC (x/d, y/d).
function cam(): THREE.PerspectiveCamera {
  const c = new THREE.PerspectiveCamera(90, 1, 0.1, 1000);
  c.updateMatrixWorld();
  return c;
}

/** A punch group as createPortalPunch builds it: a mark mesh over a quad (three coords). */
function punch(quad: [number, number, number][], visible = true): THREE.Group {
  const [a, b, c, d] = quad;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([...a, ...b, ...c, ...a, ...c, ...d], 3));
  const group = new THREE.Group();
  group.add(new THREE.Mesh(g, portalPunchMarkMaterial()));
  group.visible = visible;
  return group;
}
/** A square punch facing the camera at depth d spanning [x0,x1] x [y0,y1]. */
function facing(x0: number, x1: number, y0: number, y1: number, d: number, visible = true): THREE.Group {
  return punch([[x0, y0, -d], [x1, y0, -d], [x1, y1, -d], [x0, y1, -d]], visible);
}

/** A cell group: one cellGeometry wall (a flat rectangle facing the camera at depth d) and a furniture mesh. */
function cell(x0: number, x1: number, y0: number, y1: number, d: number, clipped = true): { group: THREE.Group; wall: THREE.Mesh; furniture: THREE.Mesh } {
  const group = new THREE.Group();
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([x0, y0, -d, x1, y0, -d, x1, y1, -d, x0, y0, -d, x1, y1, -d, x0, y1, -d], 3));
  const wall = new THREE.Mesh(geo, [new THREE.MeshLambertMaterial()]);
  wall.userData.cellGeometry = true;
  const furniture = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), new THREE.MeshLambertMaterial());
  furniture.position.set(100, 0, -d);
  group.add(wall, furniture);
  group.updateMatrixWorld(true);
  setCellStencilClip(group, clipped);
  return { group, wall, furniture };
}

function block(cells: THREE.Object3D[], punches: (THREE.Object3D | { visible: boolean } | null)[]): Map<number, DoorwayCullBlock> {
  const meshes = new Map<number, THREE.Object3D>();
  cells.forEach((c, i) => meshes.set(0x100 + i, c));
  return new Map([[0xa9b4, { meshes, gates: punches.map((p) => ({ punch: p })) }]]);
}

// The doorway: NDC [-0.1, 0.1] x [-0.2, 0.2] (a 2 x 4 m opening at 10 m).
const DOOR = () => facing(-1, 1, -2, 2, 10);

describe('doorway-rectangle wall cull: synthetic cases', () => {
  it('culls a clipped wall whose box misses the punch, keeps one that meets it; furniture is never touched', () => {
    const far = cell(5, 7, -1, 1, 10); // NDC x [0.5, 0.7]
    const near = cell(0.5, 3, -1, 1, 10); // NDC x [0.05, 0.3]: overlaps the door
    const cull = new DoorwayRectCull();
    cull.update(block([far.group, near.group], [DOOR()]), cam());
    expect(far.wall.visible).toBe(false);
    expect(near.wall.visible).toBe(true);
    expect(far.furniture.visible).toBe(true);
    expect(cull.stats).toMatchObject({ punches: 1, rects: 2, clippedMeshes: 2, culled: 1, keptOverlap: 1, keptBehind: 0 });
  });

  it('never culls an unclipped wall (no stencil clip on its materials)', () => {
    const c = cell(5, 7, -1, 1, 10, false);
    expect(wallMeshClipped(c.wall)).toBe(false);
    new DoorwayRectCull().update(block([c.group], [DOOR()]), cam());
    expect(c.wall.visible).toBe(true);
  });

  it('a wall with one material not clipped is kept', () => {
    const c = cell(5, 7, -1, 1, 10);
    (c.wall.material as THREE.Material[]).push(new THREE.MeshLambertMaterial());
    new DoorwayRectCull().update(block([c.group], [DOOR()]), cam());
    expect(c.wall.visible).toBe(true);
  });

  it('keeps a wall inside the margin of a punch rectangle (gap 0.01 NDC < margin), culls one past it', () => {
    expect(DOORWAY_CULL_MARGIN_NDC).toBeGreaterThan(0.01);
    const inMargin = cell(1.1, 3, -1, 1, 10); // NDC x0 0.11: 0.01 right of the door's 0.1
    const past = cell(1.5, 3, -1, 1, 10); // NDC x0 0.15: 0.05 right of it
    new DoorwayRectCull().update(block([inMargin.group, past.group], [DOOR()]), cam());
    expect(inMargin.wall.visible).toBe(true);
    expect(past.wall.visible).toBe(false);
  });

  it('keeps a wall whose box has a corner behind the camera', () => {
    const c = cell(5, 7, -1, 1, 10);
    const geo = c.wall.geometry;
    // Stretch the box to z = +1 (behind the eye): its projection is unbounded.
    const p = geo.getAttribute('position') as THREE.BufferAttribute;
    p.setZ(0, 1); p.needsUpdate = true; geo.boundingBox = null;
    const cull = new DoorwayRectCull();
    cull.update(block([c.group], [DOOR()]), cam());
    expect(c.wall.visible).toBe(true);
    expect(cull.stats.keptBehind).toBe(1);
  });

  it('a hidden punch (closed gate) adds no rectangle; a visible one of any gate (complete or not) does', () => {
    const c = cell(5, 7, -1, 1, 10);
    const over = facing(5, 7, -1, 1, 10, false); // covers the wall, but its gate is closed
    const cull = new DoorwayRectCull();
    cull.update(block([c.group], [DOOR(), over]), cam());
    expect(c.wall.visible).toBe(false);
    over.visible = true; // the shared bit: any visible punch's pixels count, whichever gate owns it
    cull.update(block([c.group], [DOOR(), over]), cam());
    expect(c.wall.visible).toBe(true);
  });

  it('keeps a wall on the line of a punch seen edge-on (a zero-area rectangle still counts)', () => {
    // A doorway in the plane x = 0, which holds the eye: it projects onto NDC x = 0.
    const edgeOn = punch([[0, -1, -9], [0, 1, -9], [0, 1, -11], [0, -1, -11]]);
    const c = cell(-0.5, 0.5, 0.3, 0.6, 10); // NDC x [-0.05, 0.05], y [0.03, 0.06]
    new DoorwayRectCull().update(block([c.group], [edgeOn]), cam());
    expect(c.wall.visible).toBe(true);
  });

  it('a visible punch whose geometry cannot be read culls nothing', () => {
    const c = cell(5, 7, -1, 1, 10);
    const cull = new DoorwayRectCull();
    cull.update(block([c.group], [DOOR(), { visible: true }]), cam());
    expect(c.wall.visible).toBe(true);
    expect(cull.stats.unreadablePunch).toBe(true);
  });

  it('disabling restores every hidden mesh; a re-decided mesh is restored; a mesh hidden by someone else stays hidden', () => {
    const a = cell(5, 7, -1, 1, 10);
    const b = cell(-7, -5, -1, 1, 10);
    const other = cell(5, 7, 2, 3, 10);
    other.wall.visible = false; // hidden by something else
    const reg = block([a.group, b.group, other.group], [DOOR()]);
    const cull = new DoorwayRectCull();
    cull.frame(true, reg, cam());
    expect([a.wall.visible, b.wall.visible]).toEqual([false, false]);
    expect(cull.hiddenCount).toBe(2);
    // A second doorway over b opens: b's box now meets a punch rectangle and b is restored in the same update.
    const reg2 = block([a.group, b.group, other.group], [DOOR(), facing(-7, -5, -1, 1, 10)]);
    cull.frame(true, reg2, cam());
    expect([a.wall.visible, b.wall.visible]).toEqual([false, true]);
    expect(cull.hiddenCount).toBe(1);
    cull.frame(false, reg, cam());
    expect([a.wall.visible, b.wall.visible, other.wall.visible]).toEqual([true, true, false]);
    expect(cull.hiddenCount).toBe(0);
  });

  it('a hidden cell group restores its walls (the cull only holds walls of drawn cells)', () => {
    const a = cell(5, 7, -1, 1, 10);
    const reg = block([a.group], [DOOR()]);
    const cull = new DoorwayRectCull();
    cull.update(reg, cam());
    expect(a.wall.visible).toBe(false);
    a.group.visible = false;
    cull.update(reg, cam());
    expect(a.wall.visible).toBe(true);
  });

  it('enabled only with the switch, the clip, the landscape and a stencil buffer, and never on an indoor-view frame', () => {
    const on: DoorwayCullConditions = { switchOn: true, clipEnabled: true, landscapeVisible: true, indoorView: false, stencil: true };
    expect(doorwayCullEnabled(on)).toBe(true);
    expect(doorwayCullEnabled({ ...on, switchOn: false })).toBe(false);
    expect(doorwayCullEnabled({ ...on, clipEnabled: false })).toBe(false);
    expect(doorwayCullEnabled({ ...on, landscapeVisible: false })).toBe(false);
    expect(doorwayCullEnabled({ ...on, indoorView: true })).toBe(false);
    expect(doorwayCullEnabled({ ...on, stencil: false })).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// DAT case: the census world at Holtburg (tools/draw-census.ts's park spot), classic, census heading 7 of 12.

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const VIEW_W = 1568, VIEW_H = 775; // CENSUS_VIEWPORT
const PARK = { x: 32532, z: 34567 };

/** Clip-space vertices of a world triangle, cut at w >= 1e-5, as screen-pixel points (x right, y up). */
function screenPolygon(vp: THREE.Matrix4, a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): [number, number][] {
  const v = [a, b, c].map((p) => new THREE.Vector4(p.x, p.y, p.z, 1).applyMatrix4(vp));
  const out: THREE.Vector4[] = [];
  for (let i = 0; i < 3; i++) {
    const p = v[i], q = v[(i + 1) % 3];
    const dp = p.w - 1e-5, dq = q.w - 1e-5;
    if (dp >= 0) out.push(p);
    if ((dp >= 0) !== (dq >= 0)) out.push(p.clone().lerp(q, dp / (dp - dq)));
  }
  return out.map((p) => [((p.x / p.w) + 1) * 0.5 * VIEW_W, ((p.y / p.w) + 1) * 0.5 * VIEW_H]);
}

/** Visit every pixel whose centre lies in the convex polygon (edges inclusive); stop early when visit returns true. */
function rasterize(poly: [number, number][], visit: (px: number, py: number) => boolean): boolean {
  if (poly.length < 3) return false;
  let area = 0;
  for (let i = 0; i < poly.length; i++) { const [x0, y0] = poly[i]; const [x1, y1] = poly[(i + 1) % poly.length]; area += x0 * y1 - x1 * y0; }
  if (area === 0) return false;
  const s = Math.sign(area);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of poly) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const ix0 = Math.max(0, Math.floor(minX - 1)), ix1 = Math.min(VIEW_W - 1, Math.ceil(maxX + 1));
  const iy0 = Math.max(0, Math.floor(minY - 1)), iy1 = Math.min(VIEW_H - 1, Math.ceil(maxY + 1));
  for (let py = iy0; py <= iy1; py++) {
    for (let px = ix0; px <= ix1; px++) {
      const cx = px + 0.5, cy = py + 0.5;
      let inside = true;
      for (let i = 0; i < poly.length && inside; i++) {
        const [x0, y0] = poly[i]; const [x1, y1] = poly[(i + 1) % poly.length];
        if (s * ((x1 - x0) * (cy - y0) - (y1 - y0) * (cx - x0)) < 0) inside = false;
      }
      if (inside && visit(px, py)) return true;
    }
  }
  return false;
}

/** Whether any triangle of a wall mesh covers a marked pixel centre. */
function wallCoversMarked(mesh: THREE.Mesh, vp: THREE.Matrix4, marked: Uint8Array): boolean {
  const pos = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
  const index = mesh.geometry.index;
  const n = index ? index.count : pos.count;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (let i = 0; i + 2 < n; i += 3) {
    const ia = index ? index.getX(i) : i, ib = index ? index.getX(i + 1) : i + 1, ic = index ? index.getX(i + 2) : i + 2;
    a.fromBufferAttribute(pos, ia).applyMatrix4(mesh.matrixWorld);
    b.fromBufferAttribute(pos, ib).applyMatrix4(mesh.matrixWorld);
    c.fromBufferAttribute(pos, ic).applyMatrix4(mesh.matrixWorld);
    if (rasterize(screenPolygon(vp, a, b, c), (px, py) => marked[py * VIEW_W + px] === 1)) return true;
  }
  return false;
}

describe.skipIf(!HAS_DATS)('doorway-rectangle wall cull: Holtburg, census heading 7 (DATs)', () => {
  let result: { culled: THREE.Mesh[]; keptClipped: THREE.Mesh[]; vp: THREE.Matrix4; marked: Uint8Array; markedCount: number; punches: number };

  beforeAll(async () => {
    const { RegionDesc } = await import('../packages/dat-parser/src/file-types/RegionDesc.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const { TIER_ROWS } = await import('../packages/renderer/src/dreamweave/gfx/qualityTiers.js');
    const { tierConfigRows, headingYaw } = await import('../tools/lib/draw-census-lib.js');
    const { assembleCensusWorld } = await import('../tools/lib/draw-census/world.js');
    const { frameStep, placeCamera, streamSettled, terrainHeightAt } = await import('../tools/lib/draw-census/frame.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const regionDesc = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    const config = tierConfigRows(TIER_ROWS.classic as Record<string, unknown>);
    // Draw distance 3 (not the census's 8): the cells seen through doorways at the park are all within it, and it
    // keeps the worker under its heap cap.
    const world = assembleCensusWorld({ portalDb, cellDb, regionDesc }, {
      blockX: 0xa9, blockY: 0xb4, ldd: 3, degMul: 1, timeOfDay: 0.5, dayGroup: 0,
      degrade: { degradeDistance: config.degradeDistance, adaptiveDegradeBias: config.adaptiveDegradeBias, adaptiveDegrade: config.adaptiveDegrade },
      buildingDetailTextures: config.buildingDetailTextures,
    });
    streamSettled(world, PARK.x, PARK.z, 0);
    const feetY = terrainHeightAt(world, PARK.x, PARK.z);
    placeCamera(world, { kind: 'rig', x: PARK.x, z: PARK.z, yaw: headingYaw(7, 12) }, feetY);
    // The census frame step with ITS cull off; the cull under test runs on the state it leaves.
    frameStep(world, { playerX: PARK.x, playerZ: PARK.z, feetY, surfaceCellId: 0, objects: null, doorwayCull: false });
    const camera = world.sceneManager.camera;
    const registry = world.landblockObjects.surfaceCellRegistry;
    const cull = new DoorwayRectCull();
    cull.update(registry, camera);

    camera.updateMatrixWorld();
    const vp = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    // Every pixel centre any visible punch triangle covers (no depth test: a superset of what the mark pass marks).
    const marked = new Uint8Array(VIEW_W * VIEW_H);
    let markedCount = 0, punches = 0;
    for (const blk of registry.values()) {
      for (const gate of blk.gates ?? []) {
        if (!gate.punch?.visible) continue;
        punches++;
        const tris = punchWorldTriangles(gate.punch)!;
        for (let t = 0; t < tris.length; t += 9) {
          const v = [0, 1, 2].map((k) => new THREE.Vector3(tris[t + k * 3], tris[t + k * 3 + 1], tris[t + k * 3 + 2]));
          rasterize(screenPolygon(vp, v[0], v[1], v[2]), (px, py) => {
            if (marked[py * VIEW_W + px] === 0) { marked[py * VIEW_W + px] = 1; markedCount++; }
            return false;
          });
        }
      }
    }
    const culled: THREE.Mesh[] = [], keptClipped: THREE.Mesh[] = [];
    for (const blk of registry.values()) {
      for (const group of blk.meshes.values()) {
        if (!group.visible) continue;
        for (const child of group.children) {
          const m = child as THREE.Mesh;
          if (!m.isMesh || !m.userData.cellGeometry) continue;
          if (cull.isCulled(m)) culled.push(m);
          else if (m.visible && wallMeshClipped(m)) keptClipped.push(m);
        }
      }
    }
    result = { culled, keptClipped, vp, marked, markedCount, punches };
  }, 240000);

  it('culls walls there, and no triangle of a culled wall covers a punched pixel centre', () => {
    const { culled, vp, marked, punches, markedCount } = result;
    expect(punches).toBeGreaterThan(0);
    expect(markedCount).toBeGreaterThan(0);
    expect(culled.length).toBeGreaterThan(20);
    const covering = culled.filter((m) => wallCoversMarked(m, vp, marked)).map((m) => m.parent?.name ?? '?');
    expect(covering).toEqual([]);
  });

  it('positive control: some kept clipped wall does cover punched pixels (the rasterizer sees coverage)', () => {
    const { keptClipped, vp, marked } = result;
    expect(keptClipped.some((m) => wallCoversMarked(m, vp, marked))).toBe(true);
  });
});
