/**
 * acgl2 hover highlight (prototype, core half): `Acgl2.setHighlight` packs up to four objects' part-row ranges, a colour, a strength, a style lane and a pulse rate into the std140 `Highlight`
 * block, and the `mesh` and `cell` programs tint the hovered parts from uniforms alone (the owner kept the tint only: any nonzero style is the tint, glow and rim were dropped). Each link is pinned where it can break:
 *   1. the block's layout: the packer's golden bytes, the GLSL declaration's std140 size and offsets against the packer's constants, dead handles dropped, off states canonical, the binding unique and well under 24;
 *   2. the real path: `Acgl2.setHighlight` on a real world resolves the handles through `DynamicParts.rowsOf` and uploads the right 64 bytes, only when they change, and allocates nothing;
 *   3. the vertex test: the SHIPPED `hlHit` text (cut from the generated program source and evaluated by tests/_harness/glslEval.ts), at first - 1, first, end - 1 and end of every range, fed by the packer's own bytes;
 *   4. the fragment tint: the SHIPPED `hlTint` / `hlPulse`, cut from the generated mesh and cell fragments, against a TS mirror, with style 0 (and an unhovered part) returning its input unchanged and a positive control that the tint changes it.
 *   5. the tint's headroom: the SHIPPED `hlCeil` and the SHIPPED colour calls of the `cell` and `mesh` fragments (the call expressions cut from the generated sources and evaluated), so a hovered fragment indoors (ceiling 1.0) keeps the tint instead of clipping it.
 * What this file cannot see: the one-line call site in `main` (the tint line) is pinned by `preHighlight`, which the program-text pins in verify-acgl2-detail-fade, -foliage-sway and -vivid-grade run, and
 * which fails when that line is missing or duplicated; the programs' compile and link are the GL smokes'.
 */
import { describe, expect, it, vi } from 'vitest';
import * as units from '../packages/acgl2/src/gl/Units.js';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { HIGHLIGHT_BYTES, HIGHLIGHT_MAX_HANDLES, HIGHLIGHT_WORD, HighlightBlock, HighlightUbo, type HighlightRows } from '../packages/acgl2/src/gl/Highlight.js';
import { GLSL_HIGHLIGHT_BLOCK } from '../packages/acgl2/src/shaders/common.js';
import { PIPE_MESH_OPAQUE } from '../packages/acgl2/src/index.js';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { glslFunction, type GVal } from './_harness/glslEval.ts';
import { addChain, addMesh, frame, makeRec, rig, type Rig } from './_harness/acgl2WorldRig.ts';
import { CONTROL_MIN_BYTES_PER_FRAME, allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const PARAMS = { partsPerRow: 64, surfacesPerRow: 64 };

/** A rows table standing in for DynamicParts: handle -> [first, count]. */
const table = (m: Record<number, [number, number]>): HighlightRows => ({
  rowsOf(h, out) { const e = m[h]; if (!e) return false; out.first = e[0]; out.count = e[1]; return true; },
});
const floatsOf = (ints: Int32Array): Float32Array => new Float32Array(ints.buffer, ints.byteOffset, ints.length);

describe('the Highlight block layout: one definition in the packer, agreed by the GLSL declaration', () => {
  it('golden bytes: four handles, ranges in order in ivec4 u_hlRange[2], the look at byte 32, the params at byte 48', () => {
    const blk = new HighlightBlock();
    const rows = table({ 7: [0, 3], 8: [3, 2], 9: [10, 1], 10: [20, 4] });
    expect(blk.pack(rows, Int32Array.of(7, 8, 9, 10), 4, 3, 1, 0.9, 0.25, 0.5, 2)).toBe(4); // style 3: any nonzero style is the tint, written as 1
    expect([...blk.ints.subarray(0, 8)]).toEqual([0, 3, 3, 5, 10, 11, 20, 24]);
    expect([...floatsOf(blk.ints).subarray(8, 12)]).toEqual([1, Math.fround(0.9), 0.25, 0.5]); // rgb, strength
    expect([...floatsOf(blk.ints).subarray(12, 16)]).toEqual([1, 2, 0, 0]); // style, pulseHz, unused, unused
    expect(blk.bytes.byteLength).toBe(HIGHLIGHT_BYTES);
    expect(HIGHLIGHT_BYTES).toBe(64);
    expect([HIGHLIGHT_WORD.ranges * 4, HIGHLIGHT_WORD.look * 4, HIGHLIGHT_WORD.params * 4]).toEqual([0, 32, 48]);
  });
  it('the GLSL declaration is a std140 block of exactly those members and size (an ivec4 array element takes 16, so ivec4[2] is 32)', () => {
    const members = [...GLSL_HIGHLIGHT_BLOCK.matchAll(/^\s*(ivec4|vec4)\s+(\w+)(?:\[(\d+)\])?;/gm)].map((m) => ({ type: m[1], name: m[2], count: m[3] === undefined ? 1 : Number(m[3]) }));
    expect(members.map((m) => m.name)).toEqual(['u_hlRange', 'u_hlLook', 'u_hlParams']);
    let off = 0; const at: Record<string, number> = {};
    for (const m of members) { at[m.name] = off; off += 16 * m.count; } // every member is a 16-byte vec4 or ivec4: std140 puts an array element on a 16-byte stride too
    expect(off).toBe(HIGHLIGHT_BYTES);
    expect([at.u_hlRange, at.u_hlLook, at.u_hlParams]).toEqual([HIGHLIGHT_WORD.ranges * 4, HIGHLIGHT_WORD.look * 4, HIGHLIGHT_WORD.params * 4]);
    expect(HIGHLIGHT_MAX_HANDLES * 2 * 4).toBe(members[0].count * 16); // four [first, end) pairs of 4-byte ints fill the array
    expect(GLSL_HIGHLIGHT_BLOCK).toContain('layout(std140) uniform Highlight');
  });
  it('the binding is unique among the UBO bindings, and every binding is well under the WebGL2 minimum of 24', () => {
    const all = Object.entries(units).filter(([k]) => k.startsWith('UBO_BINDING_')) as Array<[string, number]>;
    expect(all.map(([k]) => k).sort()).toEqual(['UBO_BINDING_FRAME', 'UBO_BINDING_GRASS', 'UBO_BINDING_HIGHLIGHT', 'UBO_BINDING_LIGHTS', 'UBO_BINDING_WATER']);
    expect(new Set(all.map(([, v]) => v)).size).toBe(all.length);
    expect(Math.max(...all.map(([, v]) => v))).toBeLessThan(24 / 2);
    expect(units.UBO_BINDING_HIGHLIGHT).toBe(4);
  });
  it('dead handles are dropped and do not take a range; extra handles beyond four and beyond n are ignored; the live ones keep their order', () => {
    const blk = new HighlightBlock();
    const rows = table({ 1: [4, 2], 3: [8, 1], 5: [12, 3], 6: [20, 2], 7: [30, 1] });
    expect(blk.pack(rows, Int32Array.of(1, 2, 3, 5, 6, 7), 6, 1, 1, 1, 0, 1, 0)).toBe(3); // only the first four handles are read: 1, 2 (dead), 3, 5
    expect([...blk.ints.subarray(0, 8)]).toEqual([4, 6, 8, 9, 12, 15, 0, 0]); // 6 and 7 are beyond the four and ignored even though they are live
    expect(blk.pack(rows, Int32Array.of(1, 2, 3), 2, 1, 1, 1, 0, 1, 0)).toBe(1); // n = 2 reads 1 and 2 only
    expect([...blk.ints.subarray(0, 8)]).toEqual([4, 6, 0, 0, 0, 0, 0, 0]);
    expect(blk.pack(rows, Int32Array.of(1, 3), 9, 1, 1, 1, 0, 1, 0)).toBe(2); // n past the array length is clamped to it
    expect(blk.pack(rows, Int32Array.of(2, 4), 2, 1, 1, 1, 0, 1, 0)).toBe(0); // every handle dead
    expect([...blk.ints]).toEqual(new Array(16).fill(0));
  });
  it('every "nothing to show" request packs the same all-zero block, whatever colour and pulse it carried', () => {
    const blk = new HighlightBlock();
    const rows = table({ 1: [4, 2] });
    const zero = new Array(16).fill(0);
    const off: Array<[string, number, number, number, number, number, number]> = [ // [why, n, style, strength, r, pulse, handle count]
      ['n = 0', 0, 1, 1, 1, 3, 1], ['n < 0', -1, 1, 1, 1, 3, 1], ['n NaN', NaN, 1, 1, 1, 3, 1], ['style 0', 1, 0, 1, 1, 3, 1], ['style NaN', 1, NaN, 1, 1, 3, 1], ['strength 0', 1, 2, 0, 1, 3, 1], ['strength -1', 1, 2, -1, 1, 3, 1], ['strength NaN', 1, 2, NaN, 1, 3, 1], ['strength Inf', 1, 2, Infinity, 1, 3, 1],
    ];
    for (const [why, n, style, strength, r, pulse] of off) {
      expect(blk.pack(rows, Int32Array.of(1), n, style, r, 0.5, 0.5, strength, pulse), why).toBe(0);
      expect([...blk.ints], why).toEqual(zero);
    }
    // control: the same call with a real style and strength writes something, so the zeros above are the off rule and not a broken packer
    expect(blk.pack(rows, Int32Array.of(1), 1, 2, 1, 0.5, 0.5, 1, 3)).toBe(1);
    expect([...blk.ints].some((v) => v !== 0)).toBe(true);
    // a non-finite colour channel or pulse rate is written as 0 rather than poisoning the block
    blk.pack(rows, Int32Array.of(1), 1, 2, NaN, Infinity, -Infinity, 1, NaN);
    expect([...floatsOf(blk.ints).subarray(8, 16)]).toEqual([0, 0, 0, 1, 1, 0, 0, 0]);
    // the style lane: every nonzero value is the tint and packs the same bytes
    const bytesOf = (style: number): number[] => { blk.pack(rows, Int32Array.of(1), 1, style, 1, 0.5, 0.5, 1, 0); return [...blk.ints]; };
    for (const style of [1, 2, 3, 4, -1, 1.5]) expect(bytesOf(style), `style ${style}`).toEqual(bytesOf(1));
  });
});

// ---- the real path -------------------------------------------------------------------------------------------------

interface World { r: Rig; handles: number[]; first: number[]; count: number[] }
function world(partsOf: number[]): World {
  const r = rig();
  const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE])]);
  const dyn = r.w.dyn!;
  const handles: number[] = [], first: number[] = [], count: number[] = [];
  partsOf.forEach((n, i) => {
    const h = dyn.addObject(makeRec(100 + i, Array(n).fill(c)));
    expect(h, 'the band has room').toBeGreaterThanOrEqual(0);
    const o = { first: -1, count: -1 };
    expect(dyn.rowsOf(h, o)).toBe(true);
    handles.push(h); first.push(o.first); count.push(o.count);
  });
  return { r, handles, first, count };
}
/** One world draw with an empty list: the path that re-resolves the held highlight (`Acgl2.drawList`). */
const drawFrame = (r: Rig): void => { r.a.drawList(new Int32Array(0), 0, r.a.standardPipelines()!); };
const subDataCalls = (r: Rig): Array<{ offset: number; ints: Int32Array }> =>
  r.fake.log.filter((c) => c.name === 'bufferSubData' && c.args[0] === r.fake.gl.COPY_WRITE_BUFFER && c.args[2] instanceof Int32Array && (c.args[2] as Int32Array).length === 16)
    .map((c) => ({ offset: c.args[1] as number, ints: c.args[2] as Int32Array }));

describe('Acgl2.setHighlight on a real world: rows through DynamicParts.rowsOf, uploaded only when they change', () => {
  it('uploads the 64 bytes of the golden layout once for a steady hover, however many frames call it', () => {
    const w = world([3, 2, 4]);
    expect(w.first).toEqual([0, 3, 5]); // the band hands out contiguous runs, first fit
    const hs = Int32Array.of(w.handles[0], w.handles[2]);
    for (let i = 0; i < 50; i++) w.r.a.setHighlight(hs, 2, 2, 1, 0.8, 0.1, 0.6, 1.5); // style 2: the lane's nonzero values are the tint
    const calls = subDataCalls(w.r);
    expect(calls.length).toBe(1);
    expect(calls[0].offset).toBe(0);
    expect([...calls[0].ints.subarray(0, 8)]).toEqual([0, 3, 5, 9, 0, 0, 0, 0]);
    const f = floatsOf(calls[0].ints);
    expect([...f.subarray(8, 16)]).toEqual([1, Math.fround(0.8), Math.fround(0.1), Math.fround(0.6), 1, 1.5, 0, 0]);
    expect(w.r.a.highlight!.uploads).toBe(1);
  });
  it('NOTHING hovered: not one upload however many frames and however the colour moves (n = 0, style 0, no live handle); the buffer started at zero', () => {
    const w = world([2]);
    const hs = Int32Array.of(w.handles[0]);
    const before = w.r.fake.count('bufferSubData');
    for (let i = 0; i < 100; i++) {
      w.r.a.setHighlight(hs, 0, 2, 1, 1, 1, 1, 0); // n = 0
      w.r.a.setHighlight(hs, 1, 0, i / 100, 0.5, 0.5, 1, i); // style 0 with a moving colour and pulse
      w.r.a.setHighlight(Int32Array.of(-1), 1, 2, 1, 1, 1, 1, 0); // a handle no object has
    }
    expect(w.r.fake.count('bufferSubData') - before).toBe(0);
    expect(w.r.a.highlight!.uploads).toBe(0);
    // control: the same call WITH a live handle and a style does upload, so zero above is the rule and not a dead path
    w.r.a.setHighlight(hs, 1, 1, 1, 1, 0, 1, 0);
    expect(w.r.a.highlight!.uploads).toBe(1);
  });
  it('each change uploads once: another handle, a colour, a pulse rate, a strength; another nonzero style is the same lane and uploads nothing; unhovering uploads the zero block once, then nothing; a removed object drops out', () => {
    const w = world([3, 2]);
    const a = Int32Array.of(w.handles[0]), b = Int32Array.of(w.handles[1]);
    const up = (): number => w.r.a.highlight!.uploads;
    w.r.a.setHighlight(a, 1, 1, 1, 1, 0, 0.5, 0); expect(up()).toBe(1);
    w.r.a.setHighlight(a, 1, 1, 1, 1, 0, 0.5, 0); expect(up()).toBe(1);
    w.r.a.setHighlight(b, 1, 1, 1, 1, 0, 0.5, 0); expect(up()).toBe(2); // another object
    w.r.a.setHighlight(b, 1, 1, 0, 1, 0, 0.5, 0); expect(up()).toBe(3); // colour
    w.r.a.setHighlight(b, 1, 3, 0, 1, 0, 0.5, 0); expect(up()).toBe(3); // style 3 is the tint like style 1: the same bytes
    w.r.a.setHighlight(b, 1, 3, 0, 1, 0, 0.5, 2); expect(up()).toBe(4); // pulse
    w.r.a.setHighlight(b, 1, 3, 0, 1, 0, 0.75, 2); expect(up()).toBe(5); // strength
    w.r.a.setHighlight(b, 1, 0, 0, 1, 0, 0.75, 2); expect(up()).toBe(6); // style 0: the zero block, once
    expect([...subDataCalls(w.r).at(-1)!.ints]).toEqual(new Array(16).fill(0));
    w.r.a.setHighlight(b, 0, 1, 0, 1, 0, 0.75, 2); w.r.a.setHighlight(b, 1, 0, 0.3, 1, 0, 0.75, 9); expect(up()).toBe(6); // n = 0, and style 0 with another colour: still zero
    w.r.a.setHighlight(b, 1, 1, 0, 1, 0, 0.75, 2); expect(up()).toBe(7);
    expect(w.r.w.dyn!.removeObject(w.handles[1])).toBe(true);
    w.r.a.setHighlight(b, 1, 1, 0, 1, 0, 0.75, 2); expect(up()).toBe(8); // the handle is dead now: the block returns to zero
    expect([...subDataCalls(w.r).at(-1)!.ints]).toEqual(new Array(16).fill(0));
  });
  it('the packer feeds the shader: the ranges the real world resolved, evaluated through the shipped hlHit text, hit exactly the highlighted objects\' rows', () => {
    const w = world([3, 2, 4, 1, 5]);
    const hs = Int32Array.of(w.handles[1], w.handles[3], w.handles[4], w.handles[0]); // rows [3,5) [9,10) [10,15) [0,3)
    w.r.a.setHighlight(hs, 4, 1, 1, 1, 0, 1, 0);
    const ints = subDataCalls(w.r).at(-1)!.ints;
    const f = floatsOf(ints);
    const hit = hlHitOf({ u_hlRange0: [...ints.subarray(0, 4)], u_hlRange1: [...ints.subarray(4, 8)], u_hlParams: [...f.subarray(12, 16)] });
    const picked = new Set<number>(); for (const i of [1, 3, 4, 0]) for (let k = 0; k < w.count[i]; k++) picked.add(w.first[i] + k);
    expect(picked.size).toBe(11);
    for (let row = 0; row < 20; row++) expect(hit(row), `row ${row}`).toBe(picked.has(row) ? 1 : 0);
    expect(w.first[2]).toBe(5); expect(hit(5), 'the object that was not passed (rows 5..8) is not hit').toBe(0);
  });
  it('setHighlight allocates nothing: 1000-call windows of a steady hover, of nothing hovered, and of a look that changes every call (positive control: a Float64Array a call is seen)', () => {
    const w = world([3, 2]);
    w.r.fake.setQuiet(true); // the fake GL logs every call; the probe measures this code, not the log
    const hs = Int32Array.of(w.handles[0], w.handles[1]);
    const a = w.r.a;
    // Whole-number looks (Smis) on purpose: a fractional double passed to a call V8 does not inline is boxed at the CALL SITE, an allocation of the caller (the probe's closure here, the host in the game) and
    // not of the core, which stores its arguments straight into double fields. The core's own cost is what is measured.
    const control = positiveControl({ frames: 1000 });
    expect(control.bytesPerFrame, describeAlloc(control)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    const steady = allocPerFrame(() => a.setHighlight(hs, 2, 3, 1, 0, 1, 1, 1), { frames: 1000 });
    expect(steady.bytesPerFrame, `steady ${describeAlloc(steady)}`).toBeLessThan(5);
    const none = allocPerFrame(() => a.setHighlight(hs, 0, 3, 1, 0, 1, 1, 1), { frames: 1000 });
    expect(none.bytesPerFrame, `none ${describeAlloc(none)}`).toBeLessThan(5);
    let k = 0;
    const before = a.highlight!.uploads;
    const changing = allocPerFrame(() => a.setHighlight(hs, 2, 1, 1, 0, 1, 1, 1 + (++k & 1)), { frames: 1000 });
    expect(a.highlight!.uploads - before, 'the changing look really uploaded every call').toBeGreaterThan(1000);
    expect(changing.bytesPerFrame, `changing ${describeAlloc(changing)}`).toBeLessThan(5);
  });
  it('the handles are COPIED: overwriting the caller\'s array after the call changes nothing, at the next frame or ever', () => {
    const w = world([3, 2]);
    const hs = Int32Array.of(w.handles[0], w.handles[1]);
    w.r.a.setHighlight(hs, 2, 1, 1, 1, 0, 1, 0);
    const before = subDataCalls(w.r).at(-1)!.ints.slice();
    expect([...before.subarray(0, 4)]).toEqual([0, 3, 3, 5]);
    hs.fill(-1); // the host reuses its scratch array
    drawFrame(w.r);
    drawFrame(w.r);
    expect(w.r.a.highlight!.uploads, 'no upload: the ranges are the same').toBe(1);
    expect([...subDataCalls(w.r).at(-1)!.ints]).toEqual([...before]);
    // positive control: a request that names the overwritten handles does change it
    w.r.a.setHighlight(hs, 2, 1, 1, 1, 0, 1, 0);
    expect([...subDataCalls(w.r).at(-1)!.ints.subarray(0, 4)]).toEqual([0, 0, 0, 0]);
  });
  it('the ranges are re-resolved every frame with no new setHighlight call: a freed handle drops its range, a reused slot is another handle, the others stay', () => {
    const w = world([3, 2, 4]);
    const hs = Int32Array.of(w.handles[0], w.handles[1], w.handles[2]);
    w.r.a.setHighlight(hs, 3, 1, 1, 1, 0, 1, 0);
    expect([...subDataCalls(w.r).at(-1)!.ints.subarray(0, 8)]).toEqual([0, 3, 3, 5, 5, 9, 0, 0]);
    drawFrame(w.r);
    expect(w.r.a.highlight!.uploads, 'a steady frame uploads nothing').toBe(1);
    expect(w.r.w.dyn!.removeObject(w.handles[1])).toBe(true);
    drawFrame(w.r); // no setHighlight call
    expect([...subDataCalls(w.r).at(-1)!.ints.subarray(0, 8)], 'the freed object\'s range is gone, the next one moved up').toEqual([0, 3, 5, 9, 0, 0, 0, 0]);
    expect(w.r.a.highlight!.uploads).toBe(2);
    // the slot is reused by a NEW object: the old handle must not name it (generation), so nothing is highlighted on its rows
    const c = addChain(w.r, [addMesh(w.r, [PIPE_MESH_OPAQUE])]);
    const again = w.r.w.dyn!.addObject(makeRec(300, [c, c]));
    expect(again).not.toBe(w.handles[1]);
    drawFrame(w.r);
    expect([...subDataCalls(w.r).at(-1)!.ints.subarray(0, 8)]).toEqual([0, 3, 5, 9, 0, 0, 0, 0]);
    expect(w.r.a.highlight!.uploads, 'the reused slot added no range').toBe(2);
    // all freed: the block returns to zero once
    expect(w.r.w.dyn!.removeObject(w.handles[0])).toBe(true); expect(w.r.w.dyn!.removeObject(w.handles[2])).toBe(true);
    drawFrame(w.r);
    expect([...subDataCalls(w.r).at(-1)!.ints]).toEqual(new Array(16).fill(0));
    expect(w.r.a.highlight!.uploads).toBe(3);
  });
  it('an object whose rows MOVE is followed with no new call (the ubo against a mutable row table); the re-resolve allocates nothing', () => {
    const fake = createFakeGl();
    const cache = new GlStateCache(fake.gl);
    const ubo = new HighlightUbo(fake.gl, cache);
    const rows: Record<number, [number, number]> = { 5: [10, 3], 6: [20, 2] };
    const dyn = table(rows);
    expect(ubo.set(dyn, Int32Array.of(5, 6), 2, 1, 1, 1, 0, 1, 0)).toBe(true);
    const sent = (): number[] => [...fake.log.filter((c) => c.name === 'bufferSubData' && c.args[2] instanceof Int32Array).at(-1)!.args[2] as Int32Array].slice(0, 8);
    expect(sent()).toEqual([10, 13, 20, 22, 0, 0, 0, 0]);
    expect(ubo.refresh(dyn)).toBe(false);
    rows[5] = [40, 3]; // a refile / compaction: the same handle, other rows
    expect(ubo.refresh(dyn)).toBe(true);
    expect(sent()).toEqual([40, 43, 20, 22, 0, 0, 0, 0]);
    delete rows[6]; // freed
    expect(ubo.refresh(dyn)).toBe(true);
    expect(sent()).toEqual([40, 43, 0, 0, 0, 0, 0, 0]);
    expect(ubo.refresh(dyn)).toBe(false);
    fake.setQuiet(true);
    const control = positiveControl({ frames: 1000 });
    expect(control.bytesPerFrame, describeAlloc(control)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    const steady = allocPerFrame(() => { ubo.refresh(dyn); }, { frames: 1000 });
    expect(steady.bytesPerFrame, `refresh ${describeAlloc(steady)}`).toBeLessThan(5);
  });
  const TARGET = { framebuffer: null, width: 640, height: 480 };
  /** A full world frame (the host's order): forget our GL shadow, beginFrame, drawOpaque, drawAlpha. This is the `runWorldList` path; `drawFrame` above is `drawList`. */
  const drawWorld = (r: Rig, invalidate = true): void => { if (invalidate) r.a.invalidateGlState(); r.a.beginFrame(frame([0, 0, 0])); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET); };
  const idx4 = (r: Rig): Array<{ args: unknown[] }> => r.fake.log.filter((c) => c.name === 'bindBufferBase' && c.args[1] === units.UBO_BINDING_HIGHLIGHT);

  it('the block is bound when the core is built (a viewport pass that draws first must find a buffer: the real-GL smoke caught INVALID_OPERATION without it) and by each world draw only after invalidateGlState', () => {
    const r = rig();
    expect(idx4(r).length, 'the constructor\'s bind').toBe(1);
    const buf = idx4(r)[0].args[2];
    expect(buf, 'a real buffer').toBeTruthy();
    drawWorld(r, false);
    const afterFirst = idx4(r).length;
    drawWorld(r, false); drawWorld(r, false);
    expect(idx4(r).length, 'frames the cache already knows bind nothing').toBe(afterFirst);
    drawWorld(r, true); // the host forgets our shadow before its passes
    expect(idx4(r).length, 'one bind after an invalidate').toBe(afterFirst + 1);
    expect(idx4(r).at(-1)!.args[2], 'the highlight buffer').toBe(buf);
    r.a.setHighlight(Int32Array.of(-1), 1, 1, 1, 1, 1, 1, 0);
    expect(idx4(r).length, 'setHighlight itself binds nothing').toBe(afterFirst + 1);
  });
  it('foreign GL clobbers binding 4, the host invalidates, the next draw puts the highlight buffer back: through drawList AND through the world frame', () => {
    for (const via of ['drawList', 'world'] as const) {
      const r = rig();
      const buf = idx4(r)[0].args[2];
      r.fake.gl.bindBufferBase(r.fake.gl.UNIFORM_BUFFER, units.UBO_BINDING_HIGHLIGHT, null); // another library's pass
      const clobbered = idx4(r).length;
      r.a.invalidateGlState();
      if (via === 'drawList') drawFrame(r); else drawWorld(r, false);
      expect(idx4(r).length, via).toBeGreaterThan(clobbered);
      expect(idx4(r).at(-1)!.args[2], `${via}: binding 4 is the highlight buffer again`).toBe(buf);
    }
  });
  it('a context loss and restore keeps the held request: the new buffer is refilled at the first draw with the same 64 bytes, without another setHighlight call', () => {
    const w = world([3, 2]);
    const hs = Int32Array.of(w.handles[1], w.handles[0]);
    w.r.a.setHighlight(hs, 2, 1, 1, 0.5, 0.25, 0.75, 2);
    const first = subDataCalls(w.r).at(-1)!.ints.slice();
    expect([...first.subarray(0, 4)]).toEqual([3, 5, 0, 3]);
    const heldBefore = w.r.a.highlight;
    w.r.a.restoreContext();
    expect(w.r.a.finishPrograms()).toBeNull();
    expect(w.r.a.highlight, 'a new UBO on the new context').not.toBe(heldBefore);
    const uploadsBefore = subDataCalls(w.r).length;
    expect(uploadsBefore, 'nothing is uploaded until a draw').toBe(1);
    hs.fill(-1); // the host\'s scratch is long gone
    drawWorld(w.r);
    const calls = subDataCalls(w.r);
    expect(calls.length, 'one upload at the first draw').toBe(2);
    expect([...calls[1].ints]).toEqual([...first]);
    drawWorld(w.r);
    expect(subDataCalls(w.r).length, 'and none after').toBe(2);
  });
  it('the world frame (runWorldList, the main path) re-resolves too: setHighlight, removeObject, a full frame, and the range is gone with no new call', () => {
    const w = world([3, 2]);
    w.r.a.setHighlight(Int32Array.of(w.handles[0], w.handles[1]), 2, 1, 1, 1, 0, 1, 0);
    expect([...subDataCalls(w.r).at(-1)!.ints.subarray(0, 4)]).toEqual([0, 3, 3, 5]);
    drawWorld(w.r);
    expect(w.r.a.highlight!.uploads, 'a steady frame uploads nothing').toBe(1);
    expect(w.r.w.dyn!.removeObject(w.handles[0])).toBe(true);
    drawWorld(w.r);
    expect(w.r.a.highlight!.uploads).toBe(2);
    expect([...subDataCalls(w.r).at(-1)!.ints.subarray(0, 4)]).toEqual([3, 5, 0, 0]);
  });
  it('nothing hovered and the zero block sent: a frame does not even pack (the packer is not called); with a live request it packs every frame (control)', () => {
    const fake = createFakeGl();
    const ubo = new HighlightUbo(fake.gl, new GlStateCache(fake.gl));
    const dyn: HighlightRows = { rowsOf(h, out) { out.first = h; out.count = 1; return true; } };
    const packs = vi.spyOn(HighlightBlock.prototype, 'pack');
    try {
      const frames = (n: number): number => { packs.mockClear(); for (let i = 0; i < n; i++) ubo.refresh(dyn); return packs.mock.calls.length; };
      expect(frames(50), 'never set: n = 0').toBe(0);
      ubo.set(dyn, Int32Array.of(5), 0, 1, 1, 1, 1, 1, 0); expect(frames(50), 'n = 0').toBe(0);
      ubo.set(dyn, Int32Array.of(5), 1, 0, 1, 1, 1, 1, 0); expect(frames(50), 'style 0').toBe(0);
      ubo.set(dyn, Int32Array.of(5), 1, NaN, 1, 1, 1, 1, 0); expect(frames(50), 'style NaN').toBe(0);
      ubo.set(dyn, Int32Array.of(5), 1, 1, 1, 1, 1, 0, 0); expect(frames(50), 'strength 0').toBe(0);
      expect(ubo.uploads).toBe(0);
      ubo.set(dyn, Int32Array.of(5), 1, 1, 1, 1, 1, 1, 0);
      expect(ubo.uploads).toBe(1);
      expect(frames(50), 'control: a hovered request packs every frame').toBe(50);
      ubo.set(dyn, Int32Array.of(5), 1, 0, 1, 1, 1, 1, 0); // unhover: the zero block goes out once (it must pack to find that out)
      expect(ubo.uploads).toBe(2);
      expect(frames(50), 'once the zero block is sent the early-out holds').toBe(0);
      expect(ubo.uploads).toBe(2);
      ubo.set(dyn, Int32Array.of(5), 1, 1, 1, 1, 1, 1, 0);
      expect(ubo.uploads, 'and hovering again still uploads (the early-out is not stuck)').toBe(3);
    } finally { packs.mockRestore(); }
  });
  it('the Highlight block is asked for by name when the programs link, and the Frame block is too (control: the lookup path ran)', () => {
    const r = rig();
    const asked = (name: string): number => r.fake.log.filter((c) => c.name === 'getUniformBlockIndex' && c.args[1] === name).length;
    expect(asked('Frame')).toBeGreaterThan(0);
    expect(asked('Highlight')).toBe(asked('Frame'));
  });
});

// ---- the shipped GLSL, evaluated -------------------------------------------------------------------------------------

/** One function's text out of a program source: from its signature to the brace that closes it. */
function cut(src: string, signature: string): string {
  const at = src.indexOf(signature);
  expect(at, `${signature} is in the program source`).toBeGreaterThanOrEqual(0);
  expect(src.indexOf(signature, at + 1), `${signature} is declared once`).toBe(-1);
  const open = src.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
  }
  throw new Error(`no end of ${signature}`);
}
const srcOf = (name: string): { vertex: string; fragment: string } => programSources(PARAMS).find((s) => s.name === name)!;

/** `hlHit` from the shipped vertex text: the uniform-array reads `u_hlRange[0]` / `[1]` are rewritten to the names the evaluator is given (the evaluator has no arrays), and the float() conversion is its identity. */
function hlHitOf(names: Record<string, GVal>): (part: number) => number {
  const vertex = srcOf('mesh').vertex;
  const inRange = glslFunction(cut(vertex, 'float hlInRange('));
  const hitF = glslFunction(cut(vertex, 'float hlHitF('), { names, fns: { hlInRange: inRange } });
  const hit = glslFunction(cut(vertex, 'int hlHit(').replace('u_hlRange[0]', 'u_hlRange0').replace('u_hlRange[1]', 'u_hlRange1'), { names, fns: { hlHitF: hitF, float: (x) => x } });
  return (part) => hit(part) as number;
}

describe('the vertex test: the shipped hlHit text over the range edges', () => {
  const ranges = (a: number[], b: number[], style = 1): Record<string, GVal> => ({ u_hlRange0: a, u_hlRange1: b, u_hlParams: [style, 0, 0, 0] });
  it('first - 1 misses, first hits, end - 1 hits, end misses: for every one of the four ranges', () => {
    const names = ranges([10, 13, 20, 21], [30, 40, 50, 52]);
    const hit = hlHitOf(names);
    for (const [first, end] of [[10, 13], [20, 21], [30, 40], [50, 52]]) {
      expect([first - 1, first, end - 1, end].map(hit), `[${first}, ${end})`).toEqual([0, 1, 1, 0]);
    }
    expect([0, 14, 19, 22, 29, 41, 49, 53, 1000].map(hit)).toEqual(new Array(9).fill(0)); // between the ranges
  });
  it('an unused range [0, 0) matches nothing, row 0 included; a range that starts at row 0 does match it', () => {
    expect([0, 1, 5].map(hlHitOf(ranges([0, 0, 0, 0], [0, 0, 0, 0])))).toEqual([0, 0, 0]);
    expect([0, 2, 3].map(hlHitOf(ranges([0, 3, 0, 0], [0, 0, 0, 0])))).toEqual([1, 1, 0]);
  });
  it('style 0 matches nothing even when every row is in a range (positive control: the same ranges under style 1 hit)', () => {
    const rows = [[5, 9, 0, 0], [0, 0, 0, 0]];
    expect(hlHitOf(ranges(rows[0], rows[1], 0))(6)).toBe(0);
    expect(hlHitOf(ranges(rows[0], rows[1], 1))(6)).toBe(1);
  });
});

describe('the fragment tint: the shipped helpers against a TS mirror of the design', () => {
  const frag = { mesh: srcOf('mesh').fragment, cell: srcOf('cell').fragment };
  it('the helpers are one text in both programs (a drift between mesh and cell would be a second look)', () => {
    for (const sig of ['float hlPulse(', 'vec3 hlTint(']) expect(cut(frag.mesh, sig), sig).toBe(cut(frag.cell, sig));
  });
  const look = { rgb: [1, 0.85, 0.2], strength: 0.6 };
  const shipped = (style: number, hz: number): ((lit: number[], on: number, t: number) => number[]) => {
    const n: Record<string, GVal> = { u_hlParams: [style, hz, 0, 0], u_hlLook: [...look.rgb, look.strength] };
    const pulse = glslFunction(cut(frag.mesh, 'float hlPulse('), { names: n });
    const tint = glslFunction(cut(frag.mesh, 'vec3 hlTint('), { names: n, fns: { hlPulse: pulse } });
    return (lit, on, t) => tint(lit, on, t) as number[];
  };
  // the mirror, written from the design and not from the GLSL: lit + rgb * strength * pulse, pulse 0.65 + 0.35 sin(2 pi hz t); the packer writes style 1 for the lane's nonzero values
  const mPulse = (hz: number, t: number): number => (hz > 0 ? 0.65 + 0.35 * Math.sin(2 * Math.PI * hz * t) : 1);
  const mTint = (style: number, hz: number, lit: number[], on: number, t: number): number[] => (on > 0.5 && style === 1 ? lit.map((x, i) => x + look.rgb[i] * look.strength * mPulse(hz, t)) : lit);
  const near = (got: number[], want: number[], what: string): void => { expect(got.length, what).toBe(want.length); got.forEach((g, i) => expect(g, `${what} [${i}]`).toBeCloseTo(want[i], 5)); };
  const lit = [0.4, 0.55, 0.7];
  it('style x flag x pulse x time: the tint equals the mirror', () => {
    for (const style of [0, 1]) for (const hz of [0, 0.5, 2.5]) for (const on of [0, 1]) for (const t of [0, 0.3, 1.7, 9.1]) near(shipped(style, hz)(lit, on, t), mTint(style, hz, lit, on, t), `style ${style} hz ${hz} on ${on} t ${t}`);
  });
  it('style 0 and an unhovered part return the input unchanged, bit for bit; the tint on a hovered part changes it (positive control)', () => {
    for (const hz of [0, 2]) {
      expect(shipped(0, hz)(lit, 1, 0.3)).toEqual(lit);
      expect(shipped(1, hz)(lit, 0, 0.3), 'unhovered').toEqual(lit);
    }
    expect(shipped(1, 0)(lit, 1, 0.3)).not.toEqual(lit);
    near(shipped(1, 0)(lit, 1, 0.3), lit.map((x, i) => x + look.rgb[i] * look.strength), 'steady tint is lit + rgb * strength');
  });
  it('pulse: steady at 1 with no rate, and 0.65 + 0.35 sin(2 pi hz t) with one (hz 1: crest at 0.25, trough at 0.75)', () => {
    near(shipped(1, 0)(lit, 1, 123.4), lit.map((x, i) => x + look.rgb[i] * look.strength), 'steady');
    near(shipped(1, 1)(lit, 1, 0.25), lit.map((x, i) => x + look.rgb[i] * look.strength * 1.0), 'crest');
    near(shipped(1, 1)(lit, 1, 0.75), lit.map((x, i) => x + look.rgb[i] * look.strength * 0.3), 'trough');
  });
});

describe('the hover ceiling: a hovered fragment gets the headroom the tint needs, in the cell and the mesh programs alike', () => {
  const frag = { mesh: srcOf('mesh').fragment, cell: srcOf('cell').fragment };
  const look = { rgb: [1, 0.85, 0.2], strength: 0.35 };
  const names = (style: number, hz: number, strength = look.strength, lookY = 1, t = 0): Record<string, GVal> => ({
    u_hlParams: [style, hz, 0, 0], u_hlLook: [...look.rgb, strength], u_fogParams: [0, 0, 1, t], u_look: [0, lookY, 0, 0], v_fog: [0, 1], v_fogRel: [0, 0, 0],
    u_pass: 0, u_detail: 0, v_duv: [0, 0], dduvx: [0, 0], dduvy: [0, 0], u_sunColor: [0, 0, 0, 0], s0: [0, 0, 0.5, 0],
  });
  const stubs: Record<string, (...a: GVal[]) => GVal> = {
    float: (x) => x, fragFog: () => [0, 1], acFogColor: () => [0.5, 0.5, 0.5], acSRGBToLinear: (c) => c, exp2: (x) => x, textureGrad: () => [0.9, 0.8, 0.7, 1],
  };
  /** The helpers of one program, cut from its shipped fragment source. */
  const helpers = (src: string, n: Record<string, GVal>): Record<string, (...a: GVal[]) => GVal> => {
    const pulse = glslFunction(cut(src, 'float hlPulse('), { names: n });
    const ceil = glslFunction(cut(src, 'float hlCeil('), { names: n, fns: { hlPulse: pulse } });
    const tint = glslFunction(cut(src, 'vec3 hlTint('), { names: n, fns: { hlPulse: pulse } });
    const colour = glslFunction(cut(src, 'vec3 retailColorCeil('), { names: n, fns: stubs });
    const detail = glslFunction(cut(src, 'vec3 retailColorDetailCeil('), { names: n, fns: stubs });
    return { hlPulse: pulse, hlCeil: ceil, hlTint: tint, retailColorCeil: colour, retailColorDetailCeil: detail, ...stubs };
  };
  /**
   * The shipped tint line and final colour call of a program's `main`, wrapped as a function of the values they read: `v_light` (cell) or `lit` (mesh) is the light, `v_hl` the flag.
   * The tint line (`vec3 litHl = hlTint(v_light, ...)` in cell, `lit = hlTint(lit, ...)` in mesh) runs first, so the colour call sees the tinted light as it does in the program.
   */
  const shade = (src: string, kind: 'plain' | 'detail', n: Record<string, GVal>): ((texel: number[], light: number[], emissive: number, hovered: number) => number[]) => {
    const re = kind === 'plain' ? /^  else rgb = (retailColorCeil\(.*\));$/m : /^  if \(v_dt > 0\.0 && u_pass != 2\) rgb = (retailColorDetailCeil\(.*\));$/m;
    const m = re.exec(src), tint = /^  ((?:vec3 litHl|lit) = hlTint\([^;]*;)/m.exec(src);
    expect(m, `the ${kind} colour call is in the program`).not.toBeNull();
    expect(tint, 'the tint line is in the program').not.toBeNull();
    const fn = glslFunction(`vec3 shade(vec4 texel, vec3 v_light, vec3 lit, float emissive, bool additive, float v_hl) { ${tint![1]} return ${m![1]}; }`, { names: n, fns: helpers(src, n) });
    return (texel, light, emissive, hovered) => fn([...texel, 1], light, light, emissive, 0, hovered) as number[];
  };
  // the mirror, written from the design: the ceiling is lightMax, and a hovered fragment's is at least 1 + strength * pulse
  const mPulse = (hz: number, t: number): number => (hz > 0 ? 0.65 + 0.35 * Math.sin(2 * Math.PI * hz * t) : 1);
  const mCeil = (lightMax: number, on: number, hz: number, strength: number, t: number): number => (on > 0.5 ? Math.max(lightMax, 1 + strength * mPulse(hz, t)) : lightMax);

  it('hlCeil is one text in both programs, and equals the mirror over lightMax x flag x pulse x time x strength', () => {
    expect(cut(frag.mesh, 'float hlCeil('), 'mesh and cell share it').toBe(cut(frag.cell, 'float hlCeil('));
    for (const lightMax of [1, 1.3]) for (const hz of [0, 0.5, 2.5]) for (const on of [0, 1]) for (const t of [0, 0.3, 1.7, 9.1]) for (const strength of [0.1, 0.35, 0.6]) {
      const n = names(1, hz, strength, lightMax, t);
      const got = helpers(frag.cell, n).hlCeil(lightMax, on, t) as number;
      expect(got, `lightMax ${lightMax} hz ${hz} on ${on} t ${t} strength ${strength}`).toBeCloseTo(mCeil(lightMax, on, hz, strength, t), 6);
    }
  });
  it('an unhovered fragment (and style 0) gets lightMax back bit for bit; a hovered one gets more than 1.0 (positive control)', () => {
    for (const lightMax of [1, 1.3]) {
      for (const hz of [0, 2]) {
        expect(helpers(frag.cell, names(1, hz))['hlCeil'](lightMax, 0, 0.3), `unhovered ${lightMax}`).toBe(lightMax);
        expect(helpers(frag.cell, names(0, hz))['hlCeil'](lightMax, 1, 0.3), `style 0 ${lightMax}`).toBe(lightMax);
      }
    }
    expect(helpers(frag.cell, names(1, 0))['hlCeil'](1, 1, 0.3) as number).toBeCloseTo(1.35, 6);
  });
  it('INDOORS (cell, ceiling 1.0): a hovered fragment at light 1.0 gets the yellow instead of clipping it; the unhovered one is exactly the retail colour', () => {
    const n = names(1, 0);
    const texel = [0.5, 0.5, 0.5], light = [1, 1, 1];
    const cell = shade(frag.cell, 'plain', n);
    const unhovered = cell(texel, light, 0, 0), hovered = cell(texel, light, 0, 1);
    expect(unhovered, 'retail: texel * clamp(light, 0, 1)').toEqual([0.5, 0.5, 0.5]);
    // light + rgb * strength = [1.35, 1.2975, 1.07], all under the lifted ceiling 1.35, so the colour is texel * that
    [0.5 * 1.35, 0.5 * 1.2975, 0.5 * 1.07].forEach((w, i) => expect(hovered[i], `channel ${i}`).toBeCloseTo(w, 6));
    expect(hovered[0], 'red moved toward yellow').toBeGreaterThan(unhovered[0] + 0.1);
    expect(hovered[1], 'green moved toward yellow').toBeGreaterThan(unhovered[1] + 0.1);
    expect(hovered[2] - unhovered[2], 'blue moved least').toBeLessThan(hovered[0] - unhovered[0]);
    // the detail-texture call of the same program lifts the same way
    const detail = shade(frag.cell, 'detail', n);
    const dh = detail(texel, light, 0, 1), du = detail(texel, light, 0, 0);
    expect(dh[0], 'detail path: red above the unhovered').toBeGreaterThan(du[0]);
    expect(dh[1], 'detail path: green above the unhovered').toBeGreaterThan(du[1]);
  });
  it('the unhovered cell colour is bit-identical to the colour path with the 1.0 ceiling it had before (retailColorCeil / retailColorDetailCeil with lightMax 1.0), over lights above and below 1', () => {
    const n = names(1, 0), h = helpers(frag.cell, n);
    const plain = shade(frag.cell, 'plain', n), detail = shade(frag.cell, 'detail', n);
    for (const light of [[0.2, 0.4, 0.6], [1, 1, 1], [1.2, 0.9, 1.5]]) for (const emissive of [0, 0.5]) {
      const texel = [0.3, 0.6, 0.9];
      expect(plain(texel, light, emissive, 0), `plain ${light} ${emissive}`).toEqual(h.retailColorCeil([...texel], light, emissive, [0, 1], 0, 1.0));
      expect(detail(texel, light, emissive, 0), `detail ${light} ${emissive}`).toEqual(h.retailColorDetailCeil([...texel], light, emissive, [0, 1], 0, [0.9, 0.8, 0.7, 1], 0.5, 0, 1.0));
    }
  });
  it('a luminous surface (emissive above 0.001) keeps retail 1.0 whether hovered or not, tint or no tint', () => {
    const n = names(1, 0), cell = shade(frag.cell, 'plain', n), texel = [0.5, 0.5, 0.5];
    expect(cell(texel, [1, 1, 1], 0.5, 1), 'already at the cap: hovered = unhovered').toEqual(cell(texel, [1, 1, 1], 0.5, 0));
    const lowHover = cell(texel, [0.2, 0.2, 0.2], 0.5, 1);
    lowHover.forEach((c) => expect(c, 'never above texel * 1.0').toBeLessThanOrEqual(0.5));
    expect(lowHover[0], 'below the cap the tint still shows (positive control)').toBeGreaterThan(cell(texel, [0.2, 0.2, 0.2], 0.5, 0)[0]);
  });
  it('OUTDOORS (mesh): the HDR ceiling 1.3 is kept when the tint needs less, and lifted to 1 + strength when it needs more; indoors and outdoors look alike for the same light', () => {
    const texel = [0.5, 0.5, 0.5], light = [1, 1, 1];
    // strength 0.2: need 1.2 < 1.3, so the ceiling stays 1.3 and the colour is texel * [1.2, 1.17, 1.04]
    const weak = shade(frag.mesh, 'plain', names(1, 0, 0.2, 1.3))(texel, light, 0, 1);
    [0.5 * 1.2, 0.5 * 1.17, 0.5 * 1.04].forEach((w, i) => expect(weak[i], `weak ${i}`).toBeCloseTo(w, 6));
    expect(helpers(frag.mesh, names(1, 0, 0.2, 1.3))['hlCeil'](1.3, 1, 0), 'ceiling untouched').toBe(1.3);
    // the shipped strength 0.35 on a lit surface at 1.3: 1.35 / 1.2975 / 1.07 under ceiling max(1.3, 1.35) = 1.35
    const out = shade(frag.mesh, 'plain', names(1, 0, 0.35, 1.3))(texel, light, 0, 1);
    [0.5 * 1.35, 0.5 * 1.2975, 0.5 * 1.07].forEach((w, i) => expect(out[i], `outdoor ${i}`).toBeCloseTo(w, 6));
    // the same light with the sealed-interior ceiling 1.0 in mesh gives the cell's colour
    const indoorMesh = shade(frag.mesh, 'plain', names(1, 0, 0.35, 1))(texel, light, 0, 1);
    expect(indoorMesh).toEqual(shade(frag.cell, 'plain', names(1, 0, 0.35, 1))(texel, light, 0, 1));
    // unhovered mesh is the colour path with its own ceiling, exactly
    const n = names(1, 0, 0.35, 1.3), h = helpers(frag.mesh, n);
    expect(shade(frag.mesh, 'plain', n)(texel, [1.2, 0.9, 1.5], 0, 0)).toEqual(h.retailColorCeil([...texel], [1.2, 0.9, 1.5], 0, [0, 1], 0, 1.3));
  });
});
