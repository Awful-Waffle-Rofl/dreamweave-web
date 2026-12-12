/**
 * acgl2 world lifecycle on the real Holtburg dats: loading and unloading blocks gives every GPU-side resource back (terrain arena ranges,
 * block slots, cell-filing nodes, part rows, model meshes, texture-array layers), cycle after cycle; a texture refused while the arrays were
 * full is not cached as missing for good.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Acgl2, MAX_BLOCKS, ModelLib, type Acgl2Dats, type FrameInput } from '../packages/acgl2/src/index.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { Surface, SurfaceType } from '../packages/dat-parser/src/file-types/Surface.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const HOLTBURG = { bx: 0xa9, by: 0xb4 };
const blockId = (bx: number, by: number): number => ((bx << 24) | (by << 16) | 0xffff) >>> 0;

function topDown(x: number, z: number, height: number): FrameInput {
  const view = new Float64Array([1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, -x, -z, -height, 1]);
  const f = 1 / Math.tan((120 * Math.PI) / 360), near = 1, far = 20000;
  const proj = new Float32Array([f, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return {
    view, proj, cameraPos: new Float64Array([x, height, z]),
    env: { sunDir: new Float32Array([0.3, 0.8, 0.4]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
    degMul: 0, outputSrgb: true, frameNo: 1,
  };
}

// The tests take 30 s and more on a loaded sim box (the eviction test measured 31 s against vitest's 30 s default).
vi.setConfig({ testTimeout: 120_000 });

describe.skipIf(!HAS_DATS)('acgl2 world lifecycle (Holtburg dats)', () => {
  let dats: Acgl2Dats;

  beforeAll(() => {
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    dats = { cell: cellDb, portal: portalDb, region } as unknown as Acgl2Dats;
  }, 300_000); // opening the dats took 81 s on a loaded sim box; the default 60 s hook timeout failed the suite

  function fresh(): Acgl2 {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats(dats);
    return a;
  }

  function used(a: Acgl2) {
    const t = a.textures!;
    let layers = 0;
    for (let b = 0; b < t.bucketCount; b++) layers += t.liveLayers(b);
    const lib = a.lib!.stats;
    return {
      arenaMeshes: a.arena!.meshCount,
      vertices: a.arena!.vertexCapacity - a.arena!.freeVertices,
      indices: a.arena!.indexCapacity - a.arena!.freeIndices,
      blocks: a.world!.liveBlocks,
      parts: a.world!.liveParts,
      nodes: a.world!.nodeCount,
      layers,
      libMeshes: lib.meshes, libChains: lib.chains, libObjects: lib.objects, libBindings: lib.bindings,
    };
  }

  const ring = (r: number): number[] => {
    const out: number[] = [];
    for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) out.push(blockId(HOLTBURG.bx + dx, HOLTBURG.by + dy));
    return out;
  };
  const draw = (a: Acgl2): void => {
    const target = { framebuffer: null, width: 64, height: 64 };
    a.beginFrame(topDown(HOLTBURG.bx * 192 + 96, HOLTBURG.by * 192 + 96, 600));
    a.drawOpaque(target); a.drawAlpha(target);
  };

  it('terrain only: loading and unloading nine blocks returns the arena ranges, slots and cell lists to exactly where they started', () => {
    const a = fresh();
    const base = used(a);
    for (const k of ring(1)) expect(a.loadBlock(k, false)).toBe(true);
    draw(a);
    const loaded = used(a);
    expect(loaded.blocks).toBe(9);
    expect(loaded.arenaMeshes).toBeGreaterThanOrEqual(9);
    expect(loaded.vertices).toBeGreaterThan(base.vertices);
    for (const k of ring(1)) a.unloadBlock(k);
    expect(used(a)).toEqual(base);
    // and again: no drift
    for (const k of ring(1)) a.loadBlock(k, false);
    draw(a);
    for (const k of ring(1)) a.unloadBlock(k);
    expect(used(a)).toEqual(base);
  });

  it('with objects: after a cycle and a collect, parts, nodes, meshes, chains, bindings and texture layers are all back to zero, every cycle', () => {
    const a = fresh();
    const base = used(a);
    expect(base.layers).toBe(0);
    const afterCycle: Array<ReturnType<typeof used>> = [];
    for (let cycle = 0; cycle < 3; cycle++) {
      for (const k of ring(1)) expect(a.loadBlock(k, true)).toBe(true);
      draw(a);
      const during = used(a);
      expect(during.parts).toBeGreaterThan(500);
      expect(during.layers).toBeGreaterThan(5);
      expect(during.libMeshes).toBeGreaterThan(5);
      for (const k of ring(1)) a.unloadBlock(k);
      expect(used(a).parts).toBe(0);
      expect(used(a).nodes).toBe(0);
      a.lib!.collect(0);
      afterCycle.push(used(a));
    }
    for (const s of afterCycle) {
      expect(s.blocks).toBe(0);
      expect(s.parts).toBe(0);
      expect(s.nodes).toBe(0);
      expect(s.layers).toBe(0);
      expect(s.libMeshes).toBe(0);
      expect(s.libChains).toBe(0);
      expect(s.libObjects).toBe(0);
      expect(s.libBindings).toBe(0);
    }
    // the arena holds only what persists across cycles (the punch meshes): the same after every cycle, and no vertex or index leaked per cycle
    expect(afterCycle[1]).toEqual(afterCycle[0]);
    expect(afterCycle[2]).toEqual(afterCycle[0]);
    expect(afterCycle[0].vertices - base.vertices).toBeLessThan(20000);
  });

  it('idle objects stay reusable below the idle limit, and collect(0) is what frees them', () => {
    const a = fresh();
    for (const k of ring(1)) a.loadBlock(k, true);
    for (const k of ring(1)) a.unloadBlock(k);
    const idle = used(a);
    expect(idle.parts).toBe(0);
    expect(idle.libObjects).toBeGreaterThan(0); // kept for the next crossing
    expect(idle.layers).toBeGreaterThan(0);
    a.lib!.collect(0);
    expect(used(a).libObjects).toBe(0);
    expect(used(a).layers).toBe(0);
  });

  it('a full world evicts a block WITH objects: its parts, nodes, meshes and layers go back, the nearer block takes its slot, nothing leaks', () => {
    const a = fresh();
    const center = blockId(HOLTBURG.bx, HOLTBURG.by);
    const x = blockId(HOLTBURG.bx + 1, HOLTBURG.by); // ring 1, edge: nearer than every corner
    const loadedSet = ring(1).filter((k) => k !== x);
    a.setFocus(center);
    for (const k of loadedSet) expect(a.loadBlock(k, true)).toBe(true);
    // fill every other slot with a bare reservation far away, so the world is full
    let reserved = 0;
    for (let bx = 0; bx < 64 && a.world!.liveBlocks < MAX_BLOCKS; bx++) for (let by = 0; by < 64 && a.world!.liveBlocks < MAX_BLOCKS; by++) { a.world!.addBlock(blockId(bx, by)); reserved++; }
    expect(a.world!.liveBlocks).toBe(MAX_BLOCKS);
    draw(a);
    const before = used(a);
    const victimParts = new Map(loadedSet.map((k) => [k, a.loader!.blocks.get(k)!.parts]));
    expect(before.parts).toBeGreaterThan(300);
    // a nearer block arrives and evicts the farthest one (a corner of the ring)
    const info = a.loadBlock(x, true);
    expect(info).toBe(true);
    expect(a.stats.blocksEvicted).toBe(1);
    expect(a.stats.blocksRefused).toBe(0);
    expect(a.stats.blocksLoaded).toBe(MAX_BLOCKS); // the slot was reused, not added
    const gone = loadedSet.filter((k) => !a.loader!.blocks.has(k));
    expect(gone.length).toBe(1);
    expect(victimParts.get(gone[0])!).toBeGreaterThan(0); // the victim really had objects
    draw(a);
    // the same set loaded from scratch (no eviction, no reservations) uses exactly the same resources
    const ref = fresh();
    ref.setFocus(center);
    for (const k of [...loadedSet.filter((q) => q !== gone[0]), x]) expect(ref.loadBlock(k, true)).toBe(true);
    draw(ref);
    a.lib!.collect(0); ref.lib!.collect(0);
    const ua = used(a), ur = used(ref);
    expect({ ...ua, blocks: 0 }).toEqual({ ...ur, blocks: 0 });
    expect(reserved).toBeGreaterThan(2000);
    // a reference LEAKED by the eviction never shows in the counts above while other blocks still use the same objects: unload everything,
    // and the evicting world must come back to zero objects, meshes and layers exactly like the reference
    for (const k of [...a.loader!.blocks.keys()]) a.unloadBlock(k);
    for (const k of [...ref.loader!.blocks.keys()]) ref.unloadBlock(k);
    a.lib!.collect(0); ref.lib!.collect(0);
    for (const u of [used(a), used(ref)]) {
      expect(u.parts).toBe(0);
      expect(u.libObjects).toBe(0);
      expect(u.libChains).toBe(0);
      expect(u.libMeshes).toBe(0);
      expect(u.libBindings).toBe(0);
      expect(u.layers).toBe(0);
    }
  });
});

describe.skipIf(!HAS_DATS)('acgl2 ModelLib: a texture refused while the arrays were full is retried, once a layer was freed', () => {
  /** Textured Surfaces (not a solid colour) found in the first GfxObjs of the portal. */
  function texturedSurfaceIds(n: number): Array<{ sid: number; tex: number }> {
    const db = openDat(DAT_PATHS.portal);
    const out: Array<{ sid: number; tex: number }> = [];
    for (let g = 0x01000001; g < 0x01000400 && out.length < n; g++) {
      const d = db.getFileData(g);
      if (!d) continue;
      let gfx: GfxObj;
      try { gfx = new GfxObj(new DatReader(d)); } catch { continue; }
      for (const sid of gfx.surfaces) {
        if (out.some((o) => o.sid === sid)) continue;
        const sd = db.getFileData(sid);
        if (!sd) continue;
        const s = Surface.read(new DatReader(sd));
        if ((s.type & SurfaceType.Base1Image) !== 0 && s.origTextureId && !out.some((o) => o.tex === s.origTextureId)) { out.push({ sid, tex: s.origTextureId }); if (out.length === n) break; }
      }
    }
    if (out.length < n) throw new Error(`only ${out.length} textured surfaces in the first GfxObjs`);
    return out;
  }

  /** A ModelLib over a stub texture array (full for anything larger than 1x1 while `refuse`), a counting decoder, and the surface records. */
  function rig() {
    const portal = openDat(DAT_PATHS.portal);
    const st = { refuse: true, decodes: [] as number[], failTex: new Set<number>() };
    const refs = new Map<string, number>();
    const textures = {
      layersFreed: 0,
      acquire(id: string, key: { width: number }) {
        if (st.refuse && key.width > 1) return null;
        refs.set(id, (refs.get(id) ?? 0) + 1);
        return { bucket: key.width > 1 ? 7 : 0, layer: refs.size };
      },
      release(id: string) { const n = (refs.get(id) ?? 1) - 1; if (n <= 0) { refs.delete(id); textures.layersFreed++; } else refs.set(id, n); },
      refs(id: string) { return refs.get(id) ?? 0; },
    };
    const records = new Map<number, { bucket: number; layer: number }>();
    const surfaces = { set: (slot: number, r: { bucket: number; layer: number }) => { records.set(slot, { bucket: r.bucket, layer: r.layer }); }, tex: { shadow: new Float32Array(64) } };
    const lib = new ModelLib({ portal }, null as never, textures as never, surfaces as never);
    const dec = (lib as unknown as { decoder: { getRGBA: (id: number, ...r: unknown[]) => unknown } }).decoder;
    const real = dec.getRGBA.bind(dec);
    dec.getRGBA = (id: number, ...r: unknown[]) => { st.decodes.push(id); if (st.failTex.has(id)) throw new Error('undecodable'); return real(id, ...r); };
    return { lib, textures, records, refs, st };
  }

  it('the binding falls back to the missing layer (degraded) and is upgraded in place when layers come free', () => {
    const { lib, textures, records, refs, st } = rig();
    const [{ sid }] = texturedSurfaceIds(1);
    const b = lib.surfaceBinding(sid, false);
    expect(lib.stats.degradedBindings).toBe(1);
    expect(lib.stats.pressure).toBe(true);
    expect(records.get(b.slot)!.bucket).toBe(0); // the 1x1 missing-texture layer
    // a layer is freed but the arrays are still full: retried, refused again, and a failed retry must not make the next load evict every idle object
    textures.layersFreed++;
    lib.beginLoad();
    expect(lib.stats.degradedBindings).toBe(1);
    expect(lib.stats.pressure).toBe(false);
    expect(records.get(b.slot)!.bucket).toBe(0);
    // layers come free and the arrays have room: the next load upgrades it in place
    st.refuse = false;
    textures.layersFreed++;
    lib.beginLoad();
    expect(lib.stats.degradedBindings).toBe(0);
    expect(records.get(b.slot)!.bucket).toBe(7);
    expect(lib.surfaceBinding(sid, false).slot).toBe(b.slot); // the same slot: meshes that name it need no rewrite
    expect(refs.has('c:missing')).toBe(false); // the old missing-layer reference was given back
  });

  it('a retry runs only after a layer was freed: loads with nothing freed since the last try decode nothing', () => {
    const { lib, textures, st } = rig();
    const [{ sid }] = texturedSurfaceIds(1);
    lib.surfaceBinding(sid, false);
    const afterFirst = st.decodes.length;
    expect(afterFirst).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) lib.beginLoad(); // no layer freed since the binding was made
    expect(st.decodes.length).toBe(afterFirst);
    textures.layersFreed++;
    lib.beginLoad(); // one layer freed: one retry (refused again)
    const afterRetry = st.decodes.length;
    expect(afterRetry).toBe(afterFirst + 1);
    for (let i = 0; i < 5; i++) lib.beginLoad(); // refused again, nothing freed since: no more work
    expect(st.decodes.length).toBe(afterRetry);
    expect(lib.stats.degradedBindings).toBe(1);
  });

  it('an undecodable texture is not degraded and is never retried, even while another refusal keeps the library under pressure', () => {
    const { lib, textures, st } = rig();
    const [first, second] = texturedSurfaceIds(2);
    lib.surfaceBinding(first.sid, false); // refused: degraded, pressure on
    expect(lib.stats.degradedBindings).toBe(1);
    expect(lib.stats.pressure).toBe(true);
    st.failTex.add(second.tex);
    lib.surfaceBinding(second.sid, false); // cannot be decoded at all: solid colour for good, not "degraded"
    expect(lib.stats.degradedBindings).toBe(1);
    const decodes = st.decodes.filter((t) => t === second.tex).length;
    expect(decodes).toBe(1);
    for (let i = 0; i < 3; i++) { textures.layersFreed++; lib.beginLoad(); }
    expect(st.decodes.filter((t) => t === second.tex).length).toBe(1);
  });
});
