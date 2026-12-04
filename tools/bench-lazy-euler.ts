/**
 * DreamWeave perf: CPU cost of three's quaternion -> Euler sync with and without
 * dreamweave/perf/lazyObjectEuler, on the town-block scene of tools/bench-indoor-view.ts
 * (~23k scene objects; its 312 server objects carry 20 part groups each, 6,240 parts).
 *
 * Each frame poses every part (`part.quaternion.set(...)`, AnimatedEntity's per-frame write), turns
 * the camera (`lookAt`), then runs `scene.updateMatrixWorld()` and a full `renderer.render()` on the
 * recording stub context (tests/_harness/stubGl.ts: no GPU, main-thread JS only).
 *
 * The patch is global and changes how Eulers are built, so the two modes run in separate Node
 * processes, alternated over several rounds so machine load hits both alike; the medians of the
 * per-round medians are reported.
 *
 *   npx tsx tools/bench-lazy-euler.ts                 # 6 rounds x 300 frames
 *   npx tsx tools/bench-lazy-euler.ts --rounds 4 --frames 200
 *   npx tsx tools/bench-lazy-euler.ts --mode lazy     # one process, one mode (what the rounds spawn)
 *
 * The stub's GL calls cost more than a driver's queueing, so the render column weighs more here
 * than in a browser: compare the modes, not the absolute numbers.
 */
import * as THREE from 'three';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { townScene, benchCamera } from './bench-indoor-view.js';
import { createStubRenderer } from '../tests/_harness/stubGl.js';
import { installLazyObjectEuler } from '../packages/renderer/src/dreamweave/perf/lazyObjectEuler.js';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
}

const FRAMES = Number(arg('--frames', '300'));
const ROUNDS = Number(arg('--rounds', '6'));
const MODE = arg('--mode', '');

function median(xs: number[]): number { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; }

interface Result { pose: number; camera: number; matrixWorld: number; render: number; frame: number; conversions: number }

function runOne(mode: 'stock' | 'lazy'): Result {
  if (mode === 'lazy' && installLazyObjectEuler({ enabled: true }) !== 'installed') throw new Error('lazy Euler did not install');
  const { renderer } = createStubRenderer(1280, 720);
  const { scene } = townScene();
  const cam = benchCamera();
  const parts: THREE.Object3D[] = [];
  for (const g of scene.children) if (g.name.startsWith('server_')) for (const p of g.children) parts.push(p);
  if (parts.length !== 6240) throw new Error(`expected 6,240 parts, found ${parts.length}`);

  // Count conversions (Euler.setFromRotationMatrix calls) over the measured frames.
  const proto = THREE.Euler.prototype as unknown as { setFromRotationMatrix: (...a: unknown[]) => unknown };
  const original = proto.setFromRotationMatrix;
  let conversions = 0;
  let counting = false;
  proto.setFromRotationMatrix = function (this: unknown, ...a: unknown[]) { if (counting) conversions++; return original.apply(this, a); };

  const t = { pose: [] as number[], camera: [] as number[], matrixWorld: [] as number[], render: [] as number[], frame: [] as number[] };
  const target = new THREE.Vector3();
  const frame = (f: number, record: boolean) => {
    const t0 = performance.now();
    const s = f * 0.016;
    for (let i = 0; i < parts.length; i++) {
      const h = 0.25 * Math.sin(s + i);
      parts[i].quaternion.set(Math.sin(h), 0, 0, Math.cos(h));
    }
    const t1 = performance.now();
    target.set(Math.sin(s) * 10, 2, -Math.cos(s) * 10);
    cam.lookAt(target);
    const t2 = performance.now();
    scene.updateMatrixWorld();
    const t3 = performance.now();
    renderer.render(scene, cam);
    const t4 = performance.now();
    if (record) {
      t.pose.push(t1 - t0); t.camera.push(t2 - t1); t.matrixWorld.push(t3 - t2); t.render.push(t4 - t3); t.frame.push(t4 - t0);
    }
  };
  for (let f = 0; f < 60; f++) frame(f, false);
  counting = true;
  for (let f = 0; f < FRAMES; f++) frame(60 + f, true);
  counting = false;
  return {
    pose: median(t.pose), camera: median(t.camera), matrixWorld: median(t.matrixWorld), render: median(t.render), frame: median(t.frame),
    conversions: conversions / FRAMES,
  };
}

if (MODE === 'stock' || MODE === 'lazy') {
  console.log(JSON.stringify(runOne(MODE)));
} else if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const self = fileURLToPath(import.meta.url);
  const all: Record<'stock' | 'lazy', Result[]> = { stock: [], lazy: [] };
  for (let r = 0; r < ROUNDS; r++) {
    for (const mode of (r % 2 ? ['lazy', 'stock'] : ['stock', 'lazy']) as ('stock' | 'lazy')[]) {
      const out = spawnSync(process.execPath, [...process.execArgv, self, '--mode', mode, '--frames', String(FRAMES)], { encoding: 'utf8' });
      if (out.status !== 0) { console.error(out.stderr); process.exit(1); }
      const line = out.stdout.trim().split('\n').pop() as string;
      all[mode].push(JSON.parse(line) as Result);
    }
  }
  console.log(`three r${THREE.REVISION}; ${ROUNDS} rounds x ${FRAMES} frames per mode; median of per-round medians, ms per frame`);
  const cols: (keyof Result)[] = ['pose', 'camera', 'matrixWorld', 'render', 'frame', 'conversions'];
  console.log(['mode'.padEnd(6), ...cols.map((c) => c.padStart(12))].join(''));
  const row: Record<string, Record<string, number>> = {};
  for (const mode of ['stock', 'lazy'] as const) {
    row[mode] = {};
    for (const c of cols) row[mode][c] = median(all[mode].map((x) => x[c]));
    console.log([mode.padEnd(6), ...cols.map((c) => row[mode][c].toFixed(c === 'conversions' ? 0 : 3).padStart(12))].join(''));
  }
  const d = (c: string) => `${(row.stock[c] - row.lazy[c]).toFixed(3)} ms (${(100 * (row.stock[c] - row.lazy[c]) / row.stock[c]).toFixed(1)}%)`;
  console.log(`saving: pose ${d('pose')}, whole frame ${d('frame')}`);
}
