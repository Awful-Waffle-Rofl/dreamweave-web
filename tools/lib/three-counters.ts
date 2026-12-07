/**
 * three-counters: a build-time transform that injects counters into three.js's per-draw setup (WebGLRenderer.setProgram / renderBufferDirect and the
 * uniform upload path) so a measurement build can say WHICH parts of the per-draw work a scene pays for. It is never shipped.
 *
 * Active only when ACJS_THREE_COUNTERS=1 is set at build time (`threeCountersPlugin` answers null otherwise, and vite.config.ts then adds nothing,
 * so the default build is byte-for-byte unchanged: `tools/three-counters-build-proof.sh` builds both and compares). Under the flag it wraps nothing and
 * rewrites no statement: every edit appends a call to a __tc* helper on the SAME line as its anchor (so three.module.js's own line numbers, and with
 * them the symbolicated profile frames, stay put) or, for one call site, wraps an argument in a helper that answers it unchanged. The helpers
 * (tools/lib/three-counters-runtime.js) are appended at the end of the module and publish window.__threeCounters.
 *
 * Every anchor is exact text of three r186 and must occur the expected number of times: a three upgrade that moves or renames one makes the
 * transform THROW naming the anchor, never silently skip a counter. `threeCountersPlugin` also throws at buildEnd if three.module.js was never seen.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

export const THREE_COUNTERS_ENV = 'ACJS_THREE_COUNTERS';

/** The module the transform applies to (any path spelling; a Vite id may carry a `?query`). */
export const THREE_MODULE_ID_RE = /[\\/]node_modules[\\/]three[\\/]build[\\/]three\.module\.js(?:\?.*)?$/;

/** The marker the transform writes first into a transformed module (a second pass is refused). */
export const THREE_COUNTERS_MARK = '/* three-counters: injected */';

export interface Edit {
  /** What the counter measures (also names the failure). */
  name: string;
  /** Exact text of three r186, one line (the hook goes on the same line). */
  anchor: string;
  /** How many times the anchor occurs in three.module.js. */
  count: number;
  /** The text that replaces the anchor; `n` is the 0-based occurrence index when count > 1. */
  to: (n: number) => string;
}

/** `anchor` followed by a hook call, on the same line. */
const after = (name: string, anchor: string, hook: string): Edit => ({ name, anchor, count: 1, to: () => `${anchor} ${hook}` });
/** A hook call, then `anchor`, on the same line. */
const before = (name: string, anchor: string, hook: string): Edit => ({ name, anchor, count: 1, to: () => `${hook} ${anchor}` });

const UPLOAD = 'WebGLUniforms.upload( _gl, getUniformList( materialProperties ), m_uniforms, textures );';

export const EDITS: readonly Edit[] = [
  after('renders', 'this.render = function ( scene, camera ) {', '__tcRender();'),
  after('draws', 'this.renderBufferDirect = function ( camera, scene, geometry, material, object, group ) {', '__tcDraw( scene, _currentRenderTarget, object, material );'),
  after('twoPass', 'material.onBeforeRender( _this, scene, camera, geometry, object, group );', '__tcTwoPass( material );'),
  after('setProgram', 'function setProgram( camera, scene, geometry, material, object ) {', '__tcSetProgram();'),
  after('versionBefore', 'let needsProgramChange = false;', 'const __tcVm = material.version !== materialProperties.__version;'),
  before('why', 'let program = materialProperties.currentProgram;',
    'if ( needsProgramChange === true ) __tcWhy( __tcVm, materialProperties, material, object, lights, colorSpace, envMap, fog, vertexAlphas, vertexTangents, morphTargets, morphNormals, morphColors, toneMapping, morphTargetsCount, clipping, currentRenderState.state.lightProbeGridArray.length );'),
  after('getProgram', 'function getProgram( material, scene, object ) {', '__tcGp( 0 );'),
  after('getProgramEarlyOut', 'if ( materialProperties.currentProgram === program && materialProperties.lightsStateVersion === lightsStateVersion ) {', '__tcGp( 1 );'),
  after('getProgramAcquire', 'program = programCache.acquireProgram( parameters, programCacheKey );', '__tcGp( 2 );'),
  after('triggerProgram', 'if ( state.useProgram( program.program ) ) {', '__tcRefresh( \'program\' );'),
  after('triggerMaterialId', '_currentMaterialId = material.id;', '__tcRefresh( \'materialId\' );'),
  after('triggerProbeGrid', 'materialProperties.lightProbeGrid = objectVolume;', '__tcRefresh( \'probeGrid\' );'),
  after('triggerCamera', '_currentCamera = camera;', '__tcRefresh( \'camera\' );'),
  before('final', 'if ( refreshMaterial ) {', '__tcFinal( refreshProgram, refreshMaterial, refreshLights );'),
  before('clip', 'clipping.setState( material, camera, useCache );', '__tcClip();'),
  before('morph', 'morphtargets.update( object, geometry, program );', '__tcMorph();'),
  {
    name: 'upload',
    anchor: UPLOAD,
    count: 2,
    // The first site is the refreshMaterial path, the second the ShaderMaterial uniformsNeedUpdate path (setProgram's order in r186).
    to: (n) => `WebGLUniforms.upload( _gl, __tcSeq( getUniformList( materialProperties ), m_uniforms, ${n === 0 ? 'false' : 'true'} ), m_uniforms, textures );`,
  },
  after('markLights', 'function markUniformsLightsNeedsUpdate( uniforms, value ) {', '__tcMark( value );'),
  after('uniformSetValue', 'setValue( gl, name, value, textures ) {', '__tcPSet( this.map[ name ] !== undefined, name );'),
  after('bindSwitch', 'if ( currentState !== state ) {', '__tcBind( 0 );'),
  after('attrSetup', 'updateBuffers = needsUpdate( object, geometry, program, index );', 'if ( updateBuffers ) __tcBind( 1 );'),
];

export const RUNTIME_PATH = join(dirname(fileURLToPath(import.meta.url)), 'three-counters-runtime.js');

let runtimeCache: string | null = null;
/** The runtime source, as injected. */
export function threeCountersRuntime(): string {
  runtimeCache ??= readFileSync(RUNTIME_PATH, 'utf8');
  return runtimeCache;
}

function occurrences(code: string, anchor: string): number[] {
  const at: number[] = [];
  for (let i = code.indexOf(anchor); i >= 0; i = code.indexOf(anchor, i + anchor.length)) at.push(i);
  return at;
}

/**
 * The transformed source of three.module.js. Throws when an anchor is missing or occurs a different number of times than expected (the message
 * names the counter and the anchor), or when `code` is already transformed. `runtime` defaults to the file next to this one.
 */
export function injectThreeCounters(code: string, runtime: string = threeCountersRuntime(), edits: readonly Edit[] = EDITS): string {
  if (code.includes(THREE_COUNTERS_MARK)) throw new Error('three-counters: the module is already transformed');
  const found = edits.map((e) => ({ e, at: occurrences(code, e.anchor) }));
  const bad = found.filter((f) => f.at.length !== f.e.count);
  if (bad.length) {
    throw new Error(`three-counters: ${bad.length} anchor(s) do not match this three build (an upgrade moved them; update EDITS in tools/lib/three-counters.ts):\n` +
      bad.map((f) => `  ${f.e.name}: want ${f.e.count} occurrence(s), found ${f.at.length}: ${JSON.stringify(f.e.anchor)}`).join('\n'));
  }
  const patches: Array<{ at: number; len: number; to: string }> = [];
  for (const { e, at } of found) at.forEach((i, n) => patches.push({ at: i, len: e.anchor.length, to: e.to(n) }));
  patches.sort((a, b) => b.at - a.at);
  for (let i = 1; i < patches.length; i++) {
    if (patches[i].at + patches[i].len > patches[i - 1].at) throw new Error('three-counters: two anchors overlap');
  }
  let out = code;
  for (const p of patches) out = out.slice(0, p.at) + p.to + out.slice(p.at + p.len);
  return `${THREE_COUNTERS_MARK}${out}\n${runtime}\n`;
}

export function threeCountersEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[THREE_COUNTERS_ENV] === '1';
}

/**
 * The Vite plugin, or null when ACJS_THREE_COUNTERS is not `1` (the caller adds nothing, so the default build is untouched).
 * Build only: the dev server pre-bundles three, where this transform never runs.
 */
export function threeCountersPlugin(env: NodeJS.ProcessEnv = process.env): Plugin | null {
  if (!threeCountersEnabled(env)) return null;
  let seen = 0;
  return {
    name: 'acjs-three-counters',
    apply: 'build',
    enforce: 'pre',
    transform(code: string, id: string) {
      if (!THREE_MODULE_ID_RE.test(id)) return null;
      seen++;
      // The mark sits on the first line, so every later line keeps its number; only columns on the edited lines shift.
      return { code: injectThreeCounters(code), map: null };
    },
    buildEnd() {
      if (seen === 0) throw new Error(`three-counters: ${THREE_COUNTERS_ENV}=1 but node_modules/three/build/three.module.js was never transformed (is it bundled under another path?)`);
    },
  };
}
