/**
 * Crowd-scene probe for acgl2: where the draw calls and the executor records of the crowd go, and what the executor's opt-in switches
 * (coalesce, multidraw) and the creature feed cost, all measured inside ONE page session so the arms are directly comparable.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-crowd-probe.ts --scenario crowd-ml-n40-day --label probe-crowd [--runs-dir runs-acgl2] [--reps 10] [--chunk 60] [--warm 20] [--count-frames 20]
 *
 * Part 1 (untimed): per arm, GL draw calls per frame (the context's draw functions are wrapped, so three's calls and acgl2's are counted the same way),
 * and for acgl2 every Executor.execute call: records, how many are dynamic parts (part row < world.dynCap: creatures, players, items), the draw calls the
 * executor issued, and what coalesce / multidraw would make of the same list (runs by the executor's own rules).
 * Part 2 (timed): the arms interleaved in Williams-square order, CPU and CPU+GPU-sync per frame (the same chunk task as acgl2-ab-uncapped).
 * Output: <runs-dir>/<label>/crowd-probe.json and a summary on stdout.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { armOrder, balancedReps, chunkTaskJs, mean } from './lib/acgl2-ab-lib.ts';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

interface ProbeArm { name: string; base: 'three' | 'acgl2'; coalesce: boolean; multidraw: boolean; skipCreature: boolean; /** the ab-lib arm the timed chunk runs (null = not timed) */ timed: string | null }
const PROBE_ARMS: readonly ProbeArm[] = [
  { name: 'three', base: 'three', coalesce: false, multidraw: false, skipCreature: false, timed: 'three' },
  { name: 'acgl2', base: 'acgl2', coalesce: false, multidraw: false, skipCreature: false, timed: 'acgl2-noexec' },
  { name: 'acgl2-skipcreature', base: 'acgl2', coalesce: false, multidraw: false, skipCreature: true, timed: 'acgl2-noexec' },
  { name: 'acgl2-coalesce', base: 'acgl2', coalesce: true, multidraw: false, skipCreature: false, timed: null },
  { name: 'acgl2-multidraw', base: 'acgl2', coalesce: false, multidraw: true, skipCreature: false, timed: null },
  { name: 'acgl2-exec', base: 'acgl2', coalesce: true, multidraw: true, skipCreature: false, timed: 'acgl2-exec' },
];

/** Page task: set the arm's switches (executor options, creature feed), settle, return what was set. */
function setupJs(a: ProbeArm): string {
  return `(() => {
  const ac = window.__ac, inst = ac.acgl2 && ac.acgl2.debugInstance ? ac.acgl2.debugInstance() : null;
  if (!inst) return { ok: false, why: 'no acgl2 instance (not a debug build, or acgl2 never attached)' };
  inst.setExecutorOptions({ coalesce: ${a.coalesce}, multidraw: ${a.multidraw} });
  const fail = inst.finishPrograms();
  ac.acgl2.knobs.objects.skipCreature = ${a.skipCreature};
  return { ok: !fail, why: fail || null, options: JSON.parse(JSON.stringify(inst.executor.options)), multiExt: !!inst.caps.multiDraw, dynCap: inst.world ? inst.world.dynCap : -1 };
})()`;
}

/** Page task: run `frames` frames of `base` with the GL draw functions and Executor.execute wrapped; return per-frame means. */
function countJs(base: 'three' | 'acgl2', frames: number): string {
  return `(() => {
  const T = window.__twin, ac = window.__ac, dbg = window.acDebug;
  const sm = ac.sceneManager, gl = sm.renderer.getContext();
  const inst = ac.acgl2 && ac.acgl2.debugInstance ? ac.acgl2.debugInstance() : null;
  const realRaf = window.requestAnimationFrame;
  dbg.setAcgl2(${base === 'acgl2'});
  const names = ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced', 'drawRangeElements'];
  const glc = {}; const orig = {};
  for (const n of names) { glc[n] = 0; orig[n] = gl[n]; gl[n] = function () { glc[n]++; return orig[n].apply(this, arguments); }; }
  const mdExt = inst && inst.caps ? inst.caps.multiDraw : null;
  let mdOrig = null; let mdCalls = 0, mdSubdraws = 0;
  if (mdExt && mdExt.multiDrawElementsWEBGL) { mdOrig = mdExt.multiDrawElementsWEBGL; mdExt.multiDrawElementsWEBGL = function () { mdCalls++; mdSubdraws += arguments[6] | 0; return mdOrig.apply(this, arguments); }; }
  const ex = inst ? inst.executor : null; const exOrig = ex ? ex.execute : null;
  const per = {}; // by list kind
  const bump = (kind, k, v) => { const o = per[kind] || (per[kind] = {}); o[k] = (o[k] || 0) + v; };
  const dynPl = {};
  if (ex) ex.execute = function (list, count, ctx, first) {
    const f = first | 0;
    const w = inst.world, dc = w ? w.dynCap : 0;
    const kind = w && list === w.opaqueList ? 'opaque' : w && list === w.alphaList ? 'alpha' : 'other';
    const sum = exOrig.call(this, list, count, ctx, first);
    bump(kind, 'calls', 1); bump(kind, 'records', sum.records); bump(kind, 'drawCalls', sum.drawCalls); bump(kind, 'coalescedRuns', sum.coalescedRuns); bump(kind, 'multiRuns', sum.multiRuns);
    if (sum.multiFallback) bump(kind, 'multiFallback', 1);
    // what each switch would make of this list (the executor's own run rules), for all records and for the dynamic-part subsequence
    let dyn = 0, multiAll = 0, coAll = 0, multiDyn = 0, coDyn = 0, prevKey = '', prevAll = null, prevDynKey = '', prevDyn = null;
    const keys = new Set(), dynKeys = new Set();
    const runCap = 64;
    let runLenAll = 0, runLenDyn = 0;
    for (let i = f; i < count; i++) {
      const o = i * 6, pl = list[o], bk = list[o + 1], part = list[o + 2], sf = list[o + 3], fi = list[o + 4], ct = list[o + 5];
      const key = pl + ':' + bk + ':' + sf;
      keys.add(key);
      if (key !== prevKey || runLenAll >= runCap) { multiAll++; prevKey = key; runLenAll = 1; } else runLenAll++;
      if (!(prevAll && prevAll.key === key && prevAll.fi === fi && prevAll.ct === ct && prevAll.part + 1 === part)) coAll++;
      prevAll = { key, fi, ct, part };
      if (part < dc) {
        dyn++; dynKeys.add(key); dynPl[pl] = (dynPl[pl] || 0) + 1;
        if (key !== prevDynKey || runLenDyn >= runCap) { multiDyn++; prevDynKey = key; runLenDyn = 1; } else runLenDyn++;
        if (!(prevDyn && prevDyn.key === key && prevDyn.fi === fi && prevDyn.ct === ct && prevDyn.part + 1 === part)) coDyn++;
        prevDyn = { key, fi, ct, part };
      }
    }
    bump(kind, 'dynRecords', dyn); bump(kind, 'distinctKeysAll', keys.size); bump(kind, 'distinctKeysDyn', dynKeys.size);
    bump(kind, 'wouldMultiRunsAll', multiAll); bump(kind, 'wouldCoalesceRunsAll', coAll); bump(kind, 'wouldMultiRunsDynSubseq', multiDyn); bump(kind, 'wouldCoalesceRunsDynSubseq', coDyn);
    return sum;
  };
  const out = { ok: true, base: ${JSON.stringify(base)}, frames: ${frames}, gl: glc, multiDrawExt: { calls: 0, subdraws: 0 }, perList: per, dynPipelineRecords: dynPl, acgl2Stats: null, listStats: null, worldStats: null, threeInfo: null };
  try {
    const one = () => { window.requestAnimationFrame = () => 0; try { T.loop(0); } finally { window.requestAnimationFrame = realRaf; } };
    for (let i = 0; i < 15; i++) one();
    for (const n of names) glc[n] = 0; for (const k of Object.keys(per)) delete per[k]; for (const k of Object.keys(dynPl)) delete dynPl[k]; mdCalls = 0; mdSubdraws = 0;
    for (let i = 0; i < ${frames}; i++) one();
    out.multiDrawExt = { calls: mdCalls, subdraws: mdSubdraws };
    out.acgl2Stats = ac.acgl2 && ac.acgl2.stats ? JSON.parse(JSON.stringify(ac.acgl2.stats)) : null;
    out.listStats = inst && inst.listStats ? JSON.parse(JSON.stringify(inst.listStats)) : null;
    out.worldStats = inst && inst.world ? JSON.parse(JSON.stringify(inst.world.stats)) : null;
    const ri = sm.renderer.info; out.threeInfo = { calls: ri.render.calls, triangles: ri.render.triangles };
  } finally {
    for (const n of names) gl[n] = orig[n];
    if (mdOrig) mdExt.multiDrawElementsWEBGL = mdOrig;
    if (ex) ex.execute = exOrig;
    window.requestAnimationFrame = realRaf;
  }
  const div = (o) => { const r = {}; for (const k of Object.keys(o)) r[k] = typeof o[k] === 'number' ? Math.round(o[k] / ${frames} * 100) / 100 : o[k]; return r; };
  const pf = {}; for (const k of Object.keys(per)) pf[k] = div(per[k]);
  out.perFrame = { gl: div(glc), perList: pf, dynPipelineRecords: div(dynPl), multiDrawExt: div(out.multiDrawExt), glDrawTotal: Math.round((names.reduce((s, n) => s + glc[n], 0) + mdCalls) / ${frames} * 100) / 100 };
  return out;
})()`;
}

async function main(): Promise<number> {
  const scenarioName = arg('scenario', 'crowd-ml-n40-day');
  const label = arg('label', `probe-${scenarioName}`);
  const runsDir = resolve(arg('runs-dir', 'runs-acgl2'));
  const chunk = Number(arg('chunk', '60')), warm = Number(arg('warm', '20')), reps = balancedReps(Number(arg('reps', '12')), PROBE_ARMS.filter((a) => a.timed !== null).length);
  const countFrames = Number(arg('count-frames', '20'));
  const log = (s: string): void => { console.error(s); };
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  const scenario = deps.loadScenario(scenarioName);
  return deps.runLive(async () => {
    let session: Awaited<ReturnType<typeof deps.openSession>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const page = session.page;
      const went = await deps.goto(page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[probe] ${scenarioName}: ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[probe] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) { log('[probe] game loop not found'); return 3; }
      if ((await prebuildAcgl2(page, log)) !== 'built') { log('[probe] acgl2 not built'); return 3; }
      const result: Record<string, unknown> = { scenario: scenarioName, preset: scenario.preset, at: new Date().toISOString(), counts: {}, setups: {}, timing: {} };
      // Part 1: counts (untimed).
      for (const a of PROBE_ARMS) {
        const s = await page.evaluate(setupJs(a)) as { ok: boolean; why?: string };
        (result.setups as Record<string, unknown>)[a.name] = s;
        if (!s.ok) { log(`[probe] setup ${a.name}: ${s.why}`); return 3; }
        await page.waitForTimeout(500);
        const c = await page.evaluate(countJs(a.base, countFrames)) as { ok: boolean; perFrame: unknown };
        (result.counts as Record<string, unknown>)[a.name] = c.perFrame;
        log(`[probe] counts ${a.name}: ${JSON.stringify(c.perFrame)}`);
      }
      // Part 2: timing, interleaved.
      const rec: Array<{ rep: number; arm: string; cpu: number[]; total: number[]; acc: { n: number; cullMs: number; submitMs: number } }> = [];
      const TIMED = PROBE_ARMS.filter((a) => a.timed !== null);
      const byName = new Map(TIMED.map((a) => [a.name, a]));
      for (let rep = 0; rep < reps; rep++) {
        for (const name of armOrder(rep, TIMED.map((a) => a.name))) {
          const a = byName.get(name)!;
          const s = await page.evaluate(setupJs(a)) as { ok: boolean; why?: string };
          if (!s.ok) { log(`[probe] setup ${name}: ${s.why}`); return 3; }
          const r = await page.evaluate(chunkTaskJs(a.timed as string, warm, chunk)) as { ok: boolean; why?: string; cpu: number[]; total: number[]; enabledSeen: boolean | null; acc: { n: number; cullMs: number; submitMs: number } };
          if (!r.ok) { log(`[probe] ${r.why ?? 'chunk failed'}`); return 3; }
          if (a.base === 'acgl2' && r.enabledSeen !== true) { log(`[probe] arm ${name}: acgl2 switched itself off`); return 3; }
          rec.push({ rep, arm: name, cpu: r.cpu, total: r.total, acc: r.acc });
          log(`[probe] rep ${rep} ${name}: cpu ${mean(r.cpu).toFixed(2)} total ${mean(r.total).toFixed(2)}`);
          await page.waitForTimeout(200);
        }
      }
      const summary: Record<string, { cpu: number; total: number; cullMs: number; submitMs: number }> = {};
      for (const a of TIMED) {
        const mine = rec.filter((x) => x.arm === a.name);
        const n = mine.reduce((s, x) => s + x.acc.n, 0);
        summary[a.name] = { cpu: mean(mine.map((x) => mean(x.cpu))), total: mean(mine.map((x) => mean(x.total))), cullMs: n ? mine.reduce((s, x) => s + x.acc.cullMs, 0) / n : 0, submitMs: n ? mine.reduce((s, x) => s + x.acc.submitMs, 0) / n : 0 };
      }
      // paired deltas against acgl2 (per rep chunk means)
      const paired: Record<string, { cpuDelta: number; totalDelta: number }> = {};
      for (const a of TIMED) {
        if (a.name === 'acgl2') continue;
        const d = (f: 'cpu' | 'total'): number => mean(Array.from({ length: reps }, (_, rep) => {
          const x = rec.find((q) => q.rep === rep && q.arm === a.name)!, y = rec.find((q) => q.rep === rep && q.arm === 'acgl2')!;
          return mean(x[f]) - mean(y[f]);
        }));
        paired[a.name] = { cpuDelta: d('cpu'), totalDelta: d('total') };
      }
      result.timing = { reps, chunk, warm, summary, pairedVsAcgl2: paired };
      const dir = join(runsDir, label);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'crowd-probe.json'), JSON.stringify({ ...result, chunks: rec }, null, 1) + '\n');
      console.log(JSON.stringify(result, null, 1));
      return 0;
    } finally {
      try { if (session) await session.page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined); } finally {
        try { await session?.close(); } finally { await deps.closeOwnPages(); }
      }
    }
  });
}

void main().catch((e: unknown) => { console.error(`[probe] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
  const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
  await exitAfterClosingOwnPages(code);
});
