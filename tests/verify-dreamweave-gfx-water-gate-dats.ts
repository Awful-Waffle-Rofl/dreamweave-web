/**
 * The water mirror's visibility gate on the REAL terrain of the gfx-ab water scenes (DAT-gated: skipped where the
 * end-of-retail DATs are absent, as in CI; run locally with ACJS_DAT_DIR). The synthetic equivalents in
 * verify-dreamweave-gfx-water-mirror.ts always run; this pins the decision on the actual landblocks.
 *
 * Measured live (gfx-ab water-live2): at holtburg-noon the mirror rendered for +4.7 ms render CPU while water changed
 * 0.067% of the frame. A terrain ray-march of the same view (no buildings) puts the water at H in sight on 0.27% of the
 * screen there, 15.0% at holtburg-river-noon and 29.3% at coast-noon. The cameras follow the scenes: a fixed `look`
 * where the scene has one, else the default chase boom (2.75 m behind the feet, pivot 1.5 m plus 0.825 m up, aimed at
 * the pivot); 1568 x 775, the retail 90 degree vertical field of view, far 4000.
 */
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { WaterField, idOf } from '../packages/renderer/src/dreamweave/gfx/water/field.js';
import { fieldSize } from '../packages/renderer/src/dreamweave/gfx/water/contract.js';
import { pickMirrorHeight, scoreWaterHeights } from '../packages/renderer/src/dreamweave/gfx/water/mirrorMath.js';
import { WATER_VIS_MAX_SAMPLES, WaterVisibilityEstimator } from '../packages/renderer/src/dreamweave/gfx/water/mirrorVisibility.js';
import { WATER_MIRROR_MIN_SCORE, WATER_MIRROR_REFINE, WATER_MIRROR_VISIBLE_OFF, WATER_MIRROR_VISIBLE_ON } from '../packages/renderer/src/dreamweave/gfx/water/mirror.js';
import { WaterEntryTable } from '../packages/renderer/src/dreamweave/gfx/water/mirrorVisibility.js';
import { WATER_MIRROR_HYSTERESIS, WATER_MIRROR_SCORE_MIN_D_M } from '../packages/renderer/src/dreamweave/gfx/water/constants.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const W = 1568, H = 775;
let R = 4;
interface Scene { lb: number; x: number; y: number; z: number; quat: [number, number, number, number]; look?: { az: number; alt: number; hfov: number } }
// tools/lib/gfx-ab-lib.ts SCENES and tools/lib/gfx-ab-expect/water.ts (the telelocs and looks).
const HOLTBURG_NOON: Scene = { lb: 0xa9b4, x: 84.3, y: 5.0, z: 94, quat: [0.9969, 0, 0, -0.0785] };
const RIVER_NOON: Scene = { lb: 0xadb4, x: 140, y: 66, z: 31.5, quat: [0.8290, 0, 0, 0.5592], look: { az: 292, alt: -4, hfov: 80 } };
const COAST_NOON: Scene = { lb: 0xe8d2, x: 6, y: 66, z: 1, quat: [0.9914, 0, 0, 0.1305], look: { az: 345, alt: 0, hfov: 100 } };

describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('water mirror visibility gate on the real gfx-ab scenes', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let read: (sc: Scene) => { field: WaterField; camera: THREE.PerspectiveCamera };

  beforeAll(async () => {
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const { RegionDesc, CellLandblock } = await import('@ac/dat-parser');
    const { LandblockMesh } = await import('../packages/renderer/src/terrain/LandblockMesh.js');
    const portal = openDat(DAT_PATHS.portal), cell = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const table: number[] = (region as any).landDefs?.landHeightTable ?? (region as any).landHeightTable;
    read = (sc) => {
      const pbx = sc.lb >> 8, pby = sc.lb & 0xff;
      const field = new WaterField(fieldSize(R));
      for (let bx = pbx - R; bx <= pbx + R; bx++) for (let by = pby - R; by <= pby + R; by++) {
        const data = cell.getFileData(idOf(bx, by));
        if (!data) continue;
        const lb = CellLandblock.read(new DatReader(data));
        field.addBlock(idOf(bx, by), new LandblockMesh({ heights: lb.heights, terrain: lb.terrain, landHeightTable: table } as never) as never);
      }
      const feet = new THREE.Vector3(pbx * 192 + sc.x, sc.z, pby * 192 + sc.y);
      const th = 2 * Math.atan2(sc.quat[3], sc.quat[0]);
      const head = new THREE.Vector3(-Math.sin(th), 0, Math.cos(th));
      const pos = feet.clone().addScaledVector(head, -2.75);
      pos.y += 1.5 + 0.825;
      let dir: THREE.Vector3, vfov = 90;
      if (sc.look) {
        const D = Math.PI / 180, a = sc.look.az * D, b = sc.look.alt * D;
        dir = new THREE.Vector3(Math.sin(a) * Math.cos(b), Math.sin(b), Math.cos(a) * Math.cos(b));
        vfov = (2 * Math.atan(Math.tan((sc.look.hfov * D) / 2) * H / W)) / D;
      } else dir = feet.clone().add(new THREE.Vector3(0, 1.5, 0)).sub(pos).normalize();
      const camera = new THREE.PerspectiveCamera(vfov, W / H, 0.1, 4000);
      camera.position.copy(pos);
      camera.lookAt(pos.clone().add(dir));
      camera.updateMatrixWorld(true);
      return { field, camera };
    };
  });

  const gate = (sc: Scene, stop?: number) => {
    const { field, camera } = read(sc);
    const pv = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const frustum = new THREE.Frustum().setFromProjectionMatrix(pv);
    const sums = field.summaries();
    const best = scoreWaterHeights(sums, camera.position, (b) => frustum.intersectsBox(b), WATER_MIRROR_SCORE_MIN_D_M)[0];
    const out = { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 };
    if (!best) return { h: null, ...out }; // no water in view at all: the mirror reports nowater
    new WaterVisibilityEstimator().estimate(sums, best.height, pv, camera.position, field, out, stop);
    return { h: best.height, ...out };
  };

  it('holtburg-river-night yaw path (live flicker6b): a sideways walk at az 326 toggles the gate at most once, as the true share does', () => {
    // The live sweep turned 2 deg per frame from az 250, alt -6; at frame 37/38 the gate read 1/48 then 0/48 samples
    // (1.11% then 0) while an offline terrain ray-march still put the river at 2.2% of the screen. Here the draw distance is
    // the High tier's 15, the camera the scene's chase-boom estimate, and the "truth" a 4096-sample estimate.
    R = 15;
    try {
      const { field, camera } = read({ ...RIVER_NOON, look: { az: 326, alt: -6, hfov: 80 } });
      const table = new WaterEntryTable().load(field.summaries());
      const truth = new WaterVisibilityEstimator({ samples: 4096 }), est = new WaterVisibilityEstimator();
      const o = { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 };
      const a = (326 * Math.PI) / 180, side = new THREE.Vector3(Math.cos(a), 0, -Math.sin(a));
      const base = camera.position.clone(), pv = new THREE.Matrix4();
      const gate = () => { let on: boolean | null = null, toggles = 0; return (v: number) => { const n = v >= (on === false || on === null ? WATER_MIRROR_VISIBLE_ON : WATER_MIRROR_VISIBLE_OFF); if (on !== null && n !== on) toggles++; on = n; return toggles; }; };
      const g48 = gate(), gRef = gate(), gT = gate();
      let t48 = 0, tRef = 0, tT = 0;
      for (let k = 0; k <= 80; k++) {
        camera.position.copy(base).addScaledVector(side, (k - 40) * 0.25);
        camera.updateMatrixWorld(true);
        pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        truth.estimate(table, 28, pv, camera.position, field, o); tT = gT(o.visible);
        est.estimate(table, 28, pv, camera.position, field, o, 2 * WATER_MIRROR_VISIBLE_ON); t48 = g48(o.visible);
        est.estimate(table, 28, pv, camera.position, field, o, 2 * WATER_MIRROR_VISIBLE_ON, WATER_MIRROR_REFINE); tRef = gRef(o.visible);
      }
      // The view at the walk's centre, without the early stop: the boxes ask for about 177 samples, under the 192 cap.
      camera.position.copy(base); camera.updateMatrixWorld(true);
      pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      est.estimate(table, 28, pv, camera.position, field, o, undefined, WATER_MIRROR_REFINE);
      expect(o.samples).toBeGreaterThanOrEqual(170);
      expect(tT).toBe(1);
      expect(t48).toBeGreaterThan(1);
      expect(tRef).toBeLessThanOrEqual(1);
    } finally { R = 4; }
  });

  it('far water from the Holtburg hilltop (owner video 2026-12-03, 42.3N 33.3E facing NW, Very High draw distance): a slow turn never toggles the gate, as the true share never does', () => {
    // The flashing far water: the 28 m water is 1.0-2.4% of the screen in sight over the hills (a 4096-sample estimate),
    // inside the hysteresis band's reach, while 48 samples (the per-sample rule asks for only about 26: the boxes are
    // about 8% of the screen) swung 0.48-2.18% and switched the mirror on and off as the camera turned. Feet at cell
    // (0, 2) of 0xA9B4 (x 12, y 60), the default chase boom, 1920 x 1080 at the retail 90 degree vertical field of view,
    // 3 degrees down, turning 300 -> 360 -> 300 degrees in 0.25 degree steps (the gate re-evaluates on 0.1 degree).
    R = 15;
    try {
      const { field } = read({ lb: 0xa9b4, x: 12, y: 60, z: 0, quat: [1, 0, 0, 0] });
      const table = new WaterEntryTable().load(field.summaries());
      const feet = new THREE.Vector3(0xa9 * 192 + 12, 0, 0xb4 * 192 + 60);
      let lo = -100, hi = 400; // the ground under the feet
      for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (field.terrainAbove(feet.x, feet.z, m)) lo = m; else hi = m; }
      feet.y = lo;
      const truth = new WaterVisibilityEstimator({ samples: 4096 }), est = new WaterVisibilityEstimator();
      const o = { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 };
      const gate = () => { let on: boolean | null = null, toggles = 0; return (v: number) => { const n = v >= (on === false || on === null ? WATER_MIRROR_VISIBLE_ON : WATER_MIRROR_VISIBLE_OFF); if (on !== null && n !== on) toggles++; on = n; return toggles; }; };
      const gT = gate(), gOld = gate(), gNow = gate();
      let tT = 0, tOld = 0, tNow = 0, minTruth = 1, maxTruth = 0, capped = 0;
      const resolutionOnly = { below: WATER_MIRROR_REFINE.below, perSample: WATER_MIRROR_REFINE.perSample }; // before minSamples
      const pv = new THREE.Matrix4(), D = Math.PI / 180, b = -3 * D;
      const azs: number[] = [];
      for (let az = 300; az <= 360; az += 0.25) azs.push(az);
      for (let az = 360; az >= 300; az -= 0.25) azs.push(az);
      for (const az of azs) {
        const a = az * D;
        const camera = new THREE.PerspectiveCamera(90, 1920 / 1080, 0.1, 4000);
        camera.position.copy(feet).add(new THREE.Vector3(-2.75 * Math.sin(a), 1.5 + 0.825, -2.75 * Math.cos(a)));
        camera.lookAt(camera.position.clone().add(new THREE.Vector3(Math.sin(a) * Math.cos(b), Math.sin(b), Math.cos(a) * Math.cos(b))));
        camera.updateMatrixWorld(true);
        pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        truth.estimate(table, 28, pv, camera.position, field, o);
        tT = gT(o.visible); minTruth = Math.min(minTruth, o.visible); maxTruth = Math.max(maxTruth, o.visible);
        est.estimate(table, 28, pv, camera.position, field, o, 2 * WATER_MIRROR_VISIBLE_ON, resolutionOnly);
        tOld = gOld(o.visible);
        est.estimate(table, 28, pv, camera.position, field, o, 2 * WATER_MIRROR_VISIBLE_ON, WATER_MIRROR_REFINE);
        tNow = gNow(o.visible);
        if (o.samples === WATER_VIS_MAX_SAMPLES) capped++;
      }
      // The fixture is what it claims: the only water height in the field, truly over the on threshold the whole way.
      expect(new Set([...field.summaries()].flatMap((s) => s.heights.map((e) => Math.round(e.height * 100))))).toEqual(new Set([2800]));
      expect([minTruth > WATER_MIRROR_VISIBLE_ON, maxTruth < 0.03]).toEqual([true, true]);
      expect(tT).toBe(0);
      // eslint-disable-next-line no-console
      console.log(`far-water turn: truth ${(minTruth * 100).toFixed(2)}-${(maxTruth * 100).toFixed(2)}%, toggles truth ${tT} / per-sample rule ${tOld} / shipped ${tNow}, ${capped} of ${azs.length} views at the cap`);
      expect(tOld).toBeGreaterThan(2); // the per-sample rule alone: the gate follows the sampling noise
      expect(tNow).toBe(0); // borderline views sampled to the cap: the gate holds, as the truth does
      expect(capped).toBeGreaterThan(0);
    } finally { R = 4; }
  });

  it('the coast (0xE8D2) on a full turn: a short early-stop prefix never carries the gate, so it toggles about as often as the truth', () => {
    // With the early stop allowed after 16 samples, a prefix that read high (20 samples: 2.02% where the truth was 0.59%)
    // stopped, turned the gate on and skipped the top-up: a 360 degree turn in 0.25 degree steps toggled 48 / 9 / 14
    // times at these three spots against the truth's 4 / 2 / 2. WATER_VIS_MIN_SAMPLES 64 (with the open-water stop at
    // WATER_VIS_OPEN_STOP_SAMPLES kept) measured 8 / 3 / 4, the same as no early stop at all: what is left is the
    // 192-sample estimate's own noise near a threshold the truth crosses.
    // The default chase boom, 1920 x 1080 at 90 degrees vertical, 3 degrees down, radius 15.
    R = 15;
    try {
      const { field } = read({ ...COAST_NOON, look: undefined });
      const table = new WaterEntryTable().load(field.summaries());
      const truth = new WaterVisibilityEstimator({ samples: 4096 }), est = new WaterVisibilityEstimator();
      const o = { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 };
      const gate = () => { let on: boolean | null = null, toggles = 0; return (v: number) => { const n = v >= (on === false || on === null ? WATER_MIRROR_VISIBLE_ON : WATER_MIRROR_VISIBLE_OFF); if (on !== null && n !== on) toggles++; on = n; return toggles; }; };
      const pv = new THREE.Matrix4(), D = Math.PI / 180, b = -3 * D;
      const found: string[] = [];
      for (const [x, y] of [[12, 12], [96, 12], [96, 96]]) {
        const feet = new THREE.Vector3(0xe8 * 192 + x, 0, 0xd2 * 192 + y);
        let lo = -100, hi = 400;
        for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (field.terrainAbove(feet.x, feet.z, m)) lo = m; else hi = m; }
        feet.y = lo;
        const gT = gate(), gS = gate();
        let tT = 0, tS = 0, h: number | null = null;
        for (let az = 0; az < 360; az += 0.25) {
          const a = az * D;
          const camera = new THREE.PerspectiveCamera(90, 1920 / 1080, 0.1, 4000);
          camera.position.copy(feet).add(new THREE.Vector3(-2.75 * Math.sin(a), 1.5 + 0.825, -2.75 * Math.cos(a)));
          camera.lookAt(camera.position.clone().add(new THREE.Vector3(Math.sin(a) * Math.cos(b), Math.sin(b), Math.cos(a) * Math.cos(b))));
          camera.updateMatrixWorld(true);
          pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
          h = pickMirrorHeight(table.score(pv, camera.position, WATER_MIRROR_SCORE_MIN_D_M), h, WATER_MIRROR_MIN_SCORE, WATER_MIRROR_HYSTERESIS);
          if (h === null) { tT = gT(0); tS = gS(0); continue; }
          truth.estimate(table, h, pv, camera.position, field, o); tT = gT(o.visible);
          est.estimate(table, h, pv, camera.position, field, o, 2 * WATER_MIRROR_VISIBLE_ON, WATER_MIRROR_REFINE); tS = gS(o.visible);
        }
        found.push(`(${x}, ${y}) truth ${tT} shipped ${tS}`);
        expect(tT, `(${x}, ${y})`).toBeGreaterThan(0); // the fixture really crosses a threshold somewhere on the turn
        expect(tS, `(${x}, ${y})`).toBeLessThanOrEqual(tT + 6);
      }
      // eslint-disable-next-line no-console
      console.log(`coast full turn, gate toggles: ${found.join('; ')}`);
    } finally { R = 4; }
  });

  it('holtburg-noon: the river is on screen if nothing hid it, but the hills hide it, so the mirror stays off', () => {
    const g = gate(HOLTBURG_NOON);
    expect(g.h).toBeCloseTo(28, 1);
    expect(g.projected).toBeGreaterThan(WATER_MIRROR_VISIBLE_ON);
    expect(g.visible).toBeLessThan(WATER_MIRROR_VISIBLE_OFF); // under the off threshold too: stays off even if it was on
  });

  it('holtburg-noon at every heading: off', () => {
    for (let az = 0; az < 360; az += 30) {
      const g = gate({ ...HOLTBURG_NOON, look: { az, alt: -5, hfov: 2 * Math.atan(Math.tan(Math.PI / 4) * W / H) * 180 / Math.PI } });
      expect(g.visible, `az ${az}`).toBeLessThan(WATER_MIRROR_VISIBLE_OFF);
    }
  });

  it('visible never exceeds projected on the real terrain (live water-live3 read coast-noon at 16.77% projected, 24.18% visible)', () => {
    for (const [name, sc] of [['holtburg', HOLTBURG_NOON], ['river', RIVER_NOON], ['coast', COAST_NOON]] as const) {
      for (const stop of [undefined, 2 * WATER_MIRROR_VISIBLE_ON]) {
        for (let az = 0; az < 360; az += 45) {
          const g = gate({ ...sc, look: { az, alt: sc.look?.alt ?? -5, hfov: sc.look?.hfov ?? 100 } }, stop);
          expect(g.visible, `${name} az ${az}`).toBeLessThanOrEqual(g.projected + 1e-12);
        }
        const g = gate(sc, stop);
        expect(g.visible, name).toBeLessThanOrEqual(g.projected + 1e-12);
      }
    }
  });

  it('holtburg-river-noon and coast-noon: on, with wide margins, with and without the early stop', () => {
    for (const sc of [RIVER_NOON, COAST_NOON]) {
      expect(gate(sc).visible).toBeGreaterThan(5 * WATER_MIRROR_VISIBLE_ON);
      expect(gate(sc, 2 * WATER_MIRROR_VISIBLE_ON).visible).toBeGreaterThan(5 * WATER_MIRROR_VISIBLE_ON);
    }
  });
});
