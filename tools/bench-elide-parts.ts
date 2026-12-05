/**
 * bench-elide-parts - what never-drawn placeholder parts cost per frame, and what leaving them out of the scene
 * graph saves (models/ElidedParts.ts, `?elideparts=`), in the draw census world: Holtburg, the
 * replayed server-object fixture, the owner's town view pose (block 0xA9B3, camera yaw 56.17 degrees + 180) and a quality
 * tier's own degrade settings. Node only, no GPU.
 *
 * Two worlds are built from the same fixture, one with the placeholders built (the old build) and one with them
 * dormant. Each world's visible server-object roots are moved into a scene of their own, so the timed work is
 * the server objects' alone: the scene's matrix walk (`updateMatrixWorld`, which visits every node under a root
 * whatever its `visible`), DegradeLod.updateParts (one visit per registered part) and a render of that scene
 * (three's projectObject walk) on the census's stub context. The arms alternate A B / B A so a drifting machine
 * hits both, and each pair's difference is kept: the report is the median of the paired differences with a
 * bootstrap 95% interval, next to the A and B medians. `--aa` runs the arm against itself (the noise floor).
 *
 *   npx tsx tools/bench-elide-parts.ts [--tier high] [--ldd 8] [--pairs 3000] [--aa] [--new-first] [--json out.json]
 *
 * The census only counts draws and node visits; this tool measures time, in Node, on whatever machine runs it:
 * microseconds from here are not browser milliseconds, and a shared machine moves absolute values 2x between
 * runs (paired differences and ratios hold).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import * as THREE from 'three';
import { createVirtualClock } from './lib/draw-census-lib.ts';
import type { CensusWorld } from './lib/draw-census/world.ts';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (k: string, d: string): string => { const i = argv.indexOf(`--${k}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const TIER = arg('tier', 'high');
const PAIRS = Number(arg('pairs', '3000'));
const AA = argv.includes('--aa');
/** --new-first: build the dormant arm before the old one (a build-order bias check). */
const NEW_FIRST = argv.includes('--new-first') && !AA;
const JSON_OUT = arg('json', '');
const LDD = Number(arg('ldd', '8'));

const log = console.log.bind(console);
console.log = () => {};
/** The owner's town view (perf-lab town-40fps): the census world's block 0xA9B3 spot and heading. */
const PARK = { x: 169 * 192 + 34.67, z: 179 * 192 + 169.39 };
const FRAME_MS = 1000 / 60;
const hr = (): number => Number(process.hrtime.bigint()) / 1e3;
const med = (xs: number[]): number => { const s = [...xs].sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };
const r1 = (x: number): number => Math.round(x * 10) / 10;
function bootCI(xs: number[]): [number, number] {
  let seed = 7;
  const rnd = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const m: number[] = [];
  for (let b = 0; b < 400; b++) { const q: number[] = []; for (let i = 0; i < xs.length; i++) q.push(xs[Math.floor(rnd() * xs.length)]); m.push(med(q)); }
  m.sort((a, b) => a - b);
  return [m[10], m[389]];
}

const { TIER_ROWS } = await import('../packages/renderer/src/dreamweave/gfx/qualityTiers.js');
const { assembleCensusWorld, openCensusDats } = await import('./lib/draw-census/world.js');
const { frameStep, placeCamera, streamSettled, terrainHeightAt } = await import('./lib/draw-census/frame.js');
const { ServerObjectManager } = await import('../packages/renderer/src/world/ServerObjectManager.js');
const { setElidePartsOverride } = await import('../packages/renderer/src/dreamweave/perf/perfSwitch.js');

const tier = (TIER_ROWS as Record<string, Record<string, unknown>>)[TIER];
if (!tier) throw new Error(`--tier ${Object.keys(TIER_ROWS).join('|')}`);
const clock = createVirtualClock();
clock.install();
const dats = openCensusDats();
const fixture = JSON.parse(gunzipSync(readFileSync(join(REPO, 'tests/fixtures/draw-census/a9b4-objects.json.gz'))).toString('utf8')) as { objects: unknown[] };

interface Arm {
  name: string; roots: THREE.Object3D[]; mini: THREE.Scene; world: CensusWorld; viewer: THREE.Vector3;
  nodes: number; parts: number; registered: number;
}

async function build(name: string, elide: boolean): Promise<Arm> {
  setElidePartsOverride(elide);
  const world = assembleCensusWorld(dats, {
    blockX: 0xa9, blockY: 0xb3, ldd: LDD, degMul: 1, timeOfDay: 0.5, dayGroup: 0,
    degrade: { degradeDistance: tier.degradeDistance as number, adaptiveDegradeBias: tier.adaptiveDegradeBias as number, adaptiveDegrade: tier.adaptiveDegrade as boolean },
    buildingDetailTextures: tier.buildingDetailTextures as boolean,
  });
  streamSettled(world, PARK.x, PARK.z, 0);
  const feetY = terrainHeightAt(world, PARK.x, PARK.z);
  const som = new ServerObjectManager(world.setupModelRenderer, world.appearanceManager, world.sceneManager.scene);
  som.setPortalDb(world.dats.portalDb);
  for (const o of fixture.objects) som.createObject(o as never);
  const st = { playerX: PARK.x, playerZ: PARK.z, feetY, surfaceCellId: 0, objects: som as never };
  placeCamera(world, { kind: 'rig', x: PARK.x, z: PARK.z, yaw: (56.17 * Math.PI) / 180 + Math.PI }, feetY);
  for (let i = 0; i < 60; i++) { clock.advance(FRAME_MS); frameStep(world, st as never, FRAME_MS / 1000); world.sceneManager.render(); }
  const cam = world.sceneManager.camera; cam.updateMatrixWorld(true);
  const viewer = new THREE.Vector3(); cam.getWorldPosition(viewer);
  const mini = new THREE.Scene();
  const roots: THREE.Object3D[] = [];
  for (const [, ob] of som.getAllObjects()) if (ob.mesh && (ob.mesh as THREE.Object3D).visible) roots.push(ob.mesh as THREE.Object3D);
  for (const r of roots) mini.add(r);
  mini.updateMatrixWorld(true);
  let nodes = 0, parts = 0;
  mini.traverse((o) => { nodes++; if (/^part_\d+$/.test(o.name)) parts++; });
  return { name, roots, mini, world, viewer, nodes, parts, registered: world.degradeLod.partCount };
}

// The second world built sits elsewhere in memory and measured slower in an A/A run, so --new-first builds the arms in the other order: the
// verdict is read from both orders (the effect is the one that keeps its sign).
let A: Arm, B: Arm;
if (NEW_FIRST) { B = await build('B: placeholders dormant (new)', true); A = await build('A: placeholders built (old)', false); }
else { A = await build('A: placeholders built (old)', false); B = AA ? await build('A2: placeholders built (old)', false) : await build('B: placeholders dormant (new)', true); }
const frame = (a: Arm): { walk: number; update: number; render: number } => {
  const t0 = hr();
  a.mini.updateMatrixWorld();
  const t1 = hr();
  a.world.degradeLod.updateParts(a.viewer, a.mini);
  const t2 = hr();
  a.world.renderer.render(a.mini, a.world.sceneManager.camera);
  const t3 = hr();
  return { walk: t1 - t0, update: t2 - t1, render: t3 - t2 };
};
for (let i = 0; i < 200; i++) { frame(A); frame(B); }
const dW: number[] = [], dU: number[] = [], dR: number[] = [], dS: number[] = [];
const aW: number[] = [], bW: number[] = [], aU: number[] = [], bU: number[] = [], aR: number[] = [], bR: number[] = [];
for (let i = 0; i < PAIRS; i++) {
  let fa, fb;
  if (i % 2 === 0) { fa = frame(A); fb = frame(B); } else { fb = frame(B); fa = frame(A); }
  dW.push(fb.walk - fa.walk); dU.push(fb.update - fa.update); dR.push(fb.render - fa.render);
  dS.push(fb.walk + fb.update - fa.walk - fa.update);
  aW.push(fa.walk); bW.push(fb.walk); aU.push(fa.update); bU.push(fb.update); aR.push(fa.render); bR.push(fb.render);
}
const row = (label: string, a: number[], b: number[], d: number[]): Record<string, unknown> => {
  const [lo, hi] = bootCI(d);
  return { metric: label, aMedianUs: r1(med(a)), bMedianUs: r1(med(b)), pairedDeltaMedianUs: r1(med(d)), ci95Us: [r1(lo), r1(hi)] };
};
const out = {
  tier: TIER, aa: AA, newFirst: NEW_FIRST, pairs: PAIRS,
  arms: [A, B].map((x) => ({ name: x.name, serverObjectRoots: x.roots.length, nodes: x.nodes, partNodes: x.parts, degradePartsRegistered: x.registered })),
  rows: [
    row('matrix walk (server-object scene)', aW, bW, dW),
    row('DegradeLod.updateParts', aU, bU, dU),
    row('walk + updateParts', aW.map((v, i) => v + aU[i]), bW.map((v, i) => v + bU[i]), dS),
    row('render (stub GL; projectObject walk + draw submit)', aR, bR, dR),
  ],
};
console.log = log;
console.log(JSON.stringify(out, null, 1));
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 1));
process.exit(0);
