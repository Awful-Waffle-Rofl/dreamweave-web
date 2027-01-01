/**
 * acgl2 host: what the server-object feed's `update` allocates per frame, measured on its own (the driver writes poses from precomputed arrays, so no
 * `Math.sin` or Quaternion setter is in the measured window). The numbers are printed (`ALLOC ...`) so a regression is visible; the assertions are loose
 * ceilings per object per frame and a positive control. Variants: outdoor, animation frames, indoor (cell ids above 2^31, every object's record carrying its int32 `cellId`) and held copies (8 of 80 holders carry one: the per-frame re-evaluation of each copy).
 */
import { TestNode, TestRaycaster, Vec3 } from './_harness/testNode.js';
import { describe, expect, it } from 'vitest';
import { ItemType, PhysicsState } from '@ac/shared';
import { Acgl2ObjectFeed, type Acgl2ObjectTarget, type FeedFrame, type FeedObject } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import type { Acgl2ObjectKnobs } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { acgl2FindUnderRay, type Acgl2PickObjects } from '../packages/renderer/src/dreamweave/acgl2/pick.ts';
import type { ServerObject } from '../packages/renderer/src/world/ServerObjectManager.ts';
import { drawnParts } from './_harness/drawnParts.ts';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { recordFromRoot } from './_harness/objectRecordFixture.ts';
import { hangCopy } from './_harness/heldCopyFixture.ts';
import { controlGrowth, youngGrowth } from './_harness/youngGrowth.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { SelfFeedSource } from '../packages/renderer/src/dreamweave/acgl2/selfSource.ts';
import { applyViewerFade } from '../packages/renderer/src/scene/ViewerFade.ts';
import { LIGHT_HIGH } from '../packages/renderer/src/world/SelectionLighting.ts';
import { offCameraPoseSource, setOffCameraPoseOverride } from '../packages/renderer/src/dreamweave/perf/offCameraPose.ts';
import type { OffCameraView } from '../packages/renderer/src/dreamweave/perf/offCameraPose.ts';
import type { PoseEnds } from '../packages/world-geom/src/AnimationPlayer.ts';

const NO_ENDS: PoseEnds['from'] = [];

const N = 80, PARTS = 6, FRAMES = 1500;
const K: Acgl2ObjectKnobs = { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: false };

/** A target that accepts everything and keeps nothing per call (no map writes: its own cost must not be in the window). */
class NullTarget implements Acgl2ObjectTarget {
  next = 1;
  create(): number { return this.next++; }
  setPose(): boolean { return true; }
  attach(): boolean { return true; }
  detach(): boolean { return true; }
  hide(): boolean { return true; }
  remove(): boolean { return true; }
  isFiled(): boolean { return true; }
  setScale(): boolean { return true; }
  setPhysicsState(): boolean { return true; }
  setDrawn(): boolean { return true; }
  setTranslucency(): boolean { return true; }
  setLuminosity(): boolean { return true; }
  setDiffuse(): boolean { return true; }
}

/** A NullTarget that also answers picks (A5.3): each `pick` names the next handle it created, in turn, in one reused record. */
class PickTarget extends NullTarget {
  private k = 0;
  private readonly hit = { handle: 0, distance: 3 };
  pick(): { readonly handle: number; readonly distance: number } | null {
    const n = this.next - 1;
    if (n <= 0) return null;
    this.hit.handle = 1 + (this.k++ % n);
    return this.hit;
  }
}

function build(variant: 'outdoor' | 'cells' | 'frames' | 'held' | 'kept', low = false, target: Acgl2ObjectTarget = new NullTarget(), offCamera?: () => OffCameraView | null, budgetMs = 0): { step(): void; read(): number; drawn(): number; feed: Acgl2ObjectFeed; world: Map<number, FeedObject> } {
  const world = new Map<number, FeedObject>();
  const records: ObjectRecord[] = [];
  for (let i = 0; i < N; i++) {
    const g = new TestNode();
    for (let p = 0; p < PARTS; p++) { const part = new TestNode(); part.name = `part_${p}`; g.add(part); }
    // Every object has a record, as the host makes one with the mesh: its cell is an int32 (an env cell for the indoor variant, `low`: the same id below 2^31), a land cell
    // (isEnvCell false, so cell 0) for the rest. The record holds the int32 itself, so the feed's one load site never meets an id above 2^31 as a heap number.
    const record = recordFromRoot(g, variant === 'cells' || variant === 'kept' ? ((low ? 0x29b40100 : 0xa9b40100) + i) : (0xa9b40000 + i));
    if (variant === 'held' && i % 10 === 0) { // 8 holders, each with one held copy under part_1: the per-frame re-check of the copy (item lookup, eligibility, lights, recolouring)
      const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = (low ? 0x10000000 : 0x90000000) + i;
      hangCopy(g.children[1], copy);
    }
    records.push(record);
    world.set(0x80000100 + i, {
      guid: 0x80000100 + i, setupId: 0x02000001 + (i % 7), itemType: ItemType.Creature, objectDescFlags: 0, mesh: g, record, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
      wielderId: 0, placement: undefined, translucency: 0, physics: undefined,
      // 'kept': a lamp that is NoDraw and lit in an env cell acgl2 holds: the feed builds it once and poses it undrawn every frame (keepLit), filing no part
      physicsState: variant === 'kept' ? PhysicsState.NoDraw | PhysicsState.LightingOn : 0, setupHasLights: variant === 'kept', // one shape for every variant: a second shape makes the feed's reads polymorphic
    } as unknown as FeedObject);
  }
  if (variant === 'held') {
    for (let i = 0; i < N; i += 10) {
      world.set((low ? 0x10000000 : 0x90000000) + i, {
        guid: (low ? 0x10000000 : 0x90000000) + i, setupId: 0x02000100, itemType: ItemType.MeleeWeapon, objectDescFlags: 0, mesh: null, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
        wielderId: 0x80000100 + i, placement: undefined, translucency: 0, physics: { scale: 1 },
      } as unknown as FeedObject);
    }
  }
  const fr: FeedFrame[] = [0, 1, 2, 3, 4, 5].map((k) => ({ origin: { x: k, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }));
  const frames = new Map<number, FeedFrame[]>();
  if (variant === 'frames') for (const k of world.keys()) frames.set(k, fr);
  const feed = new Acgl2ObjectFeed({ objects: () => world, frames: (g) => frames.get(g) ?? null, cellHeld: () => true, cellVersion: () => 1, ...(budgetMs > 0 ? { workBudgetMs: () => budgetMs } : {}), ...(offCamera ? { offCamera, frameEnds: (_g: number, out: PoseEnds) => { out.from = NO_ENDS; out.to = NO_ENDS; return true; } } : {}) }, () => {});
  feed.attach(target);
  // The driver: positions from a precomputed table, indexed by frame (no arithmetic that makes a number in the window).
  const xs = new Float64Array(64); for (let i = 0; i < xs.length; i++) xs[i] = 5 + i * 0.1;
  const sink: TestNode[] = [];
  let t = 0;
  for (let i = 0; i < 6; i++) feed.update(++t, K);
  return {
    step(): void { const x = xs[t & 63]; for (let i = 0; i < N; i++) records[i].pos[0] = x; feed.update(++t, K); },
    read(): number { let s = 0; for (let i = 0; i < N; i++) s = (s + records[i].cellId) | 0; return s; },
    drawn(): number { sink.length = 0; drawnParts(feed, world.values(), sink); return sink.length; },
    feed, world,
  };
}

/** The young-generation reading drops whenever a scavenge runs inside the window, so it only ever under-reports: the largest of several repeats is the estimate. */
function worst(step: () => void): number {
  for (let i = 0; i < 400; i++) step(); // tier up before measuring
  let m = -Infinity;
  for (let k = 0; k < 4; k++) m = Math.max(m, youngGrowth(step, FRAMES));
  return m;
}

describe('server-object feed: bytes per update, isolated', () => {
  it('prints the worst young-generation growth per object per frame for outdoor, indoor and animated objects, and a positive control', () => {
    const out: string[] = [];
    const per: Record<string, number> = {};
    for (const v of ['frames', 'outdoor', 'cells', 'held'] as const) {
      const r = build(v);
      expect(r.drawn()).toBe(N * PARTS); // held: every holder is drawn too, so every copy was attached
      const a = worst(() => r.step());
      per[v] = a / (N * FRAMES);
      out.push(`${v} ${a} (${per[v].toFixed(2)} B/object/frame)`);
    }
    // A bare read of the record's `cellId` in this loop (reference: costs ~0).
    const cellRead = build('cells');
    const readOnly = worst(() => { cellRead.read(); });
    out.push(`bare read of cellId ${readOnly} (${(readOnly / (N * FRAMES)).toFixed(2)} B/object/frame)`);
    // Probes (printed, not asserted): the same loops with the id below 2^31 (a Smi): the reference for what a number above 2^31 costs.
    for (const v of ['cells', 'held'] as const) {
      const lo = build(v, true);
      const a = worst(() => lo.step());
      out.push(`${v} with the id below 2^31 ${a} (${(a / (N * FRAMES)).toFixed(2)} B/object/frame)`);
    }
    const c = build('outdoor');
    let keep: number[] | null = null;
    const control = worst(() => { c.step(); keep = new Array<number>(128).fill(1.5); });
    void keep;
    console.log('ALLOC ' + out.join(' | ') + ` | control ${control}`);
    expect(controlGrowth()).toBeGreaterThan(250_000);
    expect(control).toBeGreaterThan(800_000);
    // Ceiling (not zero): 8 B per object per frame for every variant (measured 0.04 to 0.09 B).
    for (const v of Object.keys(per)) expect(per[v], v).toBeLessThan(8);
  });
});

/** DreamWeave perf (`?buildbudget=`): with nothing waiting, the time budget adds no allocation. */
describe('server-object feed: the time budget costs no allocation once nothing waits', () => {
  it('80 built objects, 8 with a held copy, stay under the same ceiling', () => {
    const r = build('held', false, new NullTarget(), undefined, 6);
    expect(r.drawn()).toBe(N * PARTS);
    const per = worst(() => r.step()) / (N * FRAMES);
    console.log(`ALLOC time budget ${per.toFixed(2)} B/object/frame`);
    expect(per).toBeLessThan(8);
  });
});

/** DreamWeave perf (`?offcamerapose=`): the skip path, every body off camera with the sun shadow on (the longer test), through the real source function. */
describe('server-object feed: an off-camera body costs no allocation', () => {
  it('80 skipped bodies stay under the same ceiling', () => {
    class Bounded extends NullTarget { offCameraBounds(_h: number, _from: unknown, _to: unknown, out: Float64Array): boolean { out[0] = 3; out[1] = 3; return true; } }
    setOffCameraPoseOverride(true);
    try {
      // Only x >= 1000 is in view; every body stands at 5..11. The map's sun is straight up, so the shadow lands under the body.
      const planes = new Float64Array([1, 0, 0, -1000, ...Array.from({ length: 5 }, () => [0, 0, 0, 1]).flat()]);
      const map = new Float64Array(16); map[6] = -1;
      const r = build('outdoor', false, new Bounded(), offCameraPoseSource(() => planes, { valid: true, map, charAnchored: true, wholeObjects: true }));
      r.step();
      expect(r.feed.counts.offCamera).toBe(N); // the measured loop is the skip path
      expect(r.feed.counts.drawn).toBe(0);
      const per = worst(() => r.step()) / (N * FRAMES);
      console.log(`ALLOC off camera ${per.toFixed(2)} B/object/frame`);
      expect(per).toBeLessThan(8);
    } finally { setOffCameraPoseOverride(null); }
  });
});

/**
 * The local player (A4.7b): the source's `read` and the feed's self path, with `allocPerFrame` (README "Allocation rules"). The player moves and swaps between two
 * frame arrays every frame (its animation player's own arrays), carries one held copy and an indoor cell id above 2^31; the viewer fade and the selection are
 * steady (a change costs a boxed argument at its write, which `verify-acgl2-object-state.ts` measures). The controls: a source that allocates a FeedPlayer per
 * call, and the probe's own positive control, must both read above the bound.
 */
describe('the local player: bytes per update (allocPerFrame)', () => {
  function arm(allocatingSource: boolean, fade: number, indoor: boolean) {
    const model = new TestNode();
    for (let p = 0; p < PARTS; p++) { const part = new TestNode(); part.name = `part_${p}`; model.add(part); }
    const copy = new TestNode(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = 0x80000011;
    const fr = (z: number): FeedFrame[] => [0, 1, 2, 3, 4, 5].map((k) => ({ origin: { x: k, y: 0, z }, orientation: { x: 0, y: 0, z: 0, w: 1 } }));
    const arrays = [fr(0), fr(0.1)];
    const visual = { setupId: 0x02000011, objScale: 1, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [] };
    const app = { basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [] };
    let n = 0;
    const record = recordFromRoot(model);
    record.noDegrade = true;
    hangCopy(model.children[1], copy); // the held copy: a record on the player's own record
    const src = new SelfFeedSource(record, {
      guid: () => 0x50000001, built: () => true, setupId: () => 0x02000001, appearance: () => app, placement: () => undefined, physicsState: () => 0,
      frames: () => arrays[n & 1], cell: () => (indoor ? 0xa9b40155 | 0 : 0), heldVisual: () => visual,
    });
    src.setLevels(LIGHT_HIGH); src.setHeldLevels(0x80000011, LIGHT_HIGH);
    if (fade > 0) applyViewerFade(record, fade);
    const read = allocatingSource ? (): ReturnType<typeof src.read> => { const p = src.read(); return p ? { ...p } : p; } : src.read;
    const noWorld = new Map<number, FeedObject>(); // one empty world for every frame: a `new Map()` in the source is the test's own 184 B
    const feed = new Acgl2ObjectFeed({ objects: () => noWorld, frames: () => null, cellHeld: () => true, cellVersion: () => 1, player: read }, () => {});
    feed.attach(new NullTarget());
    const xs = new Float64Array(64); for (let i = 0; i < xs.length; i++) xs[i] = 5 + i * 0.1;
    const sink: TestNode[] = [];
    const step = (): void => { n++; record.pos[0] = xs[n & 63]; feed.update(n, K); };
    for (let i = 0; i < 6; i++) step();
    sink.length = 0; drawnParts(feed, [], sink, { guid: 0x50000001, mesh: model });
    return { step, drawn: sink.length };
  }
  const opts = { frames: 1000, windows: 8, warmup: 30000 };

  for (const [name, fade, indoor] of [['outdoor, opaque', 0, false], ['outdoor, fade steady at 0.5', 0.5, false], ['indoor (cell id above 2^31)', 0, true]] as const) {
    it(`${name}: the player, its animation arrays swapping every frame and one held copy, allocate nothing once warm`, () => {
      const a = arm(false, fade, indoor);
      expect(a.drawn).toBe(PARTS); // it is drawn, the copy attached: the zero is not an idle loop's
      const res = allocPerFrame(a.step, opts);
      console.log(`A47B_ALLOC ${name} ${res.bytesPerFrame.toFixed(2)} B/frame, floor ${res.noiseFloor.toFixed(2)}`);
      expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
    });
  }

  it('positive controls: a source that builds a FeedPlayer per call reads above the bound, and so does the probe\'s own control', () => {
    const a = arm(true, 0, false);
    const res = allocPerFrame(a.step, opts);
    console.log(`A47B_ALLOC allocating source ${res.bytesPerFrame.toFixed(2)} B/frame`);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeGreaterThan(20);
    const control = positiveControl({ frames: 1000, windows: 8, warmup: 2000 });
    expect(control.bytesPerFrame, describeAlloc(control)).toBeGreaterThan(100);
  });
});

describe('host pick path (A5.3): what a hover allocates on the acgl2 side', () => {
  it('acgl2FindUnderRay over a real feed (80 holders, 8 held copies) resolves every handle to its guid by lookup: the feed pick allocates under 8 B per pick, the whole host find under 24 B (allocPerFrame: 16 B, open: guid key boxing, was about 75 B by youngGrowth before the filter closure moved out of drawnFilterOf); positive control', () => {
    const target = new PickTarget();
    const r = build('held', false, target);
    const n = target.next - 1;
    expect(n).toBe(N + N / 10); // every holder and every copy is in the layer
    // Every handle resolves: a holder's to its guid, a copy's to the HELD ITEM's guid.
    const seen = new Set<number>();
    for (let i = 0; i < n; i++) { const a = r.feed.pick({ origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 1 }, near: 0, far: Infinity }); expect(a).not.toBeNull(); seen.add(a!.guid); }
    expect(seen.size).toBe(n);
    for (let i = 0; i < N; i += 10) expect(seen.has(0x90000000 + i)).toBe(true);
    const objects: Acgl2PickObjects = { getAllObjects: () => r.world as unknown as ReadonlyMap<number, ServerObject> };
    const rc = new TestRaycaster(new Vec3(0, 1, -5), new Vec3(0, 0, 1));
    let found = 0;
    const pickOnce = (): void => { if (acgl2FindUnderRay(r.feed, objects, rc, true) !== null) found++; };
    const PICKS = 20_000;
    for (let i = 0; i < 2000; i++) pickOnce();
    // The whole find with the real feed, through allocPerFrame (it discards windows that scavenged; youngGrowth read about 2x higher on this loop: 36.7 vs 16.0).
    const whole = allocPerFrame(pickOnce, { frames: 2000, windows: 8, warmup: 30000 });
    const a = whole.bytesPerFrame * PICKS;
    let keep: number[] | null = null;
    const control = Math.max(...[0, 1, 2, 3].map(() => youngGrowth(() => { pickOnce(); keep = new Array<number>(16).fill(1.5); }, PICKS)));
    void keep;
    // Probes (printed): which piece allocates. The feed's own pick; the same two with every guid below 2^31 (Smis); a bare Map.get with a guid above 2^31.
    const ray0 = { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 1 }, near: 0, far: Infinity };
    const feedOnly = Math.max(...[0, 1].map(() => youngGrowth(() => { r.feed.pick(ray0); }, PICKS)));
    const lowT = new PickTarget();
    const lo = build('held', true, lowT);
    const loObjects: Acgl2PickObjects = { getAllObjects: () => lo.world as unknown as ReadonlyMap<number, ServerObject> };
    for (let i = 0; i < 2000; i++) acgl2FindUnderRay(lo.feed, loObjects, rc, true);
    const lowFind = Math.max(...[0, 1].map(() => youngGrowth(() => { acgl2FindUnderRay(lo.feed, loObjects, rc, true); }, PICKS)));
    const lowFeed = Math.max(...[0, 1].map(() => youngGrowth(() => { lo.feed.pick(ray0); }, PICKS)));
    const rec = { guid: 0x80000105 };
    let sink2 = 0;
    const bareGet = Math.max(...[0, 1].map(() => youngGrowth(() => { if (r.world.get(rec.guid)) sink2++; }, PICKS)));
    void sink2;
    console.log(`ALLOC host pick ${a} over ${PICKS} picks (${(a / PICKS).toFixed(2)} B/pick) | feed.pick only ${(feedOnly / PICKS).toFixed(2)} | guids below 2^31: find ${(lowFind / PICKS).toFixed(2)}, feed.pick ${(lowFeed / PICKS).toFixed(2)} | bare Map.get(guid above 2^31) ${(bareGet / PICKS).toFixed(2)} B/call | control ${control}`); // eslint-disable-line no-console
    expect(found).toBeGreaterThan(0);
    expect(control).toBeGreaterThan(PICKS * 64);
    // The feed's half (the handle -> guid lookup that replaced a closure walk of every record) is the pinned zero: under 8 B (measured 3.2 B).
    expect(feedOnly / PICKS).toBeLessThan(8);
    // The stubbed find reads 0 B in verify-acgl2-pick-host-alloc.ts. About 16 B per pick
    // REMAINS with the real feed and is production-side, not the fixture's: the stubbed find reads 0, and a bare Map.get with a guid above 2^30 reads 19 B in this loop.
    // Likely cause (hypothesis, not proven): the feed's reused pick-record guid field is reassigned, so passing it to Map.get boxes a heap number, where the stub's constant
    // field does not. OPEN item, no fix here (one find per mouse move). The ceiling is a tripwire for a NEW per-pick allocation, not the target.
    expect(whole.bytesPerFrame, describeAlloc(whole)).toBeLessThan(24);
  });
});

/**
 * Part state on the record (C1a-2): what the feed allocates per frame for creatures whose parts differ in state. Every creature has two parts at different translucencies and one
 * script-luminous part (filed on its record the way the writers file them). Steady state: the feed reads the record's per-part arrays through a cache keyed by the record's part
 * version, so nothing is written to the layer and nothing is allocated. Fading: one part's translucency changes every frame (an Int32 from a precomputed table, as the writer stores
 * it), so each frame the feed re-derives the part state and writes the layer: a bounded cost, printed and held under a ceiling. Both rows assert the layer WAS written (or not) by
 * counting the calls, so a zero is not an idle loop's.
 */
describe('part state on the record: bytes per update (allocPerFrame)', () => {
  const M = 40;
  class CountingTarget extends NullTarget {
    translucency = 0; luminosity = 0;
    override setTranslucency(): boolean { this.translucency++; return true; }
    override setLuminosity(): boolean { this.luminosity++; return true; }
  }
  function arm(fading: boolean) {
    const world = new Map<number, FeedObject>();
    const records: ObjectRecord[] = [];
    for (let i = 0; i < M; i++) {
      const g = new TestNode();
      for (let p = 0; p < PARTS; p++) { const part = new TestNode(); part.name = `part_${p}`; g.add(part); }
      const record = recordFromRoot(g, 0xa9b40000 + i);
      record.setPart(1, 500_000, false, NaN, NaN); // half translucent
      record.setPart(2, 250_000, false, NaN, NaN); // a quarter translucent
      record.setPart(3, 0, false, 0.6, NaN); // script luminosity
      records.push(record);
      world.set(0x80000200 + i, {
        guid: 0x80000200 + i, setupId: 0x02000001 + (i % 7), itemType: ItemType.Creature, objectDescFlags: 0, mesh: g, record, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
        wielderId: 0, placement: undefined, translucency: 0, physics: undefined,
      } as unknown as FeedObject);
    }
    const target = new CountingTarget();
    const feed = new Acgl2ObjectFeed({ objects: () => world, frames: () => null, cellHeld: () => true, cellVersion: () => 1 }, () => {});
    feed.attach(target);
    const xs = new Float64Array(64); for (let i = 0; i < xs.length; i++) xs[i] = 5 + i * 0.1;
    const qs = new Int32Array(64); for (let i = 0; i < qs.length; i++) qs[i] = 100_000 + i * 10_000; // 0.1 to 0.73
    const sink: TestNode[] = [];
    let t = 0;
    for (let i = 0; i < 6; i++) feed.update(++t, K);
    const step = (): void => {
      const x = xs[t & 63], q = qs[t & 63];
      for (let i = 0; i < M; i++) { records[i].pos[0] = x; if (fading) records[i].setPart(1, q, false, NaN, NaN); }
      feed.update(++t, K);
    };
    sink.length = 0; drawnParts(feed, world.values(), sink);
    return { step, target, drawn: sink.length };
  }
  const opts = { frames: 400, windows: 8, warmup: 20000 };

  // Before 'steady state' on purpose: both cases share the feed's part write (syncPartsOf). In a traced failing run V8 compiled it during the steady case, where setTranslucency is
  // almost never called, left that call out of line and did not recompile, so every later write boxed its value: 16 B a creature, 640 B/frame, the figure 4 CI runs read from
  // 2026-12-30 to 2027-01-01. Fading frames call it for every creature on every frame. In this order 0 of 24 loaded runs of the file read 640 (6 of 28 before).
  it('fading part: one part\'s translucency changes every frame on every creature; the feed writes the layer each frame and stays under a bounded cost', () => {
    const a = arm(true);
    const t0 = a.target.translucency;
    for (let i = 0; i < 64; i++) a.step();
    expect(a.target.translucency - t0, 'every creature\'s fade reached the layer every frame').toBeGreaterThanOrEqual(64 * M);
    const res = allocPerFrame(a.step, opts);
    console.log(`PARTSTATE_ALLOC fading ${res.bytesPerFrame.toFixed(2)} B/frame over ${M} creatures (${(res.bytesPerFrame / M).toFixed(2)} B/creature), floor ${res.noiseFloor.toFixed(2)}`);
    expect(res.bytesPerFrame / M, describeAlloc(res)).toBeLessThan(8);
    const control = positiveControl({ frames: 400, windows: 8, warmup: 2000 });
    expect(control.bytesPerFrame, describeAlloc(control)).toBeGreaterThan(100);
  });

  it('steady state: two translucent parts and one luminous part per creature allocate nothing once warm, and write nothing to the layer', () => {
    const a = arm(false);
    expect(a.drawn).toBe(M * PARTS); // drawn
    expect(a.target.luminosity).toBeGreaterThan(0); // the script-luminous part reached the layer at the first frames
    const t0 = a.target.translucency, l0 = a.target.luminosity;
    const res = allocPerFrame(a.step, opts);
    console.log(`PARTSTATE_ALLOC steady ${res.bytesPerFrame.toFixed(2)} B/frame over ${M} creatures, floor ${res.noiseFloor.toFixed(2)}`);
    expect(a.target.translucency, 'a steady part state is not rewritten').toBe(t0);
    expect(a.target.luminosity).toBe(l0);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThanOrEqual(Math.max(res.noiseFloor, 0.5));
  });
});

// After 'part state on the record' on purpose: a describe that runs a lit NoDraw object through the feed before 'part state on the record' makes that probe's fade write box (640 B/frame), the feed's reads having seen a second shape of object first.
describe('server-object feed: the kept-lit path, bytes per update', () => {
  it('the kept-lit path (lit NoDraw lamps in held env cells: keepLit builds each once, then poses it undrawn every frame) allocates nothing once warm, and really runs: every lamp is created, none is drawn', () => {
    const r = build('kept');
    expect(r.drawn()).toBe(0); // nothing is drawn: the parts stay with three
    const a = worst(() => r.step());
    const kept = (r.feed as unknown as { recs: Map<number, { undrawn: boolean; lightsKept: boolean; posed: boolean }> }).recs;
    let n = 0; for (const rec of kept.values()) if (rec.undrawn && rec.lightsKept) n++;
    expect(n, 'every record is kept undrawn for its lights (an idle loop proves nothing)').toBe(N);
    console.log(`ALLOC kept ${a} (${(a / (N * FRAMES)).toFixed(2)} B/object/frame)`);
    expect(a / (N * FRAMES)).toBeLessThan(8);
    let keep: number[] | null = null;
    const control = worst(() => { r.step(); keep = new Array<number>(128).fill(1.5); }); // the probe's positive control: one array per frame on top of the kept path
    void keep;
    expect(control).toBeGreaterThan(800_000);
  });
});

/** E7: the weapon-glow scan walks the feed's held copies every 15 frames (`forEachHeldCopy`): with a bound visitor it builds no closure, no iterator, no array. */
describe('E7: forEachHeldCopy allocates nothing per walk', () => {
  it('8 holders with a held copy each, a bound visitor: under the probe ceiling, with a positive control', () => {
    const r = build('held');
    expect(r.drawn()).toBe(N * PARTS); // the control that the copies are attached: held copies exist to be visited
    let sum = 0;
    const visit = (h: number, g: number): void => { sum = (sum + h + (g & 7)) | 0; };
    const step = (): void => { r.feed.forEachHeldCopy(visit); };
    step();
    expect(sum, 'the walk visited copies').not.toBe(0);
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`forEachHeldCopy: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });
});
