/**
 * Fixtures for the Enhanced High sun aim (packages/renderer/src/dreamweave/gfx/shadows/sunAim.ts): directions, a
 * retail sun light, and the sky disc record as SkyboxRenderer writes it around a viewer with the retail sun disc in it.
 */
import * as THREE from 'three';
import { createSkyLightsRecord, setSunDir, type SkyLightsRecord } from '../../packages/world-geom/src/records/skyLight.js';
import { createSkyDiscRecord, setSkyDiscs, type SkyDisc, type SkyDiscRecord } from '../../packages/world-geom/src/records/skyDisc.js';
import { SUN_GFX_ID } from '../../packages/renderer/src/dreamweave/gfx/skydetail/index.js';

export const DEG = Math.PI / 180;
/** A three Vector3 for tests that must not import three themselves (the three-import ratchet counts a test's own import). */
export const vec3 = (x: number, y: number, z: number): THREE.Vector3 => new THREE.Vector3(x, y, z);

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
 * The sky disc record (records/skyDisc.ts) as SkyboxRenderer writes it around a viewer with the retail sun in it: the sun's sky object at the ground-level origin (0, -viewerHeight, 0) * 1/4
 * relative to the viewer, turned `angle` degrees about z, its disc the retail sun quad (0x01001348: x 1050, y and z +-300 in AC axes, so its centre is (1050, 0, 0)) at 1/4 scale, with the
 * arc window and shown flag asked for. A moon comes first in the record, so the finder must pick by kind, not by position. Returns the record, the sun and the disc's expected direction
 * from the viewer, worked out by hand: the scaled, turned centre plus the viewer-relative position plus the sky group's offset off the eye plane (1.13, 0, 0.61).
 */
export function skyWithSun(_viewer: THREE.Vector3, angle: number, viewerHeight: number, o: SkyWithSunOptions = {}): { rec: SkyDiscRecord; sun: SkyDisc; expected: THREE.Vector3 } {
  const k = 0.25;
  const a = angle * DEG;
  const moon: SkyDisc = {
    gfxId: 0x01001f67, kind: 'moon', index: 0, begin: 0.55, end: 1, cx: 5, cy: 6, cz: 7, image: null, shown: true, rotY: 0, rotZ: 0.3, posX: 1, posY: 2, posZ: 3,
  };
  const sun: SkyDisc = {
    gfxId: SUN_GFX_ID, kind: 'sun', index: 1, begin: (o.window ?? [0.16, 0.94])[0], end: (o.window ?? [0.16, 0.94])[1], cx: 1050, cy: 0, cz: 0, image: null,
    shown: o.visible ?? true, rotY: 0, rotZ: a, posX: 0, posY: -viewerHeight * k, posZ: 0,
  };
  const rec = createSkyDiscRecord();
  setSkyDiscs(rec, [moon, sun]);
  const expected = new THREE.Vector3(1050 * Math.cos(a) * k + 1.13, 1050 * Math.sin(a) * k - viewerHeight * k, 0.61).normalize();
  return { rec, sun, expected };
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
