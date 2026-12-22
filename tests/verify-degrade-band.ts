/**
 * Distance rule P6, the pure half: the detail-level band of `selectDegradeLevelBandedIn` (world-geom degrade.ts) and the far-building interior rule that uses it
 * (`interiorLodShown`, measured from `SurfaceView.distanceOrigin`, the character).
 *
 * The rule (owner rulings 2026-12-21): a part's detail level is decided from its distance to the CHARACTER; it turns finer exactly where today's rule does and turns coarser
 * only a band past it, the band h = max(2 m, 10% of the threshold being crossed). The expected values below are worked out by hand from `selectDegradeLevel`'s statement of the
 * rule (level i holds while max(0, d - degradeDistance) < the level's threshold), never taken from the function under test.
 *
 * The chains: level 0 [ideal 6], level 1 [ideal 12], level 2 beyond (thresholds 6 and 12 m, bias 0, degrade distance 0, scale 1): h(6) = max(2, 0.6) = 2 and h(12) = max(2, 1.2) = 2,
 * so level 0 holds below 8 m and level 1 below 14 m on the way out (the plain rule with each threshold raised by h: at exactly 8 it is level 1), while the way in switches below exactly 12 and 6.
 */
import { describe, expect, it } from 'vitest';
import { DEGRADE_BAND_FRACTION, DEGRADE_BAND_MIN_M, selectDegradeLevel, selectDegradeLevelBanded, selectDegradeLevelBandedIn } from '../packages/world-geom/src/degrade.js';
import type { GfxObjLOD } from '@ac/dat-parser/file-types/GfxObjDegradeInfo.js';
import { applySurfaceCellVisibility, interiorLodShown, type BuildingGate, type BuildingInteriorLod, type SurfaceCellBlock, type SurfaceView } from '../packages/world-geom/src/buildingGates.js';
import { BlockAnchor, stepDistanceAnchor } from '../packages/world-geom/src/distanceAnchor.js';
import { gateDistanceOrigin } from '../packages/renderer/src/scene/cameraGateView.js';

const lod = (min: number, ideal: number, max: number, id = 1): GfxObjLOD => ({ gfxObjId: id, degradeMode: 1, minDist: min, idealDist: ideal, maxDist: max }) as unknown as GfxObjLOD;
const NEAR = [lod(0, 6, 6, 1), lod(6, 12, 12, 2), lod(12, 1e9, 1e9, 3)]; // thresholds 6 and 12 m
const FAR = [lod(0, 40, 40, 1), lod(40, 100, 100, 2), lod(100, 1e9, 1e9, 3)]; // thresholds 40 and 100 m: h = 4 and 10
const NONE = NaN;

/** One call of the shared rule: distance `d` m from the character, part scale 1, degrade distance 0, bias 0. */
const band = (chain: readonly GfxObjLOD[], d: number, prev: number, dd = 0, bias = 0, invScale = 1): number => selectDegradeLevelBanded(chain, d * invScale, dd, bias, invScale, prev);

describe('the band: hand-derived values', () => {
  it('the owner\'s numbers: min 2 m, 10% of the threshold', () => {
    expect(DEGRADE_BAND_MIN_M).toBe(2);
    expect(DEGRADE_BAND_FRACTION).toBe(0.1);
  });

  it('thresholds 6 and 12 (h = 2 each): finer exactly below 12 and 6, coarser only from 8 and 14', () => {
    // [prev level, distance, expected]
    const golden: Array<[number, number, number]> = [
      [0, 6, 0], [0, 7.99, 0], [0, 8, 1], [0, 8.01, 1], // level 0 holds below 6 + 2
      [1, 6, 1], [1, 5.99, 0], [1, 7, 1], [1, 11.99, 1], [1, 12, 1], [1, 13.99, 1], [1, 14, 2], // level 1: finer below 6 (today's), coarser from 14
      [2, 12, 2], [2, 11.99, 1], [2, 5.99, 0], [2, 100, 2], // level 2: finer exactly below 12 (and below 6 in one go)
      [0, 14, 2], [0, 13.99, 1], [0, 7.99, 0], // a jump of two levels takes both bands
    ];
    for (const [prev, d, want] of golden) expect(band(NEAR, d, prev), `prev ${prev} at ${d} m`).toBe(want);
  });

  it('thresholds 40 and 100: h is 10% (4 m and 10 m), not the 2 m floor', () => {
    expect(band(FAR, 43.99, 0)).toBe(0);
    expect(band(FAR, 44, 0)).toBe(1);
    expect(band(FAR, 109.99, 1)).toBe(1);
    expect(band(FAR, 110, 1)).toBe(2);
    expect(band(FAR, 99.99, 2)).toBe(1); // finer at exactly 100
    expect(band(FAR, 39.99, 1)).toBe(0); // finer at exactly 40
  });

  it('the Degrade Distance shifts every threshold and the band is 10% of the shifted threshold in metres: dd 50 puts the first threshold at 90 m (h 9)', () => {
    expect(band(FAR, 98.99, 0, 50)).toBe(0);
    expect(band(FAR, 99, 0, 50)).toBe(1);
    expect(band(FAR, 89.99, 1, 50)).toBe(0);
    expect(band(FAR, 90, 1, 50)).toBe(1);
  });

  it('a part scaled 2 (1 / scale = 0.5) has its thresholds at twice the metres and the 2 m floor in metres', () => {
    // the rule sees distance / scale; metres: the threshold is 12 m, 10% of it (1.2 m) is under the 2 m floor, so level 0 holds below 14 m
    expect(band(NEAR, 13.99, 0, 0, 0, 0.5)).toBe(0);
    expect(band(NEAR, 14, 0, 0, 0, 0.5)).toBe(1);
    expect(band(NEAR, 11.99, 1, 0, 0, 0.5)).toBe(0);
    // FAR on a part scaled 2: thresholds 80 m and 200 m, 10% of 80 m = 8 m beats the floor: level 0 holds below 88 m
    expect(band(FAR, 87.99, 0, 0, 0, 0.5)).toBe(0);
    expect(band(FAR, 88, 0, 0, 0, 0.5)).toBe(1);
    // a part scaled 0.5 (1 / scale = 2): thresholds 3 m and 6 m; the 2 m floor wins: level 0 holds below 5 m
    expect(band(NEAR, 4.99, 0, 0, 0, 2)).toBe(0);
    expect(band(NEAR, 5, 0, 0, 0, 2)).toBe(1);
  });

  it('no history is today\'s rule, including a distance exactly at a threshold taking the coarser level', () => {
    for (const prev of [NONE, -1, 255, 3, 99]) {
      expect(band(NEAR, 5.99, prev)).toBe(0);
      expect(band(NEAR, 6, prev)).toBe(1);
      expect(band(NEAR, 12, prev)).toBe(2);
    }
  });

  it('a zero-range level (the placeholder parts of a character setup) is never picked, band or not', () => {
    const chain = [lod(0, 0, 0, 1), lod(0, 0, 0, 0), lod(0, 0, 0, 0)]; // thresholds 0
    for (const d of [0, 1, 5, 50]) for (const prev of [NONE, 0, 1, 2]) expect(band(chain, d, prev)).toBe(2);
    const mixed = [lod(0, 0, 0, 1), lod(0, 6, 6, 2), lod(6, 1e9, 1e9, 3)];
    expect(band(mixed, 3, NONE)).toBe(1);
    expect(band(mixed, 7.9, 1)).toBe(1);
    expect(band(mixed, 8, 1)).toBe(2);
    expect(band(mixed, 0, 2)).toBe(1); // finer exactly where the plain rule is (level 0 is a zero-range level: level 1)
  });

  it('a forced level or disabled degrades answer as the plain rule does (no band, no history)', () => {
    expect(selectDegradeLevelBanded(NEAR, 100, 0, 0, 1, 0, 1)).toBe(1);
    expect(selectDegradeLevelBanded(NEAR, 100, 0, 0, 1, 2, -1, true)).toBe(0);
    expect(selectDegradeLevelBanded([], 5, 0, 0, 1, 1)).toBe(0);
  });
});

describe('the band: properties over a grid (the plain rule is the oracle for the finer side)', () => {
  const chains = [NEAR, FAR, [lod(0, 20, 30, 1), lod(5, 50, 80, 2), lod(40, 90, 120, 3), lod(80, 1e9, 1e9, 0)]];
  const biases = [-1, -0.5, 0, 0.5, 1];

  it('with no history the answer is selectDegradeLevel\'s, bit for bit, over distances, biases, degrade distances and scales', () => {
    for (const chain of chains) for (const bias of biases) for (const dd of [0, 25, 50, 100]) for (const inv of [1, 0.5, 2]) {
      for (let d = 0; d < 300; d += 0.37) expect(selectDegradeLevelBanded(chain, d * inv, dd, bias, inv, NONE), `d ${d} bias ${bias} dd ${dd} inv ${inv}`).toBe(selectDegradeLevel(chain, d * inv, dd, bias));
    }
  });

  it('whatever the history, the answer is never coarser than today\'s, never finer than the generous level, and a second call with the same distance repeats it (idempotent)', () => {
    for (const chain of chains) for (const bias of biases) for (const dd of [0, 50]) {
      for (let d = 0; d < 300; d += 0.53) {
        const plain = selectDegradeLevel(chain, d, dd, bias);
        for (let prev = 0; prev < chain.length; prev++) {
          const got = selectDegradeLevelBanded(chain, d, dd, bias, 1, prev);
          expect(got).toBeLessThanOrEqual(plain);
          expect(selectDegradeLevelBanded(chain, d, dd, bias, 1, got)).toBe(got);
          if (prev > plain) expect(got, 'finer exactly where today\'s rule is').toBe(plain);
          if (prev <= plain) expect(got, 'a part never turns coarser by itself').toBeGreaterThanOrEqual(prev);
        }
      }
    }
  });

  it('an outward walk keeps each level to its threshold + h and an inward walk is today\'s rule at every step', () => {
    for (const [chain, thr] of [[NEAR, [6, 12]], [FAR, [40, 100]]] as Array<[readonly GfxObjLOD[], number[]]>) {
      const h = thr.map((t) => Math.max(2, 0.1 * t));
      // out: from 0 to 130 m in 0.25 m steps
      let prev = NONE;
      const outFlips: number[] = [];
      for (let d = 0; d <= 130; d += 0.25) {
        const l = selectDegradeLevelBandedIn(chain, Float64Array.of(d, 0, 0, 1), prev);
        if (prev === prev && l !== prev) outFlips.push(d);
        expect(l, `out ${d}`).toBeLessThanOrEqual(selectDegradeLevel(chain, d, 0, 0));
        prev = l;
      }
      expect(outFlips, 'one flip per threshold, at threshold + h').toEqual(thr.map((t, k) => t + h[k]));
      // in: from 130 m to 0
      prev = NONE;
      for (let d = 130; d >= 0; d -= 0.25) {
        prev = selectDegradeLevelBandedIn(chain, Float64Array.of(d, 0, 0, 1), prev);
        expect(prev, `in ${d}`).toBe(selectDegradeLevel(chain, d, 0, 0));
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------------- the far-building interior rule
/** A synthetic building: part 0's sort centre at the AC origin, level 0 [ideal 20] keeps its doorway portal nodes, levels 1 [ideal 30] and 2 (null) do not. */
function building(): BuildingInteriorLod {
  const chain = { infoId: 1, degrades: [lod(0, 20, 20, 1), lod(20, 30, 30, 2), lod(30, 1e9, 1e9, 0)], levelIds: [1, 2, 0], sortCenter: { x: 0, y: 0, z: 0 } };
  return { cx: 0, cy: 0, cz: 0, invScale: 1, levelHasPortals: [true, false, false], chain };
}
/** A doorway on the plane y = 0 (AC), enterable from y > 0, and the one cell it opens. */
function doorway(rec: BuildingInteriorLod): { gate: BuildingGate; mesh: { visible: boolean }; block: Map<number, SurfaceCellBlock<{ visible: boolean }>> } {
  const mesh = { visible: false };
  const gate: BuildingGate = { cells: [1], polys: [{ plane: { nx: 0, ny: 1, nz: 0, d: 0 }, requirePositive: true, center: { x: 0, y: 0, z: 0 }, radius: 2 }], interiorLod: rec };
  return { gate, mesh, block: new Map([[1, { meshes: new Map([[1, mesh]]), stabSet: new Set([1]), gates: [gate] }]]) };
}
const openFrustum = (): SurfaceView['frustum'] => Array.from({ length: 6 }, () => ({ nx: 0, ny: 0, nz: 0, d: 1 }));
const levelOf = (chain: { degrades: readonly GfxObjLOD[] }) => (_c: unknown, distance: number): number => selectDegradeLevel(chain.degrades, distance, 0, 0);
const bandedOf = (_c: unknown, distance: number, invScale: number, prev: number): number => selectDegradeLevelBanded(building().chain.degrades, distance, 0, 0, invScale, prev);

/** The interior rule's answer for a camera at AC `cam` and (optionally) the character at AC `chr`. */
function shown(rec: BuildingInteriorLod, d: ReturnType<typeof doorway>, cam: { x: number; y: number; z: number }, chr: { x: number; y: number; z: number } | null): boolean {
  const view: SurfaceView = { viewpoints: [cam], frustum: openFrustum(), interiorLevel: levelOf(rec.chain), interiorLevelBanded: bandedOf };
  if (chr) {
    view.distanceOrigin = chr;
    // The exterior shell (acgl2 World.bandedLevel) moves its own history every frame it is in view; the doorway takes it as the band's previous level (SurfaceView.shellLevel).
    const shell = d.gate as BuildingGate & { shellLevel?: number };
    shell.shellLevel = bandedOf(null, Math.hypot(rec.cx - chr.x, rec.cy - chr.y, rec.cz - chr.z) * rec.invScale, rec.invScale, shell.shellLevel ?? NaN);
    view.shellLevel = () => shell.shellLevel ?? 255;
    d.gate.queryKey = 0x40000;
  }
  applySurfaceCellVisibility(d.block, -1, new Set(), view);
  return d.mesh.visible;
}

describe('the far-building interior measures from the character', () => {
  // the character 15 m north of the building's sort centre (level 0: interior drawn); the camera on a 10 m boom around it, always on the enterable side (y > 0)
  const CHAR = { x: 0, y: 15, z: 0 };
  const boom = (yawDeg: number, r: number): { x: number; y: number; z: number } => ({ x: CHAR.x + Math.sin((yawDeg * Math.PI) / 180) * r, y: CHAR.y + Math.cos((yawDeg * Math.PI) / 180) * r, z: CHAR.z });

  for (const r of [2.9, 10]) {
    it(`boom ${r} m, 0..360 deg in 5 deg steps: with the character as the origin the interior draws at every yaw; without it the doorway flips as the camera swings (positive control)`, () => {
      const a = building(), da = doorway(a);
      const seen = new Set<boolean>();
      for (let yaw = 0; yaw < 360; yaw += 5) seen.add(shown(a, da, boom(yaw, r), CHAR));
      expect([...seen]).toEqual([true]);
      const b = building(), db = doorway(b);
      const control = new Set<boolean>();
      // the camera's own distance to the sort centre runs 15 -/+ r: 25 m at the far side puts it past level 0's 20 m when r = 10 (the 2.9 m boom never reaches 20: nothing to flip)
      for (let yaw = 0; yaw < 360; yaw += 5) control.add(shown(b, db, boom(yaw, r), null));
      if (r === 10) expect(control.size, 'the camera alone crosses level 0\'s range').toBe(2);
      else expect(control.size).toBe(1);
    });
  }

  it('the doorway SIDE stays the camera\'s: a camera behind the doorway plane keeps it shut, whatever the character\'s distance', () => {
    const rec = building(), d = doorway(rec);
    expect(shown(rec, d, { x: 0, y: 5, z: 0 }, { x: 0, y: 10, z: 0 })).toBe(true); // camera in front, character near
    expect(shown(rec, d, { x: 0, y: -5, z: 0 }, { x: 0, y: 10, z: 0 })).toBe(false); // camera behind the doorway plane: closed
    expect(shown(rec, d, { x: 0, y: -5, z: 0 }, null)).toBe(false);
  });

  it('the DISTANCE is the character\'s: a camera right in front of the door with the character far away does not show the interior', () => {
    const rec = building(), d = doorway(rec);
    expect(shown(rec, d, { x: 0, y: 3, z: 0 }, { x: 0, y: 60, z: 0 })).toBe(false);
    const rec2 = building(), d2 = doorway(rec2);
    expect(shown(rec2, d2, { x: 0, y: 3, z: 0 }, null)).toBe(true); // control: the camera alone says shown
  });

  it('a character jittering +/- (h - 0.5) m about level 0\'s range (20 m, h 2) never flips the interior; the camera doing the same (no origin) flips on every step', () => {
    const rec = building(), d = doorway(rec);
    const out: boolean[] = [];
    for (let k = 0; k < 200; k++) out.push(shown(rec, d, { x: 0, y: 40, z: 0 }, { x: 0, y: 20 + (k % 2 === 0 ? -1.5 : 1.5), z: 0 }));
    expect(new Set(out).size).toBe(1);
    expect(out[0]).toBe(true);
    const ctl = building(), dc = doorway(ctl);
    const flips: boolean[] = [];
    for (let k = 0; k < 200; k++) flips.push(shown(ctl, dc, { x: 0, y: 20 + (k % 2 === 0 ? -1.5 : 1.5), z: 0 }, null));
    expect(flips.slice(1).every((v, k) => v !== flips[k])).toBe(true);
  });

  it('it comes in exactly at level 0\'s range (the character at 19.9 m shows it) and goes out only a band past it (22 m: still shown at 21.9, gone at 22.1)', () => {
    const rec = building(), d = doorway(rec), cam = { x: 0, y: 40, z: 0 };
    const at = (y: number): boolean => shown(rec, d, cam, { x: 0, y, z: 0 });
    expect(at(30)).toBe(false); // far: level 1
    expect(at(20.1)).toBe(false);
    expect(at(19.9)).toBe(true); // exactly today's threshold on the way in
    expect(at(21.9)).toBe(true); // out: held to 20 + 2
    expect(at(22.1)).toBe(false);
  });

  it('with no distance origin the pick is `interiorLevel` of the camera distance, as before (the banded pick is never called)', () => {
    const rec = building(), d = doorway(rec);
    let bandedCalls = 0;
    const view: SurfaceView = { viewpoints: [{ x: 0, y: 25, z: 0 }], frustum: openFrustum(), interiorLevel: levelOf(rec.chain), interiorLevelBanded: () => { bandedCalls++; return 0; } };
    applySurfaceCellVisibility(d.block, -1, new Set(), view);
    expect(bandedCalls).toBe(0);
    expect(d.mesh.visible).toBe(false);
    expect(interiorLodShown(rec, view)).toBe(false);
    view.viewpoints[0].y = 19;
    expect(interiorLodShown(rec, view)).toBe(true);
  });
});

describe('gateDistanceOrigin: the character in AC coordinates while the anchor is placed and not suspended', () => {
  const view = (): SurfaceView => ({ viewpoints: [{ x: 0, y: 0, z: 0 }], frustum: openFrustum() });
  it('three [x, feet y, z] -> AC [x, z, y]; absent before login, in Map View and after logout; the camera viewpoint is untouched', () => {
    const a = new BlockAnchor(), v = view();
    gateDistanceOrigin(a, v);
    expect(v.distanceOrigin).toBeUndefined(); // unplaced
    stepDistanceAnchor(a, { gameStarted: true, mapView: false, x: 100, feetY: 7, z: 300 });
    gateDistanceOrigin(a, v);
    expect(v.distanceOrigin).toEqual({ x: 100, y: 300, z: 7 });
    expect(v.viewpoints[0]).toEqual({ x: 0, y: 0, z: 0 });
    stepDistanceAnchor(a, { gameStarted: true, mapView: true, x: 101, feetY: 7, z: 300 });
    gateDistanceOrigin(a, v);
    expect(v.distanceOrigin).toBeUndefined(); // Map View
    stepDistanceAnchor(a, { gameStarted: true, mapView: false, x: 102, feetY: 8, z: 301 });
    gateDistanceOrigin(a, v);
    expect(v.distanceOrigin).toEqual({ x: 102, y: 301, z: 8 });
    stepDistanceAnchor(a, { gameStarted: false, mapView: false, x: 0, feetY: 0, z: 0 });
    gateDistanceOrigin(a, v);
    expect(v.distanceOrigin).toBeUndefined(); // logout
  });
});
