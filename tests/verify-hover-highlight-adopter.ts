/**
 * The hover highlight adopter on a fake feed that MIRRORS the real feed's handleOf / forEachHeldCopy / forEachHeldCopyOf (a record per object, the held copies on their holder).
 * It is a mirror, not the feed: the real methods run in tests/verify-acgl2-object-feed.ts (forEachHeldCopyOf, the selfRec branch included). The fake counts the walks of every record.
 */
import { describe, expect, it } from 'vitest';
import { createHoverHighlightRecord } from '@ac/world-geom/records/hoverHighlight.js';
import { HoverHighlightAdopter, type HoverHighlightFeed, type HoverHighlightTarget } from '../packages/renderer/src/dreamweave/acgl2/hoverHighlightAdopter.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

interface HeldRec { h: number; guid: number }
interface Rec { h: number; held: HeldRec[] }

function fakeFeed() {
  const recs = new Map<number, Rec>();
  let visiting: ((h: number, itemGuid: number) => void) | null = null;
  const walks = { n: 0 };
  const walk = (r: Rec): void => { for (let i = 0; i < r.held.length; i++) { const hr = r.held[i]!; if (hr.h >= 0) visiting!(hr.h, hr.guid); } };
  const feed: HoverHighlightFeed = {
    handleOf: (g) => recs.get(g)?.h ?? -1,
    // a bound walk like the real feed's (`heldVisit` + `walkHeld`): a closure per call would be the FAKE's allocation, not the adopter's
    forEachHeldCopy: (visit) => { walks.n++; visiting = visit; recs.forEach(walk); visiting = null; },
    forEachHeldCopyOf: (holder, visit) => { const r = recs.get(holder); if (!r) return; for (let i = 0; i < r.held.length; i++) { const hr = r.held[i]!; if (hr.h >= 0) visit(hr.h, hr.guid); } },
  };
  return { recs, feed, walks };
}

interface Call { handles: number[]; n: number; style: number; r: number; g: number; b: number; strength: number; pulseHz: number }
function fakeTarget() {
  const calls: Call[] = [];
  const target: HoverHighlightTarget = {
    setHighlight: (handles, n, style, r, g, b, strength, pulseHz) => { calls.push({ handles: Array.from(handles.subarray(0, n)), n, style, r, g, b, strength, pulseHz }); },
  };
  return { calls, target };
}

const GOBLIN = 0x50000010, SWORD = 0x80000020, SHIELD = 0x80000021, DOOR = 0x70000030, ME = 0x50000001;

function world() {
  const f = fakeFeed();
  f.recs.set(GOBLIN, { h: 11, held: [{ h: 21, guid: SWORD }, { h: 22, guid: SHIELD }] });
  f.recs.set(DOOR, { h: 12, held: [] });
  f.recs.set(ME, { h: 13, held: [{ h: 23, guid: 0x80000099 }] });
  const rec = createHoverHighlightRecord();
  rec.style = 1;
  const t = fakeTarget();
  return { ...f, ...t, rec, adopter: new HoverHighlightAdopter(rec) };
}

describe('HoverHighlightAdopter', () => {
  it('a world object resolves to its handle and the look reaches acgl2', () => {
    const w = world();
    w.rec.guid = DOOR; w.rec.r = 0.1; w.rec.g = 0.2; w.rec.b = 0.3; w.rec.strength = 0.5; w.rec.pulseHz = 2; w.rec.style = 1;
    w.adopter.frame(w.target, w.feed);
    expect(w.calls).toEqual([{ handles: [12], n: 1, style: 1, r: 0.1, g: 0.2, b: 0.3, strength: 0.5, pulseHz: 2 }]);
    expect(w.rec.handleCount).toBe(1);
  });
  it('a held item of another creature resolves through its held copy', () => {
    const w = world();
    w.rec.guid = SWORD;
    w.adopter.frame(w.target, w.feed);
    expect(w.calls.map((c) => c.handles)).toEqual([[21]]);
  });
  it('a world object never walks every record for held copies (only a miss of handleOf does)', () => {
    const w = world();
    w.rec.guid = DOOR;
    for (let i = 0; i < 5; i++) w.adopter.frame(w.target, w.feed);
    w.rec.guid = GOBLIN; w.rec.withHeld = true;
    for (let i = 0; i < 5; i++) w.adopter.frame(w.target, w.feed);
    expect(w.walks.n).toBe(0);
    w.rec.guid = SWORD;
    w.adopter.frame(w.target, w.feed);
    expect(w.walks.n).toBe(1); // control: a held item does walk
  });
  /** What the install does around the adopter: log a throw out of `frame`, then `release()`. */
  function installLike(w: ReturnType<typeof world>) {
    const logs: unknown[] = [];
    const step = (t: HoverHighlightTarget): void => { try { w.adopter.frame(t, w.feed); } catch (e) { logs.push(e); try { w.adopter.release(); } catch { /* the install ignores it */ } } };
    return { logs, step };
  }
  it('a throw is recorded as sent: no retry on the next frame, the next CHANGE tries again and the tint is back', () => {
    const w = world();
    const sent: number[] = [];
    let failures = 1;
    const flaky: HoverHighlightTarget = { setHighlight: (_h, n) => { sent.push(n); if (failures-- > 0) throw new Error('transient'); } };
    w.rec.guid = DOOR;
    expect(() => w.adopter.frame(flaky, w.feed)).toThrow('transient');
    expect(w.adopter.marked).toBe(1); // as sent
    for (let i = 0; i < 5; i++) w.adopter.frame(flaky, w.feed);
    expect(sent).toEqual([1]); // no per-frame retry
    w.rec.strength = 0.9; // a change
    w.adopter.frame(flaky, w.feed);
    expect(sent).toEqual([1, 1]); // tried again, and it took
    expect(w.adopter.marked).toBe(1);
  });
  it('with the install around it (log, then release) a transient throw costs one clear attempt and the tint comes back on the next frame', () => {
    const w = world();
    const sent: number[] = [];
    let failures = 1;
    const flaky: HoverHighlightTarget = { setHighlight: (_h, n) => { sent.push(n); if (failures-- > 0) throw new Error('transient'); } };
    const i = installLike(w);
    w.rec.guid = DOOR;
    i.step(flaky);
    expect(i.logs.length).toBe(1);
    expect(sent).toEqual([1, 0]); // the throw, then the clear attempt
    i.step(flaky);
    expect(sent).toEqual([1, 0, 1]);
    expect(w.adopter.marked).toBe(1);
  });
  it('a throw on the clear still made the n = 0 attempt, and release neither throws nor keeps the books', () => {
    const w = world();
    const sent: number[] = [];
    let throwNow = false;
    const flaky: HoverHighlightTarget = { setHighlight: (_h, n) => { sent.push(n); if (throwNow && n === 0) throw new Error('late'); } };
    w.rec.guid = DOOR;
    w.adopter.frame(flaky, w.feed);
    expect(w.adopter.marked).toBe(1);
    throwNow = true;
    expect(() => w.adopter.release()).not.toThrow();
    expect(sent).toEqual([1, 0]);
    expect(w.adopter.marked).toBe(0);
    expect(w.rec.handleCount).toBe(0);
  });
  it('a persistently throwing core is reported once per instance across many frames and changes, even with the install\'s release between them; a rebuilt core reports again', () => {
    const w = world();
    const bad: HoverHighlightTarget = { setHighlight: () => { throw new Error('core down'); } };
    const i = installLike(w);
    w.rec.guid = DOOR;
    for (let f = 0; f < 20; f++) { w.rec.strength = 0.1 + f * 0.01; i.step(bad); }
    expect(i.logs.length).toBe(1);
    const bad2: HoverHighlightTarget = { setHighlight: () => { throw new Error('core 2 down'); } };
    for (let f = 0; f < 5; f++) { w.rec.strength = 0.5 + f * 0.01; i.step(bad2); }
    expect(i.logs.length).toBe(2);
  });
  it('withHeld adds the holder\'s copies after its own handle; off, it does not', () => {
    const w = world();
    w.rec.guid = GOBLIN;
    w.adopter.frame(w.target, w.feed);
    expect(w.calls.at(-1)!.handles).toEqual([11]);
    w.rec.withHeld = true;
    w.adopter.frame(w.target, w.feed);
    expect(w.calls.at(-1)!.handles).toEqual([11, 21, 22]);
  });
  it('the player (an OwnFind) never reaches the adopter: the record guid is 0, so nothing is marked', () => {
    const w = world();
    w.rec.guid = 0;
    w.adopter.frame(w.target, w.feed);
    expect(w.calls).toEqual([]);
  });
  it('a stale handle is dropped and an unknown guid marks nothing', () => {
    const w = world();
    w.recs.get(DOOR)!.h = -1;
    w.rec.guid = DOOR;
    w.adopter.frame(w.target, w.feed);
    expect(w.calls).toEqual([]);
    w.rec.guid = 0x70000999;
    w.adopter.frame(w.target, w.feed);
    expect(w.calls).toEqual([]);
    // a handle that goes stale while marked is cleared
    w.recs.get(DOOR)!.h = 12; w.rec.guid = DOOR;
    w.adopter.frame(w.target, w.feed);
    w.recs.get(DOOR)!.h = -1;
    w.adopter.frame(w.target, w.feed);
    expect(w.calls.map((c) => c.n)).toEqual([1, 0]);
  });
  it('a steady frame calls acgl2 once; a changed look or handle calls again', () => {
    const w = world();
    w.rec.guid = DOOR;
    for (let i = 0; i < 10; i++) w.adopter.frame(w.target, w.feed);
    expect(w.calls.length).toBe(1);
    w.rec.strength = 0.9;
    w.adopter.frame(w.target, w.feed);
    expect(w.calls.length).toBe(2);
    w.recs.get(DOOR)!.h = 40;
    w.adopter.frame(w.target, w.feed);
    expect(w.calls.at(-1)!.handles).toEqual([40]);
    expect(w.calls.length).toBe(3);
  });
  it('clearing the guid calls setHighlight with n = 0 once; style 0 does too', () => {
    const w = world();
    w.rec.guid = DOOR;
    w.adopter.frame(w.target, w.feed);
    w.rec.guid = 0;
    w.adopter.frame(w.target, w.feed);
    w.adopter.frame(w.target, w.feed);
    expect(w.calls.map((c) => c.n)).toEqual([1, 0]);
    w.rec.guid = DOOR;
    w.adopter.frame(w.target, w.feed);
    w.rec.style = 0;
    w.adopter.frame(w.target, w.feed);
    expect(w.calls.map((c) => c.n)).toEqual([1, 0, 1, 0]);
    expect(w.rec.handleCount).toBe(0);
  });
  it('release clears once and a new target is told again; no target or feed is a release', () => {
    const w = world();
    w.rec.guid = DOOR;
    w.adopter.frame(w.target, w.feed);
    w.adopter.frame(null, w.feed);
    expect(w.calls.map((c) => c.n)).toEqual([1, 0]);
    w.adopter.release();
    expect(w.calls.length).toBe(2);
    const t2 = fakeTarget();
    w.adopter.frame(t2.target, w.feed);
    expect(t2.calls.map((c) => c.n)).toEqual([1]);
  });
  it('works when setHighlight is absent (an older core): no throw, nothing sent', () => {
    const w = world();
    w.rec.guid = DOOR;
    const bare: HoverHighlightTarget = {};
    expect(() => { w.adopter.frame(bare, w.feed); w.rec.guid = 0; w.adopter.frame(bare, w.feed); w.adopter.release(); }).not.toThrow();
    expect(w.calls).toEqual([]);
  });
  it('at most 4 handles go out', () => {
    const w = world();
    w.recs.set(GOBLIN, { h: 11, held: [1, 2, 3, 4, 5].map((i) => ({ h: 30 + i, guid: 0x80000100 + i })) });
    w.rec.guid = GOBLIN; w.rec.withHeld = true;
    w.adopter.frame(w.target, w.feed);
    expect(w.calls.at(-1)!.n).toBe(4);
  });
  it('allocates nothing across 1000 steady frames, and under 128 B a frame while every frame changes the mark; the probe is sighted', () => {
    const w = world();
    w.rec.guid = GOBLIN; w.rec.withHeld = true;
    const sink = { n: 0, setHighlight: (_h: Int32Array, n: number) => { sink.n += n; } };
    const steady = (): void => { w.adopter.frame(sink, w.feed); };
    const got = allocPerFrame(steady, { frames: 1000, warmup: 20000 });
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    expect(sink.n, 'the steady mark was sent').toBeGreaterThan(0);
    // every frame a different mark (the worst a moving pointer does): the call to acgl2 carries seven numbers, whose boxing is V8's and costs per CHANGE, never per steady frame
    let i = 0;
    const flipping = (): void => { w.rec.guid = (i++ & 3) === 0 ? 0 : (i & 1 ? GOBLIN : SWORD); w.adopter.frame(sink, w.feed); };
    const flip = allocPerFrame(flipping, { frames: 1000, warmup: 20000 });
    console.log(`flipping: ${describeAlloc(flip)}`);
    expect(flip.bytesPerFrame, describeAlloc(flip)).toBeLessThan(128);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });
});
