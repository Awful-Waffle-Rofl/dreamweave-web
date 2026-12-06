/**
 * Enhanced Graphics: one owner per sky material for the onBeforeCompile / customProgramCacheKey patch.
 *
 * Two effects (skydetail, sunset) patch the same SkyboxRenderer-owned materials. Each used to save the previous hooks,
 * wrap them and put them back, which only works while the effects restore in the reverse order of patching; with two
 * independent owners, A-then-B patched and A restored first would put back a function that B's wrapper still calls.
 * Instead this stack is the only code that ever writes the two hooks of a sky material. It captures the material's own
 * or inherited originals once, composes the enabled layers over them in a FIXED order (SKY_LAYER_ORDER, whatever order
 * they were added in), and when the last layer leaves it puts the originals back exactly (function identity and
 * own-property flags: an own property is assigned back, an inherited one is deleted).
 *
 * Every change to the layer set drops the material's compiled programs (forgetPrograms): three.js installs a program's
 * uniform set only on a cache MISS, so a set of layers that returns to a key the material has already compiled (K2 ->
 * K1 -> K2) would otherwise hit the K2 program with K1's uniforms, and a layer's uniforms would never be uploaded
 * (see programs.ts).
 */
import type * as THREE from 'three';
import { forgetPrograms } from '../programs.js';

export type SkyLayerId = 'skydetail' | 'sunset';

/** Fixed application order, whatever order layers were added in. */
export const SKY_LAYER_ORDER: readonly SkyLayerId[] = ['skydetail', 'sunset'];

export interface SkyLayer {
  readonly id: SkyLayerId;
  /** Program cache key suffix (SKYDETAIL_DOME_KEY, SUNSET_DOME_KEY, ...). */
  readonly suffix: string;
  /** Patch the fragment after the earlier layers; throws on a missing anchor. */
  patch(fragmentShader: string): string;
  /** The material's stable uniform objects (a WeakMap per feature), assigned on a successful patch. */
  readonly uniforms: Readonly<Record<string, THREE.IUniform>>;
  /** A throwing patch: the layer is skipped for this compile (retail for its part); the others still apply. Must not throw at runtime: a throw escapes the compile hook and skips every later layer. */
  onError(err: unknown): void;
}

type CompileHook = THREE.Material['onBeforeCompile'];
type KeyFn = THREE.Material['customProgramCacheKey'];

interface Stack {
  original: { onBeforeCompile: CompileHook; ownCompile: boolean; key: KeyFn; ownKey: boolean };
  layers: SkyLayer[];
}

const stacks = new WeakMap<THREE.Material, Stack>();

function compose(m: THREE.Material, st: Stack): void {
  // Snapshot the ordered layers now: a later setSkyLayer recomposes with its own snapshot.
  const layers = SKY_LAYER_ORDER.flatMap((id) => st.layers.filter((l) => l.id === id));
  const { onBeforeCompile: original, key } = st.original;
  m.onBeforeCompile = function (this: THREE.Material, shader, renderer) {
    original.call(this, shader, renderer);
    for (const l of layers) {
      try {
        shader.fragmentShader = l.patch(shader.fragmentShader);
        Object.assign(shader.uniforms, l.uniforms);
      } catch (err) {
        l.onError(err);
      }
    }
  };
  const suffix = layers.map((l) => l.suffix).join('');
  m.customProgramCacheKey = function (this: THREE.Material) { return key.call(this) + suffix; };
  forgetPrograms(m);
}

/** Add a layer, or replace the one with the same id; recomposes and drops the programs. */
export function setSkyLayer(m: THREE.Material, layer: SkyLayer): void {
  let st = stacks.get(m);
  if (!st) {
    const own = (k: string): boolean => Object.prototype.hasOwnProperty.call(m, k);
    st = {
      original: {
        onBeforeCompile: m.onBeforeCompile, ownCompile: own('onBeforeCompile'),
        key: m.customProgramCacheKey, ownKey: own('customProgramCacheKey'),
      },
      layers: [],
    };
    stacks.set(m, st);
  }
  const at = st.layers.findIndex((l) => l.id === layer.id);
  if (at >= 0) st.layers[at] = layer;
  else st.layers.push(layer);
  compose(m, st);
}

/** Remove a layer; the last one out restores the originals exactly. A material without that layer is left alone. */
export function clearSkyLayer(m: THREE.Material, id: SkyLayerId): void {
  const st = stacks.get(m);
  if (!st) return;
  const at = st.layers.findIndex((l) => l.id === id);
  if (at < 0) return;
  st.layers.splice(at, 1);
  if (st.layers.length > 0) { compose(m, st); return; }
  const o = st.original;
  if (o.ownCompile) m.onBeforeCompile = o.onBeforeCompile;
  else delete (m as { onBeforeCompile?: CompileHook }).onBeforeCompile;
  if (o.ownKey) m.customProgramCacheKey = o.key;
  else delete (m as { customProgramCacheKey?: KeyFn }).customProgramCacheKey;
  stacks.delete(m);
  forgetPrograms(m);
}

/** The ids of the layers on a material, in SKY_LAYER_ORDER (tests, debug). */
export function skyLayerIds(m: THREE.Material): readonly SkyLayerId[] {
  const st = stacks.get(m);
  if (!st) return [];
  return SKY_LAYER_ORDER.filter((id) => st.layers.some((l) => l.id === id));
}
