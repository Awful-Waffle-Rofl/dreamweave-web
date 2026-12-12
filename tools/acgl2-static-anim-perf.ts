/**
 * CPU cost per frame of the default-animation statics (A4.3), on real dats and a fake GL (the core's CPU work: step, pose, cull, list fill, uniform build).
 *
 *   ACJS_DAT_DIR=<folder holding client_portal.dat and client_cell_1.dat> npx tsx tools/acgl2-static-anim-perf.ts [--frames 4000] [--stress 200]
 *
 * Arms, same scene and camera path, measured interleaved (A B C A B C ...) so machine load swings hit every arm alike:
 *   rest    animatedStatics: false  the pre-A4.3 behaviour: an animated static is a Resting-pose static row, nothing is stepped
 *   paced   animatedStatics: true   retail's gate (MIN_QUANTUM 1/30 s): a step on every second 60 Hz frame
 *   every   staticMinQuantum: 0     the three.js driver's every-frame stepping
 * Scene: the real block 0x1035 and its eight neighbours (about a dozen animated statics) PLUS `--stress N` more animated statics (default 200) of five real
 * Setups spread over the block, so the animated-static cost is large against the rest of the frame. Output: mean and p95 microseconds of
 * `updateStatics + beginFrame` per frame, and the held and stepped counts.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS, type FrameInput } from '../packages/acgl2/src/index.js';
import { createFakeGl } from '../tests/_harness/acgl2FakeGl.ts';

const args = process.argv.slice(2);
const val = (flag: string, d: number): number => { const i = args.indexOf(flag); return i >= 0 ? Number(args[i + 1]) : d; };
const FRAMES = val('--frames', 4000), STRESS = val('--stress', 200);
const dir = [process.env.ACJS_DAT_DIR, resolve('dat'), "/mnt/c/Turbine/Asheron's Call", join(homedir(), 'ace-dats')].find((d) => d && existsSync(join(d, 'client_portal.dat')));
if (!dir) { console.error('no dats'); process.exit(2); }
const portal = new DatDatabase(new FileDatBytes(join(dir, 'client_portal.dat')));
const cell = new DatDatabase(new FileDatBytes(join(dir, 'client_cell_1.dat')));
const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
const SETUPS = [0x020006b2, 0x0200186f, 0x02000f9e, 0x02001bf2, 0x02000a64];
const BX = 0x10, BY = 0x35;

interface Arm { name: string; a: Acgl2; frame: FrameInput; held: number; times: Float64Array; clock: Float64Array }

function lookAt(eye: number[], target: number[]): Float64Array {
  const z = [eye[0] - target[0], eye[1] - target[1], eye[2] - target[2]]; const zl = Math.hypot(z[0], z[1], z[2]); z[0] /= zl; z[1] /= zl; z[2] /= zl;
  const x = [z[2], 0, -z[0]]; const xl = Math.hypot(x[0], x[2]); x[0] /= xl; x[2] /= xl;
  const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
  return new Float64Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0,
    -(x[0] * eye[0] + x[1] * eye[1] + x[2] * eye[2]), -(y[0] * eye[0] + y[1] * eye[1] + y[2] * eye[2]), -(z[0] * eye[0] + z[1] * eye[1] + z[2] * eye[2]), 1]);
}

function makeArm(name: string, animated: boolean, minQuantum: number | undefined): Arm {
  const fake = createFakeGl();
  fake.setQuiet(true);
  const a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS, animatedStatics: animated, staticMinQuantum: minQuantum });
  if (a.finishPrograms()) throw new Error('link');
  a.attachDats({ cell: cell as never, portal: portal as never, region });
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) a.loadBlock((((BX + dx) << 24) | ((BY + dy) << 16) | 0xffff) >>> 0, true);
  let held = a.statics?.stats.held ?? 0;
  // The stress: STRESS more animated statics of real Setups around the block's centre, as the loader would hold them (or, in the `rest` arm, as Resting rows).
  const cx = BX * 192 + 96, cz = BY * 192 + 96;
  for (let k = 0; k < STRESS; k++) {
    const setupId = SETUPS[k % SETUPS.length];
    const rec = a.lib!.objectFor(setupId, false)!;
    const x = cx - 60 + (k % 20) * 6, z = cz - 40 + Math.floor(k / 20) * 8, ang = k * 0.37;
    const m = new Float64Array([Math.cos(ang), 0, -Math.sin(ang), 0, 0, 1, 0, 0, Math.sin(ang), 0, Math.cos(ang), 0, x, 40, z, 1]);
    const anim = new SetupModel(new DatReader(portal.getFileData(setupId)!)).defaultAnimation;
    if (a.statics) { if (a.statics.tryAdd(0, setupId, anim, rec, m)) held++; } else a.world!.addObject(a.world!.slotOf(((BX << 24) | (BY << 16) | 0xffff) >>> 0), rec, m, 0);
  }
  const eye = [cx - 90, 52, cz - 120], target = [cx, 40, cz];
  const frame: FrameInput = {
    view: lookAt(eye, target), proj: new Float32Array([1.15, 0, 0, 0, 0, 1.73, 0, 0, 0, 0, -1.0005, -1, 0, 0, -1.0005, 0]), cameraPos: new Float64Array(eye),
    env: { sunDir: new Float32Array([0.35, 0.82, 0.45]), sunColor: new Float32Array([1, 0.97, 0.9]), ambient: new Float32Array([0.35, 0.35, 0.4]), objectAmbientScale: 1, fog: null },
    degMul: 0, outputSrgb: true, frameNo: 1,
  };
  return { name, a, frame, held, times: new Float64Array(FRAMES), clock: new Float64Array(1) };
}

const arms = [makeArm('rest', false, undefined), makeArm('paced', true, undefined), makeArm('every', true, 0)];
const DT = 1 / 60;
const run = (arm: Arm, i: number, record: boolean): void => {
  arm.clock[0] += DT;
  const t0 = performance.now();
  arm.a.updateStatics(arm.clock[0]);
  arm.a.beginFrame(arm.frame);
  if (record) arm.times[i] = performance.now() - t0;
};
for (let i = 0; i < 1500; i++) for (const arm of arms) run(arm, i, false); // warm-up: tier-up, list growth
for (let i = 0; i < FRAMES; i++) for (const arm of arms) run(arm, i, true);
console.log(`scene: block 0x${BX.toString(16)}${BY.toString(16)} + 8 neighbours + ${STRESS} stressed statics; ${FRAMES} frames per arm at 60 Hz, interleaved; node ${process.version}`);
for (const arm of arms) {
  const s = Array.from(arm.times).sort((p, q) => p - q);
  const mean = s.reduce((p, q) => p + q, 0) / s.length;
  const st = arm.a.statics?.stats;
  console.log(`${arm.name.padEnd(6)} mean ${(mean * 1000).toFixed(1)} us  p50 ${(s[s.length >> 1] * 1000).toFixed(1)} us  p95 ${(s[Math.floor(s.length * 0.95)] * 1000).toFixed(1)} us  held ${arm.held}  stepped ${st?.stepped ?? 0}  partsDrawn ${arm.a.stats.partsDrawn}`);
}
