/**
 * PERF.indoor-two-pass-cost (2026-10-21). After 622f9ddd9 an indoor frame facing a doorway took 16 ms against 8 ms outdoors, because three drew the landscape backdrop and
 * the cells in two passes. The fix drew the backdrop only while an outside portal of the viewer's cells is in view: PView::DrawCells @ 005a4840 draws LScape only when
 * `outside_view.view_count != 0`, and PView::ClipPortals @ 005a5520 adds a view there only for an outside portal (other_cell_id 0xFFFFFFFF) whose PView::GetClip @ 005a4320
 * leaves something on screen; in doubt (the near plane cuts a wall) it draws.
 *
 * C3-z deleted three's two-pass draw (renderIndoorView) and the tests that counted its passes, clears and matrix updates: three draws no world. What stays is the GAME
 * LOGIC the gate is made of, now the shared three-free code (@ac/world-geom portalFlood outsidePortalPolygons; records/cellVisibility outsideViewVisible,
 * nearPlaneInsideCell, backdropVisible on the camera arrays), driven per era on that era's DATs (the cells' outside portals main.ts feeds the gate).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Vec3 } from '@ac/world-geom/math/vec3obj.js';
import { PoseNode, PlainMesh, forEachWorldTriangle, intersectMeshes } from './_harness/plainScene.js';
import { outsidePortalPolygons as outsidePortalPolygonsAt, type OutsidePortalCellData } from '@ac/world-geom/portalFlood.js';
import { IndoorViewRecord, backdropVisible, nearPlaneInsideCell, outsideViewVisible } from '@ac/world-geom/records/cellVisibility.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { mirrorCameraX } from './_harness/mirrorCameraX.js';
import { TestCamera } from './_harness/testNode.js';
import { rayThroughNdcInto } from '@ac/world-geom/cameraMatrices.js';
import { cellGeometryGroup } from './_harness/worldGeomBoomScene.js';
import { cellArraysOf } from './_harness/indoorFlood.js';

type PortalPolygon = readonly Vec3[];
/** The outside portals as polygons of three vectors (the region and ray tests below use Vector3 methods on the vertices). */
const outsidePortalPolygons = (ids: Iterable<number>, data: (id: number) => OutsidePortalCellData | null) => outsidePortalPolygonsAt(ids, data, (x, y, z) => new Vec3(x, y, z));

describe('PERF.indoor-two-pass-cost - outsidePortalPolygons places a cell\'s portal like createCellMesh places the cell', () => {
  it('cell-local vertices through the Frame and the landblock offset, AC (x, y, z) -> three (x, z, y)', () => {
    // A doorway 2 m east of a cell turned 90° about AC z (as Yaraq's shop cells are).
    const s = Math.SQRT1_2;
    const data: OutsidePortalCellData = {
      cellStruct: {
        vertexArray: { vertices: new Map([
          [0, { origin: { x: 2, y: -1, z: 0 } }], [1, { origin: { x: 2, y: 1, z: 0 } }], [2, { origin: { x: 2, y: 1, z: 3 } }],
        ]) },
        polygons: new Map([[7, { vertexIndices: [0, 1, 2] }], [8, { vertexIndices: [0, 1, 2] }]]),
      },
      position: { origin: { x: 85.5, y: 109.5, z: 12 }, orientation: { w: s, x: 0, y: 0, z: -s } },
      outsidePortalPolygonIds: [7],
    };
    const polys = outsidePortalPolygons([0x7d640105], () => data)!;
    expect(polys).toHaveLength(1);
    // Rotation -90° about z: (x, y) -> (y, -x). Vertex 0 (2, -1, 0) -> (-1, -2, 0).
    const v0 = polys[0][0];
    expect(v0.x).toBeCloseTo(0x7d * 192 + 85.5 - 1);
    expect(v0.y).toBeCloseTo(12);
    expect(v0.z).toBeCloseTo(0x64 * 192 + 109.5 - 2);
    expect(polys[0][2].y).toBeCloseTo(15);
    // A cell whose data is not loaded yet: no answer (the backdrop keeps drawing).
    expect(outsidePortalPolygons([0x7d640105, 0x7d640106], (id) => (id === 0x7d640105 ? data : null))).toBeNull();
  });
});

// The three eras' real cells: each era's EnvCellRenderer reads the outside
// portals (OtherCellId 0xFFFF) main.ts feeds the gate, and a DungeonCollision
// of the same cells answers ctx.cellAt as main.ts's outdoorCollision does.
const REPO = resolve(__dirname, '..');

/** The game's world camera: 90° vertical FOV (SceneManager), retail znear 0.1, mirrored (WorldMirror). */
function gameCamera(aspect = 2): TestCamera {
  return mirrorCameraX(new TestCamera(90, aspect, 0.1, 4000));
}

interface CellWorld {
  /** Outside portal polygons of the viewer cell's PVS. */
  polys: PortalPolygon[];
  pvs: Set<number>;
  collision: DungeonCollision;
  /** The PVS cells' meshes as EnvCellRenderer builds them (what the cell pass draws). */
  meshes: PoseNode;
}

async function loadCellWorld(portal: string, cell: string, ac1999: boolean, viewerCell: number, withMeshes = false): Promise<CellWorld> {
  const { DatDatabase } = await import('../packages/dat-parser/src/DatDatabase.js');
  const { FileDatBytes } = await import('../packages/dat-parser/src/node/FileDatBytes.js');
  const { ac1999CellOverlay, ac1999PortalOverlay } = await import('../packages/dat-parser/src/era1999/Ac1999Overlay.js');
  const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
  const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
  const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
  const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
  const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
  // Own instances: the AC1999 overlays change reads (verify-ac1999-world-set.ts).
  const portalDb = new DatDatabase(new FileDatBytes(resolve(REPO, portal)));
  const cellDb = new DatDatabase(new FileDatBytes(resolve(REPO, cell)));
  if (ac1999) { portalDb.setOverlay(ac1999PortalOverlay()); cellDb.setOverlay(ac1999CellOverlay()); }
  const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
  const mr = new ModelRenderer(portalDb, mf);
  const env = new EnvCellRenderer(portalDb, cellDb, mf, new SetupModelRenderer(portalDb, mr), mr);
  // main.ts updateIndoorView: the viewer's cell and its VisibleCells.
  const pvs = new Set([viewerCell & 0xffff, ...env.loadEnvCell(viewerCell)!.visibleCells]);
  const ids = [...pvs].map((c) => ((viewerCell & 0xffff0000) | c) >>> 0);
  const polys = outsidePortalPolygons(ids, (id) => env.getCellCollisionData(id))!;
  const collision = new DungeonCollision();
  const meshes = new PoseNode();
  for (const id of ids) {
    const d = env.getCellCollisionData(id)!;
    collision.addCell(id, d.cellStruct, d.position, d.outsidePortalPolygonIds, d.neighborCellIds);
    if (withMeshes) meshes.add(cellGeometryGroup(env, id)!);
  }
  meshes.updateMatrixWorld(true);
  return { polys, pvs, collision, meshes };
}

/** The indoor-view record main.ts's updateIndoorView sets for a viewer in `viewerCell`: its PVS, no portal graph (the backdrop gate needs none), its outside portals. */
function cellCtx(w: CellWorld, viewerCell: number): IndoorViewRecord {
  const r = new IndoorViewRecord();
  r.set(viewerCell >>> 16, w.pvs, viewerCell & 0xffff, null, w.polys, (x, y, z) => w.collision.findCellContaining(x, y, z, viewerCell));
  return r;
}

const blockOrigin = (cellId: number) => ({ x: ((cellId >>> 24) & 0xff) * 192, y: ((cellId >>> 16) & 0xff) * 192 });
/** AC block-local (x, y, z up) -> three world. */
const threeAt = (cellId: number, b: readonly [number, number, number]) => {
  const o = blockOrigin(cellId);
  return new Vec3(o.x + b[0], b[2], o.y + b[1]);
};

interface EraCase {
  era: string; portal: string; cell: string; ac1999: boolean;
  /** The viewer's cell and where it stands (AC block-local), and a view that sees outside / one that does not. */
  cellId: number; eye: [number, number, number]; toward: [number, number, number]; away: [number, number, number];
}
const ERAS: EraCase[] = [
  {
    // End of retail: Yaraq, Nuya bint Mulud the Grocer's shop (world DB: she stands in 0x7D640114 at
    // (78.7, 124.5, 12); building 0x01000E11, cells 0x10E-0x11B). The PVS's outside portals are all
    // north of her: the door 0x119 (x 79-81, y 131.5), 0x115 (x 74-76, y 125, z 16-18.8), 0x11A, 0x10F.
    era: 'end of retail (Yaraq, Nuya\'s shop 0x7D640114)', portal: 'dat/client_portal.dat', cell: 'dat/client_cell_1.dat', ac1999: false,
    cellId: 0x7d640114, eye: [78.7, 124.2, 13.6], toward: [80, 131.5, 13], away: [78.7, 100, 13.6],
  },
  {
    // Dark Majesty: the Holtburg portal bunker (classic Dereth, 0xA9B4 0x185-0x189). In the portal room
    // (y 61-79, floor z 73.7) the hut's doorway (0x189, y 87-88, z 80-83) is up the stairs to the north.
    era: 'Dark Majesty (Holtburg portal bunker 0xA9B40185)', portal: 'dat/sets/classic-dereth/client_portal.dat', cell: 'dat/sets/classic-dereth/client_cell_1.dat', ac1999: false,
    cellId: 0xa9b40185, eye: [108, 70, 75.4], toward: [108, 87.5, 81.5], away: [108, 50, 75.4],
  },
  {
    // AC1999: the Holtburg tavern's front room (0xA9B4 0x155, x 105.5-109.5, y 31.5-40.5, floor z 94). The
    // vestibule 0x165 (the 0.5 m doorway cell at x 97.5-98) holds the door, the outside portal at x 97.5
    // (y 35-37, z 94-96.5); the PVS's others are upstairs (0x15E, z 97.5+) and at x 118.5.
    era: 'AC1999 (Holtburg tavern front room 0xA9B40155)', portal: 'dat-sets/ac1999-retail/portal.dat', cell: 'dat-sets/ac1999-retail/cell.dat', ac1999: true,
    cellId: 0xa9b40155, eye: [107.5, 36, 95.6], toward: [97.5, 36, 95.2], away: [107.5, 36, 0],
  },
];

for (const e of ERAS) {
  const have = existsSync(resolve(REPO, e.portal)) && existsSync(resolve(REPO, e.cell));
  describe.skipIf(!have)(`PERF.indoor-two-pass-cost - ${e.era}`, () => {
    let w: CellWorld;
    beforeAll(async () => { w = await loadCellWorld(e.portal, e.cell, e.ac1999, e.cellId); }, 120_000);

    const look = (at: [number, number, number]) => {
      const cam = gameCamera();
      cam.position.copy(threeAt(e.cellId, e.eye));
      cam.lookAt(threeAt(e.cellId, at));
      cam.updateMatrixWorld();
      return cam;
    };

    it('the viewer\'s cells have outside portals, and they lie in the block; the eye stands in the viewer\'s cell', () => {
      expect(w.polys.length).toBeGreaterThan(0);
      const o = blockOrigin(e.cellId);
      for (const p of w.polys) for (const v of p) {
        expect(v.x).toBeGreaterThanOrEqual(o.x);
        expect(v.x).toBeLessThanOrEqual(o.x + 192);
        expect(v.z).toBeGreaterThanOrEqual(o.y);
        expect(v.z).toBeLessThanOrEqual(o.y + 192);
      }
      const eye = threeAt(e.cellId, e.eye);
      expect(w.collision.findCellContaining(eye.x, eye.z, eye.y, e.cellId)).toBe(e.cellId);
    });

    it('facing the way out the backdrop draws; facing away it is skipped (the near plane stays in the viewer\'s cell)', () => {
      expect(outsideViewVisible(w.polys, cellArraysOf(look(e.toward)))).toBe(true);
      expect(outsideViewVisible(w.polys, cellArraysOf(look(e.away)))).toBe(false);
      const c = cellCtx(w, e.cellId);
      expect(nearPlaneInsideCell(cellArraysOf(look(e.away)), c.cellAt)).toBe(true);
      expect(backdropVisible(c, cellArraysOf(look(e.toward)))).toBe(true);
      expect(backdropVisible(c, cellArraysOf(look(e.away)))).toBe(false);
    });
  });
}

/**
 * Regression (lead's Firefox check of 48024c906, 2026-10-21): in Nuya's shop,
 * at two of eight turns, the right of the screen showed the flat clear colour
 * where 622f9ddd9 drew the building's stone. No outside portal of the
 * building's 14 cells (all in each other's PVS) was in the frustum, but the
 * camera stood within ~0.25 m of a wall: the near plane (0.1 m out, 0.2 m to
 * each side at 90° x 2:1) cut the wall, so the frame saw past it, where only
 * the landscape pass draws. The gate now also draws the backdrop whenever the
 * near rectangle leaves the eye's cell (nearPlaneInsideCell).
 *
 * A pose sweep over Nuya's room (0x114) and the hall behind it (0x113): rays
 * from the near plane through the drawn cell meshes find every pose where
 * something past the cells shows, and the gate must draw the backdrop there.
 */
const NUYA = { portal: 'dat/client_portal.dat', cell: 'dat/client_cell_1.dat', viewer: 0x7d640113 };
describe.skipIf(!(existsSync(resolve(REPO, NUYA.portal)) && existsSync(resolve(REPO, NUYA.cell))))(
  'PERF.indoor-two-pass-cost - Yaraq, Nuya\'s shop (0x7D64 0x10E-0x11B): a camera against a wall still gets the backdrop',
  () => {
    let w: CellWorld;
    beforeAll(async () => { w = await loadCellWorld(NUYA.portal, NUYA.cell, false, NUYA.viewer, true); }, 120_000);

    const pose = (cell: number, eye: Vec3, yawDeg: number) => {
      const cam = gameCamera();
      cam.position.copy(eye);
      const a = (yawDeg * Math.PI) / 180;
      cam.lookAt(eye.x + Math.cos(a), eye.y, eye.z + Math.sin(a));
      cam.updateMatrixWorld();
      return { cam, ctx: cellCtx(w, cell) };
    };
    const ray = { origin: new Vec3(), direction: new Vec3() };
    const ndc = new Vec3();
    /** Screen points (7 x 7) whose ray from the near plane meets none of the drawn cells: the landscape pass's pixels. */
    const pastTheCells = (cam: TestCamera): number => {
      let n = 0;
      for (let i = -3; i <= 3; i++) for (let j = -3; j <= 3; j++) {
        const sx = (i / 3) * 0.95, sy = (j / 3) * 0.95;
        rayThroughNdcInto(ray, cam.record, sx, sy);
        // Vector3.unproject: the projection inverse, then the camera's world matrix.
        ray.origin.copy(ndc.set(sx, sy, -1).applyMatrix4(cam.projectionMatrixInverse).applyMatrix4(cam.matrixWorld));
        if (intersectMeshes([w.meshes], ray.origin, ray.direction).length === 0) n++;
      }
      return n;
    };

    it('the reported view: against the hall\'s west wall, turned 135°, no outside portal is in view yet the wall is cut - the backdrop draws', () => {
      const eye = threeAt(NUYA.viewer, [74.3, 130.8, 13.7]);
      const { cam, ctx } = pose(NUYA.viewer, eye, 135);
      expect(w.collision.findCellContaining(eye.x, eye.z, eye.y, NUYA.viewer)).toBe(NUYA.viewer);
      expect(outsideViewVisible(w.polys, cellArraysOf(cam))).toBe(false); // 48024c906's gate: skipped
      expect(pastTheCells(cam)).toBeGreaterThan(0); // ...but the frame sees past the wall
      expect(nearPlaneInsideCell(cellArraysOf(cam), ctx.cellAt)).toBe(false);
      expect(backdropVisible(ctx, cellArraysOf(cam))).toBe(true); // the backdrop draws
    });

    it('sweep: wherever the frame sees past the cells, the backdrop draws; it is still skipped in a good share of poses', () => {
      let poses = 0, skipped = 0, missed = 0, oldMissed = 0;
      const misses: string[] = [];
      for (const cell of [0x7d640113, 0x7d640114]) {
        const box = { min: new Vec3(Infinity, Infinity, Infinity), max: new Vec3(-Infinity, -Infinity, -Infinity) };
        for (const m of w.meshes.children) if (m.userData.envCellId === cell) m.traverse((n) => {
          if (!(n instanceof PlainMesh)) return;
          forEachWorldTriangle(n, (a, b, c) => { for (const v of [a, b, c]) { box.min.set(Math.min(box.min.x, v.x), Math.min(box.min.y, v.y), Math.min(box.min.z, v.z)); box.max.set(Math.max(box.max.x, v.x), Math.max(box.max.y, v.y), Math.max(box.max.z, v.z)); } });
        });
        for (let x = box.min.x + 0.15; x < box.max.x; x += 0.6) for (let z = box.min.z + 0.15; z < box.max.z; z += 0.6) {
          for (const h of [1.0, 1.8]) {
            const eye = new Vec3(x, box.min.y + h, z);
            if (w.collision.findCellContaining(eye.x, eye.z, eye.y, cell) !== cell) continue;
            for (let yaw = 0; yaw < 360; yaw += 45) {
              const { cam, ctx } = pose(cell, eye, yaw);
              poses++;
              const drawn = backdropVisible(ctx, cellArraysOf(cam));
              if (!drawn) skipped++;
              if (pastTheCells(cam) === 0) continue;
              if (!outsideViewVisible(w.polys, cellArraysOf(cam))) oldMissed++;
              if (!drawn) { missed++; if (misses.length < 5) misses.push(`${cell.toString(16)} (${x.toFixed(2)}, ${z.toFixed(2)}) yaw ${yaw}`); }
            }
          }
        }
      }
      expect(misses).toEqual([]);
      expect(missed).toBe(0);
      expect(oldMissed).toBeGreaterThan(0); // the sweep does reach the reported case
      expect(poses).toBeGreaterThan(500);
      expect(skipped / poses).toBeGreaterThan(0.1);
    }, 120_000);
  },
);
