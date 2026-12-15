/**
 * C4-sk layer 1: the sun and the moons are no three meshes. SkyboxRenderer builds no pivot or material for them; it writes the three-free sky disc record
 * (`@ac/world-geom/records/skyDisc`) from the DAT (ModelRenderer.skyDisc) and updates each disc's state every frame with world-geom's SkyObjectsFrame, and the two readers (the
 * `skydetail` bake source and the High sun aim) read the record.
 *
 * The expected values are the OLD three path's (tests/_harness/skyDiscGolden.ts): the day group below built into three pivots and meshes by SkyboxRenderer at 05d19789, each
 * disc's world position read off its mesh (`sunAim.discDirection`: the bounding-sphere centre through the mesh's matrix, minus the viewer), `sunAimFor`'s weight and aimed
 * direction, and the sun-aim hook's saved and restored light direction, at fixed times of day for a ground viewer and a raised one. The old goldens were generated with the real
 * ModelRenderer on the real portal.dat (tests/c4sk-gen-old.ts, a scratch commit on top of 05d19789, never merged), so the centres and the source images are the DAT's.
 */
import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { SkyboxRenderer } from '../packages/renderer/src/effects/SkyboxRenderer.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { SunAimHook, blendAim, sunAimFor } from '../packages/renderer/src/dreamweave/gfx/shadows/sunAim.js';
import { fnv1a } from '../packages/renderer/src/dreamweave/gfx/skydetail/moonBake.js';
import { NULL_ENV, createGfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import { createSkyLightsRecord, setSunDir } from '../packages/world-geom/src/records/skyLight.js';
import { createSkyDiscRecord, findSkyDisc, skyDiscDirection } from '../packages/world-geom/src/records/skyDisc.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { dirAt, vec3 } from './_harness/sunDisc.js';
import { SKY_DISC_GOLDEN as G } from './_harness/skyDiscGolden.js';

afterEach(() => { resetEdition(); });

const SUN = 0x01001348, MOON_A = 0x01001f67, MOON_B = 0x01001f6a;
const obj = (gfx: number, beginTime: number, endTime: number, beginAngle: number, endAngle: number) => ({
  beginTime, endTime, beginAngle, endAngle, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: gfx, defaultPESObjectId: 0, properties: 0,
});
const DAY_GROUP = {
  chanceOfOccur: 5, dayName: 'Test',
  skyObjects: [obj(SUN, 0.16, 0.94, -23, 203), obj(MOON_A, 0.55, 1.0, -30, 210), obj(MOON_B, 0.0, 0.45, 0, 180)],
  skyTime: [0, 0.5].map((begin) => ({
    begin, dirBright: 0.25, dirHeading: 90, dirPitch: 0.9, dirColor: 0xffdcdcdc, ambBright: 0.4, ambColor: 0xffc864ff,
    minWorldFog: 0, maxWorldFog: 400, worldFogColor: 0xff171728, worldFog: 1, skyObjReplace: [],
  })),
};
const SKY_DESC = { tickSize: 30, lightTickSize: 30, dayGroups: [DAY_GROUP] } as never;

/** A ModelRenderer stand-in that answers `skyDisc` with the DAT centres the old path measured (the golden's `targets`). */
function stubModels(withDiscs = true) {
  const centreOf = (gfx: number): [number, number, number] => {
    const t = gfx === SUN ? G.targets.sun[0] : G.targets.moons.find((m) => m.gfx === gfx)!;
    return t.centre as [number, number, number];
  };
  return {
    ...(withDiscs ? { skyDisc: (gfx: number) => ({ centre: centreOf(gfx), surfaceId: 0, image: null }) } : {}),
    createMesh: () => ({}) as never,
    getSurface: () => null,
  } as never;
}

function buildSky(discs = createSkyDiscRecord(), withDiscs = true): SkyboxRenderer {
  const sky = new SkyboxRenderer(SKY_DESC, null, undefined, discs);
  sky.initSkyObjects(stubModels(withDiscs));
  return sky;
}

const near = (a: ArrayLike<number>, b: ArrayLike<number>, tol: number): void => {
  expect(a.length).toBe(b.length);
  for (let i = 0; i < a.length; i++) expect(Math.abs(a[i] - b[i])).toBeLessThan(tol);
};

describe('sky discs: the record SkyboxRenderer writes (no three pivot, no mesh)', () => {
  it('the sun and both moons are in the record from the DAT data and in the sky group not at all', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const rec = createSkyDiscRecord();
    const sky = buildSky(rec);
    expect(sky.skyObjectsGroup!.children.length).toBe(0);
    expect(rec.discs.map((d) => [d.gfxId, d.kind, d.index, d.begin, d.end])).toEqual([[SUN, 'sun', 0, 0.16, 0.94], [MOON_A, 'moon', 1, 0.55, 1], [MOON_B, 'moon', 2, 0, 0.45]]);
    expect(rec.discs.map((d) => [d.cx, d.cy, d.cz])).toEqual([G.targets.sun[0].centre, ...G.targets.moons.map((m) => m.centre)]);
    expect(findSkyDisc(rec, 'sun')!.gfxId).toBe(SUN);
    expect(sky.discs).toBe(rec);
  });

  it('a model renderer with no skyDisc (or a GfxObj with no geometry) leaves the disc out of the record, and the sun aim then finds none', () => {
    const rec = createSkyDiscRecord();
    const sky = buildSky(rec, false);
    expect(rec.discs.length).toBe(0);
    sky.updateTimeOfDay(0.5);
    const aimed = vec3(0, 0, 0);
    expect(sunAimFor({ env: { ...NULL_ENV, skyDiscs: () => rec, timeOfDay: () => 0.5 } } as never, vec3(0, 1, 0), aimed)).toBe(0);
  });

  it('a rebuild replaces the entries (epoch steps) and dispose empties the record', () => {
    const rec = createSkyDiscRecord();
    const sky = buildSky(rec);
    const first = rec.discs[0];
    const epoch = rec.epoch;
    sky.rebuildSkyObjects(stubModels());
    expect([rec.discs.length, rec.discs[0] === first, rec.epoch > epoch]).toEqual([3, false, true]);
    sky.dispose();
    expect([rec.discs.length, sky.skyObjectsGroup?.children.length ?? 0]).toEqual([0, 0]);
  });
});

describe('sky discs: the 1999 tick cadence (fdf0e334 parity): the window is the last tick\'s, the angle every frame', () => {
  function solo() {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const rec = createSkyDiscRecord();
    const sky = new SkyboxRenderer(SKY_DESC, { dayLength: 1000 } as never, undefined, rec); // a 1000 s day: 1 s of frame time is 0.001 of the phase; the tick is 30 s
    sky.skyObjectsOnTick = true;
    sky.initSkyObjects(stubModels());
    sky.updateTimeOfDay(0.159); // just before the sun's window (begin 0.16)
    sky.resetTickTimers();
    return { sky, sun: rec.discs[0] };
  }

  it('under skyObjectsOnTick the sun stays hidden between ticks although the live phase is inside its window, takes its angle at once, and shows on the next tick', () => {
    const { sky, sun } = solo();
    expect(sun.gfxId).toBe(SUN);
    sky.update(0.5); // the first frame carries the tick (resetTickTimers), at phase 0.1595: before the window
    expect(sky.currentTimeOfDay).toBeLessThan(0.16);
    expect(sun.shown).toBe(false);
    expect(sun.rotZ).toBe(0); // outside the window the angle is not applied yet
    sky.update(1); // no tick (1 s of 30): the live phase 0.1605 is inside the window
    expect(sky.currentTimeOfDay).toBeGreaterThan(0.16);
    expect(sky.timelineTimeOfDay).toBeLessThan(0.16); // the tick phase did not move
    expect(sun.shown).toBe(false);                    // the window is the tick's...
    expect(sun.rotZ).not.toBe(0);                     // ...the angle is the live phase's: -23 + 226 * (0.1605 - 0.16) / 0.78 degrees
    expect(sun.rotZ).toBeCloseTo((-23 + 226 * (sky.currentTimeOfDay - 0.16) / 0.78) * Math.PI / 180, 6);
    sky.update(31); // past the next tick
    expect(sun.shown).toBe(true);
  });

  it('end of retail (every frame): the same frames show the sun as soon as the live phase enters its window', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const rec = createSkyDiscRecord();
    const sky = new SkyboxRenderer(SKY_DESC, { dayLength: 1000 } as never, undefined, rec);
    sky.initSkyObjects(stubModels());
    sky.updateTimeOfDay(0.159);
    sky.resetTickTimers();
    sky.update(0.5);
    expect(rec.discs[0].shown).toBe(false);
    sky.update(1);
    expect(sky.currentTimeOfDay).toBeGreaterThan(0.16);
    expect(rec.discs[0].shown).toBe(true);
  });
});

describe('sky discs: the env main.ts builds hands the readers the renderer\'s record', () => {
  it('createGfxWorldEnv({ skybox }).skyDiscs() is the SkyboxRenderer\'s own record, not the empty fallback (the source field is optional, so a lost getter would read as "no discs")', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const rec = createSkyDiscRecord();
    const sky = buildSky(rec);
    const env = createGfxWorldEnv({ skybox: sky as never, setupModels: { loadSetupModel: () => null }, serverObjects: () => null, playerRoot: () => null, equipment: () => null });
    expect(env.skyDiscs()).toBe(sky.discs);
    expect(env.skyDiscs()).toBe(rec);
    expect(env.skyDiscs()).not.toBe(NULL_ENV.skyDiscs());
    expect(env.skyDiscs().discs.length).toBe(3);
  });
});

describe('sky discs: positions, windows and the sun aim equal the old three path at fixed times of day', () => {
  for (const row of G.rows) {
    it(`viewer ${row.v.join(' ')} at t=${row.tod}: each disc's direction, shown flag and turn, and the aim, as the three meshes gave them`, () => {
      setEdition({ edition: 'dreamweave', features: { automation: false } });
      const rec = createSkyDiscRecord();
      const sky = buildSky(rec);
      sky.updateTimeOfDay(row.tod);
      sky.updateSkyObjectPositions(vec3(row.v[0], row.v[1], row.v[2]));
      const out = new Float64Array(3);
      for (const g of row.discs) {
        const d = rec.discs.find((x) => x.gfxId === g.gfx)!;
        expect([g.gfx, d.shown]).toEqual([g.gfx, g.shown]);
        if (!g.shown) continue; // a hidden disc's turn and place are stale in the old pivot and nothing reads them
        expect(Math.abs(d.rotZ - g.rotZ)).toBeLessThan(1e-12);
        near([d.posX, d.posY, d.posZ], g.pivotPos, 1e-9);
        expect(skyDiscDirection(d, out)).toBe(g.dir !== null);
        if (g.dir) near(out, g.dir, 1e-9);
      }
      for (const a of row.aims) {
        const retail = dirAt(a.retail[0], a.retail[1]);
        const aimed = vec3(0, 0, 0);
        const w = sunAimFor({ env: { ...NULL_ENV, skyDiscs: () => rec, timeOfDay: () => row.tod } } as never, retail, aimed);
        expect(Math.abs(w - a.w)).toBeLessThan(1e-12);
        if (a.aimed) near([aimed.x, aimed.y, aimed.z], a.aimed, 1e-9);
        // The hook: the light record is aimed around the world draw and put back exactly.
        const light = createSkyLightsRecord();
        setSunDir(light, retail.x, retail.y, retail.z);
        const hook = new SunAimHook({ aimed: (ctx) => { const o = vec3(0, 0, 0); const ww = sunAimFor(ctx, retail, o); return ww > 0 ? blendAim(retail, o, ww, o) : null; } });
        const ctx = { env: { ...NULL_ENV, sun: () => light, skyDiscs: () => rec, timeOfDay: () => row.tod } } as never;
        const beforeDir = Array.from(light.sunDir);
        near(beforeDir, a.hook.before, 1e-12);
        hook.before(ctx);
        near(Array.from(light.sunDir), a.hook.during, 1e-9);
        hook.after();
        near(Array.from(light.sunDir), a.hook.after, 1e-12);
        expect(Array.from(light.sunDir)).toEqual(beforeDir); // put back exactly
      }
    });
  }

  it('the viewer-relative placement does not depend on where the viewer stands: only on its height above the sky object origin', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const rec = createSkyDiscRecord();
    const sky = buildSky(rec);
    sky.updateTimeOfDay(0.4);
    const out = new Float64Array(3), out2 = new Float64Array(3);
    sky.updateSkyObjectPositions(vec3(500, 40, 900));
    skyDiscDirection(findSkyDisc(rec, 'sun')!, out);
    sky.updateSkyObjectPositions(vec3(30000, 40, 61000));
    skyDiscDirection(findSkyDisc(rec, 'sun')!, out2);
    near(out, out2, 1e-12); // the follow rule: the set sits under the viewer horizontally
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('sky discs: ModelRenderer.skyDisc on the real portal.dat equals the old path\'s disc meshes', () => {
  it('each disc\'s centre, surface and source image are the ones the old three mesh (and its map) had', () => {
    const portal = openDat(DAT_PATHS.portal);
    const mr = new ModelRenderer(portal, new MaterialFactory(portal, new TextureManager(portal)));
    const want = [[SUN, 'sun' as const, G.targets.sun[0]], ...G.targets.moons.map((m) => [m.gfx, 'moon' as const, m] as const)] as const;
    for (const [gfx, kind, t] of want) {
      const d = mr.skyDisc(gfx, kind)!;
      expect([gfx, d.surfaceId]).toEqual([gfx, t.surfaceId]);
      near(d.centre, t.centre, 1e-9);
      expect([gfx, d.image!.width, d.image!.height, fnv1a(d.image!.data)]).toEqual([gfx, ...t.image]);
    }
  });
});
