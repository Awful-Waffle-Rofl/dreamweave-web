/** Test helpers for the sky fog record (records/skyLight.ts): a record with values, and its colour as the display shows it. */
import { createSkyFogRecord, setFogColorHex, type SkyFogRecord } from '../../packages/world-geom/src/records/skyLight.js';

/** A fog record that is on, with the given 0xRRGGBB colour and range. */
export function makeFog(hex = 0, near = 1, far = 2): SkyFogRecord {
  const rec = createSkyFogRecord();
  rec.on = true;
  setFogColorHex(rec, hex);
  rec.near = near;
  rec.far = far;
  return rec;
}

/** The colour as display bytes. */
export function fogBytes(rec: SkyFogRecord): [number, number, number] {
  return [Math.round(rec.color[0] * 255), Math.round(rec.color[1] * 255), Math.round(rec.color[2] * 255)];
}

/** The colour as a lowercase rrggbb string. */
export function fogHex(rec: SkyFogRecord): string {
  return fogBytes(rec).map((b) => b.toString(16).padStart(2, '0')).join('');
}
