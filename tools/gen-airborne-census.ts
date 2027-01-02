/**
 * Builds tests/fixtures/airborne/retail-launches.json.gz: jumps from spots found by walking the game's ground path, with
 * what retail's physics does from the same starts. Two steps, with the retail run between them:
 *
 *   npx tsx tools/gen-airborne-census.ts export <batch.json> <results.jsonl> <scenarios.json>
 *       walks from the recorded jumps' starts (the inputs of gen-airborne-fixture.ts) and writes one replay scenario
 *       per launch.
 *   npx tsx tools/gen-airborne-census.ts build <scenarios.json> <replay.jsonl> [out.json.gz] [all]
 *       keeps three of the landblocks (each has every kind of spot) unless `all`: the test's time is mostly loading them.
 *
 * The replay is ACE's physics over the client DATs (a harness kept outside this repository). Each scenario asks it to
 * keep the contact plane through the launch, as CMotionInterp::jump @ 00528780 does. Two sorts:
 * - launches: placed at the walked spot, where retail's own placement rests the body, with `sliding` the sliding normal
 *   our walk ended with. The verdict is whether retail stops the take-off in its first 0.2 s.
 * - walk-ins (wall, ledge and doorway spots): our ground path walks in from 1 m back; retail is placed where it stopped
 *   and pushes on the same way (`walk`) before it jumps, so it holds its own sliding state. The verdict is whether
 *   retail rises 0.5 m.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Spot } from '../tests/_harness/airborneCensus.js';

const PER_KIND = 8;
const MAX_LEGS = 600;
const FLOOR_Z = 0.6642;
const RISE_M = 0.5;
/** Two dungeons and Holtburg. */
const KEEP_BLOCKS = ['c1d2', 'c286', 'ca9b4'];
const hex = (n: number): string => `0x${(n >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
const jsonl = (path: string): Record<string, never>[] =>
  readFileSync(path, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, never>);

interface Scenario {
  name: string; cell: string; x: number; y: number; z: number; vx: number; vy: number; vz: number;
  sliding?: number[];
  walk?: { vx: number; vy: number; ticks: number };
  /** Ours, not the replay's: where the game's ground path stands the body. */
  block: number; spot: Spot;
}

async function exportScenarios(batchPath: string, resultsPath: string, out: string): Promise<void> {
  // The dat helper resolves its folder from __dirname, which an ES module run does not have.
  (globalThis as { __dirname?: string }).__dirname ??= resolve(import.meta.dirname, '../tests/_harness');
  const { findSpots, launches, walkIn } = await import('../tests/_harness/airborneCensus.js');
  const { replayWorld } = await import('../tests/_harness/airborneReplay.js');
  const starts = new Map<string, { x: number; y: number; z: number }>();
  for (const t of jsonl(resultsPath) as unknown as { s: string; i: number; x: number; y: number; z: number; summary?: boolean }[]) {
    if (t.i === 0 && !t.summary) starts.set(t.s, t);
  }
  const blocks = new Map<number, { cell: string; x: number; y: number; z: number }[]>();
  for (const s of JSON.parse(readFileSync(batchPath, 'utf8')) as { name: string; cell: string }[]) {
    const a = starts.get(s.name);
    if (!a) continue;
    const block = (Number(s.cell) & 0xffff0000) >>> 0;
    blocks.set(block, [...(blocks.get(block) ?? []), { cell: s.cell, x: a.x, y: a.y, z: a.z - 0.005 }]);
  }
  const scenarios: Scenario[] = [];
  for (const [block, all] of blocks) {
    const w = await replayWorld(all[0].cell);
    const seeds: { x: number; y: number; z: number }[] = [];
    for (const s of all) {
      const z = w.nav.kit.floor(w.bx + s.x, w.by + s.y, s.z + 0.5);
      if (z !== null && Math.abs(z - s.z) < 3 && !seeds.some((q) => Math.hypot(q.x - s.x, q.y - s.y, q.z - z) < 2)) {
        seeds.push({ x: s.x, y: s.y, z });
      }
    }
    const restFloat = w.restFloat;
    /** The replay's cell and coordinates for a spot: outdoors a walk can end in the next landblock. */
    const place = (p: { x: number; y: number; z: number }): { cell: string; x: number; y: number; z: number } => {
      let { x, y } = p;
      let cell = w.air.collider.findCellContaining(w.bx + x, w.by + y, p.z + restFloat + 0.475);
      if (!cell) {
        const dx = Math.floor(x / 192), dy = Math.floor(y / 192);
        x -= dx * 192;
        y -= dy * 192;
        cell = (block + ((dx << 24) >>> 0) + ((dy << 16) >>> 0) + Math.floor(x / 24) * 8 + Math.floor(y / 24) + 1) >>> 0;
      }
      return { cell: hex(cell), x, y, z: p.z + restFloat };
    };
    const id = `c${(block >>> 16).toString(16)}`;
    for (const [n, spot] of findSpots(w, seeds, PER_KIND, MAX_LEGS).entries()) {
      for (const { jump, v } of launches(spot)) {
        scenarios.push({
          name: `${id}-${n}-${jump}`, ...place(spot), vx: v[0], vy: v[1], vz: v[2],
          ...(spot.slide ? { sliding: [spot.slide.x, spot.slide.y, 0] } : {}), block, spot,
        });
      }
      if (spot.kind !== 'wall' && spot.kind !== 'ledge' && spot.kind !== 'doorway') continue;
      let from = { x: spot.x - spot.dx, y: spot.y - spot.dy, z: spot.z };
      const floor = w.nav.kit.floor(w.bx + from.x, w.by + from.y, spot.z + 0.5);
      from = floor !== null && Math.abs(floor - spot.z) <= 1 ? { ...from, z: floor } : { x: spot.x, y: spot.y, z: spot.z };
      const rest: Spot = { ...spot, ...walkIn(w, from, { x: spot.dx, y: spot.dy }) };
      for (const { jump, v } of launches(rest)) {
        scenarios.push({
          name: `${id}-${n}-walk-${jump}`, ...place(rest), vx: v[0], vy: v[1], vz: v[2],
          walk: { vx: rest.dx * 4, vy: rest.dy * 4, ticks: 30 }, block, spot: rest,
        });
      }
    }
  }
  writeFileSync(out, JSON.stringify(scenarios.map((s) => ({ ...s, seconds: 1, keepContact: true, reuse: true }))));
  console.log(`${scenarios.length} scenarios -> ${out}`);
}

function build(scenarioPath: string, replayPath: string, out: string, all: boolean): void {
  const ticks = new Map<string, { x: number; y: number; z: number; fsf: number; contact: boolean; walkable: boolean }[]>();
  for (const t of jsonl(replayPath) as unknown as ({ s: string; i: number; summary?: boolean } & { x: number; y: number; z: number; fsf: number; contact: boolean; walkable: boolean })[]) {
    if (t.summary) continue;
    ticks.set(t.s, [...(ticks.get(t.s) ?? []), t]);
  }
  const round = (v: number): number => Math.round(v * 1e4) / 1e4;
  // The floor plane the replay's settle left the body on; a face too steep to stand on is no take-off floor.
  const floors = new Map<string, number[]>();
  for (const t of jsonl(replayPath) as unknown as { s: string; summary?: boolean; contactPlane?: number[] }[]) {
    if (t.summary && t.contactPlane && t.contactPlane[2] >= FLOOR_Z) floors.set(t.s, t.contactPlane.slice(0, 3));
  }
  const launched: object[] = [];
  const walked: object[] = [];
  for (const s of JSON.parse(readFileSync(scenarioPath, 'utf8')) as Scenario[]) {
    if (!all && !KEEP_BLOCKS.includes(s.name.split('-')[0])) continue;
    const r = ticks.get(s.name);
    // The replay cannot enter the world at a few spots.
    if (!r) continue;
    const q = s.spot;
    const entry = {
      name: s.name, block: s.block, kind: q.kind,
      spot: [round(q.x), round(q.y), round(q.z)], slide: q.slide ? [round(q.slide.x), round(q.slide.y)] : null,
      floor: (floors.get(s.name) ?? [0, 0, 1]).map(round), v: [round(s.vx), round(s.vy), s.vz],
    };
    if (s.walk) {
      walked.push({ ...entry, rises: Math.max(...r.map((p) => p.z - r[0].z)) >= RISE_M });
      continue;
    }
    let far = 0;
    let wedged = false;
    for (const p of r.slice(1, 7)) {
      far = Math.max(far, Math.hypot(p.x - r[0].x, p.y - r[0].y, p.z - r[0].z));
      wedged ||= p.fsf >= 2;
      if (p.contact && p.walkable) break;
    }
    // Where retail's placement rested the body, from the walked spot (block-local, retail height).
    const [bx, by] = [(Number(s.cell) >>> 24) - (s.block >>> 24), ((Number(s.cell) >>> 16) & 0xff) - ((s.block >>> 16) & 0xff)];
    launched.push({ ...entry, placed: [round(r[0].x + bx * 192), round(r[0].y + by * 192), round(r[0].z)], stopped: far < 0.05 || wedged });
  }
  const gz = gzipSync(Buffer.from(JSON.stringify({ launches: launched, walkIns: walked })), { level: 9 });
  // The header's modification time and operating system differ between machines.
  gz.writeUInt32LE(0, 4);
  gz[9] = 255;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, gz);
  console.log(`${launched.length} launches, ${walked.length} walk-ins, ${gz.length} bytes -> ${out}`);
}

const [mode, a, b, c, d] = process.argv.slice(2);
if (mode === 'export' && c) await exportScenarios(a, b, resolve(c));
else if (mode === 'build' && b) build(a, b, resolve(c ?? 'tests/fixtures/airborne/retail-launches.json.gz'), d === 'all');
else {
  console.error('usage: tsx tools/gen-airborne-census.ts export <batch.json> <results.jsonl> <scenarios.json>\n'
    + '       tsx tools/gen-airborne-census.ts build <scenarios.json> <replay.jsonl> [out.json.gz] [all]');
  process.exit(2);
}
process.exit(0);
