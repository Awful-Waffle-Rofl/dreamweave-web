/**
 * C4-sk layer 2: the cloud layers are no three meshes. SkyboxRenderer builds no pivot, mesh, material or scroll offset for a scrolling sky object that is not weather; it writes the
 * three-free sky layer record (`@ac/world-geom/records/skyLayers`) from the DAT (ModelRenderer.skyLayer), and the cloud detail (`dreamweave/gfx/clouds`) reads the record.
 *
 * The expected values are the OLD three path's (tests/_harness/skyCloudLayersGolden.ts): every day group of the real region built into three pivots, meshes and lit materials by
 * SkyboxRenderer at the generation sha (real ModelRenderer on the real portal.dat), each cloud pivot's meshes read off (surface id, has a map, DAT additive) and `cloudMaterials` over
 * the real group with the server fog override off and on.
 */
import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { SkyboxRenderer } from '../packages/renderer/src/effects/SkyboxRenderer.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { readCloudLayers } from '../packages/renderer/src/dreamweave/gfx/clouds/index.js';
import { NULL_ENV, createGfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import { createSkyDiscRecord } from '../packages/world-geom/src/records/skyDisc.js';
import { createSkyLayersRecord, skyLayerPartFogged } from '../packages/world-geom/src/records/skyLayers.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { SKY_CLOUD_LAYERS_GOLDEN as G } from './_harness/skyCloudLayersGolden.js';

afterEach(() => { resetEdition(); });

const FOG = { fogColor: 0xff808080, fogMin: 10, fogMax: 100, ambientColor: 0xffffffff, ambientLevel: 0.5 };
const obj = (gfx: number, over: Record<string, number> = {}) => ({
  beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: gfx, defaultPESObjectId: 0, properties: 0, ...over,
});
const DAY_GROUP = {
  chanceOfOccur: 5, dayName: 'Test',
  skyObjects: [obj(0x01004c35, { texVelocityX: 0.013, texVelocityY: -0.013 }), obj(0x010015ef), obj(0x01004c42, { properties: 0x4, texVelocityY: -2 }), obj(0x01004c36, { properties: 0x2, texVelocityX: -0.013 })],
  skyTime: [0, 0.5].map((begin) => ({
    begin, dirBright: 0.25, dirHeading: 90, dirPitch: 0.9, dirColor: 0xffdcdcdc, ambBright: 0.4, ambColor: 0xffc864ff,
    minWorldFog: 0, maxWorldFog: 400, worldFogColor: 0xff171728, worldFog: 1, skyObjReplace: [],
  })),
};
const SKY_DESC = { tickSize: 30, lightTickSize: 30, dayGroups: [DAY_GROUP] } as never;
const PARTS = [{ surfaceId: 0x08000aa1, mapped: true, additive: false }, { surfaceId: 0x08000aa2, mapped: false, additive: true }];

/** A ModelRenderer stand-in: `skyLayer` answers PARTS for the cloud gfx ids (null for the rest), `createMesh` builds no mesh (so a non-cloud object is skipped). */
function stubModels(withLayers = true) {
  return {
    ...(withLayers ? { skyLayer: (gfx: number) => (gfx === 0x01004c35 || gfx === 0x01004c36 ? PARTS : null) } : {}),
    createMesh: () => null,
    getSurface: () => null,
  } as never;
}

describe('sky layers: the record SkyboxRenderer writes (no three pivot for a cloud layer)', () => {
  it('a cloud layer is in the record from the DAT parts and builds no three pivot', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const rec = createSkyLayersRecord();
    const sky = new SkyboxRenderer(SKY_DESC, null, undefined, createSkyDiscRecord(), rec);
    expect(rec.present).toBe(false);
    sky.initSkyObjects(stubModels());
    expect(rec.present).toBe(true);
    expect(rec.layers.map((l) => [l.index, l.gfxId, l.cloud, l.parts])).toEqual([[0, 0x01004c35, true, PARTS], [3, 0x01004c36, true, PARTS]]);
    expect(sky.layers).toBe(rec);
    expect(sky.skyPivots.length).toBe(0); // the stub builds no mesh for the star dome or the weather sheet; the cloud layers never asked createMesh (the real-dat test below pins the pivots that remain)
  });

  it('a model renderer with no skyLayer (or a GfxObj with no geometry) leaves the layer out; the sky is still present', () => {
    const rec = createSkyLayersRecord();
    new SkyboxRenderer(SKY_DESC, null, undefined, createSkyDiscRecord(), rec).initSkyObjects(stubModels(false));
    expect([rec.layers.length, rec.present]).toEqual([0, true]);
    const rec2 = createSkyLayersRecord();
    new SkyboxRenderer(SKY_DESC, null, undefined, createSkyDiscRecord(), rec2).initSkyObjects({ ...(stubModels() as object), skyLayer: () => null } as never);
    expect([rec2.layers.length, rec2.present]).toEqual([0, true]);
  });

  it('the fog override flag follows setEnvironOverride, is carried into a rebuilt sky, and the part rule fogs a non-additive surface only', () => {
    const rec = createSkyLayersRecord();
    const sky = new SkyboxRenderer(SKY_DESC, null, undefined, createSkyDiscRecord(), rec);
    sky.initSkyObjects(stubModels());
    expect(rec.fogOverride).toBe(false);
    sky.setEnvironOverride(FOG);
    expect(rec.fogOverride).toBe(true);
    expect([skyLayerPartFogged(rec, PARTS[0]), skyLayerPartFogged(rec, PARTS[1])]).toEqual([true, false]);
    const epoch = rec.epoch;
    sky.rebuildSkyObjects(stubModels());
    expect(rec.epoch).toBeGreaterThan(epoch);
    expect([rec.fogOverride, rec.layers.length]).toEqual([true, 2]);
    sky.setEnvironOverride(null);
    expect(rec.fogOverride).toBe(false);
  });

  it('a dispose clears the record (no layers, not present), as a rebuild replaces it', () => {
    const rec = createSkyLayersRecord();
    const sky = new SkyboxRenderer(SKY_DESC, null, undefined, createSkyDiscRecord(), rec);
    sky.initSkyObjects(stubModels());
    const epoch = rec.epoch;
    sky.dispose();
    expect([rec.layers.length, rec.present]).toEqual([0, false]);
    expect(rec.epoch).toBeGreaterThan(epoch);
  });

  it('createGfxWorldEnv({ skybox }).skyLayers() is the SkyboxRenderer\'s own record, not the empty fallback (the source field is optional, so a lost getter would read as "no layers")', () => {
    const rec = createSkyLayersRecord();
    const sky = new SkyboxRenderer(SKY_DESC, null, undefined, createSkyDiscRecord(), rec);
    sky.initSkyObjects(stubModels());
    const env = createGfxWorldEnv({ skybox: sky, setupModels: { loadSetupModel: () => null }, serverObjects: () => null, playerRoot: () => null, equipment: () => null } as never);
    expect(env.skyLayers()).toBe(rec);
    expect(env.skyLayers().layers.length).toBe(2);
    expect(NULL_ENV.skyLayers().layers.length).toBe(0);
  });

  it('readCloudLayers over the record the renderer wrote: the cloud surface that asks for a map counts, and the override fogs it (the additive one is unmapped here)', () => {
    const rec = createSkyLayersRecord();
    const sky = new SkyboxRenderer(SKY_DESC, null, undefined, createSkyDiscRecord(), rec);
    sky.initSkyObjects(stubModels());
    expect({ ...readCloudLayers(rec) }).toEqual({ materials: 2, unfogged: true });
    sky.setEnvironOverride(FOG);
    expect({ ...readCloudLayers(rec) }).toEqual({ materials: 2, unfogged: false });
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('sky layers on the real portal.dat vs the old three path (goldens)', () => {
  it('every day group: the cloud layers\' surfaces, the mapped material count and the detail\'s on-state with the override off and on equal the old path\'s', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const portal = openDat(DAT_PATHS.portal);
    const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
    const mr = new ModelRenderer(portal, new MaterialFactory(portal, new TextureManager(portal)));
    expect(region.skyInfo!.dayGroups.length).toBe(G.groups.length);
    const log = console.log; console.log = () => {};
    try {
      let clouds = 0;
      for (const [g, name, layers, mats, onOff, onFog] of G.groups) {
        const rec = createSkyLayersRecord();
        const sky = new SkyboxRenderer(region.skyInfo, region.gameTime, undefined, createSkyDiscRecord(), rec);
        sky.pinDayGroup(g);
        sky.initSkyObjects(mr);
        expect(sky.dayGroupName).toBe(name);
        expect(rec.layers.filter((l) => l.cloud).map((l) => [l.index, l.gfxId.toString(16), l.parts.map((p) => [p.surfaceId, p.mapped ? 1 : 0, p.additive ? 1 : 0])])).toEqual(layers);
        clouds += layers.length;
        sky.setEnvironOverride(null);
        expect([readCloudLayers(rec).materials, readCloudLayers(rec).unfogged ? 1 : 0]).toEqual([mats, onOff]);
        sky.setEnvironOverride(FOG);
        expect([readCloudLayers(rec).materials, readCloudLayers(rec).unfogged ? 1 : 0]).toEqual([mats, onFog]);
        // no cloud layer is a three pivot: the pivots left are the base sky, the star dome and the weather sheets
        for (const p of sky.skyPivots) expect(layers.map((l) => l[1])).not.toContain((p.userData.skyGfxId as number).toString(16));
        sky.dispose();
      }
      expect(clouds).toBeGreaterThan(10); // the control: the real region has cloud layers, so the equality above compared something
      expect(G.groups.some(([, , , , , onFog]) => onFog === 0)).toBe(true); // and the override really turns the detail off for some group
    } finally { console.log = log; }
  });
});
