/**
 * Cell-stab default animations (C3-an): a dat scan, and the golden frames of the three.js renderer's OWN driver for real animated cell stabs.
 *
 *   ACJS_DAT_DIR=<folder holding client_portal.dat and client_cell_1.dat> npx tsx tools/record-cell-stab-anim-golden.ts --scan [--max-block=0x200]
 *       Walks every EnvCell of the cell dat and prints, as JSON, the stabs whose Setup has a DefaultAnimation: totals, per Setup, per landblock, and the cells of
 *       landblock 0x0007 (the Town / Drift network). Used to pick the stabs below and to size the census.
 *   ACJS_DAT_DIR=<folder> npx tsx tools/record-cell-stab-anim-golden.ts [out.json]
 *       Records tests/fixtures/acgl2-cell-stab-anim-golden.json (the default output).
 *
 * What is recorded (nothing in it is computed by acgl2): for each picked stab (a real animated stab of a real EnvCell) the part nodes the three.js renderer built for it
 * (`part_N`, scaled the way SetupModelRenderer scales them: AC x, z, y) are handed to the renderer's own `StaticAnimationDriver` (the driver the pre-acgl2 client, fdf0e334,
 * looped cell stabs with: `tagStaticDefaultAnimation` + `StaticAnimationDriver`, EnvCellRenderer "SWEEP1006B"), the driver is stepped on a fixed clock, and what it leaves on every
 * part node (position and quaternion, as `applyPartTransforms` wrote them) is written down after each step. The stab's placement is the old EnvCellRenderer's arithmetic: the group
 * sits at world offset + frame origin (AC x, z, y) with the quaternion (-x, -z, -y, w); it is recorded as the 4x4 matrix three composed from them.
 *
 * The part nodes are plain objects with the slice of the Object3D API the driver reads (name, children, userData, traverse, position.set, quaternion.set), so this tool imports no
 * `three` (the three-import ratchet counts files). The two driver files (`packages/renderer/src/world/StaticAnimationDriver.ts`, `packages/world-geom/src/staticAnimation.ts`) differ from fdf0e334 only by a
 * non-behavioural `stepFrom`, but the AnimationPlayer under them has changed since fdf0e334 (`updateFrom`, not diffed for behaviour), so the fixture is what the three.js driver produced AT THE
 * GENERATION COMMIT (printed and written into the file), not a verified fdf0e334 capture. The clock is t_k = k * DT, each step takes dt_k = t_k - t_(k-1), DT = 0.0161 s (0.483 animation frames a step,
 * never a whole frame in 60 steps, so floor(frame) cannot flip on a rounding difference; three steps are longer than retail's MIN_QUANTUM, so the paced mode steps every third sample).
 */
import { execSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { Animation } from '../packages/dat-parser/src/file-types/Animation.js';
import { EnvCell } from '../packages/dat-parser/src/file-types/EnvCell.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { resolveSetupParts } from '../packages/world-geom/src/setupParts.js';
import { poseBlendEnabled } from '../packages/world-geom/src/AnimationPlayer.js';
import { animationNeedsHost } from '../packages/acgl2/src/world/StaticAnimations.js';
import { StaticAnimationDriver, tagStaticDefaultAnimation } from '../packages/renderer/src/world/StaticAnimationDriver.js';

const DT = 0.0161;
const STEPS = 60;
const here = dirname(fileURLToPath(import.meta.url));
const dir = process.env.ACJS_DAT_DIR ?? resolve(here, '..', 'dat');
const portalPath = resolve(dir, 'client_portal.dat'), cellPath = resolve(dir, 'client_cell_1.dat');
for (const p of [portalPath, cellPath]) if (!existsSync(p)) { console.error(`no ${p} (set ACJS_DAT_DIR)`); process.exit(2); }
const portal = new DatDatabase(new FileDatBytes(portalPath));
const cell = new DatDatabase(new FileDatBytes(cellPath));
const scan = process.argv.includes('--scan');
// --max-block=<n>: walk only the cells whose landblock id is below n (the dungeon blocks sit low), so a pass takes minutes instead of walking the whole dat.
const maxBlockArg = process.argv.find((a) => a.startsWith('--max-block='));
const maxBlock = maxBlockArg ? Number(maxBlockArg.slice('--max-block='.length)) : 0x10000;
const out = process.argv.slice(2).find((a) => !a.startsWith('--')) ?? resolve(here, '..', 'tests', 'fixtures', 'acgl2-cell-stab-anim-golden.json');

const setups = new Map<number, SetupModel | null>();
const setupOf = (id: number): SetupModel | null => {
  let s = setups.get(id);
  if (s === undefined) { const d = portal.getFileData(id); s = d ? new SetupModel(new DatReader(d)) : null; setups.set(id, s); }
  return s;
};
const anims = new Map<number, Animation | null>();
const animOf = (id: number): Animation | null => {
  let a = anims.get(id);
  if (a === undefined) { const d = portal.getFileData(id); a = d ? new Animation(new DatReader(d)) : null; anims.set(id, a); }
  return a;
};

interface Found { cellId: number; index: number; stabId: number; frame: { origin: { x: number; y: number; z: number }; orientation: { x: number; y: number; z: number; w: number } }; animId: number; cellPos: [number, number, number] }
const found: Found[] = [];
let cells = 0;
for (const id of cell.listFileIds()) {
  const low = id & 0xffff;
  if (low < 0x100 || low >= 0xfffe) continue;
  if (id >>> 16 >= maxBlock) continue;
  const d = cell.getFileData(id);
  if (!d) continue;
  let env: EnvCell;
  try { env = new EnvCell(new DatReader(d)); } catch { continue; }
  cells++;
  for (let i = 0; i < env.staticObjects.length; i++) {
    const st = env.staticObjects[i];
    if (((st.id >>> 24) & 0xff) !== 0x02) continue;
    const s = setupOf(st.id);
    if (!s || !s.defaultAnimation) continue;
    found.push({ cellId: id >>> 0, index: i, stabId: st.id, frame: st.frame as Found['frame'], animId: s.defaultAnimation, cellPos: [env.position.origin.x, env.position.origin.y, env.position.origin.z] });
  }
}

const hex = (n: number): string => `0x${(n >>> 0).toString(16)}`;
const gitSha = (): string => { try { return execSync('git rev-parse HEAD', { cwd: resolve(here, '..') }).toString().trim(); } catch { return 'unknown'; } };

if (scan) {
  const perSetup = new Map<number, { stabs: number; blocks: Set<number>; script: boolean; frames: number; parts: number; host: boolean }>();
  const perBlock = new Map<number, number>();
  const perBlockParts = new Map<number, { stabs: number; parts: number }>();
  for (const f of found) { const e = perBlockParts.get(f.cellId >>> 16) ?? { stabs: 0, parts: 0 }; e.stabs++; e.parts += setupOf(f.stabId)!.parts.length; perBlockParts.set(f.cellId >>> 16, e); }
  for (const f of found) {
    const s = setupOf(f.stabId)!, a = animOf(f.animId);
    let e = perSetup.get(f.stabId);
    if (!e) { e = { stabs: 0, blocks: new Set(), script: s.defaultScript !== 0, frames: a?.numFrames ?? 0, parts: s.parts.length, host: a ? animationNeedsHost(a) : false }; perSetup.set(f.stabId, e); }
    e.stabs++; e.blocks.add(f.cellId >>> 16);
    perBlock.set(f.cellId >>> 16, (perBlock.get(f.cellId >>> 16) ?? 0) + 1);
  }
  const rows = [...perSetup].sort((p, q) => p[0] - q[0]).map(([id, e]) => ({ setup: hex(id), stabs: e.stabs, blocks: e.blocks.size, parts: e.parts, frames: e.frames, script: e.script, needsHost: e.host }));
  console.log(JSON.stringify({
    sha: gitSha(), envCells: cells, animatedStabs: found.length, setups: perSetup.size, landblocks: perBlock.size,
    withScript: found.filter((f) => setupOf(f.stabId)!.defaultScript !== 0).length,
    needsHost: found.filter((f) => { const a = animOf(f.animId); return a ? animationNeedsHost(a) : false; }).length,
    noAnimation: found.filter((f) => { const a = animOf(f.animId); return !a || a.numFrames === 0; }).length,
    perSetup: rows,
    block0007: found.filter((f) => f.cellId >>> 16 === 0x0007).map((f) => ({ cell: hex(f.cellId), index: f.index, setup: hex(f.stabId), pos: [f.frame.origin.x, f.frame.origin.y, f.frame.origin.z], cellPos: f.cellPos })),
    firstPerBlock: [...new Map(found.map((f) => [f.cellId >>> 16, f] as const)).values()].map((f) => ({ cell: hex(f.cellId), setup: hex(f.stabId), pos: [f.frame.origin.x, f.frame.origin.y, f.frame.origin.z], cellPos: f.cellPos, parts: setupOf(f.stabId)!.parts.length })),
    blockParts: [...perBlockParts].sort((p, q) => q[1].parts - p[1].parts).slice(0, 12).map(([b, e]) => `${hex(b)}: ${e.stabs} stabs, ${e.parts} parts`),
    totalParts: [...perBlockParts.values()].reduce((a, e) => a + e.parts, 0),
    blockCounts: [...perBlock].sort((p, q) => p[0] - q[0]).map(([b, n]) => `${hex(b)}:${n}`).join(' '),
  }, null, 1));
  process.exit(0);
}

// ----------------------------------------------------------------------------------------------------------------------------------- the picks
// A pick is "the first stab (by cell id, then list position) matching a rule", so the fixture is reproducible from the dat alone.
const usable = (f: Found): boolean => { const a = animOf(f.animId); return !!a && a.numFrames > 1 && !animationNeedsHost(a); };
const pickFirst = (label: string, rule: (f: Found) => boolean, skip: Set<number>): { label: string; f: Found } => {
  const f = found.find((x) => usable(x) && rule(x) && !skip.has(x.stabId));
  if (!f) throw new Error(`no stab for pick "${label}"`);
  skip.add(f.stabId);
  return { label, f };
};
const used = new Set<number>();
const picks = [
  pickFirst('first animated stab of landblock 0x0007 (the Town / Drift network)', (f) => f.cellId >>> 16 === 0x0007, used),
  pickFirst('first animated stab with a DefaultScript too (both a script anchor and the pose)', (f) => setupOf(f.stabId)!.defaultScript !== 0, used),
  pickFirst('first animated stab outside 0x0007 with three or more parts', (f) => f.cellId >>> 16 !== 0x0007 && setupOf(f.stabId)!.parts.length >= 3, used),
];

/** A duck-typed Object3D: the slice the driver and `applyPartTransforms` read. */
class Node {
  readonly children: Node[] = [];
  readonly userData: Record<string, unknown> = {};
  readonly position = { x: 0, y: 0, z: 0, set(this: { x: number; y: number; z: number }, x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; } };
  readonly quaternion = { x: 0, y: 0, z: 0, w: 1, set(this: { x: number; y: number; z: number; w: number }, x: number, y: number, z: number, w: number) { this.x = x; this.y = y; this.z = z; this.w = w; } };
  constructor(public name: string) {}
  traverse(visit: (n: Node) => void): void { visit(this); for (const c of this.children) c.traverse(visit); }
}

/** `Matrix4.compose(position, quaternion, scale 1)` as three writes it (column-major). */
function compose(p: number[], q: number[]): number[] {
  const [x, y, z, w] = q, x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = w * x2, wy = w * y2, wz = w * z2;
  return [1 - (yy + zz), xy + wz, xz - wy, 0, xy - wz, 1 - (xx + zz), yz + wx, 0, xz + wy, yz - wx, 1 - (xx + yy), 0, p[0], p[1], p[2], 1];
}

const times: number[] = [];
for (let k = 0; k <= STEPS; k++) times.push(k * DT);
const stabs: unknown[] = [];
for (const { label, f } of picks) {
  const setup = setupOf(f.stabId)!;
  const anim = animOf(f.animId)!;
  const group = new Node('stab');
  const parts = resolveSetupParts(setup);
  const scales: Array<[number, number, number] | null> = [];
  for (const p of parts) {
    const node = new Node(`part_${p.partIndex}`);
    scales[p.partIndex] = p.scale ? [p.scale.x, p.scale.z, p.scale.y] : null;
    group.children.push(node);
  }
  tagStaticDefaultAnimation(group as never, f.stabId, f.animId);
  const driver = new StaticAnimationDriver({ loadAnimation: (id) => (id === f.animId ? anim : null) });
  driver.attach(group as never);
  const frames: number[][] = [];
  const snap = (): void => {
    const row: number[] = [];
    for (const p of parts) {
      const n = group.children.find((c) => c.name === `part_${p.partIndex}`)!;
      row.push(n.position.x, n.position.y, n.position.z, n.quaternion.x, n.quaternion.y, n.quaternion.z, n.quaternion.w);
    }
    frames.push(row);
  };
  snap();
  for (let k = 1; k <= STEPS; k++) { driver.update(times[k] - times[k - 1]); snap(); }
  // The old EnvCellRenderer's placement: world offset + frame origin (AC x, z, y), quaternion (-x, -z, -y, w).
  const bx = (f.cellId >>> 24) & 0xff, by = (f.cellId >>> 16) & 0xff, o = f.frame.origin, q = f.frame.orientation;
  const entry = compose([bx * 192 + o.x, o.z, by * 192 + o.y], [-q.x, -q.z, -q.y, q.w]);
  stabs.push({
    label, cellId: f.cellId, index: f.index, setupId: f.stabId, animId: f.animId, animFrames: anim.numFrames, hasScript: setup.defaultScript !== 0,
    frame: { origin: o, orientation: q }, entry,
    partIndex: parts.map((p) => p.partIndex), partScale: parts.map((p) => scales[p.partIndex]),
    /** frames[k][7 * j .. 7 * j + 7) = position xyz, quaternion xyzw of part j (parts[j].partIndex) after step k (k = 0: the build pose). */
    frames,
  });
}
const doc = {
  note: 'Recorded by tools/record-cell-stab-anim-golden.ts from the three.js StaticAnimationDriver on real animated cell stabs; see its header. Do not edit by hand.',
  generatedAt: gitSha(), dt: DT, steps: STEPS, times, poseBlend: poseBlendEnabled(), stabs,
};
writeFileSync(out, JSON.stringify(doc) + '\n');
console.log(`wrote ${out}: ${stabs.length} stabs x ${STEPS + 1} frames, generated at ${doc.generatedAt}`);
