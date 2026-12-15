/**
 * DreamWeave: the sky follows the viewer smoothly (dreamweave/world/skyFollow.ts; owner ruling 2026-12-02).
 *
 * Retail anchors every non-weather sky object at (0, 0, 0) of the viewer's landblock, so crossing a landblock line moved
 * the cloud layers 192 m in one frame. In the DreamWeave edition the sky objects follow the viewer horizontally and
 * the cloud layers counter-scroll their texture so the clouds stay fixed over the world. These tests read what the
 * renderer actually hands the GPU: the sky meshes' world positions and the texel a ray from the camera hits.
 *
 * The cloud dome below is the EoL cloud dome GfxObj (0x01004C35 / 0x01004C36 / 0x01004C37 / 0x01004C38 share it):
 * 9 vertices, 12 triangles, positions and UVs copied from client_portal.dat (dumped with a GfxObj probe, 2026-12-02).
 * Its UVs are the planar projection u = 0.0002 x + 2.5, v = -0.0002 y + 2.5 (AC axes), fitted from those vertices.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { SkyboxRenderer } from '../packages/renderer/src/effects/SkyboxRenderer.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { followViewerFrame } from '../packages/renderer/src/dreamweave/world/skyFollow.js';
import { SkyObjectsFrame, skyCloudScroll, skyWrapUnit } from '@ac/world-geom/skyFrame.js';
import { fitSkyPlanarUv } from '@ac/world-geom';
import { createSkyLayersRecord } from '@ac/world-geom/records/skyLayers.js';
import { makeSkyEmitterFrameSource } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';

afterEach(() => { resetEdition(); });

const DW = () => setEdition({ edition: 'dreamweave', features: { automation: false } });

/** The EoL cloud dome: AC-axes vertex (x, y, z) and its uv, from client_portal.dat. */
const DOME_VERTS: ReadonlyArray<[number, number, number, number, number]> = [
  [5044.6, -5044.6, 487.5, 3.5089, 3.5089],
  [-5044.6, -5044.6, 487.5, 1.4911, 3.5089],
  [0, 0, 780, 2.5, 2.5],
  [10087.7, -10087.7, -400, 4.5175, 4.5175],
  [-10087.7, -10087.7, -400, 0.4825, 4.5175],
  [5044.6, 5044.6, 487.5, 3.5089, 1.4911],
  [10087.7, 10087.7, -400, 4.5175, 0.4825],
  [-5044.6, 5044.6, 487.5, 1.4911, 1.4911],
  [-10087.7, 10087.7, -400, 0.4825, 0.4825],
];
const DOME_TRIS = [[0, 1, 2], [3, 4, 1], [1, 0, 3], [5, 6, 3], [3, 0, 5], [5, 0, 2], [7, 8, 6], [6, 5, 7], [7, 5, 2], [1, 4, 8], [8, 7, 1], [1, 7, 2]];

/** The dome as GfxObjMesh builds it: AC (x, y, z) -> three (x, z, y), uv unchanged. */
function domeGeometry(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(DOME_VERTS.flatMap(([x, y, z]) => [x, z, y]), 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(DOME_VERTS.flatMap(([, , , u, v]) => [u, v]), 2));
  g.setIndex(DOME_TRIS.flat());
  return g;
}

interface ObjDef { gfx: number; velX: number; velY: number; properties: number; arc?: boolean }

function skyWith(objs: ObjDef[], layers = createSkyLayersRecord()): SkyboxRenderer {
  const sky = new SkyboxRenderer({
    tickSize: 30, lightTickSize: 30,
    dayGroups: [{
      chanceOfOccur: 5, dayName: 'Test',
      skyObjects: objs.map((o) => ({
        beginTime: 0, endTime: o.arc ? 0.3 : 0, beginAngle: 0, endAngle: o.arc ? 180 : 0, texVelocityX: o.velX, texVelocityY: o.velY,
        defaultGFXObjectId: o.gfx, defaultPESObjectId: 0, properties: o.properties,
      })),
      skyTime: [0, 0.5].map((begin) => ({
        begin, dirBright: 0.25, dirHeading: 90, dirPitch: 0.9, dirColor: 0xffdcdcdc,
        ambBright: 0.4, ambColor: 0xffc864ff, minWorldFog: 0, maxWorldFog: 400,
        worldFogColor: 0xff171728, worldFog: 1, skyObjReplace: [],
      })),
    }],
  } as never, null, undefined, undefined, layers);
  sky.initSkyObjects({
    skyLayer: () => [{ surfaceId: 0x08000001, mapped: true, additive: false }],
    createMesh: () => {
      const map = new THREE.DataTexture(new Uint8Array(4 * 4), 2, 2);
      return new THREE.Group().add(new THREE.Mesh(domeGeometry(), new THREE.MeshLambertMaterial({ map, side: THREE.DoubleSide })));
    },
    getSurface: () => null,
  } as never);
  return sky;
}

const CLOUD: ObjDef = { gfx: 0x01004c35, velX: 0.005, velY: -0.0073, properties: 2 };
const STAR_DOME: ObjDef = { gfx: 0x010015ef, velX: 0, velY: 0, properties: 0 };
/** A non-weather arc object that is not a disc (the sun and the moons have no three mesh since C4-sk layer 1): the one kind of non-weather object that is still a three pivot, which the follow positions. */
const ARC_OBJ: ObjDef = { gfx: 0x01001f70, velX: 0, velY: 0, properties: 0, arc: true };
const WEATHER: ObjDef = { gfx: 0x01004c42, velX: 0, velY: -2, properties: 0x4 };

type Entry = { mesh: THREE.Object3D; litMaterials: Array<{ material: THREE.MeshLambertMaterial }> };
const entries = (sky: SkyboxRenderer): Entry[] => (sky as unknown as { skyObjectEntries: Entry[] }).skyObjectEntries;

function meshWorldPos(sky: SkyboxRenderer, i: number): THREE.Vector3 {
  sky.skyObjectsGroup!.updateMatrixWorld(true);
  return entries(sky)[i].mesh.getWorldPosition(new THREE.Vector3());
}

/** The sky set is drawn at 1/4 about the camera (SkyboxRenderer SKY_OBJ_SCALE). */
const S = 1 / 4;

describe('DreamWeave sky follow: positions are continuous across a landblock line', () => {
  it('every non-weather sky mesh moves with the viewer, not 48 units at x = 192', () => {
    DW();
    const sky = skyWith([ARC_OBJ]);
    for (const i of [0]) {
      sky.updateSkyObjectPositions(new THREE.Vector3(191.9, 60, 500));
      const a = meshWorldPos(sky, i);
      sky.updateSkyObjectPositions(new THREE.Vector3(192.1, 60, 500));
      const b = meshWorldPos(sky, i);
      expect(b.x - a.x).toBeCloseTo(0.2, 5);
      expect(b.y - a.y).toBeCloseTo(0, 5);
      expect(b.z - a.z).toBeCloseTo(0, 5);
    }
  });

  it('the anchor stays at world height 0: a high viewer still looks down at the dome rim', () => {
    DW();
    const sky = skyWith([ARC_OBJ]);
    const cam = new THREE.Vector3(500, 200, 700);
    sky.updateSkyObjectPositions(cam);
    const p = meshWorldPos(sky, 0);
    // camera + the group's epsilon (1.13, 0, 0.61) + (anchor - camera) / 4, anchor = (500, 0, 700).
    expect(p.x).toBeCloseTo(500 + 1.13, 5);
    expect(p.y).toBeCloseTo(200 - 200 / 4, 5);
    expect(p.z).toBeCloseTo(700 + 0.61, 5);
  });

  it('a weather object keeps its retail frame (on the viewer at z -120)', () => {
    DW();
    const sky = skyWith([WEATHER]);
    sky.updateSkyObjectPositions(new THREE.Vector3(500, 200, 700));
    const p = meshWorldPos(sky, 0);
    expect(p.x).toBeCloseTo(500 + 1.13, 5);
    expect(p.y).toBeCloseTo(200 + (-120 - 200) / 4, 5);
    expect(p.z).toBeCloseTo(700 + 0.61, 5);
  });

  it('a Setup sky object\'s emitter frame follows the viewer too (its new particles are born around the viewer)', () => {
    DW();
    const sky = skyWith([{ gfx: 0x02000714, velX: 0, velY: 0, properties: 0 }]);
    const setups = (sky as unknown as { setupSkyEntries: Array<{ anchor: THREE.Object3D }> }).setupSkyEntries;
    const frame = setups[0].anchor.userData.skyFrame as { local: THREE.Vector3; cell: THREE.Vector3 };
    sky.updateSkyObjectPositions(new THREE.Vector3(191.9, 60, 500));
    const a = frame.cell.clone().add(frame.local);
    sky.updateSkyObjectPositions(new THREE.Vector3(192.1, 60, 500));
    const b = frame.cell.clone().add(frame.local);
    expect(b.x - a.x).toBeCloseTo(0.2, 5);
    expect(b.y).toBe(0);
  });

  it('the emitter frame source a Setup sky object\'s particles ride follows the viewer', () => {
    DW();
    const sky = skyWith([{ gfx: 0x02000714, velX: 0, velY: 0, properties: 0 }]);
    const anchor = (sky as unknown as { setupSkyEntries: Array<{ anchor: THREE.Object3D }> }).setupSkyEntries[0].anchor;
    const src = makeSkyEmitterFrameSource(anchor, anchor.userData.skyFrame, { x: 0, y: 0, z: 250 });
    const origin = (): THREE.Vector3 => {
      const pos = new THREE.Vector3(); const cell = new THREE.Vector3();
      expect(src.getFrame(pos, new THREE.Quaternion())).toBe(true);
      src.cellOrigin!(cell);
      return pos.add(cell);
    };
    for (const x of [191.9, 192.1, 32532]) {
      sky.updateSkyObjectPositions(new THREE.Vector3(x, 60, 500));
      expect(origin().toArray()).toEqual([x, 0, 500]);
    }
  });

  it('followViewerFrame leaves a weather frame alone and centres the rest', () => {
    const f = { local: new THREE.Vector3(1, 2, 3), cell: new THREE.Vector3(4, 5, 6) };
    followViewerFrame(0x4, new THREE.Vector3(10, 20, 30), f);
    expect([f.local.toArray(), f.cell.toArray()]).toEqual([[1, 2, 3], [4, 5, 6]]);
    followViewerFrame(0x2, new THREE.Vector3(10, 20, 30), f);
    expect([f.local.toArray(), f.cell.toArray()]).toEqual([[0, 0, 0], [10, 0, 30]]);
  });
});

describe('DreamWeave sky follow: the cloud layers are the record\'s, not three meshes (C4-sk layer 2)', () => {
  it('a cloud layer or the star dome builds no three pivot or material: they are in the sky layer record (flagged cloud / dome, with their surfaces)', () => {
    DW();
    const rec = createSkyLayersRecord();
    const sky = skyWith([CLOUD, STAR_DOME], rec);
    expect(rec.present).toBe(true);
    expect(rec.layers.map((l) => [l.index, l.gfxId, l.cloud, l.dome, l.parts.map((p) => [p.surfaceId, p.mapped, p.additive])])).toEqual([
      [0, CLOUD.gfx, true, false, [[0x08000001, true, false]]], [1, STAR_DOME.gfx, false, true, [[0x08000001, true, false]]],
    ]);
    expect(sky.skyPivots.length).toBe(0);
    expect(sky.skyObjectsGroup!.children.length).toBe(0);
  });

  it('the dome UVs fit a planar projection of 1/5000 per metre (the derived mapping, fitted by world-geom\'s fit)', () => {
    const f = fitSkyPlanarUv(Float32Array.from(DOME_VERTS.flatMap(([x, y, z]) => [x, z, y])), Float32Array.from(DOME_VERTS.flatMap(([, , , u, v]) => [u, v])))!;
    expect(f.maxResidual).toBeLessThan(1e-3);
    // three x = AC x, three z = AC y: u grows east, v grows south.
    expect(f.ux).toBeCloseTo(0.0002, 7);
    expect(f.uz).toBeCloseTo(0, 7);
    expect(f.vx).toBeCloseTo(0, 7);
    expect(f.vz).toBeCloseTo(-0.0002, 7);
  });

  it('the evaluator\'s offset for the dome stays in [0, 1) far from the origin and composes scroll and parallax; a frozen clock leaves only the parallax', () => {
    const fit = fitSkyPlanarUv(Float32Array.from(DOME_VERTS.flatMap(([x, y, z]) => [x, z, y])), Float32Array.from(DOME_VERTS.flatMap(([, , , u, v]) => [u, v])))!;
    const f = new SkyObjectsFrame(
      [{ beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: CLOUD.velX, texVelocityY: CLOUD.velY, defaultGFXObjectId: CLOUD.gfx, defaultPESObjectId: 0, properties: 2 }],
      [{ begin: 0, dirBright: 0, dirHeading: 0, dirPitch: 0, dirColor: 0, ambBright: 0, ambColor: 0, minWorldFog: 0, maxWorldFog: 0, worldFogColor: 0, worldFog: 0, skyObjReplace: [] }],
      undefined, [fit],
    );
    f.update(0.5, { weatherEnabled: true, playerOutside: true, fogOverrideActive: false });
    const cam = [32532, 94, 34461];
    f.place(cam[0], cam[1], cam[2], true);
    const pu = fit.ux * cam[0] + fit.uz * cam[2], pv = fit.vx * cam[0] + fit.vz * cam[2];
    f.scroll(37.3, true);
    expect(f.uvX[0]).toBeCloseTo(skyWrapUnit(skyCloudScroll(37.3, CLOUD.velX) + pu), 6);
    expect(f.uvY[0]).toBeCloseTo(skyWrapUnit(skyCloudScroll(37.3, CLOUD.velY) + pv), 6);
    f.scroll(0, true);
    expect(f.uvX[0]).toBeCloseTo(skyWrapUnit(pu), 6);
    f.place(48000, 0, 48000, true);
    f.scroll(9999.1, true);
    for (const c of [f.uvX[0], f.uvY[0]]) { expect(c).toBeGreaterThanOrEqual(0); expect(c).toBeLessThan(1); }
  });

  it('the star dome gets no parallax (it is at infinity): the evaluator gives a non-scrolling object no offset even with a planar fit', () => {
    const fit = fitSkyPlanarUv(Float32Array.from(DOME_VERTS.flatMap(([x, y, z]) => [x, z, y])), Float32Array.from(DOME_VERTS.flatMap(([, , , u, v]) => [u, v])))!;
    const f = new SkyObjectsFrame(
      [{ beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: STAR_DOME.gfx, defaultPESObjectId: 0, properties: 0 }],
      [{ begin: 0, dirBright: 0, dirHeading: 0, dirPitch: 0, dirColor: 0, ambBright: 0, ambColor: 0, minWorldFog: 0, maxWorldFog: 0, worldFogColor: 0, worldFog: 0, skyObjReplace: [] }],
      undefined, [fit],
    );
    f.update(0.5, { weatherEnabled: true, playerOutside: true, fogOverrideActive: false });
    f.place(32532, 94, 34461, true);
    f.scroll(10, true);
    expect([f.uvX[0], f.uvY[0]]).toEqual([0, 0]);
  });
});

describe('upstream edition: retail landblock anchoring is unchanged', () => {
  it('the sky meshes still snap 192 m (48 scene units) at the landblock line', () => {
    const sky = skyWith([ARC_OBJ]);
    sky.updateSkyObjectPositions(new THREE.Vector3(191.9, 60, 500));
    const a = meshWorldPos(sky, 0);
    sky.updateSkyObjectPositions(new THREE.Vector3(192.1, 60, 500));
    const b = meshWorldPos(sky, 0);
    // world = camera * 3/4 + epsilon + landblock corner / 4: 0.2 * 3/4 of walking plus the 192 / 4 jump.
    expect(b.x - a.x).toBeCloseTo(0.2 * 0.75 + 192 / 4, 5);
  });
});
