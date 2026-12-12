/**
 * Golden-value generator for the @ac/world-geom StaticDefaultAnimation extraction (tests/verify-world-geom-static-anim.ts).
 *
 * Drives the ORIGINAL StaticAnimationDriver (a tagged static: a Group of part_N objects) through the step schedule in
 * tests/_harness/worldGeomStaticAnimGrids.ts and records every part's pose after every step, with the keyframe pose blend on
 * (the default) and off. Writes tests/_harness/worldGeomStaticAnimGoldenValues.ts:
 *  - 3 hand-built animations (always run in CI): the full line text;
 *  - up to 20 real Setup DefaultAnimations from portal.dat, chosen by fixed rules (Setups with a DefaultAnimation of 2+ frames
 *    that loads, evenly across the id range, plus up to 6 whose animation carries hooks): a digest of the lines and a readable
 *    summary. The chosen Setup ids and animation ids are pinned in the output.
 * One-time provenance tool: at any later commit `--check` proves nothing moved.
 *
 *   npx tsx tools/wg-staticanim-golden-gen.ts [--check]     dats: ACJS_DAT_DIR or ~/ace-dats (the real part is skipped without)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { Animation } from '../packages/dat-parser/src/file-types/Animation.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { StaticAnimationDriver, tagStaticDefaultAnimation } from '../packages/renderer/src/world/StaticAnimationDriver.js';
import { setPoseBlend } from '../packages/renderer/src/animation/AnimationPlayer.js';
import * as G from '../tests/_harness/worldGeomStaticAnimGrids.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(REPO, 'tests/_harness/worldGeomStaticAnimGoldenValues.ts');
const check = process.argv.includes('--check');

const run = (anim: Animation, parts: number, blend: boolean): string[] => {
  setPoseBlend(blend);
  try {
    return G.linesViaDriver(
      (loadAnimation, onHook) => new StaticAnimationDriver({ loadAnimation, onHook }),
      (o) => tagStaticDefaultAnimation(o, 0x02000001, anim.id),
      anim, parts,
    );
  } finally { setPoseBlend(true); }
};

const synth: Record<string, { parts: number; frames: number; lines: Record<string, string[]> }> = {};
for (const [name, parts, frames] of [['synth-2p-4f', 2, 4], ['synth-3p-9f', 3, 9], ['synth-1p-2f', 1, 2]] as const) {
  const a = G.syntheticAnim(parts, frames);
  synth[name] = { parts, frames, lines: { blend: run(a, parts, true), keyframe: run(a, parts, false) } };
}

interface RealEntry { setup: string; anim: string; parts: number; frames: number; hooks: number; variants: Record<string, { digest: string; summary: string }> }
const real: Record<string, RealEntry> = {};

const dir = process.env.ACJS_DAT_DIR ?? join(homedir(), 'ace-dats');
const haveDats = existsSync(join(dir, 'client_portal.dat'));
if (haveDats) {
  const portal = new DatDatabase(new FileDatBytes(join(dir, 'client_portal.dat')));
  const readAnim = (id: number): Animation | null => { try { const d = portal.getFileData(id); return d ? new Animation(new DatReader(d)) : null; } catch { return null; } };
  const cands: { id: number; anim: Animation; parts: number; hooks: number }[] = [];
  for (const id of portal.listFileIds(0x02).sort((a, b) => a - b)) {
    let s: SetupModel;
    try { const d = portal.getFileData(id); if (!d) continue; s = new SetupModel(new DatReader(d)); } catch { continue; }
    if (!s.defaultAnimation || s.parts.length === 0) continue;
    const anim = readAnim(s.defaultAnimation);
    if (!anim || anim.numFrames < 2) continue;
    cands.push({ id, anim, parts: s.parts.length, hooks: anim.partFrames.reduce((n, f) => n + f.hooks.length, 0) });
  }
  const evenly = <T>(list: T[], n: number): T[] => list.length <= n ? list : Array.from({ length: n }, (_, k) => list[Math.floor((k * list.length) / n)]);
  const chosen = new Map<number, (typeof cands)[number]>();
  for (const c of evenly(cands, 14)) chosen.set(c.id, c);
  for (const c of evenly(cands.filter((x) => x.hooks > 0 && !chosen.has(x.id)), 6)) chosen.set(c.id, c);
  for (const [id, c] of [...chosen].sort((a, b) => a[0] - b[0])) {
    const variants: RealEntry['variants'] = {};
    for (const [name, blend] of [['blend', true], ['keyframe', false]] as const) {
      const lines = run(c.anim, c.parts, blend);
      variants[name] = { digest: G.digestLines(lines), summary: G.summaryOf(lines, c.parts) };
    }
    real[id.toString(16).padStart(8, '0')] = { setup: id.toString(16).padStart(8, '0'), anim: c.anim.id.toString(16).padStart(8, '0'), parts: c.parts, frames: c.anim.numFrames, hooks: c.hooks, variants };
  }
}

const text = `/**
 * GENERATED by tools/wg-staticanim-golden-gen.ts from the ORIGINAL StaticAnimationDriver (origin/main 0c4920c3, before the
 * StaticDefaultAnimation extraction). Do not edit by hand; see tests/_harness/worldGeomStaticAnimGrids.ts for the schedule and line
 * format (t<step>|dt|hooks|part|position x y z|quaternion x y z w).
 */
export const SYNTH_STATIC_ANIM_GOLDEN: Record<string, { parts: number; frames: number; lines: Record<string, string[]> }> = ${JSON.stringify(synth, null, 2)};
export const REAL_STATIC_ANIM_GOLDEN: Record<string, { setup: string; anim: string; parts: number; frames: number; hooks: number; variants: Record<string, { digest: string; summary: string }> }> = ${JSON.stringify(real, null, 2)};
`;
if (check) {
  const have = existsSync(OUT) ? readFileSync(OUT, 'utf8') : '';
  if (have !== text && haveDats) { console.error('golden values DIFFER'); process.exit(1); }
  console.log(haveDats ? 'golden values match' : 'no dats: nothing checked for real animations');
} else {
  writeFileSync(OUT, text);
  console.log(`wrote ${OUT}: ${Object.keys(synth).length} synthetic, ${Object.keys(real).length} real animations`);
}
