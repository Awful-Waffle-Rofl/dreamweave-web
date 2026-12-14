/**
 * CORE.18.b.a — the retail in-head view and the camera's player translucency.
 *
 * acclient.exe: CameraSet::Closer @ 004586d0 refuses a step below
 * CAMERA_MIN_CHAR_DIST (0.5); CameraManager::OnAction 0x3a → CameraSet::SetInHead
 * @ 00458ce0 (viewer_offset (0, CAMERA_IN_HEAD_Y 0.18, 0), target direction
 * (0, 1, 0)); CameraSet::UpdateCamera @ 00458ae0 sets the player's
 * translucency: 1 in the head, else 1 − (0.2 − d) / (0.2 − 0.45) clamped when
 * the viewer is within CAMERA_MIN_CHAR_DIST2 (0.45) of the pivot, else 0.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import {
  CAMERA_IN_HEAD_Y, CAMERA_MIN_CHAR_DIST2, CAMERA_MIN_CHAR_TRANS_DIST, cameraPlayerTranslucency,
} from '../packages/renderer/src/scene/RetailCamera.js';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { initLocalPlayerObject } from '../packages/renderer/src/world/LocalPlayerObject.js';
import { applyViewerFade, viewerFadeLevel, withoutViewerFade } from '../packages/renderer/src/scene/ViewerFade.js';
import { ACT } from '../packages/renderer/src/input/KeybindDefaults.js';

describe('CORE.18.b.a retail camera translucency curve', () => {
  it('uses the .rdata constants', () => {
    expect(CAMERA_IN_HEAD_Y).toBe(0.18);
    expect(CAMERA_MIN_CHAR_DIST2).toBe(0.45);
    expect(CAMERA_MIN_CHAR_TRANS_DIST).toBe(0.2);
  });

  it('is fully translucent in the head regardless of distance', () => {
    expect(cameraPlayerTranslucency(true, 5)).toBe(1);
  });

  it('is opaque at and beyond CAMERA_MIN_CHAR_DIST2', () => {
    expect(cameraPlayerTranslucency(false, 0.45)).toBe(0);
    expect(cameraPlayerTranslucency(false, 2.87)).toBe(0);
  });

  it('fades linearly from 0.45 m (opaque) to 0.2 m (invisible) and clamps', () => {
    expect(cameraPlayerTranslucency(false, 0.325)).toBeCloseTo(0.5, 6);
    expect(cameraPlayerTranslucency(false, 0.4)).toBeCloseTo(0.2, 6);
    expect(cameraPlayerTranslucency(false, 0.2)).toBeCloseTo(1, 6);
    expect(cameraPlayerTranslucency(false, 0.05)).toBe(1);
  });
});

describe('CORE.18.b.a in-head camera', () => {
  it('the wheel alone never yields the in-head translucency', () => {
    const c = new CameraController(new THREE.PerspectiveCamera());
    c.zoomBy(-1000);
    for (let i = 0; i < 300; i++) c.update(1 / 60);
    expect(c.isFirstPerson).toBe(false);
    // The closest boom (0.602 m) keeps the player opaque — only collision can fade it.
    expect(cameraPlayerTranslucency(c.isFirstPerson, c.cameraDistance)).toBe(0);
  });

  it('action 0x3a is the retail First Person Camera action', () => {
    expect(ACT.FirstPersonCamera).toBe(0x3a);
  });
});

describe('CORE.18.b.a applyViewerFade', () => {
  // The fade is state on the player's record (`viewerFadeQ`); the three root keeps `visible` and the no-draw mark for the scene-graph consumers. The per-mesh material clones this
  // used to swap in (and their tests: never writing the shared material, restoring it at 0, scaling an already-translucent one) went with three's draw of the world.
  function playerLike(): { root: THREE.Group; rec: ObjectRecord } {
    const root = new THREE.Group();
    root.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
    return { root, rec: new ObjectRecord() };
  }

  it('the paperdoll\'s clone of a first-person (hidden) or half-faded player is whole; the live model stays as it was', () => {
    for (const level of [1, 0.6]) {
      const { root, rec } = playerLike();
      applyViewerFade(rec, root, level);
      const clone = withoutViewerFade(rec, root, () => root.clone(true));
      expect(clone.visible).toBe(true);
      expect(clone.userData.acNoDraw).toBeUndefined();
      // The world view keeps its fade.
      expect(viewerFadeLevel(rec)).toBe(level);
      expect(rec.viewerFadeQ).toBe(Math.round(level * 1e6));
      expect(root.visible).toBe(level < 1);
    }
    // Not faded: just the callback.
    const plain = playerLike();
    expect(withoutViewerFade(plain.rec, plain.root, () => 7)).toBe(7);
  });

  it('a model rebuilt while in first person is faded again: initLocalPlayerObject resets the record\'s level, so the next applyViewerFade hides the new root', () => {
    const rec = new ObjectRecord();
    const first = playerLike().root;
    initLocalPlayerObject(first, { name: 'me', setupId: 0x02000001, objScale: 1 }, rec);
    applyViewerFade(rec, first, 1); // first person
    expect(first.visible).toBe(false);
    expect(rec.viewerFadeQ).toBe(1000000);
    const rebuilt = playerLike().root; // a re-sent own CreateObject: a new model, the same record
    initLocalPlayerObject(rebuilt, { name: 'me', setupId: 0x02000001, objScale: 1 }, rec);
    expect(rec.viewerFadeQ).toBe(0);
    expect(rebuilt.visible).toBe(true);
    applyViewerFade(rec, rebuilt, 1); // the camera is still in the head
    expect(rebuilt.visible).toBe(false);
    expect(rebuilt.userData.acNoDraw).toBe(true);
    expect(rec.viewerFadeQ).toBe(1000000);
  });

  it('fully translucent hides the root and marks it no-draw; the next fade level brings it back', () => {
    const { root, rec } = playerLike();
    applyViewerFade(rec, root, 0.5);
    expect(root.visible).toBe(true);
    applyViewerFade(rec, root, 1);
    expect(root.visible).toBe(false);
    expect(root.userData.acNoDraw).toBe(true);
    applyViewerFade(rec, root, 0);
    expect(root.visible).toBe(true);
    expect(root.userData.acNoDraw).toBeUndefined();
    expect(rec.viewerFadeQ).toBe(0);
  });
});

// BUG.bunker-camera-in-head's viewer cell rule (which land cells the boom meets from an env cell):
// tests/verify-bug-viewer-cell-rule.ts.
