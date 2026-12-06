/**
 * The summary math for tools/three-overhead-census.ts: per-frame and per-draw statistics over the frame records window.__threeCounters publishes
 * (tools/lib/three-counters-runtime.js), and the table that prints them. Pure; no page, no clock.
 *
 * Only frames that drew count (`renders > 0 && draws > 0`): a requestAnimationFrame span in which the game did not render is not a frame of the scene
 * and would drag every mean down. `frames` in the result is the number recorded, `drawFrames` the number used.
 */

/** One frame record, as the runtime publishes it (nested maps keyed by reason or uniform name). */
export interface CounterFrame {
  renders: number;
  draws: number; drawsMain: number; drawsTarget: number; drawsShadow: number;
  batched: number; instanced: number; skinned: number; transparent: number; twoPass: number; materials: number;
  setProgram: number; needsProgramChange: number; why: Record<string, number>;
  getProgram: number; getProgramEarlyOut: number; getProgramAcquire: number;
  refreshProgram: number; refreshMaterial: number; refreshLights: number; refreshMaterialOnly: number;
  trig: Record<string, number>; refreshBy: Record<string, number>;
  uploadCalls: number; uploadCallsFlagged: number; seq: number; uploaded: number; uploadedLights: number; uploadedArrays: number;
  markTrue: number; markFalse: number;
  pset: number; psetHit: number; psetObject: number; psetMaterial: number; psetBy: Record<string, number>;
  bindSwitch: number; attrSetup: number; morph: number; clip: number;
  ms?: number;
}

/** The scalar fields, in print order. */
export const SCALARS = [
  'renders', 'draws', 'drawsMain', 'drawsTarget', 'drawsShadow', 'batched', 'instanced', 'skinned', 'transparent', 'twoPass', 'materials',
  'setProgram', 'needsProgramChange', 'getProgram', 'getProgramEarlyOut', 'getProgramAcquire',
  'refreshProgram', 'refreshMaterial', 'refreshMaterialOnly', 'refreshLights',
  'uploadCalls', 'uploadCallsFlagged', 'seq', 'uploaded', 'uploadedLights', 'uploadedArrays', 'markTrue', 'markFalse',
  'pset', 'psetHit', 'psetObject', 'psetMaterial', 'bindSwitch', 'attrSetup', 'morph', 'clip',
] as const;
export type Scalar = typeof SCALARS[number];

/** The nested maps, in print order. */
export const MAPS = ['why', 'trig', 'refreshBy', 'psetBy'] as const;
export type MapName = typeof MAPS[number];

export interface Stat { mean: number; min: number; max: number; sum: number }

export interface CounterSummary {
  frames: number;
  drawFrames: number;
  scalars: Record<Scalar, Stat>;
  maps: Record<MapName, Record<string, Stat>>;
  /** Per draw: the sum over the used frames of a counter divided by the sum of draws. */
  perDraw: Record<string, number>;
  /** Shares in [0, 1] of a counter's total (named in `SHARES`). */
  shares: Record<string, number>;
  /** Mean milliseconds between the frame boundaries (counter build, so NOT a performance number); null when the records carry none. */
  frameMs: number | null;
}

/** Counters reported per draw. */
export const PER_DRAW: readonly Scalar[] = [
  'setProgram', 'needsProgramChange', 'getProgram', 'getProgramAcquire', 'refreshProgram', 'refreshMaterial', 'refreshMaterialOnly', 'refreshLights',
  'uploadCalls', 'seq', 'uploaded', 'uploadedLights', 'uploadedArrays', 'pset', 'psetHit', 'psetObject', 'psetMaterial', 'bindSwitch', 'attrSetup',
];

const zeroStat = (): Stat => ({ mean: 0, min: 0, max: 0, sum: 0 });

function statOf(values: number[]): Stat {
  if (values.length === 0) return zeroStat();
  let sum = 0, min = Infinity, max = -Infinity;
  for (const v of values) { sum += v; if (v < min) min = v; if (v > max) max = v; }
  return { mean: sum / values.length, min, max, sum };
}

const ratio = (a: number, b: number): number => (b > 0 ? a / b : 0);

/** True for a frame the scene drew in. */
export const drewFrame = (f: CounterFrame): boolean => f.renders > 0 && f.draws > 0;

export function summarize(frames: readonly CounterFrame[]): CounterSummary {
  const used = frames.filter(drewFrame);
  const scalars = {} as Record<Scalar, Stat>;
  for (const k of SCALARS) scalars[k] = statOf(used.map((f) => f[k] ?? 0));
  const maps = {} as Record<MapName, Record<string, Stat>>;
  for (const m of MAPS) {
    const keys = new Set<string>();
    for (const f of used) for (const k of Object.keys(f[m] ?? {})) keys.add(k);
    const out: Record<string, Stat> = {};
    for (const k of [...keys].sort()) out[k] = statOf(used.map((f) => f[m]?.[k] ?? 0));
    maps[m] = out;
  }
  const draws = scalars.draws.sum;
  const perDraw: Record<string, number> = {};
  for (const k of PER_DRAW) perDraw[k] = ratio(scalars[k].sum, draws);
  for (const k of Object.keys(maps.psetBy)) perDraw[`psetBy.${k}`] = ratio(maps.psetBy[k].sum, draws);
  const shares: Record<string, number> = {
    lightsOfUploaded: ratio(scalars.uploadedLights.sum, scalars.uploaded.sum),
    arraysOfUploaded: ratio(scalars.uploadedArrays.sum, scalars.uploaded.sum),
    uploadedOfSeq: ratio(scalars.uploaded.sum, scalars.seq.sum),
    refreshMaterialOnlyOfRefreshMaterial: ratio(scalars.refreshMaterialOnly.sum, scalars.refreshMaterial.sum),
    earlyOutOfGetProgram: ratio(scalars.getProgramEarlyOut.sum, scalars.getProgram.sum),
    shadowOfDraws: ratio(scalars.drawsShadow.sum, draws),
  };
  const ms = used.map((f) => f.ms).filter((v): v is number => typeof v === 'number');
  return { frames: frames.length, drawFrames: used.length, scalars, maps, perDraw, shares, frameMs: ms.length ? statOf(ms).mean : null };
}

const f1 = (v: number): string => v.toFixed(1);
const f3 = (v: number): string => v.toFixed(3);
const pct = (v: number): string => `${(v * 100).toFixed(1)}%`;

/** The printed table: one line per row. */
export function formatSummary(s: CounterSummary): string[] {
  const L: string[] = [];
  L.push(`three-overhead-census: ${s.frames} frames recorded, ${s.drawFrames} drew${s.frameMs !== null ? ` (counter build, mean ${f1(s.frameMs)} ms between frames: not a performance number)` : ''}`);
  if (s.drawFrames === 0) { L.push('  no frame drew anything'); return L; }
  L.push(`  ${'counter'.padEnd(24)}${'per frame'.padStart(10)}${'min'.padStart(8)}${'max'.padStart(8)}${'per draw'.padStart(10)}`);
  for (const k of SCALARS) {
    const st = s.scalars[k];
    if (st.sum === 0 && k !== 'draws') continue;
    const pd = s.perDraw[k];
    L.push(`  ${k.padEnd(24)}${f1(st.mean).padStart(10)}${f1(st.min).padStart(8)}${f1(st.max).padStart(8)}${(pd === undefined ? '' : f3(pd)).padStart(10)}`);
  }
  for (const m of MAPS) {
    const keys = Object.keys(s.maps[m]);
    if (keys.length === 0) continue;
    L.push(`  ${m} (per frame, per draw):`);
    for (const k of keys.sort((a, b) => s.maps[m][b].sum - s.maps[m][a].sum)) {
      const st = s.maps[m][k];
      L.push(`    ${k.padEnd(22)}${f1(st.mean).padStart(10)}${f1(st.min).padStart(8)}${f1(st.max).padStart(8)}${f3(ratio(st.sum, s.scalars.draws.sum)).padStart(10)}`);
    }
  }
  L.push(`  shares: lights ${pct(s.shares.lightsOfUploaded)} and arrays ${pct(s.shares.arraysOfUploaded)} of uploaded uniforms; uploaded ${pct(s.shares.uploadedOfSeq)} of the sequence; ` +
    `refreshMaterial without a program switch ${pct(s.shares.refreshMaterialOnlyOfRefreshMaterial)}; getProgram early out ${pct(s.shares.earlyOutOfGetProgram)}; shadow ${pct(s.shares.shadowOfDraws)} of draws`);
  return L;
}
