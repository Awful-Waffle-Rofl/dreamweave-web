/**
 * Enhanced Graphics: High -> Classic -> High must keep the Enhanced uniforms bound (owner report 2026-12-01:
 * after that round trip the terrain lost its surface textures).
 *
 * three.js keeps each material's compiled programs in a per-material map keyed by the program cache key. On a
 * hit it reuses the program but NOT the uniform object built for it: `materialProperties.uniforms` stays the
 * object of the material's LAST fresh compile. So after High (fresh) -> Classic (fresh) -> High (cache hit),
 * the High program draws with Classic's uniforms and every uniform only the extension adds is never uploaded
 * (samplers fall to unit 0, floats to 0). This drives the real WebGLRenderer.getProgram on the stub context.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  applyRetailLighting, enableRetailExtensionTracking, setRetailShaderExtension, type RetailShaderExtension,
} from '../packages/renderer/src/models/RetailLighting.js';
import { createStubRenderer } from './_harness/stubGl.js';

afterEach(() => { setRetailShaderExtension(null); });

const dwProbe: THREE.IUniform<number> = { value: 1 };
const ext: RetailShaderExtension = (shader) => {
  shader.uniforms.dwProbe = dwProbe;
  shader.fragmentShader = shader.fragmentShader.replace('void main() {', 'uniform float dwProbe;\nvoid main() {');
};

function setup() {
  enableRetailExtensionTracking();
  const { renderer } = createStubRenderer(32, 32);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(0, 0, 5);
  const mat = applyRetailLighting(new THREE.MeshLambertMaterial(), 'landscape');
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat));
  const draw = () => renderer.render(scene, camera);
  const props = () => renderer.properties.get(mat) as { uniforms: Record<string, THREE.IUniform>; currentProgram: unknown };
  return { draw, props };
}

describe('Enhanced Graphics: preset round trip keeps the extension uniforms', () => {
  it('High -> Classic -> High: the reused High program still has its extension uniforms', () => {
    const { draw, props } = setup();
    setRetailShaderExtension(ext, 'probe');
    draw();
    const high = props().currentProgram;
    expect(props().uniforms.dwProbe).toBe(dwProbe);

    setRetailShaderExtension(null);
    draw();
    expect(props().currentProgram).not.toBe(high);

    setRetailShaderExtension(ext, 'probe');
    draw();
    expect(props().currentProgram).toBe(high); // three's per-material cache hit: the case that lost the uniforms
    expect(props().uniforms.dwProbe).toBe(dwProbe);
  });

  it('Classic -> High -> Classic -> High: holds over repeated round trips', () => {
    const { draw, props } = setup();
    draw();
    for (let i = 0; i < 3; i++) {
      setRetailShaderExtension(ext, 'probe');
      draw();
      expect(props().uniforms.dwProbe).toBe(dwProbe);
      setRetailShaderExtension(null);
      draw();
    }
  });
});
