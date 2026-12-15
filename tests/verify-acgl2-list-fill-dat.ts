/**
 * acgl2 retail list fill over the REAL Holtburg scene (A4.1; needs the client dats): the lists `World.cull` fills against `RetailDrawPlanner` fed the same inputs by a
 * builder written here from the world's public tables (`cellParts`, `pickLevel`, `meshOfPart`, the batch rows), independent of `ListFill`.
 *
 * What is compared, per camera pose: the clip entries of the opaque pass and the alpha pass entry for entry, in order; the immediates segment by segment as multisets (the
 * fill batches them within a segment). The census it prints (entries, flushes by reason, drops) is the order census of the PR.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { Acgl2, CELL_SIZE, PART_BUILDING, PIPE_LAND, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, PIPE_PUNCH, PIPE_PUNCH_MARK, REC_INTS, type FrameInput } from '../packages/acgl2/src/index.js';
import { Frustum } from '../packages/acgl2/src/world/Frustum.js';
import {
  DrawPlan, RetailDrawPlanner, ENTRY_ALPHA, ENTRY_CLIP, ENTRY_IMMEDIATE, SURFACE_ALPHA, SURFACE_CLIP, SURFACE_IMMEDIATE, degradeLevelDerived, MAX_CELL_2D_DEGRADE_DISTANCE,
  type DrawBlock, type DrawCell, type DrawPart, type Landscape,
} from '../packages/world-geom/src/index.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
/** Holtburg: block 0xA9B4, the park the parity tests use (cell (3, 0) of the block). */
const PARK = { x: 32532, z: 34567 };
const R = 26; // the oracle's grid radius (the fill sizes its own from the blocks it uses: the order must not depend on it)

function viewFor(cam: [number, number, number], yaw: number): { view: Float64Array; proj: Float32Array } {
  // lookAt(eye, eye + forward, up) in column-major, forward = (sin yaw, 0, cos yaw)
  const fx = Math.sin(yaw), fz = Math.cos(yaw);
  const sx = -fz, sz = fx; // forward x up, normalised (up = +y): (fz*0 - ... ) -> (-fz, 0, fx)
  const view = new Float64Array([
    sx, 0, -fx, 0,
    0, 1, 0, 0,
    sz, 0, -fz, 0,
    0, 0, 0, 1,
  ]);
  view[12] = -(sx * cam[0] + sz * cam[2]);
  view[13] = -cam[1];
  view[14] = (fx * cam[0] + fz * cam[2]);
  const f = 1 / Math.tan((60 * Math.PI) / 360), near = 0.5, far = 2000, asp = 1.5;
  const proj = new Float32Array([f / asp, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return { view, proj };
}

function frameFor(cam: [number, number, number], yaw: number, degMul: number): FrameInput {
  const { view, proj } = viewFor(cam, yaw);
  return {
    view, proj, cameraPos: new Float64Array(cam),
    env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
    degMul, outputSrgb: true, frameNo: 1,
  };
}

describe.skipIf(!HAS_DATS)('acgl2 list fill over the real Holtburg scene (needs DAT files)', () => {
  let a: Acgl2;

  beforeAll(async () => {
    const { RegionDesc } = await import('../packages/dat-parser/src/file-types/RegionDesc.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const regionDesc = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    const fake = createFakeGl();
    a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats({ cell: cellDb, portal: portalDb as never, region: regionDesc });
    for (let bx = 0xa8; bx <= 0xaa; bx++) for (let by = 0xb3; by <= 0xb5; by++) a.loadBlock(((bx << 24) | (by << 16) | 0xffff) >>> 0, true);
  }, 300_000);

  /** The independent oracle: the plan the retail rules give for this frame, built from the world's public tables. */
  function oracle(f: FrameInput): { plan: DrawPlan; rows: Map<number, number> } {
    const w = a.world!;
    const lib = w.store;
    const fr = new Frustum();
    fr.setFromViewProj(f.view, f.proj);
    const cam = f.cameraPos, camX = cam[0], camY = cam[1], camZ = cam[2];
    const degMul = f.degMul;
    const od = (() => { const d = degradeLevelDerived(degMul).objectSortDistance; return d * d; })();
    const dd = f.degradeDistance ?? 50;
    const W = 2 * R + 1;
    const vbx = Math.floor(camX / 192), vby = Math.floor(camZ / 192);
    const grid: Array<DrawBlock | null> = new Array(W * W).fill(null);
    const cellsOf = new Map<number, DrawCell>(); // slot * 64 + c
    const blockOf = new Map<number, DrawBlock>();
    const partOf = new Map<number, DrawPart & { first: number }>();
    const rows = new Map<number, number>();
    const cytpt = (i: number): number => {
      if (w.flags[i] & PART_BUILDING) return Math.hypot(w.sx[i] - camX, w.sy[i] - camY, w.sz[i] - camZ);
      const ox = w.ox[i], oz = w.oz[i];
      const lcx = (Math.floor(ox / CELL_SIZE) + 0.5) * CELL_SIZE, lcz = (Math.floor(oz / CELL_SIZE) + 0.5) * CELL_SIZE;
      const cd = Math.hypot(lcx - camX, lcz - camZ);
      if (cd > MAX_CELL_2D_DEGRADE_DISTANCE) return cd;
      if ((ox - camX) ** 2 + (oz - camZ) ** 2 >= od) return Math.hypot(ox - camX, w.oy[i] - camY, oz - camZ);
      return Math.hypot(w.sx[i] - camX, w.sy[i] - camY, w.sz[i] - camZ);
    };
    const visit = (i: number): (DrawPart & { first: number }) | null => {
      if (partOf.has(i)) return partOf.get(i)!;
      let rec: (DrawPart & { first: number }) | null = null;
      if (fr.sphereVisible(w.cx[i], w.cy[i], w.cz[i], w.rad[i])) {
        const level = w.pickLevel(i, camX, camY, camZ, degMul, od, dd);
        const mi = w.meshOfPart(i, level);
        if (mi >= 0) {
          const mesh = lib.meshes[mi];
          const surfaces: number[] = [];
          for (let b = mesh.batchStart; b < mesh.batchEnd; b++) {
            const p = lib.batches.pipeline[b];
            surfaces.push(p === PIPE_MESH_OPAQUE ? SURFACE_IMMEDIATE : p === PIPE_MESH_CLIP ? SURFACE_CLIP : SURFACE_ALPHA);
          }
          rec = { id: i, sortKey: cytpt(i), surfaces, first: mesh.batchStart };
        }
      }
      partOf.set(i, rec as never);
      return rec;
    };
    const cellAt = (slot: number, c: number): DrawCell => {
      const key = slot * 64 + c;
      let cell = cellsOf.get(key);
      if (!cell) {
        cell = { inView: true, landId: -1, hasShadowObjects: true, building: null, parts: [] };
        cellsOf.set(key, cell);
        let blk = blockOf.get(slot);
        if (!blk) {
          blk = { inView: true, cells: new Array(64).fill(null) };
          blockOf.set(slot, blk);
          const k = w.blockKey[slot];
          grid[W * ((k >> 8) - vbx + R) + ((k & 0xff) - vby + R)] = blk;
        }
        (blk.cells as Array<DrawCell | null>)[c] = cell;
      }
      return cell;
    };
    for (let slot = 0; slot < w.blockCount; slot++) {
      if (w.blockKey[slot] < 0) continue;
      const bx0 = w.blockOrigins[slot * 3], bz0 = w.blockOrigins[slot * 3 + 2];
      const minY = w.blockMinY[slot], maxY = w.blockMaxY[slot], midY = (minY + maxY) / 2, halfH = (maxY - minY) / 2;
      if (!fr.sphereVisible(bx0 + 96, midY, bz0 + 96, Math.sqrt(2 * 96 * 96 + (halfH + 128) ** 2))) continue;
      const cellR = Math.sqrt(2 * 12 * 12 + (halfH + 128) ** 2);
      for (let c = 0; c < 64; c++) {
        const list = w.cellParts(slot, c);
        if (list.length === 0) continue;
        if (!fr.sphereVisible(bx0 + (c >> 3) * CELL_SIZE + 12, midY, bz0 + (c & 7) * CELL_SIZE + 12, cellR)) continue;
        for (const i of list) {
          const first = !partOf.has(i);
          const rec = visit(i);
          if (!rec) continue;
          rows.set(i, rec.first);
          if (w.flags[i] & PART_BUILDING) {
            if (!first) continue;
            // the owner cell: the cell of the object origin when the part's sphere reaches it, else the cell of the part's centre
            let gx = Math.floor(w.ox[i] / CELL_SIZE), gz = Math.floor(w.oz[i] / CELL_SIZE);
            const rx = gx * CELL_SIZE, rz = gz * CELL_SIZE, cx = w.cx[i], cz = w.cz[i];
            const dx = cx < rx ? rx - cx : cx > rx + CELL_SIZE ? cx - rx - CELL_SIZE : 0;
            const dz = cz < rz ? rz - cz : cz > rz + CELL_SIZE ? cz - rz - CELL_SIZE : 0;
            if (dx * dx + dz * dz > w.rad[i] * w.rad[i]) { gx = Math.floor(cx / CELL_SIZE); gz = Math.floor(cz / CELL_SIZE); }
            const os = w.slotOf(((gx >> 3) << 24 | (gz >> 3) << 16) >>> 0);
            const target = os >= 0 ? cellAt(os, (gx & 7) * 8 + (gz & 7)) : cellAt(slot, c);
            if (target.building === null) target.building = rec; else target.parts.push(rec);
          } else cellAt(slot, c).parts.push(rec);
        }
      }
    }
    const ls: Landscape = { width: W, viewerBlockX: R, viewerBlockY: R, viewerCellX: Math.floor(camX / CELL_SIZE) & 7, viewerCellY: Math.floor(camZ / CELL_SIZE) & 7, cellsPerSide: 8, blocks: grid };
    const plan = new DrawPlan();
    new RetailDrawPlanner().planOutdoor(ls, plan);
    return { plan, rows };
  }

  const POSES: Array<{ name: string; cam: [number, number, number]; yaw: number; degMul: number }> = [
    { name: 'park, north', cam: [PARK.x, 3, PARK.z], yaw: 0, degMul: 0 },
    { name: 'park, east', cam: [PARK.x, 3, PARK.z], yaw: Math.PI / 2, degMul: 0 },
    { name: 'park, south, deg_mul 1', cam: [PARK.x, 3, PARK.z], yaw: Math.PI, degMul: 1 },
    { name: 'park, west', cam: [PARK.x, 3, PARK.z], yaw: -Math.PI / 2, degMul: 0 },
    { name: 'high above the town, looking down the street', cam: [PARK.x - 60, 60, PARK.z + 120], yaw: 0.4, degMul: 0 },
  ];

  for (const pose of POSES) {
    it(`${pose.name}: the world's lists are the planner's sequence`, () => {
      const w = a.world!;
      const f = frameFor(pose.cam, pose.yaw, pose.degMul);
      w.cull(f);
      const { plan, rows } = oracle(f);
      const lib = w.store;
      const rec = (list: Int32Array, i: number): string => `${list[i * REC_INTS + 2]}:${list[i * REC_INTS + 4]}:${list[i * REC_INTS + 5]}`;
      const entry = (e: number): string => {
        const part = plan.ids[e], row = rows.get(part)! + plan.surfaces[e];
        return `${part}:${lib.batches.first[row]}:${lib.batches.count[row]}`;
      };
      // the alpha pass: every flush's alpha entries, in order
      const wantAlpha: string[] = [];
      const wantSeg: Array<{ imm: string[]; clip: string[] }> = [{ imm: [], clip: [] }];
      let e = 0;
      for (let f2 = 0; f2 <= plan.flushCount; f2++) {
        const end = f2 < plan.flushCount ? plan.flushStart[f2] : plan.count;
        for (; e < end; e++) if (plan.kinds[e] === ENTRY_IMMEDIATE) wantSeg[f2].imm.push(entry(e));
        if (f2 === plan.flushCount) break;
        const clip: string[] = [];
        for (let k = plan.flushStart[f2]; k < plan.flushEnd[f2]; k++) { if (plan.kinds[k] === ENTRY_CLIP) clip.push(entry(k)); else if (plan.kinds[k] === ENTRY_ALPHA) wantAlpha.push(entry(k)); }
        wantSeg[f2].clip = clip;
        wantSeg.push({ imm: [], clip: [] });
        e = plan.flushEnd[f2];
      }
      const gotAlpha: string[] = [];
      for (let i = 0; i < w.alphaCount; i++) gotAlpha.push(rec(w.alphaList, i));
      expect(gotAlpha).toEqual(wantAlpha);
      // the opaque pass: terrain, then the punch marks and erases, first, then per segment its immediates (as a multiset) and its clip entries (in order)
      let at = 0;
      while (at < w.opaqueCount && (w.opaqueList[at * REC_INTS] === PIPE_LAND || w.opaqueList[at * REC_INTS] === PIPE_PUNCH_MARK || w.opaqueList[at * REC_INTS] === PIPE_PUNCH)) at++;
      for (const seg of wantSeg) {
        const got = [];
        for (let k = 0; k < seg.imm.length; k++) got.push(rec(w.opaqueList, at++));
        expect(got.sort()).toEqual([...seg.imm].sort());
        const gotClip = [];
        for (let k = 0; k < seg.clip.length; k++) gotClip.push(rec(w.opaqueList, at++));
        expect(gotClip).toEqual(seg.clip);
      }
      expect(at).toBe(w.opaqueCount);
      const s = w.listStats;
      expect(s.flushes).toBe(plan.flushCount);
      expect(s.dropped).toBe(plan.droppedCount);
      // eslint-disable-next-line no-console
      console.log(`[order census] ${pose.name}: parts ${w.stats.partsDrawn}, immediate ${s.immediate}, clip ${s.clip}, alpha ${s.alpha}, flushes ${s.flushes} (building ${s.buildingFlushes}, threshold ${s.thresholdFlushes}, frame end ${s.frameEndFlushes}), dropped ${s.dropped}`);
    });
  }

  it('the scene is not trivial: Holtburg draws parts, buildings flush, and the plan has clip or alpha entries', () => {
    const w = a.world!;
    w.cull(frameFor([PARK.x, 3, PARK.z], 0, 0));
    expect(w.stats.partsDrawn).toBeGreaterThan(20);
    expect(w.listStats.buildingFlushes + w.listStats.frameEndFlushes).toBeGreaterThan(0);
    expect(w.listStats.clip + w.listStats.alpha).toBeGreaterThan(0);
  });
});
