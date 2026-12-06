/**
 * three-texonly: a build-time patch of three.js's per-draw uniform refresh, behind a runtime flag (`renderer.textureOnlySwitch`, default false).
 *
 * three r186's WebGLRenderer.setProgram refreshes and re-uploads every uniform of a material whenever material.id differs from the previous draw's.
 * Holtburg draws 688 such refreshes a frame; 398 switch to a material whose state and program equal the previous draw's except for its textures
 * (docs/perf-lab.md section 5; probe material-audit-20261206). The patch skips the walk for those draws and uploads only the sampler uniforms, when a
 * digest of the incoming material equals a snapshot of the last full upload. The decision logic, its contract and its verify mode are documented at
 * the top of tools/lib/three-texonly-runtime.js, which is appended to three.module.js; this file is the anchored edit list and the Vite wiring.
 *
 * The transform is NOT env-gated: it is applied in every build and in the dev server's pre-bundle (`threeTexOnlyEsbuildPlugin`, because Vite's dependency
 * pre-bundle never runs plugin transforms), and with the flag off a draw pays one property read. Nothing in the app turns the flag on yet. A flag-off render
 * is three's own code path unchanged (tests/verify-three-texonly.ts and tools/three-texonly-equivalence.ts pin that).
 *
 * Every anchor is exact text of three r186 and must occur the expected number of times (tools/lib/three-anchors.ts): a three upgrade that moves one makes
 * the build THROW naming it. Each edit stays on its anchor's own line, so three.module.js's line numbers (and the symbolicated profile frames) do not move.
 * It composes with the counters build: `injectThreeCounters(injectThreeTexOnly(src))` works, because this transform keeps the text of every anchor
 * three-counters owns; the one it touches (the sampler-and-uniform upload) is kept verbatim inside this transform's own hook text.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin as EsbuildPlugin } from 'esbuild';
import type { Plugin } from 'vite';
import { THREE_MODULE_ID_RE, THREE_MODULE_PATH_RE, applyAnchoredEdits, before, type Edit } from './three-anchors.ts';

/** The marker the transform writes first into a transformed module (a second pass is refused). */
export const THREE_TEXONLY_MARK = '/* three-texonly: injected */';

const UPLOAD = 'WebGLUniforms.upload( _gl, getUniformList( materialProperties ), m_uniforms, textures );';
const RESET = '\t\t\t_currentMaterialId = -1;';

export const EDITS: readonly Edit[] = [
  // The per-renderer state, and the renderer's switches (textureOnlySwitch, textureOnlyVerify, textureOnlyStats).
  { name: 'state', anchor: 'let _currentMaterialId = -1;', count: 1, to: () => 'let _currentMaterialId = -1; const __to = __toInit( this );' },
  // Every place three forgets which material's uniforms are on the GL program: the snapshot goes with it (render end, the XR path, setRenderTarget).
  { name: 'invalidate', anchor: RESET, count: 3, to: () => `${RESET} __to.valid = false;` },
  // The decision: after the refresh flags are known, before three decides on refreshMaterial. A true answer means the texture-only update is done.
  before('try', 'if ( refreshMaterial || materialProperties.receiveShadow !== object.receiveShadow ) {',
    'if ( __to.on === true && __toTry( __to, _this, material, materialProperties, m_uniforms, p_uniforms, object, _gl, textures, fog, needsProgramChange, refreshProgram, refreshMaterial, refreshLights, currentRenderState.state.lightProbeGridArray.length, _clippingEnabled, getUniformList ) ) refreshMaterial = false;'),
  // Verify mode only (the guard is one property read): check what the full upload of the refreshMaterial path changes. The second site is the
  // ShaderMaterial uniformsNeedUpdate upload, which this patch never applies to.
  {
    name: 'verify',
    anchor: UPLOAD,
    count: 2,
    to: (n) => (n === 0
      ? `if ( __to.vp === true ) __toPre( __to, _gl, getUniformList( materialProperties ), m_uniforms, material ); ${UPLOAD} if ( __to.vp === true ) __toPost( __to, getUniformList( materialProperties ) );`
      : UPLOAD),
  },
];

export const RUNTIME_PATH = join(dirname(fileURLToPath(import.meta.url)), 'three-texonly-runtime.js');

let runtimeCache: string | null = null;
/** The runtime source, as injected. */
export function threeTexOnlyRuntime(): string {
  runtimeCache ??= readFileSync(RUNTIME_PATH, 'utf8');
  return runtimeCache;
}

const TRANSFORM = { tool: 'three-texonly', editsFile: 'tools/lib/three-texonly.ts', mark: THREE_TEXONLY_MARK } as const;

/**
 * The transformed source of three.module.js. Throws when an anchor is missing or occurs a different number of times than expected (the message
 * names the edit and the anchor), or when `code` is already transformed. `runtime` defaults to the file next to this one.
 */
export function injectThreeTexOnly(code: string, runtime: string = threeTexOnlyRuntime(), edits: readonly Edit[] = EDITS): string {
  return applyAnchoredEdits(TRANSFORM, code, edits, runtime);
}

/**
 * The Vite plugin: transforms three.module.js in a build (the dev server uses threeTexOnlyEsbuildPlugin instead). Always on; the patch is inert until
 * `renderer.textureOnlySwitch` is set. Throws at buildEnd if three.module.js was never seen, so a changed bundling path cannot silently drop the patch.
 */
export function threeTexOnlyPlugin(): Plugin {
  let seen = 0;
  return {
    name: 'acjs-three-texonly',
    enforce: 'pre',
    transform(code: string, id: string) {
      if (!THREE_MODULE_ID_RE.test(id)) return null;
      seen++;
      return { code: injectThreeTexOnly(code), map: null };
    },
    buildEnd() {
      if (seen === 0) throw new Error('three-texonly: node_modules/three/build/three.module.js was never transformed (is it bundled under another path?)');
    },
    apply: 'build',
  };
}

/** A short digest of everything that decides the transform's output, so a changed edit list or runtime changes the dev pre-bundle's cache key. */
export function threeTexOnlyVersion(): string {
  const h = createHash('sha1');
  h.update(threeTexOnlyRuntime());
  for (const e of EDITS) h.update(`${e.name}\0${e.anchor}\0${e.count}\0${e.to(0)}\0${e.to(1)}\0`);
  return h.digest('hex').slice(0, 12);
}

/**
 * The same transform for Vite's dev-server dependency pre-bundle (`optimizeDeps.esbuildOptions.plugins`), which runs esbuild over three and never
 * runs Vite plugins. The plugin name carries threeTexOnlyVersion(): Vite hashes the plugin names into its pre-bundle cache key, so an edit to the
 * transform invalidates a cached bundle that would otherwise keep serving the old three.
 */
export function threeTexOnlyEsbuildPlugin(): EsbuildPlugin {
  return {
    name: `acjs-three-texonly-${threeTexOnlyVersion()}`,
    setup(build) {
      build.onLoad({ filter: THREE_MODULE_PATH_RE }, (args) => ({ contents: injectThreeTexOnly(readFileSync(args.path, 'utf8')), loader: 'js' }));
    },
  };
}
