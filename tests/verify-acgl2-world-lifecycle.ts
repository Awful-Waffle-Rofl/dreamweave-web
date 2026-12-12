/**
 * acgl2 world lifecycle on the real Holtburg dats: loading and unloading blocks gives every GPU-side resource back (terrain arena ranges,
 * block slots, cell-filing nodes, part rows, model meshes, texture-array layers), cycle after cycle; a texture refused while the arrays were
 * full is not cached as missing for good.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { Acgl2, ModelLib, type Acgl2Dats, type FrameInput } from '../packages/acgl2/src/index.js';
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

describe.skipIf(!HAS_DATS)('acgl2 world lifecycle (Holtburg dats)', () => {
  let dats: Acgl2Dats;

  beforeAll(() => {
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    dats = { cell: cellDb, portal: portalDb, region } as unknown as Acgl2Dats;
  });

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
});

describe.skipIf(!HAS_DATS)('acgl2 ModelLib: a texture refused while the arrays were full is retried', () => {
  /** A Surface that draws a texture (not a solid colour), found in the first GfxObjs of the portal. */
  function texturedSurfaceId(): number {
    const db = openDat(DAT_PATHS.portal);
    for (let g = 0x01000001; g < 0x01000200; g++) {
      const d = db.getFileData(g);
      if (!d) continue;
      let gfx: GfxObj;
      try { gfx = new GfxObj(new DatReader(d)); } catch { continue; }
      for (const sid of gfx.surfaces) {
        const sd = db.getFileData(sid);
        if (!sd) continue;
        const s = Surface.read(new DatReader(sd));
        if ((s.type & SurfaceType.Base1Image) !== 0 && s.origTextureId) return sid;
      }
    }
    throw new Error('no textured surface in the first 512 GfxObjs');
  }

  it('the binding falls back to the missing layer (degraded) and is upgraded in place when layers come free', () => {
    const portal = openDat(DAT_PATHS.portal);
    let refuse = true;
    const refs = new Map<string, number>();
    const textures = {
      acquire(id: string, key: { width: number }) {
        if (refuse && key.width > 1) return null;
        refs.set(id, (refs.get(id) ?? 0) + 1);
        return { bucket: key.width > 1 ? 7 : 0, layer: refs.size };
      },
      release(id: string) { const n = (refs.get(id) ?? 1) - 1; if (n <= 0) refs.delete(id); else refs.set(id, n); },
      refs(id: string) { return refs.get(id) ?? 0; },
    };
    const records = new Map<number, { bucket: number; layer: number }>();
    const surfaces = { set: (slot: number, r: { bucket: number; layer: number }) => { records.set(slot, { bucket: r.bucket, layer: r.layer }); }, tex: { shadow: new Float32Array(64) } };
    const lib = new ModelLib({ portal }, null as never, textures as never, surfaces as never);
    const sid = texturedSurfaceId();
    const b = lib.surfaceBinding(sid, false);
    expect(lib.stats.degradedBindings).toBe(1);
    expect(lib.stats.pressure).toBe(true);
    expect(records.get(b.slot)!.bucket).toBe(0); // the 1x1 missing-texture layer
    // arrays still full: nothing changes, and the refused acquire is not remembered as a final answer
    lib.beginLoad();
    expect(lib.stats.degradedBindings).toBe(1);
    expect(lib.stats.pressure).toBe(false); // a failed retry must not make the next load evict every idle object
    expect(records.get(b.slot)!.bucket).toBe(0);
    // layers come free: the next load upgrades it in place
    refuse = false;
    lib.beginLoad();
    expect(lib.stats.degradedBindings).toBe(0);
    expect(records.get(b.slot)!.bucket).toBe(7);
    expect(lib.surfaceBinding(sid, false).slot).toBe(b.slot); // the same slot: meshes that name it need no rewrite
    // the old missing-layer reference was given back
    expect(refs.has('c:missing')).toBe(false);
  });
});
