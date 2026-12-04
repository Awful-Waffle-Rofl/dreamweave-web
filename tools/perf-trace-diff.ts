/**
 * perf-trace-diff - symbolicate and diff two saved Chrome DevTools traces (Trace-*.json or .json.gz).
 * Usage: npx tsx tools/perf-trace-diff.ts <a> <b> [--maps <dist dir>] [--top N] [--min-ms X]
 *   Prints, per function, ms PER FRAME self and inclusive in A and B and B - A, largest |delta| first.
 *   --maps DIR  symbolicate minified frames through the .map files under DIR (the build the trace was taken on); without it the names
 *               stay minified.
 *
 * A trace holds several CPU profiles (the renderer main thread, workers, ...). Their node ids collide, so ProfileChunk events are grouped
 * by the chunk's `id` (never by node id), and the busiest (least idle) profile on a renderer main thread is the one diffed.
 * Frames = the FireAnimationFrame events on that profile's thread inside the profile's time span; with none, AnimationFrame events;
 * with none either, the span at 60 fps (said on stderr).
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { Symbolicator, inclusiveMsPerFrame, profileDiff, selfMsPerFrame, type CpuProfile, type ProfileNode } from './lib/perf-profile-lib.ts';

interface TraceEvent { name: string; ph?: string; id?: string; pid?: number; tid?: number; ts?: number; args?: { data?: Record<string, unknown>; name?: string } }
export interface PickedProfile { profile: CpuProfile; id: string; pid: number; tid: number; threadName: string; idleFraction: number; startUs: number; endUs: number; frames: number; frameSource: string; candidates: number;
  /** Wall seconds the profile spans, and the non-idle sample ms in each second of it: shown so fixed-rate work is not read as per-frame cost. */
  spanSec: number; fps: number; busyMsPerSec: number }

export function readTrace(path: string): TraceEvent[] {
  const raw = readFileSync(path);
  const text = (path.endsWith('.gz') ? gunzipSync(raw) : raw).toString('utf8');
  const j = JSON.parse(text) as TraceEvent[] | { traceEvents: TraceEvent[] };
  return Array.isArray(j) ? j : j.traceEvents;
}

/** Every CPU profile in a trace, rebuilt per `Profile` event id from its ProfileChunk events (nodes appended, samples and timeDeltas concatenated). */
export function profilesOf(ev: TraceEvent[]): Array<{ id: string; pid: number; tid: number; profile: CpuProfile; startUs: number }> {
  // Keyed by pid:id: the id (0x1, 0x2, ...) restarts in every process, so two renderers can each own a 0x1.
  const byId = new Map<string, { id: string; pid: number; tid: number; profile: CpuProfile; startUs: number }>();
  for (const e of ev) {
    if (e.name === 'Profile' && e.id !== undefined) byId.set(`${e.pid}:${e.id}`, { id: e.id, pid: e.pid ?? 0, tid: e.tid ?? 0, profile: { nodes: [], samples: [], timeDeltas: [] }, startUs: Number((e.args?.data as { startTime?: number } | undefined)?.startTime ?? e.ts ?? 0) });
  }
  for (const e of ev) {
    if (e.name !== 'ProfileChunk' || e.id === undefined) continue;
    const p = byId.get(`${e.pid}:${e.id}`); if (!p) continue;
    const d = e.args?.data as { cpuProfile?: { nodes?: ProfileNode[]; samples?: number[] }; timeDeltas?: number[] } | undefined;
    if (!d?.cpuProfile) continue;
    for (const n of d.cpuProfile.nodes ?? []) p.profile.nodes.push(n);
    for (const s of d.cpuProfile.samples ?? []) p.profile.samples.push(s);
    for (const t of d.timeDeltas ?? []) p.profile.timeDeltas.push(t);
  }
  return [...byId.values()];
}

const isIdle = (p: CpuProfile): number => {
  const idle = new Set(p.nodes.filter((n) => n.callFrame.functionName === '(idle)').map((n) => n.id));
  return p.samples.length ? p.samples.filter((s) => idle.has(s)).length / p.samples.length : 1;
};

/** The busiest profile on a renderer main thread (CrRendererMain), or on any thread when none is named so. */
export function pickMainProfile(ev: TraceEvent[]): PickedProfile {
  const names = new Map<string, string>();
  for (const e of ev) if (e.name === 'thread_name' && e.args?.name) names.set(`${e.pid}:${e.tid}`, e.args.name);
  const all = profilesOf(ev).filter((p) => p.profile.samples.length > 0);
  if (!all.length) throw new Error('trace holds no CPU profile (record with the Performance panel, JS samples on)');
  const main = all.filter((p) => names.get(`${p.pid}:${p.tid}`) === 'CrRendererMain');
  const pool = main.length ? main : all;
  const ranked = pool.map((p) => ({ p, idle: isIdle(p.profile) })).sort((x, y) => x.idle - y.idle);
  const { p, idle } = ranked[0];
  const spanUs = p.profile.timeDeltas.reduce((a, b) => a + b, 0);
  const endUs = p.startUs + spanUs;
  const inSpan = (e: TraceEvent): boolean => e.pid === p.pid && e.tid === p.tid && (e.ts ?? 0) >= p.startUs && (e.ts ?? 0) <= endUs;
  let frames = ev.filter((e) => e.name === 'FireAnimationFrame' && inSpan(e)).length; let frameSource = 'FireAnimationFrame events';
  if (!frames) { frames = ev.filter((e) => e.name === 'AnimationFrame' && e.ph === 'b' && inSpan(e)).length || ev.filter((e) => e.name === 'AnimationFrame' && inSpan(e)).length; frameSource = 'AnimationFrame events'; }
  if (!frames) { frames = Math.max(1, Math.round(spanUs / 1e6 * 60)); frameSource = 'span at 60 fps (no frame events)'; }
  const spanSec = spanUs / 1e6, busyMs = p.profile.timeDeltas.reduce((a, b) => a + b, 0) / 1000 * (1 - idle);
  return { spanSec, fps: frames / Math.max(spanSec, 1e-9), busyMsPerSec: busyMs / Math.max(spanSec, 1e-9), profile: p.profile, id: p.id, pid: p.pid, tid: p.tid, threadName: names.get(`${p.pid}:${p.tid}`) ?? '?', idleFraction: idle, startUs: p.startUs, endUs, frames, frameSource, candidates: pool.length };
}

const f2 = (v: number): string => (v >= 0 ? '+' : '') + v.toFixed(3);

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const opt = (k: string): string | undefined => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const files = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
  if (files.length !== 2) { console.error('usage: perf-trace-diff <a> <b> [--maps <dist dir>] [--top N] [--min-ms X]'); process.exit(64); }
  const top = Number(opt('--top')) || 30, minMs = Number(opt('--min-ms')) || 0;
  const sym = opt('--maps') ? Symbolicator.fromDir(opt('--maps')!) : undefined;
  const picks = files.map((f) => pickMainProfile(readTrace(f)));
  picks.forEach((p, i) => console.error(`${i === 0 ? 'A' : 'B'} ${files[i]}: profile ${p.id} (${p.threadName} tid ${p.tid}, ${p.candidates} candidate(s)), ${(100 * p.idleFraction).toFixed(0)}% idle, ${p.frames} frames (${p.frameSource}), ${((p.endUs - p.startUs) / 1e6).toFixed(1)} s`));
  const [pa, pb] = picks;
  const opts = { symbolicator: sym };
  const selfD = profileDiff([selfMsPerFrame(pa.profile, pa.frames, opts)], [selfMsPerFrame(pb.profile, pb.frames, opts)]);
  const incD = profileDiff([inclusiveMsPerFrame(pa.profile, pa.frames, opts)], [inclusiveMsPerFrame(pb.profile, pb.frames, opts)]);
  const incByKey = new Map(incD.map((r) => [r.key, r]));
  const side = (n: string, p: PickedProfile): string => `# ${n}: ${p.frames} frames, ${p.fps.toFixed(1)} fps, ${p.busyMsPerSec.toFixed(0)} busy ms/s, ${p.spanSec.toFixed(1)} s`;
  console.log(`# ms per frame, B - A (A=${files[0]}, B=${files[1]}); ${sym?.hasMaps ? 'symbolicated' : 'names minified (no maps)'}`);
  console.log(side('A', pa)); console.log(side('B', pb));
  console.log('## by INCLUSIVE delta'); console.log('delta_ms   A_ms    B_ms   function');
  for (const r of incD.filter((x) => Math.abs(x.delta) >= minMs).slice(0, top)) console.log(`${f2(r.delta).padStart(8)} ${r.a.toFixed(3).padStart(7)} ${r.b.toFixed(3).padStart(7)}   ${r.key}`);
  console.log('## by SELF delta'); console.log('delta_ms   A_ms    B_ms   incl_delta  function');
  for (const r of selfD.filter((x) => Math.abs(x.delta) >= minMs).slice(0, top)) console.log(`${f2(r.delta).padStart(8)} ${r.a.toFixed(3).padStart(7)} ${r.b.toFixed(3).padStart(7)}   ${f2(incByKey.get(r.key)?.delta ?? 0).padStart(8)}   ${r.key}`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
