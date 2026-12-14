/**
 * C3-z: the landscape scenery's placement matrix and "has a model" gate, moved out of the three `SceneryInstancer` (deleted).
 *
 * No three here. The expected values are RECORDED from origin/acgl2 f4c56d02's `SceneryInstancer.placementMatrix` and `SceneryInstancer.hasModel` by a scratch script run on the
 * sim queue over real dats (`tests/_harness/sceneryPlacementGolden.ts`, `tests/fixtures/scenery-has-model-golden.json`); nothing in them is computed by the new code.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { sceneryPlacementMatrix, sceneryPlacementPose } from '../packages/world-geom/src/sceneryPlacement.js';
import { buildGfxObjGeometry } from '../packages/world-geom/src/GfxObjMesh.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { noteDatMiss } from '../packages/dat-parser/src/streaming/DatMiss.js';
import { createSceneryModelGate } from '../packages/renderer/src/world/sceneryModelGate.js';
import { SCENERY_MATRIX_GOLDEN, SCENERY_OFFSETS, SCENERY_PLACEMENTS } from './_harness/sceneryPlacementGolden.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

describe('sceneryPlacementMatrix - the matrices origin/acgl2 f4c56d02 SceneryInstancer.placementMatrix composed', () => {
  it('every recorded (placement, block offset) pair, element by element', () => {
    expect(SCENERY_MATRIX_GOLDEN.length).toBe(SCENERY_PLACEMENTS.length * SCENERY_OFFSETS.length);
    let row = 0;
    const out = new Float64Array(16);
    for (const p of SCENERY_PLACEMENTS) {
      for (const [ox, oz] of SCENERY_OFFSETS) {
        sceneryPlacementMatrix(out, p, ox, oz);
        const want = SCENERY_MATRIX_GOLDEN[row++];
        for (let i = 0; i < 16; i++) expect(Math.abs(out[i] - want[i]), `row ${row - 1} element ${i}`).toBeLessThan(1e-9);
      }
    }
  });

  it('the pose an anchor is placed from is the matrix\'s position, rotation and scale: ground z exact, no base lift (FAITHFUL.199)', () => {
    const pose = new Float64Array(8);
    const m = new Float64Array(16);
    for (const p of SCENERY_PLACEMENTS) {
      sceneryPlacementPose(pose, p, 192, 384);
      sceneryPlacementMatrix(m, p, 192, 384);
      expect([pose[0], pose[1], pose[2]]).toEqual([m[12], m[13], m[14]]);
      expect(pose[1]).toBe(p.z);
      expect(Math.hypot(pose[3], pose[4], pose[5], pose[6])).toBeCloseTo(1, 12);
      expect(pose[7]).toBe(p.scale);
      // the first column of the matrix is the rotated x axis times the scale
      const [qx, qy, qz, qw, s] = [pose[3], pose[4], pose[5], pose[6], pose[7]];
      expect(m[0]).toBeCloseTo((1 - 2 * (qy * qy + qz * qz)) * s, 12);
      expect(m[1]).toBeCloseTo(2 * (qx * qy + qw * qz) * s, 12);
    }
  });
});

describe('createSceneryModelGate - the old SceneryInstancer.hasModel rule (some part GfxObj has a triangle)', () => {
  const setups = new Map<number, { parts: number[] }>();
  const geometry = new Map<number, boolean>();
  const gate = (): ReturnType<typeof createSceneryModelGate> => createSceneryModelGate({
    loadSetupModel: (id) => (setups.get(id) ? ({ parts: setups.get(id)!.parts, placementFrames: new Map(), defaultScale: [], parentIndex: [] } as never) : null),
    hasGeometry: (id) => { if (geometry.get(id) === undefined) throw new Error('does not load'); return geometry.get(id)!; },
  });

  it('a GfxObj id is its own part; a Setup is its parts; anything else, a Setup that does not load and an empty Setup have none', () => {
    setups.clear(); geometry.clear();
    geometry.set(0x01000001, true); geometry.set(0x01000002, false); geometry.set(0x01000003, true);
    setups.set(0x02000001, { parts: [0x01000002, 0x01000003] }); // one part with a triangle is enough
    setups.set(0x02000002, { parts: [0x01000002] }); // no part draws
    setups.set(0x02000003, { parts: [] });
    const has = gate();
    expect(has(0x01000001)).toBe(true);
    expect(has(0x01000002)).toBe(false);
    expect(has(0x02000001)).toBe(true);
    expect(has(0x02000002)).toBe(false);
    expect(has(0x02000003)).toBe(false);
    expect(has(0x02000099)).toBe(false); // does not load
    expect(has(0x03000001)).toBe(false); // neither a GfxObj nor a Setup
    expect(has(0)).toBe(false);
  });

  it('a GfxObj whose geometry read throws is read as having none (createMesh threw -> no templates)', () => {
    setups.clear(); geometry.clear();
    expect(gate()(0x01deadbe)).toBe(false);
  });

  it('a verdict is remembered: the geometry is asked once per GfxObj', () => {
    setups.clear(); geometry.clear();
    let asked = 0;
    const has = createSceneryModelGate({ loadSetupModel: () => null, hasGeometry: () => { asked++; return true; } });
    expect(has(0x01000010)).toBe(true);
    expect(has(0x01000010)).toBe(true);
    expect(asked).toBe(1);
  });

  it('RELEASE.dat-streaming: a verdict reached across a streamed-DAT miss is NOT remembered (the file may arrive), for the part list and for the geometry', () => {
    setups.clear(); geometry.clear();
    let setupLoads = 0;
    let geoAsks = 0;
    let missing = true;
    const has = createSceneryModelGate({
      loadSetupModel: () => { setupLoads++; if (missing) { noteDatMiss(); return null; } return ({ parts: [0x01000020], placementFrames: new Map(), defaultScale: [], parentIndex: [] } as never); },
      hasGeometry: () => { geoAsks++; if (missing) { noteDatMiss(); return false; } return true; },
    });
    expect(has(0x02000020)).toBe(false);
    expect(has(0x02000020)).toBe(false);
    expect(setupLoads).toBe(2); // the part list was asked again, not served from a cached "none"
    expect(has(0x01000021)).toBe(false);
    expect(has(0x01000021)).toBe(false);
    expect(geoAsks).toBe(2);
    missing = false; // the file arrives: the verdict changes
    expect(has(0x02000020)).toBe(true);
    expect(has(0x01000021)).toBe(true);
  });
});

const HAS_DATS = existsSync(DAT_PATHS.portal);

describe.skipIf(!HAS_DATS)('createSceneryModelGate on the real dat, against origin/acgl2 f4c56d02 SceneryInstancer.hasModel', () => {
  const golden = JSON.parse(readFileSync(resolve(__dirname, 'fixtures', 'scenery-has-model-golden.json'), 'utf8')) as { yes: number[]; no: number[] };
  let has: ReturnType<typeof createSceneryModelGate>;
  beforeAll(() => {
    const portal = openDat(DAT_PATHS.portal);
    has = createSceneryModelGate({
      loadSetupModel: (id) => { const d = portal.getFileData(id); return d ? new SetupModel(new DatReader(d)) : null; },
      // ModelRenderer.getGeometry's own steps: load the GfxObj, build its geometry (the three mesh needs at least one index to make a sub-mesh)
      hasGeometry: (id) => { const d = portal.getFileData(id); return d ? buildGfxObjGeometry(new GfxObj(new DatReader(d))).indices.length > 0 : false; },
    });
  }, 120_000);

  it('every one of the recorded ids gets the verdict the old code gave', () => {
    expect(golden.yes.length).toBeGreaterThan(900);
    const wrongYes = golden.yes.filter((id) => !has(id));
    const wrongNo = golden.no.filter((id) => has(id));
    expect({ wrongYes: wrongYes.map((i) => '0x' + i.toString(16)), wrongNo: wrongNo.map((i) => '0x' + i.toString(16)) }).toEqual({ wrongYes: [], wrongNo: [] });
  }, 120_000);
});
