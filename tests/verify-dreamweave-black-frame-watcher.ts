/**
 * DreamWeave debug: the black-frame watcher (dreamweave/perf/blackFrameWatcher.ts, blackFrameSampler.ts, blackFrameOverlays.ts,
 * blackFrameInstall.ts). The owner has seen ONE fully black frame a handful of times; this watcher records enough to diagnose the
 * next. These tests pin the detection rule (a dark scene, a fade and a black start must NOT fire; one black frame after a bright
 * picture must), the ring freeze, the off state (nothing installed), the pixel read (a fake GL, no stall), and the page wiring
 * on the REAL SceneManager, including the mechanism the recon found: dynamic resolution resizes the canvas AFTER the frame's
 * draw in the same task, which discards the frame (the "resize after draw" end-to-end case below).
 */
import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import {
  BLACK_FRAME_CONFIG, BlackFrameWatcher, FF, SKIP, newFrameFacts, flagNames, type BlackFrameConfig,
} from '../packages/renderer/src/dreamweave/perf/blackFrameWatcher.js';
import { PboRowSampler, SAMPLE_COLS, SAMPLE_ROWS, SAMPLE_SLOTS, luma709 } from '../packages/renderer/src/dreamweave/perf/blackFrameSampler.js';
import { OverlayWatcher, describeElement, type MutationRecordLike, type OverlayEnv } from '../packages/renderer/src/dreamweave/perf/blackFrameOverlays.js';
import { perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager.js';
import { GfxPipeline } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import { perfViewChatHandled, type PerfViewDeps } from '../packages/renderer/src/dreamweave/perf/scenarioCapture.js';
import { FakeGL, makeRig } from './_harness/blackFrameRig.js';
import { noteThreeOffFrame } from '../packages/renderer/src/dreamweave/gfx/shadows/live.js';

const C = BLACK_FRAME_CONFIG;

/** A watcher fed one frame at a time, the luminance delivered at once (no read latency). */
function feeder(over: Partial<BlackFrameConfig> = {}) {
  const warns: string[] = [];
  const w = new BlackFrameWatcher({ now: () => 0, clock: () => new Date(Date.UTC(2026, 11, 8)), warn: (l) => warns.push(l), config: over });
  const facts = newFrameFacts();
  let t = 0;
  const frame = (mean: number, peak = mean, o: { visible?: boolean; flags?: number; drew?: boolean; skip?: number } = {}): number => {
    t += 16.6;
    facts.t = t;
    facts.drew = o.drew ?? true;
    facts.skip = o.skip ?? SKIP.none;
    facts.flags = (o.visible === false ? 0 : FF.canvasVisible) | (o.flags ?? 0);
    facts.canvasW = 640; facts.canvasH = 360; facts.dpr = 1;
    const n = w.record(facts);
    if (facts.drew) w.setLuma(n, mean, peak, 1);
    return n;
  };
  const many = (n: number, mean: number, peak = mean) => { for (let i = 0; i < n; i++) frame(mean, peak); };
  return { w, warns, frame, many };
}

describe('the rule: constants', () => {
  it('pins the thresholds the report and the owner read', () => {
    expect(C).toMatchObject({
      ringFrames: 240, postFrames: 60, maxIncidents: 10, blackMeanMax: 0.004, blackPeakMax: 0.03,
      baselineFrames: 30, baselineMinValid: 20, baselineMinLuma: 0.03, suddenPrevRatio: 0.25,
    });
    expect(C.baselineMinLuma).toBeGreaterThan(C.blackMeanMax * 5); // "well above" the black threshold
  });
});

describe('detection: what must NOT fire', () => {
  it('a genuinely dark dungeon or night scene (steady 0.012) never fires, even when it dips to pure black', () => {
    const f = feeder();
    f.many(80, 0.012);
    f.frame(0, 0);
    f.many(30, 0.012);
    expect(f.w.incidents()).toEqual([]);
  });

  it('a fade to black over many frames does not fire (30 frames, and the shortest fade that still stays quiet: 6)', () => {
    for (const len of [30, 6]) {
      const f = feeder();
      f.many(60, 0.4);
      for (let i = 1; i <= len; i++) f.frame(0.4 * (1 - i / len));
      f.many(10, 0);
      expect(f.w.incidents(), `fade of ${len}`).toEqual([]);
    }
  });

  it('black at startup, before the first bright frame, does not fire (no baseline)', () => {
    const f = feeder();
    f.many(40, 0);
    f.many(25, 0.4);
    expect(f.w.incidents()).toEqual([]);
    // and black right after only a few bright frames has too little baseline
    const g = feeder();
    g.many(C.baselineMinValid - 1, 0.4);
    g.frame(0, 0);
    expect(g.w.incidents()).toEqual([]);
  });

  it('a near-black frame with a few bright pixels (stars, a lamp) does not fire: the peak guard', () => {
    const f = feeder();
    f.many(60, 0.4);
    f.frame(0.001, 0.6);
    expect(f.w.incidents()).toEqual([]);
  });

  it('a black canvas the player cannot see (under the opaque portal tunnel) does not fire', () => {
    const f = feeder();
    f.many(60, 0.4);
    f.frame(0, 0, { visible: false });
    expect(f.w.incidents()).toEqual([]);
  });

  it('a gap of unsampled frames before the black one voids the sudden test', () => {
    const f = feeder();
    f.many(60, 0.4);
    for (let i = 0; i < C.suddenPrevMaxGap + 1; i++) f.frame(0, 0, { drew: false, skip: SKIP.noDraw });
    f.frame(0, 0);
    expect(f.w.incidents()).toEqual([]);
  });
});

describe('detection: what must fire', () => {
  it('one black frame after a bright picture is one incident, warned on one line', () => {
    const f = feeder();
    f.many(60, 0.4);
    const n = f.frame(0, 0);
    f.many(10, 0.4);
    const list = f.w.incidents();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'black-frame', frame: n, id: 1 });
    expect(list[0].baselineMedian).toBeCloseTo(0.4, 3);
    expect(f.warns).toHaveLength(1);
    expect(f.warns[0]).toMatch(/^\[dw-blackframe\] incident #1 black-frame at frame 61 /);
  });

  it('a hard drop in two frames still fires (the fade test is about the frame before: a quarter of normal or more)', () => {
    const f = feeder();
    f.many(60, 0.4);
    f.frame(0.3);
    f.frame(0, 0);
    expect(f.w.incidents()).toHaveLength(1);
  });

  it('a mean just under the threshold with a quiet peak fires; just over does not', () => {
    const under = feeder(); under.many(60, 0.4); under.frame(C.blackMeanMax - 1e-4, C.blackPeakMax - 1e-3);
    expect(under.w.incidents()).toHaveLength(1);
    const over = feeder(); over.many(60, 0.4); over.frame(C.blackMeanMax + 1e-4, 0.01);
    expect(over.w.incidents()).toEqual([]);
  });

  it('a luminance result that arrives late (a few frames behind) still detects it, against the frames before it', () => {
    const w = new BlackFrameWatcher({ now: () => 0, warn: () => undefined });
    const facts = newFrameFacts();
    const nums: number[] = [];
    for (let i = 0; i < 70; i++) { facts.t = i * 16; facts.drew = true; facts.flags = FF.canvasVisible; nums.push(w.record(facts)); }
    nums.forEach((n, i) => { if (i < 66) w.setLuma(n, 0.4, 0.8, 1); });
    w.setLuma(nums[66], 0, 0, 1); // the black frame's read lands after 3 newer frames were recorded
    expect(w.incidents().map((i) => i.frame)).toEqual([nums[66]]);
  });

  it('stays quiet for the cooldown, then fires again on the next black frame', () => {
    const f = feeder();
    f.many(60, 0.4);
    f.frame(0, 0);
    f.many(3, 0.4);
    f.frame(0, 0); // inside the cooldown
    expect(f.w.incidents()).toHaveLength(1);
    f.many(C.cooldownFrames + 40, 0.4);
    f.frame(0, 0);
    expect(f.w.incidents()).toHaveLength(2);
  });

  it('a "world draw skipped but renderer.render drew into the canvas" frame fires its own kind, only when the canvas is on screen', () => {
    const f = feeder();
    f.many(60, 0.4);
    f.frame(0, 0, { drew: false, skip: SKIP.portalSpace, flags: FF.nonWorldRender });
    expect(f.w.incidents().map((i) => i.kind)).toEqual(['skipped-draw-clear']);
    const g = feeder();
    g.many(60, 0.4);
    g.frame(0, 0, { drew: false, skip: SKIP.portalSpace, flags: FF.nonWorldRender, visible: false });
    expect(g.w.incidents()).toEqual([]);
  });

  it('a draw that threw, and a frame that ended with a render target still bound, are incidents', () => {
    const a = feeder(); a.many(5, 0.4); a.frame(0, 0, { drew: false, skip: SKIP.threw });
    expect(a.w.incidents().map((i) => i.kind)).toEqual(['draw-threw']);
    const b = feeder(); b.many(5, 0.4); b.frame(0.4, 0.4, { flags: FF.targetLeftBound });
    expect(b.w.incidents().map((i) => i.kind)).toEqual(['target-left-bound']);
  });
});

describe('the ring and the freeze', () => {
  it('keeps the last 240 frames; an incident freezes them ending at the trigger, then the next 60', () => {
    const f = feeder();
    f.many(500, 0.4);
    const n = f.frame(0, 0);
    expect(f.w.incidents()[0].complete).toBe(false);
    expect(f.w.incidents()[0].after).toEqual([]);
    f.many(30, 0.4);
    expect(f.w.incidents()[0].after).toHaveLength(30); // still collecting: read live
    f.many(C.postFrames + C.finalizeSlackFrames, 0.4);
    const [inc] = f.w.incidents();
    expect(inc.complete).toBe(true);
    expect(inc.before).toHaveLength(C.ringFrames);
    expect(inc.before[inc.before.length - 1].frame).toBe(n);
    expect(inc.before[0].frame).toBe(n - C.ringFrames + 1);
    expect(inc.after).toHaveLength(C.postFrames);
    expect(inc.after.map((r) => r.frame)).toEqual(Array.from({ length: C.postFrames }, (_, i) => n + 1 + i));
    expect(inc.before.find((r) => r.frame === n)).toMatchObject({ mean: 0, peak: 0, worldDrawn: true, canvas: '640x360' });
    // the frozen copy does not follow the ring
    f.many(400, 0.9);
    expect(f.w.incidents()[0].before[inc.before.length - 1].mean).toBe(0);
  });

  it('with fewer frames than the ring the snapshot is just what exists', () => {
    const f = feeder();
    f.many(40, 0.4);
    f.frame(0, 0);
    expect(f.w.incidents()[0].before).toHaveLength(41);
  });

  it('keeps only the newest maxIncidents and counts the rest as dropped', () => {
    const f = feeder({ maxIncidents: 2, postFrames: 2, finalizeSlackFrames: 1, cooldownFrames: 3 });
    for (let k = 0; k < 4; k++) { f.many(60, 0.4); f.frame(0, 0); f.many(8, 0.4); }
    const s = f.w.stats();
    expect(f.w.incidents().map((i) => i.id)).toEqual([3, 4]);
    expect(s.dropped).toBe(2);
  });

  it('a luminance for a frame the ring already overwrote is ignored', () => {
    const f = feeder();
    const first = f.frame(0.4);
    f.many(C.ringFrames + 5, 0.4);
    f.w.setLuma(first, 0, 0, 1);
    expect(f.w.incidents()).toEqual([]);
  });

  it('export is one JSON document carrying the constants in force, the counters and the incidents', () => {
    const f = feeder();
    f.many(60, 0.4);
    f.frame(0, 0);
    f.w.event('overlay-added', { overlay: 'div#loading-overlay' });
    const j = JSON.parse(f.w.exportJson({ gpu: 'test' }));
    expect(j.schema).toBe('dw-blackframe/1');
    expect(j.config.blackMeanMax).toBe(C.blackMeanMax);
    expect(j.meta).toEqual({ gpu: 'test' });
    expect(j.incidents).toHaveLength(1);
    expect(j.events[0]).toMatchObject({ kind: 'overlay-added' });
    expect(j.stats.frames).toBe(61);
  });

  it('flag names read back (the owner reads these in the export)', () => {
    expect(flagNames(FF.resizedAfterDraw | FF.canvasVisible)).toEqual(['RESIZED_AFTER_DRAW', 'canvasVisible']);
  });
});

describe('the pixel read (fake GL)', () => {
  const W = 640, H = 360;
  function make(frame: (x: number, y: number) => readonly [number, number, number, number]) {
    const gl = new FakeGL();
    gl.frame = frame;
    const results: Array<[number, number, number, number]> = [];
    const skipped: number[] = [];
    const s = new PboRowSampler(gl, (n) => results.push([n, s.mean, s.peak, s.alpha]), (n) => skipped.push(n));
    return { gl, s, results, skipped };
  }

  it('a flat grey frame reads back its Rec.709 luminance, peak and alpha', () => {
    const { gl, s, results } = make(() => [100, 150, 200, 255]);
    s.issue(1, W, H);
    s.poll();
    expect(results).toHaveLength(1);
    const l = luma709(100, 150, 200);
    expect(results[0][1]).toBeCloseTo(l, 5);
    expect(results[0][2]).toBeCloseTo(l, 5);
    expect(results[0][3]).toBeCloseTo(1, 5);
    expect(gl.boundBuffer).toBeNull(); // the pack binding is put back
  });

  it('a black frame reads 0 (alpha tells a wiped buffer, 0, from drawn black, 1)', () => {
    const wiped = make(() => [0, 0, 0, 0]);
    wiped.s.issue(1, W, H); wiped.s.poll();
    expect(wiped.results[0].slice(1)).toEqual([0, 0, 0]);
    const drawn = make(() => [0, 0, 0, 255]);
    drawn.s.issue(1, W, H); drawn.s.poll();
    expect(drawn.results[0][3]).toBe(1);
  });

  it('a lit patch is seen: the grid spans the whole canvas, SAMPLE_ROWS x SAMPLE_COLS samples', () => {
    const { s, results } = make((x, y) => (x < W / 2 && y < H / 2 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    s.issue(1, W, H); s.poll();
    expect(results[0][1]).toBeCloseTo(0.25, 1); // a quarter of the screen
    expect(results[0][2]).toBeCloseTo(1, 5);
    expect(SAMPLE_ROWS * SAMPLE_COLS).toBe(256);
  });

  it('reads SAMPLE_ROWS thin rows, spread evenly, into the pack buffer: never a synchronous full-canvas read', () => {
    const { gl, s } = make(() => [1, 2, 3, 255]);
    s.issue(1, W, H);
    expect(gl.rowsRead).toHaveLength(SAMPLE_ROWS);
    for (const r of gl.rowsRead) expect(r).toMatchObject({ x: 0, w: W, h: 1 });
    const ys = gl.rowsRead.map((r) => r.y);
    expect(new Set(ys).size).toBe(SAMPLE_ROWS);
    expect(ys[0]).toBeLessThan(H / SAMPLE_ROWS);
    expect(ys[SAMPLE_ROWS - 1]).toBeGreaterThan(H - H / SAMPLE_ROWS - 1);
    expect(gl.rowsRead.map((r) => r.offset)).toEqual(Array.from({ length: SAMPLE_ROWS }, (_, i) => i * W * 4));
    // bounded work per frame: no allocation or full-frame read call exists on the fake; the fence is queued after the reads
    const names = gl.calls.filter((c) => !c.startsWith('bindBuffer'));
    expect(names).toEqual(['createBuffer', 'bufferData', ...Array(SAMPLE_ROWS).fill('readPixels'), 'fenceSync']);
  });

  it('the result arrives only once the fence has signalled, and the pipeline is never waited on', () => {
    const { gl, s, results } = make(() => [200, 200, 200, 255]);
    gl.autoSignal = false;
    s.issue(7, W, H);
    s.poll();
    expect(results).toEqual([]);
    expect(s.inFlight).toBe(1);
    gl.signalAll();
    s.poll();
    expect(results.map((r) => r[0])).toEqual([7]);
    expect(gl.liveSyncs).toBe(0);
  });

  it('results come oldest first; a full ring of in-flight reads skips the new frame instead of stalling', () => {
    const { gl, s, results, skipped } = make(() => [90, 90, 90, 255]);
    gl.autoSignal = false;
    for (let f = 1; f <= SAMPLE_SLOTS + 2; f++) s.issue(f, W, H);
    expect(skipped).toEqual([SAMPLE_SLOTS + 1, SAMPLE_SLOTS + 2]);
    gl.signalAll();
    s.poll();
    expect(results.map((r) => r[0])).toEqual([1, 2, 3]);
    s.issue(9, W, H);
    expect(skipped).toHaveLength(2);
  });

  it('grows its buffer only when the canvas grows, and reads each frame at the size it was issued at', () => {
    const { gl, s, results } = make(() => [50, 60, 70, 255]);
    s.issue(1, 320, 200); s.poll();
    const after1 = gl.bufferDataCalls;
    s.issue(2, 320, 200); s.poll(); s.issue(3, 320, 200); s.poll(); s.issue(4, 320, 200); s.poll();
    expect(gl.bufferDataCalls).toBe(after1); // each result is polled before the next issue, so one slot is reused and never reallocated
    s.issue(5, 1280, 720); s.poll();
    expect(gl.bufferDataCalls).toBe(after1 + 1); // a wider canvas needs a bigger buffer: exactly one reallocation
    expect(results.map((r) => r[0])).toEqual([1, 2, 3, 4, 5]);
    for (const r of results) expect(r[1]).toBeCloseTo(luma709(50, 60, 70), 5);
  });

  it('a lost context abandons what is in flight, reports it skipped, and issues nothing', () => {
    const { gl, s, results, skipped } = make(() => [90, 90, 90, 255]);
    gl.autoSignal = false;
    s.issue(1, W, H);
    gl.lost = true;
    s.poll();
    expect(results).toEqual([]);
    expect(skipped).toEqual([1]);
    expect(s.issue(2, W, H)).toBe(false);
    expect(skipped).toEqual([1, 2]);
  });

  it('dispose frees its buffers and fences', () => {
    const { gl, s } = make(() => [1, 1, 1, 255]);
    gl.autoSignal = false;
    s.issue(1, W, H); s.issue(2, W, H);
    s.dispose();
    expect(gl.deleted).toEqual({ buffers: 2, syncs: 2 });
    expect(s.issue(3, W, H)).toBe(false);
  });
});

describe('overlay events', () => {
  class FakeMO {
    static all: FakeMO[] = [];
    observed: Array<{ target: unknown; init: unknown }> = [];
    disconnected = false;
    constructor(public cb: (r: MutationRecordLike[]) => void) { FakeMO.all.push(this); }
    observe(target: unknown, init: unknown) { this.observed.push({ target, init }); }
    disconnect() { this.disconnected = true; }
  }
  const el = (id: string, style: Record<string, string>) => ({ nodeType: 1, id, tagName: 'DIV', className: '', style: { ...style } });
  function make(children: unknown[] = []) {
    FakeMO.all = [];
    const log: Array<[string, unknown]> = [];
    const body = { children };
    const env = { doc: { body }, MutationObserver: FakeMO, viewport: () => ({ w: 1000, h: 800 }) } as unknown as OverlayEnv;
    const ow = new OverlayWatcher(env, (k, d) => log.push([k, d]));
    ow.start();
    const [childObs, attrObs] = [FakeMO.all[1], FakeMO.all[0]];
    return { ow, log, body, childObs, attrObs };
  }

  it('logs a full-screen overlay when it is added and removed, ignores a small fixed box', () => {
    const { log, childObs } = make();
    const tunnel = el('portal-space-tunnel', { position: 'fixed', width: '100%', height: '100%', opacity: '1' });
    const toast = el('toast', { position: 'fixed', width: '200px', height: '40px' });
    childObs.cb([{ type: 'childList', target: null, addedNodes: [tunnel, toast], removedNodes: [] }]);
    childObs.cb([{ type: 'childList', target: null, addedNodes: [], removedNodes: [tunnel] }]);
    expect(log.map(([k]) => k)).toEqual(['overlay-added', 'overlay-removed']);
    expect(log[0][1]).toMatchObject({ overlay: 'div#portal-space-tunnel' });
  });

  it('an overlay already in the page is tracked, and a style change that matters (opacity 0 to 1) is logged once', () => {
    const tunnel = el('portal-space-tunnel', { position: 'fixed', width: '100%', height: '100%', opacity: '0' });
    const { log, attrObs, ow } = make([tunnel]);
    expect(log.map(([k]) => k)).toEqual(['overlay-present']);
    tunnel.style.opacity = '1';
    attrObs.cb([{ type: 'attributes', target: tunnel, addedNodes: [], removedNodes: [] }]);
    attrObs.cb([{ type: 'attributes', target: tunnel, addedNodes: [], removedNodes: [] }]); // no change the second time
    expect(log.map(([k]) => k)).toEqual(['overlay-present', 'overlay-style']);
    expect(ow.shown()).toEqual([{ overlay: 'div#portal-space-tunnel', state: '||1' }]);
  });

  it('stop disconnects both observers; no MutationObserver means the log is simply off', () => {
    const { ow } = make();
    ow.stop();
    expect(FakeMO.all.every((m) => m.disconnected)).toBe(true);
    const off = new OverlayWatcher({ doc: { body: { children: [] } }, viewport: () => ({ w: 1, h: 1 }) }, () => undefined);
    expect(off.start()).toBe(false);
    expect(describeElement({ tagName: 'DIV', id: 'x', className: 'a b c' })).toBe('div#x.a.b');
  });
});

describe('off: nothing is installed', () => {
  it('the switch is off by default in both editions, and `=1` needs a URL-overrides page', () => {
    const base = { dreamWeave: true, urlOverrides: true, dreamWeaveDefault: false };
    expect(perfSwitchOn('blackframe', { ...base, search: '' })).toBe(false);
    expect(perfSwitchOn('blackframe', { ...base, dreamWeave: false, search: '' })).toBe(false);
    expect(perfSwitchOn('blackframe', { ...base, search: '?blackframe=1' })).toBe(true);
    expect(perfSwitchOn('blackframe', { ...base, urlOverrides: false, search: '?blackframe=1' })).toBe(false);
    expect(perfSwitchOn('blackframe', { ...base, search: '?blackframe=0' })).toBe(false);
  });

  it('a created but not enabled control touches nothing: no own render/skipDraw, no listener, no GL call, no microtask', () => {
    const rig = makeRig();
    const own = Object.getOwnPropertyNames(rig.sm).sort();
    expect(rig.control.on).toBe(false);
    for (let i = 0; i < 20; i++) rig.frame();
    expect(Object.getOwnPropertyNames(rig.sm).sort()).toEqual(own);
    expect(Object.prototype.hasOwnProperty.call(rig.sm, 'render')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(rig.sm, 'skipDraw')).toBe(false);
    expect(rig.sm.render).toBe(SceneManager.prototype.render);
    expect(rig.canvas.count() + rig.win.count() + rig.doc.count()).toBe(0);
    expect(rig.gl.calls).toEqual([]);
    expect(rig.microtasksQueued).toBe(0);
    expect(rig.renderer.renders).toBe(20); // the world still draws exactly as before
    expect(rig.control.incidents()).toEqual([]);
    expect(rig.control.stats()).toBeNull();
  });

  it('enable then disable puts everything back: the shadows are deleted, every listener removed, the GL objects freed', () => {
    const rig = makeRig();
    expect(rig.control.enable()).toBe(true);
    expect(rig.control.enable()).toBe(false); // already on
    expect(Object.prototype.hasOwnProperty.call(rig.sm, 'render')).toBe(true);
    expect(rig.canvas.count()).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) rig.frame();
    rig.control.disable();
    expect(Object.prototype.hasOwnProperty.call(rig.sm, 'render')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(rig.sm, 'skipDraw')).toBe(false);
    expect(rig.sm.render).toBe(SceneManager.prototype.render);
    expect(rig.canvas.count() + rig.win.count() + rig.doc.count()).toBe(0);
    expect(rig.gl.liveSyncs).toBe(0);
    const calls = rig.gl.calls.length;
    for (let i = 0; i < 5; i++) rig.frame();
    expect(rig.gl.calls.length).toBe(calls); // no GL work once off
    expect(rig.control.stats()?.frames).toBe(5); // what it recorded stays readable
  });

  it('the control exists without a renderer and enable() says no', () => {
    const rig = makeRig();
    rig.sm.renderer = null;
    expect(rig.control.enable()).toBe(false);
  });

  it('the wrapped render draws exactly as the plain one does (same calls, same order, same result), and rethrows what it throws', () => {
    const plain = makeRig();
    const wrapped = makeRig();
    wrapped.control.enable();
    for (let i = 0; i < 10; i++) { plain.frame(); wrapped.frame(); }
    expect(wrapped.renderer.renders).toBe(plain.renderer.renders);
    expect(wrapped.renderer.info.render.frame).toBe(plain.renderer.info.render.frame);
    wrapped.renderer.throwOnRender = true;
    expect(() => wrapped.sm.render()).toThrow('shader exploded');
  });
});

describe('on: the page wiring on the real SceneManager', () => {
  function warmed(frames = 60) {
    const rig = makeRig();
    rig.control.enable();
    rig.scene.color = [140, 150, 160, 255];
    for (let i = 0; i < frames; i++) rig.frame();
    return rig;
  }

  it('records every drawn frame with its facts, schedules one microtask per frame, and reads the canvas a frame or two late', () => {
    const rig = warmed(10);
    expect(rig.microtasksQueued).toBe(10);
    const rows = rig.control.recent(5);
    expect(rows).toHaveLength(5);
    for (const r of rows) expect(r).toMatchObject({ worldDrawn: true, skip: 'drawn', calls: 120, triangles: 50000, canvas: '640x360', dpr: 1, gfx: 'none' });
    expect(rows[0].flags).toContain('canvasVisible');
    const luma = luma709(140, 150, 160);
    expect(rows[0].mean).toBeCloseTo(luma, 3);
    expect(rows[rows.length - 1].mean).toBeNull(); // the newest read has not landed yet
    expect(rig.control.stats()?.lumaResults).toBeGreaterThanOrEqual(8);
    expect(rig.control.incidents()).toEqual([]);
  });

  it('END TO END, the recon mechanism: a pixel-ratio step AFTER the draw wipes the frame, and the watcher sees the black frame and the resize', () => {
    const rig = warmed(60);
    // Dynamic resolution applies its step at the end of frameStep, after sceneManager.render(): the canvas is resized in the same task.
    let wiped = false;
    rig.gl.frame = () => (wiped ? [0, 0, 0, 255] : rig.scene.color);
    rig.frame({ between: () => { rig.canvas.width = 480; rig.canvas.height = 270; wiped = true; } });
    wiped = false;
    for (let i = 0; i < 6; i++) rig.frame();
    const [inc] = rig.control.incidents();
    expect(inc.kind).toBe('black-frame');
    const row = inc.before[inc.before.length - 1];
    expect(row.flags).toContain('RESIZED_AFTER_DRAW');
    expect(row).toMatchObject({ mean: 0, worldDrawn: true, canvas: '480x270' });
    expect(rig.warns).toHaveLength(1);
    expect(rig.warns[0]).toContain('RESIZED_AFTER_DRAW');
  });

  it('a window resize BEFORE the draw is flagged but is not a wipe: the frame is drawn at the new size and reads bright', () => {
    const rig = warmed(60);
    rig.canvas.width = 800; rig.canvas.height = 450; // the resize handler ran before this rAF callback
    rig.frame();
    rig.frame();
    expect(rig.control.recent(2)[0].flags).toContain('resizedBeforeDraw');
    expect(rig.control.recent(2)[0].flags).not.toContain('RESIZED_AFTER_DRAW');
    expect(rig.control.incidents()).toEqual([]);
  });

  it('a plain dark frame is not an incident, a black one after bright is, and a skipped frame is never read as black', () => {
    const rig = warmed(60);
    rig.frame({ skip: 'portal' }); // the canvas is not redrawn, so nothing is sampled: never a false black
    rig.page.worldHidden = false; rig.page.covering = false;
    rig.scene.color = [0, 0, 0, 255];
    rig.frame();
    rig.scene.color = [140, 150, 160, 255];
    for (let i = 0; i < 5; i++) rig.frame();
    const kinds = rig.control.incidents().map((i) => i.kind);
    expect(kinds).toEqual(['black-frame']);
    const skipped = rig.control.recent(12).find((r) => r.skip === 'portal-space');
    expect(skipped).toBeTruthy();
    expect(skipped?.mean).toBeNull();
    expect(skipped?.flags).toEqual(expect.arrayContaining(['portalCovering', 'worldHiddenByPortal']));
  });

  it('the skip paths are named: canvas hidden, portal space; and the hidden tab background beat is counted, not recorded', () => {
    const rig = warmed(5);
    rig.canvas.style.visibility = 'hidden';
    rig.frame();
    rig.canvas.style.visibility = 'visible';
    rig.frame({ skip: 'portal' });
    rig.page.worldHidden = false; rig.page.covering = false;
    const before = rig.control.stats()!.frames;
    rig.frame({ skip: 'beat' });
    rig.doc.visibilityState = 'visible';
    const s = rig.control.stats()!;
    expect(s.frames).toBe(before);
    expect(s.backgroundBeats).toBe(1);
    expect(s.skips).toMatchObject({ drawn: 5, 'canvas-hidden': 1, 'portal-space': 1 });
  });

  it('a frame where the world did not draw but renderer.render did (a warm pass, a clear) is an incident while the canvas is on screen', () => {
    const rig = warmed(60);
    rig.frame({ skip: 'warm' });
    const [inc] = rig.control.incidents();
    expect(inc.kind).toBe('skipped-draw-clear');
    expect(inc.before[inc.before.length - 1].flags).toContain('NON_WORLD_RENDER');
  });

  it('...and is not one under the opaque portal tunnel (the warm-up runs there on purpose)', () => {
    const rig = warmed(60);
    rig.page.covering = true; rig.page.worldHidden = true;
    rig.frame({ skip: 'warm' });
    expect(rig.control.incidents()).toEqual([]);
  });

  it('a throwing draw is an incident, and the exception still reaches the caller', () => {
    const rig = warmed(10);
    rig.renderer.throwOnRender = true;
    expect(() => rig.sm.render()).toThrow('shader exploded');
    rig.runMicrotasks();
    rig.renderer.throwOnRender = false;
    const [inc] = rig.control.incidents();
    expect(inc.kind).toBe('draw-threw');
    expect(inc.before[inc.before.length - 1]).toMatchObject({ worldDrawn: false, skip: 'threw' });
  });

  it('context loss and restore, visibility changes and window resizes land in the event log, and a lost context skips the read', () => {
    const rig = warmed(10);
    rig.canvas.listeners.get('webglcontextlost')!.forEach((f) => f());
    rig.gl.lost = true;
    rig.frame();
    rig.gl.lost = false;
    rig.canvas.listeners.get('webglcontextrestored')!.forEach((f) => f());
    rig.doc.visibilityState = 'hidden';
    rig.doc.listeners.get('visibilitychange')!.forEach((f) => f());
    rig.doc.visibilityState = 'visible';
    rig.win.listeners.get('resize')!.forEach((f) => f());
    expect(rig.control.events().map((e) => e.kind)).toEqual(['watcher-on', 'context-lost', 'context-restored', 'visibility', 'window-resize']);
    expect(rig.control.recent(11).some((r) => r.flags.includes('CONTEXT_LOST'))).toBe(true);
  });

  it('portal / teleport state changes are events, and the state rides in every frame row', () => {
    const rig = warmed(5);
    rig.page.busy = true; rig.page.state = 2;
    rig.frame();
    const e = rig.control.events().filter((x) => x.kind === 'portal');
    expect(e).toHaveLength(1);
    expect(e[0].detail).toMatchObject({ teleportBusy: true, state: 2 });
    const r = rig.control.recent(1)[0];
    expect(r.portalState).toBe(2);
    expect(r.flags).toContain('teleportBusy');
  });

  it('a Enhanced pipeline target (re)allocation this frame is flagged, and the sampling cost is recorded per frame', () => {
    const rig = warmed(5);
    rig.page.epoch = 1;
    rig.frame();
    expect(rig.control.recent(1)[0].flags).toContain('targetAlloc');
    expect(rig.control.stats()!.sampleCostUs.n).toBeGreaterThan(0);
  });

  it('the export names what it saw and holds no URL (a tool URL carries a login)', () => {
    const rig = warmed(60);
    rig.frame({ between: () => { rig.canvas.width = 480; } });
    for (let i = 0; i < 4; i++) rig.frame();
    const json = rig.control.exportJson();
    expect(() => JSON.parse(json)).not.toThrow();
    expect(json).not.toMatch(/password|account=|bridge=/i);
  });

  it('with the sampler out of pack slots the frame is marked sampleSkipped and no luminance is awaited', () => {
    const rig = makeRig();
    rig.control.enable();
    rig.gl.autoSignal = false;
    for (let i = 0; i < SAMPLE_SLOTS + 2; i++) { rig.sm.render(); rig.runMicrotasks(); }
    const rows = rig.control.recent(SAMPLE_SLOTS + 2);
    expect(rows.slice(-2).every((r) => r.flags.includes('sampleSkipped'))).toBe(true);
    expect(rows.slice(0, SAMPLE_SLOTS).some((r) => r.flags.includes('sampleSkipped'))).toBe(false);
  });
});

describe('review fixes (PR #340): the sampler survives a context restore and a throwing read', () => {
  function sampler(gl: FakeGL) {
    const results: Array<[number, number]> = [];
    const skipped: number[] = [];
    const s: PboRowSampler = new PboRowSampler(gl, (n) => results.push([n, s.mean]), (n) => skipped.push(n));
    return { s, results, skipped };
  }

  it('contextLost() forgets the dead context: reads in flight are reported skipped, and the next read gets fresh buffers and fresh pixels', () => {
    const gl = new FakeGL();
    gl.width = 320; gl.height = 200;
    gl.frame = () => [200, 200, 200, 255];
    const { s, results, skipped } = sampler(gl);
    s.issue(1, 320, 200); s.poll();
    gl.autoSignal = false;
    s.issue(2, 320, 200);
    expect(s.inFlight).toBe(1);
    s.contextLost();
    expect(skipped).toEqual([2]);
    expect(s.inFlight).toBe(0);
    gl.invalidateObjects(); // the restored context has none of the old objects
    gl.autoSignal = true;
    gl.frame = () => [0, 0, 0, 255];
    const before = gl.bufferDataCalls;
    s.issue(3, 320, 200); s.poll();
    expect(gl.bufferDataCalls).toBe(before + 1); // a new buffer, not the dead one's recorded capacity
    expect(results.map((r) => r[0])).toEqual([1, 3]);
    expect(results[1][1]).toBe(0); // not the pre-loss picture left in the scratch
  });

  it('a read that throws leaves PIXEL_PACK_BUFFER unbound, frees its slot and its fence, and the error still reaches the caller', () => {
    const gl = new FakeGL();
    gl.width = 320; gl.height = 200;
    const { s } = sampler(gl);
    s.issue(1, 320, 200);
    const real = gl.getBufferSubData.bind(gl);
    gl.getBufferSubData = () => { throw new Error('boom'); };
    expect(() => s.poll()).toThrow('boom');
    expect(gl.boundBuffer).toBeNull();
    expect(s.inFlight).toBe(0);
    expect(gl.liveSyncs).toBe(0);
    gl.getBufferSubData = real;
    expect(s.issue(2, 320, 200)).toBe(true);
    const rr = gl.readPixels.bind(gl);
    gl.readPixels = () => { throw new Error('read boom'); };
    expect(() => s.issue(3, 320, 200)).toThrow('read boom');
    expect(gl.boundBuffer).toBeNull();
    gl.readPixels = rr;
    expect(s.issue(4, 320, 200)).toBe(true); // the failed issue returned its slot
  });

  it('a read sized from the drawing buffer, not the canvas attribute: a clamped buffer is read inside its bounds', () => {
    const rig = makeRig({ width: 640, height: 360 });
    rig.control.enable();
    rig.gl.clampTo = { w: 400, h: 200 };
    for (let i = 0; i < 4; i++) rig.frame();
    expect(rig.gl.rowsRead.length).toBeGreaterThan(0);
    for (const r of rig.gl.rowsRead) {
      expect(r.x + r.w).toBeLessThanOrEqual(400);
      expect(r.y).toBeLessThan(200);
    }
    expect(rig.control.recent(3)[0].mean).toBeCloseTo(luma709(128, 128, 128), 3);
  });

  it('a context lost and restored between two frames (no frame saw it lost): the next black frame is still seen, not the old picture', () => {
    const rig = makeRig();
    rig.control.enable();
    rig.scene.color = [140, 150, 160, 255];
    for (let i = 0; i < 60; i++) rig.frame();
    rig.canvas.listeners.get('webglcontextlost')!.forEach((f) => f());
    rig.gl.invalidateObjects();
    rig.canvas.listeners.get('webglcontextrestored')!.forEach((f) => f());
    for (let i = 0; i < 30; i++) rig.frame();
    rig.scene.color = [0, 0, 0, 255];
    rig.frame();
    rig.scene.color = [140, 150, 160, 255];
    for (let i = 0; i < 6; i++) rig.frame();
    expect(rig.control.events().filter((e) => e.kind === 'watcher-error')).toEqual([]);
    expect(rig.control.incidents().map((i) => i.kind)).toEqual(['black-frame']);
  });

  it('a loss seen by frames, then a restore: reads skipped while lost, fresh buffers after, the old picture never re-reported', () => {
    const rig = makeRig();
    rig.control.enable();
    rig.scene.color = [140, 150, 160, 255];
    for (let i = 0; i < 40; i++) rig.frame();
    rig.canvas.listeners.get('webglcontextlost')!.forEach((f) => f());
    rig.gl.lost = true;
    rig.frame(); rig.frame();
    rig.gl.invalidateObjects();
    rig.gl.lost = false;
    rig.canvas.listeners.get('webglcontextrestored')!.forEach((f) => f());
    rig.scene.color = [0, 0, 0, 255]; // black from the first frame after the restore
    for (let i = 0; i < 6; i++) rig.frame();
    const rows = rig.control.recent(6);
    expect(rows.filter((r) => r.mean !== null).every((r) => r.mean === 0)).toBe(true);
    expect(rows.some((r) => r.mean === 0)).toBe(true);
    expect(rig.control.events().filter((e) => e.kind === 'watcher-error')).toEqual([]);
  });
});

describe('review fixes (PR #340): the read-back is collected at the START of the next frame', () => {
  it('every frame: the finished reads are collected before the draw, nothing waits after it, and no wait ever has a timeout', () => {
    const rig = makeRig();
    rig.control.enable();
    const realRender = rig.renderer.render;
    rig.renderer.render = ((s: THREE.Object3D, c: THREE.Camera) => { rig.gl.calls.push('DRAW'); realRender(s, c); }) as typeof realRender;
    for (let i = 0; i < 8; i++) rig.frame();
    rig.gl.calls.length = 0;
    rig.gl.waitArgs.length = 0;
    rig.frame();
    const calls = rig.gl.calls;
    const draw = calls.indexOf('DRAW');
    expect(draw).toBeGreaterThan(0);
    expect(calls.slice(0, draw)).toEqual(expect.arrayContaining(['clientWaitSync', 'getBufferSubData', 'deleteSync']));
    expect(calls.slice(draw)).not.toContain('clientWaitSync');
    expect(calls.slice(draw)).not.toContain('getBufferSubData');
    expect(calls.slice(draw)).toContain('readPixels'); // this frame's own read is queued after the draw
    expect(rig.gl.waitArgs.length).toBeGreaterThan(0);
    for (const [, timeout] of rig.gl.waitArgs) expect(timeout).toBe(0);
  });

  it('a result that lands frames late is still attributed to the frame it was read for', () => {
    const rig = makeRig();
    rig.control.enable();
    rig.gl.autoSignal = false;
    const shades: number[] = [];
    for (let i = 0; i < 12; i++) {
      const v = 40 + i * 15;
      shades.push(v);
      rig.scene.color = [v, v, v, 255];
      rig.sm.render();
      rig.runMicrotasks();
      if (i % 3 === 2) rig.gl.signalAll(); // the GPU catches up every third frame
    }
    rig.gl.signalAll();
    rig.sm.render(); rig.runMicrotasks(); // the next frame's start collects the rest
    const rows = rig.control.recent(13).slice(0, 12);
    rows.forEach((r, i) => { if (r.mean !== null) expect(r.mean).toBeCloseTo(luma709(shades[i], shades[i], shades[i]), 3); });
    expect(rows.filter((r) => r.mean !== null).length).toBeGreaterThanOrEqual(9);
  });
});

describe('review fixes (PR #340): dynamic-resolution facts, observation only', () => {
  function withDr() {
    const rig = makeRig();
    const dr = { changes: 0, sheds: 0, restores: 0, ratio: 1, distanceSteps: 0, atRatioFloor: false };
    (rig.sm as unknown as { dynamicResolution: unknown }).dynamicResolution = dr;
    const original = rig.renderer.setPixelRatio;
    rig.control.enable();
    rig.scene.color = [140, 150, 160, 255];
    for (let i = 0; i < 60; i++) rig.frame();
    return { rig, dr, original };
  }

  it('a step applied after the draw with the SAME canvas size is flagged (drApplied, PIXEL_RATIO_AFTER_DRAW), counted, and carried into the incident', () => {
    const { rig, dr } = withDr();
    let wiped = false;
    rig.gl.frame = () => (wiped ? [0, 0, 0, 255] : rig.scene.color);
    rig.frame({ between: () => { dr.changes++; dr.distanceSteps = 1; rig.renderer.setPixelRatio(1); wiped = true; } });
    wiped = false;
    for (let i = 0; i < 6; i++) rig.frame();
    const [inc] = rig.control.incidents();
    expect(inc.kind).toBe('black-frame');
    const row = inc.before[inc.before.length - 1];
    expect(row.flags).toEqual(expect.arrayContaining(['drApplied', 'PIXEL_RATIO_AFTER_DRAW']));
    expect(row.flags).not.toContain('RESIZED_AFTER_DRAW'); // the size did not change: the new flag is the only evidence
    expect(row).toMatchObject({ drChanges: 1, drDistance: 1, pixelRatioCalls: 1 });
    expect(inc.context).toMatchObject({ pixelRatioCalls: 1, dynamicResolution: { changes: 1, distanceSteps: 1, ratio: 1 } });
    expect(rig.control.recent(3)[0].flags).not.toContain('drApplied'); // later frames are clean
  });

  it('a draw-distance-only step (changes moved, no setPixelRatio call) sets drApplied but not the pixel-ratio flag', () => {
    const { rig, dr } = withDr();
    rig.frame({ between: () => { dr.changes++; dr.distanceSteps = 2; } });
    const row = rig.control.recent(1)[0];
    expect(row.flags).toContain('drApplied');
    expect(row.flags).not.toContain('PIXEL_RATIO_AFTER_DRAW');
  });

  it('a setPixelRatio made before the draw (a window resize) is counted but is not an after-draw call', () => {
    const { rig } = withDr();
    rig.renderer.setPixelRatio(1);
    rig.frame();
    const row = rig.control.recent(1)[0];
    expect(row.pixelRatioCalls).toBe(1);
    expect(row.flags).not.toContain('PIXEL_RATIO_AFTER_DRAW');
  });

  it('the observer calls straight through with the same argument, and disable() puts the original back', () => {
    const { rig, original } = withDr();
    const before = rig.renderer.pixelRatioCalls;
    rig.renderer.setPixelRatio(0.75);
    expect(rig.renderer.pixelRatioCalls).toBe(before + 1);
    rig.control.disable();
    expect(rig.renderer.setPixelRatio).toBe(original);
  });
});

describe('review fixes (PR #340): a watcher error never reaches the game', () => {
  function warmedRig() {
    const rig = makeRig();
    rig.control.enable();
    for (let i = 0; i < 6; i++) rig.frame();
    return rig;
  }

  it('a throwing read is logged as an event and warned once; the frame loop carries on and the pack binding is restored', () => {
    const rig = warmedRig();
    rig.gl.getBufferSubData = () => { throw new Error('driver said no'); };
    expect(() => { rig.frame(); rig.frame(); }).not.toThrow();
    expect(rig.gl.boundBuffer).toBeNull();
    const errs = rig.control.events().filter((e) => e.kind === 'watcher-error');
    expect(errs.length).toBeGreaterThan(0);
    expect(JSON.stringify(errs[0].detail)).toContain('driver said no');
    expect(rig.warns.filter((w) => w.includes('watcher error'))).toHaveLength(1);
    expect(rig.control.on).toBe(true);
  });

  it('a throw in the end-of-frame path (the read being queued) is caught too: the game still renders, the binding is restored and later frames are recorded', () => {
    const rig = warmedRig();
    const framesBefore = rig.control.stats()!.frames;
    rig.gl.readPixels = () => { throw new Error('readPixels exploded'); };
    expect(() => { rig.frame(); rig.frame(); }).not.toThrow();
    expect(rig.gl.boundBuffer).toBeNull();
    expect(rig.control.events().some((e) => e.kind === 'watcher-error' && JSON.stringify(e.detail).includes('readPixels exploded'))).toBe(true);
    expect(rig.control.stats()!.frames).toBe(framesBefore + 2);
    expect(rig.control.on).toBe(true);
  });

  it('after MAX_CONSECUTIVE_ERRORS frames in a row with an error it switches itself off, says so once, and keeps its incidents', () => {
    const rig = warmedRig();
    rig.gl.getBufferSubData = () => { throw new Error('still broken'); };
    for (let i = 0; i < 12; i++) rig.frame();
    expect(rig.control.on).toBe(false);
    expect(rig.warns.filter((w) => w.includes('switched off'))).toHaveLength(1);
    expect(Object.prototype.hasOwnProperty.call(rig.sm, 'render')).toBe(false); // every hook is gone
    expect(rig.canvas.count() + rig.win.count() + rig.doc.count()).toBe(0);
    expect(() => rig.sm.render()).not.toThrow();
  });

  it('an error-free frame in between resets the streak', () => {
    const rig = warmedRig();
    const real = rig.gl.getBufferSubData.bind(rig.gl);
    for (let round = 0; round < 4; round++) {
      rig.gl.getBufferSubData = () => { throw new Error('flaky'); };
      for (let i = 0; i < 3; i++) rig.frame();
      rig.gl.getBufferSubData = real;
      for (let i = 0; i < 3; i++) rig.frame();
    }
    expect(rig.control.on).toBe(true);
  });
});

describe('review fixes (PR #340): a new session starts the baseline clean (watcher level)', () => {
  it('beginSession(): a black frame right after it has no baseline, however bright the frames before it were; a real one later still fires', () => {
    const { w, frame, many } = feeder();
    many(60, 0.5);
    w.beginSession();
    frame(0, 0);
    expect(w.incidents()).toEqual([]);
    many(40, 0.5);
    frame(0, 0);
    many(2, 0.5);
    expect(w.incidents().map((i) => i.kind)).toEqual(['black-frame']);
  });

  it('beginSession() also clears the cooldown, so a black frame in the new session is not swallowed by the old one', () => {
    const { w, frame, many } = feeder();
    many(60, 0.5);
    frame(0, 0);
    many(2, 0.5);
    expect(w.incidents()).toHaveLength(1); // cooldown now runs 60 frames
    w.beginSession();
    many(40, 0.5);
    frame(0, 0);
    many(2, 0.5);
    expect(w.incidents()).toHaveLength(2);
  });
});

describe('review fixes (PR #340): enable() after disable() keeps the earlier incidents', () => {
  function blackFrameOnce(rig: ReturnType<typeof makeRig>) {
    rig.scene.color = [140, 150, 160, 255];
    for (let i = 0; i < 40; i++) rig.frame();
    rig.scene.color = [0, 0, 0, 255];
    rig.frame();
    rig.scene.color = [140, 150, 160, 255];
    for (let i = 0; i < 4; i++) rig.frame();
  }

  it('the first incident survives a disable/enable, an incident still collecting after-frames is frozen by the disable, and ids continue', () => {
    const rig = makeRig();
    rig.control.enable();
    blackFrameOnce(rig);
    expect(rig.control.incidents()).toHaveLength(1);
    expect(rig.control.incidents()[0].complete).toBe(false); // 60 after-frames not yet in
    rig.control.disable();
    expect(rig.control.incidents()).toHaveLength(1);
    expect(rig.control.incidents()[0].complete).toBe(true);
    expect(rig.control.on).toBe(false);
    rig.control.enable();
    expect(rig.control.incidents()).toHaveLength(1);
    blackFrameOnce(rig);
    const ids = rig.control.incidents().map((i) => i.id);
    expect(ids).toEqual([1, 2]);
    expect(JSON.parse(rig.control.exportJson()).incidents).toHaveLength(2);
  });

  it('acgl2 threeOff: a world frame acgl2 drew counts as drawn although three\'s own frame counter never moved, so a black one is still an incident', () => {
    const rig = makeRig();
    rig.control.enable();
    // three renders nothing under threeOff: the fake renderer's counter stays put and the page's own frame counter is the only sign of a draw.
    rig.renderer.render = () => { rig.renderer.renders++; noteThreeOffFrame(); };
    blackFrameOnce(rig);
    expect(rig.control.incidents()).toHaveLength(1);
    expect(rig.renderer.info.render.frame).toBe(0);
  });

  it('the baseline never reaches back across a disable: black right after a re-enable is "startup black", not an incident', () => {
    const rig = makeRig();
    rig.control.enable();
    rig.scene.color = [140, 150, 160, 255];
    for (let i = 0; i < 60; i++) rig.frame();
    rig.control.disable();
    rig.control.enable();
    rig.scene.color = [0, 0, 0, 255];
    for (let i = 0; i < 6; i++) rig.frame();
    expect(rig.control.incidents()).toEqual([]);
  });
});

describe('GfxPipeline.allocEpoch (the watcher reads it; nothing in the pipeline does)', () => {
  function fakeRenderer(w: number, h: number) {
    return {
      info: { autoReset: true, render: { calls: 0, triangles: 0, points: 0, lines: 0, frame: 0 } },
      autoClear: true, toneMapping: THREE.NoToneMapping as THREE.ToneMapping, target: null as THREE.WebGLRenderTarget | null, w, h,
      getRenderTarget() { return this.target; }, setRenderTarget(t: THREE.WebGLRenderTarget | null) { this.target = t; },
      clear() { /* none */ }, render() { this.info.render.frame++; },
      getDrawingBufferSize(v: THREE.Vector2) { return v.set(this.w, this.h); },
    };
  }
  it('moves when targets are allocated, on a size change and on dispose; stays put on a steady frame', () => {
    const r = fakeRenderer(800, 600);
    const p = new GfxPipeline({ scene: () => new THREE.Scene(), camera: () => new THREE.PerspectiveCamera(), state: () => ({ chosen: 'low', active: 'low', effects: {} as never, chosenEffects: {} as never }) });
    const draw = () => undefined;
    expect(p.allocEpoch).toBe(0);
    p.renderFrame(r as unknown as THREE.WebGLRenderer, draw);
    const first = p.allocEpoch;
    expect(first).toBeGreaterThan(0);
    p.renderFrame(r as unknown as THREE.WebGLRenderer, draw);
    expect(p.allocEpoch).toBe(first);
    r.w = 640; r.h = 480;
    p.renderFrame(r as unknown as THREE.WebGLRenderer, draw);
    expect(p.allocEpoch).toBeGreaterThan(first);
    const before = p.allocEpoch;
    p.dispose();
    expect(p.allocEpoch).toBeGreaterThan(before);
  });
});

describe('/perfview blackframes', () => {
  function deps(bf: PerfViewDeps['blackFrames']): { deps: PerfViewDeps; printed: string[]; files: Array<{ name: string; text: string }> } {
    const printed: string[] = [];
    const files: Array<{ name: string; text: string }> = [];
    return {
      printed, files,
      deps: {
        isStaff: () => false, diagnosticsOn: () => true, read: () => null, now: () => new Date(Date.UTC(2026, 11, 8, 1, 2, 3)),
        download: (name, text) => files.push({ name, text }), print: (l) => printed.push(l), blackFrames: bf,
      },
    };
  }
  it('prints the incident lines to chat and downloads the JSON through the same path as `save`', () => {
    const d = deps(() => ({ lines: ['Black-frame watcher on: 61 frames, 1 incident(s).', '#1 black-frame at frame 61'], json: '{"a":1}' }));
    expect(perfViewChatHandled('/perfview blackframes', d.deps)).toBe(true);
    expect(d.printed).toEqual(['Black-frame watcher on: 61 frames, 1 incident(s).', '#1 black-frame at frame 61']);
    expect(d.files).toEqual([{ name: 'dwblackframes-2026-12-08T01-02-03-000Z.json', text: '{"a":1}\n' }]);
  });
  it('says so when the page has no watcher, and stays unrecognised off diagnostics pages like the rest of /perfview', () => {
    const none = deps(() => null);
    expect(perfViewChatHandled('/perfview blackframes', none.deps)).toBe(true);
    expect(none.printed[0]).toMatch(/not on this page/);
    expect(none.files).toEqual([]);
    const absent = deps(undefined);
    expect(perfViewChatHandled('/perfview blackframes', absent.deps)).toBe(true);
    const off = deps(() => ({ lines: [], json: '{}' }));
    off.deps.diagnosticsOn = () => false;
    expect(perfViewChatHandled('/perfview blackframes', off.deps)).toBe(false);
    expect(vi.isMockFunction(off.deps.print)).toBe(false);
  });
  it('a bad subcommand still prints the usage, which now names blackframes', () => {
    const d = deps(undefined);
    expect(perfViewChatHandled('/perfview nonsense', d.deps)).toBe(true);
    expect(d.printed[0]).toMatch(/blackframes/);
  });
});
