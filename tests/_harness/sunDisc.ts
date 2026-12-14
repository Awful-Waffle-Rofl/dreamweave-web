/**
 * Fixtures for the Enhanced High sun aim (packages/renderer/src/dreamweave/gfx/shadows/sunAim.ts): directions, a
 * retail sun light, and the sky group as SkyboxRenderer builds it around a viewer with the retail sun disc in it.
 */
import * as THREE from 'three';
import { createSkyLightsRecord, setSunDir, type SkyLightsRecord } from '../../packages/world-geom/src/records/skyLight.js';
import { SUN_GFX_ID } from '../../packages/renderer/src/dreamweave/gfx/skydetail/index.js';

export const DEG = Math.PI / 180;

/** Unit direction (three axes: x east, y up, z north) at elevation `el` and azimuth `az` (degrees clockwise from north). */
export const dirAt = (el: number, az: number): THREE.Vector3 =>
  new THREE.Vector3(Math.sin(az * DEG) * Math.cos(el * DEG), Math.sin(el * DEG), Math.cos(az * DEG) * Math.cos(el * DEG));
export const elOf = (v: THREE.Vector3): number => Math.asin(v.clone().normalize().y) / DEG;
export const azOf = (v: THREE.Vector3): number => ((Math.atan2(v.x, v.z) / DEG) + 360) % 360;
export const angleDeg = (a: THREE.Vector3, b: THREE.Vector3): number => a.clone().normalize().angleTo(b.clone().normalize()) / DEG;

/** A lights record with a retail sun at (el, az), as SkyboxRenderer's light tick writes it. */
export function retailSun(el: number, az: number, intensity = 0.78): SkyLightsRecord {
  const rec = createSkyLightsRecord();
  const d = dirAt(el, az);
  setSunDir(rec, d.x, d.y, d.z);
  rec.sunIntensity = intensity;
  return rec;
}

/** The world direction of the record's sun (unit, toward the sun). */
export function lightDir(l: SkyLightsRecord): THREE.Vector3 {
  return new THREE.Vector3(l.sunDir[0], l.sunDir[1], l.sunDir[2]);
}

export interface SkyWithSunOptions { visible?: boolean; window?: [number, number] }

/**
 * The sky group as SkyboxRenderer builds it around a viewer: the group on the camera, the sun's pivot (tagged
 * skyGfxId and its arc window) at the ground-level origin (0, -viewerHeight, 0) * 1/4 and turned `angle` degrees
 * about three's z, holding the retail sun quad (0x01001348: x 1050, y and z +-300 in AC axes, textured) at 1/4 scale.
 * Returns the group and the disc's expected direction from the viewer, worked out by hand.
 */
export function skyWithSun(viewer: THREE.Vector3, angle: number, viewerHeight: number, o: SkyWithSunOptions = {}): { group: THREE.Group; pivot: THREE.Group; expected: THREE.Vector3 } {
  const k = 0.25;
  const group = new THREE.Group();
  group.position.copy(viewer);
  const pivot = new THREE.Group();
  pivot.userData.skyGfxId = SUN_GFX_ID;
  pivot.userData.skyArcWindow = o.window ?? [0.16, 0.94];
  pivot.position.set(0, -viewerHeight * k, 0);
  pivot.rotation.set(0, 0, angle * DEG);
  pivot.visible = o.visible ?? true;
  const quad = new THREE.PlaneGeometry(600, 600).rotateY(Math.PI / 2).translate(1050, 0, 0);
  const mesh = new THREE.Mesh(quad, new THREE.MeshBasicMaterial({ map: new THREE.Texture() }));
  mesh.scale.setScalar(k);
  pivot.add(mesh);
  // A moon pivot first, so the finder must pick by tag, not by position.
  const moon = new THREE.Group(); moon.userData.skyGfxId = 0x01001f67; moon.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1)));
  group.add(moon, pivot);
  group.updateMatrixWorld(true);
  const a = angle * DEG;
  const expected = new THREE.Vector3(1050 * Math.cos(a), 1050 * Math.sin(a) - viewerHeight, 0).normalize();
  return { group, pivot, expected };
}

/** A camera at `p` looking north. */
export function cameraAt(p: THREE.Vector3): THREE.PerspectiveCamera {
  const c = new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
  c.position.copy(p);
  c.lookAt(p.x, p.y, p.z + 10);
  c.updateMatrixWorld(true);
  return c;
}

/** Holtburg viewer (live probe 2026-12-02: camera y 96.3), Sunny day group. */
export const VIEWER = new THREE.Vector3(32531.9, 96.3, 34562.3);
/** time -> retail light [el, az] (DAT dir_pitch / dir_heading, interpolated) and the sun arc angle (begin -23, end 203, t 0.16..0.94). */
export const SUNNY: Record<string, { retail: [number, number]; angle: number }> = {
  '0.30': { retail: [26.18, 90], angle: 17.56 },
  '0.40': { retail: [46.76, 90], angle: 46.54 },
  '0.58': { retail: [83.82, 90], angle: 98.69 },
  '0.70': { retail: [62.79, 270], angle: 133.46 },
};
