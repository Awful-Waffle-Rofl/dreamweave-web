/**
 * perf/draw-merge (candidate 2): the terrain overlay texture-array merge.
 *
 * Drives the real OverlayMergePool with hand-built buckets (real DataTextures, real Lambert materials) and the real three.js renderer on
 * the stub GL, and asserts what the runtime receives: how many meshes draw, which arrays and layers their vertices carry, the bytes in the
 * arrays, the renderOrder stacking, the GLSL three.js hands to the driver, and that the switch off puts every bucket back to its own mesh.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import { OverlayMergePool, overlayRenderOrder, type PooledOverlayBucket } from '@ac/renderer/terrain/OverlayMergePool.js';
import {
  OV_ALPHA_ARRAY_UNIFORM, OV_LAYER_ATTRIBUTE, OV_LAYER_VARYING, OV_MAP_ARRAY_UNIFORM, patchOverlayFragment, patchOverlayVertex,
  overlayArrayMaxLayers, overlayArrayWork, setOverlayArrayMaxLayers, textureClassSignature, type OverlayArraySource,
} from '@ac/renderer/terrain/OverlayArrayMerge.js';
import {
  overlayArrayOn, applyOverlayArray, overlayArrayCluster, OVERLAY_ARRAY_CLUSTER_DEFAULT, OVERLAY_ARRAY_DREAMWEAVE_DEFAULT,
} from '@ac/renderer/dreamweave/perf/overlayArray.js';
import { textureSamplerPrefs } from '@ac/renderer/models/TextureSamplerPrefs.js';
import { applyRetailLighting } from '@ac/renderer/models/RetailLighting.js';
import { setEdition, resetEdition } from '@ac/renderer/dreamweave/edition.js';
import { isWaterTerrainType, overlayArraySource } from '@ac/renderer/terrain/TerrainRenderer.js';
import { createStubRenderer } from './_harness/stubGl.js';

/** A size x size RGBA DataTexture whose bytes are `fill` + position, so a layer copy is checkable byte by byte. */
function tex(size: number, fill: number, opts: { alpha?: boolean; repeat?: number } = {}): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < data.length; i++) data[i] = (fill + i) & 255;
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  if (opts.alpha) {
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    t.generateMipmaps = false;
    t.channel = 0;
  } else {
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.generateMipmaps = true;
    t.colorSpace = THREE.SRGBColorSpace;
    t.channel = 1;
    t.repeat.set(opts.repeat ?? 2, opts.repeat ?? 2);
  }
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

function overlayMaterial(map: THREE.DataTexture, alpha: THREE.DataTexture, o: { offset?: number } = {}): THREE.MeshLambertMaterial {
  const m = applyRetailLighting(new THREE.MeshLambertMaterial({
    map, alphaMap: alpha, transparent: true, depthWrite: false, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: o.offset ?? -2, polygonOffsetUnits: o.offset ?? -2,
  }), 'landscape');
  m.userData.sharedOverlayMaterial = true;
  return m;
}

/** One bucket of `quads` unit quads at x offset `x0`, lying on y = 0 (4 verts, 6 indices per quad, like appendOverlayQuad). */
function bucket(opts: {
  rank: number; name?: string; map: THREE.DataTexture; alpha: THREE.DataTexture; quads?: number; x0?: number;
  terrainType?: number; coarse?: boolean; road?: boolean; noArray?: boolean; offset?: number;
}): PooledOverlayBucket {
  const quads = opts.quads ?? 1;
  const verts: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let q = 0; q < quads; q++) {
    const x = (opts.x0 ?? 0) + q * 24;
    verts.push(x, 0, 0, x + 24, 0, 0, x, 0, 24, x + 24, 0, 24);
    uvs.push(0, 1, 1, 1, 0, 0, 1, 0);
    const b = q * 4;
    indices.push(b, b + 2, b + 1, b + 1, b + 2, b + 3);
  }
  const material = overlayMaterial(opts.map, opts.alpha, { offset: opts.offset });
  const array: OverlayArraySource | undefined = opts.noArray ? undefined : {
    map: opts.map, alpha: opts.alpha,
    hook: opts.road ? null : { terrainType: opts.terrainType ?? 1, role: 'blend', coarse: opts.coarse ?? false },
  };
  return { verts, uvs, indices, quadCount: quads, material, layer: opts.rank, rank: opts.rank, name: opts.name ?? 'blendmerge', array };
}

/** The pool's renderer-visible meshes in three's transparent order (renderOrder ascending). */
const byOrder = (pool: OverlayMergePool): THREE.Mesh[] => [...pool.meshes].sort((a, b) => a.renderOrder - b.renderOrder);

const uniformOf = (mat: THREE.Material, name: string): { value: THREE.DataArrayTexture } => {
  const shader = { uniforms: {} as Record<string, { value: unknown }>, vertexShader: THREE.ShaderLib.lambert.vertexShader, fragmentShader: THREE.ShaderLib.lambert.fragmentShader };
  mat.onBeforeCompile(shader as never, undefined as never);
  return shader.uniforms[name] as { value: THREE.DataArrayTexture };
};

afterEach(() => { textureSamplerPrefs.set({ textureFiltering: 1 }); resetEdition(); });

describe('overlay texture-array merge: grouping', () => {
  it('folds every array-eligible bucket of one rank and texture class into ONE mesh, and keeps the ranks apart', () => {
    const scene = new THREE.Scene();
    const pool = new OverlayMergePool(scene);
    pool.setArrayMerge(true);
    const alphaA = tex(8, 10, { alpha: true }), alphaB = tex(8, 20, { alpha: true });
    const mapA = tex(8, 30), mapB = tex(8, 40), mapC = tex(8, 50);
    const buckets = new Map<string, PooledOverlayBucket>([
      ['b|0|1|A', bucket({ rank: 0, map: mapA, alpha: alphaA, x0: 0 })],
      ['b|0|2|A', bucket({ rank: 0, map: mapB, alpha: alphaA, x0: 100 })],
      ['b|0|3|B', bucket({ rank: 0, map: mapC, alpha: alphaB, x0: 200 })],
      ['b|1|2|B', bucket({ rank: 1, map: mapB, alpha: alphaB, x0: 300 })],
    ]);
    pool.addBlock(1, buckets);
    pool.flush();
    const meshes = byOrder(pool);
    expect(meshes.length).toBe(2); // rank 0 (three buckets) and rank 1 (one), not four
    expect(meshes[0].renderOrder).toBe(overlayRenderOrder(0));
    expect(meshes[1].renderOrder).toBe(overlayRenderOrder(1));
    expect(meshes[0].geometry.getAttribute('position').count).toBe(12);
    expect(meshes[1].geometry.getAttribute('position').count).toBe(4);
    // Each mesh draws ONE material, and the per-bucket meshes are gone.
    expect(new Set(pool.meshes.map((m) => m.material)).size).toBe(2);
    expect(scene.children.length).toBe(2);
  });

  it('every vertex carries the (map layer, alpha layer) of ITS bucket, and the array holds the member textures byte for byte', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setArrayMerge(true);
    const alphaA = tex(8, 10, { alpha: true }), alphaB = tex(8, 20, { alpha: true });
    const mapA = tex(8, 30), mapB = tex(8, 40);
    pool.addBlock(1, new Map([
      ['k1', bucket({ rank: 0, map: mapA, alpha: alphaA, x0: 0, quads: 2 })],
      ['k2', bucket({ rank: 0, map: mapB, alpha: alphaB, x0: 100, quads: 1 })],
    ]));
    pool.flush();
    const [mesh] = pool.meshes;
    const layers = mesh.geometry.getAttribute(OV_LAYER_ATTRIBUTE) as THREE.BufferAttribute;
    expect(layers.itemSize).toBe(2);
    const pairs = Array.from({ length: layers.count }, (_, i) => [layers.getX(i), layers.getY(i)]);
    // Bucket k1 (8 vertices) first, then k2 (4): the layers of the two maps and two alpha maps differ.
    expect(pairs.slice(0, 8).every((p) => p[0] === pairs[0][0] && p[1] === pairs[0][1])).toBe(true);
    expect(pairs.slice(8).every((p) => p[0] === pairs[8][0] && p[1] === pairs[8][1])).toBe(true);
    expect(pairs[0][0]).not.toBe(pairs[8][0]);
    expect(pairs[0][1]).not.toBe(pairs[8][1]);
    const mapArr = uniformOf(mesh.material as THREE.Material, OV_MAP_ARRAY_UNIFORM).value;
    const alphaArr = uniformOf(mesh.material as THREE.Material, OV_ALPHA_ARRAY_UNIFORM).value;
    expect(mapArr.isDataArrayTexture).toBe(true);
    expect(mapArr.image.depth).toBe(2);
    expect(alphaArr.image.depth).toBe(2);
    const bytes = 8 * 8 * 4;
    const layerBytes = (arr: THREE.DataArrayTexture, l: number) => Array.from((arr.image.data as Uint8Array).subarray(l * bytes, (l + 1) * bytes));
    expect(layerBytes(mapArr, pairs[0][0])).toEqual(Array.from(mapA.image.data as Uint8Array));
    expect(layerBytes(mapArr, pairs[8][0])).toEqual(Array.from(mapB.image.data as Uint8Array));
    expect(layerBytes(alphaArr, pairs[0][1])).toEqual(Array.from(alphaA.image.data as Uint8Array));
    expect(layerBytes(alphaArr, pairs[8][1])).toEqual(Array.from(alphaB.image.data as Uint8Array));
    // The arrays copy the members' sampler state.
    expect(mapArr.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(mapArr.generateMipmaps).toBe(true);
    expect(mapArr.wrapS).toBe(THREE.RepeatWrapping);
    expect(alphaArr.generateMipmaps).toBe(false);
    expect(alphaArr.wrapS).toBe(THREE.ClampToEdgeWrapping);
  });

  it('merged geometry is exactly the concatenation of the bucket geometries (positions, uvs, indices)', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setArrayMerge(true);
    const alpha = tex(8, 1, { alpha: true });
    const b1 = bucket({ rank: 0, map: tex(8, 2), alpha, x0: 0, quads: 2 });
    const b2 = bucket({ rank: 0, map: tex(8, 3), alpha, x0: 100, quads: 1 });
    pool.addBlock(1, new Map([['k1', b1], ['k2', b2]]));
    pool.flush();
    const g = pool.meshes[0].geometry;
    expect(Array.from(g.getAttribute('position').array)).toEqual([...b1.verts, ...b2.verts]);
    expect(Array.from(g.getAttribute('uv').array)).toEqual([...b1.uvs, ...b2.uvs]);
    expect(Array.from(g.getIndex()!.array)).toEqual([...b1.indices, ...b2.indices.map((i) => i + 8)]);
  });

  it('keeps water-type and no-array buckets as their own meshes, in the same rank', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setArrayMerge(true);
    const alpha = tex(8, 1, { alpha: true });
    pool.addBlock(1, new Map([
      ['land1', bucket({ rank: 0, map: tex(8, 2), alpha })],
      ['land2', bucket({ rank: 0, map: tex(8, 3), alpha, x0: 50 })],
      ['water', bucket({ rank: 0, map: tex(8, 4), alpha, x0: 100, noArray: true })],
    ]));
    pool.flush();
    expect(pool.meshes.length).toBe(2); // one group for the two land buckets, one for the water bucket
    expect(Object.values(pool.groupMembership()).flat().sort()).toEqual(['land1', 'land2']);
    expect(Object.keys(pool.membership()).sort()).toEqual(['land1', 'land2', 'water']);
  });

  it('textures of different class (size, repeat) never share an array, and a road (hook null) is its own group', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setArrayMerge(true);
    const alpha8 = tex(8, 1, { alpha: true }), alpha4 = tex(4, 2, { alpha: true });
    pool.addBlock(1, new Map([
      ['fine', bucket({ rank: 0, map: tex(8, 2), alpha: alpha8 })],
      ['coarse', bucket({ rank: 0, map: tex(4, 3, { repeat: 1 }), alpha: alpha4, x0: 50, coarse: true })],
      ['road', bucket({ rank: 0, map: tex(8, 4), alpha: alpha8, x0: 100, road: true, offset: -1 })],
    ]));
    pool.flush();
    expect(pool.meshes.length).toBe(3);
    expect(textureClassSignature(tex(8, 1))).not.toBe(textureClassSignature(tex(8, 1, { repeat: 1 })));
    expect(textureClassSignature(tex(8, 1))).toBe(textureClassSignature(tex(8, 99)));
  });

  it('a group draws the template material parameters (transparent, depthWrite off, polygon offset, double side)', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setArrayMerge(true);
    pool.addBlock(1, new Map([['k', bucket({ rank: 0, map: tex(8, 2), alpha: tex(8, 1, { alpha: true }), offset: -2 })]]));
    pool.flush();
    const m = pool.meshes[0].material as THREE.MeshLambertMaterial;
    expect(m.transparent).toBe(true);
    expect(m.depthWrite).toBe(false);
    expect(m.side).toBe(THREE.DoubleSide);
    expect(m.polygonOffset).toBe(true);
    expect([m.polygonOffsetFactor, m.polygonOffsetUnits]).toEqual([-2, -2]);
    expect(m.userData.sharedOverlayMaterial).toBe(true);
  });

  it('reports each group material to the hook with the entry info (land overlay), roads with null', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    const told: Array<{ role?: string; coarse?: boolean } | null> = [];
    pool.setArrayMerge(true, (_m, info) => { told.push(info); });
    const alpha = tex(8, 1, { alpha: true });
    pool.addBlock(1, new Map([
      ['land', bucket({ rank: 0, map: tex(8, 2), alpha, terrainType: 3 })],
      ['road', bucket({ rank: 0, map: tex(8, 3), alpha, x0: 50, road: true, offset: -1 })],
    ]));
    pool.flush();
    expect(told.length).toBe(2);
    expect(told.filter((i) => i === null).length).toBe(1);
    expect(told.find((i) => i)).toMatchObject({ role: 'blend', coarse: false });
  });
});

describe('overlay texture-array merge: lifecycle', () => {
  it('removing a block shrinks the group, and the last block retires it', () => {
    const scene = new THREE.Scene();
    const pool = new OverlayMergePool(scene);
    pool.setArrayMerge(true);
    const alpha = tex(8, 1, { alpha: true }), map = tex(8, 2);
    pool.addBlock(1, new Map([['k', bucket({ rank: 0, map, alpha, x0: 0 })]]));
    pool.addBlock(2, new Map([['k', bucket({ rank: 0, map, alpha, x0: 100 })]]));
    pool.flush();
    expect(pool.meshes[0].geometry.getAttribute('position').count).toBe(8);
    pool.removeBlock(1);
    pool.flush();
    expect(pool.meshes[0].geometry.getAttribute('position').count).toBe(4);
    pool.removeBlock(2);
    pool.flush();
    expect(pool.meshes.length).toBe(0);
    expect(scene.children.length).toBe(0);
  });

  it('a new texture arriving after the first flush gets a layer (the array grows) and the older layers keep their bytes', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setArrayMerge(true);
    const alpha = tex(8, 1, { alpha: true }), mapA = tex(8, 2), mapB = tex(8, 3);
    pool.addBlock(1, new Map([['a', bucket({ rank: 0, map: mapA, alpha, x0: 0 })]]));
    pool.flush();
    const holder = uniformOf(pool.meshes[0].material as THREE.Material, OV_MAP_ARRAY_UNIFORM);
    expect(holder.value.image.depth).toBe(1);
    pool.addBlock(2, new Map([['b', bucket({ rank: 0, map: mapB, alpha, x0: 100 })]]));
    pool.flush();
    expect(pool.meshes.length).toBe(1);
    // The uniform holder the material compiled with now points at the grown array.
    expect(holder.value.image.depth).toBe(2);
    const bytes = 8 * 8 * 4;
    expect(Array.from((holder.value.image.data as Uint8Array).subarray(0, bytes))).toEqual(Array.from(mapA.image.data as Uint8Array));
    expect(Array.from((holder.value.image.data as Uint8Array).subarray(bytes, 2 * bytes))).toEqual(Array.from(mapB.image.data as Uint8Array));
  });

  it('switching off gives every bucket its own mesh again, switching on folds them again', () => {
    const scene = new THREE.Scene();
    const pool = new OverlayMergePool(scene);
    const alpha = tex(8, 1, { alpha: true });
    pool.addBlock(1, new Map([
      ['a', bucket({ rank: 0, map: tex(8, 2), alpha, x0: 0 })],
      ['b', bucket({ rank: 0, map: tex(8, 3), alpha, x0: 100 })],
    ]));
    pool.flush();
    expect(pool.meshes.length).toBe(2); // a pool's own default is off: one mesh per bucket, as before
    pool.setArrayMerge(true); pool.flush();
    expect(pool.meshes.length).toBe(1);
    expect(scene.children.length).toBe(1);
    pool.setArrayMerge(false); pool.flush();
    expect(pool.meshes.length).toBe(2);
    expect(scene.children.length).toBe(2);
    pool.setArrayMerge(true); pool.flush();
    expect(pool.meshes.length).toBe(1);
    expect(scene.children.length).toBe(1);
  });

  it('culling, visibility and the rebuild hook reach group meshes', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setArrayMerge(true);
    const alpha = tex(8, 1, { alpha: true });
    const rebuilt: THREE.Mesh[] = [];
    pool.setFrustumCull(true, (m) => rebuilt.push(m));
    pool.addBlock(1, new Map([['a', bucket({ rank: 0, map: tex(8, 2), alpha })]]));
    pool.flush();
    expect(rebuilt).toEqual([pool.meshes[0]]);
    expect(pool.meshes[0].frustumCulled).toBe(true);
    expect(pool.meshes[0].geometry.boundingBox).not.toBeNull();
    pool.setVisible(false);
    expect(pool.meshes[0].visible).toBe(false);
    pool.setFrustumCull(false);
    expect(pool.meshes[0].frustumCulled).toBe(false);
  });

  it('a texture preference change rebuilds the arrays from the textures as they are NOW (a re-imaged member moves class)', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setArrayMerge(true);
    const alpha = tex(8, 1, { alpha: true }), mapA = tex(8, 2), mapB = tex(8, 3);
    pool.addBlock(1, new Map([
      ['a', bucket({ rank: 0, map: mapA, alpha, x0: 0 })],
      ['b', bucket({ rank: 0, map: mapB, alpha, x0: 100 })],
    ]));
    pool.flush();
    expect(pool.meshes.length).toBe(1);
    // What a landscape detail change does: one member is re-imaged at another size (TextureSamplerPrefs.applyTo), then the prefs notify.
    mapB.source = new THREE.TextureSource({ data: new Uint8Array(4 * 4 * 4).fill(9), width: 4, height: 4 });
    textureSamplerPrefs.set({ textureFiltering: 3 }); // any real change notifies the subscribers
    expect(pool.meshes.length).toBe(2); // the 4x4 map can no longer share the 8x8 array
    const arrays = pool.arrayStats();
    expect(arrays.arrays).toBe(3); // 8x8 maps, 4x4 maps, the shared alpha maps
    const m8 = pool.meshes.find((m) => (uniformOf(m.material as THREE.Material, OV_MAP_ARRAY_UNIFORM).value.image.width) === 8)!;
    expect(uniformOf(m8.material as THREE.Material, OV_MAP_ARRAY_UNIFORM).value.image.depth).toBe(1);
    // The new arrays carry the filtering the prefs just applied to the members.
    expect(uniformOf(m8.material as THREE.Material, OV_MAP_ARRAY_UNIFORM).value.anisotropy).toBe(mapA.anisotropy);
    pool.setArrayMerge(false);
    textureSamplerPrefs.set({ textureFiltering: 1 }); // no subscriber left: must not throw or rebuild
    expect(pool.arrayMergeOn).toBe(false);
  });

  it('clear() drops the groups, their materials and the arrays', () => {
    const scene = new THREE.Scene();
    const pool = new OverlayMergePool(scene);
    pool.setArrayMerge(true);
    pool.addBlock(1, new Map([['a', bucket({ rank: 0, map: tex(8, 2), alpha: tex(8, 1, { alpha: true }) })]]));
    pool.flush();
    pool.clear();
    expect(pool.meshes.length).toBe(0);
    expect(scene.children.length).toBe(0);
    expect(pool.arrayStats()).toEqual({ arrays: 0, layers: 0, capacity: 0 });
  });
});

describe('overlay texture-array merge: the GLSL', () => {
  it('compiles a program that samples both arrays with the layer varying and no longer reads the 2D map or alpha map', () => {
    const { renderer, stub } = createStubRenderer(16, 16);
    const sources: string[] = [];
    (stub.gl as unknown as { shaderSource: (s: unknown, src: string) => void }).shaderSource = (_s, src) => { sources.push(src); };
    const scene = new THREE.Scene();
    const pool = new OverlayMergePool(scene);
    pool.setArrayMerge(true);
    pool.addBlock(1, new Map([['a', bucket({ rank: 0, map: tex(8, 2), alpha: tex(8, 1, { alpha: true }) })]]));
    pool.flush();
    const camera = new THREE.PerspectiveCamera(60, 1, 1, 1000);
    camera.position.set(0, 50, 0); camera.lookAt(10, 0, 10);
    renderer.render(scene, camera);
    const frag = sources.find((s) => s.includes(OV_MAP_ARRAY_UNIFORM) && s.includes('void main'));
    const vert = sources.find((s) => s.includes(`attribute vec2 ${OV_LAYER_ATTRIBUTE}`) || s.includes(`in vec2 ${OV_LAYER_ATTRIBUTE}`));
    expect(frag).toBeDefined();
    expect(vert).toBeDefined();
    expect(frag!).toContain(`texture( ${OV_MAP_ARRAY_UNIFORM}, vec3( vMapUv, ${OV_LAYER_VARYING}.x ), acMipBias )`);
    expect(frag!).toContain(`texture( ${OV_ALPHA_ARRAY_UNIFORM}, vec3( vAlphaMapUv, ${OV_LAYER_VARYING}.y ), acMipBias )`);
    expect(frag!).not.toMatch(/texture2D\( map,/);
    expect(frag!).not.toMatch(/texture2D\( alphaMap,/);
    expect(vert!).toContain(`${OV_LAYER_VARYING} = ${OV_LAYER_ATTRIBUTE};`);
    renderer.dispose();
  });

  it('throws, rather than drawing black, when a shader lacks the anchors', () => {
    expect(() => patchOverlayVertex('void main() {}')).toThrow(/anchors/);
    expect(() => patchOverlayFragment('#include <common>\nvoid main() {}')).toThrow();
    expect(() => patchOverlayFragment('void main() {}')).toThrow(/common anchor/);
  });

  it('the draw count a scene submits equals the group count (one draw per group mesh)', () => {
    const { renderer, stub } = createStubRenderer(16, 16);
    const scene = new THREE.Scene();
    const pool = new OverlayMergePool(scene);
    pool.setArrayMerge(true);
    const alpha = tex(8, 1, { alpha: true });
    const camera = new THREE.PerspectiveCamera(60, 1, 1, 1000);
    camera.position.set(10, 50, 10); camera.lookAt(10, 0, 12);
    const buckets = new Map<string, PooledOverlayBucket>();
    for (let i = 0; i < 12; i++) buckets.set(`k${i}`, bucket({ rank: i % 3, map: tex(8, i), alpha, x0: i * 24 - 100 }));
    pool.addBlock(1, buckets);
    pool.flush();
    renderer.render(scene, camera); stub.reset();
    renderer.render(scene, camera);
    expect(stub.log.draws).toBe(3); // 12 buckets of 3 ranks
    pool.setArrayMerge(false); pool.flush();
    renderer.render(scene, camera); stub.reset();
    renderer.render(scene, camera);
    expect(stub.log.draws).toBe(12);
    renderer.dispose();
  });
});

describe('the ?overlayarray= switch', () => {
  it('is ON by default in the DreamWeave edition (owner accepted the pixel residual, 2026-12-10), off upstream, and ?overlayarray=0 turns it off everywhere', () => {
    expect(OVERLAY_ARRAY_DREAMWEAVE_DEFAULT).toBe(true);
    expect(overlayArrayOn('', false)).toBe(false); // no edition set: upstream
    setEdition({ edition: 'dreamweave', features: {} as never });
    expect(overlayArrayOn('', false)).toBe(true);
    expect(overlayArrayOn('', true)).toBe(true);
    expect(overlayArrayOn('?overlayarray=1', true)).toBe(true);
    expect(overlayArrayOn('?overlayarray=0', true)).toBe(false);
    expect(overlayArrayOn('?overlayarray=0', false)).toBe(false); // the kill switch works without URL overrides
    expect(overlayArrayOn('?overlayarray=off', false)).toBe(false);
    resetEdition();
    expect(overlayArrayOn('?overlayarray=1', false)).toBe(false);
    expect(overlayArrayOn('?overlayarray=1', true)).toBe(true);
  });

  it('applyOverlayArray hands the resolved value to the renderer', () => {
    const calls: boolean[] = [];
    const clusters: number[] = [];
    const target = { setOverlayArrayMerge: (on: boolean) => { calls.push(on); }, setOverlayArrayCluster: (n: number) => { clusters.push(n); } };
    expect(applyOverlayArray(target, '?overlayarray=1', true)).toBe(true);
    expect(applyOverlayArray(target, '?overlayarray=1&overlayarraycluster=5', true)).toBe(true);
    expect(applyOverlayArray(target, '?overlayarray=1', false)).toBe(false);
    expect(calls).toEqual([true, true, false]);
    expect(clusters).toEqual([OVERLAY_ARRAY_CLUSTER_DEFAULT, 5, OVERLAY_ARRAY_CLUSTER_DEFAULT]);
  });

  it('the cluster size comes from ?overlayarraycluster= only where URL overrides are honoured; garbage falls back to the default', () => {
    expect(OVERLAY_ARRAY_CLUSTER_DEFAULT).toBe(0); // measured: clusters buy back few triangles for many draws (overlayArray.ts)
    expect(overlayArrayCluster('', true)).toBe(OVERLAY_ARRAY_CLUSTER_DEFAULT);
    expect(overlayArrayCluster('?overlayarraycluster=0', true)).toBe(0);
    expect(overlayArrayCluster('?overlayarraycluster=4', true)).toBe(4);
    expect(overlayArrayCluster('?overlayarraycluster=4', false)).toBe(OVERLAY_ARRAY_CLUSTER_DEFAULT);
    expect(overlayArrayCluster('?overlayarraycluster=-2', true)).toBe(OVERLAY_ARRAY_CLUSTER_DEFAULT);
    expect(overlayArrayCluster('?overlayarraycluster=x', true)).toBe(OVERLAY_ARRAY_CLUSTER_DEFAULT);
  });
});

describe('overlay texture-array merge: the renderer warm-up', () => {
  it('exposes both arrays as enumerable texture-valued material properties, so the warm-up uploads them before the first draw', () => {
    const scene = new THREE.Scene();
    const pool = new OverlayMergePool(scene);
    pool.setArrayMerge(true);
    pool.addBlock(1, new Map([['a', bucket({ rank: 0, map: tex(8, 2), alpha: tex(8, 1, { alpha: true }) })]]));
    pool.flush();
    const mat = pool.meshes[0].material as unknown as Record<string, unknown>;
    const textures = Object.keys(mat).map((k) => mat[k]).filter((v) => (v as THREE.Texture | null)?.isTexture);
    const arrays = textures.filter((t) => (t as THREE.DataArrayTexture).isDataArrayTexture);
    expect(arrays.length).toBe(2);
    expect(new Set(arrays).size).toBe(2);
  });
});

describe('overlay texture-array merge: which buckets are eligible', () => {
  const lambert = (map: THREE.Texture | null, alpha: THREE.Texture | null): THREE.Material => new THREE.MeshLambertMaterial({ map, alphaMap: alpha });
  it('water terrain types 0x10-0x14 stay their own meshes (the Enhanced water patch rewrites their map sample); the neighbours merge', () => {
    for (const t of [0x0f, 0x15, 0x01]) expect(isWaterTerrainType(t), String(t)).toBe(false);
    for (const t of [0x10, 0x12, 0x14]) expect(isWaterTerrainType(t), String(t)).toBe(true);
    const mat = lambert(tex(8, 2), tex(8, 1, { alpha: true }));
    for (const t of [0x10, 0x11, 0x12, 0x13, 0x14]) expect(overlayArraySource(mat, { terrainType: t, role: 'blend', coarse: false }), String(t)).toBeUndefined();
    expect(overlayArraySource(mat, { terrainType: 0x06, role: 'blend', coarse: false })).toBeDefined();
    expect(overlayArraySource(mat, null)).toBeDefined(); // an alpha road
  });
  it('a material that is not a plain map + alphaMap Lambert is not eligible', () => {
    expect(overlayArraySource(lambert(null, tex(8, 1, { alpha: true })), null)).toBeUndefined();
    expect(overlayArraySource(lambert(tex(8, 2), null), null)).toBeUndefined();
    expect(overlayArraySource(new THREE.MeshBasicMaterial({ map: tex(8, 2), alphaMap: tex(8, 1) }), null)).toBeUndefined();
  });
});


/** A landblock file id (0xXXYYFFFF) at grid cell (x, y). */
const lbId = (x: number, y: number): number => (((x & 255) << 24) | ((y & 255) << 16) | 0xffff) >>> 0;

describe('overlay texture-array merge: review round (F1, F2, F3, F4, F7)', () => {
  it('F1: a landed highres level that re-images a LANDSCAPE texture reaches the arrays; an environment arrival does not regroup them', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setArrayMerge(true);
    const alpha = tex(8, 1, { alpha: true }), mapA = tex(8, 2);
    textureSamplerPrefs.register(mapA, 'landscape');
    const env = new THREE.DataTexture(new Uint8Array(16), 2, 2, THREE.RGBAFormat);
    textureSamplerPrefs.register(env, 'environment');
    try {
      pool.addBlock(1, new Map([['a', bucket({ rank: 0, map: mapA, alpha })]]));
      pool.flush();
      const mapArr = (): THREE.DataArrayTexture => uniformOf(pool.meshes[0].material as THREE.Material, OV_MAP_ARRAY_UNIFORM).value;
      const guts = textureSamplerPrefs as unknown as { hiResPending: Set<THREE.Texture>; retryPendingHighRes(): void };
      // The arrival re-images the member (what applyTo does when a highres level lands), then the retry runs.
      const img = mapA.image as unknown as { data: Uint8Array; width: number };
      const fresh = new Uint8Array(img.data.length).fill(77);
      mapA.source = new THREE.TextureSource({ data: fresh, width: img.width, height: img.width });
      const before = mapArr();
      guts.hiResPending.add(mapA);
      guts.retryPendingHighRes();
      expect(mapArr()).not.toBe(before); // regrouped: a new array built from the member as it is NOW
      const cur = mapA.image as unknown as { data: Uint8Array; width: number };
      expect(Array.from((mapArr().image.data as Uint8Array).subarray(0, cur.width * cur.width * 4))).toEqual(Array.from(cur.data.subarray(0, cur.width * cur.width * 4)));
      // An environment texture arriving is not an overlay copy: no regroup.
      const settled = mapArr();
      guts.hiResPending.add(env);
      guts.retryPendingHighRes();
      expect(mapArr()).toBe(settled);
    } finally {
      textureSamplerPrefs.unregister(mapA);
      textureSamplerPrefs.unregister(env);
    }
  });

  it('F2: switching the merge off frees the arrays, the group materials and the layer bookkeeping', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setArrayMerge(true);
    pool.addBlock(1, new Map([['a', bucket({ rank: 0, map: tex(8, 2), alpha: tex(8, 1, { alpha: true }) })]]));
    pool.flush();
    const mat = pool.meshes[0].material as THREE.Material;
    const arr = uniformOf(mat, OV_MAP_ARRAY_UNIFORM).value;
    let materialDisposed = false, arrayDisposed = false;
    mat.addEventListener('dispose', () => { materialDisposed = true; });
    arr.addEventListener('dispose', () => { arrayDisposed = true; });
    expect(pool.arrayStats().arrays).toBeGreaterThan(0);
    pool.setArrayMerge(false);
    pool.flush();
    expect(pool.arrayStats()).toEqual({ arrays: 0, layers: 0, capacity: 0 });
    expect(materialDisposed).toBe(true);
    expect(arrayDisposed).toBe(true);
    expect(pool.meshes.length).toBe(1); // the bucket draws as its own mesh again
    pool.setArrayMerge(true);
    pool.flush();
    expect(pool.meshes.length).toBe(1);
    expect(pool.arrayStats().arrays).toBeGreaterThan(0);
  });

  it('F3: a batch of new textures allocates each class array ONCE, and a later texture is written into its spare layer and uploaded alone', () => {
    const { renderer } = createStubRenderer(16, 16);
    const scene = new THREE.Scene();
    const pool = new OverlayMergePool(scene);
    pool.setArrayMerge(true);
    const alpha = tex(8, 1, { alpha: true });
    const maps = Array.from({ length: 8 }, (_, i) => tex(8, 10 + i));
    const w0 = { ...overlayArrayWork };
    const first = new Map<string, PooledOverlayBucket>();
    for (let i = 0; i < 5; i++) first.set(`k${i}`, bucket({ rank: 0, map: maps[i], alpha, x0: i * 24 }));
    pool.addBlock(1, first);
    pool.flush();
    // One map array and one alpha array, each built once for the whole batch (not once per texture).
    expect(overlayArrayWork.rebuilds - w0.rebuilds).toBe(2);
    const mat = pool.meshes[0].material as THREE.Material;
    const holder = uniformOf(mat, OV_MAP_ARRAY_UNIFORM);
    expect(holder.value.image.depth).toBe(5);
    renderer.initTexture(holder.value); // the upload the warm-up / first draw does: from here a new layer is a partial update
    // The 6th texture outgrows the exact-fit array: a bigger one is allocated (1.5x), not uploaded yet.
    const afterBatch = { ...overlayArrayWork };
    pool.addBlock(2, new Map([['k5', bucket({ rank: 0, map: maps[5], alpha, x0: 200 })]]));
    pool.flush();
    expect(overlayArrayWork.rebuilds - afterBatch.rebuilds).toBe(1);
    expect(holder.value.image.depth).toBe(8);
    expect(holder.value.layerUpdates.size).toBe(0); // never uploaded: a layer update here would leave the other layers blank
    renderer.initTexture(holder.value);
    // The 7th texture has a spare layer: written in place, the same array object, one layer update, no rebuild.
    const grown = holder.value;
    const beforeLayer = { ...overlayArrayWork };
    pool.addBlock(3, new Map([['k6', bucket({ rank: 0, map: maps[6], alpha, x0: 300 })]]));
    pool.flush();
    expect(overlayArrayWork.rebuilds - beforeLayer.rebuilds).toBe(0);
    expect(overlayArrayWork.layerWrites - beforeLayer.layerWrites).toBe(1);
    expect(holder.value).toBe(grown);
    expect(Array.from(holder.value.layerUpdates)).toEqual([6]);
    const bytes = 8 * 8 * 4;
    for (let i = 0; i < 7; i++) {
      expect(Array.from((holder.value.image.data as Uint8Array).subarray(i * bytes, (i + 1) * bytes))).toEqual(Array.from(maps[i].image.data as Uint8Array));
    }
    renderer.initTexture(holder.value);
    expect(holder.value.layerUpdates.size).toBe(0); // cleared by the upload
    renderer.dispose();
  });

  it('F3: landblock churn adds no layers and rebuilds no array once every texture is known', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setArrayMerge(true);
    const alpha = tex(8, 1, { alpha: true });
    const maps = [tex(8, 2), tex(8, 3), tex(8, 4)];
    const blockOf = (x: number): Map<string, PooledOverlayBucket> => new Map(maps.map((m, i) => [`k${i}`, bucket({ rank: i % 2, map: m, alpha, x0: x * 24 })] as [string, PooledOverlayBucket]));
    for (let x = 0; x < 5; x++) { pool.addBlock(lbId(x, 0), blockOf(x)); pool.flush(); }
    const stats = pool.arrayStats();
    const w = { ...overlayArrayWork };
    for (let x = 5; x < 25; x++) { pool.removeBlock(lbId(x - 5, 0)); pool.addBlock(lbId(x, 0), blockOf(x)); pool.flush(); }
    expect(pool.arrayStats()).toEqual(stats);
    expect(overlayArrayWork.rebuilds).toBe(w.rebuilds);
    expect(overlayArrayWork.layerWrites).toBe(w.layerWrites);
  });

  it('F4: with a cluster size each cluster cell is its own mesh with its own bounds, sharing one material; clusters off is one mesh', () => {
    const alpha = tex(8, 1, { alpha: true }), map = tex(8, 2);
    const make = (cluster: number): OverlayMergePool => {
      const pool = new OverlayMergePool(new THREE.Scene());
      pool.setFrustumCull(true, null);
      pool.setGroupCluster(cluster);
      pool.setArrayMerge(true);
      for (const x of [0, 1, 2, 5]) pool.addBlock(lbId(x, 0), new Map([['k', bucket({ rank: 0, map, alpha, x0: x * 192 })]]));
      pool.flush();
      return pool;
    };
    expect(make(0).meshes.length).toBe(1);
    expect(make(1).meshes.length).toBe(4);
    const two = make(2); // cells x 0-1, x 2-3, x 4-5
    expect(two.meshes.length).toBe(3);
    expect(new Set(two.meshes.map((m) => m.material)).size).toBe(1);
    // Each cluster mesh's bounds cover only its own landblocks.
    const spans = two.meshes.map((m) => { const b = m.geometry.boundingBox!; return [b.min.x, b.max.x]; }).sort((a, b) => a[0] - b[0]);
    expect(spans[0][1]).toBeLessThan(spans[1][0]);
    expect(spans[1][1]).toBeLessThan(spans[2][0]);
  });

  it('F4: a landblock change rebuilds only its own cluster mesh, and the last block of a cell retires that mesh alone', () => {
    const alpha = tex(8, 1, { alpha: true }), map = tex(8, 2);
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setGroupCluster(1);
    pool.setArrayMerge(true);
    pool.addBlock(lbId(0, 0), new Map([['k', bucket({ rank: 0, map, alpha, x0: 0 })]]));
    pool.addBlock(lbId(3, 0), new Map([['k', bucket({ rank: 0, map, alpha, x0: 600 })]]));
    pool.flush();
    const geomAt = (): Map<number, THREE.BufferGeometry> => new Map(pool.meshes.map((m) => [m.geometry.boundingSphere ? Math.round(m.geometry.boundingSphere.center.x) : 0, m.geometry]));
    const before = geomAt();
    expect(before.size).toBe(2);
    pool.addBlock(lbId(0, 0), new Map([['k', bucket({ rank: 0, map, alpha, x0: 0, quads: 2 })]])); // replace block (0,0)
    pool.flush();
    const after = geomAt();
    const keys = [...before.keys()].sort((a, b) => a - b);
    expect(after.get(keys[1])).toBe(before.get(keys[1])); // the far cluster kept its geometry object
    expect([...after.values()].some((g) => g.getAttribute('position').count === 8)).toBe(true); // the replaced one has 2 quads now
    pool.removeBlock(lbId(3, 0));
    pool.flush();
    expect(pool.meshes.length).toBe(1);
  });

  it('F7: a class array stops at the layer limit and the overflow bucket draws as its own mesh with its own material', () => {
    const saved = overlayArrayMaxLayers();
    setOverlayArrayMaxLayers(2);
    try {
      const pool = new OverlayMergePool(new THREE.Scene());
      pool.setArrayMerge(true);
      const alpha = tex(8, 1, { alpha: true });
      const bs = [0, 1, 2].map((i) => bucket({ rank: 0, map: tex(8, 20 + i), alpha, x0: i * 24 }));
      pool.addBlock(1, new Map(bs.map((b, i) => [`k${i}`, b] as [string, PooledOverlayBucket])));
      pool.flush();
      expect(pool.meshes.length).toBe(2); // k0 and k1 in the group, k2 on its own
      const own = pool.meshes.find((m) => m.material === bs[2].material)!;
      expect(own).toBeDefined();
      expect(own.geometry.getAttribute(OV_LAYER_ATTRIBUTE)).toBeUndefined();
      const grouped = pool.meshes.find((m) => m !== own)!;
      expect(grouped.geometry.getAttribute(OV_LAYER_ATTRIBUTE)).toBeDefined();
      expect(Object.values(pool.groupMembership()).flat().sort()).toEqual(['k0', 'k1']);
      expect(uniformOf(grouped.material as THREE.Material, OV_MAP_ARRAY_UNIFORM).value.image.depth).toBe(2);
    } finally {
      setOverlayArrayMaxLayers(saved);
    }
  });
});

describe('overlay texture-array merge: re-review round (N1, N2, N3)', () => {
  /** A bucket whose quads are tilted differently per block, so every vertex normal differs from the next block's. */
  function tilted(map: THREE.DataTexture, alpha: THREE.DataTexture, x0: number, slope: number): PooledOverlayBucket {
    const b = bucket({ rank: 0, map, alpha, x0, quads: 3 });
    for (let i = 1; i < b.verts.length; i += 3) b.verts[i] = (i * slope) % 7;
    return b;
  }

  it('N2: a group built from cached per-bucket normals has exactly the normals three computes over the whole concatenation', () => {
    const alpha = tex(8, 1, { alpha: true }), map = tex(8, 2);
    const blocks = [tilted(map, alpha, 0, 1.3), tilted(map, alpha, 100, 2.9), tilted(map, alpha, 200, 0.4)];
    const plain = OverlayMergePool.buildMergedGeometry(blocks).getAttribute('normal').array;
    const cached = OverlayMergePool.buildMergedGeometry(blocks, true).getAttribute('normal').array;
    expect(cached.length).toBe(plain.length);
    expect([...cached]).toEqual([...plain]);
    // a tilted quad's normal is not the flat one, so the comparison above discriminates a wrong cache
    expect(new Set([...plain]).size).toBeGreaterThan(3);
    // and the pool's group mesh carries them
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setArrayMerge(true);
    blocks.forEach((b, i) => pool.addBlock(i + 1, new Map([['k', b]])));
    pool.flush();
    const mesh = pool.meshes[0];
    expect([...mesh.geometry.getAttribute('normal').array]).toEqual([...plain]);
  });

  it('N2: replacing one landblock of a group keeps the other blocks\' normals and takes the new block\'s own', () => {
    const alpha = tex(8, 1, { alpha: true }), map = tex(8, 2);
    const a = tilted(map, alpha, 0, 1.3), b = tilted(map, alpha, 100, 2.9), b2 = tilted(map, alpha, 100, 5.1);
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setArrayMerge(true);
    pool.addBlock(1, new Map([['k', a]]));
    pool.addBlock(2, new Map([['k', b]]));
    pool.flush();
    pool.addBlock(2, new Map([['k', b2]]));
    pool.flush();
    const want = OverlayMergePool.buildMergedGeometry([a, b2]).getAttribute('normal').array;
    expect([...pool.meshes[0].geometry.getAttribute('normal').array]).toEqual([...want]);
  });

  it('N1: with the merge OFF a landblock load or unload keeps no cluster bookkeeping, and switching ON later builds the same groups as an always-ON pool', () => {
    const alpha = tex(8, 1, { alpha: true }), map = tex(8, 2);
    const mk = (x: number): Map<string, PooledOverlayBucket> => new Map([['k', bucket({ rank: 0, map, alpha, x0: x * 24 })]]);
    const off = new OverlayMergePool(new THREE.Scene());
    for (let x = 0; x < 4; x++) { off.addBlock(lbId(x, 0), mk(x)); off.flush(); }
    off.removeBlock(lbId(0, 0));
    off.flush();
    const entries = (off as unknown as { entries: Map<string, { dirtyCells: Set<string> | null }> }).entries;
    expect([...entries.values()].every((e) => e.dirtyCells === null)).toBe(true);
    expect(off.meshes.length).toBe(1);
    expect(off.groupMembership()).toEqual({});
    off.setArrayMerge(true);
    off.flush();
    const on = new OverlayMergePool(new THREE.Scene());
    on.setArrayMerge(true);
    for (let x = 1; x < 4; x++) on.addBlock(lbId(x, 0), mk(x));
    on.flush();
    expect(off.meshes.length).toBe(on.meshes.length);
    expect(off.groupMembership()).toEqual(on.groupMembership());
    expect([...off.meshes[0].geometry.getAttribute('position').array]).toEqual([...on.meshes[0].geometry.getAttribute('position').array]);
  });

  it('N1: an unchanged cluster size, or the merge being off, regroups nothing', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    expect(pool.setGroupCluster(0)).toBe(false);
    expect(pool.setGroupCluster(3)).toBe(true);
    expect(pool.setGroupCluster(3)).toBe(false);
    expect(pool.setGroupCluster(-4)).toBe(true); // clamps to 0, which is a change from 3
    expect(pool.groupCluster).toBe(0);
  });

  it('N3: arrayStats reports the layers allocated (spare ones included) next to the members', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setArrayMerge(true);
    const alpha = tex(8, 1, { alpha: true });
    const maps = [tex(8, 2), tex(8, 3), tex(8, 4)];
    pool.addBlock(1, new Map(maps.map((m, i) => [`k${i}`, bucket({ rank: 0, map: m, alpha, x0: i * 24 })] as [string, PooledOverlayBucket])));
    pool.flush();
    const first = pool.arrayStats();
    expect(first.capacity).toBeGreaterThanOrEqual(first.layers);
    // a fourth map outgrows the exact-fit first allocation: capacity grows ahead of the members
    pool.addBlock(2, new Map([['k3', bucket({ rank: 0, map: tex(8, 5), alpha, x0: 500 })]]));
    pool.flush();
    const grown = pool.arrayStats();
    expect(grown.layers).toBe(first.layers + 1);
    expect(grown.capacity).toBeGreaterThan(grown.layers);
    expect(grown.capacity).toBeGreaterThan(first.capacity);
  });
});
