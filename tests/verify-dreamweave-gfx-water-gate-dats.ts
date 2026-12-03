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
import { scoreWaterHeights } from '../packages/renderer/src/dreamweave/gfx/water/mirrorMath.js';
import { WaterVisibilityEstimator } from '../packages/renderer/src/dreamweave/gfx/water/mirrorVisibility.js';
import { WATER_MIRROR_REFINE, WATER_MIRROR_VISIBLE_OFF, WATER_MIRROR_VISIBLE_ON } from '../packages/renderer/src/dreamweave/gfx/water/mirror.js';
import { WaterEntryTable } from '../packages/renderer/src/dreamweave/gfx/water/mirrorVisibility.js';
import { WATER_MIRROR_SCORE_MIN_D_M } from '../packages/renderer/src/dreamweave/gfx/water/constants.js';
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
