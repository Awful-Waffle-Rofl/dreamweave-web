/**
 * Builds tests/fixtures/airborne/retail-launches.json.gz: jumps from spots found by walking the game's ground path, and
 * whether retail's physics stops each in its first 0.2 s. Two steps, with the retail run between them:
 *
 *   npx tsx tools/gen-airborne-census.ts export <batch.json> <results.jsonl> <scenarios.json>
 *       walks from the recorded jumps' starts (the inputs of gen-airborne-fixture.ts) and writes one replay scenario
 *       per launch, placed where AirborneBody starts the flight.
 *   npx tsx tools/gen-airborne-census.ts build <scenarios.json> <replay.jsonl> [out.json.gz]
 *
 * The replay is ACE's physics over the client DATs (a harness kept outside this repository). Each scenario asks it to
 * keep the contact plane through the launch, as CMotionInterp::jump @ 00528780 does, and to set `sliding`, the sliding
 * normal the walk ended with.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Spot } from '../tests/_harness/airborneCensus.js';

const PER_KIND = 8;
const MAX_LEGS = 600;
const FLOOR_Z = 0.6642;
const hex = (n: number): string => `0x${(n >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
const jsonl = (path: string): Record<string, never>[] =>
  readFileSync(path, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, never>);

interface Scenario {
  name: string; cell: string; x: number; y: number; z: number; vx: number; vy: number; vz: number;
  sliding?: number[];
  /** Ours, not the replay's: the walked spot. */
  block: number; spot: Spot;
}

async function exportScenarios(batchPath: string, resultsPath: string, out: string): Promise<void> {
  // The dat helper resolves its folder from __dirname, which an ES module run does not have.
  (globalThis as { __dirname?: string }).__dirname ??= resolve(import.meta.dirname, '../tests/_harness');
  const { clearedStart, findSpots, launches } = await import('../tests/_harness/airborneCensus.js');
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
    for (const [n, spot] of findSpots(w, seeds, PER_KIND, MAX_LEGS).entries()) {
      const start = clearedStart(w, spot);
      const env = w.air.collider.findCellContaining(w.bx + start.x, w.by + start.y, start.z + 0.475);
      // Outdoors a walk can end in the next landblock: the replay wants that block's own cell and coordinates.
      let { x, y } = start;
      let cell = env;
      if (!env) {
        const dx = Math.floor(x / 192), dy = Math.floor(y / 192);
        x -= dx * 192;
        y -= dy * 192;
        cell = (block + ((dx << 24) >>> 0) + ((dy << 16) >>> 0) + Math.floor(x / 24) * 8 + Math.floor(y / 24) + 1) >>> 0;
      }
      for (const { jump, v } of launches(spot)) {
        scenarios.push({
          name: `c${(block >>> 16).toString(16)}-${n}-${jump}`, cell: hex(cell), x, y, z: start.z,
          vx: v[0], vy: v[1], vz: v[2], ...(spot.slide ? { sliding: [spot.slide.x, spot.slide.y, 0] } : {}),
          block, spot,
        });
      }
    }
  }
  writeFileSync(out, JSON.stringify(scenarios.map((s) => ({ ...s, seconds: 1, keepContact: true, reuse: true }))));
  console.log(`${scenarios.length} launches -> ${out}`);
}

function build(scenarioPath: string, replayPath: string, out: string): void {
  const ticks = new Map<string, { x: number; y: number; z: number; fsf: number; contact: boolean; walkable: boolean }[]>();
  for (const t of jsonl(replayPath) as unknown as ({ s: string; i: number; summary?: boolean } & { x: number; y: number; z: number; fsf: number; contact: boolean; walkable: boolean })[]) {
    if (t.summary || t.i > 6) continue;
    ticks.set(t.s, [...(ticks.get(t.s) ?? []), t]);
  }
  const round = (v: number): number => Math.round(v * 1e4) / 1e4;
  // The floor plane the replay's settle left the body on; a face too steep to stand on is no take-off floor.
  const floors = new Map<string, number[]>();
  for (const t of jsonl(replayPath) as unknown as { s: string; summary?: boolean; contactPlane?: number[] }[]) {
    if (t.summary && t.contactPlane && t.contactPlane[2] >= FLOOR_Z) floors.set(t.s, t.contactPlane.slice(0, 3));
  }
  const launched = (JSON.parse(readFileSync(scenarioPath, 'utf8')) as Scenario[]).map((s) => {
    const r = ticks.get(s.name);
    if (!r) throw new Error(`no replay of ${s.name}`);
    let far = 0;
    let wedged = false;
    for (const p of r.slice(1)) {
      far = Math.max(far, Math.hypot(p.x - r[0].x, p.y - r[0].y, p.z - r[0].z));
      wedged ||= p.fsf >= 2;
      if (p.contact && p.walkable) break;
    }
    const q = s.spot;
    return {
      name: s.name, block: s.block, kind: q.kind,
      spot: [round(q.x), round(q.y), round(q.z)], slide: q.slide ? [round(q.slide.x), round(q.slide.y)] : null,
      floor: (floors.get(s.name) ?? [0, 0, 1]).map(round), v: [round(s.vx), round(s.vy), s.vz], stopped: far < 0.05 || wedged,
    };
  });
  const gz = gzipSync(Buffer.from(JSON.stringify({ launches: launched })), { level: 9 });
  // The header's modification time and operating system differ between machines.
  gz.writeUInt32LE(0, 4);
  gz[9] = 255;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, gz);
  console.log(`${launched.length} launches, ${launched.filter((l) => l.stopped).length} stopped by retail, ${gz.length} bytes -> ${out}`);
}

const [mode, a, b, c] = process.argv.slice(2);
if (mode === 'export' && c) await exportScenarios(a, b, resolve(c));
else if (mode === 'build' && b) build(a, b, resolve(c ?? 'tests/fixtures/airborne/retail-launches.json.gz'));
else {
  console.error('usage: tsx tools/gen-airborne-census.ts export <batch.json> <results.jsonl> <scenarios.json>\n'
    + '       tsx tools/gen-airborne-census.ts build <scenarios.json> <replay.jsonl> [out.json.gz]');
  process.exit(2);
}
process.exit(0);
