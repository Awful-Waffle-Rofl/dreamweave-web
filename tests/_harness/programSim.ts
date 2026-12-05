/**
 * Test model of three.js's per-material program cache (WebGLRenderer getProgram, three.module.js ~18260-18290), shared by
 * the sky patch tests. Copied from tests/verify-dreamweave-gfx-skydetail.ts (which keeps its own copy and must stay
 * unedited): one program per cache key; onBeforeCompile runs and the uniform set is installed only on a MISS, so the
 * set in use is the last miss's; the material's `dispose` event forgets all of it.
 */
import * as THREE from 'three';

/** Compile a material's sources the way three.js hands them to onBeforeCompile. */
export function compileWith(m: THREE.Material) {
  const shader = {
    uniforms: {} as Record<string, THREE.IUniform>,
    vertexShader: THREE.ShaderLib.lambert.vertexShader,
    fragmentShader: THREE.ShaderLib.lambert.fragmentShader,
  };
  m.onBeforeCompile(shader as never, null as never);
  return shader;
}

/** Returns a draw(m) giving the uniform set in use after that draw. */
export function programSim(): (m: THREE.Material) => Record<string, THREE.IUniform> {
  const state = new WeakMap<THREE.Material, { programs: Set<string>; active: Record<string, THREE.IUniform> | null }>();
  return (m) => {
    let st = state.get(m);
    if (!st) {
      st = { programs: new Set(), active: null };
      state.set(m, st);
      const onDispose = (): void => { m.removeEventListener('dispose', onDispose); state.delete(m); };
      m.addEventListener('dispose', onDispose);
    }
    const key = m.customProgramCacheKey();
    if (!st.programs.has(key)) { st.active = compileWith(m).uniforms; st.programs.add(key); }
    return st.active!;
  };
}
