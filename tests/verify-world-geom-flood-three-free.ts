/**
 * @ac/world-geom portal flood carve: the carved modules (portalFlood.ts, doorwayFlood.ts, gatePortalPoly.ts) do not touch three.js.
 * `three` is mocked with a factory that throws, so importing any of them, and running a small flood with a hand-written view-projection
 * matrix (plain numbers), fails if one of them imports or uses it. (Not a source-text scan: tests/verify-test-suite-hygiene.ts
 * forbids those for new tests, and a scan would miss a re-export chain.)
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('three', () => { throw new Error('@ac/world-geom must not import three'); });

import { FULL_VIEW, floodIndoorView, portalClipRect, cellPortalGraph, outsidePortalPolygons, type CellPortalView, type PortalGraph } from '@ac/world-geom/portalFlood.js';
import { floodGateCells, polygonNdcRect, DoorwayFlood } from '@ac/world-geom/doorwayFlood.js';
import { makeGatePortalPoly } from '@ac/world-geom/gatePortalPoly.js';

/** three's PerspectiveCamera(90 deg, aspect 1, near 0.1, far 100) at the origin looking down -z, column-major: view-projection with an identity view. */
const E = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -(100 + 0.1) / (100 - 0.1), -1, 0, 0, -(2 * 100 * 0.1) / (100 - 0.1), 0];
const EYE = { x: 0, y: 0, z: 0 };

/** A 2 m square portal in the plane three z = `z` (AC y = z), seen through by a viewer on its `viewer` side. */
function square(other: number, z: number, viewerPositive: boolean): CellPortalView {
  const verts = [{ x: -1, y: -1, z }, { x: 1, y: -1, z }, { x: 1, y: 1, z }, { x: -1, y: 1, z }];
  return { other, plane: { nx: 0, ny: 1, nz: 0, d: -z }, requirePositive: viewerPositive, verts };
}

describe('world-geom portal flood: three-free', () => {
  it('the world-geom package declares no three dependency', () => {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, '..', 'packages/world-geom/package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      expect(Object.keys(pkg[field] ?? {})).not.toContain('three');
    }
  });

  it('loads with three mocked to throw', () => {
    expect(typeof floodIndoorView).toBe('function');
    expect(typeof DoorwayFlood).toBe('function');
    expect(typeof makeGatePortalPoly).toBe('function');
  });

  it('portalClipRect bounds a portal ahead in plain numbers and rejects one behind the eye', () => {
    const r = { x0: 0, y0: 0, x1: 0, y1: 0 };
    expect(portalClipRect(square(2, -4, true).verts, E, FULL_VIEW, r)).toBe(true);
    // 2 m square at 4 m, 90 deg fov: x spans +-1/4.
    expect(r.x0).toBeCloseTo(-0.25, 6);
    expect(r.x1).toBeCloseTo(0.25, 6);
    expect(portalClipRect(square(2, 4, true).verts, E, FULL_VIEW, r)).toBe(false);
  });

  it('floodIndoorView and the doorway walk run on plain objects', () => {
    // The viewer's cell 1 sees through the portal ahead (z -4: the eye is on its positive side, which requirePositive asks for) into 2, and on into 3.
    const g: PortalGraph = new Map([[1, [square(2, -4, true)]], [2, [square(3, -8, true)]], [3, []]]);
    const out = floodIndoorView(1, g, { e: E, eye: EYE }, new Map());
    expect([...out.keys()].sort()).toEqual([1, 2, 3]);
    expect(out.get(1)).toEqual(FULL_VIEW);
    expect(out.get(3)!.x1 - out.get(3)!.x0).toBeLessThan(out.get(2)!.x1 - out.get(2)!.x0);

    const rect = { x0: 0, y0: 0, x1: 0, y1: 0 };
    expect(polygonNdcRect(E, square(2, -4, true).verts, rect)).toBe(true);
    const walk = new Map();
    // A gate of cells 1-3 whose cell 1 opens outside through a portal behind the camera (z +4): the camera is outside it by the seed rule, so it seeds, then walks.
    const gate: PortalGraph = new Map([[1, [{ ...square(0xffff, 4, true) }, square(2, -4, true)]], [2, [square(3, -8, true)]], [3, []]]);
    expect(floodGateCells(gate, new Set([1, 2, 3]), { x0: -1, y0: -1, x1: 1, y1: 1 }, { e: E, eye: EYE }, walk)).toBeGreaterThan(0);
    expect([...walk.keys()].sort()).toEqual([1, 2, 3]);
  });

  it('cellPortalGraph and outsidePortalPolygons read plain cell data and answer plain objects', () => {
    const cell = {
      cellStruct: {
        vertexArray: { vertices: new Map([[0, { origin: { x: 0, y: 0, z: 0 } }], [1, { origin: { x: 2, y: 0, z: 0 } }], [2, { origin: { x: 2, y: 0, z: 3 } }], [3, { origin: { x: 0, y: 0, z: 3 } }]]) },
        polygons: new Map([[7, { vertexIndices: [0, 1, 2, 3] }]]),
      },
      position: { origin: { x: 10, y: 20, z: 30 }, orientation: { w: 1, x: 0, y: 0, z: 0 } },
      outsidePortalPolygonIds: [7],
      cellPortals: [{ flags: 4, polygonId: 7, otherCellId: 0xffff }],
    };
    const id = 0x01010100;
    const g = cellPortalGraph([id], () => cell)!;
    // AC (x, y, z) -> three (x, z, y), plus the landblock offset (1 * 192 on each axis).
    expect(g.get(0x100)![0].verts[0]).toEqual({ x: 192 + 10, y: 30, z: 192 + 20 });
    expect(g.get(0x100)![0].other).toBe(0xffff);
    expect(outsidePortalPolygons([id], () => cell)![0][2]).toEqual({ x: 192 + 12, y: 33, z: 192 + 20 });
  });
});
