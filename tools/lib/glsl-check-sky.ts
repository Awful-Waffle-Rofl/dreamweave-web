/**
 * glsl-compile-check provider `sky`: the programs the Enhanced sky patches compile. SkyboxRenderer builds each sky material
 * as a retail-lit Lambert (applyRetailLighting 'sky'): the base dome with NormalBlending and a map, the sun disc with an
 * additive CustomBlending. Here the two are built the same way, given the effect layers through the sky patch stack
 * (skydetail's dome and disc layers, sunset's dome and disc layers; the stack composes them in its fixed order), and drawn through a
 * real three.js WebGLRenderer on the stub GL context, so the sources captured at gl.shaderSource are the ones the game
 * uploads. A layer whose patch throws fails the build of the list (onError rethrows) instead of silently drawing retail.
 * Two shader variants (plain retail, and with the Enhanced scaffold extension) x three programs:
 *   dome          skydetail + sunset on the base dome
 *   dome-sunset   sunset alone (skydetail off)
 *   sun-disc      skydetail's and sunset's disc layers on the additive sun disc
 *   clouds        the cloud layer (clouds' own patch, whose sunset glow branch is part of it; sunset is not a layer there)
 * 2 variants x 4 programs = 8 programs.
 */
import * as THREE from 'three';
import { applyRetailLighting, setRetailShaderExtension } from '../../packages/renderer/src/models/RetailLighting.js';
import { createRetailShaderRegistry } from '../../packages/renderer/src/dreamweave/gfx/shaderRegistry.js';
import { SKYDETAIL_DISC_KEY, SKYDETAIL_DOME_KEY, skyUniformsOf } from '../../packages/renderer/src/dreamweave/gfx/skydetail/index.js';
import { setSkyLayer } from '../../packages/renderer/src/dreamweave/gfx/skydetail/patchStack.js';
import { patchSkyFragment } from '../../packages/renderer/src/dreamweave/gfx/skydetail/shader.js';
import { SUNSET_DISC_KEY, SUNSET_DOME_KEY, sunsetUniformsOf } from '../../packages/renderer/src/dreamweave/gfx/sunset/index.js';
import { cloudUniformsOf } from '../../packages/renderer/src/dreamweave/gfx/clouds/index.js';
import { patchCloudFragment } from '../../packages/renderer/src/dreamweave/gfx/clouds/shader.js';
import { patchSunsetFragment } from '../../packages/renderer/src/dreamweave/gfx/sunset/shader.js';
import { createStubRenderer } from '../../tests/_harness/stubGl.ts';
import type { GlslProgram, GlslProgramProvider } from './glsl-check.ts';

const VARIANTS = ['retail', 'scaffold'] as const;
type Kind = 'dome' | 'dome-sunset' | 'sun-disc' | 'clouds';

function skyMaterial(kind: Kind): THREE.MeshLambertMaterial {
  const data = new Uint8Array(8 * 8 * 4).fill(200);
  const map = new THREE.DataTexture(data, 8, 8, THREE.RGBAFormat);
  map.colorSpace = THREE.SRGBColorSpace;
  map.needsUpdate = true;
  const m = new THREE.MeshLambertMaterial({
    map, transparent: false, depthWrite: false, depthTest: false,
    ...(kind === 'sun-disc'
      ? { blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneFactor }
      : { blending: THREE.NormalBlending }),
  });
  applyRetailLighting(m, 'sky');
  if (kind === 'clouds') {
    // The clouds installer's own compile wrap (clouds/index.ts patch()): retail hook first, then the cloud patch, same uniform objects.
    const prev = m.onBeforeCompile;
    const uniforms = cloudUniformsOf(m);
    m.onBeforeCompile = function (this: THREE.Material, shader, r) {
      prev.call(this, shader, r);
      shader.fragmentShader = patchCloudFragment(shader.fragmentShader);
      Object.assign(shader.uniforms, uniforms);
    };
    return m;
  }
  const throwing = (err: unknown): never => { throw err instanceof Error ? err : new Error(String(err)); };
  if (kind !== 'dome-sunset') {
    const detail = kind === 'dome' ? 'dome' : 'disc';
    setSkyLayer(m, {
      id: 'skydetail', suffix: detail === 'dome' ? SKYDETAIL_DOME_KEY : SKYDETAIL_DISC_KEY, patch: (fs) => patchSkyFragment(fs, detail),
      uniforms: skyUniformsOf(m), onError: throwing,
    });
    if (detail === 'dome') m.dithering = true;
  }
  {
    const dome = kind !== 'sun-disc';
    setSkyLayer(m, { id: 'sunset', suffix: dome ? SUNSET_DOME_KEY : SUNSET_DISC_KEY, patch: (fs) => patchSunsetFragment(fs, dome ? 'dome' : 'disc'), uniforms: sunsetUniformsOf(m), onError: throwing });
  }
  return m;
}

export function skyPrograms(): GlslProgram[] {
  const out: GlslProgram[] = [];
  for (const variant of VARIANTS) {
    try {
      if (variant === 'scaffold') { const reg = createRetailShaderRegistry(); setRetailShaderExtension(reg.extension(), reg.cacheKey()); }
      for (const kind of ['dome', 'dome-sunset', 'sun-disc', 'clouds'] as const) {
        const { renderer, stub } = createStubRenderer(64, 64);
        const sink: string[] = [];
        (stub.gl as unknown as { shaderSource: (s: unknown, src: string) => void }).shaderSource = (_s, src) => { sink.push(src); };
        const scene = new THREE.Scene();
        scene.add(new THREE.DirectionalLight(), new THREE.AmbientLight());
        scene.fog = new THREE.Fog(0x888888, 10, 100);
        const camera = new THREE.PerspectiveCamera();
        camera.position.set(0, 2, 10);
        camera.lookAt(0, 0, 0);
        scene.add(new THREE.Mesh(new THREE.BoxGeometry(), skyMaterial(kind)));
        renderer.render(scene, camera);
        if (sink.length !== 2) throw new Error(`glsl-check sky: expected 2 shader sources for ${variant}/${kind}, got ${sink.length}`);
        out.push({ name: `sky/${variant}/${kind}`, vertex: sink[0], fragment: sink[1] });
        renderer.dispose();
      }
    } finally {
      setRetailShaderExtension(null);
    }
  }
  return out;
}

export const SKY_PROVIDER: GlslProgramProvider = {
  id: 'sky',
  description: 'Enhanced sky patches: the base dome (skydetail + sunset layers), the sun disc (skydetail + sunset) and the cloud layer (cloud detail with the sunset glow branch), retail and Enhanced scaffold',
  programs: skyPrograms,
};
