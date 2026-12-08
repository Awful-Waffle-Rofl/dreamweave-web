/**
 * DreamWeave world pins: the beam overlay (dreamweave/pins/PinBeamOverlay). Scene bookkeeping only: no renderer, no canvas.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { PinFlag, type PinEntry } from '../packages/renderer/src/dreamweave/pins/pinWire.js';
import { PIN_COLORS, pinWorld } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import {
  PIN_BEAM_HEIGHT, PIN_LABEL_RANGE, PIN_BEAM_NAME, PIN_POOL_NAME, PinBeamOverlay, PIN_FAR_DEPTH_UNIFORM, PIN_FAR_DEPTH_KEY,
  PIN_FAR_DEPTH_Z_SCALE, patchFarBeamDepth,
} from '../packages/renderer/src/dreamweave/pins/PinBeamOverlay.js';
import { PinStore } from '../packages/renderer/src/dreamweave/pins/pinStore.js';
import { pinBeamsActive, pinViewerIndoors, type PinBeamGateInput } from '../packages/renderer/src/dreamweave/pins/pinViewer.js';

const pin = (over: Partial<PinEntry> = {}): PinEntry => ({
  slot: 1, flags: 0, cellId: 0xa9b4ffff, x: 10, y: 20, z: 30, realmId: 0, label: 'Camp', place: '', ...over,
});

function setup() {
  const scene = new THREE.Scene();
  const drawn: string[] = [];
  const overlay = new PinBeamOverlay(scene, (text) => {
    drawn.push(text);
    return { texture: new THREE.Texture(), width: 100, height: 50 };
  });
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 4000);
  return { scene, overlay, camera, drawn };
}

/** A viewer `d` metres east of pin `p` (same height). */
function near(p: PinEntry, d: number) {
  const w = pinWorld(p);
  return { x: w.x - d, y: w.y, z: w.z };
}

const beams = (scene: THREE.Scene) => scene.children.filter((c) => c.name === PIN_BEAM_NAME);
const shown = (scene: THREE.Scene) => beams(scene).filter((c) => c.visible);
const sprites = (scene: THREE.Scene) => scene.children.filter((c) => (c as THREE.Sprite).isSprite);

describe('PinBeamOverlay', () => {
  it('update_createsOneBeamPerVisiblePin', () => {
    const { scene, overlay, camera } = setup();
    const a = pin({ slot: 1 });
    const b = pin({ slot: 3, x: 40 });
    overlay.update([a, b], near(a, 500), false, camera);
    expect(shown(scene)).toHaveLength(2);
    expect(overlay.visibleCount).toBe(2);
    expect(PIN_BEAM_HEIGHT).toBe(400);
    const w = pinWorld(a);
    const m = overlay.beamOf(1)!;
    expect([m.position.x, m.position.y, m.position.z]).toEqual([w.x, w.y, w.z]);
  });

  it('update_reusesPool_noNewMeshesOnSecondCall', () => {
    const { scene, overlay, camera } = setup();
    const a = pin({ slot: 1 });
    const b = pin({ slot: 2, x: 40 });
    overlay.update([a, b], near(a, 30), false, camera);
    const kids = scene.children.slice();
    const mat = overlay.beamOf(1)!.material;
    overlay.update([a, b], near(a, 31), false, camera);
    overlay.update([b], near(a, 31), false, camera);
    overlay.update([a, b], near(a, 32), false, camera);
    expect(scene.children).toHaveLength(kids.length);
    for (const k of kids) expect(scene.children).toContain(k);
    expect(overlay.beamOf(1)!.material).toBe(mat);
  });

  it('pool_hiddenWhenViewerIndoors_afterClear_andWhenSlotDropped', () => {
    const { overlay, camera } = setup();
    const a = pin();
    overlay.update([a], near(a, 30), false, camera);
    expect(overlay.poolOf(1)!.visible).toBe(true);
    overlay.update([a], near(a, 30), true, camera);
    expect(overlay.poolOf(1)!.visible).toBe(false);
    overlay.update([a], near(a, 30), false, camera);
    expect(overlay.poolOf(1)!.visible).toBe(true);
    overlay.update([], near(a, 30), false, camera);
    expect(overlay.poolOf(1)!.visible).toBe(false);
    overlay.update([a], near(a, 30), false, camera);
    expect(overlay.poolOf(1)!.visible).toBe(true);
    overlay.clear();
    expect(overlay.poolOf(1)!.visible).toBe(false);
  });

  it('update_noPins_drawsNothing', () => {
    const { scene, overlay, camera } = setup();
    overlay.update([], { x: 0, y: 0, z: 0 }, false, camera);
    expect(scene.children.filter((c) => c.visible)).toHaveLength(0);
  });

  it('update_hiddenPin_noBeam', () => {
    const { scene, overlay, camera } = setup();
    const v = { x: 0, y: 0, z: 0 };
    overlay.update([pin({ slot: 1, flags: PinFlag.Hidden }), pin({ slot: 2, flags: PinFlag.Indoor }),
      pin({ slot: 3, flags: PinFlag.OtherRealm }), pin({ slot: 4, flags: PinFlag.Quest })], v, false, camera);
    expect(shown(scene).map((b) => b.userData.slot)).toEqual([4]);
  });

  it('update_viewerIndoors_hidesAll', () => {
    const { scene, overlay, camera } = setup();
    const a = pin();
    overlay.update([a], near(a, 10), false, camera);
    expect(shown(scene)).toHaveLength(1);
    overlay.update([a], near(a, 10), true, camera);
    expect(scene.children.filter((c) => c.visible)).toHaveLength(0);
    overlay.update([a], near(a, 10), false, camera);
    expect(shown(scene)).toHaveLength(1);
  });

  it('beam_isNotPickable', () => {
    const { scene, overlay, camera } = setup();
    const a = pin();
    overlay.update([a], near(a, 10), false, camera);
    expect(scene.children.length).toBeGreaterThanOrEqual(3);
    const hits: THREE.Intersection[] = [];
    const ray = new THREE.Raycaster(new THREE.Vector3(-1000, 100, 0), new THREE.Vector3(1, 0, 0));
    for (const c of scene.children) {
      c.raycast(ray, hits);
      c.traverse((o) => o.raycast(ray, hits));
    }
    expect(hits).toHaveLength(0);
    for (const c of scene.children) {
      expect(typeof c.userData.indoorAnchor).toBe('function');
      const out = new THREE.Vector3();
      c.userData.indoorAnchor(out);
      expect(out.equals(c.position)).toBe(true);
    }
  });

  it('beam_usesSlotColour', () => {
    const { overlay, camera } = setup();
    const a = pin();
    const all = [1, 2, 3, 4, 5].map((slot) => pin({ slot }));
    overlay.update(all, near(a, 500), false, camera);
    for (let slot = 1; slot <= 5; slot++) {
      const mat = overlay.beamOf(slot)!.material as THREE.MeshBasicMaterial;
      expect(mat.color.getHexString()).toBe(PIN_COLORS[slot - 1].slice(1));
      expect(mat.fog).toBe(false);
      expect(mat.depthWrite).toBe(false);
      expect(mat.transparent).toBe(true);
      expect(mat.blending).toBe(THREE.AdditiveBlending);
    }
    const mats = new Set([1, 2, 3, 4, 5].map((s) => overlay.beamOf(s)!.material));
    expect(mats.size).toBe(5);
  });

  it('label_onlyWithin60m', () => {
    const { scene, overlay, camera, drawn } = setup();
    const a = pin();
    expect(PIN_LABEL_RANGE).toBe(60);
    overlay.update([a], near(a, 59), false, camera);
    expect(sprites(scene).filter((s) => s.visible)).toHaveLength(1);
    expect(overlay.poolOf(1)!.visible).toBe(true);
    expect(overlay.poolOf(1)!.name).toBe(PIN_POOL_NAME);
    expect(drawn).toEqual(['Camp 60 m']);
    overlay.update([a], near(a, 61), false, camera);
    expect(sprites(scene).filter((s) => s.visible)).toHaveLength(0);
    expect(overlay.poolOf(1)!.visible).toBe(false);
    expect(overlay.beamOf(1)!.visible).toBe(true);
  });

  it('label_rebuiltOnlyWhenTextChanges', () => {
    const { overlay, camera, drawn } = setup();
    const a = pin();
    overlay.update([a], near(a, 41), false, camera);
    overlay.update([a], near(a, 43), false, camera);
    overlay.update([a], near(a, 44), false, camera);
    expect(drawn).toEqual(['Camp 40 m']);
    overlay.update([a], near(a, 46), false, camera);
    expect(drawn).toEqual(['Camp 40 m', 'Camp 50 m']);
    overlay.update([pin({ label: 'Gate' })], near(a, 46), false, camera);
    expect(drawn).toEqual(['Camp 40 m', 'Camp 50 m', 'Gate 50 m']);
  });

  it('far_beamIsClampedAndKeepsOnScreenWidth', () => {
    const { overlay, camera } = setup();
    const a = pin();
    const v = near(a, 3000);
    camera.position.set(v.x, v.y, v.z);
    overlay.update([a], v, false, camera);
    const beam = overlay.beamOf(1)!;
    expect(beam.visible).toBe(true);
    expect(Math.hypot(beam.position.x - v.x, beam.position.z - v.z)).toBeCloseTo(1500, 3);
    expect(overlay.poolOf(1)!.visible).toBe(false);
    const ratio = beam.scale.x / 1500;
    // Farther plane (less haze): wider in metres, the same width on screen.
    camera.far = 1000; // haze: the limit drops to 800 m
    overlay.update([a], v, false, camera);
    expect(Math.hypot(beam.position.x - v.x, beam.position.z - v.z)).toBeCloseTo(800, 3);
    expect(beam.scale.x / 800).toBeCloseTo(ratio, 6);
    expect(beam.scale.x).toBeGreaterThan(0.5);
    // A near beam keeps its true width.
    const n = near(a, 20);
    camera.position.set(n.x, n.y, n.z);
    overlay.update([a], n, false, camera);
    expect(beam.scale.x).toBe(0.5);
  });

  it('far_beamIsDrawnAtFarPlaneDepth_nearBeamIsNot', () => {
    // The clamped far beam sits at <= 1500 m, so real depth would put it in front of any hill or mountain beyond that.
    // It is flagged through the slot material's uniform instead; the vertex shader then pins it to the far plane.
    const { overlay, camera } = setup();
    const a = pin();
    const farViewer = near(a, 3000);
    camera.position.set(farViewer.x, farViewer.y, farViewer.z);
    overlay.update([a], farViewer, false, camera);
    const mat = overlay.beamOf(1)!.material as THREE.MeshBasicMaterial;
    const flag = mat.userData[PIN_FAR_DEPTH_KEY] as { value: number };
    expect(flag.value).toBe(1);
    // Depth is still tested (a drawn mountain hides it) and never written (a beam must not hide anything).
    expect(mat.depthTest).toBe(true);
    expect(mat.depthWrite).toBe(false);
    expect(mat.fog).toBe(false); // haze and fog never tint it
    // Back in range: the beam stands at its true position with ordinary depth.
    const n = near(a, 20);
    camera.position.set(n.x, n.y, n.z);
    overlay.update([a], n, false, camera);
    expect(flag.value).toBe(0);
    // Out again.
    overlay.update([a], farViewer, false, camera);
    expect(flag.value).toBe(1);
  });

  it('far_beamFlagIsPerSlot', () => {
    // One viewer, one pin beside it and one 4 km away: only the distant slot is drawn at far-plane depth.
    const { overlay, camera } = setup();
    const a = pin({ slot: 1 });
    const b = pin({ slot: 2, x: a.x + 4000 });
    const v = near(a, 10);
    camera.position.set(v.x, v.y, v.z);
    overlay.update([a, b], v, false, camera);
    const f = (s: number) => ((overlay.beamOf(s)!.material as THREE.Material).userData[PIN_FAR_DEPTH_KEY] as { value: number }).value;
    expect(overlay.beamOf(2)!.visible).toBe(true);
    expect(f(1)).toBe(0);
    expect(f(2)).toBe(1);
  });

  it('far_beamShaderPinsDepthToFarPlane', () => {
    const { overlay } = setup();
    const mat = overlay.beamOf(1)!.material as THREE.MeshBasicMaterial;
    const shader = {
      vertexShader: THREE.ShaderLib.basic.vertexShader,
      fragmentShader: THREE.ShaderLib.basic.fragmentShader,
      uniforms: {} as Record<string, { value: unknown }>,
    };
    mat.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, null as never);
    // The patched program reads the slot's flag uniform (the same object the overlay writes each frame)...
    expect(shader.uniforms[PIN_FAR_DEPTH_UNIFORM]).toBe(mat.userData[PIN_FAR_DEPTH_KEY]);
    expect(shader.vertexShader).toContain(`uniform float ${PIN_FAR_DEPTH_UNIFORM};`);
    // ...and sets the clip z after the projection, so the depth is 1 - epsilon whatever the beam's real distance.
    const proj = shader.vertexShader.indexOf('#include <project_vertex>');
    const set = shader.vertexShader.indexOf('gl_Position.z = gl_Position.w *');
    expect(proj).toBeGreaterThan(-1);
    expect(set).toBeGreaterThan(proj);
    expect(PIN_FAR_DEPTH_Z_SCALE).toBeLessThan(1);
    expect(PIN_FAR_DEPTH_Z_SCALE).toBeGreaterThan(1 - 1e-4); // behind any drawn terrain, still inside the far plane
    // The flag, not the geometry, picks the branch (the program is shared by near and far).
    expect(shader.vertexShader).toMatch(new RegExp(`if \\(\\s*${PIN_FAR_DEPTH_UNIFORM}\\s*>`));
  });

  it('far_beamShaderPatchThrowsWithoutAnchor', () => {
    expect(() => patchFarBeamDepth('void main() { gl_Position = vec4(0.0); }')).toThrow(/project_vertex/);
  });

  it('far_beamProgramKeyIsSharedAcrossSlotsAndWarmup', () => {
    // One program for every slot, so the single warmup beam compiles the one the real beams use.
    const { overlay } = setup();
    const keys = [1, 2, 3, 4, 5].map((s) => (overlay.beamOf(s)!.material as THREE.Material).customProgramCacheKey());
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toContain('dwPinFar');
    const warm = overlay.warmupObject();
    let m: THREE.Mesh | null = null;
    warm.traverse((o) => { if ((o as THREE.Mesh).isMesh) m = o as THREE.Mesh; });
    expect((m!.material as THREE.Material).customProgramCacheKey()).toBe(keys[0]);
  });

  it('clear_hidesAndDispose_releasesGpuObjects', () => {
    const { scene, overlay, camera } = setup();
    const a = pin();
    overlay.update([a], near(a, 10), false, camera);
    const label = sprites(scene)[0] as THREE.Sprite;
    const map = label.material.map!;
    let disposed = 0;
    map.addEventListener('dispose', () => { disposed++; });
    overlay.clear();
    expect(scene.children.filter((c) => c.visible)).toHaveLength(0);
    overlay.update([a], near(a, 10), false, camera);
    overlay.dispose();
    expect(scene.children).toHaveLength(0);
    expect(disposed).toBeGreaterThanOrEqual(1);
  });

  it('syncFromStore_reads_entries', () => {
    const { scene, overlay, camera } = setup();
    const store = new PinStore();
    store.apply({ kind: 'snapshot', serverNowUnix: 0, entries: [pin({ slot: 2 })] });
    overlay.update(store.entries(), { x: 0, y: 0, z: 0 }, false, camera);
    expect(shown(scene)).toHaveLength(1);
  });

  it('label_factoryFails_oldTextNotReshown_noRetryPerFrame', () => {
    const scene = new THREE.Scene();
    let fail = false;
    let calls = 0;
    const overlay = new PinBeamOverlay(scene, () => {
      calls++;
      return fail ? null : { texture: new THREE.Texture(), width: 100, height: 50 };
    });
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 4000);
    const a = pin();
    overlay.update([a], near(a, 41), false, camera);
    const label = overlay.labelOf(1)!;
    expect(label.visible).toBe(true);
    expect(label.material.map).not.toBeNull();
    fail = true;
    overlay.update([a], near(a, 51), false, camera); // text changes to 50 m, the build fails
    expect(label.visible).toBe(false);
    expect(label.material.map).toBeNull();
    const before = calls;
    overlay.update([a], near(a, 52), false, camera);
    overlay.update([a], near(a, 53), false, camera);
    expect(calls).toBe(before);
    expect(label.visible).toBe(false);
    expect(overlay.beamOf(1)!.visible).toBe(true);
    fail = false;
    overlay.update([a], near(a, 21), false, camera); // next text change draws again
    expect(label.visible).toBe(true);
  });

  it('warmupObject_usesOverlayMaterials', () => {
    const { scene, overlay, camera } = setup();
    const warm = overlay.warmupObject();
    expect(overlay.warmupObject()).toBe(warm);
    const meshes: THREE.Mesh[] = [];
    const sprites2: THREE.Sprite[] = [];
    warm.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
      if ((o as THREE.Sprite).isSprite) sprites2.push(o as THREE.Sprite);
    });
    expect(meshes).toHaveLength(1);
    expect(sprites2).toHaveLength(1);
    expect(meshes[0].material).toBe(overlay.beamOf(1)!.material);
    expect(meshes[0].geometry).toBe(overlay.beamOf(1)!.geometry);
    expect(sprites2[0].material).toBe(overlay.labelOf(1)!.material);
    expect(sprites2[0].material.map).not.toBeNull(); // the mapped sprite program
    expect(meshes[0].position.y).toBeLessThan(-1000);
    // Never pickable, and a real label replaces the placeholder map.
    expect(meshes[0].raycast).not.toBe(THREE.Mesh.prototype.raycast);
    const a = pin();
    const placeholder = sprites2[0].material.map;
    overlay.update([a], near(a, 20), false, camera);
    expect(sprites2[0].material.map).not.toBe(placeholder);
    scene.add(warm);
    overlay.dispose();
    expect(warm.parent).toBeNull();
  });
});

describe('pinViewer', () => {
  const on: PinBeamGateInput = {
    isDreamWeave: true, hasStore: true, storeEnabled: true, gameStarted: true, hasObjects: true,
    worldHiddenByPortalSpace: false, teleportBusy: false,
  };
  it('pinBeamsActive_allConditionsMet', () => {
    expect(pinBeamsActive(on)).toBe(true);
  });
  it('pinBeamsActive_eachConditionGates', () => {
    for (const k of ['isDreamWeave', 'hasStore', 'storeEnabled', 'gameStarted', 'hasObjects'] as const) {
      expect(pinBeamsActive({ ...on, [k]: false }), k).toBe(false);
    }
    expect(pinBeamsActive({ ...on, worldHiddenByPortalSpace: true })).toBe(false);
    expect(pinBeamsActive({ ...on, teleportBusy: true })).toBe(false);
  });
  it('pinViewerIndoors_matchesRadar', () => {
    expect(pinViewerIndoors(false, 0)).toBe(false);
    expect(pinViewerIndoors(false, 0xa9b40021)).toBe(false); // outdoor cell
    expect(pinViewerIndoors(false, 0xa9b40100)).toBe(true); // a building cell
    expect(pinViewerIndoors(true, 0)).toBe(true); // a dungeon
  });
});
