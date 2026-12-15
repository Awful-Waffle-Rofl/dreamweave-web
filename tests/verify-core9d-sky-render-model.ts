/**
 * CORE.9.d — sky render model matches retail GameSky.
 *
 * Ground truth (EoL portal.dat region 0x13000000, Sunny group; decompiled
 * client GameSky::MakeObject/Draw/UseTime @ 00506ee0/005075b0, material
 * setup ~399334-399357 with luminosity*0.01 at ~253762-253765):
 *  - obj[0] 0x10015ee is a 6-faced sky BOX with transparent=-1 (always
 *    visible) and a luminosity column that IS the day/night transition
 *    (lum=11 at night → 100 at midday, rotate=270). Retail draws it
 *    OPAQUE, unlit, Emissive = luminosity/100 — it is the sky itself.
 *  - obj[1] 0x10015ef is the star dome: transparent=0 at night (opaque
 *    stars) → 100 by day (invisible), luminosity=0 throughout (no
 *    emissive scaling — the texture draws as-is).
 *  - Every sky object is created and drawn in DAT index order
 *    (before_sky_cell); nothing is skipped as a "static dome".
 *
 * The pre-CORE.9.d model drew the sky box additive with INVERTED
 * luminosity (1-lum) over a procedural gradient — producing the Sunny
 * face-seam "V-lines" (additive overlap at face boundaries) and a
 * day-bright night sky (lum=11 at 1AM → 89% of the day sky added) — and
 * skipped the star dome entirely, so stars never rendered.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { createSkyGradientRecord, type SkyGradientRecord } from '@ac/world-geom/records/skyGradient.js';
import { SkyObjectsFrame } from '@ac/world-geom/skyFrame.js';
import { readDome } from '../packages/renderer/src/dreamweave/gfx/sky/dome.js';
import { SkyboxRenderer } from '../packages/renderer/src/effects/SkyboxRenderer.js';

/** Replace-table row (SkyObjectReplace). */
function rep(objectIndex: number, transparent: number, luminosity: number, rotate = 0) {
  return { objectIndex, gfxObjId: 0, rotate, transparent, luminosity, maxBright: luminosity };
}

function timeEntry(begin: number, skyObjReplace: ReturnType<typeof rep>[] = []) {
  return {
    begin, dirBright: 1, dirHeading: 0, dirPitch: 45, dirColor: 0xffffffff,
    ambBright: 0.5, ambColor: 0xffffffff, minWorldFog: 0, maxWorldFog: 1000,
    worldFogColor: 0xffffffff, worldFog: 0, skyObjReplace,
  };
}

function skyObject(over: Partial<Record<string, number>> = {}) {
  return {
    beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0,
    texVelocityX: 0, texVelocityY: 0,
    defaultGFXObjectId: 0x010015ee, defaultPESObjectId: 0,
    properties: 0,
    ...over,
  };
}

/**
 * Synthetic Sunny group mirroring the real DAT shape: sky box (idx 0,
 * tr=-1, lum 11 night / 100 day, rot=270) + star dome (idx 1, tr 0
 * night / 100 day, lum=0). Night at t=0, day at t=0.5.
 */
const SUNNY = {
  chanceOfOccur: 5, dayName: 'Sunny',
  skyObjects: [
    skyObject({ defaultGFXObjectId: 0x010015ee }),
    skyObject({ defaultGFXObjectId: 0x010015ef }),
  ],
  skyTime: [
    timeEntry(0, [rep(0, -1, 11, 270), rep(1, 0, 0)]),
    timeEntry(0.5, [rep(0, -1, 100, 270), rep(1, 100, 0)]),
  ],
};
function makeSunnySky(gradient?: SkyGradientRecord): SkyboxRenderer {
  const desc = { tickSize: 30, lightTickSize: 30, dayGroups: [SUNNY] } as never;
  const sky = new SkyboxRenderer(desc, { dayLength: 10 } as never, gradient);
  sky.initSkyObjects(stubModelRenderer());
  return sky;
}

/** The frame evaluator over a day group (world-geom's SkyObjectsFrame: the retail replace columns, emissive and static rotation acgl2 draws with) at day phase `t`. */
function frameAt(group: { skyObjects: unknown[]; skyTime: unknown[] }, t: number): SkyObjectsFrame {
  const f = new SkyObjectsFrame(group.skyObjects as never, group.skyTime as never);
  f.update(t, { weatherEnabled: true, playerOutside: true, fogOverrideActive: false });
  return f;
}

/** Minimal ModelRenderer stub: every GfxObj id resolves to one textured mesh. */
function stubModelRenderer() {
  return {
    createMesh: () => {
      const g = new THREE.Group();
      g.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshStandardMaterial()));
      return g;
    },
    // the base sky box and the star dome are record layers (C4-sk layer 3), not meshes: the surfaces they would draw
    skyLayer: () => [{ surfaceId: 0x08000001, mapped: true, additive: false }],
  } as never;
}

describe('CORE.9.d — base sky box (transparent=-1) drawn as THE sky', () => {
  it('is the record\'s base layer (acgl2 draws it opaque, unlit by blend, never additive), not a three pivot', () => {
    const sky = makeSunnySky();
    expect(sky.skyPivots).toEqual([]);
    expect(sky.layers.layers.map((l) => [l.index, l.gfxId, l.base, l.dome, l.cloud])).toEqual([[0, 0x010015ee, true, false, false], [1, 0x010015ef, false, true, false]]);
    sky.updateTimeOfDay(0.0);
    expect(sky.layers.layers[0].opacity).toBe(1); // the base never takes a translucency: opaque
  });

  it('brightness = luminosity/100 (NOT inverted): dark at night, full by day', () => {
    // VISUAL.night-sky-vs-retail - the luminosity is the D3D material Emissive (GameSky::UseTime -> CMaterial::SetLuminositySimple), summed with the world ambient + sun by acgl2's lit
    // sky shader, not a colour multiplier; the evaluator acgl2 draws with (the frame) carries it.
    const night = frameAt(SUNNY, 0.0); // night: DAT lum=11
    expect(night.emissiveOf(0, 0)).toBeCloseTo(0.11, 2);
    // the old inverted model would have given 1-0.11=0.89 here
    expect(night.emissiveOf(0, 0)).toBeLessThan(0.2);
    const day = frameAt(SUNNY, 0.5); // day: DAT lum=100
    expect(day.emissiveOf(0, 0)).toBeCloseTo(1.0, 2);
  });

  it('stays visible at every hour (transparent=-1 = always visible)', () => {
    const sky = makeSunnySky();
    for (const t of [0.0, 0.05, 0.18, 0.25, 0.5, 0.75, 0.9, 0.99]) {
      sky.updateTimeOfDay(t);
      expect(sky.layers.layers[0].shown).toBe(true);
    }
  });

  it('applies the DAT static rotation (rotate=270 about the vertical axis)', () => {
    expect(frameAt(SUNNY, 0.0).rotY[0]).toBeCloseTo(270 * Math.PI / 180, 5);
  });

  it('rotate is the PREVIOUS keyframe\'s heading, never interpolated (SkyDesc::GetSky @ 00501ec0)', () => {
    const turning = {
      chanceOfOccur: 5, dayName: 'Turning',
      skyObjects: [skyObject({ defaultGFXObjectId: 0x010015ee })],
      skyTime: [
        timeEntry(0, [rep(0, -1, 50, 90)]),
        timeEntry(0.5, [rep(0, -1, 50, 270)]),
      ],
    };
    expect(frameAt(turning, 0.25).rotY[0]).toBeCloseTo(90 * Math.PI / 180, 5); // halfway between the keyframes: a lerp would give 180
    expect(frameAt(turning, 0.75).rotY[0]).toBeCloseTo(270 * Math.PI / 180, 5);
  });
});

describe('CORE.9.d — star dome overlay (previously never rendered)', () => {
  it('is created (not skipped as a static dome): the record\'s dome layer', () => {
    const sky = makeSunnySky();
    expect(sky.layers.layers.length).toBe(2);
    expect(sky.layers.layers[1]).toMatchObject({ index: 1, gfxId: 0x010015ef, dome: true, base: false });
  });

  it('opacity from the transparent column: opaque at night, invisible by day', () => {
    const sky = makeSunnySky();
    const dome = sky.layers.layers[1];
    sky.updateTimeOfDay(0.0); // night: tr=0 -> opaque stars
    expect(dome.opacity).toBeCloseTo(1.0, 2);
    expect(dome.shown).toBe(true);
    sky.updateTimeOfDay(0.5); // day: tr=100 -> invisible
    expect(dome.opacity).toBeCloseTo(0.0, 2);
    expect(dome.shown).toBe(false);
  });

  it('lum=0 draws the texture as-is (no emissive scaling to black)', () => {
    // the cloud formula (opacity * max(0.1, lum)) would give 0.1 here - near-black stars. VISUAL.night-sky-vs-retail: the texel stays white and retail LIGHTS it (Emissive 0 + the
    // world ambient + the sun), which is what dims the night stars to the ambient's purple. emissiveOf is the Surface's own (0 here) when no luminosity was set.
    expect(frameAt(SUNNY, 0.0).emissiveOf(1, 0)).toBe(0);
  });
});

describe('C4-gd — the gradient record SkyboxRenderer writes (what acgl2 draws the gradient from)', () => {
  it('centres the sphere exactly on the camera (unlike the sky set, which is offset); the no-DAT fallback sky carries its two colours, and they follow the clock', () => {
    const day = createSkyGradientRecord();
    const sky = makeSunnySky(day);
    const cam = new THREE.Vector3(1000, 50, 2000);
    sky.updateSkyObjectPositions(cam);
    expect([day.x, day.y, day.z]).toEqual([1000, 50, 2000]);
    // the no-DAT fallback sky writes the record too, and its colours follow the clock (noon against midnight)
    const noon = createSkyGradientRecord(), midnight = createSkyGradientRecord();
    const noonSky = new SkyboxRenderer(null, null, noon), midnightSky = new SkyboxRenderer(null, null, midnight);
    noonSky.updateTimeOfDay(0.5);
    midnightSky.updateTimeOfDay(0.0);
    expect(Array.from(noon.top)).toEqual([noonSky.skyColor.r, noonSky.skyColor.g, noonSky.skyColor.b]);
    expect(Array.from(midnight.bottom)).toEqual([midnightSky.horizonColor.r, midnightSky.horizonColor.g, midnightSky.horizonColor.b]);
    expect(Array.from(midnight.top)).not.toEqual(Array.from(noon.top));
    expect(Array.from(midnight.bottom)).not.toEqual(Array.from(noon.bottom));
  });

  it('is off in a sealed interior and on again after', () => {
    const rec = createSkyGradientRecord();
    const sky = makeSunnySky(rec);
    sky.setSealedInterior(true);
    expect(rec.on).toBe(false);
    sky.setSealedInterior(false);
    expect(rec.on).toBe(true);
  });
});

describe('CORE.9.d — eye-plane epsilon offset (SwiftShader w=0 degeneracy)', () => {
  it('sky object group follows the camera at a small fixed offset, never dead-center', () => {
    // A perfectly camera-centered sky box puts horizon-ring vertices at
    // clip w=0 for 45°-multiple yaws; SwiftShader then rasterizes the face
    // as a uniform clamp-corner slab. The offset keeps w off exact zero.
    const sky = makeSunnySky();
    const cam = new THREE.Vector3(1000, 50, 2000);
    sky.updateSkyObjectPositions(cam);
    const p = sky.skyObjectsGroup!.position;
    expect(p.x).not.toBe(cam.x);
    expect(p.z).not.toBe(cam.z);
    // and x+z offsets must not cancel along the 45° diagonals
    expect(Math.abs((p.x - cam.x) + (p.z - cam.z))).toBeGreaterThan(0.1);
    expect(Math.abs((p.x - cam.x) - (p.z - cam.z))).toBeGreaterThan(0.1);
    // but stays visually negligible relative to the 189-unit box
    expect(p.distanceTo(cam)).toBeLessThan(3);
  });
});

describe('CORE.9.d — before-sky draw order (retail before_sky_cell)', () => {
  it('draws in DAT index order behind the world', () => {
    const sky = makeSunnySky();
    const [box, stars] = sky.layers.layers;
    expect(box.index).toBeLessThan(stars.index); // DAT index order: the draw order is -50 + index
    expect(readDome(sky.layers)!.renderOrder).toBe(-50 + stars.index);
    expect(readDome(sky.layers)!.renderOrder).toBeLessThan(0);
  });
});
