/**
 * acgl2 retail list fill (A4.1), dat-free: what the lists and the Executor receive for hand-built scenes, against the order the retail client draws.
 *
 * Every expected order is DERIVED FROM THE GOLDEN FIXTURE (tests/fixtures/world-geom-draw-order-golden.json, traced by hand from the decompiled client and
 * committed before the planner): a fixture scene is rebuilt as an acgl2 world (its cells mapped onto distinct rings of the 8 x 8 cell grid so the far-to-near
 * order is the fixture's), the fixture's expected token stream is split the way the host runs it (the opaque pass: immediates and clip entries in stream order;
 * the alpha pass: alpha entries in stream order) and compared with what the world's lists and the executor's draw calls say. Nothing is computed by ListFill.
 * Scenes the fixture cannot express (a part filed in cells of its own, an immediate after a flush) are derived from the retail rules the fixture cites and say so.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type CellFrameInput, World, PART_BUILDING, PART_CELL_MESH, PIPE_MESH_ALPHA, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, REC_INTS, PIPE_CELL, PIPE_CELL_CLIP } from '../packages/acgl2/src/index.js';
import { ENTRY_CLIP } from '../packages/world-geom/src/index.js';
import { makeRec } from './_harness/acgl2WorldRig.ts';
import { PIPE_OF, Labels, addChain, addMesh, drawnTokens, frame, listRig, matrix, type ListRig } from './_harness/acgl2ListRig.ts';

const GOLDEN = JSON.parse(readFileSync(resolve(__dirname, 'fixtures/world-geom-draw-order-golden.json'), 'utf8')) as Record<string, any>;
const scenario = (name: string): any => (GOLDEN.scenarios as any[]).find((s) => s.name === name);

const BX = 0x0a, BY = 0x0b;
const BLOCK = (BX << 24 | BY << 16) >>> 0;
const OX = BX * 192, OZ = BY * 192;
/** The camera: inside cell (0, 0) of the block, looking down +z, so the viewer cell is (0, 0) and the drawn cells of one column run far to near by ring. */
const CAM: [number, number, number] = [OX + 12, 2, OZ + 1];
/** Fixture cell index (n = 2, cells 3, 2, 1, 0 draw in that order) -> the row of the 8 x 8 grid it sits in (column 0): rings 7, 5, 3, 0 keep that far-to-near order. */
const ROW_OF_FIXTURE_CELL = [0, 3, 5, 7];
const cellZ = (fixtureCell: number): number => OZ + ROW_OF_FIXTURE_CELL[fixtureCell] * 24 + 12;
const pipes = (letters: string): number[] => Array.from(letters, (c) => PIPE_OF[c]);

interface Scene { r: ListRig; labels: Labels }

/** Place a fixture landscape (one block, n = 2) into `r`: each fixture cell's parts and building as parts of the matching grid cell. */
function placeLandscape(r: ListRig, labels: Labels, land: any): void {
  const slot = r.w.addBlock(BLOCK);
  const cells = land.blocks[0].cells as any[];
  cells.forEach((c, idx) => {
    if (c === null) return;
    const z = cellZ(idx);
    const add = (p: any, building: boolean, nth: number): void => {
      const mesh = addMesh(r, pipes(p.s));
      const chain = addChain(r, [mesh]);
      const i = r.w.addPart(slot, chain, matrix(OX + 12, 2, z + nth * 0.5), OX + 12, 2, z + nth * 0.5, building ? PART_BUILDING : 0);
      labels.register(r, i, mesh, p.id, p.s);
    };
    // The cell list is built newest first, so add in reverse to keep the fixture's list order for equal keys.
    [...(c.parts ?? [])].reverse().forEach((p: any, nth: number) => add(p, false, nth));
    if (c.building) add(c.building, true, 0);
  });
}

const IDS_CAP = 64;
function cellFrameOf(mode: number, landscape: boolean, ids: number[]): CellFrameInput {
  const set = (v: number[]): { ids: Uint32Array; count: number; has: (id: number) => boolean } => {
    const a = new Uint32Array(IDS_CAP);
    v.forEach((x, i) => { a[i] = x; });
    return { ids: a, count: v.length, has: (id: number) => v.includes(id) };
  };
  return { mode, frameNo: 1, landscape, drawn: set(ids), rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, openGate: { ids: new Uint32Array(0), count: 0 }, pool: set([]) };
}

/** Place fixture indoor cells: the cell structure is the cell's own mesh part, its parts are stabs (a part listed in several cells is filed in all of them). */
function placeIndoor(r: ListRig, labels: Labels, cells: any[]): number[] {
  const slot = r.w.ensureCellBlock(BLOCK);
  const ids = cells.map((_c, k) => (BLOCK | 0x100 | (k + 1)) >>> 0);
  ids.forEach((id) => expect(r.w.openCell(id, slot)).toBe(true));
  const made = new Map<number, { i: number; mesh: number }>();
  const homes = new Map<number, number[]>();
  cells.forEach((c, k) => { for (const p of c.parts) homes.set(p.id, [...(homes.get(p.id) ?? []), k]); });
  cells.forEach((c, k) => {
    if (c.structure) {
      const mesh = addMesh(r, pipes(c.env));
      const i = r.w.addCellPart(ids[k], addChain(r, [mesh]), matrix(OX + 12, 2, CAM[2] + 4), OX + 12, 2, CAM[2] + 4, PART_CELL_MESH);
      expect(i).toBeGreaterThanOrEqual(0);
      labels.register(r, i, mesh, c.id, c.env);
    }
    for (const p of [...c.parts].reverse()) {
      if (made.has(p.id)) continue;
      const mesh = addMesh(r, pipes(p.s));
      const z = CAM[2] + 6 + 4 * p.key; // CYpt of an indoor part is its distance: the fixture's key 2 and 3 become 14 and 18 m
      const extra = homes.get(p.id)!.filter((h) => h !== k).map((h) => ids[h]);
      const i = r.w.addCellPart(ids[k], addChain(r, [mesh]), matrix(OX + 12, 2, z), OX + 12, 2, z, 0, -1, extra);
      expect(i).toBeGreaterThanOrEqual(0);
      made.set(p.id, { i, mesh });
      labels.register(r, i, mesh, p.id, p.s);
    }
  });
  return ids;
}

/** The fixture's expected stream, split the way the host runs it. `split` = the number of opaque-pass tokens up to the end of the landscape flush (`[L ... ]`). */
function expectedPasses(expected: string): { opaque: string[]; alpha: string[]; split: number } {
  const opaque: string[] = [], alpha: string[] = [];
  let split = -1, inL = false;
  for (const t of expected.split(' ')) {
    if (t.startsWith('[')) { inL = t === '[L'; continue; }
    if (t === ']') { if (inL && split < 0) split = opaque.length; inL = false; continue; }
    if (t.startsWith('T')) continue;
    if (t[0] === 'a') alpha.push(t); else opaque.push(t);
  }
  return { opaque, alpha, split };
}

function run(r: ListRig, f = frame(CAM)): void { r.a.beginFrame(f); }

function buildScene(name: string): { scene: Scene; mode: 'outdoor' | 'indoor' | 'dungeon' } {
  const sc = scenario(name);
  const r = listRig();
  const labels = new Labels();
  const input = sc.input;
  if (input.kind === 'landscape') {
    placeLandscape(r, labels, input);
    return { scene: { r, labels }, mode: 'outdoor' };
  }
  if (input.landscape) placeLandscape(r, labels, input.landscape);
  const ids = placeIndoor(r, labels, input.cells);
  r.a.setCellFrame(cellFrameOf(input.landscape ? 1 : 2, input.landscape !== null, ids));
  return { scene: { r, labels }, mode: input.landscape ? 'indoor' : 'dungeon' };
}

describe('acgl2 list fill: the fixture scenes, as the lists and the executor receive them', () => {
  const NAMES = [
    'frame-end-flush-clip-then-alpha',
    'building-hard-flush-before-its-draw',
    'building-without-gfxobj-does-not-flush',
    'landscape-hard-flush-then-indoor-passes',
    'indoor-walks-both-passes-from-the-end',
    'indoor-cell-without-structure-still-draws-its-parts',
    'indoor-without-outside-view',
  ];
  for (const name of NAMES) {
    it(name, () => {
      const { scene, mode } = buildScene(name);
      const { r, labels } = scene;
      const want = expectedPasses(scenario(name).expected);
      run(r);
      // the lists the world filled
      expect(labels.tokens(r.w.opaqueList, r.w.opaqueCount)).toEqual(want.opaque);
      expect(labels.tokens(r.w.alphaList, r.w.alphaCount)).toEqual(want.alpha);
      if (mode === 'indoor') expect(r.w.opaqueSplit).toBe(want.split);
      // and what the executor received (the draw calls of the two passes, traced back to their parts)
      const drawn = drawnTokens(r, labels);
      // The indoor view that splits (landscape records on both sides of the depth clear) flushes the landscape's alpha before the clear, inside `drawOpaque`
      // (PView::DrawCells: LScape::draw, FlushAlphaList(0.0), Clear(4), the cells): the alpha entries [0, alphaSplit) are drawn there, between the landscape's
      // opaque records and the cells', and `drawAlpha` runs the rest.
      const splits = mode === 'indoor' && r.w.opaqueSplit > 0 && r.w.opaqueSplit < r.w.opaqueCount;
      const as = splits ? r.w.alphaSplit : 0;
      const os = r.w.opaqueSplit;
      if (name === 'landscape-hard-flush-then-indoor-passes') expect(r.w.alphaSplit).toBe(1); // fixture: "o1.0 [L a1.1 ] o1002.0 ...": the landscape flush holds one alpha entry
      expect(drawn.opaque).toEqual(splits ? [...want.opaque.slice(0, os), ...want.alpha.slice(0, as), ...want.opaque.slice(os)] : want.opaque);
      expect(drawn.alpha).toEqual(want.alpha.slice(as));
    });
  }

  it('the building scene flushes before the building: the queued alpha of the earlier cell is the first alpha entry, then the frame-end flush', () => {
    const { scene } = buildScene('building-hard-flush-before-its-draw');
    run(scene.r);
    const s = scene.r.w.listStats;
    expect({ flushes: s.flushes, building: s.buildingFlushes, frameEnd: s.frameEndFlushes, threshold: s.thresholdFlushes }).toEqual({ flushes: 2, building: 1, frameEnd: 1, threshold: 0 });
    // fixture: "T3 T2 [B a1.0 ] T0 [F c90.1 c3.0 a90.0 a2.0 ]"
    expect(scene.labels.tokens(scene.r.w.alphaList, scene.r.w.alphaCount)).toEqual(['a1.0', 'a90.0', 'a2.0']);
  });
});

describe('acgl2 list fill: flush thresholds and the 3000 entry lists (the fixture\'s capacity cases)', () => {
  for (const c of GOLDEN.capacityScenarios.cases as any[]) {
    it(c.name, () => {
      const r = listRig();
      const slot = r.w.addBlock(BLOCK);
      const kinds: Array<{ alpha: number; clip: number }> = c.cells;
      const mesh: number[] = [];
      const part: number[] = [];
      kinds.forEach((k, n) => {
        const fixtureCell = 3 - n; // the n-th drawn cell
        if (k.alpha + k.clip === 0) { mesh.push(-1); part.push(-1); return; } // an empty cell: nothing to place
        const m = addMesh(r, pipes('a'.repeat(k.alpha) + 'c'.repeat(k.clip)));
        mesh.push(m);
        const z = cellZ(fixtureCell);
        part.push(r.w.addPart(slot, addChain(r, [m]), matrix(OX + 12, 2, z), OX + 12, 2, z));
      });
      r.a.beginFrame(frame(CAM));
      const s = r.w.listStats;
      const total = kinds.reduce((a, k) => a + k.alpha + k.clip, 0);
      expect(s.dropped).toBe(c.dropped);
      expect(s.flushes).toBe(c.flushes.length);
      expect(s.thresholdFlushes).toBe(c.flushes.filter((f: any) => f.reason === 'T').length);
      expect(s.frameEndFlushes).toBe(c.flushes.filter((f: any) => f.reason === 'F').length);
      const clipTotal = c.flushes.reduce((a: number, f: any) => a + f.clip, 0), alphaTotal = c.flushes.reduce((a: number, f: any) => a + f.alpha, 0);
      expect(r.w.opaqueCount).toBe(clipTotal);
      expect(r.w.alphaCount).toBe(alphaTotal);
      expect(clipTotal + alphaTotal + c.dropped).toBe(total);
      // the lists hold the entries in insertion order: cell by cell (the draw order), surface by surface, alpha surfaces and clip surfaces of a part in their own list
      const expectAlpha: Array<[number, number]> = [], expectClip: Array<[number, number]> = [];
      kinds.forEach((k, n) => { for (let q = 0; q < k.alpha; q++) expectAlpha.push([part[n], q]); for (let q = 0; q < k.clip; q++) expectClip.push([part[n], k.alpha + q]); });
      const got = (list: Int32Array, count: number): Array<[number, number]> => {
        const out: Array<[number, number]> = [];
        for (let i = 0; i < count; i++) {
          const p = list[i * REC_INTS + 2], first = list[i * REC_INTS + 4];
          const n = part.indexOf(p);
          out.push([p, (first - r.batches.first[r.meshes[mesh[n]].batchStart]) / 3]);
        }
        return out;
      };
      // a list refuses its 3001st entry: what is kept is the first 3000 of that list
      expect(got(r.w.alphaList, r.w.alphaCount)).toEqual(expectAlpha.slice(0, alphaTotal));
      expect(got(r.w.opaqueList, r.w.opaqueCount)).toEqual(expectClip.slice(0, clipTotal));
      if (c.droppedFirst) {
        // fixture ids are 100 + k: the refused entry is surface `surface` of the first drawn cell's part, and it is in neither list
        const k = c.droppedFirst.id - 100;
        const all = [...got(r.w.alphaList, r.w.alphaCount), ...got(r.w.opaqueList, r.w.opaqueCount)];
        expect(all.some(([p, q]) => p === part[k] && q === c.droppedFirst.surface)).toBe(false);
      }
    });
  }
});

describe('acgl2 list fill: opaque stays in its retail segment', () => {
  /**
   * Derived from the fixture's flush rules, not from a fixture scene: cell 0 queues 2249 clip surfaces, cell 1 one more (the clip list reaches 2250, so the
   * per-cell flush after cell 1 draws them), and cell 2, drawn AFTER that flush, has an immediate surface. Retail draws that immediate after the flushed clip
   * entries, so the opaque pass is [clip x 2250][immediate]: not the immediate first, which a batch of all immediates ahead of all clip would give.
   */
  it('an immediate in a cell drawn after a threshold flush follows the flushed clip entries', () => {
    const r = listRig();
    const slot = r.w.addBlock(BLOCK);
    const mk = (letters: string, fixtureCell: number): number => {
      const m = addMesh(r, pipes(letters));
      const z = cellZ(fixtureCell);
      return r.w.addPart(slot, addChain(r, [m]), matrix(OX + 12, 2, z), OX + 12, 2, z);
    };
    // fixture cell 3 draws first, then 2, then 1
    const p0 = mk('c'.repeat(2249), 3), p1 = mk('c', 2), p2 = mk('o', 1);
    r.a.beginFrame(frame(CAM));
    const s = r.w.listStats;
    expect({ threshold: s.thresholdFlushes, frameEnd: s.frameEndFlushes }).toEqual({ threshold: 1, frameEnd: 0 });
    expect(r.w.opaqueCount).toBe(2251);
    const parts = Array.from({ length: r.w.opaqueCount }, (_x, i) => r.w.opaqueList[i * REC_INTS + 2]);
    expect(parts.slice(0, 2249).every((p) => p === p0)).toBe(true);
    expect(parts[2249]).toBe(p1);
    expect(parts[2250]).toBe(p2);
    expect(r.w.alphaCount).toBe(0);
  });

  it('terrain-free scenes keep batching: immediates of one segment sort by pipeline rank then bucket, whatever the draw order', () => {
    const r = listRig();
    const slot = r.w.addBlock(BLOCK);
    // three single-surface immediates in three cells, buckets 5, 1, 3 in draw order: one segment, so the opaque list is sorted by bucket (1, 3, 5)
    const buckets = [5, 1, 3];
    const parts = buckets.map((b, n) => {
      const m = addMesh(r, [PIPE_MESH_OPAQUE], { bucket: b });
      const z = cellZ(3 - n);
      return r.w.addPart(slot, addChain(r, [m]), matrix(OX + 12, 2, z), OX + 12, 2, z);
    });
    r.a.beginFrame(frame(CAM));
    const order = Array.from({ length: r.w.opaqueCount }, (_x, i) => r.w.opaqueList[i * REC_INTS + 2]);
    expect(order).toEqual([parts[1], parts[2], parts[0]]);
  });

  it('an ordered mesh keeps its surfaces in plan order after the batched immediates of its segment', () => {
    const r = listRig();
    const slot = r.w.addBlock(BLOCK);
    const plain = addMesh(r, [PIPE_MESH_OPAQUE], { bucket: 9 });
    const ord = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE], { bucket: 0, ordered: true });
    const zA = cellZ(3), zB = cellZ(2);
    const a = r.w.addPart(slot, addChain(r, [ord]), matrix(OX + 12, 2, zA), OX + 12, 2, zA);
    const b = r.w.addPart(slot, addChain(r, [plain]), matrix(OX + 12, 2, zB), OX + 12, 2, zB);
    r.a.beginFrame(frame(CAM));
    const parts = Array.from({ length: r.w.opaqueCount }, (_x, i) => r.w.opaqueList[i * REC_INTS + 2]);
    expect(parts).toEqual([b, a, a]);
  });
});

describe('acgl2 list fill: the ordered tail', () => {
  /**
   * A SidesType 2 polygon's two copies sit in different batches, and at their shared depth the first drawn wins: an ordered mesh keeps its surface rows in
   * plan order whatever their texture buckets. Row 0 is in bucket 7, row 1 in bucket 2: a bucket sort would draw row 1 first. The recorded bucket (the
   * executor's texture bind) stays each row's own.
   */
  it('an ordered mesh whose surface rows sit in buckets 7 then 2 keeps surface order, and each record keeps its own bucket', () => {
    const r = listRig();
    const slot = r.w.addBlock(BLOCK);
    const ord = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE], { ordered: true, buckets: [7, 2] });
    const z = cellZ(3);
    const a = r.w.addPart(slot, addChain(r, [ord]), matrix(OX + 12, 2, z), OX + 12, 2, z);
    r.a.beginFrame(frame(CAM));
    const w = r.w;
    expect(w.opaqueCount).toBe(2);
    const first = (k: number): number => w.opaqueList[k * REC_INTS + 4];
    const bucket = (k: number): number => w.opaqueList[k * REC_INTS + 1];
    const row0 = r.batches.first[r.meshes[ord].batchStart], row1 = r.batches.first[r.meshes[ord].batchStart + 1];
    expect([first(0), first(1)]).toEqual([row0, row1]);
    expect([bucket(0), bucket(1)]).toEqual([7, 2]);
    expect([w.opaqueList[2], w.opaqueList[REC_INTS + 2]]).toEqual([a, a]);
  });
});

describe('acgl2 list fill: cell programs and the pass split', () => {
  it('an env cell\'s clip surface is a clip entry of the opaque pass (cell clip pipeline) and its alpha surface an alpha entry; its immediate uses the cell program', () => {
    const { scene } = buildScene('indoor-without-outside-view');
    run(scene.r);
    const w = scene.r.w;
    const pl = Array.from({ length: w.opaqueCount }, (_x, i) => w.opaqueList[i * REC_INTS]);
    // fixture: o1002.0 o5.0 o1.0 [F c1002.1 ...]: three cell-program immediates, then the clip entry on the cell clip pipeline
    expect(pl).toEqual([PIPE_CELL, PIPE_CELL, PIPE_CELL, PIPE_CELL_CLIP]);
    for (let i = 0; i < w.alphaCount; i++) expect([PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA]).not.toContain(w.alphaList[i * REC_INTS]);
  });

  it('listStats counts the plan: immediates, clip and alpha entries, flushes by reason, segments', () => {
    const { scene } = buildScene('landscape-hard-flush-then-indoor-passes');
    run(scene.r);
    const s = scene.r.w.listStats;
    // fixture: "T3 o1.0 [L a1.1 ] o1002.0 o9.0 o5.0 o1.0 [F c1002.1 a1001.0 a1.1 ]"
    expect({ imm: s.immediate, clip: s.clip, alpha: s.alpha, flushes: s.flushes, L: s.landscapeFlushes, F: s.frameEndFlushes, segments: s.segments, dropped: s.dropped })
      .toEqual({ imm: 5, clip: 1, alpha: 3, flushes: 2, L: 1, F: 1, segments: 3, dropped: 0 });
    expect(scene.r.w.listPlan.kinds[scene.r.w.listPlan.flushStart[1]]).toBe(ENTRY_CLIP);
      });
});

describe('acgl2 list fill: the degrade level of a frame is the shared rule\'s', () => {
  /** `World.cull` writes the level pick out inline (a call from there boxes its double arguments); `pickLevel` calls world-geom's selectDegradeLevel. Both must pick one mesh. */
  it('the mesh a frame draws equals the mesh pickLevel (selectDegradeLevel) picks, over distances and deg_mul', () => {
    const r = listRig();
    const slot = r.w.addBlock(BLOCK);
    const near = addMesh(r, [PIPE_MESH_OPAQUE], { bucket: 1 });
    const mid = addMesh(r, [PIPE_MESH_OPAQUE], { bucket: 2 });
    const far = addMesh(r, [PIPE_MESH_OPAQUE], { bucket: 3 });
    const lod = (g: number, min: number, ideal: number, max: number): never => ({ gfxObjId: g, degradeMode: 1, minDist: min, idealDist: ideal, maxDist: max }) as never;
    const chain = addChain(r, [near, mid, far], [lod(1, 0, 40, 30), lod(2, 30, 120, 90), lod(3, 90, 1e9, 1e9)]);
    const x = OX + 12, z = OZ + 60;
    const part = r.w.addPart(slot, chain, matrix(x, 2, z), x, 2, z);
    const meshOfFirstRecord = (): number => {
      const first = r.w.opaqueList[4];
      return [near, mid, far].find((m) => r.batches.first[r.meshes[m].batchStart] === first) ?? -1;
    };
    const levels = new Set<number>();
    for (const degMul of [-0.6, 0, 0.3, 1]) {
      for (let back = 0; back < 360; back += 9) {
        const cam: [number, number, number] = [x, 2, z - 8 - back];
        r.w.cull(frame(cam, { degMul }));
        const od = World.objectDistance2dSq(degMul);
        const level = r.w.pickLevel(part, cam[0], cam[1], cam[2], degMul, od);
        expect(r.w.opaqueCount).toBe(1);
        expect(meshOfFirstRecord(), `deg_mul ${degMul} at ${8 + back} m`).toBe(r.w.meshOfPart(part, level));
        levels.add(level);
      }
    }
    expect(levels.size).toBe(3); // the sweep crosses every level
  });
});

describe('acgl2 list fill: a dynamic object in an env cell', () => {
  const CELL = (BLOCK | 0x100 | 1) >>> 0;

  /**
   * One env cell holding its structure (an immediate) and one dynamic object posed with `cells = [CELL]` (an immediate and a clip surface). The dynamic part
   * carries only PART_DYNAMIC, never PART_CELL: the cell program has to come from the walk that found it. `landscape`: a landscape part (an immediate) in the
   * frame (mode 1 draws it before the depth clear); `block` adds the (possibly empty) landscape block.
   */
  function scene(mode: 1 | 2, landscape: boolean, block: boolean): { r: ListRig; dyn: number[]; land: number } {
    const r = listRig({ dynamicParts: 16 });
    let land = -1;
    if (block) {
      const slot = r.w.addBlock(BLOCK);
      if (landscape) {
        const m = addMesh(r, pipes('o'));
        const z = cellZ(1);
        land = r.w.addPart(slot, addChain(r, [m]), matrix(OX + 12, 2, z), OX + 12, 2, z);
      }
    }
    expect(r.w.openCell(CELL, r.w.ensureCellBlock(BLOCK))).toBe(true);
    const z = CAM[2] + 4;
    const structure = addMesh(r, pipes('o'));
    expect(r.w.addCellPart(CELL, addChain(r, [structure]), matrix(OX + 12, 2, z), OX + 12, 2, z, PART_CELL_MESH)).toBeGreaterThanOrEqual(0);
    const body = addMesh(r, pipes('oc'));
    const h = r.w.dyn!.addObject(makeRec(90, [addChain(r, [body])]));
    expect(h).toBeGreaterThanOrEqual(0);
    expect(r.w.dyn!.setObjectPose(h, matrix(OX + 12, 2, CAM[2] + 8), null, [CELL])).toBe(true);
    const rows = { first: 0, count: 0 };
    r.w.dyn!.rowsOf(h, rows);
    r.a.setCellFrame(cellFrameOf(mode, block, [CELL]));
    r.a.beginFrame(frame(CAM));
    return { r, dyn: Array.from({ length: rows.count }, (_x, k) => rows.first + k), land };
  }
  const recs = (r: ListRig, part: number | number[]): Array<{ at: number; pipeline: number }> => {
    const set = Array.isArray(part) ? part : [part];
    const out: Array<{ at: number; pipeline: number }> = [];
    for (let k = 0; k < r.w.opaqueCount; k++) if (set.includes(r.w.opaqueList[k * REC_INTS + 2])) out.push({ at: k, pipeline: r.w.opaqueList[k * REC_INTS] });
    return out;
  };

  it('a dungeon frame (mode 2) draws the object with the cell programs: the immediate on PIPE_CELL, the clip surface on PIPE_CELL_CLIP', () => {
    const { r, dyn } = scene(2, false, false);
    expect(r.w.dyn!.stats.refused).toBe(0);
    expect(recs(r, dyn).map((x) => x.pipeline)).toEqual([PIPE_CELL, PIPE_CELL_CLIP]);
    const all = Array.from({ length: r.w.opaqueCount }, (_x, k) => r.w.opaqueList[k * REC_INTS]);
    expect(all).toEqual([PIPE_CELL, PIPE_CELL, PIPE_CELL_CLIP]); // the structure, the object's immediate, its clip entry
  });

  it('an indoor frame with the landscape (mode 1): the object\'s records are on the cell side of the depth clear, with the cell programs', () => {
    const { r, dyn, land } = scene(1, true, true);
    const mine = recs(r, dyn);
    expect(mine.map((x) => x.pipeline)).toEqual([PIPE_CELL, PIPE_CELL_CLIP]);
    expect(recs(r, land).map((x) => x.pipeline)).toEqual([PIPE_MESH_OPAQUE]);
    expect(recs(r, land)[0].at).toBeLessThan(r.w.opaqueSplit);
    for (const m of mine) expect(m.at).toBeGreaterThanOrEqual(r.w.opaqueSplit);
  });

  it('an indoor frame whose landscape drew nothing (no landscape flush): the split still falls before the object\'s records', () => {
    const { r, dyn } = scene(1, false, true);
    const mine = recs(r, dyn);
    expect(mine.map((x) => x.pipeline)).toEqual([PIPE_CELL, PIPE_CELL_CLIP]);
    // the structure is the first cell-ranked record: the split is at or before it, so every record of the cell (the object's included) is at or after it
    expect(r.w.opaqueSplit).toBe(0);
    for (const m of mine) expect(m.at).toBeGreaterThanOrEqual(r.w.opaqueSplit);
  });

  it('an ordered dynamic mesh in a cell is not in the landscape\'s ordered tail: it keeps the cell rank and its cell program', () => {
    // The mesh says `ordered`; the walk says cell. The cell record's rank is its program's (pushEntry decides from the walk alone), so the buckets sort.
    const r = listRig({ dynamicParts: 16 });
    expect(r.w.openCell(CELL, r.w.ensureCellBlock(BLOCK))).toBe(true);
    const z = CAM[2] + 4;
    const structure = addMesh(r, pipes('o'), { bucket: 5 });
    r.w.addCellPart(CELL, addChain(r, [structure]), matrix(OX + 12, 2, z), OX + 12, 2, z, PART_CELL_MESH);
    const body = addMesh(r, pipes('oo'), { ordered: true, buckets: [9, 1] });
    const h = r.w.dyn!.addObject(makeRec(91, [addChain(r, [body])]));
    r.w.dyn!.setObjectPose(h, matrix(OX + 12, 2, CAM[2] + 8), null, [CELL]);
    r.a.setCellFrame(cellFrameOf(2, false, [CELL]));
    r.a.beginFrame(frame(CAM));
    const rows = { first: 0, count: 0 };
    r.w.dyn!.rowsOf(h, rows);
    const mine = recs(r, rows.first);
    expect(mine.map((x) => x.pipeline)).toEqual([PIPE_CELL, PIPE_CELL]);
    // cell-ranked records sort by bucket as every cell record does (buckets 1 then 9 after the structure's 5): the ordered tail is the landscape's only
    const buckets = mine.map((x) => r.w.opaqueList[x.at * REC_INTS + 1]);
    expect(buckets).toEqual([1, 9]);
  });
});

describe('acgl2 list fill: a part filed in both a land cell and an env cell is drawn once', () => {
  /**
   * The planner's draw-once stamps restart between the landscape pass and the indoor pass (`planIndoor` calls nextStamp after the landscape flush), so a part
   * the landscape walk already claimed must not be filed in the env cell's list again: the invariant lives in `cullCells`, not in the producers.
   */
  it('one record per surface, from the landscape pass, when the same part is in a land cell list and an env cell list', () => {
    const r = listRig();
    const slot = r.w.addBlock(BLOCK);
    const CELL = (BLOCK | 0x100 | 1) >>> 0;
    expect(r.w.openCell(CELL, r.w.ensureCellBlock(BLOCK))).toBe(true);
    const m = addMesh(r, pipes('o'));
    const z = cellZ(1);
    // a landscape part ...
    const i = r.w.addPart(slot, addChain(r, [m]), matrix(OX + 12, 2, z), OX + 12, 2, z);
    // ... that is also in the env cell's list
    r.w.addCellPart(CELL, addChain(r, [addMesh(r, pipes('o'))]), matrix(OX + 12, 2, CAM[2] + 4), OX + 12, 2, CAM[2] + 4, PART_CELL_MESH);
    expect(r.w.cellListParts(CELL).length).toBe(1);
    r.w.dynLinkCell(CELL, i); // the node a dynamic object posed with cells would add, here on a part the grid also holds
    expect(r.w.cellListParts(CELL)).toContain(i);
    r.a.setCellFrame(cellFrameOf(1, true, [CELL]));
    r.a.beginFrame(frame(CAM));
    const mine: number[] = [];
    for (let k = 0; k < r.w.opaqueCount; k++) if (r.w.opaqueList[k * REC_INTS + 2] === i) mine.push(k);
    expect(mine.length).toBe(1);
    expect(r.w.opaqueList[mine[0] * REC_INTS]).toBe(PIPE_MESH_OPAQUE);
    expect(mine[0]).toBeLessThan(r.w.opaqueSplit);
  });
});
