/**
 * bench-anim-idle - what ONE idle NPC costs per frame in ServerObjectManager.updateAnimations, on the real dats (Node only).
 *
 * Measures the animation work the retail 96 m activity gate skips for an inactive object (dreamweave/perf/activityGate.ts), step by step, for a humanoid idle in the Ready cycle
 * (default Setup 0x02000001, motion table 0x09000001), with the same calls updateAnimations makes per animated remote object:
 *   seq     sequencePhysicsFor + takeSteps + anim.update (MotionManager.update -> AnimationPlayer.update) + takeSteps
 *   getPT   MotionManager.getPartTransforms (a Frame[] slice) inside AnimatedEntity.update
 *   apply   applyPartTransforms: position.set + quaternion.set on every part
 *   body    RemotePhysicsObject.update on a flat world (the gate skips it too; reported separately as context)
 * `anim` is the whole AnimatedEntity.update path (seq + getPT + apply); `frame` is anim + body.
 *
 *   ACJS_DAT_DIR=$HOME/ace-dats npx tsx tools/bench-anim-idle.ts [--npcs 21] [--frames 4000] [--rounds 9] [--setup 0x02000001] [--motion 0x09000001]
 *
 * Prints microseconds per NPC-frame (median of rounds) and the projected ms per frame for --npcs inactive NPCs (anim+body). Timing is process.hrtime.
 */
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.ts';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.ts';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { AnimatedEntity } from '../packages/renderer/src/animation/AnimatedEntity.ts';
import { identityFrame } from '../packages/renderer/src/animation/SequenceFrame.ts';
import { readyMotion, sequencePhysicsFor } from '../packages/renderer/src/world/RemoteMotion.ts';
import { RemotePhysicsObject, type RemotePhysicsEnv } from '../packages/renderer/src/world/RemotePhysics.ts';
import { PhysicsState } from '@ac/shared';

const argv = process.argv.slice(2);
const arg = (k: string, d: string): string => { const i = argv.indexOf(`--${k}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const NPCS = Number(arg('npcs', '21'));
const FRAMES = Number(arg('frames', '4000'));
const ROUNDS = Number(arg('rounds', '9'));
const SETUP = Number(arg('setup', '0x02000001'));
const MOTION = Number(arg('motion', '0x09000001'));
const DT = 1 / 60;

const dir = process.env.ACJS_DAT_DIR ?? resolve(process.cwd(), 'dat');
const portalPath = resolve(dir, 'client_portal.dat');
if (!existsSync(portalPath)) throw new Error(`no client_portal.dat at ${portalPath} (set ACJS_DAT_DIR)`);
const db = new DatDatabase(new FileDatBytes(portalPath));

const setupData = db.getFileData(SETUP);
if (!setupData) throw new Error(`no Setup 0x${SETUP.toString(16)}`);
const setup = new SetupModel(new DatReader(setupData));
const partCount = setup.parts.length;

function makeNpc(phase: number): AnimatedEntity {
  const group = new THREE.Group();
  for (let i = 0; i < partCount; i++) { const p = new THREE.Object3D(); p.name = `part_${i}`; group.add(p); }
  const e = new AnimatedEntity(group, db);
  if (!e.initFromMotionTable(MOTION)) throw new Error(`motion table 0x${MOTION.toString(16)} did not start`);
  // Stagger the cycle so the NPCs are not in lock step.
  for (let i = 0; i < phase; i++) e.update(DT, { frame: identityFrame(), velocity: { x: 0, y: 0, z: 0 }, omega: { x: 0, y: 0, z: 0 } });
  return e;
}

const flatEnv: RemotePhysicsEnv = {
  terrainHeight: () => 0,
  terrainNormal: () => ({ x: 0, y: 0, z: 1 }),
  landingZ: () => null,
  surfaceCellAt: () => 0,
  holdsSurfaceCell: () => false,
  surfaceFloorZ: () => null,
} as unknown as RemotePhysicsEnv;

const ents = Array.from({ length: NPCS }, (_, i) => makeNpc(i * 7));
const bodies = ents.map((_, i) => new RemotePhysicsObject({
  position: { cell: 0xa9b40012, pos: { x: 40 + i, y: 30, z: 0 }, orient: { w: 1, x: 0, y: 0, z: 0 } },
  state: PhysicsState.Gravity,
}));
const st = readyMotion();
const now = (): bigint => process.hrtime.bigint();
const median = (a: number[]): number => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

/** What updateAnimations runs per animated remote object, without the body. */
function seqStep(e: AnimatedEntity): void {
  const mm = e.motionManager;
  const physics = sequencePhysicsFor(mm.activeMotionTable, mm.currentStyleId, st);
  const motion = { frame: identityFrame(), velocity: physics.velocity, omega: physics.omega };
  const player = mm.animationPlayer;
  player.takeSteps();
  e.update(DT, motion);
  player.takeSteps();
}

function time(label: string, body: (i: number) => void): number {
  const per: number[] = [];
  for (let r = 0; r < ROUNDS; r++) {
    const t0 = now();
    for (let f = 0; f < FRAMES; f++) for (let i = 0; i < NPCS; i++) body(i);
    per.push(Number(now() - t0) / 1000 / (FRAMES * NPCS));
  }
  return median(per);
}

time('warm', (i) => seqStep(ents[i]));
let t = 0;
const anim = time('anim', (i) => seqStep(ents[i]));
const getPT = time('getPT', (i) => { ents[i].motionManager.getPartTransforms(); });
const frames = ents.map((e) => e.motionManager.getPartTransforms());
const parts = ents.map((e) => (e as unknown as { partObjects: THREE.Object3D[] }).partObjects);
const apply = time('apply', (i) => {
  const tr = frames[i], po = parts[i];
  for (let k = 0; k < tr.length && k < po.length; k++) {
    const f = tr[k]; const o = po[k];
    if (!o || !f) continue;
    o.position.set(f.origin.x, f.origin.z, f.origin.y);
    o.quaternion.set(-f.orientation.x, -f.orientation.z, -f.orientation.y, f.orientation.w);
  }
});
const body = time('body', (i) => { t += DT; bodies[i].update(DT, null, flatEnv, t); });
const frame = time('frame', (i) => { seqStep(ents[i]); t += DT; bodies[i].update(DT, null, flatEnv, t); });

const f1 = (n: number): string => n.toFixed(2);
console.log(`setup 0x${SETUP.toString(16)} parts=${partCount} motion 0x${MOTION.toString(16)}; ${NPCS} NPCs x ${FRAMES} frames x ${ROUNDS} rounds (median), dt=1/60`);
console.log(`anim (whole AnimatedEntity.update path incl. sequencePhysicsFor + takeSteps): ${f1(anim)} us per NPC-frame`);
console.log(`  of which getPartTransforms alone: ${f1(getPT)} us; applyPartTransforms alone: ${f1(apply)} us`);
console.log(`body.update (an inactive object skips it too): ${f1(body)} us; anim+body: ${f1(frame)} us per NPC-frame`);
console.log(`projected saving for ${NPCS} inactive NPCs (anim+body): ${f1(frame * NPCS)} us = ${(frame * NPCS / 1000).toFixed(3)} ms per frame`);
for (const n of [21, 42, 100]) console.log(`  ${n} inactive NPCs: ${(frame * n / 1000).toFixed(3)} ms per frame`);
