/**
 * BUG.chargen-preview-blank: a player on Seedsow (Classic Dereth 1.0,
 * playwebac.com, 2026-10-13) saw the chargen Appearance page's 3D view
 * completely black while the rest of the page drew.
 *
 * The offscreen views (chargen appearance / summary, barber, paperdoll,
 * examine) are one-shot renders through the shared WebGL renderer into 2D
 * canvases. They are redrawn only when their page changes, so:
 *  - a render while the context is lost must not overwrite the canvas with
 *    the zeros a lost context reads back;
 *  - when the context is restored, the open views must redraw (the world loop
 *    redraws itself; these views stayed blank until the next click).
 *
 * The streamed-DAT half: on a streamed set the chargen figure's files arrive
 * over several miss → arrival → repaint rounds (Setup, then GfxObjs, then
 * surfaces, textures, palettes). The real GameUI page must converge to the
 * whole-DAT figure through that chain. The chargen closure is the same in the
 * classic and end-of-retail sets, so one portal covers every era here.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { renderSceneToCanvas, rendererContextLost } from '../packages/renderer/src/ui/CreatureViewRender.js';
import { installMirrorAwareCulling, mirrorCameraX, type MirrorCullingRenderer } from '../packages/renderer/src/scene/WorldMirror.js';
import { noteDatMiss, noteDatMissResolved, DAT_ARRIVAL_COALESCE_MS } from '../packages/dat-parser/src/streaming/DatMiss.js';
import { PreviewBuildHold } from '../packages/renderer/src/ui/PreviewBuildHold.js';
import { scriptedRandomSource } from '../packages/renderer/src/ui/ChargenRandomize.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';

/** A WebGLRenderer double: records each draw's mesh count; `lost` drives isContextLost. */
function fakeRenderer(state: { lost: boolean; draws: number[] }, domElement: unknown = null) {
  return {
    domElement,
    getContext: () => ({ isContextLost: () => state.lost }),
    getRenderTarget: () => null, getClearAlpha: () => 1, setClearAlpha() {}, setRenderTarget() {}, clear() {},
    readRenderTargetPixels(_t: unknown, _x: number, _y: number, w: number, h: number, out: Uint8Array) {
      // A live context: an opaque white frame.
      if (!state.lost) out.fill(255, 0, w * h * 4);
    },
    render(scene: THREE.Object3D) {
      let n = 0;
      scene.traverse((o) => { if ((o as THREE.Mesh).isMesh) n++; });
      state.draws.push(n);
    },
  };
}

/** A 2D canvas double that keeps what was put into it. */
function fakeCanvas(w = 4, h = 4) {
  const put: Uint8ClampedArray[] = [];
  return {
    width: w, height: h, put,
    getContext: () => ({
      createImageData: (iw: number, ih: number) => ({ data: new Uint8ClampedArray(iw * ih * 4) }),
      putImageData: (img: { data: Uint8ClampedArray }) => { put.push(img.data); },
    }),
  };
}

describe('renderSceneToCanvas and a lost WebGL context', () => {
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
  const camera = new THREE.PerspectiveCamera();

  it('a live context draws and copies the frame into the canvas', () => {
    const state = { lost: false, draws: [] as number[] };
    const canvas = fakeCanvas();
    const drawn = renderSceneToCanvas(fakeRenderer(state) as never, scene, camera, canvas as never);
    expect(drawn).toBe(true);
    expect(state.draws).toEqual([1]);
    expect(canvas.put).toHaveLength(1);
    expect(canvas.put[0][3]).toBe(255);
  });

  it('a lost context neither draws nor overwrites the canvas', () => {
    const state = { lost: true, draws: [] as number[] };
    const canvas = fakeCanvas();
    expect(renderSceneToCanvas(fakeRenderer(state) as never, scene, camera, canvas as never)).toBe(false);
    expect(state.draws).toEqual([]);
    expect(canvas.put).toHaveLength(0);
  });

  it('rendererContextLost is false for a renderer without a context query', () => {
    expect(rendererContextLost({ getContext: () => ({}) } as never)).toBe(false);
    expect(rendererContextLost({ getContext: () => { throw new Error('gone'); } } as never)).toBe(false);
  });
});

describe('mirror-aware culling survives a WebGL context restore', () => {
  it('the new WebGLState initGLContext makes is patched too, so mirrored draws keep their front faces', () => {
    const seen: Array<[string, boolean]> = [];
    const makeState = (name: string) => ({ setMaterial: (_m: THREE.Material, cw: boolean) => { seen.push([name, cw]); } });
    // three: renderBufferDirect → state.setMaterial(material, determinant < 0); a restore replaces renderer.state.
    const fake: MirrorCullingRenderer = {
      state: makeState('before'),
      renderBufferDirect(_c, _s, _g, material, object) {
        this.state.setMaterial(material, object.matrixWorld.determinant() < 0);
      },
    };
    installMirrorAwareCulling(fake);
    const mirrored = mirrorCameraX(new THREE.PerspectiveCamera());
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    const m = mesh.material as THREE.Material;
    fake.renderBufferDirect(mirrored, null, mesh.geometry, m, mesh, null);
    fake.state = makeState('after'); // WebGLRenderer.onContextRestore → initGLContext
    fake.renderBufferDirect(mirrored, null, mesh.geometry, m, mesh, null);
    fake.renderBufferDirect(new THREE.PerspectiveCamera(), null, mesh.geometry, m, mesh, null);
    expect(seen).toEqual([['before', true], ['after', true], ['after', false]]);
  });
});


const hasPortal = existsSync(DAT_PATHS.portal);

