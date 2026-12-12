/**
 * Prints what three.js really does at the end of the fragment stage for the retail-lit programs the renderer builds, so
 * packages/acgl2's shaders copy the colour output transform and the fog from a capture, not from memory.
 *
 * Builds, through the stub-GL harness (tests/_harness/stubGl.ts), one object (Lambert + map), one landscape (Lambert + map,
 * kind 'landscape') and one clip-list object material exactly as the renderer does (applyRetailLighting), renders them under a
 * scene with THREE.Fog and a directional + ambient light, captures the sources handed to gl.shaderSource, and prints:
 *   - the retail outgoing-light block (from the retail light line to the end of main) of each fragment shader,
 *   - the `linearToOutputTexel` definition the renderer output colour space selects,
 *   - the fog lines of both stages.
 * `--json` prints the same as one JSON document (tests parse it). `--full` prints each whole fragment shader.
 *
 * Usage: npx tsx tools/acgl2-capture-three-programs.ts [--json] [--full] [--linear]
 *   --linear renders to a linear output colour space (renderer.outputColorSpace = LinearSRGBColorSpace) instead of sRGB.
 * Tools may import three; packages/acgl2 never does.
 */
import * as THREE from 'three';
import { applyRetailLighting } from '../packages/renderer/src/models/RetailLighting.js';
import { createStubRenderer } from '../tests/_harness/stubGl.ts';

export interface CapturedProgram {
  readonly name: string;
  readonly vertex: string;
  readonly fragment: string;
}

export interface CaptureOptions {
  /** Render to a linear output colour space instead of sRGB. */
  readonly linear?: boolean;
}

function textureFor(): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array(8 * 8 * 4).fill(200), 8, 8, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

/** Captured vertex + fragment sources for one material rendered under a fogged scene. */
export function captureProgram(name: string, material: THREE.Material, opts: CaptureOptions = {}): CapturedProgram {
  const { renderer, stub } = createStubRenderer(64, 64);
  if (opts.linear) renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  const sink: string[] = [];
  (stub.gl as unknown as { shaderSource: (s: unknown, src: string) => void }).shaderSource = (_s, src) => { sink.push(src); };
  const scene = new THREE.Scene();
  scene.add(new THREE.DirectionalLight(), new THREE.AmbientLight());
  scene.fog = new THREE.Fog(0x888888, 10, 100);
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(0, 2, 10);
  camera.lookAt(0, 0, 0);
  const geo = new THREE.BoxGeometry();
  scene.add(new THREE.Mesh(geo, material));
  renderer.render(scene, camera);
  renderer.dispose();
  if (sink.length < 2) throw new Error(`acgl2-capture-three-programs: ${name} produced ${sink.length} shader sources`);
  return { name, vertex: sink[0], fragment: sink[1] };
}

export function captureAll(opts: CaptureOptions = {}): CapturedProgram[] {
  const object = applyRetailLighting(new THREE.MeshLambertMaterial({ map: textureFor() }), 'object');
  const land = applyRetailLighting(new THREE.MeshLambertMaterial({ map: textureFor() }), 'landscape');
  const clip = applyRetailLighting(new THREE.MeshLambertMaterial({ map: textureFor() }), 'object');
  clip.transparent = true;
  clip.alphaTest = 100 / 255;
  return [
    captureProgram('object', object, opts),
    captureProgram('landscape', land, opts),
    captureProgram('object-clip-alphatest', clip, opts),
  ];
}

/** The lines of `src` between the first line containing `from` and the last line of main(). */
export function tailFrom(src: string, from: string): string {
  const lines = src.split('\n');
  const i = lines.findIndex((l) => l.includes(from));
  if (i < 0) return '';
  return lines.slice(i).join('\n').trim();
}

/** The `vec4 linearToOutputTexel( vec4 value ) { ... }` definition (the encode three picked for the renderer's output colour space). */
export function outputTexelFn(src: string): string {
  const i = src.indexOf('vec4 linearToOutputTexel');
  if (i < 0) return '';
  const j = src.indexOf('}', i);
  return src.slice(i, j + 1);
}

/** A top-level GLSL function definition starting at `signature` through its closing brace (brace-balanced), or ''. */
export function glslFunction(src: string, signature: string): string {
  const i = src.indexOf(signature);
  if (i < 0) return '';
  const open = src.indexOf('{', i);
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(i, j + 1);
  }
  return '';
}

/** The `#define` names present in the program's prefix that change the colour output (tone mapping, dithering, premultiplied alpha). */
export function outputDefines(src: string): string[] {
  return ['TONE_MAPPING', 'DITHERING', 'PREMULTIPLIED_ALPHA', 'OPAQUE', 'USE_FOG', 'FOG_EXP2', 'DOUBLE_SIDED']
    .filter((d) => new RegExp(`^#define ${d}\\b`, 'm').test(src));
}

/** Every line of `src` that mentions fog (declarations, the varying write, the mix), in order. */
export function fogLines(src: string): string[] {
  return src.split('\n').map((l) => l.trim()).filter((l) => /fog/i.test(l) && !l.startsWith('//'));
}

export interface CaptureReport {
  readonly outputColorSpace: string;
  readonly programs: ReadonlyArray<{
    readonly name: string;
    readonly outputTexelFn: string;
    readonly sRGBTransferOETF: string;
    readonly acSRGBToLinear: string;
    readonly outputDefines: string[];
    readonly fragmentTail: string;
    readonly fragmentFog: string[];
    readonly vertexFog: string[];
  }>;
}

export function report(opts: CaptureOptions = {}): CaptureReport {
  return {
    outputColorSpace: opts.linear ? 'linear-srgb' : 'srgb',
    programs: captureAll(opts).map((p) => ({
      name: p.name,
      outputTexelFn: outputTexelFn(p.fragment),
      sRGBTransferOETF: glslFunction(p.fragment, 'vec4 sRGBTransferOETF'),
      acSRGBToLinear: glslFunction(p.fragment, 'vec3 acSRGBToLinear'),
      outputDefines: outputDefines(p.fragment),
      fragmentTail: tailFrom(p.fragment, 'vec3 acLight'),
      fragmentFog: fogLines(p.fragment),
      vertexFog: fogLines(p.vertex),
    })),
  };
}

function main(): void {
  const args = process.argv.slice(2);
  const opts: CaptureOptions = { linear: args.includes('--linear') };
  if (args.includes('--full')) {
    for (const p of captureAll(opts)) console.log(`// ===== ${p.name} (fragment) =====\n${p.fragment}`);
    return;
  }
  const r = report(opts);
  if (args.includes('--json')) { console.log(JSON.stringify(r, null, 2)); return; }
  console.log(`output colour space: ${r.outputColorSpace}`);
  for (const p of r.programs) {
    console.log(`\n// ===== ${p.name} =====`);
    console.log(`// defines present: ${p.outputDefines.join(' ') || '(none)'}`);
    console.log(`// ${p.sRGBTransferOETF}\n// ${p.acSRGBToLinear}`);
    console.log(`// linearToOutputTexel:\n${p.outputTexelFn}`);
    console.log(`// fragment main (from the retail light line):\n${p.fragmentTail}`);
    console.log(`// fragment fog lines:\n${p.fragmentFog.join('\n')}`);
    console.log(`// vertex fog lines:\n${p.vertexFog.join('\n')}`);
  }
}

import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
