/**
 * BUG.feet-sunk-in-cell-floor - owner report 2026-12-03: after portaling, characters walk with
 * their feet sunk into the floor (a dungeon room's flat stone floor in the screenshot).
 *
 * Bodies stand on a cell's physics floor at the cell's DAT frame (DungeonCollision.addCell). Every
 * env cell used to be DRAWN 0.05 m above that frame (EnvCellRenderer.createCellMesh's z-fight lift),
 * so every body in a dungeon showed 0.05 m below the drawn floor, plus the walk cycle's own boot dip.
 * A live probe measured it in cell 0x86020115: feet and collision floor -12.000, drawn floor -11.950.
 * The lift exists only against terrain coplanar with a building floor, so only SeenOutside cells
 * keep it (envCellDrawLift); a sealed cell is drawn at its frame.
 *
 * The DAT half pins what the runtime gets: the drawn floor triangle against the collision floor a
 * body stands on, through the real createCellMesh and DungeonCollision.addCell.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { openDat, dataPath } from './_harness/dat.js';
import { EnvCellFlags } from '../packages/dat-parser/src/file-types/EnvCell.js';
import { envCellDrawLift, SURFACE_CELL_DRAW_LIFT } from '../packages/renderer/src/world/EnvCellRenderer.js';

describe('BUG.feet-sunk-in-cell-floor - envCellDrawLift', () => {
  it('draws a sealed cell at its frame and lifts only a SeenOutside cell', () => {
    expect(envCellDrawLift(0)).toBe(0);
    expect(envCellDrawLift(EnvCellFlags.HasStaticObjs)).toBe(0);
    expect(envCellDrawLift(EnvCellFlags.SeenOutside)).toBe(SURFACE_CELL_DRAW_LIFT);
    expect(envCellDrawLift(EnvCellFlags.SeenOutside | EnvCellFlags.HasStaticObjs)).toBe(SURFACE_CELL_DRAW_LIFT);
    expect(SURFACE_CELL_DRAW_LIFT).toBeGreaterThan(0);
  });
});

const PORTAL = dataPath('dat/client_portal.dat');
const CELL = dataPath('dat/client_cell_1.dat');
const datPresent = existsSync(PORTAL) && existsSync(CELL);
/** The dungeon room the live probe stood in (@teleloc 0x86020115 [190 -240 -11.5]). */
const DUNGEON_CELL = 0x86020115;
/** A Holtburg building cell (SeenOutside) with a level floor. */
const SURFACE_CELL = 0xa9b40101;

interface FloorGap { flags: number; samples: number; gaps: number[] }

describe.skipIf(!datPresent)('BUG.feet-sunk-in-cell-floor - drawn cell floor vs the floor bodies stand on (needs DAT files)', () => {
  const result = new Map<number, FloorGap>();

  beforeAll(async () => {
    const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
    const { DungeonCollision } = await import('../packages/renderer/src/world/DungeonCollision.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const portalDb = openDat(PORTAL);
    const cellDb = openDat(CELL);
    const materialFactory = new MaterialFactory(portalDb, new TextureManager(portalDb));
    const modelRenderer = new ModelRenderer(portalDb, materialFactory);
    const renderer = new EnvCellRenderer(portalDb, cellDb, materialFactory, new SetupModelRenderer(portalDb, modelRenderer), modelRenderer);

    for (const cellId of [DUNGEON_CELL, SURFACE_CELL]) {
      const env = renderer.loadEnvCell(cellId)!;
      const coll = renderer.getCellCollisionData(cellId)!;
      const dc = new DungeonCollision();
      dc.addCell(cellId, coll.cellStruct, coll.position, coll.outsidePortalPolygonIds, coll.neighborCellIds);
      const group = renderer.createCellMesh(cellId)!;
      group.updateMatrixWorld(true);
      const gaps: number[] = [];
      const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3();
      for (const child of group.children) {
        const mesh = child as THREE.Mesh;
        if (!mesh.isMesh || !mesh.userData.cellGeometry) continue;
        const pos = mesh.geometry.attributes.position;
        const idx = mesh.geometry.index!;
        for (let t = 0; t + 2 < idx.count; t += 3) {
          a.fromBufferAttribute(pos, idx.getX(t)).applyMatrix4(mesh.matrixWorld);
          b.fromBufferAttribute(pos, idx.getX(t + 1)).applyMatrix4(mesh.matrixWorld);
          c.fromBufferAttribute(pos, idx.getX(t + 2)).applyMatrix4(mesh.matrixWorld);
          n.subVectors(b, a).cross(c.clone().sub(a));
          if (n.lengthSq() < 1e-8 || Math.abs(n.normalize().y) < 0.99) continue; // level floor triangles only
          const x = (a.x + b.x + c.x) / 3, y = (a.y + b.y + c.y) / 3, z = (a.z + b.z + c.z) / 3;
          // The floor a body standing here is on: searched from just above the drawn triangle.
          const floor = dc.getFloorHeight(x, z, y + 0.3, 1);
          if (floor === null || Math.abs(floor - y) > 0.2) continue; // a ceiling or another storey
          gaps.push(y - floor);
        }
      }
      result.set(cellId, { flags: env.flags, samples: gaps.length, gaps });
    }
  }, 120_000);

  it('the dungeon cell is sealed and the Holtburg cell SeenOutside (the fixtures mean what they say)', () => {
    expect(result.get(DUNGEON_CELL)!.flags & EnvCellFlags.SeenOutside).toBe(0);
    expect(result.get(SURFACE_CELL)!.flags & EnvCellFlags.SeenOutside).not.toBe(0);
  });

  it('a sealed cell draws its floor exactly where bodies stand (no sunk feet)', () => {
    const r = result.get(DUNGEON_CELL)!;
    expect(r.samples).toBeGreaterThan(0);
    for (const g of r.gaps) expect(Math.abs(g)).toBeLessThan(1e-3);
  });

  it('a SeenOutside cell keeps its lift over coplanar terrain', () => {
    const r = result.get(SURFACE_CELL)!;
    expect(r.samples).toBeGreaterThan(0);
    for (const g of r.gaps) expect(g).toBeCloseTo(SURFACE_CELL_DRAW_LIFT, 3);
  });
});
