/**
 * Very High's highres level on acgl2: Environment Texture Detail "Very High" with the HiFi dat mounted draws a textured surface's level 0 (client_highres.dat), as the three client
 * at fdf0e334 did (TextureManager.getTexture -> hiResSourceFor -> TextureSamplerPrefs.applyTo; usesHighResLevel('environment')); every other level, and Classic, draws the portal level.
 *
 * The chain under test is the host's real one up to the decode: the real TextureSamplerPrefs -> `acgl2FrameSources` -> `FrameInputBuilder` (what the host sends) and the real
 * `ModelLib` over real texture arrays on the fake GL, with only the dat's decode stubbed so the level it is CALLED with (the argument the runtime receives) is what is recorded.
 * The streamed-dat control is the same fake `StreamedDat` the streaming-retry tests use: a listed file reads null and counts a miss until it arrives.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { TextureArrays } from '../packages/acgl2/src/gl/TextureArrays.js';
import { Acgl2, ModelLib, OVERRIDE_REFUSED, type FrameInput } from '../packages/acgl2/src/index.js';
import { AppearanceLib } from '../packages/acgl2/src/world/Appearance.js';
import { DetailTextures } from '../packages/acgl2/src/gl/DetailTextures.js';
import { setMissClock } from '../packages/acgl2/src/world/MissGate.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { noteDatMiss } from '../packages/dat-parser/src/streaming/DatMiss.js';
import { SurfaceType } from '../packages/dat-parser/src/file-types/Surface.js';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { acgl2FrameSources } from '../packages/renderer/src/dreamweave/acgl2/optionSources.js';
import { DegradeLod } from '../packages/renderer/src/models/DegradeLod.js';
import { DetailTexturing } from '../packages/renderer/src/models/DetailTexturing.js';
import { TextureSamplerPrefs } from '../packages/renderer/src/models/TextureSamplerPrefs.js';
import { TestCamera } from './_harness/testNode.js';
import { recordOfCamera } from './_harness/cameraRecordOf.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

afterEach(() => { setMissClock(null); });

/** A streamed dat: a listed file reads null (and counts a miss) until `arrive`. `resident` ones are here from the start. */
class StreamedDat {
  readonly files = new Map<number, ArrayBuffer>();
  private readonly here = new Set<number>();
  add(id: number, bytes: ArrayBuffer, resident = false): this { this.files.set(id, bytes); if (resident) this.here.add(id); return this; }
  arrive(id: number): void { this.here.add(id); }
  readonly reads = new Map<number, number>();
  getFileData(id: number): ArrayBuffer | null {
    this.reads.set(id, (this.reads.get(id) ?? 0) + 1);
    const f = this.files.get(id);
    if (!f) return null;
    if (!this.here.has(id)) { noteDatMiss(); return null; }
    return f.slice(0);
  }
  hasFile(id: number): boolean { return this.files.has(id); }
  isResident(id: number): boolean { return this.here.has(id); }
}

function surfaceFile(type: number, tex: number): ArrayBuffer {
  const b = new ArrayBuffer(24);
  const dv = new DataView(b);
  dv.setUint32(0, type, true); dv.setUint32(4, tex, true); dv.setUint32(8, 0, true);
  dv.setFloat32(12, 0, true); dv.setFloat32(16, 0, true); dv.setFloat32(20, 1, true);
  return b;
}
const px = (w: number, h: number, v: number): Uint8Array => new Uint8Array(w * h * 4).fill(v);
const SURF = 0x08000001, TEX = 0x05000001, TEX_ONE_LEVEL = 0x05000002, SURF_ONE = 0x08000002;
const L0 = 0x06000010; // TEX's level-0 file (client_highres.dat)
const OTHER = 0x05000003; // a texture an ObjDesc swaps in
const OTHER_L0 = 0x06000011;
const LATE = 0x05000004; // a texture whose level-0 leaf has not streamed in
const LATE_L0 = 0x06000012;
const SURF_B = 0x08000003; // a second surface, textured OTHER
const BAD = 0x05000005, BAD_L0 = 0x06000013; // a texture whose level-0 leaf is resident but does not decode
const PORTAL_PX = 64, HIRES_PX = 256;

interface Call { id: number; level: string | undefined }

function rig(arrayOpts: { maxTotalBytes?: number; maxGroupBytes?: number; startLayers?: number; startBucketBytes?: number } = {}) {
  const fake = createFakeGl();
  const arrays = new TextureArrays(fake.gl, new GlStateCache(fake.gl), fake.limits, arrayOpts);
  const portal = new StreamedDat()
    .add(SURF, surfaceFile(SurfaceType.Base1Image, TEX), true)
    .add(SURF_ONE, surfaceFile(SurfaceType.Base1Image, TEX_ONE_LEVEL), true)
    .add(SURF_B, surfaceFile(SurfaceType.Base1Image, OTHER), true);
  const hifi = new StreamedDat().add(L0, new ArrayBuffer(4)).add(OTHER_L0, new ArrayBuffer(4), true).add(LATE_L0, new ArrayBuffer(4)).add(BAD_L0, new ArrayBuffer(4), true);
  const records = new Map<number, { bucket: number; layer: number }>();
  const surfaces = { set: (slot: number, r: { bucket: number; layer: number }) => { records.set(slot, { ...r }); }, tex: { shadow: new Float32Array(1024) } };
  const lib = new ModelLib({ portal: portal as never }, null as never, arrays, surfaces as never);
  const calls: Call[] = [];
  const resolves: string[] = [];
  const levelsWithHiRes = new Map<number, number>([[TEX, L0], [OTHER, OTHER_L0], [LATE, LATE_L0], [BAD, BAD_L0]]); // a SurfaceTexture -> its level-0 file; TEX_ONE_LEVEL lists one level only
  const dec = lib.decoder as unknown as {
    getRGBA: (id: number, pal?: number, clip?: boolean, level?: string) => unknown;
    resolveLevelTextureId: (id: number, level: string) => number | null;
  };
  dec.resolveLevelTextureId = (id, level) => { resolves.push(`${id}:${level}`); return level === 'hires' ? levelsWithHiRes.get(id) ?? null : id; };
  dec.getRGBA = (id, _pal, _clip, level) => {
    calls.push({ id, level });
    if (level === 'hires' && id === BAD) return null; // resident, but it does not decode
    if (level === 'hires') {
      const l0 = levelsWithHiRes.get(id);
      const file = l0 === undefined ? null : (portal.hasFile(l0) ? portal : hifi).getFileData(l0); // the dat read: a miss while the leaf has not streamed in
      return file ? { data: px(HIRES_PX, HIRES_PX, 200), width: HIRES_PX, height: HIRES_PX } : null;
    }
    return { data: px(PORTAL_PX, PORTAL_PX, 90), width: PORTAL_PX, height: PORTAL_PX };
  };
  const dimsOfBucket = (bucket: number): number => arrays.summary().buckets[bucket].w;
  const sideOf = (slot: number): number => dimsOfBucket(records.get(slot)!.bucket);
  const hifiDb = hifi as unknown as DatDatabase;
  return { lib, portal, hifi, hifiDb, calls, resolves, sideOf, dimsOfBucket, arrays };
}
const hiresCalls = (r: ReturnType<typeof rig>): Call[] => r.calls.filter((c) => c.level === 'hires');

// ------------------------------------------------------------------------------------------------------------------ the host side: what acgl2 is sent

describe('acgl2 host: FrameInput.environmentHighRes is the HiFi dat only at Very High with the dat mounted', () => {
  function hostRig(hifi: { db: DatDatabase | null; shared: boolean }) {
    const prefs = new TextureSamplerPrefs(); // own instance: nothing leaks to or from another test class
    const camera = new TestCamera(60, 1.5, 0.5, 2000);
    camera.updateMatrixWorld();
    const builder = new FrameInputBuilder({
      camera: recordOfCamera(camera),
      ...acgl2FrameSources({
        degrade: new DegradeLod(null), textures: prefs, detail: new DetailTexturing(), farLodScheme: () => 'retail', farSceneryRow: () => false, rainDrops: () => false, multiPassAlpha: () => false,
        highResDb: () => (hifi.shared ? hifi.db : null),
      }),
    });
    return { prefs, build: (): FrameInput => builder.build(true) };
  }
  const db = {} as DatDatabase;

  it('PIN: Very High (0) with the HiFi dat mounted sends the dat; the shift stays 0 (the highres level is drawn at its own full size)', () => {
    const h = hostRig({ db, shared: true });
    h.prefs.set({ environmentTextureDetail: 0 });
    h.prefs.setHighResMounted(true);
    const f = h.build();
    expect(f.environmentHighRes).toBe(db);
    expect(f.environmentTextureShift).toBe(0);
  });

  it('High (1), and every lower level, send null even with the dat mounted (retail drops the level; Classic maps onto these rows)', () => {
    const h = hostRig({ db, shared: true });
    h.prefs.setHighResMounted(true);
    for (const level of [1, 2, 3, 4]) {
      h.prefs.set({ environmentTextureDetail: level });
      expect(h.build().environmentHighRes, `environment detail ${level}`).toBeNull();
    }
  });

  it('Very High before the HiFi dat is mounted, or with a world portal that is not the shared one, sends null (the High level, retail without the dat)', () => {
    const h = hostRig({ db, shared: true });
    h.prefs.set({ environmentTextureDetail: 0 });
    expect(h.build().environmentHighRes).toBeNull(); // not mounted yet
    h.prefs.setHighResMounted(true);
    expect(h.build().environmentHighRes).toBe(db);
    const own = hostRig({ db, shared: false });
    own.prefs.set({ environmentTextureDetail: 0 });
    own.prefs.setHighResMounted(true);
    expect(own.build().environmentHighRes).toBeNull();
  });

  it('a source the host does not give is null: nothing draws the highres level', () => {
    const camera = new TestCamera(60, 1.5, 0.5, 2000);
    camera.updateMatrixWorld();
    expect(new FrameInputBuilder({ camera: recordOfCamera(camera), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 }).build(true).environmentHighRes).toBeNull();
  });
});

// ------------------------------------------------------------------------------------------------------------------ the library: what is decoded

describe('acgl2 ModelLib: Very High decodes the highres level', () => {
  it('PIN: with the HiFi dat set (Very High) a textured surface decodes level "hires" and its layer is the highres image', () => {
    const r = rig();
    r.hifi.arrive(L0);
    r.lib.setHighRes(r.hifiDb);
    const b = r.lib.surfaceBinding(SURF, false);
    expect(hiresCalls(r).map((c) => c.id)).toEqual([TEX]);
    expect(r.sideOf(b.slot)).toBe(HIRES_PX);
    expect(r.lib.slotSurface(b.slot)!.imageId).toBe(`t:${TEX}:0:0:0:h`);
    expect(r.lib.highRes).toBe(true);
  });

  it('PIN: High and Classic never ask for "hires": no level argument, no level-0 lookup, no decode of it, even with the dat mounted earlier', () => {
    const r = rig();
    r.hifi.arrive(L0);
    r.lib.setHighRes(null);
    const b = r.lib.surfaceBinding(SURF, false);
    r.lib.setHighRes(null); r.lib.stepLevel(); r.lib.retryOnArrival(); r.lib.beginLoad();
    expect(r.calls.every((c) => c.level === undefined)).toBe(true); // the portal decode is the call it always was
    expect(r.resolves).toEqual([]); // not even the level-0 lookup
    expect(r.sideOf(b.slot)).toBe(PORTAL_PX);
    expect(r.lib.slotSurface(b.slot)!.imageId).toBe(`t:${TEX}:0:0:0`);
  });

  it('a texture with no highres level (one SurfaceTexture level) draws the portal level at Very High, and asks for no highres decode', () => {
    const r = rig();
    r.lib.setHighRes(r.hifiDb);
    const b = r.lib.surfaceBinding(SURF_ONE, false);
    expect(hiresCalls(r)).toEqual([]);
    expect(r.sideOf(b.slot)).toBe(PORTAL_PX);
    expect(r.lib.stats.degradedBindings).toBe(0); // final, not waiting
    r.lib.retryOnArrival();
    expect(hiresCalls(r)).toEqual([]);
  });

  it('PIN: a level-0 leaf not streamed in yet draws the portal level now with no read of it, and the surface is upgraded in place when it lands', () => {
    const r = rig();
    r.lib.setHighRes(r.hifiDb); // L0 is listed but not resident
    const b = r.lib.surfaceBinding(SURF, false);
    expect(r.sideOf(b.slot)).toBe(PORTAL_PX); // the High level meanwhile, not a flat colour
    expect(hiresCalls(r)).toEqual([]); // a residency peek, no read counted as a miss
    expect(r.lib.stats.degradedBindings).toBe(0);
    expect(r.hifi.reads.get(L0) ?? 0).toBe(0); // nothing is read inside the build ...
    r.lib.stepLevel();
    expect(r.hifi.reads.get(L0)).toBe(1); // ... the frame step asks the store for the leaf once (the streamer only fetched what it walked while Very High was on)
    r.lib.stepLevel(); r.lib.retryOnArrival();
    expect(r.hifi.reads.get(L0)).toBe(1); // and never again: the arrival signal retries
    r.lib.retryOnArrival(); // some other file arrived
    expect(r.sideOf(b.slot)).toBe(PORTAL_PX);
    expect(hiresCalls(r)).toEqual([]);
    r.hifi.arrive(L0);
    expect(r.lib.retryOnArrival()).toBe(0); // (the count is of flat-colour upgrades)
    expect(r.sideOf(b.slot)).toBe(HIRES_PX);
    expect(r.lib.surfaceBinding(SURF, false).slot).toBe(b.slot); // the same slot the meshes already name
    expect(r.lib.slotSurface(b.slot)!.imageId).toBe(`t:${TEX}:0:0:0:h`);
    const decoded = hiresCalls(r).length;
    r.lib.retryOnArrival(); r.lib.retryOnArrival();
    expect(hiresCalls(r).length).toBe(decoded); // nothing waits any more: free
  });

  it('a switch to Very High re-levels the loaded surfaces in place, a bounded number per call; back to High restores the portal level', () => {
    const r = rig();
    r.hifi.arrive(L0);
    const b = r.lib.surfaceBinding(SURF, false);
    expect(r.sideOf(b.slot)).toBe(PORTAL_PX);
    r.lib.setHighRes(r.hifiDb);
    expect(r.lib.levelPending).toBe(1);
    expect(r.sideOf(b.slot)).toBe(PORTAL_PX); // nothing decoded in setHighRes itself
    expect(r.lib.stepLevel()).toBe(1);
    expect(r.sideOf(b.slot)).toBe(HIRES_PX);
    expect(r.lib.levelPending).toBe(0);
    const before = r.calls.length;
    r.lib.setHighRes(r.hifiDb); r.lib.stepLevel();
    expect(r.calls.length).toBe(before); // no change, no work
    r.lib.setHighRes(null);
    expect(r.lib.stepLevel()).toBe(1);
    expect(r.sideOf(b.slot)).toBe(PORTAL_PX);
    expect(r.lib.slotSurface(b.slot)!.imageId).toBe(`t:${TEX}:0:0:0`);
    expect(r.lib.slotSurface(b.slot)!.imageId.endsWith(':h')).toBe(false);
  });

  it('the highres layer is given back with the surface (no leaked layer after the last reference goes)', () => {
    const r = rig();
    r.hifi.arrive(L0);
    r.lib.setHighRes(r.hifiDb);
    const b = r.lib.surfaceBinding(SURF, false);
    const imageId = r.lib.slotSurface(b.slot)!.imageId;
    expect(r.arrays.refs(imageId)).toBeGreaterThan(0);
    r.lib.setHighRes(null); r.lib.stepLevel();
    expect(r.arrays.refs(imageId)).toBe(0); // the highres layer went when the surface moved back to the portal level
  });

  it('an ObjDesc override texture decodes the highres level at Very High, the portal level at High', () => {
    const hi = rig();
    hi.hifi.arrive(L0);
    hi.lib.setHighRes(hi.hifiDb);
    const bh = hi.lib.surfaceBinding(SURF, false);
    const oh = hi.lib.overrideFor(bh.slot, new Map([[TEX, OTHER]]), undefined, '');
    expect(oh).not.toBeNull();
    expect(oh).not.toBe(OVERRIDE_REFUSED);
    expect(hiresCalls(hi).map((c) => c.id)).toContain(OTHER);
    expect(hi.dimsOfBucket((oh as { bucket: number }).bucket)).toBe(HIRES_PX);

    const lo = rig();
    lo.hifi.arrive(L0);
    const bl = lo.lib.surfaceBinding(SURF, false);
    const ol = lo.lib.overrideFor(bl.slot, new Map([[TEX, OTHER]]), undefined, '');
    expect(hiresCalls(lo)).toEqual([]);
    expect(lo.dimsOfBucket((ol as { bucket: number }).bucket)).toBe(PORTAL_PX);
  });
});

// ------------------------------------------------------------------------------------------------------------------ Acgl2 per frame

describe('acgl2 per frame: what the host builds reaches the library', () => {
  it('PIN: prefs -> FrameInputBuilder -> Acgl2.beginFrame hands the library the HiFi dat at Very High, and null at High and after it is switched off', () => {
    const fake = createFakeGl({});
    const a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    const seen: unknown[] = [];
    const order: string[] = [];
    const priv = a as unknown as { lib: unknown; appearance: unknown; stepDetail: (lib: unknown) => void };
    const stub = { setHighRes: (d: unknown) => { seen.push(d); order.push('setHighRes'); }, stepLevel: () => { order.push('stepLevel'); return 0; } };
    priv.lib = stub;
    priv.appearance = { refreshLevels: () => { order.push('refreshLevels'); return 0; } };
    priv.stepDetail = (lib) => { expect(lib).toBe(stub); order.push('stepDetail'); };
    const prefs = new TextureSamplerPrefs();
    const db = {} as DatDatabase;
    const camera = new TestCamera(60, 1.5, 0.5, 2000);
    camera.updateMatrixWorld();
    const builder = new FrameInputBuilder({
      camera: recordOfCamera(camera),
      ...acgl2FrameSources({ degrade: new DegradeLod(null), textures: prefs, detail: new DetailTexturing(), farLodScheme: () => 'retail', farSceneryRow: () => false, rainDrops: () => false, multiPassAlpha: () => false, highResDb: () => db }),
    });
    prefs.setHighResMounted(true);
    prefs.set({ environmentTextureDetail: 0 });
    a.beginFrame(builder.build(true));
    prefs.set({ environmentTextureDetail: 1 });
    a.beginFrame(builder.build(true));
    prefs.set({ environmentTextureDetail: 0 });
    a.beginFrame(builder.build(true));
    expect(seen).toEqual([db, null, db]);
    // Every frame, in this order: the level, the bindings re-levelled, THEN the remaps that copied a moved binding's bucket, then the detail images (F4: deleting a call fails this).
    expect(order).toEqual(Array.from({ length: 3 }, () => ['setHighRes', 'stepLevel', 'refreshLevels', 'stepDetail']).flat());
  });
});

// ------------------------------------------------------------------------------------------------------------------ override textures re-level

describe('acgl2 ModelLib: bound override textures change level with Very High', () => {
  const swap = (to: number) => new Map([[TEX, to]]);

  it('PIN: an override made at High moves to the highres level on the switch, in place (same slot, new bucket, epoch bumped), and back to the portal level at High', () => {
    const r = rig();
    r.hifi.arrive(L0);
    const b = r.lib.surfaceBinding(SURF, false);
    const ob = r.lib.overrideFor(b.slot, swap(OTHER), undefined, '') as { slot: number; bucket: number; hi: boolean; imageId: string };
    expect(ob.hi).toBe(false);
    expect(r.dimsOfBucket(ob.bucket)).toBe(PORTAL_PX);
    const slot = ob.slot, e0 = r.lib.overrideEpoch;
    r.lib.setHighRes(r.hifiDb);
    while (r.lib.levelPending > 0) r.lib.stepLevel(); // the surface bindings first, then the overrides
    expect(ob.hi).toBe(true);
    expect(ob.slot).toBe(slot);
    expect(r.dimsOfBucket(ob.bucket)).toBe(HIRES_PX);
    expect(ob.imageId.endsWith(':h')).toBe(true);
    expect(r.lib.overrideEpoch).toBeGreaterThan(e0);
    r.lib.setHighRes(null);
    while (r.lib.levelPending > 0) r.lib.stepLevel();
    expect(ob.hi).toBe(false);
    expect(r.dimsOfBucket(ob.bucket)).toBe(PORTAL_PX);
    expect(r.arrays.refs(`t:${OTHER}:0:0:0:h`)).toBe(0); // the highres layer was given back
  });

  it('PIN: an override whose level-0 leaf is not here yet draws the portal level, the frame step asks for the leaf once, and the binding is upgraded in place when it lands', () => {
    const r = rig();
    r.hifi.arrive(L0);
    r.lib.setHighRes(r.hifiDb);
    const b = r.lib.surfaceBinding(SURF, false);
    const ob = r.lib.overrideFor(b.slot, swap(LATE), undefined, '') as { bucket: number; hi: boolean };
    expect(ob.hi).toBe(false);
    expect(r.dimsOfBucket(ob.bucket)).toBe(PORTAL_PX);
    expect(r.hifi.reads.get(LATE_L0) ?? 0).toBe(0);
    r.lib.stepLevel();
    expect(r.hifi.reads.get(LATE_L0)).toBe(1);
    r.lib.retryOnArrival();
    expect(ob.hi).toBe(false);
    r.hifi.arrive(LATE_L0);
    r.lib.retryOnArrival();
    expect(ob.hi).toBe(false); // an override only ever moves inside the frame step (F1), never from the signal
    r.lib.stepLevel();
    expect(ob.hi).toBe(true);
    expect(r.dimsOfBucket(ob.bucket)).toBe(HIRES_PX);
    expect(r.lib.highResPending).toBe(0); // nothing waits any more
  });

  it('PIN: the object remaps that copied the override bucket are rebuilt with the new one (AppearanceLib.refreshLevels), and at High nothing is rebuilt', () => {
    const r = rig();
    r.hifi.arrive(L0);
    const b = r.lib.surfaceBinding(SURF, false);
    (r.lib as unknown as { chainSlots: () => number[] }).chainSlots = () => [b.slot];
    const remaps: Array<{ toBucket: Int32Array } | null> = [];
    const dyn = { recOf: () => ({ parts: [{ index: 0, chain: 0 }] }), isLive: () => true, setRemap: (_h: number, rm: { toBucket: Int32Array } | null) => { remaps.push(rm); return true; }, onRemoved: undefined as unknown };
    const app = new AppearanceLib(dyn as never, r.lib);
    expect(app.set(7, { perPartTextureOverrides: new Map([[0, swap(OTHER)]]) })).toBe(true);
    expect(remaps.length).toBe(1);
    expect(r.dimsOfBucket(remaps[0]!.toBucket[0])).toBe(PORTAL_PX);
    expect(app.refreshLevels()).toBe(0); // nothing moved: one compare
    expect(remaps.length).toBe(1);
    r.lib.setHighRes(r.hifiDb);
    while (r.lib.levelPending > 0) r.lib.stepLevel();
    expect(app.refreshLevels()).toBe(1);
    expect(remaps.length).toBe(2);
    expect(r.dimsOfBucket(remaps[1]!.toBucket[0])).toBe(HIRES_PX); // what the draw fill reads
    expect(app.resolvedOf(7)[0].bucket).toBe(remaps[1]!.toBucket[0]);
    expect(app.refreshLevels()).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------------------------ detail textures

describe('acgl2: the region detail textures take the highres level at Very High', () => {
  it('PIN: ModelLib.detailImage decodes level "hires" at Very High when the leaf is here, the portal level at High, and says wait when the leaf is on its way', () => {
    const r = rig();
    r.hifi.arrive(L0);
    const hi0 = r.lib.detailImage(TEX);
    expect(hi0).toMatchObject({ hi: false, wait: false }); // High: the portal level, no highres lookup
    expect(hi0.img!.width).toBe(PORTAL_PX);
    expect(hiresCalls(r)).toEqual([]);
    r.lib.setHighRes(r.hifiDb);
    const hi1 = r.lib.detailImage(TEX);
    expect(hi1).toMatchObject({ hi: true, wait: false });
    expect(hi1.img!.width).toBe(HIRES_PX);
    const late = r.lib.detailImage(LATE);
    expect(late).toMatchObject({ hi: false, wait: true });
    expect(late.img!.width).toBe(PORTAL_PX); // meanwhile
    const one = r.lib.detailImage(TEX_ONE_LEVEL);
    expect(one).toMatchObject({ hi: false, wait: false }); // no highres level: final
  });

  it('PIN: DetailTextures keeps the highres image beside the portal image of one gid while Very High lasts, and frees it when the kind is set back to the portal level', () => {
    const fake = createFakeGl();
    const det = new DetailTextures(fake.gl, new GlStateCache(fake.gl));
    const img = (n: number) => ({ width: n, height: n, data: px(n, n, 50) });
    det.set('building', { gid: 0x05000001, tiling: 4 }, img(64));
    expect(det.size('building')).toEqual({ width: 64, height: 64 });
    det.set('building', { gid: 0x05000001, tiling: 4, level: 'hires' }, img(256));
    expect(det.size('building')).toEqual({ width: 256, height: 256 });
    expect(det.imageCount).toBe(2);
    det.flush();
    det.set('building', { gid: 0x05000001, tiling: 4 }, img(64));
    expect(det.size('building')).toEqual({ width: 64, height: 64 });
    expect(det.imageCount).toBe(1); // back at the portal level the highres image (CPU chain and GL texture) is freed
  });

  it('PIN: Acgl2 reloads the detail images when Very High switches, and again when a waiting leaf arrives', () => {
    const calls: Array<[string, number, string | undefined]> = [];
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    let hi = false, wait = false;
    const lib = { highRes: false, retryOnArrival: () => 0, detailImage: (gid: number) => ({ img: { width: hi ? HIRES_PX : PORTAL_PX, height: hi ? HIRES_PX : PORTAL_PX, data: px(hi ? HIRES_PX : PORTAL_PX, hi ? HIRES_PX : PORTAL_PX, 9) }, hi, wait }) };
    const list = [{ terrainTex: { detailTexGID: 0, detailTexTiling: 0 } }, { terrainTex: { detailTexGID: 0x05000001, detailTexTiling: 4 } }, { terrainTex: { detailTexGID: 0x05000002, detailTexTiling: 4 } }, { terrainTex: { detailTexGID: 0, detailTexTiling: 0 } }];
    const priv = a as unknown as { loadDetail(l: unknown, lib: unknown): void; stepDetail(lib: unknown): void; retryAfterArrival(p?: boolean): void; lib: unknown; detail: DetailTextures };
    priv.lib = lib;
    priv.loadDetail(list, lib);
    expect(priv.detail.size('building')).toEqual({ width: PORTAL_PX, height: PORTAL_PX });
    priv.stepDetail(lib); // no change: nothing reloaded
    hi = true; lib.highRes = true;
    priv.stepDetail(lib);
    expect(priv.detail.size('building')).toEqual({ width: HIRES_PX, height: HIRES_PX });
    expect(priv.detail.size('environment')).toEqual({ width: HIRES_PX, height: HIRES_PX });
    hi = false; lib.highRes = false;
    priv.stepDetail(lib);
    expect(priv.detail.size('building')).toEqual({ width: PORTAL_PX, height: PORTAL_PX });
    // a leaf still on its way: the portal image stands in, and an arrival loads again
    hi = false; wait = true; lib.highRes = true;
    priv.stepDetail(lib);
    expect(priv.detail.size('building')).toEqual({ width: PORTAL_PX, height: PORTAL_PX });
    hi = true; wait = false;
    priv.retryAfterArrival();
    expect(priv.detail.size('building')).toEqual({ width: HIRES_PX, height: HIRES_PX });
    void calls;
  });
});

// ------------------------------------------------------------------------------------------------------------------ review fixes (F1, F2, F3, F6)

describe('acgl2 ModelLib: review fixes', () => {
  const swap = (to: number) => new Map([[TEX, to]]);
  const unref = (r: ReturnType<typeof rig>, slot: number): void => { (r.lib as unknown as { unrefBinding(s: number): void }).unrefBinding(slot); };

  it('F1: a build (beginLoad) and the arrival signal never move an override binding: only the frame step does, which refreshLevels follows', () => {
    const r = rig();
    r.hifi.arrive(L0);
    r.lib.setHighRes(r.hifiDb);
    const b = r.lib.surfaceBinding(SURF, false);
    const ob = r.lib.overrideFor(b.slot, swap(LATE), undefined, '') as { bucket: number; hi: boolean };
    r.lib.stepLevel();
    const e0 = r.lib.overrideEpoch, bucket0 = ob.bucket;
    r.hifi.arrive(LATE_L0); // the leaf lands between the frame step and the draw
    r.lib.retryOnArrival();
    r.lib.beginLoad(); r.lib.beginLoad();
    expect(ob.hi).toBe(false);
    expect(ob.bucket).toBe(bucket0);
    expect(r.lib.overrideEpoch).toBe(e0); // so no remap is stale: the draw sees the old layer with the old bucket
    r.lib.stepLevel(); // the next frame's step moves it, in the same call chain refreshLevels follows
    expect(ob.hi).toBe(true);
    expect(r.dimsOfBucket(ob.bucket)).toBe(HIRES_PX);
    expect(r.lib.overrideEpoch).toBe(e0 + 1);
  });

  it('F2: a leaf asked before a quick Very High off/on is asked again, and reaches the highres level', () => {
    const r = rig();
    r.lib.setHighRes(r.hifiDb);
    const b = r.lib.surfaceBinding(SURF, false); // L0 is listed, not resident: queued to be asked
    r.lib.setHighRes(null); r.lib.stepLevel(); // the ask is dropped before it was issued
    expect(r.hifi.reads.get(L0) ?? 0).toBe(0);
    r.lib.setHighRes(r.hifiDb);
    r.lib.stepLevel(); r.lib.stepLevel(); // the re-level asks again; the next step issues it
    expect(r.hifi.reads.get(L0)).toBe(1);
    r.hifi.arrive(L0);
    r.lib.retryOnArrival();
    expect(r.sideOf(b.slot)).toBe(HIRES_PX);
  });

  it('F2: a leaf that arrived and was evicted from the store is asked again for a later binding', () => {
    const r = rig();
    r.lib.setHighRes(r.hifiDb);
    const b = r.lib.surfaceBinding(SURF, false);
    r.lib.stepLevel();
    r.hifi.arrive(L0);
    r.lib.retryOnArrival();
    expect(r.sideOf(b.slot)).toBe(HIRES_PX);
    expect(r.hifi.reads.get(L0)).toBeGreaterThan(0);
    (r.hifi as unknown as { here: Set<number> }).here.delete(L0); // the store evicted it
    const reads0 = r.hifi.reads.get(L0)!;
    // the first binding goes; a fresh one for the same texture finds the leaf gone and must ask the store again
    unref(r, b.slot);
    const again = r.lib.surfaceBinding(SURF, false);
    r.lib.stepLevel();
    expect(r.sideOf(again.slot)).toBe(PORTAL_PX);
    expect(r.hifi.reads.get(L0)).toBe(reads0 + 1);
  });

  it('F3: a refused switch back to High is retried once a layer is freed; High keeps no highres layer', () => {
    // room for one portal-size layer and one highres layer, nothing else
    const r = rig({ maxTotalBytes: PORTAL_PX * PORTAL_PX * 4 + HIRES_PX * HIRES_PX * 4, startLayers: 1, startBucketBytes: 1 });
    r.hifi.arrive(L0);
    const b = r.lib.surfaceBinding(SURF, false); // the portal layer
    r.lib.setHighRes(r.hifiDb);
    while (r.lib.levelPending > 0) r.lib.stepLevel();
    expect(r.sideOf(b.slot)).toBe(HIRES_PX);
    const filler = r.lib.surfaceBinding(SURF_ONE, false); // takes the portal layer the move freed
    expect(r.sideOf(filler.slot)).toBe(PORTAL_PX);
    r.lib.setHighRes(null);
    while (r.lib.levelPending > 0) r.lib.stepLevel();
    expect(r.lib.highResBindings).toBe(1); // no room for the portal layer: refused
    expect(r.sideOf(b.slot)).toBe(HIRES_PX);
    r.lib.stepLevel(); r.lib.stepLevel();
    expect(r.lib.highResBindings).toBe(1); // nothing freed yet: not retried in vain
    unref(r, filler.slot); // a layer is freed
    r.lib.stepLevel();
    expect(r.lib.highResBindings).toBe(0);
    expect(r.sideOf(b.slot)).toBe(PORTAL_PX);
    expect(r.arrays.refs(`t:${TEX}:0:0:0:h`)).toBe(0); // and its budget is given back
  });

  it('cap: a highres layer that does not fit stays at the portal level, and is upgraded when room appears', () => {
    const r = rig({ maxTotalBytes: PORTAL_PX * PORTAL_PX * 4 + HIRES_PX * HIRES_PX * 4, startLayers: 1, startBucketBytes: 1 });
    r.hifi.arrive(L0);
    r.lib.setHighRes(r.hifiDb);
    const first = r.lib.surfaceBinding(SURF, false);
    expect(r.sideOf(first.slot)).toBe(HIRES_PX);
    const second = r.lib.surfaceBinding(SURF_B, false); // its highres layer does not fit the budget
    expect(r.sideOf(second.slot)).toBe(PORTAL_PX);
    expect(r.lib.stats.degradedBindings).toBe(0); // the portal level, not a flat colour
    expect(r.lib.highResPending).toBe(1);
    unref(r, first.slot);
    r.lib.beginLoad();
    expect(r.sideOf(second.slot)).toBe(HIRES_PX);
    expect(r.lib.highResPending).toBe(0);
  });

  it('a highres layer never opens an overflow bucket: a full highres size stays at the portal level, so the optional level cannot spend the budget the portal level needs', () => {
    const r = rig({ maxGroupBytes: HIRES_PX * HIRES_PX * 4 }); // one 256x256 layer per bucket
    r.hifi.arrive(L0);
    r.lib.setHighRes(r.hifiDb);
    expect(r.sideOf(r.lib.surfaceBinding(SURF, false).slot)).toBe(HIRES_PX);
    expect(r.sideOf(r.lib.surfaceBinding(SURF_B, false).slot)).toBe(PORTAL_PX);
    expect(r.lib.highResPending).toBe(1);
    expect(r.arrays.summary().buckets.map((b) => b.w).sort((a, b) => a - b)).toEqual([PORTAL_PX, HIRES_PX]);
  });

  it('an idle frame step reads no clock and allocates nothing: with no level change queued, stepLevel does nothing (the cell-frame allocation probe caught a clock read there)', () => {
    const r = rig();
    r.hifi.arrive(L0);
    r.lib.setHighRes(r.hifiDb);
    r.lib.surfaceBinding(SURF, false);
    while (r.lib.levelPending > 0) r.lib.stepLevel();
    let reads = 0;
    setMissClock(() => { reads++; return 0; });
    for (let i = 0; i < 5; i++) expect(r.lib.stepLevel()).toBe(0);
    expect(reads).toBe(0);
  });

  it('F6: a resident highres leaf that does not decode is final: the detail image is the portal level and nothing waits', () => {
    const r = rig();
    r.lib.setHighRes(r.hifiDb);
    const d = r.lib.detailImage(BAD);
    expect(d.hi).toBe(false);
    expect(d.wait).toBe(false);
    expect(d.img!.width).toBe(PORTAL_PX);
  });
});
