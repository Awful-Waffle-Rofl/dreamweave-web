/**
 * The outdoor doorway cull (world-geom doorwayCull.ts, acgl2 World.cullCells): a port of the pre-acgl2 client's doorway rectangle and planes stages (fdf0e334).
 *
 * 1. Goldens: the verdict of every item of tests/_harness/doorwayCullScenarios.ts, for four camera poses and five stage combinations, equals what fdf0e334's own cull
 *    (`DoorwayRectCull.update`) answered for the same data (tests/_harness/doorwayCullGoldenValues.ts, made by tools/doorway-cull-golden-gen.fdf0e334.ts.txt). No three here.
 * 2. The clipped-cell rule and the punch record (makeGatePunch) the gates carry.
 * 3. The consumer: `World.cullCells` asks the judge per part of a held cell, skips the part's entry in THAT cell's list when it says hide, never asks outside an outdoor
 *    frame, never skips the player's own parts, and counts what it did.
 */
import { describe, expect, it } from 'vitest';
import {
  DoorwayCull, DOORWAY_CULL_MARGIN_NDC, makeGatePunch, type DoorwayBlock, type DoorwayJudge, type DoorwayScope,
} from '../packages/world-geom/src/doorwayCull.js';
import { cellFloodViewInto, type CellCamera } from '../packages/world-geom/src/records/cellVisibility.js';
import { DOORWAY_CULL_GOLDEN } from './_harness/doorwayCullGoldenValues.js';
import { DOOR_TRIS, ITEMS, LB, POSES, ROOMS, boxCorners, cellDataOf, eyeOf, projOf, scopeOf, viewOf, viewProjOf } from './_harness/doorwayCullScenarios.js';

const VARIANTS: { name: string; flood: boolean; planes: boolean; data: boolean }[] = [
  { name: 'flood+planes', flood: true, planes: true, data: true },
  { name: 'flood', flood: true, planes: false, data: true },
  { name: 'union+planes', flood: false, planes: true, data: true },
  { name: 'union', flood: false, planes: false, data: true },
  { name: 'nodata', flood: true, planes: true, data: false },
];

function gateBlock(complete = true, visible = true): Map<number, DoorwayBlock> {
  return new Map([[LB, { gates: [{ cells: [...ROOMS], punch: { visible, tris: Float64Array.from(DOOR_TRIS) }, punchComplete: complete }] }]]);
}

function verdicts(pose: (typeof POSES)[number], v: (typeof VARIANTS)[number]): string {
  const cull = new DoorwayCull();
  cull.floodOn = v.flood; cull.planes = v.planes;
  expect(cull.update(gateBlock(), { e: viewProjOf(pose), eye: eyeOf(pose) }, v.data ? cellDataOf : () => null, 1)).toBe(true);
  const b = new Float64Array(4);
  return ITEMS.map((it) => {
    let hide: boolean;
    if (it.kind === 'wall') hide = cull.cullBox(LB, it.room, boxCorners(it));
    else { b[0] = it.c[0]; b[1] = it.c[1]; b[2] = it.c[2]; b[3] = it.r; hide = cull.cullSphere(LB, it.room, scopeOf(it.kind), b); }
    return hide ? '1' : '0';
  }).join('');
}

describe('doorway cull: verdicts equal fdf0e334 DoorwayRectCull on the same scenes', () => {
  for (const pose of POSES) for (const v of VARIANTS) {
    it(`pose ${pose.name}, ${v.name}`, () => {
      expect(verdicts(pose, v)).toBe(DOORWAY_CULL_GOLDEN.verdicts[pose.name][v.name]);
    });
  }

  it('the golden set is not degenerate: every pose both hides and keeps items, and the stages differ from each other where the old cull said so', () => {
    expect(DOORWAY_CULL_GOLDEN.items).toBe(ITEMS.length);
    let hidden = 0;
    for (const pose of POSES) {
      const s = DOORWAY_CULL_GOLDEN.verdicts[pose.name]['flood+planes'];
      expect(s).toContain('1'); expect(s).toContain('0');
      hidden += (s.match(/1/g) ?? []).length;
    }
    expect(hidden).toBeGreaterThan(100);
    // The flood answers more than the union, and the planes answer more than the rectangles, on at least one pose each (so a mutant that drops a stage cannot pass unseen).
    const more = (a: string, b: string): boolean => POSES.some((p) => DOORWAY_CULL_GOLDEN.verdicts[p.name][a].split('').filter((c) => c === '1').length > DOORWAY_CULL_GOLDEN.verdicts[p.name][b].split('').filter((c) => c === '1').length);
    expect(more('flood', 'union')).toBe(true);
    expect(more('union+planes', 'union')).toBe(true);
    expect(more('flood+planes', 'flood')).toBe(true);
  });
});

describe('doorway cull: which cells are held to the doorways', () => {
  const pose = POSES[0];
  const view = { e: viewProjOf(pose), eye: eyeOf(pose) };
  const tris = Float64Array.from(DOOR_TRIS);
  const run = (gates: DoorwayBlock['gates']): DoorwayCull => { const c = new DoorwayCull(); expect(c.update(new Map([[LB, { gates }]]), view, cellDataOf, 1)).toBe(true); return c; };

  it('a cell is held only when a shown gate with a complete punch reaches it and no shown gate with an incomplete one does (fdf0e334 applySurfaceCellVisibility clip)', () => {
    const c = run([
      { cells: [1, 2], punch: { visible: true, tris }, punchComplete: true },
      { cells: [2, 3], punch: { visible: true, tris }, punchComplete: false },
      { cells: [4], punch: { visible: false, tris }, punchComplete: true },
      { cells: [5], punch: null, punchComplete: false },
      { cells: [6, 7], punch: { visible: true, tris }, punchComplete: true },
      { cells: [7], punch: null },
    ]);
    const held = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => c.cellClipped(LB, i));
    expect(held).toEqual([true, false, false, false, false, true, false, false]);
    expect(c.cellClipped(LB + 1, 1)).toBe(false);
  });

  it('a cell of a closed gate (its punch not shown) is not held (World asks the judge about parts of held cells only)', () => {
    const c = new DoorwayCull();
    c.update(gateBlock(true, false), view, cellDataOf, 1);
    for (const r of ROOMS) expect(c.cellClipped(LB, r)).toBe(false);
    expect(c.stats).toMatchObject({ punches: 0, rects: 0, clippedCells: 0 });
  });

  it('a gate with an incomplete punch holds nothing, and a shown punch without readable triangles stands the whole cull down', () => {
    expect(ROOMS.every((r) => !new DoorwayCull().cellClipped(LB, r))).toBe(true);
    const inc = new DoorwayCull();
    inc.update(gateBlock(false), view, cellDataOf, 1);
    for (const r of ROOMS) expect(inc.cellClipped(LB, r)).toBe(false);
    const bad = new DoorwayCull();
    const ok = bad.update(new Map([[LB, { gates: [{ cells: [...ROOMS], punch: { visible: true, tris: null }, punchComplete: true }] }]]), view, cellDataOf, 1);
    expect(ok).toBe(false);
    expect(bad.active).toBe(false);
    expect(bad.cellClipped(LB, 0x100)).toBe(false);
    expect(bad.cullSphere(LB, 0x100, true, Float64Array.of(500, 0, 500, 1))).toBe(false);
  });

  it('the margin is the 0.02 NDC of fdf0e334 and widens each opening: a sphere whose rectangle ends 0.01 outside the punch is kept, one 0.03 outside is hidden', () => {
    expect(DOORWAY_CULL_MARGIN_NDC).toBe(0.02);
    const c = new DoorwayCull();
    c.floodOn = false; c.planes = false;
    c.update(gateBlock(), view, cellDataOf, 1);
    // The punch spans NDC x in [-0.1, 0.1]. A unit sphere at x = cx, depth 10 has its box's nearest-to-centre edge at (cx - 1) / 11 (the far face).
    const hide = (cx: number): boolean => c.cullSphere(LB, 0x100, true, Float64Array.of(cx, 0, -10, 1));
    expect(hide(1 + 11 * 0.11)).toBe(false);
    expect(hide(1 + 11 * 0.13)).toBe(true);
  });
});

describe('makeGatePunch: the punch record the gates carry', () => {
  it('fans each polygon from its first vertex, maps AC (x, y, z) to world (x, z, y), rounds to f32, and starts hidden', () => {
    const p = makeGatePunch([[{ x: 1, y: 2, z: 3 }, { x: 4, y: 5, z: 6 }, { x: 7, y: 8, z: 9 }, { x: 10, y: 11, z: 12 }], [{ x: 0.1, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }]])!;
    expect(p.visible).toBe(false);
    expect(Array.from(p.tris!)).toEqual([
      1, 3, 2, 4, 6, 5, 7, 9, 8,
      1, 3, 2, 7, 9, 8, 10, 12, 11,
      Math.fround(0.1), 0, 0, 1, 0, 0, 1, 0, 1,
    ]);
  });

  it('a gate with no polygon of 3 vertices has no punch', () => {
    expect(makeGatePunch(undefined)).toBeNull();
    expect(makeGatePunch([])).toBeNull();
    expect(makeGatePunch([[{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }]])).toBeNull();
  });

  it('a sphere straddling the doorway threshold (centred on the doorway plane, reaching 1.5 m to each side) is kept by every scope, in every variant, from every pose; one the same size far to the side is hidden (not from the doorstep, whose near-plane fallback keeps more)', () => {
    const b = new Float64Array(4);
    for (const pose of POSES) for (const v of VARIANTS) {
      const cull = new DoorwayCull();
      cull.floodOn = v.flood; cull.planes = v.planes;
      expect(cull.update(gateBlock(), { e: viewProjOf(pose), eye: eyeOf(pose) }, v.data ? cellDataOf : () => null, 1)).toBe(true);
      for (const scope of [false, true, 'gate'] as const) {
        b[0] = 0; b[1] = 0; b[2] = -10; b[3] = 1.5; // the doorway plane is z = -10 (DOOR_TRIS); the doorway spans x -1..1, y -2..2
        expect(cull.cullSphere(LB, ROOMS[0], scope, b), `${pose.name} ${v.name} scope ${String(scope)}: threshold sphere`).toBe(false);
        b[0] = 14; b[1] = 0; b[2] = -10; b[3] = 1.5; // the same sphere 14 m to the side: no doorway rectangle reaches it
        if (pose.name !== 'doorstep') expect(cull.cullSphere(LB, ROOMS[0], scope, b), `${pose.name} ${v.name} scope ${String(scope)}: sphere off to the side`).toBe(true); // the doorstep pose is the near-plane fallback, which keeps more
      }
    }
  });

  it('cellFloodViewInto writes proj * view (not view * proj) and the eye in AC coordinates: an asymmetric view and projection, the four poses, through a CellCamera', () => {
    for (const pose of POSES) {
      const cam = { view: viewOf(pose), proj: Float32Array.from(projOf()), cameraPos: Float64Array.from(pose.pos) } as CellCamera;
      const out = { e: new Float64Array(16), eye: { x: 0, y: 0, z: 0 } };
      cellFloodViewInto(cam, out);
      expect(out.eye).toEqual(eyeOf(pose));
      // the cull's own reference product (harness): the f32 projection holds -1 and (fa+n)/(n-fa) only to f32, so the compare is to 1e-5 of the matrix scale
      const ref = viewProjOf(pose);
      for (let i = 0; i < 16; i++) expect(out.e[i], `${pose.name} e[${i}]`).toBeCloseTo(ref[i]!, 4);
      // the swapped product (view * proj) is a different matrix for a posed camera: this test would fail if writeViewProj multiplied in that order
      const v = viewOf(pose), p = projOf(), swapped = new Float64Array(16);
      for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++) { let t = 0; for (let k = 0; k < 4; k++) t += v[k * 4 + row]! * p[col * 4 + k]!; swapped[col * 4 + row] = t; }
      let apart = 0; for (let i = 0; i < 16; i++) apart = Math.max(apart, Math.abs(swapped[i]! - ref[i]!));
      if (pose.name !== 'origin') expect(apart, pose.name).toBeGreaterThan(0.05); // at the origin the view is the identity and the two orders agree
    }
  });
});

export type { DoorwayJudge, DoorwayScope };
