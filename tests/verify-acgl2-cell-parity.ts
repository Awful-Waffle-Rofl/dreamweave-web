/**
 * acgl2 cell filing vs the three.js EnvCellRenderer on the real dats (A2.2): Holtburg's interiors (block 0xA9B4, 123 cells, 405 stabs) and the dungeon
 * 0x5950 (608 cells, 243 stabs).
 *
 * The three.js side is the real thing: `EnvCellRenderer.createCellMesh` builds each cell's group and its furniture pool (the batched stabs, with the degrade
 * levels the pool picks for a viewer in the cell's own frame), read back through the pool's own per-instance state, as tests/verify-acgl2-world-parity.ts reads
 * the landscape pools. The acgl2 side is `Acgl2.loadCell` on the same dats under a fake GL.
 *
 * Compared per cell: the SET of parts (GfxObj family, the GfxObj level actually drawn, world position, the 3x3 linear block) for three viewer poses, and the
 * cell mesh part's frame. Classes of difference (the test fails on any other):
 *   A. ANIMATED STABS stay on three: a Setup with a default animation is built per object by EnvCellRenderer (never in the pool) and acgl2 does not file it,
 *      so neither side has it in the compared sets. (The landscape's parity class A is the opposite: M1 files animated Setups at their Resting frame.)
 *   Nothing else: no three-only part, no acgl2-only part, no level or placement difference.
 * Spill: the other cells an owner's stabs are filed in, against EnvCellRenderer.staticSpillCells (the same world-geom rule over three's loaded models).
 */
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { Acgl2, BLOCK_SIZE, MAX_BLOCKS, PART_CELL_MESH, World, type Acgl2Dats } from '../packages/acgl2/src/index.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const HOLTBURG = 0xa9b4;
const DUNGEON = 0x5950;
/** The Town network's landblock: the one tested block with animated stabs (3 of its 734 Setup stabs). */
const TOWN = 0x0007;
const LIN = [0, 1, 2, 4, 5, 6, 8, 9, 10];
const ORIENT_TOL = 2e-5;
const POS_TOL = 0.02;

interface Inst { gfx: number; drawn: number; level: number; x: number; y: number; z: number; r: number[]; obj?: number }

describe.skipIf(!HAS_DATS)('acgl2 cell filing vs three.js EnvCellRenderer (Holtburg interiors and a dungeon)', () => {
  let world: Awaited<ReturnType<typeof import('../tools/lib/draw-census/world.js').assembleCensusWorld>>;
  let a: Acgl2;
  let dats: Acgl2Dats;
  const cellIds: Record<number, number[]> = {};

  /** The env cell ids of a landblock, from the cell dat's own file list (LandblockInfo.numCells counts only some of them: block 0x0007 has 498 cells for numCells 205). */
  function cellsOf(lb: number): number[] {
    const cellDb = openDat(DAT_PATHS.cell);
    return cellDb.listFileIds().filter((id) => (id >>> 16) === lb && (id & 0xffff) >= 0x100 && (id & 0xffff) < 0xfffe).map((id) => id >>> 0).sort((p, q) => p - q);
  }

  beforeAll(async () => {
    const { RegionDesc } = await import('../packages/dat-parser/src/file-types/RegionDesc.js');
    const { assembleCensusWorld } = await import('../tools/lib/draw-census/world.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const regionDesc = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    world = assembleCensusWorld({ portalDb, cellDb, regionDesc }, {
      blockX: 0xa9, blockY: 0xb4, ldd: 3, degMul: 0, timeOfDay: 0.5, dayGroup: 0,
      degrade: { degradeDistance: 50, adaptiveDegrade: true, adaptiveDegradeBias: 0 },
      buildingDetailTextures: false,
    });
    dats = { cell: cellDb, portal: portalDb as never, region: regionDesc } as unknown as Acgl2Dats;
    const fake = createFakeGl();
    a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats(dats);
    cellIds[HOLTBURG] = cellsOf(HOLTBURG);
    cellIds[DUNGEON] = cellsOf(DUNGEON);
    cellIds[TOWN] = cellsOf(TOWN);
    for (const lb of [HOLTBURG, DUNGEON, TOWN]) for (const id of cellIds[lb]) expect(a.loadCell(id)).toBe(true);
  }, 300_000);

  /** What three's cell furniture pool holds for the group (null: the cell has no batched stab), and the level each instance picks for `viewer` (world, Y up). */
  function threeSet(cellId: number, viewer: THREE.Vector3, degMul: number): { set: Inst[]; group: THREE.Group } {
    const env = world.envCellRenderer;
    world.degradeLod.controller.pin(degMul);
    world.degradeLod.tick(1 / 60);
    const group = env.createCellMesh(cellId)!;
    expect(group).toBeTruthy();
    const entry = [...((env as unknown as { furniture: Set<{ group: THREE.Group; pool: unknown }> }).furniture)].find((e) => e.group === group);
    const out: Inst[] = [];
    if (entry) {
      const pool = entry.pool as { updateLod(v: THREE.Vector3): void; families: Map<number, { gfxObjId: number; master: Float32Array; count: number; lod: null | { levels: Uint8Array; chain: { degrades: Array<{ gfxObjId: number }> } } }> };
      group.updateWorldMatrix(true, false);
      pool.updateLod(group.worldToLocal(viewer.clone()));
      const m = new THREE.Matrix4(), mw = new THREE.Matrix4();
      for (const fam of pool.families.values()) {
        for (let i = 0; i < fam.count; i++) {
          const level = fam.lod ? fam.lod.levels[i] : 0;
          const drawn = fam.lod ? fam.lod.chain.degrades[level].gfxObjId : fam.gfxObjId;
          if (drawn === 0 || drawn === 0xffffffff) continue;
          m.fromArray(fam.master, i * 16);
          mw.multiplyMatrices(group.matrixWorld, m);
          const e = mw.elements;
          out.push({ gfx: fam.gfxObjId, drawn, level, x: e[12], y: e[13], z: e[14], r: LIN.map((k) => e[k]) });
        }
      }
    }
    return { set: out, group };
  }

  function acglSet(cellId: number, viewer: THREE.Vector3, degMul: number): Inst[] {
    const w = a.world!, lib = a.lib!;
    const dm = Math.fround(degMul);
    const od = World.objectDistance2dSq(dm);
    const sh = a.parts!.tex.shadow;
    const p = new Float64Array(3);
    const out: Inst[] = [];
    for (const i of w.cellOwnedParts(cellId)) {
      if (w.flags[i] & PART_CELL_MESH) continue;
      const level = w.pickLevel(i, viewer.x, viewer.y, viewer.z, dm, od);
      const mi = w.meshOfPart(i, level);
      if (mi < 0) continue;
      w.partWorldPos(i, p);
      out.push({ gfx: lib.chains[w.chainOf[i]].gfxId, drawn: lib.meshes[mi].gfxId, level, x: p[0], y: p[1], z: p[2], r: LIN.map((k) => sh[i * 16 + (k & 3) * 4 + (k >> 2)]), obj: w.objOf[i] >>> 0 });
    }
    return out;
  }

  function diff(three: Inst[], acgl: Inst[]): { pairs: Array<[Inst, Inst]>; threeOnly: Inst[]; acglOnly: Inst[] } {
    const used = new Set<Inst>();
    const pairs: Array<[Inst, Inst]> = [];
    const threeOnly: Inst[] = [];
    for (const t of three) {
      const hit = acgl.find((q) => !used.has(q) && q.gfx === t.gfx && Math.abs(q.x - t.x) <= POS_TOL && Math.abs(q.y - t.y) <= POS_TOL && Math.abs(q.z - t.z) <= POS_TOL);
      if (hit) { used.add(hit); pairs.push([t, hit]); } else threeOnly.push(t);
    }
    return { pairs, threeOnly, acglOnly: acgl.filter((q) => !used.has(q)) };
  }

  const desc = (i: Inst): string => `gfx 0x${i.gfx.toString(16)} L${i.level} @${i.x.toFixed(2)},${i.y.toFixed(2)},${i.z.toFixed(2)}${i.obj !== undefined ? ` obj 0x${i.obj.toString(16)}` : ''}`;

  for (const [name, lb] of [['Holtburg interiors', HOLTBURG], ['dungeon 0x5950', DUNGEON], ['Town network 0x0007', TOWN]] as const) {
    it(`${name}: every cell's stab parts are placed alike, pick the same GfxObj level and mesh, at three viewer poses`, () => {
      const ids = cellIds[lb];
      expect(ids.length).toBeGreaterThan(50);
      const poses = [{ dx: 0, dy: 1.7, dz: 0, degMul: 0 }, { dx: 40, dy: 3, dz: 0, degMul: 0 }, { dx: 90, dy: 3, dz: 30, degMul: 1 }];
      let compared = 0, levelPositive = 0, cellsWithParts = 0;
      const bad: string[] = [];
      for (const id of ids) {
        for (const pose of poses) {
          const cellOrigin = a.cellLib!.get(id)!.matrix;
          const viewer = new THREE.Vector3(((id >>> 24) & 0xff) * BLOCK_SIZE + cellOrigin[12] + pose.dx, cellOrigin[13] + pose.dy, ((id >>> 16) & 0xff) * BLOCK_SIZE + cellOrigin[14] + pose.dz);
          const t = threeSet(id, viewer, pose.degMul);
          const g = acglSet(id, viewer, pose.degMul);
          const m = diff(t.set, g);
          if (pose === poses[0] && g.length > 0) cellsWithParts++;
          for (const [p, q] of m.pairs) {
            compared++;
            if (q.level > 0) levelPositive++;
            let d = 0;
            for (let k = 0; k < 9; k++) d = Math.max(d, Math.abs(p.r[k] - q.r[k]));
            if (p.level !== q.level || p.drawn !== q.drawn) bad.push(`0x${id.toString(16)} level: three ${desc(p)} (0x${p.drawn.toString(16)}) acgl2 ${desc(q)} (0x${q.drawn.toString(16)})`);
            if (d > ORIENT_TOL) bad.push(`0x${id.toString(16)} orientation ${d.toExponential(2)} ${desc(p)}`);
          }
          for (const i of m.threeOnly) bad.push(`0x${id.toString(16)} three-only ${desc(i)}`);
          for (const i of m.acglOnly) bad.push(`0x${id.toString(16)} acgl2-only ${desc(i)}`);
        }
      }
      console.log(JSON.stringify({ name, cells: ids.length, cellsWithParts, compared, levelPositive, bad: bad.length }));
      expect(bad.slice(0, 12)).toEqual([]);
      expect(cellsWithParts).toBeGreaterThan(name === 'Holtburg interiors' ? 20 : name === 'dungeon 0x5950' ? 40 : 10);
      expect(compared).toBeGreaterThan(name === 'Holtburg interiors' ? 200 : name === 'dungeon 0x5950' ? 100 : 50);
    }, 600_000);

    it(`${name}: the cell mesh part sits at the cell's frame (three's group position and rotation)`, () => {
      const w = a.world!;
      const p = new Float64Array(3);
      const sh = a.parts!.tex.shadow;
      let n = 0;
      for (const id of cellIds[lb].filter((_, k) => k % 7 === 0)) {
        const mesh = w.cellOwnedParts(id).find((i) => w.flags[i] & PART_CELL_MESH);
        if (mesh === undefined) continue; // a cell with no drawable surface has no mesh part
        const group = world.envCellRenderer.createCellMesh(id)!;
        group.updateWorldMatrix(true, false);
        const e = group.matrixWorld.elements;
        w.partWorldPos(mesh, p);
        expect(Math.hypot(p[0] - e[12], p[1] - e[13], p[2] - e[14])).toBeLessThan(1e-3);
        let d = 0;
        for (let k = 0; k < 9; k++) d = Math.max(d, Math.abs(sh[mesh * 16 + (LIN[k] & 3) * 4 + (LIN[k] >> 2)] - e[LIN[k]]));
        expect(d).toBeLessThan(ORIENT_TOL);
        n++;
      }
      expect(n).toBeGreaterThan(5);
    });

    it(`${name}: the cells a stab is filed in besides its own are the cells three's spill rule names`, () => {
      const w = a.world!;
      const ids = cellIds[lb];
      let withSpill = 0, exact = 0, compared = 0, unknown = 0, owners = 0;
      const bad: string[] = [];
      for (const owner of ids) {
        const owned = new Set(w.cellOwnedParts(owner).filter((i) => !(w.flags[i] & PART_CELL_MESH)));
        if (owned.size === 0) continue;
        owners++;
        const filedIn = new Set<number>();
        for (const other of ids) {
          if (other === owner) continue;
          for (let n = w.cellListHead(other); n >= 0; n = w.nodeNextAt(n)) if (owned.has(w.nodePartAt(n))) { filedIn.add(other & 0xffff); break; }
        }
        const three = world.envCellRenderer.staticSpillCells(owner);
        if (!three) { unknown++; continue; }
        compared++;
        const mine = [...filedIn].sort((p, q) => p - q);
        // acgl2 files per stab, three computes the union over ALL the owner's stabs, animated ones included (acgl2 leaves those to three), so mine is a subset
        // of three's, and equal when no stab of the owner stays on three.
        for (const c of mine) if (!three.includes(c)) bad.push(`0x${owner.toString(16)} files into 0x${c.toString(16)} which three's rule does not name`);
        const animated = ownerHasAnimated(owner);
        if (!animated) { if (JSON.stringify(mine) !== JSON.stringify([...three])) bad.push(`0x${owner.toString(16)} mine [${mine.map((c) => c.toString(16))}] three [${[...three].map((c) => c.toString(16))}]`); else exact++; }
        if (mine.length > 0) withSpill++;
      }
      console.log(JSON.stringify({ name, owners, compared, withSpill, exact, unknown }));
      expect(bad.slice(0, 12)).toEqual([]);
      expect(owners).toBeGreaterThan(10);
      expect(compared).toBe(owners); // three answered for every owner
    }, 300_000);
  }

  /** Whether any stab of the cell is an animated Setup (read from the dats, independently of the loader). */
  function ownerHasAnimated(cellId: number): boolean {
    const ec = world.envCellRenderer.loadEnvCell(cellId);
    for (const s of ec?.staticObjects ?? []) {
      if (((s.id >>> 24) & 0xff) !== 0x02) continue;
      if ((world.setupModelRenderer.loadSetupModel(s.id)?.defaultAnimation ?? 0) !== 0) return true;
    }
    return false;
  }

  it('the stab policy on the real dats: every animated Setup stab (counted here from the dats) is skipped, none of them is filed, every other readable stab is', () => {
    const w = a.world!;
    let animated = 0, others = 0;
    const animatedObjs = new Set<number>();
    for (const lb of [HOLTBURG, DUNGEON, TOWN]) {
      for (const id of cellIds[lb]) {
        const ec = world.envCellRenderer.loadEnvCell(id)!;
        const owned = new Set(w.cellOwnedParts(id).map((i) => w.objOf[i] >>> 0));
        for (const s of ec.staticObjects) {
          if (!s.id) continue;
          const hi = (s.id >>> 24) & 0xff;
          const anim = hi === 0x02 && (world.setupModelRenderer.loadSetupModel(s.id)?.defaultAnimation ?? 0) !== 0;
          if (anim) { animated++; animatedObjs.add(s.id); expect(owned.has(s.id)).toBe(false); } else if (a.lib!.objectFor(s.id, false)) { others++; expect(owned.has(s.id)).toBe(true); }
        }
      }
    }
    expect(animated).toBeGreaterThan(0); // positive control: the fixture really has animated stabs
    expect(a.cellStats.animatedSkipped).toBe(animated);
    expect(a.cellStats.stabs).toBeGreaterThanOrEqual(others * 0.99); // a stab with no part filed (no drawable geometry) is not counted
    expect(a.cellStats.scriptedSkipped).toBe(0);
    expect(a.cellStats.punchOnlyDropped).toBe(0); // no retail cell has an outside portal and no mesh
    // The per-cell listing agrees: every DAT stab with an id is either filed or listed with its reason, and the animated ones are exactly the unfiled ones.
    let listed = 0, unfiledAnimated = 0;
    for (const lb of [HOLTBURG, DUNGEON, TOWN]) {
      for (const id of cellIds[lb]) {
        const ec = world.envCellRenderer.loadEnvCell(id)!;
        const st = a.cellStabs(id)!;
        listed += st.filed.length + st.unfiled.length;
        for (const u of st.unfiled) { expect(ec.staticObjects[u.index].id).toBe(u.id); if (u.reason === 'animated') unfiledAnimated++; }
        expect(listed).toBeGreaterThan(0);
      }
    }
    expect(unfiledAnimated).toBe(animated);
    expect(listed).toBe([HOLTBURG, DUNGEON, TOWN].reduce((n, lb) => n + cellIds[lb].reduce((m, id) => m + world.envCellRenderer.loadEnvCell(id)!.staticObjects.filter((s) => s.id).length, 0), 0));
  });

  it('context restore on the real dats with cells loaded: every cell\'s punch id points at the rebuilt arena range, and cells load and unload afterwards', () => {
    const fake = createFakeGl();
    const b = new Acgl2({ gl: fake.gl });
    expect(b.finishPrograms()).toBeNull();
    b.attachDats(dats);
    const ids = [...cellIds[HOLTBURG].slice(0, 40), ...cellIds[DUNGEON].slice(0, 40)];
    for (const id of ids) expect(b.loadCell(id)).toBe(true);
    const w = b.world!;
    let punched = 0;
    for (const id of ids) {
      const rec = b.cellLib!.get(id)!;
      if (rec.punchId >= 0) { punched++; expect(w.punchRange(rec.punchId)).toEqual({ first: rec.punchFirst, count: rec.punchCount }); }
    }
    expect(punched).toBeGreaterThan(0);
    const arenaBefore = b.arena;
    b.restoreContext();
    expect(b.arena).not.toBe(arenaBefore);
    expect(b.finishPrograms()).toBeNull();
    for (const id of ids) {
      const rec = b.cellLib!.get(id)!;
      if (rec.punchId >= 0) expect(w.punchRange(rec.punchId)).toEqual({ first: rec.punchFirst, count: rec.punchCount });
      expect(rec.punchCount > 0).toBe(rec.punchId >= 0);
    }
    expect(b.loadCell(cellIds[HOLTBURG][41])).toBe(true);
    for (const id of ids) b.unloadCell(id);
    b.unloadCell(cellIds[HOLTBURG][41]);
    expect(w.liveCells).toBe(0);
    expect(w.liveParts).toBe(0);
  }, 120_000);

  it('lifecycle on the real dats: unloading every cell gives back the parts, nodes, meshes, surface slots, texture layers and block slots', () => {
    // A second rig, so the first one's parity state is untouched.
    const fake = createFakeGl();
    const b = new Acgl2({ gl: fake.gl });
    expect(b.finishPrograms()).toBeNull();
    b.attachDats(dats);
    const used = () => {
      const t = b.textures!;
      let layers = 0;
      for (let k = 0; k < t.bucketCount; k++) layers += t.liveLayers(k);
      const s = b.lib!.stats;
      return {
        arenaMeshes: b.arena!.meshCount, vertices: b.arena!.vertexCapacity - b.arena!.freeVertices, indices: b.arena!.indexCapacity - b.arena!.freeIndices,
        layers, libMeshes: s.meshes, libChains: s.chains, libBindings: s.bindings, parts: b.world!.liveParts, nodes: b.world!.nodeCount, blocks: b.world!.liveBlocks, cells: b.world!.liveCells,
      };
    };
    const base = used();
    for (let round = 0; round < 2; round++) {
      for (const lb of [HOLTBURG, DUNGEON, TOWN]) for (const id of cellIds[lb]) expect(b.loadCell(id)).toBe(true);
      const live = used();
      expect(live.parts).toBeGreaterThan(1000);
      expect(live.cells).toBe(cellIds[HOLTBURG].length + cellIds[DUNGEON].length + cellIds[TOWN].length);
      for (const lb of [TOWN, DUNGEON, HOLTBURG]) for (const id of [...cellIds[lb]].reverse()) b.unloadCell(id);
      b.lib!.collect(0);
      expect(used()).toEqual(base);
    }
  }, 300_000);

  it('eviction: a block holding open cells is never the victim; once its cells are gone it is', () => {
    const fake = createFakeGl();
    const b = new Acgl2({ gl: fake.gl });
    expect(b.finishPrograms()).toBeNull();
    b.attachDats(dats);
    const hb = 0xa9b4ffff, near = 0xa9b5ffff;
    expect(b.loadBlock(hb, false)).toBe(true);
    const ids = cellIds[HOLTBURG].slice(0, 8);
    for (const id of ids) expect(b.loadCell(id)).toBe(true);
    // Fill every other slot with blocks the loader does not know (so none can be a victim).
    let n = b.world!.liveBlocks;
    for (let bx = 0; bx < 60 && n < MAX_BLOCKS; bx++) for (let by = 0; by < 60 && n < MAX_BLOCKS; by++) {
      const id = ((bx << 24) | (by << 16) | 0xffff) >>> 0;
      if (b.world!.slotOf(id) < 0 && id !== near && b.world!.addBlock(id) >= 0) n++;
    }
    expect(b.world!.liveBlocks).toBe(MAX_BLOCKS);
    b.setFocus(near);
    expect(b.loadBlock(near, false)).toBe(false); // refused: the only candidate victim holds cells
    expect(b.stats.blocksRefused).toBe(1);
    expect(b.stats.blocksEvicted).toBe(0);
    expect(b.world!.slotOf(hb)).toBeGreaterThanOrEqual(0);
    expect(b.world!.cellsInBlock(b.world!.slotOf(hb))).toBe(ids.length);
    for (const id of ids) b.unloadCell(id);
    expect(b.loadBlock(near, false)).toBe(true); // control: with no cells the same block is evicted for it
    expect(b.stats.blocksEvicted).toBe(1);
    expect(b.world!.slotOf(hb)).toBe(-1);
  }, 300_000);
});
