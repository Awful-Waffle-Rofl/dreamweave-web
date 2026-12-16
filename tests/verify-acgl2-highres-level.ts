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
const PORTAL_PX = 64, HIRES_PX = 256;

interface Call { id: number; level: string | undefined }

function rig() {
  const fake = createFakeGl();
  const arrays = new TextureArrays(fake.gl, new GlStateCache(fake.gl), fake.limits, {});
  const portal = new StreamedDat()
    .add(SURF, surfaceFile(SurfaceType.Base1Image, TEX), true)
    .add(SURF_ONE, surfaceFile(SurfaceType.Base1Image, TEX_ONE_LEVEL), true);
  const hifi = new StreamedDat().add(L0, new ArrayBuffer(4)).add(OTHER_L0, new ArrayBuffer(4), true);
  const records = new Map<number, { bucket: number; layer: number }>();
  const surfaces = { set: (slot: number, r: { bucket: number; layer: number }) => { records.set(slot, { ...r }); }, tex: { shadow: new Float32Array(1024) } };
  const lib = new ModelLib({ portal: portal as never }, null as never, arrays, surfaces as never);
  const calls: Call[] = [];
  const resolves: string[] = [];
  const levelsWithHiRes = new Map<number, number>([[TEX, L0], [OTHER, OTHER_L0]]); // a SurfaceTexture -> its level-0 file; TEX_ONE_LEVEL lists one level only
  const dec = lib.decoder as unknown as {
    getRGBA: (id: number, pal?: number, clip?: boolean, level?: string) => unknown;
    resolveLevelTextureId: (id: number, level: string) => number | null;
  };
  dec.resolveLevelTextureId = (id, level) => { resolves.push(`${id}:${level}`); return level === 'hires' ? levelsWithHiRes.get(id) ?? null : id; };
  dec.getRGBA = (id, _pal, _clip, level) => {
    calls.push({ id, level });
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
        degrade: new DegradeLod(null), textures: prefs, detail: new DetailTexturing(), farLodScheme: () => 'retail', multiPassAlpha: () => false,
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
    let steps = 0;
    (a as unknown as { lib: unknown }).lib = { setHighRes: (d: unknown) => { seen.push(d); }, stepLevel: () => { steps++; return 0; } };
    const prefs = new TextureSamplerPrefs();
    const db = {} as DatDatabase;
    const camera = new TestCamera(60, 1.5, 0.5, 2000);
    camera.updateMatrixWorld();
    const builder = new FrameInputBuilder({
      camera: recordOfCamera(camera),
      ...acgl2FrameSources({ degrade: new DegradeLod(null), textures: prefs, detail: new DetailTexturing(), farLodScheme: () => 'retail', multiPassAlpha: () => false, highResDb: () => db }),
    });
    prefs.setHighResMounted(true);
    prefs.set({ environmentTextureDetail: 0 });
    a.beginFrame(builder.build(true));
    prefs.set({ environmentTextureDetail: 1 });
    a.beginFrame(builder.build(true));
    prefs.set({ environmentTextureDetail: 0 });
    a.beginFrame(builder.build(true));
    expect(seen).toEqual([db, null, db]);
    expect(steps).toBe(3); // the re-level step runs every frame (free when nothing is queued)
  });
});
