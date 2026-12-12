/**
 * Records the golden frames of default-animation statics from the three.js renderer's OWN code path (A4.3), for tests/verify-acgl2-static-anim*.ts.
 *
 * For each Setup below (real landblock statics in the client dats) it builds what the three.js renderer builds for a looping static - a Group with a
 * `part_N` child per Setup part, scaled the way `SetupModelRenderer` scales it (AC x, z, y) - hands it to the real `StaticAnimationDriver`
 * (renderer `world/StaticAnimationDriver.ts`, the Setup's Animation read from the dat) and steps the driver with a fixed clock, writing what three
 * ends up holding on every part Object3D after each step: position (3) and quaternion (4), exactly as `applyPartTransforms` left them.
 * Nothing in the output is computed by acgl2.
 *
 *   ACJS_DAT_DIR=<folder holding client_portal.dat> npx tsx tools/record-static-anim-golden.ts [out.json]
 *
 * The default output is tests/fixtures/acgl2-static-anim-golden.json. The clock is t_k = k * DT, each driver step takes dt_k = t_k - t_(k-1) (the same
 * subtraction the acgl2 side makes from the clock it is given). DT is 0.0161 s: 0.483 animation frames a step, which never lands on a whole frame in 60
 * steps (so floor(frame) cannot flip on a rounding difference), and three steps (0.0483 s) are longer than retail's MIN_QUANTUM (1/30 s), so the paced
 * mode steps on every third sample.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { Animation } from '../packages/dat-parser/src/file-types/Animation.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { resolveSetupParts } from '../packages/world-geom/src/setupParts.js';
import { poseBlendEnabled } from '../packages/world-geom/src/AnimationPlayer.js';
import { StaticAnimationDriver, tagStaticDefaultAnimation } from '../packages/renderer/src/world/StaticAnimationDriver.js';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';

/** Real statics: 20006b2 (8 parts, 50 frames), 200186f (4 parts, 20 frames), 2000f9e (21 parts, 14 frames), 2001bf2 (9 parts, 120 frames), 2000a64 (1 part, 240 frames). */
const SETUPS = [0x020006b2, 0x0200186f, 0x02000f9e, 0x02001bf2, 0x02000a64];
const DT = 0.0161;
const STEPS = 60;

const here = dirname(fileURLToPath(import.meta.url));
const dir = process.env.ACJS_DAT_DIR ?? resolve(here, '..', 'dat');
const portalPath = resolve(dir, 'client_portal.dat');
if (!existsSync(portalPath)) { console.error(`no client_portal.dat in ${dir} (set ACJS_DAT_DIR)`); process.exit(2); }
const portal = new DatDatabase(new FileDatBytes(portalPath));
const out = process.argv[2] ?? resolve(here, '..', 'tests', 'fixtures', 'acgl2-static-anim-golden.json');

const times: number[] = [];
for (let k = 0; k <= STEPS; k++) times.push(k * DT);

const models: unknown[] = [];
for (const setupId of SETUPS) {
  const setup = new SetupModel(new DatReader(portal.getFileData(setupId)!));
  const animId = setup.defaultAnimation;
  const anim = new Animation(new DatReader(portal.getFileData(animId)!));
  const group = new THREE.Group();
  const parts = resolveSetupParts(setup);
  const scales: Array<[number, number, number] | null> = [];
  for (const p of parts) {
    const node = new THREE.Group();
    node.name = `part_${p.partIndex}`;
    // SetupModelRenderer: `partMesh.scale.set(placement.scale.x, placement.scale.z, placement.scale.y)`.
    if (p.scale) node.scale.set(p.scale.x, p.scale.z, p.scale.y);
    scales[p.partIndex] = p.scale ? [p.scale.x, p.scale.z, p.scale.y] : null;
    group.add(node);
  }
  tagStaticDefaultAnimation(group, setupId, animId);
  const driver = new StaticAnimationDriver({ loadAnimation: (id) => (id === animId ? anim : null) });
  driver.attach(group);
  const frames: number[][] = [];
  const snap = (): void => {
    const row: number[] = [];
    for (const p of parts) {
      const n = group.children.find((c) => c.name === `part_${p.partIndex}`)!;
      row.push(n.position.x, n.position.y, n.position.z, n.quaternion.x, n.quaternion.y, n.quaternion.z, n.quaternion.w);
    }
    frames.push(row);
  };
  snap(); // frame 0: the pose the static is built in
  for (let k = 1; k <= STEPS; k++) { driver.update(times[k] - times[k - 1]); snap(); }
  models.push({
    setupId, animId, animFrames: anim.numFrames,
    partIndex: parts.map((p) => p.partIndex),
    partScale: parts.map((p) => scales[p.partIndex]),
    /** frames[k][7 * j .. 7 * j + 7) = position xyz, quaternion xyzw of part j (parts[j].partIndex) after step k (k = 0: the build pose). */
    frames,
  });
}

/**
 * SetOmega spinners: three's own path (main.ts wires `StaticAnimationDriver.onHook` to `PhysicsScriptPlayer.executeHook`, and the frame loop calls
 * `PhysicsScriptPlayer.update(dt)`), driven with dt = 1 s so that three's angle `|omega| * dt` is `|omega|` radians a step - the angle retail's
 * `Frame::grotate` applies per step. What is recorded is the root Group's quaternion after each step (three's spin is premultiplied onto it).
 * 20005ac (omega z -0.0384), 2000494 (z -0.0268), 20004b0 (z +0.00934) are real Holtburg statics.
 */
const OMEGA_SETUPS = [0x020005ac, 0x02000494, 0x020004b0];
const OMEGA_STEPS = 12;
const omegaModels: unknown[] = [];
for (const setupId of OMEGA_SETUPS) {
  const setup = new SetupModel(new DatReader(portal.getFileData(setupId)!));
  const animId = setup.defaultAnimation;
  const anim = new Animation(new DatReader(portal.getFileData(animId)!));
  const group = new THREE.Group();
  for (const p of resolveSetupParts(setup)) { const node = new THREE.Group(); node.name = `part_${p.partIndex}`; group.add(node); }
  tagStaticDefaultAnimation(group, setupId, animId);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const scripts = new PhysicsScriptPlayer({ getListenerPos: () => ({ x: 0, y: 0, z: 0 }) } as any);
  const driver = new StaticAnimationDriver({ loadAnimation: (id) => (id === animId ? anim : null), onHook: (hook, anchor) => scripts.executeHook(hook, anchor) });
  driver.attach(group);
  const quats: number[][] = [[group.quaternion.x, group.quaternion.y, group.quaternion.z, group.quaternion.w]];
  for (let k = 1; k <= OMEGA_STEPS; k++) {
    driver.update(1);
    scripts.update(1);
    quats.push([group.quaternion.x, group.quaternion.y, group.quaternion.z, group.quaternion.w]);
  }
  omegaModels.push({ setupId, animId, animFrames: anim.numFrames, omega: (group.userData.omega as { x: number; y: number; z: number } | undefined) ?? null, quats });
}
const doc = {
  note: 'Recorded by tools/record-static-anim-golden.ts from the three.js StaticAnimationDriver on real dat Setups; see its header. Do not edit by hand.',
  dt: DT, steps: STEPS, times, poseBlend: poseBlendEnabled(), models, omegaSteps: OMEGA_STEPS, omegaModels,
};
writeFileSync(out, JSON.stringify(doc) + '\n');
console.log(`wrote ${out}: ${models.length} models x ${STEPS + 1} frames`);
