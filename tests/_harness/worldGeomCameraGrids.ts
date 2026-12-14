/**
 * Fixtures for the @ac/world-geom camera-matrix golden test (tests/verify-world-geom-camera.ts).
 *
 * The question: for a camera pose and the Config field of view, the viewport and the portal zoom, what are the world
 * camera's view and projection matrices (the CORE.18 mirrored projection included). The old answers are pinned in
 * worldGeomCameraGoldenValues.ts (read off the three.js SceneManager camera before the three cutover). The 14 poses are frozen in
 * tests/fixtures/world-geom-camera-poses.json: they came from the real RetailCameraRig and direct Euler poses, computed once by
 * the three.js code; this file no longer imports three.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface PoseCase { name: string; position: [number, number, number]; quaternion: [number, number, number, number]; scale?: [number, number, number] }

const POSES: PoseCase[] = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/world-geom-camera-poses.json'), 'utf8'));
export function poseCases(): PoseCase[] { return POSES.map((p) => ({ ...p })); }

export interface LensCase { name: string; gameFov: number; width: number; height: number; zoom: number | null; near: number | null; far: number | null; fovFirst: boolean }

/** Config fov x viewport x portal zoom x near/far config. Out-of-range results (retail rejects them) are cases too. */
export function lensCases(): LensCase[] {
  const out: LensCase[] = [];
  const views: Array<[number, number]> = [[1280, 720], [800, 600], [1920, 1080], [1000, 1000], [600, 1000], [3440, 1440], [4000, 700], [128, 1280]];
  for (const fov of [20, 45, 70, 90, 120, 170, 200]) for (const [w, h] of views) for (const zoom of [null, 1, 0.5, 2, 10, 5000]) {
    out.push({ name: `fov ${fov} ${w}x${h} zoom ${zoom}`, gameFov: fov, width: w, height: h, zoom, near: null, far: null, fovFirst: false });
  }
  for (const [near, far] of [[0.05, 1000], [0.5, 200], [1, 4000]] as const) for (const [w, h] of [[1280, 720], [800, 600]] as const) for (const zoom of [null, 3]) {
    out.push({ name: `near ${near} far ${far} ${w}x${h} zoom ${zoom}`, gameFov: 90, width: w, height: h, zoom, near, far, fovFirst: false });
  }
  // setGameFov before the first resize (the aspect is still 1), and a zoom set before the resize.
  for (const fov of [60, 90, 140]) out.push({ name: `fov ${fov} set before resize`, gameFov: fov, width: 1280, height: 720, zoom: 2, near: null, far: null, fovFirst: true });
  return out;
}
