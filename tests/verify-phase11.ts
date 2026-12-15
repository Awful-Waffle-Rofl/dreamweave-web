/**
 * Phase 11 Verification: Three.js Scene + Camera + Textured Terrain
 * Tests SceneManager, CameraController — all in Node.js
 * (no WebGL context needed, Three.js scene/camera/geometry work in Node)
 */
import { describe, it, expect, beforeAll } from 'vitest';
import * as THREE from 'three';
import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager.js';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { TerrainManager } from '../packages/renderer/src/terrain/TerrainManager.js';
import { LandblockMesh, LandblockGeometry } from '../packages/renderer/src/terrain/LandblockMesh.js';
import { DatDatabase } from '../packages/dat-parser/src/index.js';
import { CellLandblock } from '../packages/dat-parser/src/file-types/CellLandblock.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { openDat } from './_harness/dat.js';
import { fogHex } from './_harness/skyFogRecord.js';
import { createSkyFogRecord } from '../packages/world-geom/src/records/skyLight.js';

const ROOT = resolve(__dirname, '..');
const CELL_DAT = resolve(ROOT, 'dat/client_cell_1.dat');
const hasCellDat = existsSync(CELL_DAT);

let cellDb: DatDatabase;

beforeAll(() => {
  if (!hasCellDat) return;
  cellDb = openDat(CELL_DAT);
});

describe.skipIf(!hasCellDat)('Phase 11: Three.js Scene + Camera + Textured Terrain', () => {

  // ───────── SceneManager ─────────
  describe('SceneManager', () => {
    it('creates the Scene and the world camera record', () => {
      const sm = new SceneManager();
      expect(sm.scene).toBeInstanceOf(THREE.Scene);
      expect(sm.cameraRecord.mirrored).toBe(true);
    });

    it('scene has no light of its own', () => {
      // CORE.17.e removed the undriven 0.8 directional; CORE.17.q removed the
      // sealed-interior fill that replaced it. Every world light now comes
      // from SkyboxRenderer (sun + DAT ambient), the DAT static lights and
      // the retail viewer light. DECOMP.environs-ambient-additive removed the
      // EnvironChange ambient holder: the override replaces the SkyboxRenderer
      // ambient instead of adding a second one.
      const sm = new SceneManager();
      let ambientCount = 0;
      let directionalCount = 0;
      sm.scene.traverse((child) => {
        if (child instanceof THREE.AmbientLight) ambientCount++;
        if (child instanceof THREE.DirectionalLight) directionalCount++;
      });
      expect(ambientCount).toBe(0);
      expect(directionalCount).toBe(0);
    });

    it('camera has default position above ground', () => {
      const sm = new SceneManager();
      expect(sm.cameraRecord.pos[1]).toBeGreaterThan(0);
    });

    it('renderer is null before initRenderer', () => {
      const sm = new SceneManager();
      expect(sm.renderer).toBeNull();
    });

    it('add/remove objects to scene', () => {
      const sm = new SceneManager();
      const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshBasicMaterial()
      );
      sm.add(mesh);
      expect(sm.scene.children).toContain(mesh);
      sm.remove(mesh);
      expect(sm.scene.children).not.toContain(mesh);
    });

    it('resize updates camera aspect ratio', () => {
      const sm = new SceneManager();
      sm.resize(1920, 1080);
      expect(sm.cameraRecord.aspect).toBeCloseTo(1920 / 1080, 2);
    });

    it('fog is set when configured', () => {
      const rec = createSkyFogRecord();
      new SceneManager({ fogColor: 0x87ceeb, fogNear: 100, fogFar: 1500, fogRecord: rec });
      // SceneManager only switches the fog on if fogColor is provided (not undefined), and gives the record the config's range
      expect([rec.on, rec.near, rec.far, fogHex(rec)]).toEqual([true, 100, 1500, '87ceeb']);
      const bare = createSkyFogRecord();
      new SceneManager({ fogRecord: bare });
      expect(bare.on).toBe(false);
    });
  });

  // ───────── CameraController ─────────
  describe('CameraController', () => {
    it('creates controller with camera', () => {
      const camera = new THREE.PerspectiveCamera();
      const ctrl = new CameraController(camera);
      expect(ctrl.camera).toBe(camera);
      expect(ctrl.runRate).toBe(1.0);
    });

    it('WASD moves camera position', () => {
      const camera = new THREE.PerspectiveCamera();
      camera.position.set(0, 0, 0);
      const ctrl = new CameraController(camera);
      ctrl.runRate = 2.5;

      // Press W (forward) for 1 second
      ctrl.simulateKeyDown('KeyW');
      ctrl.update(1.0);
      ctrl.simulateKeyUp('KeyW');

      // Camera should have moved (yaw=0 means forward is -Z)
      const pos = ctrl.position;
      expect(Math.abs(pos.z)).toBeGreaterThan(0);
    });

    it('strafing moves perpendicular to look direction', () => {
      const camera = new THREE.PerspectiveCamera();
      camera.position.set(0, 0, 0);
      const ctrl = new CameraController(camera);

      // Press Z (strafe left) — D is now keyboard turn, Z/C = strafe
      ctrl.simulateKeyDown('KeyZ');
      ctrl.update(1.0);
      ctrl.simulateKeyUp('KeyZ');

      // With yaw=0 the player faces AC south (−Z); CORE.18 — their left is
      // AC east, three +X.
      expect(ctrl.position.x).toBeGreaterThan(0);
    });

    it('mouse look changes yaw and pitch', () => {
      const camera = new THREE.PerspectiveCamera();
      const ctrl = new CameraController(camera);

      const initialYaw = ctrl.yaw;
      const initialPitch = ctrl.pitch;
      let t = 100; ctrl.clock = () => (t += 0.016);
      ctrl.frameRate.push(0.016); // SceneTool::m_FramesPerSecond (the render loop feeds it)

      // Retail mouse-look is opt-in (held middle button / F2) and each axis
      // acts after 5 consecutive non-zero calls (CameraSet::MouseLookHandler).
      ctrl.setMouseLook(true);
      for (let i = 0; i < 6; i++) { ctrl.simulateMouseMove(100, 50); ctrl.update(0.016); }

      expect(ctrl.yaw).not.toBe(initialYaw);
      expect(ctrl.pitch).not.toBe(initialPitch);
    });

    it('pitch is clamped to min/max', () => {
      const camera = new THREE.PerspectiveCamera();
      const ctrl = new CameraController(camera);

      // Look way down
      let t = 100; ctrl.clock = () => (t += 0.016);
      ctrl.setMouseLook(true);
      for (let i = 0; i < 6; i++) { ctrl.simulateMouseMove(0, 10000); ctrl.update(0.016); }
      expect(ctrl.pitch).toBeGreaterThanOrEqual(ctrl.minPitch);
      expect(ctrl.pitch).toBeLessThanOrEqual(ctrl.maxPitch);
    });

    it('setPosition updates camera position', () => {
      const camera = new THREE.PerspectiveCamera();
      const ctrl = new CameraController(camera);

      ctrl.setPosition(100, 200, 300);
      expect(camera.position.x).toBe(100);
      expect(camera.position.y).toBe(200);
      expect(camera.position.z).toBe(300);
    });

    it('no movement when no keys pressed', () => {
      const camera = new THREE.PerspectiveCamera();
      camera.position.set(10, 20, 30);
      const ctrl = new CameraController(camera);

      ctrl.update(1.0);

      expect(ctrl.position.x).toBe(10);
      expect(ctrl.position.y).toBe(20);
      expect(ctrl.position.z).toBe(30);
    });
  });

  // ───────── Terrain coordinate system ─────────
  describe('Terrain coordinate system', () => {
    it('worldToBlock converts correctly', () => {
      // 100 * 192 = world position for block 100
      const { blockX, blockY } = TerrainManager.worldToBlock(100 * 192, 150 * 192);
      expect(blockX).toBe(100);
      expect(blockY).toBe(150);
    });

    it('blockToFileId and fileIdToBlock are inverse operations', () => {
      const fileId = TerrainManager.blockToFileId(0xA9, 0xB3);
      const { blockX, blockY } = TerrainManager.fileIdToBlock(fileId);
      expect(blockX).toBe(0xA9);
      expect(blockY).toBe(0xB3);
    });

    it('landblock mesh positions span 192m', () => {
      const data = { heights: new Array(81).fill(0) };
      const lbMesh = new LandblockMesh(data);
      lbMesh.geometry.computeBoundingBox();
      const bb = lbMesh.geometry.boundingBox!;
      expect(bb.max.x - bb.min.x).toBe(192);
      expect(bb.max.z - bb.min.z).toBe(192);
    });

    it('5×5 grid loads 25 landblocks', () => {
      const tm = new TerrainManager({ loadRadius: 2 }); // 2 = 5×5
      const mockDb = {
        hasFile: () => true,
        getReader: () => null,
      };
      const mockReader = {
        read: () => ({ heights: new Array(81).fill(0) }),
      };
      tm.init(mockDb, mockReader);

      tm.update(128 * 192, 128 * 192);
      expect(tm.getLoadedMeshes().size).toBe(25);
    });
  });

  // ───────── Vite config and HTML ─────────
  describe('Vite dev server files', () => {
    it('vite.config.ts exists', () => {
      expect(existsSync(resolve(ROOT, 'vite.config.ts'))).toBe(true);
    });

    it('renderer index.html exists', () => {
      expect(existsSync(resolve(ROOT, 'packages/renderer/index.html'))).toBe(true);
    });

    it('renderer main.ts entry point exists', () => {
      expect(existsSync(resolve(ROOT, 'packages/renderer/src/main.ts'))).toBe(true);
    });
  });
});
