/**
 * BUG.doorway-pvs-over-terrain (Reddit, Holtburg, end of retail, 2026-11-01):
 * "now when i step out of a building, there is a narrow window where I can
 * see through terrain, into basements, and to houses below me in holt."
 *
 * With the camera in a surface cell, retail draws the landscape, clears depth
 * and draws the viewer's cells over it (PView::DrawCells @ 005a4840). Those cells were the camera cell's whole VisibleCells, and a
 * doorway cell's PVS is its whole building: in Holtburg 0xA9B4 the doorway
 * 0x145 sees all 17 cells of its house, the cellar 0x147-0x149 (z 90-93.8,
 * under the street at 94) among them. While a trailing camera crossed the
 * doorway on the way out, every room of the house, cellar included, drew
 * over the terrain and the house's own walls.
 *
 * Retail floods: PView::ConstructView (CEnvCell) @ 005a57b0 goes from the
 * viewer's cell through each portal the viewer is on the open side of
 * (PView::InitCell @ 005a4b70) and whose polygon survives clipping against
 * the view so far (PView::ClipPortals @ 005a5520 → GetClip @ 005a4320), into
 * cells of the PVS only (PView::add_views @ 005a5210, CEnvCell::GetVisible @
 * 0052dc10), and draws each reached cell inside its clipped view. Ours:
 * floodIndoorView (screen rectangles, @ac/world-geom portalFlood.ts). What this file pins is the flood
 * (the portals reached and their rectangles); C3-z deleted three's scissored per-rectangle draw
 * (renderIndoorView) and the tests that drove it: acgl2 draws the cells under these rectangles.
 */
import { Mat4, TestCamera, Vec3 } from './_harness/testNode.js';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  cellPortalGraph as cellPortalGraphAt, FULL_VIEW, portalClipRect as portalClipRectAt,
  type CellPortalData, type CellPortalView as WgCellPortalView, type ClipRect, type PortalGraph as WgPortalGraph,
} from '@ac/world-geom/portalFlood.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { mirrorCameraX } from './_harness/mirrorCameraX.js';
import { floodFromCamera as floodIndoorView } from './_harness/indoorFlood.js';

/** The graph and its portals with three vectors for the polygon vertices, as this file's fixtures build them. */
type CellPortalView = WgCellPortalView<Vec3>;
type PortalGraph = WgPortalGraph<Vec3>;
const threeVertex = (x: number, y: number, z: number): Vec3 => new Vec3(x, y, z);
const cellPortalGraph = (ids: Iterable<number>, data: (id: number) => CellPortalData | null) => cellPortalGraphAt(ids, data, threeVertex);
const portalClipRect = (verts: readonly Vec3[], viewProj: Mat4, parent: ClipRect, out: ClipRect): boolean => portalClipRectAt(verts, viewProj.elements, parent, out);

const REPO = resolve(__dirname, '..');

afterEach(() => { vi.restoreAllMocks(); });

/** The game's camera: 90° vertical at 2:1, mirrored as SceneManager mirrors it. */
const gameCamera = (aspect = 2) => mirrorCameraX(new TestCamera(90, aspect, 0.1, 4000));

/** A square portal 2 m wide in the plane z = `z` (three world), seen through only by a viewer on its `viewer` side. */
function squarePortal(other: number, z: number, x = 0, viewer: 'viewer+z' | 'viewer-z' = 'viewer+z'): CellPortalView {
  const verts = [new Vec3(x - 1, -1, z), new Vec3(x + 1, -1, z), new Vec3(x + 1, 1, z), new Vec3(x - 1, 1, z)];
  // AC (x, y, z) = three (x, z, y): the plane is AC y = z, normal +y.
  return { other, plane: { nx: 0, ny: 1, nz: 0, d: -z }, requirePositive: viewer === 'viewer+z', verts };
}

describe('floodIndoorView — PView::ConstructView as screen rectangles (synthetic cells)', () => {
  // Camera at the origin looking down -z. Cell 1 (the viewer's) has a portal ahead (z -4) to 2, one
  // behind (z +4) to 3, and an outside portal; 2 leads on to 4 (z -8) and back to 1; 5 is not in the PVS.
  const cam = () => { const c = new TestCamera(60, 1, 0.1, 1000); c.updateMatrixWorld(); return c; };
  const graph = (): Map<number, CellPortalView[]> => new Map([
    [1, [squarePortal(2, -4), squarePortal(3, 4, 0, 'viewer-z'), { ...squarePortal(0xffff, -4, 5), other: 0xffff }, squarePortal(5, -4, -3)]],
    [2, [squarePortal(4, -8), squarePortal(1, -4, 0, 'viewer-z')]],
    [3, [squarePortal(1, 4, 0, 'viewer+z')]],
    [4, []],
  ]);

  it('reaches the cells through portals in view, each in a rectangle inside the one it is seen from', () => {
    const out = floodIndoorView(1, graph(), cam(), new Map());
    expect([...out.keys()].sort()).toEqual([1, 2, 4]);
    expect(out.get(1)).toEqual(FULL_VIEW);
    const r2 = out.get(2)!, r4 = out.get(4)!;
    expect(r2.x1 - r2.x0).toBeLessThan(1);
    expect(r4.x0).toBeGreaterThanOrEqual(r2.x0);
    expect(r4.x1).toBeLessThanOrEqual(r2.x1);
    expect(r4.x1 - r4.x0).toBeLessThan(r2.x1 - r2.x0);
  });

  it('a portal behind the camera, one seen from its closed side, an outside portal and a cell outside the PVS open nothing', () => {
    // Above: 3 is behind the camera, the outside portal and 5 (not in the graph) are ahead. Turned to face +z, 3 opens.
    const c = cam();
    c.quaternion.set(0, 1, 0, 0); // a half turn about +Y (TestNode.rotation is not wired to the quaternion)
    c.updateMatrixWorld();
    expect([...floodIndoorView(1, graph(), c, new Map()).keys()].sort()).toEqual([1, 3]);
    const g = graph();
    g.get(1)![1] = squarePortal(3, 4, 0, 'viewer+z'); // the same portal seen from its closed side
    expect([...floodIndoorView(1, g, c, new Map()).keys()]).toEqual([1]);
  });

  it('a portal with no resolved polygon stays open with its cell\'s rectangle (never less than retail)', () => {
    const g = graph();
    g.set(4, [{ other: 3, plane: null, requirePositive: true, verts: [] }]);
    const out = floodIndoorView(1, g, cam(), new Map());
    expect(out.get(3)).toEqual(out.get(4));
  });

  it('portalClipRect cuts a polygon at the eye, not at the near plane: a doorway the camera stands in opens the whole view', () => {
    const c = cam();
    const vp = new Mat4().multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse);
    const out: ClipRect = { x0: 0, y0: 0, x1: 0, y1: 0 };
    // 5 cm ahead (nearer than the 0.1 m near plane), 2 m square: covers the screen.
    expect(portalClipRect(squarePortal(2, -0.05).verts, vp, FULL_VIEW, out)).toBe(true);
    expect(out).toEqual(FULL_VIEW);
    // Straddling the eye (half behind it): still the forward half's rectangle.
    const straddle = [new Vec3(-1, -1, 1), new Vec3(-1, -1, -3), new Vec3(-1, 1, -3), new Vec3(-1, 1, 1)];
    expect(portalClipRect(straddle, vp, FULL_VIEW, out)).toBe(true);
    // the fixture's projection carries the CORE.18 mirror, so world x = -1 lands on the RIGHT: the forward half runs from its far corner to the screen edge
    expect(out.x0).toBeCloseTo(1 / (3 * Math.tan(Math.PI / 6)), 9);
    expect(out.x1).toBe(1);
    // Wholly off to the side, or wholly behind: nothing.
    expect(portalClipRect(squarePortal(2, -4, 20).verts, vp, FULL_VIEW, out)).toBe(false);
    expect(portalClipRect(squarePortal(2, 4).verts, vp, FULL_VIEW, out)).toBe(false);
  });
});

// ── Real cells, all three eras ─────────────────────────────────────────────

interface CellWorld {
  pvs: Set<number>;
  graph: PortalGraph;
  collision: DungeonCollision;
}

async function loadCellWorld(portal: string, cell: string, ac1999: boolean, viewerCell: number): Promise<CellWorld> {
  const { DatDatabase } = await import('../packages/dat-parser/src/DatDatabase.js');
  const { FileDatBytes } = await import('../packages/dat-parser/src/node/FileDatBytes.js');
  const { ac1999CellOverlay, ac1999PortalOverlay } = await import('../packages/dat-parser/src/era1999/Ac1999Overlay.js');
  const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
  const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
  const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
  const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
  const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
  const portalDb = new DatDatabase(new FileDatBytes(resolve(REPO, portal)));
  const cellDb = new DatDatabase(new FileDatBytes(resolve(REPO, cell)));
  if (ac1999) { portalDb.setOverlay(ac1999PortalOverlay()); cellDb.setOverlay(ac1999CellOverlay()); }
  const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
  const mr = new ModelRenderer(portalDb, mf);
  const env = new EnvCellRenderer(portalDb, cellDb, mf, new SetupModelRenderer(portalDb, mr), mr);
  // main.ts updateIndoorView: the camera's cell and its VisibleCells, and their portals.
  const pvs = new Set([viewerCell & 0xffff, ...env.loadEnvCell(viewerCell)!.visibleCells]);
  const ids = [...pvs].map((c) => ((viewerCell & 0xffff0000) | c) >>> 0);
  const graph = cellPortalGraph(ids, (id) => env.getCellCollisionData(id))!;
  const collision = new DungeonCollision();
  for (const id of ids) {
    const d = env.getCellCollisionData(id)!;
    collision.addCell(id, d.cellStruct, d.position, d.outsidePortalPolygonIds, d.neighborCellIds);
  }
  return { pvs, graph, collision };
}

const centre = (p: CellPortalView) => p.verts.reduce((a, v) => a.add(v), new Vec3()).multiplyScalar(1 / p.verts.length);

interface EraCase {
  era: string; portal: string; cell: string; ac1999: boolean;
  /** A doorway cell (an outside portal and one portal in) of a house with a cellar or an upper floor. */
  doorway: number;
  /** Cells of the doorway's PVS under the street or on another floor (they drew over the terrain). */
  hidden: number[];
  /** The room the doorway leads into. */
  room: number;
}

const ERAS: EraCase[] = [
  {
    // End of retail: Holtburg 0xA9B4, the house of cells 0x13F-0x150 (street level z 94). Its doorway 0x145
    // (x ~136, y ~5) leads into 0x143; the cellar 0x147-0x149 (z 90-93.8) lies under the street.
    era: 'end of retail (Holtburg 0xA9B4, doorway 0x145, cellar 0x147-0x149)', portal: 'dat/client_portal.dat', cell: 'dat/client_cell_1.dat', ac1999: false,
    doorway: 0xa9b40145, hidden: [0x147, 0x148, 0x149], room: 0x143,
  },
  {
    // Dark Majesty: the same Holtburg house in classic Dereth.
    era: 'Dark Majesty (Holtburg 0xA9B4, doorway 0x145, cellar 0x147-0x149)', portal: 'dat/sets/classic-dereth/client_portal.dat', cell: 'dat/sets/classic-dereth/client_cell_1.dat', ac1999: false,
    doorway: 0xa9b40145, hidden: [0x147, 0x148, 0x149], room: 0x143,
  },
  {
    // AC1999: the Holtburg tavern's vestibule 0x165 (the 0.5 m doorway cell at x 97.5-98) into the front room
    // 0x163; the upstairs rooms are in its PVS.
    era: 'AC1999 (Holtburg tavern, doorway 0x165)', portal: 'dat-sets/ac1999-retail/portal.dat', cell: 'dat-sets/ac1999-retail/cell.dat', ac1999: true,
    doorway: 0xa9b40165, hidden: [], room: 0x163,
  },
];

for (const e of ERAS) {
  const have = existsSync(resolve(REPO, e.portal)) && existsSync(resolve(REPO, e.cell));
  describe.skipIf(!have)(`BUG.doorway-pvs-over-terrain — ${e.era}`, () => {
    let w: CellWorld;
    let out: CellPortalView;
    let inward: CellPortalView;
    beforeAll(async () => {
      w = await loadCellWorld(e.portal, e.cell, e.ac1999, e.doorway);
      const ps = w.graph.get(e.doorway & 0xffff)!;
      out = ps.find((p) => p.other === 0xffff)!;
      inward = ps.find((p) => p.other === e.room)!;
    }, 120_000);

    /** The trailing camera in the doorway, between its two portals, turned `yaw` from straight out and pitched `pitch` (degrees). */
    const doorwayCamera = (yaw: number, pitch: number) => {
      const a = centre(inward), b = centre(out);
      const eye = a.clone().add(b).multiplyScalar(0.5);
      const outward = b.clone().sub(a).setY(0).normalize();
      const dir = outward.clone().applyAxisAngle(new Vec3(0, 1, 0), (yaw * Math.PI) / 180);
      dir.y = Math.tan((pitch * Math.PI) / 180);
      const cam = gameCamera();
      cam.position.copy(eye);
      cam.lookAt(eye.clone().add(dir));
      cam.updateMatrixWorld();
      return cam;
    };

    it('the doorway sees outside and into its room; its PVS holds the cells retail never draws from there', () => {
      expect(out).toBeDefined();
      expect(inward).toBeDefined();
      for (const c of e.hidden) expect(w.pvs.has(c)).toBe(true);
      expect(w.pvs.size).toBeGreaterThan(4);
      const eye = doorwayCamera(0, 0).position;
      expect(w.collision.findCellContaining(eye.x, eye.z, eye.y, e.doorway)).toBe(e.doorway >>> 0);
    });

    it('looking out of the doorway (the step-out camera), the flood reaches the doorway cell alone', () => {
      for (const pitch of [-35, -20, -10, 0]) {
        const reached = floodIndoorView(e.doorway & 0xffff, w.graph, doorwayCamera(0, pitch), new Map());
        expect([...reached.keys()], `pitch ${pitch}`).toEqual([e.doorway & 0xffff]);
      }
    });

    // EoL 0x145 at yaw 75° pitch -35°: the room 0x143 opens on the right; across it, 4.6 m off, the cellar
    // hatch 0x143 → 0x146 is seen at a graze, and through it 0x147 in a 0.06 x 0.012 NDC sliver. Retail
    // draws that sliver too (its GetClip keeps the hatch); never the cellar over the street.
    it('turned along the wall the room comes into view at the screen\'s edge; the cellar at most through its hatch', () => {
      let inView = 0, clipped = 0;
      for (let yaw = -75; yaw <= 75; yaw += 15) {
        for (const pitch of [-35, -20, -10, 0]) {
          const reached = floodIndoorView(e.doorway & 0xffff, w.graph, doorwayCamera(yaw, pitch), new Map());
          for (const c of e.hidden) {
            const h = reached.get(c);
            if (h) expect((h.x1 - h.x0) * (h.y1 - h.y0), `yaw ${yaw} pitch ${pitch}: 0x${c.toString(16)}`).toBeLessThan(0.01);
          }
          const r = reached.get(e.room);
          if (!r) continue;
          inView++;
          if ((r.x1 - r.x0) * (r.y1 - r.y0) < 4) clipped++;
        }
      }
      expect(inView).toBeGreaterThan(0); // the sweep does turn far enough to see in
      expect(clipped).toBeGreaterThan(0);
    });

    it('looking in, the room is reached, clipped to the doorway; nothing past the PVS', () => {
      const reached = floodIndoorView(e.doorway & 0xffff, w.graph, doorwayCamera(180, -10), new Map());
      expect(reached.has(e.room)).toBe(true);
      for (const c of reached.keys()) expect(w.pvs.has(c)).toBe(true);
    });

  });
}

/**
 * BUG.bunker-terrain-over-stairs stays fixed: in the classic Holtburg portal
 * bunker (0xA9B4 0x185-0x189) the room under the landscape, seen from the
 * hut's doorway down the stairs, is still reached by the flood (and so drawn after the depth
 * clear, over the terrain that lies above it).
 */
const BUNKER = { portal: 'dat/sets/classic-dereth/client_portal.dat', cell: 'dat/sets/classic-dereth/client_cell_1.dat', hut: 0xa9b40189, room: 0x185 };
describe.skipIf(!(existsSync(resolve(REPO, BUNKER.portal)) && existsSync(resolve(REPO, BUNKER.cell))))(
  'BUG.doorway-pvs-over-terrain — the classic Holtburg bunker still shows its room from the hut',
  () => {
    let w: CellWorld;
    beforeAll(async () => { w = await loadCellWorld(BUNKER.portal, BUNKER.cell, false, BUNKER.hut); }, 120_000);
    // AC block-local -> three world (0xA9B4: x 169*192, y 180*192).
    const at = (x: number, y: number, z: number) => new Vec3(0xa9 * 192 + x, z, 0xb4 * 192 + y);
    const look = (from: Vec3, to: Vec3) => {
      const cam = gameCamera();
      cam.position.copy(from);
      cam.lookAt(to);
      cam.updateMatrixWorld();
      return cam;
    };

    it('from the hut\'s doorway, looking down the stairs, the room is reached', () => {
      const eye = at(108, 87.5, 81.5);
      expect(w.collision.findCellContaining(eye.x, eye.z, eye.y, BUNKER.hut)).toBe(BUNKER.hut);
      const cam = look(eye, at(108, 70, 74));
      const reached = floodIndoorView(BUNKER.hut & 0xffff, w.graph, cam, new Map());
      expect(reached.has(BUNKER.room)).toBe(true);
    });

    it('stepping out of the hut (looking north, away from the stairs), the room is not reached', () => {
      const eye = at(108, 87.5, 81.5);
      const reached = floodIndoorView(BUNKER.hut & 0xffff, w.graph, look(eye, at(108, 110, 80)), new Map());
      expect(reached.has(BUNKER.room)).toBe(false);
    });
  },
);
