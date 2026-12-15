/**
 * @ac/world-geom records/ does not touch three.js: `three` is mocked with a factory that throws, so importing a record
 * fails loudly if any import path reaches three. Records are imported by deep path (`@ac/world-geom/records/<name>.js`).
 */
import { describe, it, expect, vi } from 'vitest';
import { repoRoot, threeImporters } from '../tools/three-import-count.ts';

vi.mock('three', () => { throw new Error('@ac/world-geom/records must not import three'); });

import { createSkyGradientRecord, gradientSphere } from '@ac/world-geom/records/skyGradient.js';
import { createSkyVeilRecord, skyVeil, veilSphere } from '@ac/world-geom/records/skyVeil.js';
import { COLLISION_BUILDING, collisionGroupKey, CollisionPartRecord } from '@ac/world-geom/records/collisionParts.js';
import { ObjectRecord, ObjectRecordStore } from '@ac/world-geom/records/objectRecord.js';
import { LandblockEvents } from '@ac/world-geom/records/landblockEvents.js';
import { skyDetail, createSkyDetailRecord, pushSkyDetailMoon, clearSkyDetailRecord } from '@ac/world-geom/records/skyDetail.js';
import { skyClouds, createSkyCloudsRecord } from '@ac/world-geom/records/skyClouds.js';
import { skyDiscs, createSkyDiscRecord, setSkyDiscs, skyDiscKind } from '@ac/world-geom/records/skyDisc.js';
import { skyLayers, createSkyLayersRecord, setSkyLayers, skyLayerPartFogged } from '@ac/world-geom/records/skyLayers.js';
import { createGradeRecord, gradeRecord, GRADE_HDR_CEILING } from '@ac/world-geom/records/grade.js';
import { bloomRecord, createBloomRecord } from '@ac/world-geom/records/bloom.js';
import { horizonRing, createHorizonRingRecord, setHorizonSector, clearHorizonRing } from '@ac/world-geom/records/horizonRing.js';

describe('world-geom records: three-free', () => {
  it('a record resolves by deep path without three', () => {
    const rec = new CollisionPartRecord();
    expect(rec.count).toBe(0);
    expect(collisionGroupKey(COLLISION_BUILDING, 0xa9b4)).toBeGreaterThan(0);
    expect(new ObjectRecordStore().acquire(7)).toBeInstanceOf(ObjectRecord);
    expect(new LandblockEvents().pending).toBe(0);
    expect(createSkyCloudsRecord().noise).toBeNull();
    expect(skyClouds.on).toBe(false);
    const ring = createHorizonRingRecord();
    setHorizonSector(ring, 3, new Float32Array(9), new Float32Array(9), new Float32Array(9), new Uint32Array([0, 1, 2]));
    expect([ring.sectors.size, ring.triangles, ring.version]).toEqual([1, 1, 1]);
    clearHorizonRing(ring);
    expect([ring.sectors.size, ring.triangles, ring.shown, horizonRing.shown]).toEqual([0, 0, false, false]);
    expect([createGradeRecord(), gradeRecord.on, GRADE_HDR_CEILING]).toEqual([{ on: false, hdrCeiling: 1 }, false, 1.3]);
    expect([createBloomRecord(), bloomRecord.on]).toEqual([{ on: false }, false]);
    expect(createSkyVeilRecord().faces).toBeNull();
    expect([skyVeil.on, skyVeil.cloudScale, veilSphere().indices.length]).toEqual([false, 1, 27072]);
    expect([createSkyGradientRecord().on, gradientSphere().indices.length]).toEqual([true, 2880]);
    const detail = createSkyDetailRecord();
    pushSkyDetailMoon(detail, 0x1001f67);
    expect([detail.moonCount, skyDetail.on, skyDetail.moonScale]).toEqual([1, false, 1]);
    clearSkyDetailRecord(detail);
    expect([detail.moonCount, detail.discCount]).toEqual([0, 0]);
    const discs = createSkyDiscRecord();
    setSkyDiscs(discs, []);
    expect([discs.epoch, discs.discs.length, skyDiscs.discs.length, skyDiscKind(0x01001348), skyDiscKind(0x01001f6a), skyDiscKind(0x010015ee)]).toEqual([1, 0, 0, 'sun', 'moon', null]);
    const layers = createSkyLayersRecord();
    setSkyLayers(layers, [], true);
    layers.fogOverride = true;
    expect([layers.epoch, layers.present, skyLayers.present, skyLayers.fogOverride, skyLayerPartFogged(layers, { surfaceId: 1, mapped: true, additive: false }), skyLayerPartFogged(layers, { surfaceId: 2, mapped: true, additive: true })]).toEqual([1, true, false, false, true, false]);
  });
  it('no source file under src/records imports three (static, deep, type-only, dynamic or require)', () => {
    // The counter reads the files itself (the hygiene ratchet bans test files that read packages/ source text).
    expect(threeImporters(repoRoot).filter((f) => f.startsWith('packages/world-geom/src/records/'))).toEqual([]);
  });
});
