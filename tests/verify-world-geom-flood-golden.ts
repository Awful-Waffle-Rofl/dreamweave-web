/**
 * @ac/world-geom portal flood carve: the three-free flood maths in @ac/world-geom (portalFlood.ts, doorwayFlood.ts, gatePortalPoly.ts)
 * and the renderer wrappers that kept their old signatures (scene/IndoorView.ts, dreamweave/world/doorwayFlood.ts) give EXACTLY the
 * answers the pre-carve renderer code gave.
 *
 * The expected values (tests/_harness/worldGeomFloodGoldenValues.ts) were produced by tools/wg-flood-golden-gen.ts running the ORIGINAL
 * renderer functions at origin/main 26812db5 over the scenarios of tests/_harness/worldGeomFloodScenarios.ts: 13 hand-placed camera
 * poses (8 real + 5 synthetic) plus sweeps (every cell's centre, four headings; both sides of every outside portal at three distances) on the Holtburg
 * 0xA9B4 interiors, the dungeon 0x5950 and a synthetic chain of rooms. Compared with `toEqual` on strings, so to the last bit.
 *
 * The synthetic block needs no dats and always runs (CI has none); the Holtburg and dungeon parts skip without the client dats.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import * as wgFlood from '@ac/world-geom/portalFlood.js';
import * as wgDoorway from '@ac/world-geom/doorwayFlood.js';
import * as indoor from '../packages/renderer/src/scene/IndoorView.js';
import * as rendererDoorway from '../packages/renderer/src/dreamweave/world/doorwayFlood.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { SYNTH_BLOCK, openFloodData, syntheticFloodData, type FloodData } from './_harness/worldGeomFloodData.js';
import { buildPose, runScenarios, type BlockInput, type FloodImpl, type PoseSpec } from './_harness/worldGeomFloodScenarios.js';
import { GOLDEN } from './_harness/worldGeomFloodGoldenValues.js';

/** The renderer's own functions, through their old import paths and signatures. */
const rendererImpl: FloodImpl = {
  cellPortalGraph: indoor.cellPortalGraph,
  outsidePortalPolygons: indoor.outsidePortalPolygons,
  portalClipRect: (verts, pose, parent, out) => indoor.portalClipRect(verts as THREE.Vector3[], pose.viewProj, parent, out),
  floodIndoorView: (viewerCell, graph, pose, out) => indoor.floodIndoorView(viewerCell, graph as indoor.PortalGraph, pose.camera, out),
  doorway: rendererDoorway,
};

/** The carved functions, called directly with plain numbers. */
const worldGeomImpl: FloodImpl = {
  cellPortalGraph: wgFlood.cellPortalGraph,
  outsidePortalPolygons: wgFlood.outsidePortalPolygons,
  portalClipRect: (verts, pose, parent, out) => wgFlood.portalClipRect(verts, pose.view.e, parent, out),
  floodIndoorView: (viewerCell, graph, pose, out) => wgFlood.floodIndoorView(viewerCell, graph, pose.view, out),
  doorway: wgDoorway,
};

const HAND = GOLDEN.hand as unknown as PoseSpec[];
const EXPECTED = GOLDEN.results as unknown as { graphs: Record<string, unknown>; hand: Record<string, unknown>; insideSweep: Record<string, unknown>; outsideSweep: Record<string, unknown> };

const pick = (o: Record<string, unknown>, keys: string[]): Record<string, unknown> => Object.fromEntries(keys.map((k) => [k, o[k]]));
/** The golden restricted to some blocks (their hand poses, graph, sweeps). */
function expectedFor(blocks: number[]): Record<string, unknown> {
  const keys = blocks.map((b) => b.toString(16));
  return {
    graphs: pick(EXPECTED.graphs, keys),
    hand: pick(EXPECTED.hand, HAND.filter((h) => blocks.includes(h.block)).map((h) => h.name)),
    insideSweep: pick(EXPECTED.insideSweep, keys),
    outsideSweep: pick(EXPECTED.outsideSweep, keys),
  };
}
const handFor = (blocks: number[]): PoseSpec[] => HAND.filter((h) => blocks.includes(h.block));

describe('world-geom portal flood: the synthetic chain (no dats)', () => {
  const synth: BlockInput[] = [{ block: SYNTH_BLOCK, fd: syntheticFloodData() }];

  it('the golden carries the synthetic block and its five hand poses', () => {
    expect(Object.keys(EXPECTED.graphs)).toContain(SYNTH_BLOCK.toString(16));
    expect(handFor([SYNTH_BLOCK]).map((h) => h.name)).toEqual(['synth-chain', 'synth-chain-mirrored', 'synth-chain-exact', 'synth-outside-in', 'synth-in-plane']);
  });

  it('the carved functions called directly give the pre-carve answers, bit for bit', () => {
    expect(runScenarios(worldGeomImpl, { hand: handFor([SYNTH_BLOCK]) }, synth)).toEqual(expectedFor([SYNTH_BLOCK]));
  });

  it('the renderer wrappers (old paths, three camera and matrix) give the same answers', () => {
    expect(runScenarios(rendererImpl, { hand: handFor([SYNTH_BLOCK]) }, synth)).toEqual(expectedFor([SYNTH_BLOCK]));
  });

  it('the golden discriminates: one plane sign flipped in the graph, or one vertex nudged by an ulp, no longer matches', () => {
    const tamper = (f: (p: wgFlood.CellPortalView) => wgFlood.CellPortalView): FloodImpl => ({
      ...worldGeomImpl,
      cellPortalGraph: (ids, data) => {
        const g = wgFlood.cellPortalGraph(ids, data);
        if (!g) return g;
        for (const [cell, ps] of g) g.set(cell, ps.map(f));
        return g;
      },
    });
    const flipped = tamper((p) => (p.plane ? { ...p, plane: { ...p.plane, nx: -p.plane.nx, ny: -p.plane.ny, nz: -p.plane.nz, d: -p.plane.d } } : p));
    expect(runScenarios(flipped, { hand: handFor([SYNTH_BLOCK]) }, synth)).not.toEqual(expectedFor([SYNTH_BLOCK]));
    let nudged = false;
    const ulp = tamper((p) => {
      if (nudged || p.verts.length === 0) return p;
      nudged = true;
      const v = p.verts[0];
      return { ...p, verts: [{ x: v.x + Math.abs(v.x) * 2 ** -52, y: v.y, z: v.z }, ...p.verts.slice(1)] };
    });
    expect(runScenarios(ulp, { hand: handFor([SYNTH_BLOCK]) }, synth)).not.toEqual(expectedFor([SYNTH_BLOCK]));
  });

  it('the scenarios flood: each hand pose reaches more than its own cell and the sweeps seed gates', () => {
    const r = runScenarios(worldGeomImpl, { hand: handFor([SYNTH_BLOCK]) }, synth) as { hand: Record<string, { floodCells: string }>; outsideSweep: Record<string, { seededTotal: number }> };
    for (const h of Object.values(r.hand)) expect(h.floodCells.split(',').length).toBeGreaterThan(1);
    expect(r.outsideSweep[SYNTH_BLOCK.toString(16)].seededTotal).toBeGreaterThan(0);
  });

  it('the renderer wrappers keep their types: outside polygons are three vectors, graph vertices read as x, y, z, floodViewOf reads the camera', () => {
    const fd = synth[0].fd;
    const polys = indoor.outsidePortalPolygons(fd.ids, fd.data)!;
    expect(polys.length).toBeGreaterThan(0);
    for (const poly of polys) for (const v of poly) expect(v).toBeInstanceOf(THREE.Vector3);
    const plain = wgFlood.outsidePortalPolygons(fd.ids, fd.data)!;
    expect(polys.map((p) => p.map((v) => [v.x, v.y, v.z]))).toEqual(plain.map((p) => p.map((v) => [v.x, v.y, v.z])));
    const pose = buildPose(HAND.find((h) => h.name === 'synth-chain')!);
    const eye = { x: 0, y: 0, z: 0 };
    const view = rendererDoorway.floodViewOf(pose.camera, pose.viewProj, eye);
    expect(view.e).toBe(pose.viewProj.elements);
    expect(view.eye).toBe(eye);
    expect(view.eye).toEqual(pose.view.eye);
  });
});

const HAVE_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);

describe.skipIf(!HAVE_DATS)('world-geom portal flood: Holtburg 0xA9B4 interiors and the dungeon 0x5950 (DATs)', () => {
  let blocks: BlockInput[] = [];
  const BLOCKS = [0xa9b4, 0x5950, SYNTH_BLOCK];

  beforeAll(async () => {
    const dats = { portalDb: openDat(DAT_PATHS.portal), cellDb: openDat(DAT_PATHS.cell) };
    const fds: FloodData[] = [await openFloodData(dats, 0xa9b4), await openFloodData(dats, 0x5950), syntheticFloodData()];
    blocks = BLOCKS.map((block, i) => ({ block, fd: fds[i] }));
  }, 240_000);

  it('the golden is the real thing: 123 Holtburg cells, 608 dungeon cells, 13 hand poses (8 real + 5 synthetic)', () => {
    expect(blocks[0].fd.ids.length).toBe(123);
    expect(blocks[1].fd.ids.length).toBe(608);
    expect(HAND.length).toBe(13);
    expect(HAND.filter((h) => h.block !== SYNTH_BLOCK).length).toBe(8);
  });

  it('the carved functions called directly give the pre-carve answers on every block, bit for bit', () => {
    expect(runScenarios(worldGeomImpl, { hand: HAND }, blocks)).toEqual(expectedFor(BLOCKS));
  }, 240_000);

  it('the renderer wrappers give the same answers on every block', () => {
    expect(runScenarios(rendererImpl, { hand: HAND }, blocks)).toEqual(expectedFor(BLOCKS));
  }, 240_000);
});
