/**
 * Self-test for tools/perf-pixel-twin.ts and tools/lib/pixel-twin-lib.ts (no browser): the page tasks run in node:vm against a fake
 * page whose game loop draws each creature as a rectangle, the background through Math.random and performance.now (so only a frozen
 * clock and a replayed random stream give identical frames), and whose switches can be made to break the picture on purpose.
 * Usage: npx tsx tools/perf-pixel-twin.selftest.ts   (exit 1 on a failed check)
 *
 * The injected difference the task asks for: the `offscreen-hides` fake hides one on-screen creature in the draw whenever the
 * offscreen switch is on, and the twin must report it in allVsOff and offscreenVsOff only, with that creature's box, and exit 4.
 */
import vm from 'node:vm';
import {
  ARMS, COMPARE_JS, COMPARISONS, FINISH_INSTALL_JS, INJ_MIN_PIXELS, REPORT_ONLY_COMPARISONS, SWITCH_COMPARISONS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS, armPngTask, diffPngTask, formatSampleRow, judgeRun, judgeSample, sampleTwinTask,
  type PixelDiff, type SampleResult,
} from './lib/pixel-twin-lib.ts';
import { DEFAULT_WARM, parseArgs, startSweepTask, withTimeOfDay } from './perf-pixel-twin.ts';
import type { PerfScenario } from './lib/perf-scenario.ts';

setTimeout(() => { console.error('selftest watchdog: still running after 60 s'); process.exit(1); }, 60_000).unref();

let fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (!ok) { fail++; console.error(`FAIL ${name} ${detail}`); } else console.log(`ok   ${name} ${detail}`); };

// ---- the byte comparison -------------------------------------------------------------------------------------------------------
const twinCompare = new Function(`${COMPARE_JS}; return twinCompare;`)() as (a: Uint8Array, b: Uint8Array, w: number, h: number) => PixelDiff;
{
  const w = 4, h = 3;
  const a = new Uint8Array(w * h * 4).fill(7), b = a.slice();
  check('compare: identical buffers', JSON.stringify(twinCompare(a, b, w, h)) === JSON.stringify({ n: 0, maxD: 0, bbox: null }));
  b[(0 * w + 1) * 4 + 2] = 7 + 9; // bottom row (readPixels row 0), x 1, blue +9
  const d = twinCompare(a, b, w, h);
  check('compare: one pixel, its delta, and its box in screen orientation (readPixels row 0 is the bottom row)', d.n === 1 && d.maxD === 9 && JSON.stringify(d.bbox) === JSON.stringify([1, 2, 1, 2]), JSON.stringify(d));
  const c = a.slice(); c[(2 * w + 3) * 4 + 3] = 0;
  const e = twinCompare(a, c, w, h);
  check('compare: an alpha-only difference counts (byte for byte)', e.n === 1 && e.maxD === 7 && JSON.stringify(e.bbox) === JSON.stringify([3, 0, 3, 0]), JSON.stringify(e));
}

// ---- the fake page -------------------------------------------------------------------------------------------------------------
type Bug = 'none' | 'offscreen-hides' | 'walk-shifts' | 'cut-recolours' | 'drift' | 'control-blind' | 'camera-ease' | 'visibility-reset' | 'pcull-hides' | 'pfreeze-hides' | 'filler-darkens';
interface Creature { guid: number; name: string; itemType: number; mesh: { visible: boolean; parent: { visible: boolean; parent: null }; matrixWorld: { elements: number[] } }; rect: [number, number, number, number] }

const W = 128, H = 64;
/** `acgl2`: the page has the acgl2 contract; `'differs'` makes the acgl2 frame differ from the three.js one by one pixel (two renderers are not byte twins), `'same'` draws it identically. */
function fakePage(bug: Bug, opts: { behind?: boolean; acgl2?: 'differs' | 'same' | 'zerodraw' } = {}) {
  const root = { visible: true, parent: null };
  const mk = (guid: number, wx: number, rect: [number, number, number, number]): Creature => ({
    guid, name: `c${guid}`, itemType: 0x10, rect,
    mesh: { visible: true, parent: root, matrixWorld: { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, wx, -1, opts.behind ? 5 : -5, 1] } },
  });
  // Rects in readPixels rows (x0, y0 from the bottom, x1, y1 exclusive). c1 is the nearest on screen: the positive control hides it.
  const creatures = [mk(1, 0.5, [20, 8, 36, 24]), mk(2, -1.5, [60, 40, 80, 56]), mk(3, 1.5, [100, 4, 120, 18])];
  creatures[0].mesh.matrixWorld.elements[14] = opts.behind ? 4 : -4;
  const fb = new Uint8Array(W * H * 4);
  const sw: Record<'walk' | 'off' | 'lod' | 'cut' | 'fill' | 'pcull' | 'pfrz', boolean | null> = { walk: null, off: null, lod: null, cut: null, fill: null, pcull: null, pfrz: null };
  const counters = { walks: 0, skipped: 0, evaluated: 0, clip: 0, plain: 0, bounded: 0, frozen: 0 };
  const on = (k: 'walk' | 'off' | 'lod' | 'cut' | 'fill' | 'pcull' | 'pfrz'): boolean => sw[k] ?? true;
  const raf: Array<(t: number) => void> = [];
  const acgl2 = { enabled: false, frameMs: 0, stats: { draws: 0, glCalls: 0 } };
  let drawn = 0;
  let M: Math = Math;
  let clock = 1000;
  const g: Record<string, unknown> = {};
  const perf = { now: () => (clock += 0.25) };
  const vec = (...v: number[]) => ({ v, toArray(): number[] { return [...this.v]; }, fromArray(a: number[]): void { this.v = [...a]; } });
  const sm = {
    renderer: { getContext: () => gl },
    camera: { position: vec(3, 0, 0), quaternion: vec(0, 0, 0, 1), scale: vec(1, 1, 1), updateMatrixWorld: () => undefined, matrixWorldInverse: { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }, projectionMatrix: { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, -0.1, 0] } },
    hideForDraw: null as Creature | null,
    render(): void {
      if (g.__throwInRender) throw new Error('the draw threw');
      drawn++;
      const R = M.random();
      const t = (g.performance as { now(): number }).now();
      for (let i = 0; i < fb.length; i += 4) { fb[i] = 10; fb[i + 1] = 20; fb[i + 2] = 30; fb[i + 3] = 255; }
      fb[Math.floor(R * W * H) * 4] = 200;           // a particle: identical only under a replayed random stream
      fb[1] = Math.floor(t) & 255;                   // a time uniform: identical only under a stopped clock
      if (acgl2.enabled && opts.acgl2 === 'differs') fb[13] = 77;   // acgl2 shades one pixel differently from three.js
      if (acgl2.enabled) { acgl2.stats.draws = opts.acgl2 === 'zerodraw' ? 0 : 9; acgl2.stats.glCalls = 30; acgl2.frameMs = 1.5; }
      if (bug === 'drift') fb[5] = drawn & 255;       // state that moves with every draw: the repeat control must catch it
      fb[9] = Math.floor(sm.camera.position.v[0] * 1e9) & 255; // a camera-dependent pixel: identical only under a still (or pinned) camera
      for (const c of creatures) {
        if (!c.mesh.visible && bug !== 'control-blind') continue;
        if (sm.hideForDraw === c) continue;
        const shift = bug === 'walk-shifts' && on('walk') && c === creatures[1] ? 1 : 0;
        const [x0, y0, x1, y1] = c.rect;
        // An inexact batch: the cut-out switch changes one creature's colour by one level.
        const tint = bug === 'cut-recolours' && on('cut') && c === creatures[2] ? 1 : 0;
        // A wrong particle bound / a wrongly frozen emitter hides creature 2's rectangle (a stand-in for an emitter drawn in view).
        if ((bug === 'pcull-hides' && on('pcull') || bug === 'pfreeze-hides' && on('pfrz')) && c === creatures[1]) continue;
        for (let y = y0; y < y1; y++) for (let x = x0 + shift; x < x1 + shift; x++) { const i = (y * W + x) * 4; fb[i] = 40 * c.guid; fb[i + 1] = 90 + tint; fb[i + 2] = 255 - 30 * c.guid; }
      }
      // The filler skip: an inexact skip would shift one creature pixel by one level (the filler lights' term must contribute exactly nothing).
      if (bug === 'filler-darkens' && on('fill')) fb[(creatures[0].rect[1] * W + creatures[0].rect[0]) * 4 + 1] += 1;
      if (on('walk')) counters.walks += creatures.length;
    },
  };
  const gl = {
    drawingBufferWidth: W, drawingBufferHeight: H, RGBA: 0x1908, UNSIGNED_BYTE: 0x1401,
    readPixels: (_x: number, _y: number, w: number, h: number, _f: number, _t: number, out: Uint8Array) => { out.set(fb.subarray(0, w * h * 4)); },
  };
  // The game loop: re-register first (as main.ts animate does), then the frame: the offscreen draw hides, the world render.
  function animate(_t: number): void {
    (g.window as { requestAnimationFrame(cb: (t: number) => void): number }).requestAnimationFrame(animate);
    if (on('lod')) counters.skipped += 2; else counters.evaluated += 2;
    if (on('cut')) { counters.clip += 4; counters.plain += 2; }
    if (on('pcull')) counters.bounded += 3;   // three emitter meshes given a draw-time sphere
    if (on('pfrz')) counters.frozen += 2;     // two emitters out of view
    if (bug === 'camera-ease') sm.camera.position.v[0] += 1e-9; // the viewer frame still easing at dt 0
    if (bug === 'visibility-reset') for (const c of creatures) c.mesh.visible = true; // the frame step re-derives every root's visible (applyVisibility)
    if (bug === 'offscreen-hides' && on('off')) sm.hideForDraw = creatures[0];
    try { (g.__ac as { sceneManager: { render(): void } }).sceneManager.render(); } finally { sm.hideForDraw = null; }
  }
  const acDebug = {
    setCreatureWalk: (v?: boolean | null) => { if (v !== undefined) sw.walk = v; const walks = counters.walks; counters.walks = 0; return { on: on('walk'), override: sw.walk, walks }; },
    setOffscreenObjects: (v?: boolean | null) => { if (v !== undefined && g.__throwSetOff) throw new Error('setOffscreenObjects threw'); if (v !== undefined) sw.off = v; return { on: on('off'), failed: false, override: sw.off, suppressedNow: on('off') ? 1 : 0 }; },
    setLodFast: (v?: boolean | null) => { if (v !== undefined) sw.lod = v; const r = { on: on('lod'), override: sw.lod, skipped: counters.skipped, evaluated: counters.evaluated }; counters.skipped = 0; counters.evaluated = 0; return r; },
    setCutoutBatch: (v?: boolean | null) => { if (v !== undefined) sw.cut = v; const r = { on: on('cut'), override: sw.cut, wired: true, clipInstances: counters.clip, plainInstances: counters.plain, instances: counters.clip + counters.plain }; counters.clip = 0; counters.plain = 0; return r; },
    setParticleCull: (v?: boolean | null) => { if (v !== undefined) sw.pcull = v; const r = { on: on('pcull'), override: sw.pcull, bounded: counters.bounded, emitters: 5 }; counters.bounded = 0; return r; },
    setParticleViewFreeze: (v?: boolean | null) => { if (v !== undefined) sw.pfrz = v; const r = { on: on('pfrz'), override: sw.pfrz, frozenView: counters.frozen, frozenDistance: 0, updates: 5, emitters: 5 }; counters.frozen = 0; return r; },
    setPlayerYaw: () => 0,
    ...(opts.acgl2 ? { setAcgl2: (v: boolean) => { acgl2.enabled = !!v; if (!v) { acgl2.stats.draws = 0; acgl2.stats.glCalls = 0; acgl2.frameMs = 0; } return acgl2.enabled; } } : {}),
  };
  // __ac.gfxDebug.set('fillerSkip') / info().lights.fillerSkipEnabled and __ac.datLightBudget.fillerSkippedCount (13 fillers while the skip is on).
  const gfxDebug = {
    set: (name: string, v: boolean) => { if (name !== 'fillerSkip') return false; sw.fill = !!v; return true; },
    info: () => ({ lights: { fillerSkipEnabled: on('fill') } }),
  };
  const datLightBudget = { get fillerSkippedCount(): number { return on('fill') ? 13 : 0; } };
  const objects = new Map(creatures.map((c) => [c.guid, c]));
  const realRaf = (cb: (t: number) => void): number => { raf.push(cb); return raf.length; };
  Object.assign(g, {
    performance: perf, acDebug, requestAnimationFrame: realRaf,
    __ac: { sceneManager: sm, serverObjectManager: { getAllObjects: () => objects }, playerModel: null, gfxDebug, datLightBudget, ...(opts.acgl2 ? { acgl2 } : {}) },
  });
  g.window = g;
  const ctx = vm.createContext(g);
  M = vm.runInContext('Math', ctx) as Math;
  const run = <T>(js: string): T => JSON.parse(JSON.stringify(vm.runInContext(js, ctx))) as T;
  /** n real frames: every queued callback once per frame, at an advancing timestamp. */
  const frames = (n: number): void => { for (let k = 0; k < n; k++) { const q = raf.splice(0); for (const cb of q) cb(16 * k); } };
  // The loop has been running before the tool arrives.
  raf.push(animate);
  return { g, ctx, run, frames, raf, sw, sm, animate, realRaf, perf, creatures, M: () => M };
}

function installed(bug: Bug, opts: { behind?: boolean; acgl2?: 'differs' | 'same' | 'zerodraw' } = {}) {
  const p = fakePage(bug, opts);
  const renderBefore = p.sm.render;
  const i = p.run<{ ok: boolean }>(INSTALL_TWIN_JS);
  p.frames(3);
  const f = p.run<{ found: boolean; seen: number }>(FINISH_INSTALL_JS);
  return { ...p, i, f, renderBefore };
}

const task = sampleTwinTask({ warm: DEFAULT_WARM });
const rect = (c: Creature): [number, number, number, number] => [c.rect[0], H - c.rect[3], c.rect[2] - 1, H - 1 - c.rect[1]];

{
  const p = installed('none');
  check('install: the loop callback is the one the world render runs inside', p.i.ok && p.f.found && (p.g.__twin as { loop: unknown }).loop === p.animate, JSON.stringify(p.f));
  check('install: requestAnimationFrame and sceneManager.render are unwrapped after the watch', p.g.requestAnimationFrame === p.realRaf && p.sm.render === p.renderBefore);
  const queued = p.raf.length;
  const realNow = p.perf.now, realRandom = p.M().random, renderBefore = p.sm.render;
  const s = p.run<SampleResult>(task);
  const j = judgeSample(s);
  check('honest switches: every comparison is 0 and the sample is identical', s.ok && j.verdict === 'identical' && ['allVsOff', 'walkVsOff', 'offscreenVsOff', 'lodVsOff', 'cutVsOff', 'fillVsOff', 'pcullVsOff', 'pfreezeVsOff', 'repeat'].every((k) => s.cmp[k as 'repeat']!.n === 0), JSON.stringify({ cmp: s.cmp, why: s.why, j }));
  const c1 = p.creatures[0];
  const areaOf = (c: Creature): number => (c.rect[2] - c.rect[0]) * (c.rect[3] - c.rect[1]);
  check('honest switches: the positive control hid the on-screen creatures (nearest first, all three here) and saw exactly their pixels',
    s.injected?.guid === 1 && s.injected?.count === 3 && s.cmp.injVsOff!.n === p.creatures.reduce((a, c) => a + areaOf(c), 0) && s.cmp.injVsOff!.n >= INJ_MIN_PIXELS, JSON.stringify({ inj: s.injected, d: s.cmp.injVsOff, c1: c1.guid }));
  check('honest switches: each capture frame rendered the world once', Object.values(s.arms).every((a) => a!.renders === 1));
  check('honest switches: the arms took their switch states and the work counters read the capture frame only', s.arms.ALL!.walks === 3 && s.arms.OFF!.walks === 0 && s.arms.LOD!.lodSkipped === 2 && s.arms.LOD!.lodEvaluated === 0 && s.arms.OFF!.lodEvaluated === 2 && s.arms.OFFSCREEN!.suppressed === 1
    && s.arms.CUT!.cutClipInstances === 4 && s.arms.CUT!.cutPlainInstances === 2 && s.arms.OFF!.cutClipInstances === 0 && s.arms.OFF!.cutPlainInstances === 0 && s.arms.CUT!.cutOn && !s.arms.LOD!.cutOn
    && s.arms.FILL!.fillOn && s.arms.FILL!.fillSkipped === 13 && s.arms.ALL!.fillSkipped === 13 && s.arms.OFF!.fillOn === false && s.arms.OFF!.fillSkipped === 0 && !s.arms.WALK!.fillOn, JSON.stringify(s.arms));
  check('honest switches: the particle arms took their switch states and report the capture frame\'s own work', s.arms.PCULL!.pcullOn && !s.arms.PFREEZE!.pcullOn && s.arms.PCULL!.pcullBounded === 3 && s.arms.OFF!.pcullBounded === 0
    && s.arms.PFREEZE!.pfreezeOn && !s.arms.PCULL!.pfreezeOn && s.arms.PFREEZE!.pfreezeFrozen === 2 && s.arms.OFF!.pfreezeFrozen === 0 && s.arms.PFREEZE!.pfreezeEmitters === 5, JSON.stringify(s.arms));
  check('the sample swallowed the loop\'s own re-registrations (still exactly one pending loop callback)', p.raf.length === queued, `${queued} -> ${p.raf.length}`);
  check('the sample put back the clock, the random stream, the switches and the hidden creature', p.perf.now === realNow && p.M().random === realRandom && p.sw.walk === null && p.sw.off === null && p.sw.lod === null && p.sw.fill === true && p.sw.pcull === null && p.sw.pfrz === null && p.creatures.every((c) => c.mesh.visible) && p.sm.render === renderBefore && p.g.requestAnimationFrame === p.realRaf);
  check('judgeRun: identical samples with the control observed exit 0', judgeRun([s, s]).exitCode === 0, judgeRun([s, s]).summary);
  check('formatSampleRow names the verdict', /IDENTICAL$/.test(formatSampleRow(0, 12, s)), formatSampleRow(0, 12, s));
  p.run(UNINSTALL_TWIN_JS);
  check('uninstall drops the handle', p.g.__twin === undefined);
}

{
  // The injected difference: the offscreen switch hides creature 1 in the draw.
  const p = installed('offscreen-hides');
  const s = p.run<SampleResult>(task);
  const j = judgeSample(s);
  const c1 = p.creatures[0], area = (c1.rect[2] - c1.rect[0]) * (c1.rect[3] - c1.rect[1]);
  check('injected (offscreen hides a creature): allVsOff and offscreenVsOff carry exactly its pixels and box', s.cmp.allVsOff!.n === area && s.cmp.offscreenVsOff!.n === area && JSON.stringify(s.cmp.allVsOff!.bbox) === JSON.stringify(rect(c1)), JSON.stringify(s.cmp));
  check('injected: the walk and lod comparisons stay 0 (the difference is attributed to its switch)', s.cmp.walkVsOff!.n === 0 && s.cmp.lodVsOff!.n === 0);
  check('injected: the sample differs and the run exits 4', j.verdict === 'differs' && judgeRun([s]).exitCode === 4, JSON.stringify(j));
}

{
  // The FILL arm (gfxDebug fillerSkip): a skip that is not exact darkens one pixel by one level.
  const p = installed('filler-darkens');
  const s = p.run<SampleResult>(task);
  const c1 = p.creatures[0];
  check('a filler skip that changes one pixel by one level is caught in fillVsOff and allVsOff only, with its box',
    s.cmp.fillVsOff!.n === 1 && s.cmp.allVsOff!.n === 1 && s.cmp.fillVsOff!.maxD === 1 && JSON.stringify(s.cmp.fillVsOff!.bbox) === JSON.stringify([c1.rect[0], H - 1 - c1.rect[1], c1.rect[0], H - 1 - c1.rect[1]])
      && s.cmp.walkVsOff!.n === 0 && s.cmp.offscreenVsOff!.n === 0 && s.cmp.lodVsOff!.n === 0 && s.cmp.cutVsOff!.n === 0 && judgeSample(s).verdict === 'differs' && judgeRun([s]).exitCode === 4, JSON.stringify(s.cmp));
}

{
  // A pool with no filler to skip (a FILL arm that skipped nothing) cannot differ: its identical verdict would prove nothing.
  const p = installed('none');
  (p.g.__ac as { datLightBudget: Record<string, unknown> }).datLightBudget = { fillerSkippedCount: 0 };
  const j = judgeSample(p.run<SampleResult>(task));
  check('a FILL arm that skipped no filler light is untrusted, naming it', j.verdict === 'untrusted' && /FILL arm skipped no filler/.test(j.reasons.join(' ')), JSON.stringify(j));
}

{
  // The OFF arm still reading skipped fillers means the lights were not refreshed under the switch: the arm did not take.
  const p = installed('none');
  (p.g.__ac as { datLightBudget: Record<string, unknown> }).datLightBudget = { fillerSkippedCount: 13 };
  const j = judgeSample(p.run<SampleResult>(task));
  check('an arm whose filler skip is off but whose fillers still read as skipped is untrusted', j.verdict === 'untrusted' && /still read as skipped/.test(j.reasons.join(' ')), JSON.stringify(j));
}

{
  // A page without the switch (no Enhanced graphics): the install refuses instead of comparing nothing.
  const p = fakePage('none');
  delete (p.g.__ac as Record<string, unknown>).gfxDebug;
  const r = p.run<{ ok: boolean; why?: string }>(INSTALL_TWIN_JS);
  check('install refuses a page without gfxDebug fillerSkip, naming it', !r.ok && /fillerSkip is missing/.test(r.why ?? ''), JSON.stringify(r));
}

{
  // The page's own filler-skip state is put back as it was (here: off), not forced on.
  const p = installed('none');
  p.sw.fill = false;
  const s = p.run<SampleResult>(task);
  check('the sample puts the filler skip back to the page\'s own state', s.ok && p.sw.fill === false, JSON.stringify({ ok: s.ok, fill: p.sw.fill }));
}

{
  const p = installed('walk-shifts');
  const s = p.run<SampleResult>(task);
  check('a switch that moves a creature by one pixel is caught in walkVsOff and allVsOff only', s.cmp.walkVsOff!.n > 0 && s.cmp.allVsOff!.n > 0 && s.cmp.offscreenVsOff!.n === 0 && s.cmp.lodVsOff!.n === 0 && judgeSample(s).verdict === 'differs', JSON.stringify(s.cmp));
}

{
  // The CUT arm (acDebug.setCutoutBatch): an inexact cut-out batch recolours creature 3 by one level.
  const p = installed('cut-recolours');
  const s = p.run<SampleResult>(task);
  const c3 = p.creatures[2], area = (c3.rect[2] - c3.rect[0]) * (c3.rect[3] - c3.rect[1]);
  check('a cut-out batch that changes a creature by one level is caught in cutVsOff and allVsOff only, with its box',
    s.cmp.cutVsOff!.n === area && s.cmp.allVsOff!.n === area && s.cmp.cutVsOff!.maxD === 1 && JSON.stringify(s.cmp.cutVsOff!.bbox) === JSON.stringify(rect(c3))
      && s.cmp.walkVsOff!.n === 0 && s.cmp.offscreenVsOff!.n === 0 && s.cmp.lodVsOff!.n === 0 && judgeSample(s).verdict === 'differs', JSON.stringify(s.cmp));
}

{
  // The PCULL arm (acDebug.setParticleCull): a draw-time sphere that is too small drops an emitter that is on screen.
  const p = installed('pcull-hides');
  const s = p.run<SampleResult>(task);
  const c2 = p.creatures[1], area = (c2.rect[2] - c2.rect[0]) * (c2.rect[3] - c2.rect[1]);
  check('a particle draw cull that drops something on screen is caught in pcullVsOff and allVsOff only, with its box',
    s.cmp.pcullVsOff!.n === area && s.cmp.allVsOff!.n === area && JSON.stringify(s.cmp.pcullVsOff!.bbox) === JSON.stringify(rect(c2))
      && s.cmp.pfreezeVsOff!.n === 0 && s.cmp.walkVsOff!.n === 0 && s.cmp.cutVsOff!.n === 0 && judgeSample(s).verdict === 'differs', JSON.stringify(s.cmp));
}

{
  // The PFREEZE arm (acDebug.setParticleViewFreeze): freezing an emitter that is in view hides it.
  const p = installed('pfreeze-hides');
  const s = p.run<SampleResult>(task);
  const c2 = p.creatures[1], area = (c2.rect[2] - c2.rect[0]) * (c2.rect[3] - c2.rect[1]);
  check('a particle freeze that hides something in view is caught in pfreezeVsOff and allVsOff only, with its box, and the run exits 4',
    s.cmp.pfreezeVsOff!.n === area && s.cmp.allVsOff!.n === area && JSON.stringify(s.cmp.pfreezeVsOff!.bbox) === JSON.stringify(rect(c2))
      && s.cmp.pcullVsOff!.n === 0 && judgeSample(s).verdict === 'differs' && judgeRun([s]).exitCode === 4, JSON.stringify(s.cmp));
}

{
  // A PCULL arm that bounded no mesh (no emitter drawing, or ?particlecull=0) cannot differ: untrusted.
  const p = installed('none');
  const real = (p.g.acDebug as { setParticleCull: (v?: boolean | null) => Record<string, unknown> }).setParticleCull;
  (p.g.acDebug as { setParticleCull: (v?: boolean | null) => Record<string, unknown> }).setParticleCull = (v?: boolean | null) => ({ ...real(v), bounded: 0 });
  const j = judgeSample(p.run<SampleResult>(task));
  check('a PCULL arm that bounded no emitter mesh is untrusted, naming it', j.verdict === 'untrusted' && /PCULL arm bounded no emitter mesh/.test(j.reasons.join(' ')), JSON.stringify(j));
}

{
  // A run in which no sample had an emitter out of view proves nothing about the freeze: exit 3, though every sample is identical.
  const p = installed('none');
  const real = (p.g.acDebug as { setParticleViewFreeze: (v?: boolean | null) => Record<string, unknown> }).setParticleViewFreeze;
  (p.g.acDebug as { setParticleViewFreeze: (v?: boolean | null) => Record<string, unknown> }).setParticleViewFreeze = (v?: boolean | null) => ({ ...real(v), frozenView: 0 });
  const s = p.run<SampleResult>(task);
  check('a run whose freeze arm never had an emitter out of view exits 3, though every sample is identical', judgeSample(s).verdict === 'identical' && judgeRun([s]).exitCode === 3 && judgeRun([s]).freezeObserved === 0, JSON.stringify(judgeRun([s])));
}

{
  // A page opened with ?cutoutbatch=0 (nothing wired): the CUT arm cannot differ, so the sample proves nothing about it.
  const p = installed('none');
  const real = (p.g.acDebug as { setCutoutBatch: (v?: boolean | null) => Record<string, unknown> }).setCutoutBatch;
  (p.g.acDebug as { setCutoutBatch: (v?: boolean | null) => Record<string, unknown> }).setCutoutBatch = (v?: boolean | null) => ({ ...real(v), wired: false });
  const j = judgeSample(p.run<SampleResult>(task));
  check('a page without the cut-out batch wired is untrusted, naming it', j.verdict === 'untrusted' && /not wired/.test(j.reasons.join(' ')), JSON.stringify(j));
}

{
  // Wired, but the batch drew nothing in the CUT arm's capture frame (Classic, a suspended frame): CUT == OFF proves nothing.
  const p = installed('none');
  const real = (p.g.acDebug as { setCutoutBatch: (v?: boolean | null) => Record<string, unknown> }).setCutoutBatch;
  (p.g.acDebug as { setCutoutBatch: (v?: boolean | null) => Record<string, unknown> }).setCutoutBatch = (v?: boolean | null) => ({ ...real(v), clipInstances: 0, plainInstances: 0, instances: 0 });
  const s = p.run<SampleResult>(task);
  const j = judgeSample(s);
  check('a CUT arm in which no cut-out batch drew is untrusted, naming it, and the run exits 3',
    s.arms.CUT?.cutWired === true && s.arms.CUT?.cutClipInstances === 0 && j.verdict === 'untrusted' && /drew no clip batch and no plain batch/.test(j.reasons.join(' ')) && judgeRun([s]).exitCode === 3, JSON.stringify(j));
}

{
  // Only the plain batch drew (the clip classes suspended or latched every frame): the clip batch, the order-dependent one, is unproven.
  const p = installed('none');
  const real = (p.g.acDebug as { setCutoutBatch: (v?: boolean | null) => Record<string, unknown> }).setCutoutBatch;
  (p.g.acDebug as { setCutoutBatch: (v?: boolean | null) => Record<string, unknown> }).setCutoutBatch = (v?: boolean | null) => {
    const r = real(v); return { ...r, clipInstances: 0, instances: r.plainInstances };
  };
  const s = p.run<SampleResult>(task);
  const j = judgeSample(s);
  check('a CUT arm in which only plain parts batched is untrusted, naming the clip batch, and the run exits 3',
    s.arms.CUT?.cutClipInstances === 0 && (s.arms.CUT?.cutPlainInstances ?? 0) > 0 && j.verdict === 'untrusted' && /drew no clip batch \(only \d+ plain/.test(j.reasons.join(' ')) && judgeRun([s]).exitCode === 3, JSON.stringify(j));
}

{
  const p = installed('drift');
  const s = p.run<SampleResult>(task);
  const j = judgeSample(s);
  check('a frame that changes with every draw fails the repeat control: untrusted, exit 3', j.verdict === 'untrusted' && /repeat control/.test(j.reasons.join(' ')) && judgeRun([s]).exitCode === 3, JSON.stringify(j));
}

{
  const p = installed('camera-ease');
  const s = p.run<SampleResult>(task);
  const j = judgeSample(s);
  check('a camera that still eases at dt 0 is pinned to the task\'s first draw: identical, and the correction is reported',
    j.verdict === 'identical' && (s.camPinDelta ?? 0) > 0 && (s.camPinDelta ?? 1) < 1e-6, JSON.stringify({ j, d: s.camPinDelta, rep: s.cmp.repeat }));
}

{
  const p = installed('visibility-reset');
  const s = p.run<SampleResult>(task);
  const j = judgeSample(s);
  check('a frame step that re-derives every root\'s visible each frame still lets the positive control hide its creatures (for the draw)',
    j.verdict === 'identical' && (s.cmp.injVsOff?.n ?? 0) >= INJ_MIN_PIXELS && p.creatures.every((c) => c.mesh.visible), JSON.stringify({ j, inj: s.cmp.injVsOff }));
}

{
  // A sample that throws mid-arm (inside the INJ arm's draw, its creatures hidden) with overrides the page already had: everything the
  // task installed is put back, and the switches return to the page's own overrides, not to "none".
  const p = installed('none');
  p.sw.walk = false; p.sw.off = true; p.sw.lod = null; p.sw.cut = false;
  const realNow = p.perf.now, realRandom = p.M().random;
  const s = p.run<SampleResult>(sampleTwinTask({ warm: DEFAULT_WARM, armHook: "(name) => { if (name === 'INJ') window.__throwInRender = true; }" }));
  p.g.__throwInRender = false;
  check('a sample that throws mid-arm reports failure and puts back the clock, the random stream, render, rAF, the hidden creatures and the page\'s own overrides',
    !s.ok && /the draw threw/.test(s.why ?? '') && p.perf.now === realNow && p.M().random === realRandom && p.sm.render === p.renderBefore
      && p.g.requestAnimationFrame === p.realRaf && p.creatures.every((c) => c.mesh.visible) && p.sw.walk === false && p.sw.off === true && p.sw.lod === null && p.sw.cut === false,
    JSON.stringify({ ok: s.ok, why: (s.why ?? '').slice(0, 80), sw: p.sw, vis: p.creatures.map((c) => c.mesh.visible) }));
}

{
  // One restoring setter throws: the others are still put back (each setter has its own try).
  const p = installed('none');
  p.sw.walk = false; p.sw.off = null; p.sw.lod = false;
  const s = p.run<SampleResult>(sampleTwinTask({ warm: DEFAULT_WARM, armHook: "(name) => { if (name === 'ALL2') window.__throwSetOff = true; }" }));
  p.g.__throwSetOff = false;
  check('a restoring setter that throws leaves the other switches restored to the page\'s overrides',
    s.ok && p.sw.walk === false && p.sw.lod === false, JSON.stringify({ ok: s.ok, why: (s.why ?? '').slice(0, 80), sw: p.sw }));
}

{
  const p = installed('control-blind');
  const s = p.run<SampleResult>(task);
  const j = judgeSample(s);
  check('a capture that does not see the hidden creature fails the positive control: untrusted', j.verdict === 'untrusted' && /positive control was not observed/.test(j.reasons.join(' ')), JSON.stringify(j));
}

{
  const p = installed('none', { behind: true });
  const s = p.run<SampleResult>(task);
  check('no creature on screen: the control is not available for the sample (injected null), the sample itself is identical', s.injected === null && judgeSample(s).verdict === 'identical');
  check('judgeRun: a run in which the control was never observed exits 3', judgeRun([s]).exitCode === 3 && judgeRun([]).exitCode === 3);
}

{
  const p = fakePage('none');
  const s = p.run<SampleResult>(task);
  check('a sample without the install refuses (no loop handle)', !s.ok && /installTwinTask first/.test(s.why ?? '') && judgeSample(s).verdict === 'untrusted');
}

// ---- the ACGL2 arm: report only -----------------------------------------------------------------------------------------------
{
  check('acgl2VsOff is a declared comparison but NOT in SWITCH_COMPARISONS (two renderers are not claimed byte-identical)',
    COMPARISONS.some(([k, a, b]) => k === 'acgl2VsOff' && a === 'ACGL2' && b === 'OFF') && !(SWITCH_COMPARISONS as string[]).includes('acgl2VsOff') && (REPORT_ONLY_COMPARISONS as string[]).includes('acgl2VsOff'));
  const none = installed('none');
  const s0 = none.run<SampleResult>(task);
  check('a page without the acgl2 contract runs with no ACGL2 arm and no acgl2VsOff, and stays identical (not a fault)',
    s0.ok && s0.acgl2Available === false && s0.arms.ACGL2 === undefined && s0.cmp.acgl2VsOff === undefined && judgeSample(s0).verdict === 'identical', JSON.stringify({ why: s0.why, j: judgeSample(s0) }));
  const same = installed('none', { acgl2: 'same' });
  const s1 = same.run<SampleResult>(task);
  check('with the contract and an identical acgl2 frame: the arm is present, acgl2VsOff is 0, the arm reads on and drew, every other arm reads acgl2 off',
    s1.ok && s1.acgl2Available === true && s1.cmp.acgl2VsOff?.n === 0 && s1.arms.ACGL2?.acgl2On === true && (s1.arms.ACGL2?.acgl2Draws ?? 0) > 0
      && ['ALL', 'OFF', 'WALK', 'INJ', 'ALL2'].every((a) => s1.arms[a as 'ALL']?.acgl2On === false) && judgeSample(s1).verdict === 'identical', JSON.stringify({ why: s1.why, cmp: s1.cmp, a: s1.arms.ACGL2 }));
  const diff = installed('none', { acgl2: 'differs' });
  const s2 = diff.run<SampleResult>(task);
  const j2 = judgeSample(s2);
  check('an acgl2 frame that differs is REPORTED (count, max delta) in acgl2VsOff only, and changes neither the verdict nor the exit code',
    s2.cmp.acgl2VsOff?.n === 1 && s2.cmp.acgl2VsOff.maxD > 0 && SWITCH_COMPARISONS.every((k) => s2.cmp[k]!.n === 0) && j2.verdict === 'identical'
      && judgeRun([s2]).exitCode === 0 && /acgl2 \(report only\) 1px/.test(formatSampleRow(0, 0, s2)), JSON.stringify({ cmp: s2.cmp, j2, row: formatSampleRow(0, 0, s2) }));
  check('the row of a page WITHOUT the contract says so (acgl2 n/a (no contract)), never silence', /acgl2 n\/a \(no contract\)/.test(formatSampleRow(0, 0, s0)), formatSampleRow(0, 0, s0));
  const jReq = judgeSample(s0, { requireAcgl2: true });
  check('--require-acgl2 makes a sample without the contract untrusted (exit 3) instead of skipping the arm; without the option it stays identical',
    jReq.verdict === 'untrusted' && /--require-acgl2/.test(jReq.reasons.join(' ')) && judgeRun([s0], { requireAcgl2: true }).exitCode === 3 && judgeSample(s0).verdict === 'identical', JSON.stringify(jReq));
  check('parseArgs takes --require-acgl2 (default off)', parseArgs(['--require-acgl2']).requireAcgl2 === true && parseArgs([]).requireAcgl2 === false);
  const zero = installed('none', { acgl2: 'zerodraw' });
  const sz = zero.run<SampleResult>(task);
  const jz = judgeSample(sz);
  check('an ACGL2 arm in which acgl2 drew 0 is untrusted with a reason (the comparison measures nothing), and the run exits 3', sz.arms.ACGL2?.acgl2Draws === 0 && jz.verdict === 'untrusted' && /arm ACGL2 drew 0/.test(jz.reasons.join(' ')) && judgeRun([sz]).exitCode === 3, JSON.stringify(jz));
  check('the ACGL2 arm and acgl2VsOff come LAST: every earlier arm and comparison runs in the old order, so the repeat control is unaffected',
    JSON.stringify(ARMS) === JSON.stringify(['ALL', 'OFF', 'WALK', 'OFFSCREEN', 'LOD', 'CUT', 'FILL', 'PCULL', 'PFREEZE', 'INJ', 'ALL2', 'ACGL2'])
      && COMPARISONS[COMPARISONS.length - 1][0] === 'acgl2VsOff' && COMPARISONS[COMPARISONS.length - 2][0] === 'repeat'
      && JSON.stringify(Object.keys(s1.arms)) === JSON.stringify(ARMS) && JSON.stringify(Object.keys(s0.arms)) === JSON.stringify(ARMS.slice(0, -1)), JSON.stringify(Object.keys(s1.arms)));
  check('the page ends with acgl2 as it began (off), and the twin put the switch back', (diff.g.__ac as { acgl2: { enabled: boolean } }).acgl2.enabled === false);
  const on = installed('none', { acgl2: 'same' });
  (on.g.__ac as { acgl2: { enabled: boolean } }).acgl2.enabled = true;
  on.run<SampleResult>(task);
  check('a page that had acgl2 ON (?acgl2=1) gets it back on after the sample', (on.g.__ac as { acgl2: { enabled: boolean } }).acgl2.enabled === true);
}

// ---- the other page tasks parse -------------------------------------------------------------------------------------------------
for (const [n, js] of [['install', INSTALL_TWIN_JS], ['finish', FINISH_INSTALL_JS], ['uninstall', UNINSTALL_TWIN_JS], ['arm png', armPngTask('ALL')], ['diff png', diffPngTask('ALL', 'OFF')], ['sweep', startSweepTask(0, Math.PI * 2, 60000)], ['sample', task]] as const) {
  let ok = true; try { new vm.Script(js); } catch { ok = false; }
  check(`page task parses: ${n}`, ok);
}

// ---- arguments -----------------------------------------------------------------------------------------------------------------
{
  const fixed = () => new Date('2026-12-08T10:00:00Z');
  const d = parseArgs([], fixed);
  check('defaults: ml-fight-replay, 40 frames over 60 s, a full turn, the scenario time pin, warm = SH_FAR_EVERY - 1', d.scenario === 'ml-fight-replay' && d.frames === 40 && d.spanMs === 60000 && d.sweepDeg === 360 && d.timeOfDay === null && d.warm === 3, JSON.stringify(d));
  const n = parseArgs(['--scenario', 'x', '--time-of-day', '0.5', '--frames', '5', '--label', 'noon'], fixed);
  check('--time-of-day and --scenario are taken', n.scenario === 'x' && n.timeOfDay === 0.5 && n.frames === 5 && n.label === 'noon');
  const throws = (a: string[]): boolean => { try { parseArgs(a, fixed); return false; } catch { return true; } };
  check('--warm below SH_FAR_EVERY - 1 is refused (an arm would capture the previous arm\'s far cascade)', throws(['--warm', '2']) && !throws(['--warm', '3']));
  check('--time-of-day outside [0, 1) and unknown flags are refused', throws(['--time-of-day', '1']) && throws(['--time-of-day', 'noon']) && throws(['--bogus', '1']));
  const s = { name: 's', pins: { degmul: 1, renderAdapt: 0, timeOfDay: 0.86, dayGroup: 14, skyEmitters: 'hidden' } } as unknown as PerfScenario;
  const o = withTimeOfDay(s, 0.5);
  check('withTimeOfDay overrides the pin on a copy (the loaded scenario is untouched)', o.pins.timeOfDay === 0.5 && s.pins.timeOfDay === 0.86 && withTimeOfDay(s, null) === s);
}

if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
console.log('perf-pixel-twin selftest: all checks passed');
process.exit(0);
