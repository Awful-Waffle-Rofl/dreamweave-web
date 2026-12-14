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
import { applyViewerFade, viewerFadeLevel } from '../packages/renderer/src/scene/ViewerFade.js';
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
  // The fade is state on the player's record (`viewerFadeQ`) and nothing else: the player has no three root to hide (C1b-3e-3). What the earlier per-root `visible` / no-draw mark and the
  // paperdoll's `withoutViewerFade` clone did are gone with the model (the paperdoll is acgl2's own view of the figure, never the camera's fade).
  it('writes the level in millionths on the record, and a repeated level changes nothing', () => {
    for (const level of [1, 0.6, 0.123457, 0]) {
      const rec = new ObjectRecord();
      applyViewerFade(rec, level);
      expect(rec.viewerFadeQ).toBe(Math.round(level * 1e6));
      expect(viewerFadeLevel(rec)).toBeCloseTo(level, 6);
    }
    const rec = new ObjectRecord();
    applyViewerFade(rec, 0.5);
    rec.viewerFadeQ = 12345; // somebody else's write: an unchanged request must not stomp it
    applyViewerFade(rec, 0.5);
    expect(rec.viewerFadeQ).toBe(500000);
  });

  it('clamps to 0..1', () => {
    const rec = new ObjectRecord();
    applyViewerFade(rec, 2);
    expect(rec.viewerFadeQ).toBe(1000000);
    applyViewerFade(rec, -1);
    expect(rec.viewerFadeQ).toBe(0);
  });

  it('an own object made again while in first person is faded again: initLocalPlayerObject resets the record\'s level, so the next applyViewerFade fades the new object', () => {
    const rec = new ObjectRecord();
    const anchor = new THREE.Object3D();
    initLocalPlayerObject(anchor, { name: 'me', setupId: 0x02000001, objScale: 1 }, rec);
    applyViewerFade(rec, 1); // first person
    expect(rec.viewerFadeQ).toBe(1000000);
    initLocalPlayerObject(anchor, { name: 'me', setupId: 0x02000001, objScale: 1 }, rec); // a re-sent own CreateObject: the same record
    expect(rec.viewerFadeQ).toBe(0);
    applyViewerFade(rec, 1); // the camera is still in the head
    expect(rec.viewerFadeQ).toBe(1000000);
  });
});

// BUG.bunker-camera-in-head's viewer cell rule (which land cells the boom meets from an env cell):
// tests/verify-bug-viewer-cell-rule.ts.
