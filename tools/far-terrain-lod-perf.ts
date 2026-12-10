/**
 * Far-terrain LOD cost: triangles, draw groups and terrain build time for each scheme (Retail / Medium / High) on the
 * real terrain (client dats), with the real blend and road overlays, at one tier's Landscape Draw Distance.
 *
 * For each scheme a fresh census world is assembled (tools/lib/draw-census/world.ts), the scheme is set BEFORE the first
 * terrain update, and:
 *   cold   the first update builds every block's visuals (includes the cell.dat reads),
 *   move   one block east, then one back west, REPS times: each is a re-LOD of the rings plus 31 blocks in and out,
 *   switch retail -> scheme and back, REPS times each way: setFarLodScheme's rebuild of the blocks that differ.
 * Triangles are what the pooled base and overlay meshes hold after a flush (index count / 3); a group is one draw
 * call per material per pool mesh. Times are medians of REPS in ms (performance.now, Node, stub GL: build cost only,
 * no GPU).
 *
 *   ACJS_DAT_DIR=<folder holding client_portal.dat> timeout -k 30 1500 npx tsx tools/far-terrain-lod-perf.ts [--ldd 15] [--spot a9b4] [--reps 5] [--json out.json]
 */
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { assembleCensusWorld, openCensusDats, type CensusWorld } from './lib/draw-census/world.js';
import { TIER_ROWS } from '../packages/renderer/src/dreamweave/gfx/qualityTiers.js';
import { FAR_LOD_SCHEMES, type FarLodScheme } from '../packages/renderer/src/terrain/farLod.js';
import * as THREE from 'three';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}
const LDD = Number(arg('ldd', String(TIER_ROWS.high.landscapeDrawDistance)));
const SPOT = parseInt(arg('spot', 'a9b4'), 16);
const REPS = Number(arg('reps', '5'));
const JSON_OUT = arg('json', '');
const DAT_DIR = process.env.ACJS_DAT_DIR ?? join(process.cwd(), 'dat');

const median = (a: number[]): number => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const ms = (f: () => void): number => { const t = performance.now(); f(); return performance.now() - t; };

function counts(world: CensusWorld): { baseTris: number; overlayTris: number; baseGroups: number; overlayGroups: number; meshes: number; blocks: number } {
  const tr = world.terrainRenderer;
  const sum = (ms: THREE.Mesh[]): { tris: number; groups: number } => {
    let tris = 0, groups = 0;
    for (const m of ms) { tris += (m.geometry.getIndex()?.count ?? 0) / 3; groups += Math.max(1, m.geometry.groups.length); }
    return { tris, groups };
  };
  const b = sum(tr.baseTerrainPool.meshes), o = sum(tr.overlayMergePool.meshes);
  return { baseTris: b.tris, overlayTris: o.tris, baseGroups: b.groups, overlayGroups: o.groups, meshes: tr.baseTerrainPool.meshes.length + tr.overlayMergePool.meshes.length, blocks: tr.meshCount };
}

interface Row {
  scheme: FarLodScheme; blocks: number; baseTris: number; overlayTris: number; totalTris: number; groups: number; poolMeshes: number;
  coldMs: number; moveMs: number; switchToMs: number; switchBackMs: number;
}

function runScheme(dats: ReturnType<typeof openCensusDats>, scheme: FarLodScheme): Row {
  const bx = (SPOT >> 8) & 0xff, by = SPOT & 0xff;
  const world = assembleCensusWorld(dats, {
    blockX: bx, blockY: by, ldd: LDD, degrade: { degradeDistance: 100, adaptiveDegradeBias: 1, adaptiveDegrade: true }, degMul: 1, buildingDetailTextures: true,
  });
  const tr = world.terrainRenderer;
  const x = bx * 192 + 96, z = by * 192 + 96;
  tr.setFarLodScheme(scheme);
  const cold = ms(() => tr.update(x, z));
  const c = counts(world);
  const moves: number[] = [];
  for (let i = 0; i < REPS; i++) {
    moves.push(ms(() => tr.update(x + 192, z)));
    moves.push(ms(() => tr.update(x, z)));
  }
  const to: number[] = [], back: number[] = [];
  for (let i = 0; i < REPS; i++) {
    tr.setFarLodScheme('retail'); // settle at retail untimed, then time the switch to the scheme and the switch back
    to.push(ms(() => tr.setFarLodScheme(scheme)));
    back.push(ms(() => tr.setFarLodScheme('retail')));
  }
  return {
    scheme, blocks: c.blocks, baseTris: c.baseTris, overlayTris: c.overlayTris, totalTris: c.baseTris + c.overlayTris,
    groups: c.baseGroups + c.overlayGroups, poolMeshes: c.meshes,
    coldMs: cold, moveMs: median(moves), switchToMs: median(to), switchBackMs: median(back),
  };
}

function main(): number {
  if (!existsSync(join(DAT_DIR, 'client_portal.dat'))) { console.error(`[far-terrain-lod-perf] no client_portal.dat in ${DAT_DIR}: set ACJS_DAT_DIR`); return 2; }
  console.log = (() => {}) as typeof console.log; // the world builders log; the table below goes to stderr-free stdout through console.info
  const dats = openCensusDats(DAT_DIR);
  const rows: Row[] = [];
  for (const s of FAR_LOD_SCHEMES) rows.push(runScheme(dats, s));
  const f = (n: number): string => n.toFixed(1);
  console.info(`far-terrain LOD cost, spot ${SPOT.toString(16)}, Landscape Draw Distance ${LDD} (${2 * LDD + 1}x${2 * LDD + 1} blocks), medians of ${REPS}`);
  console.info('scheme   blocks  baseTris  overlayTris  totalTris  groups  poolMeshes  cold(ms)  move(ms)  switch->(ms)  switch<-(ms)');
  for (const r of rows) {
    console.info(`${r.scheme.padEnd(8)} ${String(r.blocks).padStart(6)} ${String(r.baseTris).padStart(9)} ${String(r.overlayTris).padStart(12)} ${String(r.totalTris).padStart(10)} ${String(r.groups).padStart(7)} ${String(r.poolMeshes).padStart(11)} ${f(r.coldMs).padStart(9)} ${f(r.moveMs).padStart(9)} ${f(r.switchToMs).padStart(13)} ${f(r.switchBackMs).padStart(13)}`);
  }
  if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify({ spot: SPOT.toString(16), ldd: LDD, reps: REPS, rows }, null, 1) + '\n');
  return 0;
}
process.exit(main());
