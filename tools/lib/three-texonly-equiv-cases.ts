/**
 * The browser half of tools/three-texonly-equivalence.ts: the GL state recorder, the cases, the fuzz, and the comparison. It runs inside a headless
 * WebGL2 page (SwiftShader) against a three namespace handed in (the PATCHED three from tools/lib/three-texonly.ts, or the PRISTINE one), so nothing here
 * imports `three` as a value. The pure parts (compare, hash, the RNG) are checked in tests/verify-three-texonly-logic.ts.
 *
 * For one case and one mode the page builds a scene, renders it, and at EVERY draw call records the GL state the draw sees: the current program (labelled
 * by first use), the value of every active uniform (gl.getUniform, so struct and array members too), the TEXTURE_BINDING_2D and cube binding of sixteen
 * texture units, the bound framebuffer and the viewport. After every render() it reads the pixels back. Modes: `pristine` (unpatched three), `off` (patched,
 * flag off), `on` (flag on), `verify` (flag on and verify on). The contract is that all four record the same sequence, draw for draw and pixel for pixel,
 * and that `on` took the texture-only path exactly as often as the case says (an equality check that never skips proves nothing).
 */
import type * as THREE from 'three';

export type Mode = 'pristine' | 'off' | 'on' | 'verify';
export type Three = typeof THREE;

export interface DrawRecord { program: number; uniforms: Record<string, unknown>; textures: Array<[number, number]>; framebuffer: number; viewport: number[] }
export interface CaseStats { skipped: number; full: number; eligibleVerified: number; violations: number; reasons: Record<string, number>; log: unknown[] }
export interface CaseRun { draws: DrawRecord[]; pixels: string[]; lit: number[]; stats: CaseStats | null; error: string | null }

export interface CaseDef {
  readonly name: string;
  /** Texture-only draws the `on` run must make: an exact count, or a minimum. */
  readonly skipped: { readonly exact?: number; readonly min?: number };
  /** Build and render. `c.render` renders and reads the pixels back. */
  run(c: Ctx): void;
}

export interface Ctx {
  readonly T: Three;
  readonly renderer: THREE.WebGLRenderer;
  render(scene: THREE.Object3D, camera: THREE.Camera): void;
  /** Render once (compiles every program, sets every material's version) and zero the patch's counters, so the next render is a steady-state frame. */
  warm(scene: THREE.Object3D, camera: THREE.Camera): void;
}

// ------------------------------------------------------------------------------------------------ pure helpers

/** Deterministic PRNG (mulberry32): the fuzz cases are the same sequence in every mode and every run. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Two 32-bit FNV-1a passes (the second over the bytes reversed in stride): a 64-bit-ish fingerprint of a pixel buffer. */
export function hashBytes(b: Uint8Array): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < b.length; i++) {
    h1 = Math.imul(h1 ^ b[i], 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ b[b.length - 1 - i], 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

/** The first difference between two runs of one case ('' when identical): draw count, then each draw's state, then the pixels. */
export function firstDifference(a: CaseRun, b: CaseRun): string {
  if (a.error || b.error) return `error: ${a.error ?? b.error}`;
  if (a.draws.length !== b.draws.length) return `draw count ${a.draws.length} vs ${b.draws.length}`;
  for (let i = 0; i < a.draws.length; i++) {
    const x = a.draws[i], y = b.draws[i];
    if (x.program !== y.program) return `draw ${i}: program ${x.program} vs ${y.program}`;
    if (x.framebuffer !== y.framebuffer) return `draw ${i}: framebuffer ${x.framebuffer} vs ${y.framebuffer}`;
    if (JSON.stringify(x.viewport) !== JSON.stringify(y.viewport)) return `draw ${i}: viewport differs`;
    if (JSON.stringify(x.textures) !== JSON.stringify(y.textures)) return `draw ${i}: texture bindings ${JSON.stringify(x.textures)} vs ${JSON.stringify(y.textures)}`;
    for (const k of new Set([...Object.keys(x.uniforms), ...Object.keys(y.uniforms)])) {
      if (JSON.stringify(x.uniforms[k]) !== JSON.stringify(y.uniforms[k])) return `draw ${i}: uniform ${k} ${JSON.stringify(x.uniforms[k])} vs ${JSON.stringify(y.uniforms[k])}`;
    }
  }
  if (a.pixels.length !== b.pixels.length) return `render count ${a.pixels.length} vs ${b.pixels.length}`;
  for (let i = 0; i < a.pixels.length; i++) if (a.pixels[i] !== b.pixels[i]) return `pixels of render ${i} differ (${a.pixels[i]} vs ${b.pixels[i]})`;
  return '';
}

export interface CaseVerdict { name: string; ok: boolean; problems: string[]; skipped: number; draws: number; lit: number }

/** The verdict for one case from its four runs (any may be missing when the page was told to run fewer modes). */
export function judge(def: Pick<CaseDef, 'name' | 'skipped'>, runs: Partial<Record<Mode, CaseRun>>): CaseVerdict {
  const problems: string[] = [];
  const base = runs.off;
  if (!base) throw new Error('judge: the off run is the baseline and is required');
  for (const m of ['pristine', 'on', 'verify'] as const) {
    const r = runs[m];
    if (!r) continue;
    const d = firstDifference(base, r);
    if (d) problems.push(`${m} differs from off: ${d}`);
  }
  if (base.error) problems.push(`off run failed: ${base.error}`);
  if (base.draws.length === 0) problems.push('the case drew nothing');
  // A render that is one flat colour proves nothing about pixels.
  if (base.lit.every((n) => n < 4)) problems.push('every render is (nearly) one flat colour');
  if (base.stats && base.stats.skipped !== 0) problems.push(`flag off but ${base.stats.skipped} draws were texture-only`);
  const on = runs.on?.stats;
  if (runs.on && !on) problems.push('the on run reported no stats (is this the patched three?)');
  if (on) {
    if (def.skipped.exact !== undefined && on.skipped !== def.skipped.exact) problems.push(`expected exactly ${def.skipped.exact} texture-only draws, got ${on.skipped} (reasons ${JSON.stringify(on.reasons)})`);
    if (def.skipped.min !== undefined && on.skipped < def.skipped.min) problems.push(`expected at least ${def.skipped.min} texture-only draws, got ${on.skipped} (reasons ${JSON.stringify(on.reasons)})`);
    if (on.violations !== 0) problems.push(`on run logged ${on.violations} contract violations`);
  }
  const v = runs.verify?.stats;
  if (runs.verify && !v) problems.push('the verify run reported no stats');
  if (v) {
    if (v.skipped !== 0) problems.push(`verify mode skipped ${v.skipped} draws (it must run the full path)`);
    if (on && v.eligibleVerified !== on.skipped) problems.push(`verify judged ${v.eligibleVerified} draws eligible but the on run skipped ${on.skipped}`);
    if (v.violations !== 0) problems.push(`verify found ${v.violations} contract violations: ${JSON.stringify(v.log.slice(0, 3))}`);
  }
  return { name: def.name, ok: problems.length === 0, problems, skipped: on?.skipped ?? 0, draws: base.draws.length, lit: Math.max(...base.lit, 0) };
}

// ------------------------------------------------------------------------------------------------ the recorder

const TEX_UNITS = 16;

/** Wrap a context's draw calls so every draw records the GL state it sees. Call `take()` after a case for its records. */
export function instrument(gl: WebGL2RenderingContext): { take(): DrawRecord[]; reset(): void } {
  let records: DrawRecord[] = [];
  const progLabels = new Map<WebGLProgram, number>();
  const texLabels = new Map<WebGLTexture, number>();
  const fbLabels = new Map<WebGLFramebuffer, number>();
  const uniformLists = new WeakMap<WebGLProgram, Array<{ name: string; loc: WebGLUniformLocation }>>();
  const label = <K>(m: Map<K, number>, k: K | null): number => { if (k === null) return -1; let n = m.get(k); if (n === undefined) { n = m.size; m.set(k, n); } return n; };

  const listFor = (p: WebGLProgram): Array<{ name: string; loc: WebGLUniformLocation }> => {
    let l = uniformLists.get(p);
    if (l) return l;
    l = [];
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) as number;
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(p, i);
      if (!info) continue;
      const base = info.name.replace(/\[0\]$/, '');
      for (let k = 0; k < info.size; k++) {
        const name = info.size > 1 || info.name.endsWith('[0]') ? `${base}[${k}]` : info.name;
        const loc = gl.getUniformLocation(p, name);
        if (loc) l.push({ name, loc });
      }
    }
    uniformLists.set(p, l);
    return l;
  };

  const snapshot = (): void => {
    const prog = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null;
    const uniforms: Record<string, unknown> = {};
    if (prog) {
      for (const { name, loc } of listFor(prog)) {
        const v = gl.getUniform(prog, loc) as unknown;
        uniforms[name] = ArrayBuffer.isView(v) ? Array.from(v as unknown as ArrayLike<number>) : v;
      }
    }
    const active = gl.getParameter(gl.ACTIVE_TEXTURE) as number;
    const textures: Array<[number, number]> = [];
    for (let u = 0; u < TEX_UNITS; u++) {
      gl.activeTexture(gl.TEXTURE0 + u);
      textures.push([label(texLabels, gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null), label(texLabels, gl.getParameter(gl.TEXTURE_BINDING_CUBE_MAP) as WebGLTexture | null)]);
    }
    gl.activeTexture(active);
    records.push({
      program: label(progLabels, prog), uniforms, textures,
      framebuffer: label(fbLabels, gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null),
      viewport: Array.from(gl.getParameter(gl.VIEWPORT) as Int32Array),
    });
  };

  const g = gl as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const fn of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements']) {
    const orig = g[fn].bind(gl);
    g[fn] = (...a: unknown[]) => { snapshot(); return orig(...a); };
  }

  return {
    take: () => { const r = records; records = []; return r; },
    reset: () => { records = []; progLabels.clear(); texLabels.clear(); fbLabels.clear(); },
  };
}

// ------------------------------------------------------------------------------------------------ scene helpers

const SIZE = 64;
const COLORS = [0xff8844, 0x44aaff, 0x88ff44];

function texture(T: Three, seed: number): THREE.DataTexture {
  const r = rng(seed * 7919 + 13);
  const data = new Uint8Array(4 * 4);
  for (let i = 0; i < 4; i++) { data[i * 4] = 40 + Math.floor(r() * 200); data[i * 4 + 1] = 40 + Math.floor(r() * 200); data[i * 4 + 2] = 40 + Math.floor(r() * 200); data[i * 4 + 3] = 255; }
  const t = new T.DataTexture(data, 2, 2, T.RGBAFormat);
  t.magFilter = T.NearestFilter; t.minFilter = T.NearestFilter; t.generateMipmaps = false;
  t.colorSpace = T.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

/** An alpha texture: opaque in two texels, 0.2 in the others, so alphaTest 0.5 cuts a visible pattern. */
function alphaTexture(T: Three, seed: number): THREE.DataTexture {
  const data = new Uint8Array(4 * 4);
  for (let i = 0; i < 4; i++) { data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = (i + seed) % 2 === 0 ? 255 : 50; data[i * 4 + 3] = 255; }
  const t = new T.DataTexture(data, 2, 2, T.RGBAFormat);
  t.magFilter = T.NearestFilter; t.minFilter = T.NearestFilter; t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
}

function camera(T: Three, shift = 0): THREE.OrthographicCamera {
  const c = new T.OrthographicCamera(-1 + shift, 1 + shift, 1, -1, 0.1, 10);
  c.position.set(0, 0, 5);
  c.updateMatrixWorld(true);
  return c;
}

/** A scene with the lights every lit program wants. */
function litScene(T: Three): THREE.Scene {
  const s = new T.Scene();
  s.add(new T.AmbientLight(0x6070a0, 1.2));
  const d = new T.DirectionalLight(0xfff0e0, 1.5);
  d.position.set(1, 2, 3);
  s.add(d);
  return s;
}

/** Quad `slot` of a 4x4 grid, drawn `order`-th (renderOrder decides the draw order, so material ids never do). */
function quad(T: Three, mat: THREE.Material, slot: number, order: number, scene: THREE.Object3D): THREE.Mesh {
  const m = new T.Mesh(new T.PlaneGeometry(0.42, 0.42), mat);
  m.position.set(-0.75 + (slot % 4) * 0.5, 0.75 - Math.floor(slot / 4) * 0.5, 0);
  m.renderOrder = order;
  m.frustumCulled = false;
  scene.add(m);
  return m;
}

const lambert = (T: Three, p: THREE.MeshLambertMaterialParameters): THREE.MeshLambertMaterial => new T.MeshLambertMaterial(p);

/** A shader patch with a per-material float, a shared vec3 and (optionally) a sampler, like RetailLighting's uniforms. */
function withCustomUniforms(T: Three, m: THREE.MeshLambertMaterial, own: { value: number }, shared: { value: THREE.Vector3 }, sampler?: { value: THREE.Texture }): void {
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uTint = own;
    shader.uniforms.uBias = shared;
    if (sampler) shader.uniforms.uDetail = sampler;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nuniform float uTint;\nuniform vec3 uBias;\n${sampler ? 'uniform sampler2D uDetail;\n' : ''}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\ndiffuseColor.rgb = diffuseColor.rgb * uTint + uBias${sampler ? ' * texture2D( uDetail, vMapUv ).r' : ''};`);
  };
  m.customProgramCacheKey = () => `tint${sampler ? 'S' : ''}`;
}

/**
 * A shader patch that adds samplers (and companion uniforms) through onBeforeCompile, the pattern of models/RetailLighting.ts (the detail map) and of
 * dreamweave/gfx/shadows/receiver.ts (the sun shadow map dwShMap0, a sampler2DShadow): `uniforms` are put into shader.uniforms by reference (a shared
 * object stays shared across materials), `decl` is declared after <common> and `body` runs after <color_fragment> (where vMapUv exists).
 */
function withSamplers(T: Three, m: THREE.MeshLambertMaterial, key: string, uniforms: Record<string, { value: unknown }>, decl: string, body: string): void {
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>\n${decl}`).replace('#include <color_fragment>', `#include <color_fragment>\n${body}`);
  };
  m.customProgramCacheKey = () => key;
}

const DETAIL_DECL = 'uniform sampler2D acDetailMap;\nuniform vec2 acDetailTiling;\nuniform float acDetailOn;';
const DETAIL_BODY = 'diffuseColor.rgb *= mix( vec3( 1.0 ), 0.4 + texture2D( acDetailMap, vMapUv * acDetailTiling ).rgb, acDetailOn );';
const SHADOW_DECL = 'uniform sampler2DShadow dwShMap0;\nuniform mat4 dwShMatrix;\nuniform vec4 dwShTexel;';
const SHADOW_BODY = 'diffuseColor.rgb *= 0.5 + 0.5 * texture( dwShMap0, vec3( vMapUv, 0.45 ) ); diffuseColor.rgb *= 1.0 + 0.0001 * ( dwShTexel.x + dwShMatrix[ 0 ][ 0 ] );';

/** A depth texture with a comparison function, filled by a real render into a render target (the sun shadow pass's shape): a sampler2DShadow's value. */
function shadowMap(T: Three, renderer: THREE.WebGLRenderer): THREE.DepthTexture {
  const dt = new T.DepthTexture(16, 16);
  dt.compareFunction = T.LessEqualCompare;
  dt.minFilter = T.LinearFilter; dt.magFilter = T.LinearFilter;
  const rt = new T.WebGLRenderTarget(16, 16, { depthTexture: dt });
  const s = new T.Scene();
  const m = new T.Mesh(new T.PlaneGeometry(1.2, 1.2), new T.MeshBasicMaterial({ color: 0xffffff }));
  m.position.z = -0.2; m.rotation.x = 0.7; s.add(m);
  const prev = renderer.getRenderTarget();
  renderer.setRenderTarget(rt); renderer.render(s, camera(T)); renderer.setRenderTarget(prev);
  return dt;
}

// ------------------------------------------------------------------------------------------------ the cases

/** Draw `n` quads, material i % mats.length, in order. */
function chain(T: Three, scene: THREE.Object3D, mats: THREE.Material[], n: number): THREE.Mesh[] {
  return Array.from({ length: n }, (_, i) => quad(T, mats[i % mats.length], i, i, scene));
}

const same = (T: Three, k: number, extra: THREE.MeshLambertMaterialParameters = {}): THREE.MeshLambertMaterial[] =>
  Array.from({ length: k }, (_, i) => lambert(T, { color: COLORS[0], map: texture(T, i + 1), ...extra }));

export const CASES: readonly CaseDef[] = [
  {
    // Six materials, same program and state, six textures, drawn A B C D E F A B C D E F: every switch after the first is texture-only.
    name: 'texture-only pairs (Lambert, lit)', skipped: { exact: 11 },
    run: ({ T, render, warm }) => { const s = litScene(T); chain(T, s, same(T, 6), 12); const c = camera(T); warm(s, c); render(s, c); },
  },
  {
    name: 'texture-only pairs (Basic)', skipped: { exact: 7 },
    run: ({ T, render, warm }) => {
      const s = new T.Scene();
      chain(T, s, Array.from({ length: 4 }, (_, i) => new T.MeshBasicMaterial({ color: COLORS[1], map: texture(T, i + 20) })), 8);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    // The object's receiveShadow flips between draws: three syncs it outside the refresh, the patch must too.
    name: 'receiveShadow alternates between objects', skipped: { exact: 7 },
    run: ({ T, render, warm }) => { const s = litScene(T); chain(T, s, same(T, 4), 8).forEach((m, i) => { m.receiveShadow = i % 2 === 1; }); const c = camera(T); warm(s, c); render(s, c); },
  },
  {
    // The third material turns blue in its own onBeforeRender, before setProgram: its draw and every later one must upload it.
    name: 'colour changed mid-frame', skipped: { exact: 5 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const mats = same(T, 5);
      mats[2].onBeforeRender = () => { mats[2].color.setHex(0x2244ff); };
      chain(T, s, mats, 10);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    name: 'emissive and emissiveIntensity changed mid-frame', skipped: { exact: 1 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const mats = same(T, 5, { emissive: new T.Color(0x101010) });
      mats[1].onBeforeRender = () => { mats[1].emissiveIntensity = 3; };
      mats[3].onBeforeRender = () => { mats[3].emissive.setHex(0x404000); };
      chain(T, s, mats, 10);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    name: 'opacity differs between materials (opaque pass)', skipped: { exact: 3 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const mats = same(T, 4);
      mats[1].opacity = 0.5; mats[2].opacity = 0.5;
      chain(T, s, mats, 8);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    // alphaTest stays above 0 (no program change) but moves in onBeforeRender: M0 full, M1 full (changed), M2 full (vs M1's), M3 skips.
    name: 'alphaTest changed in onBeforeRender', skipped: { exact: 1 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const at = alphaTexture(T, 0);
      const mats = Array.from({ length: 4 }, (_, i) => lambert(T, { color: COLORS[2], map: texture(T, i + 40), alphaMap: at, alphaTest: 0.5 }));
      mats[1].onBeforeRender = () => { mats[1].alphaTest = 0.25; };
      chain(T, s, mats, 4);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    // map offset: M1 and M2 share a transform that differs from M0's and M3's rotation: M0 full, M1 full, M2 skips, M3 full, M4 skips.
    name: 'texture offset and rotation', skipped: { exact: 2 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const mats = same(T, 5);
      mats[1].map!.offset.set(0.25, 0); mats[2].map!.offset.set(0.25, 0);
      mats[3].map!.offset.set(0.25, 0); mats[3].map!.rotation = 0.5; mats[4].map!.offset.set(0.25, 0); mats[4].map!.rotation = 0.5;
      chain(T, s, mats, 5);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    name: 'texture transform with matrixAutoUpdate off', skipped: { exact: 4 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const mats = same(T, 4);
      for (const [i, m] of mats.entries()) { m.map!.matrixAutoUpdate = false; m.map!.matrix.set(1, 0, 0.1 * (i >> 1), 0, 1, 0, 0, 0, 1); }
      chain(T, s, mats, 8);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    // Two samplers (map and alphaMap) per material: unit order and bindings must come out the same as the full upload leaves them.
    name: 'map and alphaMap (two samplers)', skipped: { exact: 5 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const mats = Array.from({ length: 3 }, (_, i) => lambert(T, { color: COLORS[1], map: texture(T, i + 60), alphaMap: alphaTexture(T, i), alphaTest: 0.5 }));
      chain(T, s, mats, 6);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    // Only the alphaMap's transform differs (offset 0, .5, .5, 0): M0 full, M1 full, M2 skips, M3 full, then M0 skips against M3's equal transform, and so on.
    name: 'alphaMap transform differs', skipped: { exact: 3 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const mats = Array.from({ length: 4 }, (_, i) => {
        const am = alphaTexture(T, i);
        am.offset.set(i === 1 || i === 2 ? 0.5 : 0, 0);
        return lambert(T, { color: COLORS[1], map: texture(T, i + 80), alphaMap: am, alphaTest: 0.5 });
      });
      chain(T, s, mats, 8);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    // A per-material float (own object), a shared vec3, equal and unequal values: M1 equals M0 (skip), M2 differs (full), M3 equals M2 (skip),
    // M4's onBeforeRender changes the SHARED vec3, so it differs from the snapshot (full).
    name: 'custom uniforms (own float, shared vec3)', skipped: { exact: 2 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const shared = { value: new T.Vector3(0.1, 0.1, 0.1) };
      const mats = same(T, 5);
      const vals = [1, 1, 0.5, 0.5, 0.5];
      mats.forEach((m, i) => withCustomUniforms(T, m, { value: vals[i] }, shared));
      mats[4].onBeforeRender = () => { shared.value.x = shared.value.x === 0.1 ? 0.3 : 0.1; };
      chain(T, s, mats, 5);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    // A custom SAMPLER, one uniform object shared by every material (the detail map of RetailLighting): the skip replays it, so the shared sampler no longer
    // keeps the program ineligible. 8 draws after the warm render: the first of the render is full (a new render() changes the camera), 7 skip.
    name: 'custom sampler, shared uniform object', skipped: { exact: 7 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const detail = { value: texture(T, 99) as THREE.Texture };
      const tiling = { value: new T.Vector2(3, 3) };
      const on = { value: 1 };
      const mats = same(T, 4);
      mats.forEach((m) => withSamplers(T, m, 'sharedDetail', { acDetailMap: detail, acDetailTiling: tiling, acDetailOn: on }, DETAIL_DECL, DETAIL_BODY));
      chain(T, s, mats, 8);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    // A custom sampler with its OWN uniform object and its own texture per material: the skip must bind each material's own texture (the one thing that
    // differs between the draws), in the unit the full upload would give it.
    name: 'custom sampler, per-material uniform and texture', skipped: { exact: 7 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const tiling = { value: new T.Vector2(2, 2) };
      const on = { value: 1 };
      const mats = same(T, 4);
      mats.forEach((m, i) => withSamplers(T, m, 'ownDetail', { acDetailMap: { value: texture(T, 110 + i) }, acDetailTiling: tiling, acDetailOn: on }, DETAIL_DECL, DETAIL_BODY));
      chain(T, s, mats, 8);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    // The shared sampler's VALUE changes: inside a frame (a material's onBeforeRender, as a frame hook would) and between renders. The replay uploads whatever
    // the uniform holds when the draw happens, as the full upload does, so nothing may be skipped wrongly or bound stale.
    name: 'custom sampler value swapped mid-frame and between renders', skipped: { exact: 14 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const a = texture(T, 120), b = texture(T, 121);
      const detail = { value: a as THREE.Texture };
      const tiling = { value: new T.Vector2(3, 3) };
      const on = { value: 1 };
      const mats = same(T, 4);
      mats.forEach((m) => withSamplers(T, m, 'swapDetail', { acDetailMap: detail, acDetailTiling: tiling, acDetailOn: on }, DETAIL_DECL, DETAIL_BODY));
      mats[2].onBeforeRender = () => { detail.value = detail.value === a ? b : a; };
      chain(T, s, mats, 8);
      const c = camera(T); warm(s, c);
      render(s, c);
      detail.value = b;
      render(s, c);
    },
  },
  {
    // A detail map whose per-material TILING differs (3 3 5 5 3 3 5 5): the sampler is replayed, the tiling is a custom uniform compared by value, so a
    // draw skips only when its tiling equals the previous draw's: draws 1, 3, 5 and 7.
    name: 'detail map with per-material tiling', skipped: { exact: 4 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const detail = { value: texture(T, 130) as THREE.Texture };
      const on = { value: 1 };
      const mats = same(T, 8);
      mats.forEach((m, i) => withSamplers(T, m, 'tileDetail', { acDetailMap: detail, acDetailTiling: { value: new T.Vector2(i >> 1 & 1 ? 5 : 3, 3) }, acDetailOn: on }, DETAIL_DECL, DETAIL_BODY));
      chain(T, s, mats, 8);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    // The sun shadow map as DreamWeave builds it (receiver.ts): a shared sampler2DShadow dwShMap0 holding a real depth texture, plus its matrix and texel
    // uniforms, on materials whose meshes alternate receiveShadow. Draws 1..7 skip.
    name: 'sun shadow map sampler (dwShMap0 pattern), receiveShadow alternating', skipped: { exact: 7 },
    run: ({ T, render, warm, renderer }) => {
      const s = litScene(T);
      const dwShMap0 = { value: shadowMap(T, renderer) as THREE.Texture };
      const dwShMatrix = { value: new T.Matrix4().makeScale(0.5, 0.5, 0.5) };
      const dwShTexel = { value: new T.Vector4(1 / 16, 1 / 16, 16, 16) };
      const mats = same(T, 4);
      mats.forEach((m) => withSamplers(T, m, 'sunShadow', { dwShMap0, dwShMatrix, dwShTexel }, SHADOW_DECL, SHADOW_BODY));
      chain(T, s, mats, 8).forEach((m, i) => { m.receiveShadow = i % 3 !== 0; });
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    // Four samplers on one program (map, alphaMap, the detail map, dwShMap0): every unit the full upload allocates must come out the same, in list order.
    // 6 draws, the first full.
    name: 'four samplers: map, alphaMap, detail map, dwShMap0', skipped: { exact: 5 },
    run: ({ T, render, warm, renderer }) => {
      const s = litScene(T);
      const detail = { value: texture(T, 140) as THREE.Texture };
      const tiling = { value: new T.Vector2(3, 3) };
      const on = { value: 1 };
      const dwShMap0 = { value: shadowMap(T, renderer) as THREE.Texture };
      const dwShMatrix = { value: new T.Matrix4() };
      const dwShTexel = { value: new T.Vector4(1 / 16, 1 / 16, 16, 16) };
      const mats = Array.from({ length: 3 }, (_, i) => {
        const m = lambert(T, { color: COLORS[2], map: texture(T, 150 + i), alphaMap: alphaTexture(T, i), alphaTest: 0.5 });
        withSamplers(T, m, 'fourSamplers', { acDetailMap: detail, acDetailTiling: tiling, acDetailOn: on, dwShMap0, dwShMatrix, dwShTexel }, `${DETAIL_DECL}\n${SHADOW_DECL}`, `${DETAIL_BODY}\n${SHADOW_BODY}`);
        return m;
      });
      chain(T, s, mats, 6);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    // L0 L1 (Lambert, skip) B0 (Basic: program switch) L2 (back: program switch) L3 (skip) N0 (Lambert without a map: other program) L4.
    name: 'program switches in the run', skipped: { exact: 2 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const L = same(T, 5);
      const B = new T.MeshBasicMaterial({ color: COLORS[0], map: texture(T, 70) });
      const N = lambert(T, { color: COLORS[0] });
      const order = [L[0], L[1], B, L[2], L[3], N, L[4]];
      order.forEach((m, i) => quad(T, m, i, i, s));
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    // A Phong material (never modelled) between Lambert runs: its refresh must drop the snapshot, whatever program it uses.
    name: 'an unmodelled material in the run', skipped: { exact: 2 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const L = same(T, 5);
      const P = new T.MeshPhongMaterial({ color: COLORS[0], map: texture(T, 71) });
      const order = [L[0], L[1], P, L[2], L[3]];
      order.forEach((m, i) => quad(T, m, i, i, s));
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    name: 'envMap (a sampler the patch does not replay)', skipped: { exact: 0 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const cubeRT = new T.WebGLCubeRenderTarget(4);
      const mats = same(T, 4, { envMap: cubeRT.texture });
      chain(T, s, mats, 8);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    name: 'fog: colour, near and far changed mid-frame', skipped: { exact: 7 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      s.fog = new T.Fog(0x8899aa, 2, 20);
      const mats = same(T, 6);
      const f = s.fog as THREE.Fog;
      mats[2].onBeforeRender = () => { f.color.setHex(f.color.getHex() === 0x8899aa ? 0xaa9988 : 0x8899aa); };
      mats[4].onBeforeRender = () => { f.near = f.near === 2 ? 3 : 2; };
      chain(T, s, mats, 12);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    name: 'toneMappingExposure changed mid-frame', skipped: { exact: 7 },
    run: ({ T, render, warm, renderer }) => {
      renderer.toneMapping = T.ACESFilmicToneMapping;
      const s = litScene(T);
      const mats = same(T, 5);
      mats[2].onBeforeRender = () => { renderer.toneMappingExposure = renderer.toneMappingExposure === 1 ? 1.7 : 1; };
      chain(T, s, mats, 10);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    // Two render() calls with the same camera, then a third with another camera: the first draw of each render is a full refresh.
    name: 'several render() calls and a camera switch', skipped: { exact: 21 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      chain(T, s, same(T, 4), 8);
      const c1 = camera(T);
      warm(s, c1); render(s, c1); render(s, c1); render(s, camera(T, 0.05));
    },
  },
  {
    // The same render again after the textures of two materials were swapped between frames.
    name: 'textures swapped between frames', skipped: { exact: 14 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const mats = same(T, 4);
      chain(T, s, mats, 8);
      const c = camera(T);
      warm(s, c);
      render(s, c);
      const t = mats[0].map; mats[0].map = mats[2].map; mats[2].map = t;
      render(s, c);
    },
  },
  {
    // A nested render() to a render target from inside an onBeforeRender (what a mirror does) changes camera, target and the current material.
    // Main frame: d0 full, d1 skips, d2 (after the nested render) full because the camera changed, d3..d7 skip = 6. The 3 nested draws skip none: the trace
    // of one run shows the side scene's materials report needsProgramChange on their 2nd and 3rd draw (three's own lights-version bookkeeping for the
    // nested render state; not examined further), so the nested draws do not qualify.
    name: 'nested render to a target inside onBeforeRender', skipped: { exact: 6 },
    run: ({ T, render, warm, renderer }) => {
      const s = litScene(T);
      const side = litScene(T);
      chain(T, side, same(T, 3), 3);
      const rt = new T.WebGLRenderTarget(16, 16);
      const sideCam = camera(T, 0.3);
      const mats = same(T, 6);
      mats[2].onBeforeRender = () => { const prev = renderer.getRenderTarget(); renderer.setRenderTarget(rt); renderer.render(side, sideCam); renderer.setRenderTarget(prev); };
      chain(T, s, mats, 8);
      const c = camera(T); warm(s, c); render(s, c);
      rt.dispose();
    },
  },
  {
    // F1 (review of #271): refreshUniformsCommon writes mapTransform only while material.map is set, so a program that still lists the uniform uploads the
    // material's STALE transform after `map = null` without needsUpdate. Two materials with different stale transforms must not be taken for equal.
    // Draws after the warm render: M0 full, M1 (stale transform differs) must be full, so nothing skips.
    name: 'map nulled without needsUpdate (stale mapTransform)', skipped: { exact: 0 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const mats = [0, 0.25].map((x, i) => { const t = texture(T, i + 90); t.offset.set(x, 0); return lambert(T, { color: COLORS[0], map: t }); });
      chain(T, s, mats, 4);
      const c = camera(T); warm(s, c);
      for (const m of mats) m.map = null;
      render(s, c);
    },
  },
  {
    // F1, alphaMap twin of the case above: alphaMapTransform is written only while material.alphaMap is set.
    name: 'alphaMap nulled without needsUpdate (stale alphaMapTransform)', skipped: { exact: 0 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const mats = [0, 0.5].map((x, i) => { const t = alphaTexture(T, i); t.offset.set(x, 0); return lambert(T, { color: COLORS[1], map: texture(T, i + 95), alphaMap: t, alphaTest: 0.5 }); });
      chain(T, s, mats, 4);
      const c = camera(T); warm(s, c);
      for (const m of mats) m.alphaMap = null;
      render(s, c);
    },
  },
  {
    // F1: refreshFogUniforms writes the fog uniforms only while `fog && material.fog === true`. Each material's stale fog values differ (the fog changes in the
    // onBeforeRender of the second material during the warm render only); after `material.fog = false` without needsUpdate the program still lists fogColor.
    name: 'fog turned off without needsUpdate (stale fog uniforms)', skipped: { exact: 0 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const fog = new T.Fog(0x8899aa, 2, 20);
      s.fog = fog;
      const mats = same(T, 2);
      let armed = true;
      mats[0].onBeforeRender = () => { if (armed) { fog.color.setHex(0x8899aa); fog.near = 2; } };
      mats[1].onBeforeRender = () => { if (armed) { fog.color.setHex(0xaa9988); fog.near = 4; } };
      chain(T, s, mats, 4);
      const c = camera(T); warm(s, c);
      armed = false;
      for (const m of mats) m.fog = false;
      render(s, c);
    },
  },
  {
    // F2: a Lambert that receives shadows lists the shadow MATRIX uniforms (directionalShadowMatrix, ...), which are in UniformsLib.lights but not among the
    // light uniforms three skips, so the list is ineligible. (The shadow MAP samplers are not in the list at all: three sets them itself, before the hook.)
    name: 'shadow-receiving Lambert (never texture-only)', skipped: { exact: 0 },
    run: ({ T, render, warm, renderer }) => {
      renderer.shadowMap.enabled = true;
      const s = litScene(T);
      (s.children[1] as THREE.DirectionalLight).castShadow = true;
      const meshes = chain(T, s, same(T, 3), 6);
      for (const m of meshes) { m.receiveShadow = true; m.castShadow = true; }
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    // F3: BatchedMesh and InstancedMesh draws (pre-allocated batching texture unit, instancing attributes) with a shared id-switch chain per program.
    name: 'BatchedMesh and InstancedMesh', skipped: { exact: 2 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const mats = same(T, 4);
      let order = 0;
      for (const [i, m] of mats.entries()) {
        const geo = new T.PlaneGeometry(0.42, 0.42);
        const mx = new T.Matrix4().makeTranslation(-0.5 + i * 0.3, i < 2 ? 0.4 : -0.4, 0);
        if (i < 2) {
          const b = new T.BatchedMesh(2, 8, 12, m);
          const id = b.addInstance(b.addGeometry(geo));
          b.setMatrixAt(id, mx);
          b.perObjectFrustumCulled = false; b.sortObjects = false; b.frustumCulled = false; b.renderOrder = order++;
          s.add(b);
        } else {
          const im = new T.InstancedMesh(geo, m, 2);
          im.setMatrixAt(0, mx);
          im.setMatrixAt(1, new T.Matrix4().makeTranslation(-0.5 + i * 0.3, 0, 0));
          im.frustumCulled = false; im.renderOrder = order++;
          s.add(im);
        }
      }
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    // F3: a nested render() inside onBeforeRender that uses the SAME camera object as the outer render.
    name: 'nested render with the same camera object', skipped: { exact: 6 },
    run: ({ T, render, warm, renderer }) => {
      const s = litScene(T);
      const side = litScene(T);
      chain(T, side, same(T, 3), 3);
      const rt = new T.WebGLRenderTarget(16, 16);
      const c = camera(T);
      const mats = same(T, 6);
      mats[2].onBeforeRender = () => { const prev = renderer.getRenderTarget(); renderer.setRenderTarget(rt); renderer.render(side, c); renderer.setRenderTarget(prev); };
      chain(T, s, mats, 8);
      warm(s, c); render(s, c);
      rt.dispose();
    },
  },
  {
    // F3: two scenes with different light counts, rendered alternately, drawing from the same materials (the programs change with the light state).
    name: 'alternating scenes with different lights', skipped: { exact: 16 },
    run: ({ T, render, warm }) => {
      const a = litScene(T);
      const b = litScene(T);
      b.add(new T.PointLight(0xffaa66, 20, 8));
      const d = new T.DirectionalLight(0x88aaff, 0.8); d.position.set(-2, 1, 3); b.add(d);
      const mats = same(T, 4);
      chain(T, a, mats, 8);
      chain(T, b, mats, 8);
      const c = camera(T); warm(a, c);
      render(b, c); render(a, c); render(b, c); render(a, c);
    },
  },
  {
    name: 'global clipping plane (never texture-only)', skipped: { exact: 0 },
    run: ({ T, render, warm, renderer }) => {
      renderer.clippingPlanes = [new T.Plane(new T.Vector3(0, 1, 0), 0.9)];
      const s = litScene(T);
      chain(T, s, same(T, 4), 8);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    name: 'local clipping plane on one material (never texture-only)', skipped: { exact: 0 },
    run: ({ T, render, warm, renderer }) => {
      renderer.localClippingEnabled = true;
      const s = litScene(T);
      const mats = same(T, 4);
      mats[1].clippingPlanes = [new T.Plane(new T.Vector3(1, 0, 0), 0.4)];
      chain(T, s, mats, 8);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
  {
    // Two-sided transparent materials without forceSinglePass draw twice per object and bump the version each time: a program change on every draw.
    name: 'transparent double-sided (two passes, program change per draw)', skipped: { exact: 0 },
    run: ({ T, render, warm }) => {
      const s = litScene(T);
      const mats = same(T, 4, { transparent: true, side: T.DoubleSide, opacity: 0.8 });
      chain(T, s, mats, 8);
      const c = camera(T); warm(s, c); render(s, c);
    },
  },
];

/** Random scenes: a pool of materials of several programs, random draw orders, and random per-draw mutations, over several frames and two cameras. */
function fuzz(seed: number): CaseDef {
  return {
    name: `fuzz seed ${seed}`, skipped: { min: 0 },
    run: ({ T, render, renderer }) => {
      const r = rng(seed + 1);
      const pick = <X>(a: readonly X[]): X => a[Math.floor(r() * a.length)];
      const s = litScene(T);
      if (r() < 0.4) s.fog = new T.Fog(0x8899aa, 2, 20);
      if (r() < 0.3) renderer.toneMapping = T.ACESFilmicToneMapping;
      const shared = { value: new T.Vector3(0.1, 0.1, 0.1) };
      const fuzzDetail = { value: texture(T, 1000 + seed) as THREE.Texture };
      const fuzzTiling = { value: new T.Vector2(3, 3) };
      const fuzzOn = { value: 1 };
      const at = alphaTexture(T, seed);
      const mats: THREE.Material[] = [];
      // Mostly one program and one colour, so runs of texture-only switches happen; the rest keeps the other programs and colours in play.
      for (let i = 0; i < 10; i++) {
        const kind = pick([0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 4, 5, 5, 6]);
        const color = r() < 0.85 ? COLORS[0] : pick(COLORS);
        if (kind === 0) mats.push(lambert(T, { color, map: texture(T, seed * 31 + i) }));
        else if (kind === 1) mats.push(lambert(T, { color, map: texture(T, seed * 31 + i), alphaMap: at, alphaTest: 0.5 }));
        else if (kind === 2) mats.push(new T.MeshBasicMaterial({ color, map: texture(T, seed * 31 + i) }));
        else if (kind === 3) mats.push(lambert(T, { color }));
        else if (kind === 4) { const m = lambert(T, { color, map: texture(T, seed * 31 + i) }); withCustomUniforms(T, m, { value: pick([1, 0.5]) }, shared); mats.push(m); }
        else if (kind === 5) { const m = lambert(T, { color, map: texture(T, seed * 31 + i) }); withSamplers(T, m, 'fuzzDetail', { acDetailMap: fuzzDetail, acDetailTiling: fuzzTiling, acDetailOn: fuzzOn }, DETAIL_DECL, DETAIL_BODY); mats.push(m); }
        else { const m = lambert(T, { color, map: texture(T, seed * 31 + i) }); withSamplers(T, m, 'fuzzDetail', { acDetailMap: { value: texture(T, 2000 + seed * 31 + i) }, acDetailTiling: fuzzTiling, acDetailOn: fuzzOn }, DETAIL_DECL, DETAIL_BODY); mats.push(m); }
      }
      const mutations: Array<() => void> = [
        () => { (pick(mats) as THREE.MeshLambertMaterial).color?.setHex(pick(COLORS)); },
        () => { const m = pick(mats) as THREE.MeshLambertMaterial; if (m.emissive) m.emissive.setHex(pick([0, 0x101010, 0x303000])); },
        () => { const m = pick(mats) as THREE.MeshLambertMaterial; if (m.alphaTest > 0) m.alphaTest = pick([0.5, 0.25]); },
        () => { const m = pick(mats) as THREE.MeshLambertMaterial; if (m.map) m.map.offset.set(pick([0, 0.25]), 0); },
        () => { shared.value.setX(pick([0.1, 0.3])); },
        () => { fuzzDetail.value = texture(T, 3000 + Math.floor(r() * 4)); },
        () => { if (s.fog) (s.fog as THREE.Fog).color.setHex(pick([0x8899aa, 0xaa9988])); },
        () => { (pick(mats) as THREE.MeshLambertMaterial).opacity = pick([1, 0.5]); },
        () => { renderer.toneMappingExposure = pick([1, 1.4]); },
      ];
      const meshes: THREE.Mesh[] = [];
      for (let i = 0; i < 16; i++) meshes.push(quad(T, pick(mats), i, i, s));
      const cams = [camera(T), camera(T, 0.04)];
      for (let frame = 0; frame < 6; frame++) {
        // Re-deal the materials and the order, and arm a few meshes with a mutation that runs in the mesh's own onBeforeRender.
        meshes.forEach((m) => { m.material = pick(mats); m.renderOrder = Math.floor(r() * 100); m.receiveShadow = r() < 0.3; m.onBeforeRender = r() < 0.15 ? pick(mutations) : () => undefined; });
        render(s, pick(cams));
      }
    },
  };
}

export const FUZZ_SEEDS = 24;
export const ALL_CASES: readonly CaseDef[] = [...CASES, ...Array.from({ length: FUZZ_SEEDS }, (_, i) => fuzz(i))];

// ------------------------------------------------------------------------------------------------ the runner

export interface PageRunOptions { names?: string[] }

/** Every case in one mode, on one context. The renderer is shared by the cases (a real renderer lives long); each case resets its switches. */
export function runAll(T: Three, canvas: HTMLCanvasElement, mode: Mode, only: readonly string[] | null): Record<string, CaseRun> {
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: true, stencil: false, preserveDrawingBuffer: true }) as WebGL2RenderingContext | null;
  if (!gl) throw new Error('no WebGL2 context');
  const rec = instrument(gl);
  const renderer = new T.WebGLRenderer({ canvas, context: gl, antialias: false });
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  renderer.setClearColor(0x101820, 1);
  const out: Record<string, CaseRun> = {};
  const rw = renderer as unknown as { textureOnlySwitch?: boolean; textureOnlyVerify?: boolean; textureOnlyStats?: CaseStats; resetTextureOnlyStats?: () => void };
  const px = new Uint8Array(SIZE * SIZE * 4);
  const clear = [0x10, 0x18, 0x20];

  for (const def of ALL_CASES) {
    if (only && !only.some((n) => def.name.includes(n))) continue;
    rec.reset();
    const pixels: string[] = [], lit: number[] = [];
    let error: string | null = null;
    if (mode !== 'pristine') {
      rw.textureOnlySwitch = mode === 'on' || mode === 'verify';
      rw.textureOnlyVerify = mode === 'verify';
      rw.resetTextureOnlyStats!();
    }
    const ctx: Ctx = {
      T, renderer,
      warm: (scene, cam) => { ctx.render(scene, cam); if (mode !== 'pristine') rw.resetTextureOnlyStats!(); },
      render: (scene, cam) => {
        renderer.render(scene, cam);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.UNSIGNED_BYTE, px);
        pixels.push(hashBytes(px));
        let n = 0;
        for (let i = 0; i < px.length; i += 4) if (px[i] !== clear[0] || px[i + 1] !== clear[1] || px[i + 2] !== clear[2]) n++;
        lit.push(n);
      },
    };
    try { def.run(ctx); } catch (e) { error = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e); }
    // Put the renderer back to defaults for the next case.
    renderer.shadowMap.enabled = false; renderer.clippingPlanes = []; renderer.localClippingEnabled = false; renderer.toneMapping = T.NoToneMapping; renderer.toneMappingExposure = 1;
    renderer.setRenderTarget(null);
    const stats = mode === 'pristine' ? null : JSON.parse(JSON.stringify(rw.textureOnlyStats)) as CaseStats;
    out[def.name] = { draws: rec.take(), pixels, lit, stats, error };
  }
  return out;
}
