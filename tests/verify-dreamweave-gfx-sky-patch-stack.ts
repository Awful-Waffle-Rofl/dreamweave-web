/**
 * Enhanced Graphics sky patch stack (dreamweave/gfx/skydetail/patchStack.ts): one owner per sky material for
 * onBeforeCompile / customProgramCacheKey. Fake layers A ('skydetail') and B ('sunset') are composed over a
 * retail-lit sky material and checked against a per-material program-cache model (programSim): fixed composition
 * order, the K2 -> K1 -> K2 uniform trap, exact restore, programs dropped on every change, and a throwing layer
 * skipped alone. Every assertion calls the shipped functions (no source text is read).
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { applyRetailLighting } from '../packages/renderer/src/models/RetailLighting.js';
import {
  clearSkyLayer, SKY_LAYER_ORDER, setSkyLayer, skyLayerIds, type SkyLayer, type SkyLayerId,
} from '../packages/renderer/src/dreamweave/gfx/skydetail/patchStack.js';
import { compileWith, programSim } from './_harness/programSim.js';

type SkyMat = THREE.MeshLambertMaterial & { map: THREE.DataTexture };

/** A retail-lit sky material as SkyboxRenderer builds one (same construction as the skydetail test). */
function skyMaterial(map: THREE.DataTexture, opts: { base?: boolean } = {}): SkyMat {
  const m = new THREE.MeshLambertMaterial({
    map, transparent: false, depthWrite: false, depthTest: false,
    ...(opts.base ? { blending: THREE.NormalBlending } : {
      blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneFactor,
    }),
  });
  applyRetailLighting(m, 'sky');
  return m as SkyMat;
}

function dataTex(w: number, h: number): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array(w * h * 4), w, h);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** A fake layer: appends `// <tag>` before `void main() {`, with the uniform `dw<tag>`. */
function fake(id: SkyLayerId, tag: string, over: Partial<SkyLayer> = {}): SkyLayer & { errors: unknown[] } {
  const errors: unknown[] = [];
  return {
    id,
    suffix: `|${tag}`,
    patch: (fs: string) => {
      if (!fs.includes('void main() {')) throw new Error('no anchor');
      return fs.replace('void main() {', `// ${tag}\nvoid main() {`);
    },
    uniforms: { [`dw${tag}`]: { value: 1 } },
    onError: (e: unknown) => { errors.push(e); },
    errors,
    ...over,
  };
}

const own = (m: object, k: string): boolean => Object.prototype.hasOwnProperty.call(m, k);

/** Count the `dispose` events a material emits (what forgetPrograms triggers). */
function disposeCounter(m: THREE.Material): () => number {
  let n = 0;
  m.addEventListener('dispose', () => { n++; });
  return () => n;
}

describe('sky patch stack', () => {
  it('has the fixed layer order skydetail, sunset', () => {
    expect([...SKY_LAYER_ORDER]).toEqual(['skydetail', 'sunset']);
  });

  it('composes in SKY_LAYER_ORDER whatever the add order: key base|A|B, A before B in the text, both uniform sets', () => {
    const A = fake('skydetail', 'A'), B = fake('sunset', 'B');
    const m = skyMaterial(dataTex(8, 8), { base: true }); const base = m.customProgramCacheKey();
    setSkyLayer(m, B); setSkyLayer(m, A);
    expect(m.customProgramCacheKey()).toBe(base + '|A|B');
    const c = compileWith(m); expect(c.fragmentShader.indexOf('// A')).toBeGreaterThan(-1);
    expect(c.fragmentShader.indexOf('// A')).toBeLessThan(c.fragmentShader.indexOf('// B'));
    expect(c.uniforms.dwA).toBe(A.uniforms.dwA); expect(c.uniforms.dwB).toBe(B.uniforms.dwB);
    expect(c.uniforms.acMipBias).toBeDefined();   // the retail patch ran first
    expect(skyLayerIds(m)).toEqual(['skydetail', 'sunset']);
  });

  it('K2 -> K1 -> K2: the program in use carries B\'s uniforms after B comes back (Review Focus 2)', () => {
    const A = fake('skydetail', 'A'), B = fake('sunset', 'B');
    const draw = programSim(); const m = skyMaterial(dataTex(8, 8), { base: true });
    setSkyLayer(m, A); setSkyLayer(m, B); expect(draw(m).dwB).toBe(B.uniforms.dwB);
    clearSkyLayer(m, 'sunset'); expect(draw(m).dwB).toBeUndefined();
    setSkyLayer(m, B); expect(draw(m).dwB).toBe(B.uniforms.dwB);   // a hit on K2 without forgetPrograms keeps K1's set
  });

  it('removing A while B stays leaves B alone (key base|B); removing B then restores the originals exactly', () => {
    const A = fake('skydetail', 'A'), B = fake('sunset', 'B');
    const m = skyMaterial(dataTex(8, 8), { base: true });
    const before = { fn: m.onBeforeCompile, own: own(m, 'onBeforeCompile'), key: m.customProgramCacheKey(),
      ownKey: own(m, 'customProgramCacheKey'), text: compileWith(m).fragmentShader };
    setSkyLayer(m, A); setSkyLayer(m, B); clearSkyLayer(m, 'skydetail');
    expect(m.customProgramCacheKey()).toBe(before.key + '|B'); expect(compileWith(m).fragmentShader).not.toContain('// A');
    expect(compileWith(m).fragmentShader).toContain('// B');
    clearSkyLayer(m, 'sunset');
    expect([m.onBeforeCompile, own(m, 'onBeforeCompile'), m.customProgramCacheKey(),
      own(m, 'customProgramCacheKey'), compileWith(m).fragmentShader]).toEqual([before.fn, before.own, before.key, before.ownKey, before.text]);
  });

  it('restores an INHERITED hook and key by deleting the own property, and an own one by assigning it back', () => {
    const A = fake('skydetail', 'A');
    const plain = new THREE.MeshLambertMaterial();
    expect(own(plain, 'onBeforeCompile')).toBe(false);
    expect(own(plain, 'customProgramCacheKey')).toBe(false);
    const inheritedFn = plain.onBeforeCompile, inheritedKey = plain.customProgramCacheKey;
    setSkyLayer(plain, A);
    expect(own(plain, 'onBeforeCompile')).toBe(true); expect(own(plain, 'customProgramCacheKey')).toBe(true);
    clearSkyLayer(plain, 'skydetail');
    expect(own(plain, 'onBeforeCompile')).toBe(false); expect(own(plain, 'customProgramCacheKey')).toBe(false);
    expect(plain.onBeforeCompile).toBe(inheritedFn); expect(plain.customProgramCacheKey).toBe(inheritedKey);

    const lit = skyMaterial(dataTex(8, 8), { base: true });
    const fn = lit.onBeforeCompile, key = lit.customProgramCacheKey, ownKey = own(lit, 'customProgramCacheKey');
    expect(own(lit, 'onBeforeCompile')).toBe(true);
    setSkyLayer(lit, A); clearSkyLayer(lit, 'skydetail');
    expect(own(lit, 'onBeforeCompile')).toBe(true); expect(lit.onBeforeCompile).toBe(fn);
    expect(own(lit, 'customProgramCacheKey')).toBe(ownKey); expect(lit.customProgramCacheKey).toBe(key);
  });

  it('every change drops the programs (a dispose event per set and clear)', () => {
    const A = fake('skydetail', 'A'), B = fake('sunset', 'B');
    const m = skyMaterial(dataTex(8, 8), { base: true });
    const disposed = disposeCounter(m);
    const step = (f: () => void): number => { const n0 = disposed(); f(); return disposed() - n0; };
    expect(step(() => setSkyLayer(m, A))).toBe(1);
    expect(step(() => setSkyLayer(m, B))).toBe(1);
    expect(step(() => setSkyLayer(m, fake('sunset', 'B2')))).toBe(1);   // a replace recomposes too
    expect(step(() => clearSkyLayer(m, 'skydetail'))).toBe(1);
    expect(step(() => clearSkyLayer(m, 'sunset'))).toBe(1);             // the last one out
  });

  it('a throwing layer calls its onError, gets no uniforms, and the other layer still applies', () => {
    const boom = new Error('anchor missing');
    const A = fake('skydetail', 'A', { patch: () => { throw boom; } });
    const B = fake('sunset', 'B');
    const m = skyMaterial(dataTex(8, 8), { base: true });
    const retail = compileWith(m).fragmentShader;
    setSkyLayer(m, A); setSkyLayer(m, B);
    const c = compileWith(m);
    expect(A.errors).toEqual([boom]);
    expect(c.uniforms.dwA).toBeUndefined();
    expect(c.fragmentShader).not.toContain('// A');
    expect(c.fragmentShader).toContain('// B');
    expect(c.uniforms.dwB).toBe(B.uniforms.dwB);
    expect(c.fragmentShader.length).toBeGreaterThan(retail.length);
    expect(B.errors).toEqual([]);
    // The reverse: B throws, A applies (a layer's failure never costs the earlier one).
    const m2 = skyMaterial(dataTex(8, 8), { base: true });
    const B2 = fake('sunset', 'B', { patch: () => { throw boom; } }); const A2 = fake('skydetail', 'A');
    setSkyLayer(m2, A2); setSkyLayer(m2, B2);
    const c2 = compileWith(m2);
    expect(B2.errors).toEqual([boom]); expect(c2.uniforms.dwB).toBeUndefined(); expect(c2.uniforms.dwA).toBe(A2.uniforms.dwA);
    expect(c2.fragmentShader).toContain('// A');
  });

  it('clearSkyLayer on a material with no stack, or without that layer, is a no-op', () => {
    const A = fake('skydetail', 'A');
    const m = skyMaterial(dataTex(8, 8), { base: true });
    const disposed = disposeCounter(m);
    const fn = m.onBeforeCompile, key = m.customProgramCacheKey;
    clearSkyLayer(m, 'skydetail'); clearSkyLayer(m, 'sunset');
    expect(disposed()).toBe(0); expect(m.onBeforeCompile).toBe(fn); expect(m.customProgramCacheKey).toBe(key);
    expect(skyLayerIds(m)).toEqual([]);
    setSkyLayer(m, A);
    const n = disposed(), composedFn = m.onBeforeCompile, composedKey = m.customProgramCacheKey;
    clearSkyLayer(m, 'sunset');   // a stack exists, but not this layer
    expect(disposed()).toBe(n); expect(m.onBeforeCompile).toBe(composedFn); expect(m.customProgramCacheKey).toBe(composedKey);
    expect(skyLayerIds(m)).toEqual(['skydetail']);
  });

  it('setSkyLayer with an existing id replaces that layer (the new suffix, patch and uniforms win)', () => {
    const A1 = fake('skydetail', 'A1'), A2 = fake('skydetail', 'A2');
    const m = skyMaterial(dataTex(8, 8), { base: true }); const base = m.customProgramCacheKey();
    setSkyLayer(m, A1); setSkyLayer(m, A2);
    expect(m.customProgramCacheKey()).toBe(base + '|A2');
    const c = compileWith(m);
    expect(c.fragmentShader).toContain('// A2'); expect(c.fragmentShader).not.toContain('// A1');
    expect(c.uniforms.dwA2).toBe(A2.uniforms.dwA2); expect(c.uniforms.dwA1).toBeUndefined();
    expect(skyLayerIds(m)).toEqual(['skydetail']);
  });

  it('stacks are per material: another material is untouched', () => {
    const A = fake('skydetail', 'A');
    const m = skyMaterial(dataTex(8, 8), { base: true }), other = skyMaterial(dataTex(8, 8), { base: true });
    const key = other.customProgramCacheKey(), fn = other.onBeforeCompile;
    setSkyLayer(m, A);
    expect(other.customProgramCacheKey()).toBe(key); expect(other.onBeforeCompile).toBe(fn);
    expect(skyLayerIds(other)).toEqual([]);
  });
});
