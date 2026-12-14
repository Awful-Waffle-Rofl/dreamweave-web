/**
 * resolveBuildingInteriorLod after the port off THREE.Matrix4 / Vector3 / Quaternion (farBuildingInterior.ts now composes with
 * @ac/world-geom/math). The expected records were produced by running the pre-port function over
 * tests/_harness/farInteriorGolden.ts. They are Float32-rounded, so equality is exact.
 */
import { describe, expect, it } from 'vitest';
import { resolveBuildingInteriorLod } from '../packages/renderer/src/dreamweave/world/farBuildingInterior.js';
import { runFarInteriorCases } from './_harness/farInteriorGolden.js';

const GOLDEN: Record<string, unknown> = {
 'gfx identity': {
  'cx': 11,
  'cy': 23,
  'cz': 7,
  'invScale': 1,
  'levelHasPortals': [
   true
  ]
 },
 'gfx yaw 37 offset': {
  'cx': 2004.5,
  'cy': 2021.25,
  'cz': 17.5,
  'invScale': 1,
  'levelHasPortals': [
   true
  ]
 },
 'gfx tilted': {
  'cx': 3874.38330078125,
  'cy': 262.3013610839844,
  'cz': 5.137969017028809,
  'invScale': 1,
  'levelHasPortals': [
   true
  ]
 },
 'gfx yaw 180 negative centre': {
  'cx': 200,
  'cy': 377,
  'cz': 0,
  'invScale': 1,
  'levelHasPortals': [
   true
  ]
 },
 'setup part rotated scaled': {
  'cx': 625.2437744140625,
  'cy': 831.7437744140625,
  'cz': 10.786565780639648,
  'invScale': 2,
  'levelHasPortals': [
   true
  ]
 },
 'setup part no scale': {
  'cx': 50.64780807495117,
  'cy': 65.34996032714844,
  'cz': 12.553300857543945,
  'invScale': 1,
  'levelHasPortals': [
   true
  ]
 },
 'setup zero scale falls back to invScale 1': {
  'cx': 5,
  'cy': 6,
  'cz': 7,
  'invScale': 1,
  'levelHasPortals': [
   true
  ]
 },
 'setup tiny scale': {
  'cx': 5,
  'cy': 6.000000476837158,
  'cz': 7,
  'invScale': 1,
  'levelHasPortals': [
   true
  ]
 },
 'setup uniform 1.25': {
  'cx': 8.041848182678223,
  'cy': 10.344209671020508,
  'cz': 10.75,
  'invScale': 0.800000011920929,
  'levelHasPortals': [
   true
  ]
 },
 'setup without parts': null,
 'setup not loaded': null,
 'other model type': null,
 'no degrade chain': null,
 'level 0 has no portal node': null,
 'a level did not load': null
};

describe('far-interior record golden (pre-port three code)', () => {
  const got = runFarInteriorCases(resolveBuildingInteriorLod as never, (x, y, z) => ({ x, y, z }));
  for (const name of Object.keys(GOLDEN)) {
    it(name, () => { expect(got[name]).toEqual(GOLDEN[name]); });
  }
  it('covers every case', () => { expect(Object.keys(got)).toEqual(Object.keys(GOLDEN)); });
});
