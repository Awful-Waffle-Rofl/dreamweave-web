/**
 * C4-sk layer 3: the base sky box and the star dome are no three meshes. SkyboxRenderer builds no pivot, mesh or material for them; it writes the sky layer record
 * (`@ac/world-geom/records/skyLayers`: `base` / `dome` layers with their DAT parts, the per-frame `shown` and `opacity` from world-geom's SkyObjectsFrame, the `visible` flag of the sky
 * and the `weather` flag of the day group), and the Veil (`readDome`), the clear nights and the sky detail (`skyDetailTargets`) read the record.
 *
 * The expected values of the real-dat test are the OLD three path's (tests/_harness/skyDomeGolden.ts): every day group of the real region built into three pivots, meshes and lit
 * materials by SkyboxRenderer at the generation sha, then the old readers' own reads over the real group (`readDome`, `hasWeather`, `skyDetailTargets`) after each of 340 settings of
 * time of day, fog override, weather switch and viewer position.
 */
import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { SkyboxRenderer } from '../packages/renderer/src/effects/SkyboxRenderer.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { readDome } from '../packages/renderer/src/dreamweave/gfx/sky/dome.js';
import { skyDetailTargets } from '../packages/renderer/src/dreamweave/gfx/skydetail/targets.js';
import { createSkyDiscRecord } from '../packages/world-geom/src/records/skyDisc.js';
import { createSkyLayersRecord, findSkyDomeLayer } from '../packages/world-geom/src/records/skyLayers.js';
import { REPLACED_GFX_IDS } from '../packages/renderer/src/dreamweave/gfx/sky/constants.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { SKY_DOME_GOLDEN as G } from './_harness/skyDomeGolden.js';

afterEach(() => { resetEdition(); });

const FOG = { fogColor: 0xff808080, fogMin: 10, fogMax: 100, ambientColor: 0xffffffff, ambientLevel: 0.5 };
const r6 = (v: number): number => Math.round(v * 1e6) / 1e6;
const obj = (gfx: number, over: Record<string, number> = {}) => ({
  beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: gfx, defaultPESObjectId: 0, properties: 0, ...over,
});
const BOX = 0x010015ee, STARS = 0x010015ef, CLOUD = 0x01004c35, STORM = 0x02000ba6;
/** A day group in the shape of the real Sunny one: the base sky box (replace transparent -1), the star dome (replace transparent 0 at 0.2, 100 at 0.4 and 0.6), a cloud layer and a storm Setup (weather). */
function descWith(objects = [obj(BOX), obj(STARS), obj(CLOUD, { texVelocityX: 0.013, texVelocityY: -0.013 }), obj(STORM, { properties: 0x4, beginTime: 0.03, endTime: 0.19 })]) {
  const row = (begin: number, transparent: number) => ({
    begin, dirBright: 0.25, dirHeading: 90, dirPitch: 0.9, dirColor: 0xffdcdcdc, ambBright: 0.4, ambColor: 0xffc864ff,
    minWorldFog: 0, maxWorldFog: 400, worldFogColor: 0xff171728, worldFog: 1,
    skyObjReplace: [
      { objectIndex: 0, gfxObjId: 0, rotate: 0, transparent: -1, luminosity: 11, maxBright: 11 },
      { objectIndex: 1, gfxObjId: 0, rotate: 0, transparent, luminosity: 15, maxBright: 15 },
    ],
  });
  return { tickSize: 30, lightTickSize: 30, dayGroups: [{ chanceOfOccur: 5, dayName: 'Test', skyObjects: objects, skyTime: [row(0.2, 0), row(0.4, 100), row(0.6, 100)] }] } as never;
}
const PARTS = [{ surfaceId: 0x08000aa1, mapped: true, additive: false }, { surfaceId: 0x08000aa2, mapped: false, additive: true }];
/** A ModelRenderer stand-in: `skyLayer` answers PARTS for every GfxObj. */
const stubModels = () => ({
  skyLayer: () => PARTS,
  createMesh: () => null,
  getSurface: () => null,
}) as never;

function built(over?: ReturnType<typeof descWith>) {
  setEdition({ edition: 'dreamweave', features: { automation: false } });
  const rec = createSkyLayersRecord();
  const sky = new SkyboxRenderer(over ?? descWith(), null, undefined, createSkyDiscRecord(), rec);
  sky.initSkyObjects(stubModels());
  return { sky, rec };
}

describe('sky layers: the base sky box and the star dome are record layers', () => {
  it('the base and the dome are in the record with their flags and DAT parts, the cloud keeps its own, and none of them builds a three pivot', () => {
    const { sky, rec } = built();
    expect(rec.layers.map((l) => [l.index, l.gfxId, l.cloud, l.base, l.dome])).toEqual([
      [0, BOX, false, true, false], [1, STARS, false, false, true], [2, CLOUD, true, false, false],
    ]);
    expect(rec.layers.every((l) => l.parts === PARTS)).toBe(true);
    expect(sky.skyObjectsGroup!.children.map((c) => c.name.startsWith('sky_setup_3_'))).toEqual([true]); // only the storm Setup's carrier is left in the group
    expect(findSkyDomeLayer(rec, REPLACED_GFX_IDS)?.gfxId).toBe(STARS);
    expect(findSkyDomeLayer(rec, [BOX])).toBeNull(); // the base is not a static overlay
  });

  it('the layers\' state is the frame\'s: the dome\'s opacity follows the replace column, the base is always opaque and shown', () => {
    const { sky, rec } = built();
    const [base, dome] = rec.layers;
    expect([base.shown, base.opacity, dome.shown, dome.opacity]).toEqual([true, 1, true, 1]); // as a fresh pivot is, before the first frame
    sky.updateTimeOfDay(0.2);
    expect([base.shown, base.opacity, dome.shown, dome.opacity]).toEqual([true, 1, true, 1]);
    sky.updateTimeOfDay(0.3);
    expect([base.shown, base.opacity, dome.shown]).toEqual([true, 1, true]);
    expect(dome.opacity).toBeCloseTo(0.5, 6); // halfway from translucency 0 to 1: the column interpolates
    sky.updateTimeOfDay(0.5);
    expect([base.shown, base.opacity, dome.shown, dome.opacity]).toEqual([true, 1, false, 0]); // translucency 1 stops the dome drawing; the base never takes one
    sky.updateTimeOfDay(0.2);
    expect([dome.shown, dome.opacity]).toEqual([true, 1]);
  });

  it('the sky is `visible` unless the viewer is in a sealed interior; the flag survives a rebuild, and a rebuild bumps the epoch with the new layers', () => {
    const { sky, rec } = built();
    expect(rec.visible).toBe(true);
    sky.setSealedInterior(true);
    expect(rec.visible).toBe(false);
    const e = rec.epoch, old = rec.layers;
    sky.rebuildSkyObjects(stubModels());
    expect(rec.visible).toBe(false); // rebuildSkyObjects keeps the group's visibility
    expect(rec.epoch).toBeGreaterThan(e);
    expect(rec.layers).not.toBe(old);
    expect(rec.layers.map((l) => l.index)).toEqual([0, 1, 2]);
    sky.setSealedInterior(false);
    expect(rec.visible).toBe(true);
  });

  it('`weather` follows the day group\'s weather object (a pivot or a Setup carrier) and is cleared with the sky', () => {
    const { sky, rec } = built();
    expect(rec.weather).toBe(true); // the storm Setup's carrier
    const clear = built(descWith([obj(BOX), obj(STARS), obj(CLOUD, { texVelocityX: 0.013 }), obj(STORM, { beginTime: 0.03, endTime: 0.19 })]));
    expect(clear.rec.weather).toBe(false); // the same Setup without the weather bit is not weather
    sky.dispose();
    expect([rec.present, rec.weather, rec.layers.length]).toEqual([false, false, 0]);
  });

  it('the weather switch hides the weather pivots and leaves the layers\' state alone; the player position and the fog override reach the layers through the frame', () => {
    const { sky, rec } = built();
    sky.updateTimeOfDay(0.3);
    const before = rec.layers.map((l) => [l.shown, l.opacity]);
    sky.setWeatherEnabled(false);
    expect(rec.layers.map((l) => [l.shown, l.opacity])).toEqual(before);
    sky.setEnvironOverride(FOG);
    expect(rec.fogOverride).toBe(true);
  });

  it('a model renderer without `skyLayer` (or a GfxObj with no geometry) leaves the layer out; present stays true', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const rec = createSkyLayersRecord();
    const sky = new SkyboxRenderer(descWith(), null, undefined, createSkyDiscRecord(), rec);
    sky.initSkyObjects({ createMesh: () => null, getSurface: () => null } as never);
    expect([rec.present, rec.layers.length]).toEqual([true, 0]);
    expect(readDome(rec)).toBeNull();
    expect(skyDetailTargets(rec).domes).toBe(0);
  });
});

describe('sky layers: the readers over the record the renderer wrote', () => {
  it('readDome reads the star dome: its opacity and the override fog on its non-additive surface', () => {
    const { sky, rec } = built();
    sky.updateTimeOfDay(0.2);
    expect({ ...readDome(rec)! }).toEqual({ visible: true, opacity: 1, fogged: false });
    sky.setEnvironOverride(FOG);
    expect(readDome(rec)!.fogged).toBe(true); // PARTS has a non-additive surface
    sky.setEnvironOverride(null);
    expect(readDome(rec)!.fogged).toBe(false);
  });

  it('skyDetailTargets counts the base box\'s textured surfaces only (the unmapped additive one and the dome\'s do not count)', () => {
    const { rec } = built();
    expect(skyDetailTargets(rec).domes).toBe(1);
  });
});

describe('sky layers: the cadence of the layer-writing path (review F2: per frame by default, per tick under skyObjectsOnTick, like the pivot properties they replaced)', () => {
  function solo(onTick: boolean) {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const rec = createSkyLayersRecord();
    // a day 1000 s long: a 0.5 s frame moves the phase by 0.0005, inside the dome's 0.2 -> 0.4 fade
    const sky = new SkyboxRenderer(descWith([obj(BOX), obj(STARS), obj(CLOUD, { texVelocityX: 0.013, texVelocityY: -0.013, properties: 0x2 })]), { dayLength: 1000 } as never, undefined, createSkyDiscRecord(), rec);
    sky.skyObjectsOnTick = onTick;
    sky.initSkyObjects(stubModels());
    sky.updateTimeOfDay(0.2);
    sky.resetTickTimers();
    return { sky, rec, dome: rec.layers.find((l) => l.dome)!, cloud: rec.layers.find((l) => l.cloud)! };
  }

  it('by default the dome\'s opacity follows every frame', () => {
    const { sky, dome } = solo(false);
    const o0 = dome.opacity;
    sky.update(0.5);
    const o1 = dome.opacity;
    sky.update(0.5);
    const o2 = dome.opacity;
    expect(o1).toBeLessThan(o0);
    expect(o2).toBeLessThan(o1);
  });

  it('under skyObjectsOnTick (1999) it moves only on the sky tick: two frames inside one tick leave it as the tick set it, the next tick moves it', () => {
    const { sky, dome } = solo(true);
    sky.update(0.5); // the first frame may carry a tick
    const o1 = dome.opacity;
    const phase1 = sky.currentTimeOfDay;
    sky.update(0.5);
    expect(sky.currentTimeOfDay).toBeGreaterThan(phase1); // the day moved...
    expect(dome.opacity).toBe(o1); // ...the layer did not (no tick between the frames)
    sky.update(31); // past the 30 s tick
    expect(dome.opacity).toBeLessThan(o1);
  });

  it('timelineTimeOfDay (fdf0e334 parity, what acgl2 evaluates the sky objects\' timeline at): the phase of the last tick under skyObjectsOnTick, the live phase otherwise', () => {
    const live = solo(false);
    live.sky.update(0.5);
    expect(live.sky.timelineTimeOfDay).toBe(live.sky.currentTimeOfDay);
    live.sky.update(0.5);
    expect(live.sky.timelineTimeOfDay).toBe(live.sky.currentTimeOfDay);
    const tick = solo(true);
    tick.sky.update(0.5);
    const held = tick.sky.timelineTimeOfDay;
    tick.sky.update(0.5);
    expect(tick.sky.currentTimeOfDay).toBeGreaterThan(held); // the day moved...
    expect(tick.sky.timelineTimeOfDay).toBe(held);           // ...the timeline phase did not
    tick.sky.update(31);                                     // past the 30 s tick
    expect(tick.sky.timelineTimeOfDay).toBeGreaterThan(held);
    expect(tick.sky.timelineTimeOfDay).toBeLessThanOrEqual(tick.sky.currentTimeOfDay);
  });

  it('a state switch changes the layer at once in either era (setEnvironOverride hides a before-sky cloud bank, props & 2)', () => {
    for (const onTick of [false, true]) {
      const { sky, cloud } = solo(onTick);
      expect(cloud.shown).toBe(true);
      sky.setEnvironOverride(FOG);
      expect(cloud.shown).toBe(false);
      sky.setEnvironOverride(null);
      expect(cloud.shown).toBe(true);
    }
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('sky layers on the real portal.dat vs the old three path (goldens)', () => {
  it('every day group: the base and dome layers\' surfaces, the weather flag and the day-dome count, and after 340 settings the dome the Veil reads, equal the old path\'s', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const portal = openDat(DAT_PATHS.portal);
    const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
    const mr = new ModelRenderer(portal, new MaterialFactory(portal, new TextureManager(portal)));
    expect(region.skyInfo!.dayGroups.length).toBe(G.groups.length);
    const rows = G.rows as unknown as ReadonlyArray<readonly [number, number, number, number, number, readonly [number, number, number] | null]>;
    const log = console.log; console.log = () => {};
    let compared = 0;
    try {
      for (const [g, name, layers, hasWeather, domes] of G.groups as unknown as ReadonlyArray<readonly [number, string, ReadonlyArray<readonly [number, string, number, number, ReadonlyArray<readonly [number, number, number]>]>, number, number]>) {
        const rec = createSkyLayersRecord();
        const sky = new SkyboxRenderer(region.skyInfo, region.gameTime, undefined, createSkyDiscRecord(), rec);
        sky.pinDayGroup(g);
        sky.initSkyObjects(mr);
        expect(sky.dayGroupName).toBe(name);
        expect(rec.layers.filter((l) => l.base || l.dome).map((l) => [l.index, l.gfxId.toString(16), l.base ? 1 : 0, l.dome ? 1 : 0, l.parts.map((p) => [p.surfaceId, p.mapped ? 1 : 0, p.additive ? 1 : 0])])).toEqual(layers);
        expect(rec.weather ? 1 : 0).toBe(hasWeather);
        expect(skyDetailTargets(rec).domes).toBe(domes);
        for (const row of rows) {
          if (row[0] !== g) continue;
          const [, tod, fog, weather, outside, dome] = row;
          sky.setEnvironOverride(fog ? FOG : null);
          sky.setWeatherEnabled(weather === 1);
          sky.setPlayerOutside(outside === 1);
          sky.updateTimeOfDay(tod);
          const d = readDome(rec);
          expect(d ? [d.visible ? 1 : 0, r6(d.opacity), d.fogged ? 1 : 0] : null, `group ${g} tod ${tod} fog ${fog} weather ${weather} outside ${outside}`).toEqual(dome);
          sky.setPlayerOutside(true);
          compared++;
        }
        sky.dispose();
      }
    } finally { console.log = log; }
    expect(compared).toBe(rows.length);
    expect(rows.length).toBe(340);
  });
});
