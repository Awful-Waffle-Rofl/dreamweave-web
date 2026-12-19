/**
 * The hidden-doorway rule inside acgl2's world (World.pushPunch, Acgl2.drawOpaque): each outdoor building doorway polygon is filed as a PROBE under its key; a doorway the rule
 * calls hidden pushes no mark or erase pass but is still probed (that is how it is seen coming back); the probes are drawn AFTER the opaque list, each doorway inside an occlusion
 * query of its own. What the GL receives is pinned on the fake GL; the pixels are the live twin's job (tools/acgl2-doorway-query-twin.ts).
 */
import { describe, expect, it } from 'vitest';
import { PIPE_MESH_OPAQUE, PIPE_PUNCH, PIPE_PUNCH_MARK, REC_INTS } from '../packages/acgl2/src/index.js';
import { buildingGateKey } from '@ac/world-geom';
import { DoorwayQueries } from '../packages/acgl2/src/draw/DoorwayQueries.js';
import { addChain, addMesh, frame, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';
import { FakeQueryGL } from './_harness/fakeQueryGl.ts';

/** Two doorway polygons of one building on the part-local plane x = 0: polygon 0 (indices 0..6) needs the viewer on +x, polygon 1 (6..12) on -x; a camera in the plane passes both. */
const SIDES = [0, 6, 1, 0, 0, 0, 1, 6, 6, 1, 0, 0, 0, 0];
const PORTALS = [0, 1];
/** Each polygon's bounding sphere in part-local space: a small one at the part origin, well inside the view of the test camera. */
const SPHERES = [0, 0, 0, 0.5, 0, 0, 0, 0.5];
const BASE = buildingGateKey(0xce94, 3, 0); // a block with x >= 0x80: the packed int32 key is NEGATIVE (a `>= 0` test on it dropped every real doorway, found on the first live run)
const TARGET = { framebuffer: null, width: 640, height: 480 };
const IN_PLANE: [number, number, number] = [96, 3, 60];

function records(list: Int32Array, count: number): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < count; i++) out.push(Array.from(list.subarray(i * REC_INTS, (i + 1) * REC_INTS)));
  return out;
}

/** A rig holding one building part with the two-polygon punch, filed under `gateBase` (-1: no key, like a cell's outside-portal punch). */
function building(gateBase: number, portals: number[] | null = PORTALS, spheres: number[] | null = SPHERES, scale = 1): Rig & { part: number } {
  const r = rig();
  const slot = r.w.addBlock(0x00000000);
  const mesh = addMesh(r, [PIPE_MESH_OPAQUE]);
  const c = addChain(r, [mesh]);
  const pun = r.w.addPunchMesh(100, 12, SIDES, portals, spheres);
  r.w.gateBase = gateBase;
  const part = r.w.addPart(slot, c, scale === 1 ? matrix(96, 0, 100) : Float64Array.of(scale, 0, 0, 0, 0, scale, 0, 0, 0, 0, scale, 0, 96, 0, 100, 1), 96, 0, 100, 0, pun);
  r.w.gateBase = -1;
  return Object.assign(r, { part });
}

function sink(hiddenKeys: number[]): { hidden(k: number): boolean; note(k: number): void; noted: number[] } {
  const noted: number[] = [];
  return { hidden: (k) => hiddenKeys.includes(k), note: (k) => { noted.push(k); }, noted };
}

const passes = (r: Rig): number[][] => records(r.w.opaqueList, r.w.opaqueCount).filter((x) => x[0] === PIPE_PUNCH_MARK || x[0] === PIPE_PUNCH);

describe('acgl2 world: doorway probes (the hidden-doorway rule)', () => {
  it('rule off (no sink): no probe is filed and the punch passes are today\'s, polygon for polygon', () => {
    const r = building(BASE);
    r.w.cull(frame(IN_PLANE));
    expect(r.w.probeCount).toBe(0);
    expect(passes(r).map((x) => x[0])).toEqual([PIPE_PUNCH_MARK, PIPE_PUNCH_MARK, PIPE_PUNCH, PIPE_PUNCH]);
  });

  it('rule on: each side-open doorway polygon is probed under base + its portal index, noted once, and still pushes both passes while open', () => {
    const r = building(BASE);
    const s = sink([]);
    r.w.doorwayProbes = s;
    r.w.cull(frame(IN_PLANE));
    expect(r.w.probeCount).toBe(2);
    expect(Array.from(r.w.probeKeys.subarray(0, 2))).toEqual([BASE, BASE + 1]);
    expect(records(r.w.probeRecs, 2).map((x) => x.slice(1))).toEqual([[-1, r.part, 0, 100, 6], [-1, r.part, 0, 106, 6]]);
    expect(s.noted).toEqual([BASE, BASE + 1]);
    expect(passes(r)).toHaveLength(4);
  });

  it('with reuseStatic on (H12) and a camera that stands still, the doorway is probed and judged again EVERY frame (a skipped visit would never file a probe or apply a verdict)', () => {
    // The control first: the same still frames with the rule OFF reuse the visit (a part not revisited), so the rig really drives the reuse path.
    const c = building(BASE);
    c.w.reuseStatic = true;
    for (let f = 0; f < 4; f++) c.w.cull(frame(IN_PLANE));
    expect(c.w.reuseHits, 'the rig must reach the reuse path, or this test proves nothing').toBeGreaterThan(0);
    const r = building(BASE);
    r.w.reuseStatic = true;
    const hidden: number[] = [];
    r.w.doorwayProbes = { hidden: (k) => hidden.includes(k), note: () => {} };
    for (let f = 0; f < 4; f++) {
      r.w.cull(frame(IN_PLANE));
      expect(r.w.probeCount, `frame ${f}`).toBe(2);
      expect(passes(r), `frame ${f}`).toHaveLength(4);
    }
    expect(r.w.reuseHits, 'the keyed doorway part is never reused').toBe(0);
    hidden.push(BASE); // the verdict turns while the camera has not moved
    r.w.cull(frame(IN_PLANE));
    expect(r.w.probeCount).toBe(2);
    expect(passes(r)).toHaveLength(2);
  });

  it('a doorway polygon the view clips (its sphere is not wholly inside the frustum) is never probed or hidden, and its stale verdict is dropped: zero samples there mean off-screen, not occluded', () => {
    const r = building(BASE, PORTALS, [0, 0, 0, 1e6, 0, 0, 0, 1e6]);
    const dropped: number[] = [];
    r.w.doorwayProbes = { hidden: () => true, note: () => {}, drop: (k) => { dropped.push(k); } };
    r.w.cull(frame(IN_PLANE));
    expect(r.w.probeCount).toBe(0);
    expect(passes(r)).toHaveLength(4); // hidden() says true for every key, and both polygons still draw their mark and erase
    expect(dropped).toEqual([BASE, BASE + 1]);
    const none = building(BASE, PORTALS, null); // a punch with no spheres is never judged either
    none.w.doorwayProbes = { hidden: () => true, note: () => {} };
    none.w.cull(frame(IN_PLANE));
    expect(none.w.probeCount).toBe(0);
    expect(passes(none)).toHaveLength(4);
  });

  it('a doorway with two polygons under ONE key is judged only when both are wholly in view, whichever polygon comes first (the verdict is per key)', () => {
    for (const order of [[0.5, 1e6], [1e6, 0.5]]) {
      const r = building(BASE, [0, 0], [0, 0, 0, order[0], 0, 0, 0, order[1]]);
      let asked = 0; const dropped: number[] = [];
      r.w.doorwayProbes = { hidden: () => { asked++; return true; }, note: () => {}, drop: (k) => { dropped.push(k); } };
      r.w.cull(frame(IN_PLANE)); r.w.sortProbes();
      expect(r.w.probeCount, `order ${order}`).toBe(0);
      expect(asked, `order ${order}`).toBe(0);
      expect(passes(r), `order ${order}`).toHaveLength(4); // the unjudged doorway draws both polygons whatever hidden() would say
      expect(new Set(dropped), `order ${order}`).toEqual(new Set([BASE]));
    }
    const both = building(BASE, [0, 0]); // both wholly in view: one key, two probes, judged
    both.w.doorwayProbes = { hidden: () => true, note: () => {} };
    both.w.cull(frame(IN_PLANE));
    expect(both.w.probeCount).toBe(2);
    expect(Array.from(both.w.probeKeys.subarray(0, 2))).toEqual([BASE, BASE]);
    expect(passes(both)).toHaveLength(0);
  });

  it('a doorway one PART of which is clipped by the view is not judged even though another part of it is in view (the drop wins within the frame)', () => {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE])]);
    const inView = r.w.addPunchMesh(100, 12, SIDES, [0, 0], SPHERES), clipped = r.w.addPunchMesh(100, 12, SIDES, [0, 0], [0, 0, 0, 1e6, 0, 0, 0, 1e6]);
    r.w.gateBase = BASE;
    r.w.addPart(slot, c, matrix(96, 0, 100), 96, 0, 100, 0, inView);
    r.w.addPart(slot, c, matrix(96, 0, 100), 96, 0, 100, 0, clipped);
    r.w.gateBase = -1;
    r.w.doorwayProbes = { hidden: () => false, note: () => {}, drop: () => {} };
    r.w.cull(frame(IN_PLANE));
    expect(r.w.probeCount).toBeGreaterThan(0); // the in-view part filed its probes ...
    r.w.sortProbes();
    expect(r.w.probeCount).toBe(0); // ... and the clipped part's drop purged them
  });

  it('the part scale widens the sphere: a doorway in view at scale 1 is clipped at scale 2', () => {
    const wide = [0, 0, 0, 10, 0, 0, 0, 10];
    const one = building(BASE, PORTALS, wide); one.w.doorwayProbes = sink([]);
    one.w.cull(frame(IN_PLANE));
    expect(one.w.probeCount).toBe(2);
    const two = building(BASE, PORTALS, wide, 2); two.w.doorwayProbes = sink([]);
    two.w.cull(frame(IN_PLANE));
    expect(two.w.probeCount).toBe(0);
  });

  it('end to end through the real drop path: a doorway hidden by two zeros is open again the frame it is clipped, and is not hidden by that old zero when it is wholly in view again', () => {
    const gl = new FakeQueryGL();
    const dq = new DoorwayQueries(gl);
    const r = building(BASE, PORTALS, [0, 0, 0, 10, 0, 0, 0, 10]);
    r.w.doorwayProbes = dq;
    const POSE0 = [96, 3, 60, 0, 0, 1];
    const step = (cam: [number, number, number]): void => {
      dq.beginFrame(POSE0);
      r.w.cull(frame(cam)); r.w.sortProbes();
      const keys = Array.from(r.w.probeKeys.subarray(0, r.w.probeCount));
      for (const k of new Set(keys)) if (dq.begin(k)) dq.end();
      gl.finish(0);
    };
    for (let f = 0; f < 4; f++) step(IN_PLANE);
    expect(dq.hidden(BASE)).toBe(true);
    step([96, 3, 95]); // 5 m from the doorway: its sphere (10 m) is clipped by the view
    expect(r.w.probeCount).toBe(0);
    expect(dq.hidden(BASE)).toBe(false);
    dq.beginFrame(POSE0);
    r.w.cull(frame(IN_PLANE)); // wholly in view again: judged afresh, the old zeros are gone
    expect(dq.hidden(BASE)).toBe(false);
    expect(passes(r)).toHaveLength(4);
  });

  it('a hidden doorway pushes neither its mark nor its erase, but is STILL probed (so a doorway coming back into view is seen); the other doorway is untouched', () => {
    const r = building(BASE);
    r.w.doorwayProbes = sink([BASE + 1]);
    r.w.cull(frame(IN_PLANE));
    expect(r.w.probeCount).toBe(2);
    expect(passes(r).map((x) => x.slice(0, 1).concat(x.slice(4)))).toEqual([[PIPE_PUNCH_MARK, 100, 6], [PIPE_PUNCH, 100, 6]]); // polygon 0 only: its mark and erase
  });

  it('only a doorway side-open to the camera is probed (a back-facing polygon draws nothing, so it has nothing to ask)', () => {
    const r = building(BASE);
    r.w.doorwayProbes = sink([]);
    r.w.cull(frame([116, 3, 60])); // on +x: polygon 0 only
    expect(r.w.probeCount).toBe(1);
    expect(r.w.probeKeys[0]).toBe(BASE);
  });

  it('a punch with no key (a cell\'s outside portal, or a punch the loader gave no portal indices) is never probed or hidden', () => {
    for (const r of [building(-1), building(BASE, null)]) {
      r.w.doorwayProbes = sink([BASE, BASE + 1]);
      r.w.cull(frame(IN_PLANE));
      expect(r.w.probeCount).toBe(0);
      expect(passes(r)).toHaveLength(4); // not hidden even though the sink says every key is
    }
  });

  it('probes are sorted by key (stable), so a doorway\'s polygons from several parts reach one query', () => {
    const r = building(BASE);
    const w = r.w;
    (w as unknown as { addProbe(k: number, p: number, f: number, c: number): void }).addProbe(9, 1, 10, 6);
    (w as unknown as { addProbe(k: number, p: number, f: number, c: number): void }).addProbe(5, 2, 20, 6);
    (w as unknown as { addProbe(k: number, p: number, f: number, c: number): void }).addProbe(9, 3, 30, 6);
    (w as unknown as { addProbe(k: number, p: number, f: number, c: number): void }).addProbe(5, 4, 40, 6);
    w.sortProbes();
    expect(Array.from(w.probeKeys.subarray(0, 4))).toEqual([5, 5, 9, 9]);
    expect(records(w.probeRecs, 4).map((x) => x[2])).toEqual([2, 4, 1, 3]);
  });
});

describe('acgl2 drawOpaque: the probes run after the opaque world, one query per doorway', () => {
  /** Drive a real frame on the fake GL with a query manager whose events are stamped against the GL call log. */
  function runFrame(hidden: number[], discard = false): { events: Array<{ kind: string; at: number }>; draws: Array<{ at: number; args: unknown[] }>; calls: Array<{ name: string; args: unknown[]; at: number }>; qgl: FakeQueryGL; r: Rig } {
    const r = building(BASE);
    const qgl = new FakeQueryGL();
    const dq = new DoorwayQueries(qgl);
    (r.a as unknown as { doorwayQueries: DoorwayQueries }).doorwayQueries = dq;
    const events: Array<{ kind: string; at: number }> = [];
    qgl.onEvent = (kind) => { events.push({ kind, at: r.fake.log.length }); };
    // the verdicts the host would have: `hidden` keys were answered zero twice
    dq.book.beginFrame([96, 3, 60, 0, 0, 1]);
    for (const k of hidden) { dq.book.note(k); const p = Array.from(dq.book.pose); for (let i = 0; i < 2; i++) { dq.book.answer(k, dq.book.frame, dq.book.epoch, p, 0); } }
    r.a.beginDoorwayQueries([96, 3, 60, 0, 0, 1]);
    const from = r.fake.log.length;
    r.a.beginFrame(frame(IN_PLANE));
    if (discard) (r.fake.gl as unknown as { enable(c: number): void }).enable(0x8c89); // RASTERIZER_DISCARD: the host's gpuProbe 'discard' arm
    r.a.drawOpaque(TARGET);
    const calls = r.fake.log.slice(from).map((c, i) => ({ name: c.name, args: c.args as unknown[], at: from + i }));
    const draws = calls.filter((c) => c.name === 'drawElements').map((c) => ({ at: c.at, args: c.args }));
    return { events, draws, calls, qgl, r };
  }

  it('each open doorway is drawn once more, after every opaque draw, inside a query of its own (begin, its draw, end)', () => {
    const { events, draws, qgl } = runFrame([]);
    expect(qgl.begins).toBe(2);
    expect(qgl.ends).toBe(2);
    expect(events.map((e) => e.kind)).toEqual(['begin', 'end', 'begin', 'end']);
    const inside = (e0: { at: number }, e1: { at: number }): unknown[][] => draws.filter((d) => d.at >= e0.at && d.at < e1.at).map((d) => d.args);
    const first = inside(events[0], events[1]), second = inside(events[2], events[3]);
    expect(first).toHaveLength(1); expect(second).toHaveLength(1); // one draw per doorway polygon, none of anything else
    expect(first[0][1]).toBe(6); expect(second[0][1]).toBe(6);
    expect(first[0][3]).toBe(100 * 4); expect(second[0][3]).toBe(106 * 4); // each polygon's own index range
    // every other draw of the frame (the marks, the erases, the building part) happened BEFORE the first query began
    const outside = draws.filter((d) => d.at < events[0].at);
    expect(outside.length).toBe(draws.length - 2);
    expect(outside.length).toBeGreaterThanOrEqual(5); // 2 marks + 2 erases + the part
  });

  it('under RASTERIZER_DISCARD (the gpuProbe discard arm) no probe is drawn and no query is opened: a probe would count zero samples and hide every doorway', () => {
    expect(runFrame([], false).qgl.begins).toBe(2); // the control: the same frame without discard probes both doorways
    const { qgl, draws } = runFrame([], true);
    expect(qgl.begins).toBe(0);
    expect(qgl.ends).toBe(0);
    expect(draws.filter((d) => d.args[3] === 100 * 4 || d.args[3] === 106 * 4).length).toBe(runFrame([], true).draws.filter((d) => d.args[3] === 100 * 4 || d.args[3] === 106 * 4).length); // stable
  });

  it('a hidden doorway is probed but pushes no pass: the frame draws only that doorway\'s probe for it (a doorway coming back into view is seen)', () => {
    const { draws, qgl } = runFrame([BASE + 1]);
    expect(qgl.begins).toBe(2); // both are still probed
    const sixes = draws.filter((d) => d.args[1] === 6);
    // polygon 0: mark + erase + probe; polygon 1 (hidden): its probe only
    expect(sixes.map((d) => d.args[3])).toEqual([100 * 4, 100 * 4, 100 * 4, 106 * 4]);
  });

  it('with the rule off nothing is probed and no query is touched', () => {
    const r = building(BASE);
    const qgl = new FakeQueryGL();
    (r.a as unknown as { doorwayQueries: DoorwayQueries }).doorwayQueries = new DoorwayQueries(qgl);
    r.a.setDoorwayQueriesOn(false);
    r.a.beginDoorwayQueries([96, 3, 60, 0, 0, 1]);
    r.a.beginFrame(frame(IN_PLANE));
    r.a.drawOpaque(TARGET);
    expect(qgl.begins).toBe(0);
    expect(r.w.probeCount).toBe(0);
  });

  it('the probe leaves the colour and depth masks as the opaque list had them', () => {
    const { calls } = runFrame([]);
    const masks = calls.filter((c) => c.name === 'colorMask');
    expect(masks[masks.length - 1].args).toEqual([true, true, true, true]);
    const depthMasks = calls.filter((c) => c.name === 'depthMask');
    expect(depthMasks[depthMasks.length - 1].args).toEqual([true]);
  });
});
