/**
 * acgl2 block capacity: the world holds the largest Landscape Draw Distance the client menu offers (25 = a 51 x 51 grid = 2601 blocks) and
 * draws Landscape Draw Distance 15 (31 x 31 = 961, "High") in one frame; running out of slots is loud (`loadBlock` returns false, the
 * counters in `stats` move) and the NEAREST blocks win; a terrain LOD change builds a bounded number of meshes per frame.
 *
 * No dats: landblocks are synthetic (flat 9 x 9 heights), the portal is empty, the TexMerge tables are empty (the planner then lays down the
 * base terrain only), on the fake GL harness.
 */
import { describe, expect, it } from 'vitest';
import { Acgl2, LOD_BUILDS_PER_FRAME, MAX_BLOCKS, type Acgl2Dats, type FrameInput } from '../packages/acgl2/src/index.js';
import { farLodBlock } from '../packages/world-geom/src/index.js';
import { ANISO_PNAME, createFakeGl } from './_harness/acgl2FakeGl.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc } from './_harness/allocProbe.ts';

const id = (bx: number, by: number): number => ((bx << 24) | (by << 16) | 0xffff) >>> 0;

/** A CellLandblock file: id, no objects, 81 terrain words, 81 heights, padded to 4. */
function landblockBytes(blockId: number): ArrayBuffer {
  const buf = new ArrayBuffer(252);
  const dv = new DataView(buf);
  dv.setUint32(0, blockId, true);
  dv.setUint32(4, 0, true);
  for (let i = 0; i < 81; i++) dv.setUint16(8 + i * 2, 0, true);
  for (let i = 0; i < 81; i++) dv.setUint8(8 + 162 + i, 10);
  return buf;
}

function synthDats(): Acgl2Dats {
  const region = {
    landDefs: { landHeightTable: new Float32Array(256).map((_, i) => i * 2) },
    terrainInfo: { landSurfaces: { texMerge: { terrainDesc: [], cornerTerrainMaps: [], sideTerrainMaps: [], roadMaps: [], baseTexSize: 32 } } },
  };
  return {
    cell: { getFileData: (fileId: number) => landblockBytes(fileId) },
    portal: { getFileData: () => null },
    region,
  } as unknown as Acgl2Dats;
}

function world(): { a: Acgl2; fake: ReturnType<typeof createFakeGl> } {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl });
  expect(a.finishPrograms()).toBeNull();
  a.attachDats(synthDats());
  return { a, fake };
}

/** Straight down from `height` over (x, z): a 150 degree frustum that holds a whole 51 x 51 grid. world +y is up, +z north. */
function topDown(x: number, z: number, height: number, frameNo = 1): FrameInput {
  const view = new Float64Array([1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, -x, -z, -height, 1]);
  const f = 1 / Math.tan((150 * Math.PI) / 360), near = 1, far = 40000;
  const proj = new Float32Array([f, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return {
    view, proj, cameraPos: new Float64Array([x, height, z]),
    env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
    degMul: 0, outputSrgb: true, frameNo,
  };
}

function gridIds(cx: number, cy: number, radius: number): number[] {
  const out: number[] = [];
  for (let bx = cx - radius; bx <= cx + radius; bx++) for (let by = cy - radius; by <= cy + radius; by++) out.push(id(bx, by));
  return out;
}

const metric = (k: number, fx: number, fy: number): number => {
  const dx = ((k >>> 24) & 0xff) - fx, dy = ((k >>> 16) & 0xff) - fy;
  return Math.max(Math.abs(dx), Math.abs(dy)) * 1e6 + dx * dx + dy * dy;
};

describe('acgl2 block capacity', () => {
  it('MAX_BLOCKS covers the 51 x 51 grid of Landscape Draw Distance 25', () => {
    expect(MAX_BLOCKS).toBeGreaterThanOrEqual(51 * 51);
  });

  it('loads and draws the 31 x 31 = 961 blocks of Landscape Draw Distance 15 (High): none refused, every block drawn', () => {
    const { a } = world();
    const ids = gridIds(0x80, 0x80, 15);
    expect(ids.length).toBe(961);
    for (const k of ids) expect(a.loadBlock(k, false)).toBe(true);
    expect(a.stats.blocksLoaded).toBe(961);
    expect(a.stats.blocksRefused).toBe(0);
    expect(a.stats.blocksEvicted).toBe(0);
    const target = { framebuffer: null, width: 64, height: 64 };
    a.beginFrame(topDown(0x80 * 192 + 96, 0x80 * 192 + 96, 6000));
    a.drawOpaque(target);
    expect(a.world!.stats.blocksDrawn).toBe(961);
    expect(a.world!.opaqueCount).toBeGreaterThan(0);
    expect(a.stats.triangles).toBeGreaterThan(961 * 2);
  });

  it('loads the whole 51 x 51 = 2601 grid of the Extreme setting and draws it', () => {
    const { a } = world();
    const ids = gridIds(0x80, 0x80, 25);
    expect(ids.length).toBe(2601);
    for (const k of ids) expect(a.loadBlock(k, false)).toBe(true);
    expect(a.stats.blocksLoaded).toBe(2601);
    expect(a.stats.blocksCapacity).toBe(MAX_BLOCKS);
    expect(a.stats.blocksRefused).toBe(0);
    a.beginFrame(topDown(0x80 * 192 + 96, 0x80 * 192 + 96, 12000));
    a.drawOpaque({ framebuffer: null, width: 64, height: 64 });
    expect(a.world!.stats.blocksDrawn).toBe(2601);
  });

  it('a full world is loud: loadBlock returns false, blocksRefused counts it, and the NEAREST blocks stay resident', () => {
    const { a } = world();
    const fx = 0x80, fy = 0x80;
    a.setFocus(id(fx, fy));
    const ids = gridIds(fx, fy, 26); // 53 x 53 = 2809 > 2688, requested in id order: the far west first
    expect(ids.length).toBeGreaterThan(MAX_BLOCKS);
    let refused = 0;
    for (const k of ids) if (!a.loadBlock(k, false)) refused++;
    const s = a.stats;
    expect(s.blocksLoaded).toBe(MAX_BLOCKS);
    expect(s.blocksLoaded + s.blocksRefused + s.blocksEvicted).toBe(ids.length);
    expect(s.blocksRefused).toBe(refused);
    expect(s.blocksRefused).toBeGreaterThan(0);
    // what stayed is the nearest MAX_BLOCKS: no resident block is farther than a block that is not resident
    const resident = new Set<number>(a.world ? Array.from(a.loader!.blocks.keys()) : []);
    expect(resident.size).toBe(MAX_BLOCKS);
    let worstIn = -1, bestOut = Infinity;
    for (const k of ids) {
      const m = metric(k, fx, fy);
      if (resident.has(k)) worstIn = Math.max(worstIn, m); else bestOut = Math.min(bestOut, m);
    }
    expect(worstIn).toBeLessThanOrEqual(bestOut);
    // every block of the 51 x 51 grid (2601 <= 2688) is resident: the nearest ring set always fits
    for (const k of gridIds(fx, fy, 25)) expect(resident.has(k)).toBe(true);
  });

  it('with no focus yet, a full world refuses new blocks and never evicts', () => {
    const { a } = world();
    const ids = gridIds(0x80, 0x80, 26);
    let falses = 0;
    for (const k of ids) if (!a.loadBlock(k, false)) falses++;
    expect(a.stats.blocksLoaded).toBe(MAX_BLOCKS);
    expect(a.stats.blocksEvicted).toBe(0);
    expect(falses).toBe(ids.length - MAX_BLOCKS);
    expect(a.stats.blocksRefused).toBe(falses);
  });

  it('after a frame the camera block is the focus: a nearer block evicts the farthest, a block farther than all of them is refused', () => {
    const { a } = world();
    for (const k of gridIds(0x80, 0x80, 25)) a.loadBlock(k, false);
    for (let bx = 0x10; bx < 0x10 + 87; bx++) a.loadBlock(id(bx, 0x10), false); // the 87 spare slots, far to the south west (ring 112 and up)
    expect(a.stats.blocksLoaded).toBe(MAX_BLOCKS);
    expect(a.stats.blocksRefused).toBe(0);
    a.beginFrame(topDown(0x80 * 192 + 96, 0x80 * 192 + 96, 500)); // the camera block (0x80, 0x80) becomes the focus
    expect(a.loadBlock(id(0xa0, 0x80), false)).toBe(true); // ring 32: nearer than the far blocks
    expect(a.stats.blocksEvicted).toBe(1);
    expect(a.stats.blocksLoaded).toBe(MAX_BLOCKS);
    // the farthest one went: (0x10 + 86, 0x10) is ring max(|0x66-0x80|... ) the largest metric of the far set
    const farthest = id(0x10, 0x10); // dx = -112, dy = -112: the largest Chebyshev ring and Euclid of the far set
    expect(a.loader!.blocks.has(farthest)).toBe(false);
    expect(a.loadBlock(id(0xff, 0x00), false)).toBe(false); // ring 128: farther than every resident block
    expect(a.stats.blocksRefused).toBe(1);
    expect(a.stats.blocksEvicted).toBe(1);
  });
});

describe('acgl2 terrain LOD builds are bounded per frame', () => {
  it('a block that only changes level builds at most LOD_BUILDS_PER_FRAME meshes per frame, and the world converges', () => {
    const { a } = world();
    for (const k of gridIds(0x80, 0x80, 10)) a.loadBlock(k, false);
    const target = { framebuffer: null, width: 64, height: 64 };
    const cx = 0x80 * 192 + 96, cz = 0x80 * 192 + 96;
    // first frames: blocks with no mesh yet always get one (never a hole)
    a.beginFrame(topDown(cx, cz, 4000, 1)); a.drawOpaque(target);
    const settled = a.arena!.meshCount;
    expect(settled).toBe(441);
    // fly 8 blocks east: many blocks change level
    let peak = 0, frames = 0, changed = 0;
    for (; frames < 400; frames++) {
      const before = a.arena!.meshCount;
      a.beginFrame(topDown(cx + 8 * 192, cz, 4000, frames + 2)); a.drawOpaque(target);
      const grew = Math.max(0, a.arena!.meshCount - before);
      peak = Math.max(peak, grew);
      changed += grew;
      if (frames > 2 && grew === 0 && a.world!.lodQueued === 0) break;
    }
    expect(changed).toBeGreaterThan(LOD_BUILDS_PER_FRAME); // it did have work to spread
    expect(peak).toBeLessThanOrEqual(LOD_BUILDS_PER_FRAME);
    expect(frames).toBeLessThan(400); // converged
    expect(a.world!.stats.blocksDrawn).toBe(441);
    // converged = every block draws exactly the LOD retail picks for its distance from the viewer's block (0x88, 0x80)
    const w = a.world!;
    let wrong = 0;
    for (const [k, info] of a.loader!.blocks) {
      const want = farLodBlock('retail', ((k >>> 24) & 0xff) - 0x88, ((k >>> 16) & 0xff) - 0x80).sideCells;
      if (w.terrainMesh(info.slot)!.side !== want) wrong++;
    }
    expect(wrong).toBe(0);
  });
});

describe('acgl2 terrain LOD plan: nearest first, never a seam between a switched block and a stale neighbour', () => {
  it('every connected group of changing blocks switches in ONE frame, and the group with the nearest block switches first', () => {
    const { a } = world();
    for (const k of gridIds(0x80, 0x80, 10)) a.loadBlock(k, false);
    const target = { framebuffer: null, width: 64, height: 64 };
    const cx = 0x80 * 192 + 96, cz = 0x80 * 192 + 96;
    a.beginFrame(topDown(cx, cz, 4000, 1)); a.drawOpaque(target);
    const w = a.world!;
    const slots = [...a.loader!.blocks.entries()].map(([k, info]) => ({ bx: (k >>> 24) & 0xff, by: (k >>> 16) & 0xff, slot: info.slot }));
    // the order meshes are BUILT in (a spy on the world's builder: the switch order alone cannot show it when one group switches at once)
    const builds: number[] = [];
    const inner = w as unknown as { buildLod: (slot: number, lod: unknown) => unknown };
    const realBuild = inner.buildLod.bind(w);
    inner.buildLod = (slot, lod) => { const before = a.arena!.meshCount; const r = realBuild(slot, lod); if (a.arena!.meshCount > before) builds.push(slot); return r; }; // only calls that built a mesh
    const initial = new Map<number, number>(slots.map((b) => [b.slot, w.terrainMesh(b.slot)!.rec.id]));
    // fly 8 blocks east, recording the frame in which each block first draws a different mesh
    const switched = new Map<number, number>();
    let queuedPeak = 0;
    for (let f = 1; f < 400; f++) {
      a.beginFrame(topDown(cx + 8 * 192, cz, 4000, f + 1)); a.drawOpaque(target);
      queuedPeak = Math.max(queuedPeak, w.lodQueued);
      for (const b of slots) if (!switched.has(b.slot) && w.terrainMesh(b.slot)!.rec.id !== initial.get(b.slot)) switched.set(b.slot, f);
      if (f > 2 && w.lodQueued === 0) break;
    }
    expect(w.lodQueued).toBe(0);
    const changed = slots.filter((b) => switched.has(b.slot));
    expect(changed.length).toBeGreaterThan(20);
    expect(queuedPeak).toBeGreaterThan(LOD_BUILDS_PER_FRAME); // there was a queue to order
    // (1) no seam: two changing blocks that touch (8-neighbours) switch in the same frame
    let split = 0;
    for (const p of changed) for (const q of changed) {
      if (p === q || Math.abs(p.bx - q.bx) > 1 || Math.abs(p.by - q.by) > 1) continue;
      if (switched.get(p.slot) !== switched.get(q.slot)) split++;
    }
    expect(split).toBe(0);
    // (2) nearest first: the changing block nearest the viewer's new block (0x88, 0x80) is in the first group to switch
    const dist = (b: { bx: number; by: number }): number => { const dx = b.bx - 0x88, dy = b.by - 0x80; return Math.max(Math.abs(dx), Math.abs(dy)) * 1e6 + dx * dx + dy * dy; };
    const nearest = changed.reduce((m, b) => (dist(b) < dist(m) ? b : m), changed[0]);
    const firstFrame = Math.min(...changed.map((b) => switched.get(b.slot)!));
    expect(switched.get(nearest.slot)).toBe(firstFrame);
    // (3) builds go nearest first: the first mesh built is the nearest changing block's
    expect(builds.length).toBeGreaterThan(LOD_BUILDS_PER_FRAME);
    expect(builds[0]).toBe(nearest.slot);
  });
});

describe('acgl2 whole frame with terrain allocates nothing once the LOD plan has finished', () => {
  it('beginFrame + drawOpaque + drawAlpha over loaded terrain: no allocation in steady state, and the probe sees an allocation when one is added', () => {
    const { a, fake } = world();
    for (const k of gridIds(0x80, 0x80, 3)) a.loadBlock(k, false);
    const target = { framebuffer: null, width: 64, height: 64 };
    const f = topDown(0x80 * 192 + 96, 0x80 * 192 + 96, 900, 5);
    const once = (): void => { a.beginFrame(f); a.drawOpaque(target); a.drawAlpha(target); };
    for (let i = 0; i < 6; i++) once(); // real fake-GL frames: terrain meshes, cell rows and first binds happen here
    expect(a.world!.lodQueued).toBe(0);
    expect(a.world!.stats.blocksDrawn).toBeGreaterThan(20);
    fake.setQuiet(true);
    try {
      // The windowed probe (tests/_harness/allocProbe.ts) discards any window a GC ran inside, so a scavenge cannot read as "no allocation" in either direction.
      const got = allocPerFrame(once, { frames: 500, warmup: 20_000 });
      expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
      expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
      // positive control through the same machinery and the same frame: one retained object, closure and Float64Array(4) per frame (a closure and object alone measure 96 B, too close to the 100 B floor)
      let keep: unknown = null;
      const ctl = allocPerFrame(() => { once(); keep = { a: a.world!.opaqueCount, b: () => keep, c: new Float64Array(4) }; }, { frames: 500, warmup: 20_000 });
      void keep;
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
      expect(ctl.bytesPerFrame - got.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally {
      fake.setQuiet(false);
    }
  }, 120_000);
});

describe('acgl2 anisotropy reaches every texture array', () => {
  it('beginFrame({ anisotropy }) sets the level, clamped to the device cap, on the model/surface arrays AND both terrain arrays; a later frame without it drops them back to 1', () => {
    const fake = createFakeGl({ extensions: ['EXT_texture_filter_anisotropic'], maxAnisotropy: 8 });
    const a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats(synthDats()); // the terrain arrays exist from here on (they hold no images with these empty tables)
    const px = new Uint8Array(4 * 4 * 4).fill(90);
    const internals = a as unknown as { terrainArrays: { terr: { acquire(id: string, k: { width: number; height: number }, d: Uint8Array): unknown; texture(b: number): object | null }; alpha: { acquire(id: string, k: { width: number; height: number }, d: Uint8Array): unknown; texture(b: number): object | null } } };
    const arrays = { models: a.textures!, terr: internals.terrainArrays.terr, alpha: internals.terrainArrays.alpha };
    for (const [name, arr] of Object.entries(arrays)) expect(arr.acquire(`probe-${name}`, { width: 4, height: 4 }, px), name).not.toBeNull();
    const levelOf = (arr: { texture(b: number): object | null }): unknown => (arr.texture(0) as unknown as { params: Record<string, number> }).params[String(ANISO_PNAME)];
    const target = { framebuffer: null, width: 64, height: 64 };
    a.loadBlock(id(0x80, 0x80), false);
    const f = topDown(0x80 * 192 + 96, 0x80 * 192 + 96, 500);
    a.beginFrame({ ...f, anisotropy: 64 });
    a.drawOpaque(target);
    for (const [name, arr] of Object.entries(arrays)) expect(levelOf(arr), name).toBe(8);
    a.beginFrame({ ...f, frameNo: 2 });
    a.drawOpaque(target);
    for (const [name, arr] of Object.entries(arrays)) expect(levelOf(arr), name).toBe(1);
  });
});
