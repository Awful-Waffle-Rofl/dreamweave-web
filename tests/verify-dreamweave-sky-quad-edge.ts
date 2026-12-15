/**
 * BUG.moon-halo-square - DreamWeave fades an arc sky quad's texture to black at its edge
 * (packages/renderer/src/dreamweave/world/skyQuadEdge.ts).
 *
 * Every arc sky object draws additively, so a texture whose border is not black draws its quad as a square. Moon B's
 * halo (texture 0x06003899, 128 x 128, alpha 255 everywhere) has edge texels up to (13, 8, 1): a faint square around
 * the moon at night. These tests read the map the sky material is actually built with, using a synthetic radial glow
 * of the same shape (no dat bytes are committed): bright at the centre, non-black at the edge midpoints.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { SkyboxRenderer } from '../packages/renderer/src/effects/SkyboxRenderer.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import {
  EDGE_BLACK_MAX, EDGE_FADE_INNER, additiveSkyQuadMap, borderMaxVisible, edgeWindow, fadeToEdge,
} from '../packages/renderer/src/dreamweave/world/skyQuadEdge.js';

afterEach(() => { resetEdition(); });

const DW = () => setEdition({ edition: 'dreamweave', features: { automation: false } });

const N = 32;

/**
 * A radial glow like the halo, alpha 255: 255 at the centre, falling linearly to `edge` at radius `reach` (a fraction of
 * the half-width) and on to 0. glow(12) leaves the edge midpoints non-black, as the halo does; glow(0, 0.85) ends black.
 */
function glow(edge: number, reach = 1): Uint8Array {
  const d = new Uint8Array(N * N * 4);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const r = Math.hypot(x + 0.5 - N / 2, y + 0.5 - N / 2) / (N / 2) / reach;
      const v = Math.max(0, Math.round(255 - (255 - edge) * r));
      d.set([v, v, Math.round(v / 2), 255], (y * N + x) * 4);
    }
  }
  return d;
}

const tex = (data: Uint8Array): THREE.DataTexture => {
  const t = new THREE.DataTexture(data, N, N, THREE.RGBAFormat);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
};

function skyWith(map: THREE.Texture, arc: boolean): THREE.MeshLambertMaterial {
  const sky = new SkyboxRenderer({
    tickSize: 30, lightTickSize: 30,
    dayGroups: [{
      chanceOfOccur: 5, dayName: 'Test',
      skyObjects: [{
        beginTime: 0, endTime: 0.3, beginAngle: arc ? 0 : 0, endAngle: arc ? 180 : 0, texVelocityX: 0, texVelocityY: 0,
        defaultGFXObjectId: 0x01001f70, defaultPESObjectId: 0, properties: 0, // an arc object that is not a disc (the sun and the moons have no three mesh since C4-sk)
      }],
      skyTime: [0, 0.5].map((begin) => ({
        begin, dirBright: 0.25, dirHeading: 90, dirPitch: 0.9, dirColor: 0xffdcdcdc,
        ambBright: 0.4, ambColor: 0xffc864ff, minWorldFog: 0, maxWorldFog: 400,
        worldFogColor: 0xff171728, worldFog: 1, skyObjReplace: [],
      })),
    }],
  } as never);
  sky.initSkyObjects({
    createMesh: () => new THREE.Group().add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshLambertMaterial({
      map, blending: THREE.CustomBlending, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneFactor,
    }))),
    skyLayer: () => [{ surfaceId: 0x08000001, mapped: true, additive: true }],
    getSurface: () => null,
  } as never);
  const entries = (sky as unknown as { skyObjectEntries: Array<{ litMaterials: Array<{ material: THREE.MeshLambertMaterial }> }> }).skyObjectEntries;
  if (!arc) { expect(entries.length).toBe(0); return null as never; } // a non-arc object is the static overlay: a record layer since C4-sk layer 3, no mesh to fade
  expect(entries.length).toBe(1);
  return entries[0].litMaterials[0].material;
}

const texelOf = (t: THREE.Texture, x: number, y: number): number[] => {
  const d = (t.image as { data: Uint8Array }).data;
  return Array.from(d.subarray((y * N + x) * 4, (y * N + x) * 4 + 4));
};

describe('sky quad edge fade (pure)', () => {
  it('reads the brightest visible border channel', () => {
    expect(borderMaxVisible({ data: glow(12), width: N, height: N })).toBeGreaterThan(EDGE_BLACK_MAX);
    expect(borderMaxVisible({ data: glow(0, 0.85), width: N, height: N })).toBeLessThanOrEqual(EDGE_BLACK_MAX);
  });

  it('ignores border texels with alpha 0', () => {
    const d = glow(12);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) if (x === 0 || y === 0 || x === N - 1 || y === N - 1) d[(y * N + x) * 4 + 3] = 0;
    expect(borderMaxVisible({ data: d, width: N, height: N })).toBe(0);
  });

  it('is 1 inside the inner radius and 0 at the inscribed circle and the corners', () => {
    expect(edgeWindow(N / 2, N / 2, N, N)).toBe(1);
    expect(edgeWindow(N / 2, N / 2 + Math.floor((EDGE_FADE_INNER * N) / 2) - 1, N, N)).toBe(1);
    expect(edgeWindow(0, N / 2, N, N)).toBeLessThan(0.05);
    expect(edgeWindow(0, 0, N, N)).toBe(0);
  });

  it('fades every border texel to black and keeps the centre and alpha', () => {
    const src = glow(12);
    const out = fadeToEdge({ data: src, width: N, height: N });
    expect(borderMaxVisible({ data: out, width: N, height: N })).toBeLessThanOrEqual(1);
    const c = (N / 2 * N + N / 2) * 4;
    expect(Array.from(out.subarray(c, c + 4))).toEqual(Array.from(src.subarray(c, c + 4)));
    for (let i = 3; i < out.length; i += 4) expect(out[i]).toBe(255);
  });
});

describe('sky quad edge fade (what the sky material draws)', () => {
  it('DreamWeave: an arc quad with a bright border draws a faded copy, the source left untouched', () => {
    DW();
    const src = tex(glow(12));
    const before = Uint8Array.from(src.image.data as Uint8Array);
    const version = src.source.version;
    const m = skyWith(src, true);
    expect(src.source.version).toBe(version);
    expect(m.map!.source).not.toBe(src.source);
    expect(m.map).not.toBe(src);
    expect(borderMaxVisible(m.map!.image as never)).toBeLessThanOrEqual(1);
    expect(texelOf(m.map!, N / 2, N / 2)).toEqual(texelOf(src, N / 2, N / 2));
    expect(m.map!.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(Array.from(src.image.data as Uint8Array)).toEqual(Array.from(before));
  });

  it('DreamWeave: one faded copy per source texture across sky rebuilds', () => {
    DW();
    const src = tex(glow(12));
    expect(skyWith(src, true).map).toBe(skyWith(src, true).map);
  });

  it('DreamWeave: a border that is already black keeps its own texture', () => {
    DW();
    const src = tex(glow(0, 0.85));
    expect(skyWith(src, true).map).toBe(src);
  });

  it('DreamWeave: a non-arc layer is not faded: it has no three mesh at all (a record layer)', () => {
    DW();
    const src = tex(glow(12));
    expect(skyWith(src, false) as unknown).toBeNull();
    expect((src as THREE.Texture & { image: { data: Uint8Array } }).image.data).toEqual(glow(12)); // the source texture is untouched
  });

  it('DreamWeave: disposing the source disposes its faded copy', () => {
    DW();
    const src = tex(glow(12));
    const copy = skyWith(src, true).map!;
    let disposed = 0;
    copy.addEventListener('dispose', () => { disposed++; });
    src.dispose();
    expect(disposed).toBe(1);
  });

  it('upstream edition: the arc quad keeps its own texture', () => {
    const src = tex(glow(12));
    expect(skyWith(src, true).map).toBe(src);
  });

  it('the helper refuses non-RGBA8 data', () => {
    const t = new THREE.DataTexture(new Float32Array(N * N * 4), N, N, THREE.RGBAFormat, THREE.FloatType);
    expect(additiveSkyQuadMap(t)).toBe(t);
  });
});
