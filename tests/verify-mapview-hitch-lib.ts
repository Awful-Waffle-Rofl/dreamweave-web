/**
 * The Map View hitch probe (tools/mapview-hitch.ts, tools/lib/mapview-hitch-lib.ts), without a browser.
 *
 * The CPU profile is a REAL V8 profile: a small bundle (esbuild, with a source map, whitespace and syntax minified so V8 reports the columns it really
 * reports) is run under node's own inspector Profiler, so the call frames, sample times and tree have the shape CDP's Profiler.stop returns. The files in
 * that bundle sit at the paths the real build has (packages/renderer/src/models/DegradeLod.ts, node_modules/three/src/renderers/webgl/WebGLProgram.js), so
 * the key normalization and the cause table are exercised on what they will see. The rAF arrays are plain numbers (the page clock has no toolchain to
 * generate them); the page-side recorder script is run in a vm against stubs of the few browser objects it touches.
 *
 * Mutations this file was proved against (see the PR): window filter in attributeWindows, three.js path rewrite in normalizeKey, the gap threshold
 * in freezeSummary, the program-list diff in the recorder, the hold script, the sequencing in runProbe.
 */
import { Session } from 'node:inspector';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInThisContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ALL_CAUSES, FREEZE_MIN_MS, HOLD_VARIANTS, MAPVIEW_CAUSES, MAP_MODE_OFF_JS, NOW_JS, READ_MAPVIEW_STATE_JS, READ_RECORDER_JS, RELEASE_HOLD_JS, TOGGLE_MAP_MODE_JS,
  UNINSTALL_RECORDER_JS, areaOfKey, attributeWindows, bundledScriptUrls, callFrameKey, causeRows, compareCaptures, fetchScriptMaps, formatCapture, formatComparison,
  freezeSummary, frameStats, holdJs, installRecorderJs, mergeWindows, normalizeKey, resultFileName, symbolicatorFor, topRows, utcStamp,
  type CdpProfile, type RafFrame,
} from '../tools/lib/mapview-hitch-lib.ts';
import { CAUSES } from '../tools/lib/hitch-causes-table.ts';
import { mapProfileSamples } from '../tools/lib/perf-measure-lib.ts';
import { parseArgs, runProbe, writeOutputs, type MapviewOptions, type ProbeDeps } from '../tools/mapview-hitch.ts';
import { FRAME_PHASES } from '../packages/renderer/src/telemetry/MainThreadCost.ts';
import type { PerfScenario } from '../tools/lib/perf-scenario.ts';

// ---------------------------------------------------------------------------------------------------------------------
// A real profile of a real (source-mapped) bundle
// ---------------------------------------------------------------------------------------------------------------------

const SCRIPT_URL = 'http://127.0.0.1:3217/assets/mv-test.js';
const SPIN_A_MS = 90;   // updateParts (src/models/DegradeLod.ts)
const SPIN_B_MS = 140;  // WebGLProgram (deps/three/.../WebGLProgram.js)

let dir = '';
let mapText = '';
let profile: CdpProfile;

const post = (s: Session, m: string, p?: object): Promise<any> => new Promise((res, rej) => s.post(m, p ?? {}, (e, r) => (e ? rej(e) : res(r))));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mapview-hitch-test-'));
  const put = (rel: string, text: string): void => { mkdirSync(join(dir, rel, '..'), { recursive: true }); writeFileSync(join(dir, rel), text); };
  put('packages/renderer/src/models/DegradeLod.ts', 'export function updateParts(ms: number): void {\n  const end = performance.now() + ms;\n  while (performance.now() < end) { /* spin */ }\n}\n');
  put('node_modules/three/src/renderers/webgl/WebGLProgram.js', 'export function WebGLProgram(ms) {\n  const end = performance.now() + ms;\n  while (performance.now() < end) { /* spin */ }\n}\n');
  put('packages/renderer/src/world/Recur.ts', 'export function recur(n: number, ms: number): void {\n  if (n > 0) recur(n - 1, ms);\n  else { const end = performance.now() + ms; while (performance.now() < end) { /* spin */ } }\n}\n');
  put('entry.js', [
    "import { updateParts } from './packages/renderer/src/models/DegradeLod.ts';",
    "import { WebGLProgram } from './node_modules/three/src/renderers/webgl/WebGLProgram.js';",
    "import { recur } from './packages/renderer/src/world/Recur.ts';",
    'globalThis.mvRun = (a, b) => { updateParts(a); WebGLProgram(b); recur(5, 40); };',
  ].join('\n'));
  const built = buildSync({ entryPoints: [join(dir, 'entry.js')], bundle: true, minifyWhitespace: true, minifySyntax: true, sourcemap: 'external', format: 'iife', write: false, outfile: join(dir, 'out', 'mv-test.js'), absWorkingDir: dir });
  const code = built.outputFiles.find((f) => f.path.endsWith('.js'))!.text;
  mapText = built.outputFiles.find((f) => f.path.endsWith('.map'))!.text;
  const s = new Session(); s.connect();
  await post(s, 'Profiler.enable'); await post(s, 'Profiler.setSamplingInterval', { interval: 100 }); await post(s, 'Profiler.start');
  runInThisContext(code, { filename: SCRIPT_URL });
  (globalThis as unknown as { mvRun: (a: number, b: number) => void }).mvRun(SPIN_A_MS, SPIN_B_MS);
  profile = (await post(s, 'Profiler.stop')).profile as CdpProfile;
  s.disconnect();
});
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

const clock0 = { mapping: 'navstart' as const, offsetMs: 0, endTimeInBracket: true };
const keyOfFrame = (sym: ReturnType<typeof symbolicatorFor> | null) => (f: Parameters<typeof callFrameKey>[0]) => callFrameKey(f, sym);

async function symOf(): Promise<ReturnType<typeof symbolicatorFor>> {
  const got = await fetchScriptMaps(bundledScriptUrls(profile), async (u) => (u === `${SCRIPT_URL}.map` ? mapText : null));
  return symbolicatorFor(got.maps);
}

/** The page-time window of the samples inside `fn` (its own and its callees': the spin's time is mostly in performance.now, a native callee). Names are not minified in this bundle: only whitespace and syntax are. */
function windowOf(fn: string): { start: number; end: number } {
  const { times } = mapProfileSamples(profile, clock0);
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const ids = new Set<number>();
  const add = (id: number): void => { ids.add(id); for (const c of byId.get(id)!.children ?? []) add(c); };
  for (const n of profile.nodes) if (n.callFrame.functionName === fn) add(n.id);
  const ts = profile.samples.map((id, i) => (ids.has(id) ? times[i] : NaN)).filter((t) => Number.isFinite(t));
  expect(ts.length, `the profile has samples in ${fn}`).toBeGreaterThan(20);
  return { start: Math.min(...ts), end: Math.max(...ts) };
}

describe('the real profile fixture', () => {
  it('is a non-trivial V8 profile of the bundle', () => {
    expect(profile.samples.length).toBeGreaterThan(500);
    expect(profile.nodes.some((n) => n.callFrame.functionName === 'updateParts' && n.callFrame.url === SCRIPT_URL)).toBe(true);
    expect(profile.nodes.some((n) => n.callFrame.functionName === 'WebGLProgram')).toBe(true);
  });
  it('lists the bundled script URLs (the map fetch list), query dropped', () => {
    expect(bundledScriptUrls(profile)).toEqual([SCRIPT_URL]);
    expect(bundledScriptUrls({ nodes: [{ id: 1, callFrame: { functionName: 'a', url: 'http://h/assets/x.js?v=3', lineNumber: 1 } }] })).toEqual(['http://h/assets/x.js']);
  });
});

describe('source maps', () => {
  it('fetches <script>.map, rejects an HTML answer (the static server falls back to index.html for a missing path)', async () => {
    const asked: string[] = [];
    const got = await fetchScriptMaps([SCRIPT_URL, 'http://127.0.0.1:3217/assets/none.js', 'http://127.0.0.1:3217/assets/bad.js'], async (u) => {
      asked.push(u);
      if (u === `${SCRIPT_URL}.map`) return mapText;
      if (u.endsWith('none.js.map')) return '<!doctype html><html></html>';
      if (u.endsWith('bad.js.map')) return '{"error":"not a source map"}';
      return null;
    });
    expect(asked).toEqual([`${SCRIPT_URL}.map`, 'http://127.0.0.1:3217/assets/none.js.map', 'http://127.0.0.1:3217/assets/bad.js.map']);
    expect([...got.maps.keys()]).toEqual([SCRIPT_URL]);
    expect(got.missing).toEqual(['http://127.0.0.1:3217/assets/none.js', 'http://127.0.0.1:3217/assets/bad.js']);
  });
  it('symbolicates the real profile frames to the build paths, normalized into the cause-table shape', async () => {
    const sym = await symOf();
    const keys = profile.nodes.map((n) => callFrameKey(n.callFrame, sym));
    expect(keys.some((k) => /^updateParts src\/models\/DegradeLod\.ts:\d+$/.test(k))).toBe(true);
    expect(keys.some((k) => /^WebGLProgram deps\/three\/src\/renderers\/webgl\/WebGLProgram\.js:\d+$/.test(k))).toBe(true);
  });
  it('without maps a bundled frame keeps its script basename (never a made-up source path)', () => {
    const n = profile.nodes.find((x) => x.callFrame.functionName === 'updateParts')!;
    expect(callFrameKey(n.callFrame, null)).toMatch(/^updateParts mv-test\.js:\d+$/);
  });
});

describe('normalizeKey / callFrameKey / areaOfKey', () => {
  it('rewrites build paths into the hitch-probe label shape', () => {
    expect(normalizeKey('updateParts packages/renderer/src/models/DegradeLod.ts:826')).toBe('updateParts src/models/DegradeLod.ts:826');
    expect(normalizeKey('renderScene node_modules/three/src/renderers/WebGLRenderer.js:1900')).toBe('renderScene deps/three/src/renderers/WebGLRenderer.js:1900');
    expect(normalizeKey('f node_modules/.vite/deps/three.js:12')).toBe('f deps/three.js:12');
    expect(normalizeKey('(program) :0')).toBe('(program) :0');
  });
  it('a dev-server frame becomes the hitch-probe label', () => {
    expect(callFrameKey({ functionName: 'streamAround', url: 'http://localhost:3215/src/world/LandblockObjectStreamer.ts?t=1', lineNumber: 119 }, null)).toBe('streamAround src/world/LandblockObjectStreamer.ts:120');
    expect(callFrameKey({ functionName: '', url: '', lineNumber: -1 }, null)).toBe('(anon) :0');
  });
  it('areas', () => {
    expect(areaOfKey('renderScene deps/three/src/renderers/WebGLRenderer.js:9')).toBe('three.js');
    expect(areaOfKey('updateParts src/models/DegradeLod.ts:826')).toBe('game: models');
    expect(areaOfKey('main src/main.ts:1')).toBe('game: (root)');
    expect(areaOfKey('(program) :0')).toBe('browser (program)');
    expect(areaOfKey('(garbage collector) :0')).toBe('gc');
  });
});

describe('attribution over windows of a real profile', () => {
  it('inside the updateParts window the time is updateParts and nothing from WebGLProgram; the cause table names the degrade LOD row', async () => {
    const sym = await symOf();
    const { times } = mapProfileSamples(profile, clock0);
    const w = windowOf('updateParts');
    const a = attributeWindows(profile, times, [w], keyOfFrame(sym));
    // The spin's time is mostly inside performance.now, a native callee V8 lists as its own node (`now :0`): self shows it, inclusive shows who called it.
    const incl = topRows(a.incl, 30);
    const up = incl.find((r) => /^updateParts src\/models\/DegradeLod\.ts:\d+$/.test(r.fn));
    expect(up, 'updateParts is in the inclusive list').toBeDefined();
    expect(up!.ms).toBeGreaterThan(SPIN_A_MS * 0.5);
    expect(up!.ms).toBeLessThan(SPIN_A_MS * 2);
    expect(incl.some((r) => /WebGLProgram/.test(r.fn))).toBe(false);
    expect(topRows(a.self, 3)[0].fn).toBe('now :0');
    expect(a.byArea.get('game: models') ?? 0).toBeGreaterThan(SPIN_A_MS * 0.5); // the native callee counts toward the script frame above it
    const causes = causeRows(a.incl);
    expect(causes.map((c) => c.name)).toContain('degrade LOD (DegradeLod.updateParts)');
    expect(causes.map((c) => c.name)).not.toContain('three.js shader program lookup, build and link (WebGLProgram / WebGLPrograms / getProgram)');
  });
  it('inside the WebGLProgram window it is the shader-program cause, not the degrade row', async () => {
    const sym = await symOf();
    const { times } = mapProfileSamples(profile, clock0);
    const a = attributeWindows(profile, times, [windowOf('WebGLProgram')], keyOfFrame(sym));
    const names = causeRows(a.incl).map((c) => c.name);
    expect(names).toContain('three.js shader program lookup, build and link (WebGLProgram / WebGLPrograms / getProgram)');
    expect(names).not.toContain('degrade LOD (DegradeLod.updateParts)');
    expect(topRows(a.incl, 30).find((r) => /^WebGLProgram deps\/three\//.test(r.fn))!.ms).toBeGreaterThan(SPIN_B_MS * 0.5);
    expect(a.byArea.get('three.js') ?? 0).toBeGreaterThan(SPIN_B_MS * 0.5);
  });
  it('a recursive function is counted once per sample, not once per frame of its recursion', async () => {
    const sym = await symOf();
    const { times } = mapProfileSamples(profile, clock0);
    const a = attributeWindows(profile, times, [windowOf('recur')], keyOfFrame(sym));
    const r = topRows(a.incl, 40).find((x) => /^recur src\/world\/Recur\.ts:\d+$/.test(x.fn))!;
    expect(r, 'recur is in the inclusive list').toBeDefined();
    expect(r.ms).toBeGreaterThan(40 * 0.5);
    expect(r.ms).toBeLessThanOrEqual(Math.round(a.totalMs));
  });
  it('two windows sum; a window with no samples attributes nothing', async () => {
    const sym = await symOf();
    const { times } = mapProfileSamples(profile, clock0);
    const wa = windowOf('updateParts'), wb = windowOf('WebGLProgram');
    const both = attributeWindows(profile, times, mergeWindows([wb, wa]), keyOfFrame(sym));
    const one = attributeWindows(profile, times, [wa], keyOfFrame(sym));
    expect(both.totalMs).toBeGreaterThan(one.totalMs + SPIN_B_MS * 0.5);
    const none = attributeWindows(profile, times, [{ start: -1e9, end: -1e9 + 1 }], keyOfFrame(sym));
    expect(none.totalMs).toBe(0);
    expect(none.incl.size).toBe(0);
  });
  it('the cause table is the hitch-causes table plus the map-view suspects, and every hitch-causes row is still in it', () => {
    expect(ALL_CAUSES.length).toBe(CAUSES.length + MAPVIEW_CAUSES.length);
    expect(CAUSES.length).toBeGreaterThan(20);
    expect(CAUSES.map(([n]) => n)).toContain('degrade LOD (DegradeLod.updateParts)');
  });
});

describe('freezeSummary / frameStats / mergeWindows', () => {
  // A cold window: 60 fps, one 4300 ms freeze, then a 33 ms settled cadence.
  const frames: RafFrame[] = [];
  let t = 1000;
  for (let i = 0; i < 90; i++) { t += 16.7; frames.push({ t, d: 16.7 }); }
  t += 4300; frames.push({ t, d: 4300 });
  t += 130; frames.push({ t, d: 130 });
  for (let i = 0; i < 60; i++) { t += 33.3; frames.push({ t, d: 33.3 }); }
  it('finds the longest gap, the gap count and the totals over the threshold', () => {
    const f = freezeSummary(frames, 900, t + 1);
    expect(f.longestMs).toBe(4300);
    expect(f.gaps.map((g) => g.durMs)).toEqual([4300, 130]);
    expect(f.totalMsInGaps).toBe(4430);
    expect(f.excessOverMinMs).toBe(4230);
    expect(f.frames).toBe(frames.length);
    expect(f.minMs).toBe(FREEZE_MIN_MS);
  });
  it('honours the threshold and the window', () => {
    expect(freezeSummary(frames, 900, t + 1, 200).gaps.map((g) => g.durMs)).toEqual([4300]);
    expect(freezeSummary(frames, 900, 1000 + 16.7 * 90 + 100).gaps).toEqual([]); // the window ends before the freeze's rAF
    expect(freezeSummary([], 0, 1).longestMs).toBe(0);
  });
  it('cadence stats by window', () => {
    const s = frameStats(frames, 900, 1000 + 16.7 * 90 + 1);
    expect(s.n).toBe(90);
    expect(s.medianMs).toBe(16.7);
    expect(frameStats(frames, t - 33.3 * 60 - 1, t + 1).medianMs).toBe(33.3);
  });
  it('merges overlapping and touching windows only', () => {
    expect(mergeWindows([{ start: 5, end: 8 }, { start: 0, end: 5 }, { start: 10, end: 12 }])).toEqual([{ start: 0, end: 8 }, { start: 10, end: 12 }]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The page-side recorder, run against stubs of the browser objects it touches
// ---------------------------------------------------------------------------------------------------------------------

interface Stub {
  window: Record<string, any>; document: { addEventListener(t: string, f: (e: any) => void, c?: boolean): void }; listeners: Array<(e: any) => void>;
  observers: Array<{ type: string; cb: (l: { getEntries(): any[] }) => void }>; rafQueue: Array<(t: number) => void>; tick(t: number): void;
  programs: Array<{ id: number; name: string; cacheKey: string }>; info: any; fp: any; run(js: string): unknown;
}

function makeStub(opts: { phases?: boolean } = {}): Stub {
  const listeners: Stub['listeners'] = []; const observers: Stub['observers'] = []; const rafQueue: Stub['rafQueue'] = [];
  const programs: Stub['programs'] = [];
  const info = { programs, memory: { textures: 10, geometries: 20 }, render: { calls: 5, triangles: 50 } };
  const fp = { enabled: true, frames: 0, frameMs: new Float64Array(FRAME_PHASES.length), begin() { fp.frames++; } };
  const window: Record<string, any> = { __ac: { framePhases: opts.phases === false ? undefined : fp, sceneManager: { renderer: { info } } } };
  class PO { constructor(cb: any) { this.cb = cb; } cb: any; observe(o: { type: string }): void { observers.push({ type: o.type, cb: this.cb }); } }
  const document = { addEventListener: (_t: string, f: (e: any) => void) => { listeners.push(f); } };
  const stub: Stub = {
    window, document, listeners, observers, rafQueue, programs, info, fp,
    tick: (t) => { const q = rafQueue.splice(0); for (const f of q) f(t); },
    run: (js) => new Function('window', 'document', 'PerformanceObserver', 'requestAnimationFrame', 'performance', `return ${js}`)(window, document, PO, (f: (t: number) => void) => { rafQueue.push(f); return rafQueue.length; }, performance),
  };
  return stub;
}

describe('the page-side recorder', () => {
  it('records rAF intervals, the program list growth with names, memory per rAF, keys and the phase split of the frame that ended', () => {
    const s = makeStub();
    expect(s.run(installRecorderJs(FRAME_PHASES.length))).toBe('installed');
    expect(s.run(installRecorderJs(FRAME_PHASES.length))).toBe('already');
    s.tick(100); s.tick(116.7);
    s.programs.push({ id: 7, name: 'meshlambert', cacheKey: 'k7' }, { id: 8, name: 'meshbasic', cacheKey: 'x'.repeat(500) });
    s.info.memory.textures = 14;
    s.fp.frameMs[FRAME_PHASES.indexOf('render')] = 4200; s.fp.frameMs[0] = 1.5;
    s.fp.begin(); s.fp.begin();
    s.tick(4416.7);
    s.programs.push({ id: 9, name: 'points', cacheKey: 'k9' });
    s.tick(4433.4);
    const m = s.window.__mv;
    expect(m.frames.map((f: RafFrame) => Math.round(f.d * 10) / 10)).toEqual([16.7, 4300, 16.7]);
    expect(m.programLog.map((r: any) => [r.total, r.add.map((a: any) => a.name)])).toEqual([[0, []], [2, ['meshlambert', 'meshbasic']], [3, ['points']]]); // each program is named once, on the frame it appeared
    expect(m.programLog[1].add[1].key.length).toBeLessThan(420);
    expect(m.mem.map((r: number[]) => r[1])).toEqual([10, 10, 14, 14]);
    expect(m.phaseRows).toHaveLength(1);
    expect(m.phaseRows[0].ms[FRAME_PHASES.indexOf('render')]).toBe(4200);
    s.listeners[0]({ code: 'NumpadEnter', key: 'Enter', isTrusted: true, timeStamp: 1 });
    expect(m.keys[0]).toMatchObject({ code: 'NumpadEnter', trusted: true });
    expect(s.observers.map((o) => o.type).sort()).toEqual(['long-animation-frame', 'longtask']);
    s.observers.find((o) => o.type === 'longtask')!.cb({ getEntries: () => [{ startTime: 5, duration: 4300 }] });
    expect(m.lt).toEqual([{ start: 5, dur: 4300 }]);
    const read = s.run(READ_RECORDER_JS) as Record<string, unknown>;
    expect(Object.keys(read).sort()).toEqual(['frames', 'keys', 'loaf', 'lt', 'mem', 'notes', 'phaseRows', 'programLog']);
  });
  it('uninstall puts frameStep back, ends the rAF loop and removes the recorder', () => {
    const s = makeStub();
    const orig = s.fp.begin;
    s.run(installRecorderJs(FRAME_PHASES.length));
    expect(s.fp.begin).not.toBe(orig);
    expect(s.run(UNINSTALL_RECORDER_JS)).toBe(true);
    expect(s.fp.begin).toBe(orig);
    expect(s.window.__mv).toBeUndefined();
    s.tick(10); expect(s.rafQueue.length).toBe(0);
    expect(s.run(READ_RECORDER_JS)).toBeNull();
  });
  it('without framePhases (no ?diag=1) it still records and says so', () => {
    const s = makeStub({ phases: false });
    expect(s.run(installRecorderJs(FRAME_PHASES.length))).toBe('installed');
    expect(s.window.__mv.notes.join(' ')).toMatch(/framePhases unavailable/);
  });
});

describe('the hold knobs', () => {
  function world() {
    class SceneManager { fogSystemDisabled = false; setFogSystemDisabled(d: boolean): void { this.fogSystemDisabled = d; } }
    const sm = new SceneManager(); const degradeLod = { disabled: false };
    const s = makeStub(); s.window.__ac = { sceneManager: sm, degradeLod };
    return { s, sm, degradeLod };
  }
  it('fog: setFogSystemDisabled becomes a no-op, degrade still switches; release restores both', () => {
    const { s, sm, degradeLod } = world();
    s.run(holdJs('fog')); sm.setFogSystemDisabled(true); degradeLod.disabled = true;
    expect(sm.fogSystemDisabled).toBe(false); expect(degradeLod.disabled).toBe(true);
    degradeLod.disabled = false;
    s.run(RELEASE_HOLD_JS); sm.setFogSystemDisabled(true);
    expect(sm.fogSystemDisabled).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(sm, 'setFogSystemDisabled')).toBe(false);
  });
  it('degrade: the switch is pinned off, fog still switches; release restores a plain property', () => {
    const { s, sm, degradeLod } = world();
    s.run(holdJs('degrade')); sm.setFogSystemDisabled(true); degradeLod.disabled = true;
    expect(sm.fogSystemDisabled).toBe(true); expect(degradeLod.disabled).toBe(false);
    s.run(RELEASE_HOLD_JS); degradeLod.disabled = true;
    expect(degradeLod.disabled).toBe(true);
  });
  it('both holds both; none holds nothing', () => {
    const a = world(); a.s.run(holdJs('both')); a.sm.setFogSystemDisabled(true); a.degradeLod.disabled = true;
    expect([a.sm.fogSystemDisabled, a.degradeLod.disabled]).toEqual([false, false]);
    const b = world(); b.s.run(holdJs('none')); b.sm.setFogSystemDisabled(true); b.degradeLod.disabled = true;
    expect([b.sm.fogSystemDisabled, b.degradeLod.disabled]).toEqual([true, true]);
    expect(HOLD_VARIANTS).toEqual(['none', 'fog', 'degrade', 'both']);
  });
});

describe('parseArgs', () => {
  it('defaults', () => {
    const o = parseArgs([]);
    expect(o).toMatchObject({ scenario: 'town-40fps', secs: 20, offSecs: 10, via: 'key', hold: 'none', minMs: 100, profileFiles: true, attended: false });
    expect(o.outDir).toMatch(/perf-lab\/probes$/);
  });
  it('flags, pass-through flags and refusals', () => {
    expect(parseArgs(['--hold', 'fog', '--via', 'action', '--secs', '30', '--label', 'fog-held', '--no-profile-files', '--attach', '--param', 'diag=1', '--gpu']))
      .toMatchObject({ hold: 'fog', via: 'action', secs: 30, label: 'fog-held', profileFiles: false });
    expect(() => parseArgs(['--hold', 'x'])).toThrow(/--hold must be one of/);
    expect(() => parseArgs(['--via', 'mouse'])).toThrow(/--via/);
    expect(() => parseArgs(['--secs', '1'])).toThrow(/--secs/);
    expect(() => parseArgs(['--label', '../x'])).toThrow(/--label/);
    expect(() => parseArgs(['--nope', '1'])).toThrow(/unknown flag/);
    expect(() => parseArgs(['stray'])).toThrow(/unexpected argument/);
  });
  it('names files by UTC stamp', () => {
    const d = new Date('2026-12-06T03:15:09.123Z');
    expect(utcStamp(d)).toBe('20261206T031509Z');
    expect(resultFileName(d)).toBe('mapview-hitch-20261206T031509Z.json');
    expect(resultFileName(d, 'fog-held')).toBe('mapview-hitch-20261206T031509Z-fog-held.json');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// runProbe against a fake page and CDP session
// ---------------------------------------------------------------------------------------------------------------------

const SCENARIO = { name: 'town-40fps' } as unknown as PerfScenario;
const OPTS: MapviewOptions = { ...parseArgs([]), outDir: '', secs: 20, offSecs: 10, preMs: 1500, profileFiles: true };

interface FakeRun { page: ProbeDeps['page']; cdp: ProbeDeps['cdp']; log: string[]; calls: string[]; presses: string[]; evals: string[] }

/** Three recordings of the real profile: the cold one freezes for the whole span the profile covers, the others do not. */
function fakeRun(over: { mapModeAfterCold?: boolean; stateBefore?: unknown; dropKeyOfCapture?: number } = {}): FakeRun {
  const log: string[] = []; const calls: string[] = []; const presses: string[] = []; const evals: string[] = [];
  let now = 5000; let capture = -1; let mapMode = false;
  const spanMs = (profile.endTime - profile.startTime) / 1000;
  const recFor = (i: number) => {
    const end = now; const start = end - (i === 0 ? 20_000 : i === 1 ? 10_000 : 20_000);
    const frames: RafFrame[] = []; let t = start;
    const gapStart = i === 0 ? end - spanMs - 20 : end - 5_000;
    while (t + 16.7 < gapStart) { t += 16.7; frames.push({ t, d: 16.7 }); }
    const gap = i === 0 ? end - 1 - t : 40; // the cold freeze covers the whole span the profile covers and ends inside the window
    t += gap; frames.push({ t, d: gap });
    return {
      frames, phaseRows: [{ t: t + 5, ms: FRAME_PHASES.map((p) => (p === 'render' ? (i === 0 ? 4100 : 3) : 0.2)) }], programLog: i === 0 ? [{ t: t - 10, total: 63, add: [{ id: 1, name: 'meshlambert', key: 'a' }, { id: 2, name: 'meshlambert', key: 'b' }] }] : [],
      mem: [[start + 10, 10, 20, 1, 1], [end - 5, 40, 90, 1, 1]], loaf: [], lt: [{ start: gapStart, dur: spanMs }], keys: i === over.dropKeyOfCapture ? [{ t: start - 30_000, code: 'NumpadEnter', trusted: true }] : [{ t: start + OPTS.preMs, code: 'NumpadEnter', trusted: true }], notes: [],
    };
  };
  const page: ProbeDeps['page'] = {
    evaluate: async (js: string) => {
      evals.push(js === NOW_JS ? 'NOW' : js === READ_RECORDER_JS ? 'READ' : js === READ_MAPVIEW_STATE_JS ? 'STATE' : js === MAP_MODE_OFF_JS ? 'MAP_OFF' : js === UNINSTALL_RECORDER_JS ? 'UNINSTALL' : js === RELEASE_HOLD_JS ? 'RELEASE' : js === TOGGLE_MAP_MODE_JS ? 'TOGGLE' : js.includes('window.__mv = {') ? 'INSTALL' : js.includes('setFogSystemDisabled = () => {}') ? 'HOLD' : 'OTHER');
      if (js === NOW_JS) return now;
      if (js === TOGGLE_MAP_MODE_JS) { mapMode = capture === 0 ? (over.mapModeAfterCold ?? true) : !mapMode; return now; }
      if (js.includes('window.__mv = {')) return 'installed';
      if (js === READ_RECORDER_JS) return recFor(capture);
      if (js === READ_MAPVIEW_STATE_JS) return capture < 0 && over.stateBefore !== undefined ? over.stateBefore : { mapMode, activeElement: 'BODY' };
      return true;
    },
    waitForTimeout: async (ms: number) => { now += ms; },
    keyboard: { press: async (k: string) => { presses.push(k); mapMode = capture === 0 ? (over.mapModeAfterCold ?? true) : !mapMode; } },
  };
  const cdp: ProbeDeps['cdp'] = {
    send: async (m: string) => {
      calls.push(m);
      if (m === 'Profiler.start') capture++;
      if (m === 'Performance.getMetrics') return { metrics: [{ name: 'NavigationStart', value: (profile.endTime / 1000 - now) / 1000 }] };
      if (m === 'Profiler.stop') return { profile };
      return {};
    },
  };
  return { page, cdp, log, calls, presses, evals };
}

const deps = (f: FakeRun): ProbeDeps => ({
  page: f.page, cdp: f.cdp, log: (s) => f.log.push(s), now: () => new Date('2026-12-06T03:00:00Z'), scenario: SCENARIO, pins: { held: true }, pageUrl: 'http://x/?password=...',
  renderer: { gpu: 'ANGLE (NVIDIA)', software: false, canvas: { w: 1568, h: 775 }, dpr: 1 } as unknown as ProbeDeps['renderer'], preflight: null,
  fetchText: async (u) => (u === `${SCRIPT_URL}.map` ? mapText : null),
});

describe('runProbe', () => {
  it('runs cold-on, off, warm-on in order: three key presses, three profiles, state restored, and reports the cold freeze and the cause', async () => {
    const f = fakeRun();
    const out = await runProbe(OPTS, deps(f));
    expect(out.exitCode).toBe(0);
    expect(f.presses).toEqual(['NumpadEnter', 'NumpadEnter', 'NumpadEnter']);
    expect(f.calls.filter((c) => c === 'Profiler.start')).toHaveLength(3);
    expect(f.calls.filter((c) => c === 'Profiler.stop')).toHaveLength(3);
    expect(f.calls.indexOf('Profiler.enable')).toBeLessThan(f.calls.indexOf('Profiler.start'));
    expect(f.evals.slice(-3)).toEqual(['RELEASE', 'MAP_OFF', 'UNINSTALL']);
    expect(f.evals).not.toContain('HOLD');
    const r = out.result!;
    expect(r.captures.map((c) => c.name)).toEqual(['cold-on', 'off', 'warm-on']);
    expect(r.captures.map((c) => c.expectMapMode)).toEqual([true, false, true]);
    expect(r.captures.map((c) => c.mapModeAfter)).toEqual([true, false, true]);
    const cold = r.captures[0], warm = r.captures[2];
    expect(cold.freeze.longestMs).toBeGreaterThan((profile.endTime - profile.startTime) / 1000);
    expect(warm.freeze.longestMs).toBe(40);
    expect(warm.freeze.gaps).toEqual([]);
    expect(cold.programs.created).toBe(2);
    expect(cold.perGap[0].phases?.render).toBe(4100);
    expect(cold.inFreeze.causes.map((c) => c.name)).toEqual(expect.arrayContaining(['degrade LOD (DegradeLod.updateParts)', 'three.js shader program lookup, build and link (WebGLProgram / WebGLPrograms / getProgram)']));
    expect(cold.inFreeze.incl.map((r) => r.fn).join('\n')).toMatch(/updateParts src\/models\/DegradeLod\.ts:\d+/);
    expect(cold.inFreeze.self[0].fn).toBe('now :0');
    expect(r.symbolication).toMatchObject({ source: 'fetched', scripts: 1, mapped: 1, missing: [] });
    expect(compareCaptures(cold, warm).warmLongestMs).toBe(40);
    const text = r.summary.join('\n');
    expect(text).toMatch(/cold-on: key at/);
    expect(text).toMatch(/== cold cold-on vs warm warm-on/);
    expect(formatComparison(cold, warm).join('\n')).toMatch(/shader programs created: cold 2, warm 0/);
    expect(formatCapture(cold, 5).join('\n')).toMatch(/frameStep phases \{.*"render":4100/);
  });
  it('a window whose key press never reached the page has no key time (a stale key from an earlier window is not used)', async () => {
    const out = await runProbe(OPTS, deps(fakeRun({ dropKeyOfCapture: 1 })));
    expect(out.result!.captures.map((c) => c.keyAt === null)).toEqual([false, true, false]);
  });
  it('--hold fog installs the hold before the first toggle and releases it in the finally', async () => {
    const f = fakeRun();
    await runProbe({ ...OPTS, hold: 'fog' }, deps(f));
    expect(f.evals.indexOf('HOLD')).toBeGreaterThan(-1);
    expect(f.evals.indexOf('HOLD')).toBeLessThan(f.evals.indexOf('READ'));
    expect(f.evals.slice(-3)).toEqual(['RELEASE', 'MAP_OFF', 'UNINSTALL']);
  });
  it('--via action calls the controller and presses no key', async () => {
    const f = fakeRun();
    const out = await runProbe({ ...OPTS, via: 'action' }, deps(f));
    expect(f.presses).toEqual([]);
    expect(f.evals.filter((e) => e === 'TOGGLE')).toHaveLength(3);
    expect(out.exitCode).toBe(0);
  });
  it('refuses (exit 3) when the first key press did not turn Map View on, and records only that window', async () => {
    const f = fakeRun({ mapModeAfterCold: false });
    const out = await runProbe(OPTS, deps(f));
    expect(out.exitCode).toBe(3);
    expect(out.result!.captures.map((c) => c.name)).toEqual(['cold-on']);
    expect(out.result!.summary.join('\n')).toMatch(/REFUSED: the NumpadEnter key press did not turn Map View on/);
    expect(f.evals.slice(-3)).toEqual(['RELEASE', 'MAP_OFF', 'UNINSTALL']);
  });
  it('refuses a session that already is in Map View, and one with no camera controller', async () => {
    const a = await runProbe(OPTS, deps(fakeRun({ stateBefore: { mapMode: true, activeElement: 'BODY' } })));
    expect(a.exitCode).toBe(3); expect(a.result).toBeNull();
    const b = await runProbe(OPTS, deps(fakeRun({ stateBefore: { mapMode: null } })));
    expect(b.exitCode).toBe(3); expect(b.result).toBeNull();
  });
  it('writes the JSON and one .cpuprofile per window', async () => {
    const f = fakeRun();
    const out = await runProbe(OPTS, deps(f));
    const o = mkdtempSync(join(tmpdir(), 'mapview-hitch-out-'));
    try {
      const file = writeOutputs({ ...OPTS, outDir: o, label: 'unit' }, out, new Date('2026-12-06T03:15:09Z'))!;
      expect(file).toBe(join(o, 'mapview-hitch-20261206T031509Z-unit.json'));
      expect(out.result!.profileFiles.map((p) => p.replace(o + '/', ''))).toEqual([
        'mapview-hitch-20261206T031509Z-unit-cold-on.cpuprofile', 'mapview-hitch-20261206T031509Z-unit-off.cpuprofile', 'mapview-hitch-20261206T031509Z-unit-warm-on.cpuprofile',
      ]);
    } finally { rmSync(o, { recursive: true, force: true }); }
  });
});
