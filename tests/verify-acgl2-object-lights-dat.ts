/**
 * acgl2 per-object lights (A3.4) GOLDEN, over the real Holtburg buildings and outdoors (real dats).
 *
 * The expectations are in `tests/fixtures/acgl2-object-lights-golden.json`. They are the output of `tests/_harness/acgl2ObjectLightRef.ts`, which implements retail's
 * `Render::minimize_object_lighting @ 0054d480` literally (per part, the drawing-BSP root sphere, dynamic lights first, `d^2 - (falloff + r)^2 < 0.0002`, 8 in total)
 * over the lights the dat itself places in the buildings of landblock 0xA9B4. The test first checks the committed table against a fresh run of the reference (so the
 * table cannot drift from the rule), then drives the real `Acgl2` (real dats, real cell loading, real server objects) and compares, for every part of every object,
 * the lights in the light set the part is drawn with. Regenerate the table with `ACGL2_WRITE_GOLDEN=1`.
 *
 * Scenes: a creature (human Setup 0x02000001) standing at 14 places in the buildings - below each pooled light and at room corners - and one far from any light;
 * a torch-bearer (a server object whose Setup carries a light, LightingOn and not Static: a DYNAMIC light of a Setup placed in a cell); and the same creature
 * OUTDOORS, where retail's landscape draw runs under `useSunlightSet(1)` and the sun is the only light.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Acgl2, DYNAMIC_LIGHT_BUDGET, RECOMMENDED_DYNAMIC_PARTS, PART_CELL_MESH, REC_INTS, REC_PART, REC_PIPELINE, PIPE_CELL, PIPE_CELL_CLIP, type Acgl2Dats, type CellFrameInput, type FrameInput } from '../packages/acgl2/src/index.js';
import { LIGHTS_OFFSET, LIGHT_BYTES, LIGHT_SETS_OFFSET, LIGHT_SET_BYTES, LIGHT_SET_OBJECT_BASE, LIGHT_SET_SIZE } from '../packages/acgl2/src/gl/Lights.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { EnvCell } from '../packages/dat-parser/src/file-types/EnvCell.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { GfxObjDegradeInfo } from '../packages/dat-parser/src/file-types/GfxObjDegradeInfo.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { partSpheres, pickForPart, rotateQ, sortedPool, type RefLight, type V3 } from './_harness/acgl2ObjectLightRef.js';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const GOLDEN_PATH = resolve(__dirname, 'fixtures', 'acgl2-object-lights-golden.json');
vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const LB = 0xa9b4, LBX = 0xa9 * 192, LBZ = 0xb4 * 192;
/** One cell of each of four connected buildings of the landblock (the inn is the 25-cell one holding 0xa9b40151); the whole connected groups are the pool. */
const BUILDING_SEEDS = [0xa9b40100, 0xa9b4011f, 0xa9b40127, 0xa9b40151];
const PLAYER_CELL = 0xa9b40151;
const HUMAN = 0x02000001;
const MAX_STATIC = 40, MAX_DYNAMIC = 7; // degMul 0: Render::SetDegradeLevelInternal @ 0054c3c0
const LIGHTING_ON = 0x800;

interface GoldenPart { partIndex: number; centre: V3; radius: number; dyn: number[]; stat: number[] }
interface GoldenObject { name: string; setupId: number; cell: number; pos: V3; yaw: number; torch: boolean; parts: GoldenPart[] }
interface Golden {
  cells: number[];
  player: V3;
  /** The pooled static lights, nearest the player first (retail `sorted_static_lights`). */
  statics: RefLight[];
  /** The dynamic lights nearest the player first: the viewer light, then (torch scenes only) the torch-bearer's. */
  viewer: RefLight;
  torch: { setupId: number; cell: number; pos: V3; light: RefLight };
  objects: GoldenObject[];
}

const r6 = (v: number): number => Math.round(v * 1e6) / 1e6;
const round3 = (v: V3): V3 => [r6(v[0]), r6(v[1]), r6(v[2])];
const lightR = (l: RefLight): RefLight => ({ pos: round3(l.pos), rgb: round3(l.rgb), intensity: r6(l.intensity), falloff: r6(l.falloff) });
const entryOf = (pos: V3, yaw: number): Float64Array => {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return Float64Array.from([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, pos[0], pos[1], pos[2], 1]);
};
const renderOf = (ac: { x: number; y: number; z: number }): V3 => [ac.x + LBX, ac.z, ac.y + LBZ];

describe.skipIf(!HAS_DATS)('acgl2 object lights: golden over the Holtburg buildings and outdoors (real dats)', () => {
  let portal: ReturnType<typeof openDat>;
  let cellDb: ReturnType<typeof openDat>;
  let golden: Golden;
  let built: Golden;
  const setups = new Map<number, SetupModel | null>();
  const gfx = new Map<number, GfxObj | null>();
  const setupOf = (id: number): SetupModel | null => { if (!setups.has(id)) { const d = portal.getFileData(id); setups.set(id, d ? new SetupModel(new DatReader(d)) : null); } return setups.get(id)!; };
  const loadGfx = (id: number): GfxObj | null => { const d = portal.getFileData(id); return d ? new GfxObj(new DatReader(d)) : null; };
  /** The GfxObj a part is DRAWN with at close range: degrade level 0 of its DIDDegrade (retail draws the picked level's CGfxObj, whose drawing_sphere is the one tested), else itself. */
  const gfxOf = (id: number): GfxObj | null => {
    if (!gfx.has(id)) {
      const own = loadGfx(id);
      let drawn = own;
      if (own && own.didDegrade) {
        const dd = portal.getFileData(own.didDegrade);
        const info = dd ? GfxObjDegradeInfo.read(new DatReader(dd)) : null;
        const l0 = info?.degrades[0]?.gfxObjId;
        if (l0 && l0 !== 0xffffffff) drawn = loadGfx(l0) ?? own;
      }
      gfx.set(id, drawn);
    }
    return gfx.get(id)!;
  };

  /** The reference scene, from the dats alone. */
  function buildReference(): Golden {
    const cells = new Map<number, EnvCell>();
    for (let lo = 0x100; lo < 0x400; lo++) { const id = ((LB << 16) | lo) >>> 0; const d = cellDb.getFileData(id); if (d) cells.set(id, new EnvCell(new DatReader(d))); }
    const pool = new Set<number>();
    for (const seed of BUILDING_SEEDS) {
      const st = [seed]; pool.add(seed);
      while (st.length) for (const p of cells.get(st.pop()!)!.cellPortals) { const o = ((LB << 16) | (p.otherCellId & 0xffff)) >>> 0; if (p.otherCellId !== 0xffff && cells.has(o) && !pool.has(o)) { pool.add(o); st.push(o); } }
    }
    const ids = [...pool].sort((a, b) => a - b);
    const all: RefLight[] = [];
    const owner = new Map<RefLight, number>();
    const lamps: Array<{ setupId: number; cell: number; pos: V3 }> = [];
    for (const id of ids) {
      for (const s of cells.get(id)!.staticObjects) {
        if ((s.id >>> 24) !== 2) continue;
        const setup = setupOf(s.id);
        if (!setup || setup.lights.size === 0) continue;
        for (const l of setup.lights.values()) {
          const o = l.viewerSpaceLocation.origin;
          const r = rotateQ(s.frame.orientation, [o.x, o.y, o.z]);
          const ac = { x: s.frame.origin.x + r[0], y: s.frame.origin.y + r[1], z: s.frame.origin.z + r[2] };
          const light: RefLight = { pos: renderOf(ac), rgb: [((l.color >> 16) & 0xff) / 255, ((l.color >> 8) & 0xff) / 255, (l.color & 0xff) / 255], intensity: l.intensity, falloff: l.falloff };
          all.push(light); owner.set(light, id);
          lamps.push({ setupId: s.id, cell: id, pos: renderOf(s.frame.origin) });
        }
      }
    }
    const pc = cells.get(PLAYER_CELL)!.position.origin;
    const player: V3 = [pc.x + LBX, pc.z + 1, pc.y + LBZ];
    const statics = sortedPool(all, player, MAX_STATIC);
    const viewer: RefLight = { pos: [player[0], player[1] + 2, player[2]], rgb: [1, 1, 1], intensity: 2.25, falloff: 10 };
    // The torch-bearer: the first lamp's own Setup, standing 3 m from the player in the player's cell, as a dynamic (not Static) object.
    const lamp0 = lamps[0];
    const torchSetup = setupOf(lamp0.setupId)!;
    const tl = [...torchSetup.lights.values()][0];
    const torchPos: V3 = [player[0] + 3, player[1] - 1, player[2]];
    const to = tl.viewerSpaceLocation.origin;
    const torchLight: RefLight = {
      pos: [torchPos[0] + to.x, torchPos[1] + to.z, torchPos[2] + to.y], rgb: [((tl.color >> 16) & 0xff) / 255, ((tl.color >> 8) & 0xff) / 255, (tl.color & 0xff) / 255], intensity: tl.intensity, falloff: tl.falloff,
    };
    const objects: GoldenObject[] = [];
    const human = setupOf(HUMAN)!;
    const place = (name: string, cell: number, pos: V3, yaw: number, torch: boolean): void => {
      const dyn = torch ? sortedPool([viewer, torchLight], player, MAX_DYNAMIC) : [viewer];
      const spheres = partSpheres(human, gfxOf, pos, yaw);
      objects.push({
        name, setupId: HUMAN, cell, pos, yaw, torch,
        parts: spheres.map((s) => { const p = pickForPart(dyn, statics, s.centre, s.radius); return { partIndex: s.partIndex, centre: round3(s.centre), radius: r6(s.radius), dyn: p.dyn, stat: p.stat }; }),
      });
    };
    let k = 0;
    for (const l of statics) { const cell = owner.get(l)!; place(`under light ${k}`, cell, [l.pos[0] + 0.6, l.pos[1] - 1.4, l.pos[2] + 0.3], 0.5 * k, false); k++; }
    for (const id of [0xa9b40151, 0xa9b40152, 0xa9b40153, 0xa9b40160, 0xa9b40100, 0xa9b40127].filter((c) => cells.has(c))) {
      const o = cells.get(id)!.position.origin;
      place(`corner of ${id.toString(16)}`, id, [o.x + LBX + 0.4, o.z + 0.1, o.y + LBZ + 0.4], 1.2, false);
    }
    place('beside the torch-bearer', PLAYER_CELL, [torchPos[0] + 0.8, torchPos[1], torchPos[2]], 0, true);
    return {
      cells: ids, player, statics: statics.map(lightR), viewer: lightR(viewer),
      torch: { setupId: lamp0.setupId, cell: PLAYER_CELL, pos: round3(torchPos), light: lightR(torchLight) },
      objects,
    };
  }

  beforeAll(() => {
    portal = openDat(DAT_PATHS.portal);
    cellDb = openDat(DAT_PATHS.cell);
    built = buildReference();
    if (process.env.ACGL2_WRITE_GOLDEN === '1') writeFileSync(GOLDEN_PATH, JSON.stringify(built).replace(/\},\{"name"/g, '},\n{"name"') + '\n');
    golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as Golden;
  });

  it('the committed table is what the retail rule gives over this dat (the table cannot drift from the reference)', () => {
    const norm = (g: Golden): unknown => JSON.parse(JSON.stringify(g, (_k, v) => (typeof v === 'number' ? r6(v) : v)));
    expect(norm(built)).toEqual(norm(golden));
  });

  it('the scenes are not trivial: lights are pooled, parts differ, and the 8-light cap, the reach test and the dynamic-first order each decide something', () => {
    expect(golden.statics.length).toBeGreaterThanOrEqual(10);
    const counts = golden.objects.flatMap((o) => o.parts.map((p) => p.dyn.length + p.stat.length));
    expect(Math.max(...counts)).toBeGreaterThanOrEqual(3);
    expect(counts.some((c) => c === 0)).toBe(true);
    const lit = golden.objects.filter((o) => o.parts.some((p) => p.stat.length > 0));
    expect(lit.length).toBeGreaterThanOrEqual(8);
    const sets = new Set(golden.objects.flatMap((o) => o.parts.map((p) => `${p.dyn}|${p.stat}`)));
    expect(sets.size).toBeGreaterThanOrEqual(6);
    expect(golden.objects.some((o) => o.torch && o.parts.some((p) => p.dyn.length === 2))).toBe(true);
  });

  describe('through the real Acgl2', () => {
    let a: Acgl2;
    const rig = { frameNo: 0 };

    function lookAtFrame(cam: V3, target: V3): FrameInput {
      const f = [target[0] - cam[0], target[1] - cam[1], target[2] - cam[2]];
      const fl = Math.hypot(f[0], f[1], f[2]) || 1; f[0] /= fl; f[1] /= fl; f[2] /= fl;
      let up: V3 = [0, 1, 0]; if (Math.abs(f[1]) > 0.99) up = [0, 0, 1];
      const s = [f[1] * up[2] - f[2] * up[1], f[2] * up[0] - f[0] * up[2], f[0] * up[1] - f[1] * up[0]];
      const sl = Math.hypot(s[0], s[1], s[2]); s[0] /= sl; s[1] /= sl; s[2] /= sl;
      const u = [s[1] * f[2] - s[2] * f[1], s[2] * f[0] - s[0] * f[2], s[0] * f[1] - s[1] * f[0]];
      const V = [s[0], u[0], -f[0], 0, s[1], u[1], -f[1], 0, s[2], u[2], -f[2], 0, -(s[0] * cam[0] + s[1] * cam[1] + s[2] * cam[2]), -(u[0] * cam[0] + u[1] * cam[1] + u[2] * cam[2]), f[0] * cam[0] + f[1] * cam[1] + f[2] * cam[2], 1];
      const view = new Float64Array(V); view[0] = -view[0]; view[4] = -view[4]; view[8] = -view[8]; view[12] = -view[12]; // the host's mirror: diag(-1, 1, 1, 1) * V
      const ff = 1 / Math.tan(Math.PI / 4), near = 0.1, far = 2000;
      const proj = new Float32Array([ff, 0, 0, 0, 0, ff, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
      return {
        view, proj, cameraPos: new Float64Array(cam),
        env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 0.7, fog: null },
        degMul: 0, outputSrgb: true, frameNo: ++rig.frameNo,
      } as FrameInput;
    }

    const Ids = class { ids: Uint32Array; count: number; constructor(v: number[]) { this.ids = Uint32Array.from(v); this.count = v.length; } has(id: number): boolean { return this.ids.includes(id); } };
    const cellFrame = (mode: number, landscape: boolean, drawn: number[], pool: number[]): CellFrameInput => ({
      mode, frameNo: rig.frameNo + 1, landscape, drawn: new Ids(drawn), rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, openGate: { ids: new Uint32Array(0), count: 0 }, pool: new Ids(pool),
    } as unknown as CellFrameInput);

    beforeAll(() => {
      const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
      const fake = createFakeGl();
      a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
      expect(a.finishPrograms()).toBeNull();
      a.attachDats({ cell: cellDb, portal, region } as unknown as Acgl2Dats);
      for (const id of golden.cells) expect(a.loadCell(id), `cell ${id.toString(16)}`).toBe(true);
    });

    /** The world position of the lights in the set a part row is drawn with, split by dynamic / static, as the shader will read them. */
    function setLights(row: number, cam: V3): { set: number; dyn: V3[]; stat: V3[]; all: number } {
      const ch = a.parts!.tex.shadow[row * 16 + 13];
      const set = ch >= LIGHT_SET_OBJECT_BASE - 1 ? ch - LIGHT_SET_OBJECT_BASE : ch;
      const dyn: V3[] = [], stat: V3[] = [];
      if (set < 0) return { set, dyn, stat, all: 0 };
      const t = a.lightTable;
      const f32 = new Float32Array(t.bytes.buffer, t.bytes.byteOffset, t.bytes.byteLength >> 2);
      const i32 = new Int32Array(t.bytes.buffer, t.bytes.byteOffset, t.bytes.byteLength >> 2);
      const base = (LIGHT_SETS_OFFSET + set * LIGHT_SET_BYTES) >> 2;
      let all = 0;
      for (let k = 0; k < LIGHT_SET_SIZE; k++) {
        const li = i32[base + k];
        if (li < 0) continue;
        const o = (LIGHTS_OFFSET + li * LIGHT_BYTES) >> 2;
        const p: V3 = [f32[o] + cam[0], f32[o + 1] + cam[1], f32[o + 2] + cam[2]];
        (f32[o + 7] === 1 ? stat : dyn).push(p);
        all++;
      }
      return { set, dyn, stat, all };
    }
    /** The lights of a light SET (by index) in world positions, as `setLights` decodes a part's. */
    function lightsOfSet(set: number, cam: V3): { dyn: V3[]; stat: V3[] } {
      const dyn: V3[] = [], stat: V3[] = [];
      if (set < 0) return { dyn, stat };
      const t = a.lightTable;
      const f32 = new Float32Array(t.bytes.buffer, t.bytes.byteOffset, t.bytes.byteLength >> 2);
      const i32 = new Int32Array(t.bytes.buffer, t.bytes.byteOffset, t.bytes.byteLength >> 2);
      const base = (LIGHT_SETS_OFFSET + set * LIGHT_SET_BYTES) >> 2;
      for (let k = 0; k < LIGHT_SET_SIZE; k++) {
        const li = i32[base + k];
        if (li < 0) continue;
        const o = (LIGHTS_OFFSET + li * LIGHT_BYTES) >> 2;
        (f32[o + 7] === 1 ? stat : dyn).push([f32[o] + cam[0], f32[o + 1] + cam[1], f32[o + 2] + cam[2]]);
      }
      return { dyn, stat };
    }
    const near = (p: V3, l: RefLight): boolean => Math.hypot(p[0] - l.pos[0], p[1] - l.pos[1], p[2] - l.pos[2]) < 0.02;

    it('every part of every object is drawn with exactly the lights retail picks for it (golden), and the pool is the dat\'s nearest lights', () => {
      const so = a.serverObjects!;
      const cam = golden.player;
      const poolIds = golden.cells;
      let torchH = -1;
      const live: number[] = [];
      let cellMeshChecked = 0;
      for (const o of golden.objects) {
        const h = so.create({ setupId: o.setupId, physicsState: 0 } as never);
        expect(h, o.name).toBeGreaterThanOrEqual(0);
        live.push(h);
        expect(so.setPose(h, entryOf(o.pos, o.yaw), null, [o.cell], 1)).toBe(true);
        if (o.torch && torchH < 0) {
          torchH = so.create({ setupId: golden.torch.setupId, physicsState: LIGHTING_ON } as never);
          expect(torchH).toBeGreaterThanOrEqual(0);
          live.push(torchH);
          expect(so.setPose(torchH, entryOf(golden.torch.pos, 0), null, [golden.torch.cell], 1)).toBe(true);
        }
        a.setCellFrame(cellFrame(1, false, [o.cell], poolIds));
        a.setViewerLight(true, golden.viewer.pos[0], golden.viewer.pos[1], golden.viewer.pos[2], 1, 1, 1, 2.25, 10);
        const target: V3 = o.pos.map((v, i) => v + (i === 1 ? 1 : 0)) as V3;
        const from: V3 = [cam[0], cam[1], cam[2]];
        a.beginFrame(lookAtFrame(from, target));
        const rec = so.recOf(h)!;
        const rows = { first: 0, count: 0 };
        expect(a.world!.dyn!.rowsOf(h, rows)).toBe(true);
        const drawnRows = new Set<number>();
        for (let i = 0; i < a.world!.opaqueCount; i++) drawnRows.add(a.world!.opaqueList[i * REC_INTS + REC_PART]);
        let checked = 0;
        for (let k = 0; k < rec.parts.length; k++) {
          const row = rows.first + k;
          if (!drawnRows.has(row)) continue; // outside the view of this look-at: not drawn, no set assigned
          const g = o.parts.find((p) => p.partIndex === rec.parts[k].index);
          expect(g, `${o.name}: part ${rec.parts[k].index} in the golden`).toBeTruthy();
          const got = setLights(row, cam);
          const dynWant = g!.dyn.map((i) => (o.torch ? [golden.viewer, golden.torch.light] : [golden.viewer])[i]);
          const statWant = g!.stat.map((i) => golden.statics[i]);
          expect(got.dyn.length, `${o.name} part ${g!.partIndex} dynamic count`).toBe(dynWant.length);
          expect(got.stat.length, `${o.name} part ${g!.partIndex} static count`).toBe(statWant.length);
          for (const w of dynWant) expect(got.dyn.some((p) => near(p, w)), `${o.name} part ${g!.partIndex} dynamic light at ${w.pos}`).toBe(true);
          for (const w of statWant) expect(got.stat.some((p) => near(p, w)), `${o.name} part ${g!.partIndex} static light at ${w.pos}`).toBe(true);
          checked++;
        }
        expect(checked, `${o.name}: parts compared`).toBeGreaterThan(3);
        // The cell's own geometry (retail Render::minimize_envcell_lighting @ 0054c170 takes every dynamic light with no test; here the ones that reach its box), and no static light in its set (those are baked).
        const meshRow = a.world!.cellOwnedParts(o.cell).find((i) => (a.world!.flags[i] & PART_CELL_MESH) !== 0)!;
        // Owner decision 2026-12-15 (Drift halls): the geometry takes the dynamic lights that REACH its box (range 1.5 x falloff, the shader's cutoff), not every one; the test
        // measures that from the cell's own box and the light table of the golden, not from the code under test's pick.
        const dynAll = o.torch ? [golden.viewer, golden.torch.light] : [golden.viewer];
        const kCell = (() => { for (let k = 0; k < a.world!.drawnCellCount; k++) if (a.world!.drawnCellKey(k) === (o.cell | 0)) return k; return -1; })();
        const bx = new Float64Array(6);
        const hasBox = kCell >= 0 && a.world!.drawnCellBox(kCell, bx);
        const reachesBox = (l: RefLight): boolean => {
          const d = [0, 1, 2].map((ax) => (l.pos[ax] < bx[ax] ? bx[ax] - l.pos[ax] : l.pos[ax] > bx[ax + 3] ? l.pos[ax] - bx[ax + 3] : 0));
          return Math.hypot(d[0], d[1], d[2]) < l.falloff * 1.5;
        };
        const wantDyn = hasBox ? dynAll.filter(reachesBox) : dynAll;
        const cellSet = setLights(meshRow, cam);
        if (drawnRows.has(meshRow)) { // a cell whose geometry is outside this look-at's view is not walked, so it keeps no set this frame
        expect(cellSet.stat.length, `${o.name}: the cell geometry's set holds no static light`).toBe(0);
        expect(cellSet.dyn.length, `${o.name}: the cell geometry takes the dynamic lights that reach its box`).toBe(wantDyn.length);
        for (const w of wantDyn) expect(cellSet.dyn.some((p) => near(p, w)), `${o.name}: cell geometry light at ${w.pos}`).toBe(true);
        cellMeshChecked++;
        }
        for (const h2 of live.splice(0)) { so.remove(h2); }
        torchH = -1;
      }
      expect(cellMeshChecked, 'the cell geometry was checked for most objects').toBeGreaterThanOrEqual(10);
    });

    /** `n` torch-bearers (one dynamic light each) in the torch's cell, 4 m apart along x, created (so offered) nearest the player first; the first frame of a cell frame over the golden pool. */
    function bearersFrame(n: number, viewerOn: boolean, retailCap = false): { owners: V3[]; hs: number[]; cam: V3 } {
      const cam: V3 = [golden.player[0], golden.player[1], golden.player[2]];
      const spots: V3[] = [];
      for (let k = 0; k < n; k++) spots.push([golden.torch.pos[0] + 4 * k, golden.torch.pos[1], golden.torch.pos[2]]);
      spots.sort((p, q) => Math.hypot(p[0] - cam[0], p[1] - cam[1], p[2] - cam[2]) - Math.hypot(q[0] - cam[0], q[1] - cam[1], q[2] - cam[2])); // nearest the player offered first
      return bearersAt(spots, cam, cam, viewerOn, retailCap);
    }

    /** Torch-bearers at `spots` (offered in that order), the camera at `eye`, ranking from the player when the viewer light is on (its anchor, 2 m below it). */
    function bearersAt(spots: V3[], eye: V3, lookFrom: V3, viewerOn: boolean, retailCap = false): { owners: V3[]; hs: number[]; cam: V3 } {
      const so = a.serverObjects!;
      const owners: V3[] = [], hs: number[] = [];
      for (const pos of spots) {
        const h = so.create({ setupId: golden.torch.setupId, physicsState: LIGHTING_ON } as never);
        expect(h).toBeGreaterThanOrEqual(0);
        expect(so.setPose(h, entryOf(pos, 0), null, [golden.torch.cell], 1)).toBe(true);
        owners.push(pos); hs.push(h);
      }
      void lookFrom;
      a.setCellFrame(cellFrame(1, false, [golden.torch.cell], golden.cells));
      a.setViewerLight(viewerOn, golden.viewer.pos[0], golden.viewer.pos[1], golden.viewer.pos[2], 1, 1, 1, 2.25, 10);
      // `retailCap`: the 1999 light rule keeps retail's own dynamic cap (7 at deg_mul 0); the default rule keeps DYNAMIC_LIGHT_BUDGET.
      a.beginFrame({ ...lookAtFrame(eye, [golden.torch.pos[0], golden.torch.pos[1] + 1, golden.torch.pos[2]]), ...(retailCap ? { ac1999LightCaps: true } : {}) });
      return { owners, hs, cam: eye };
    }

    it('the SHARED cell-geometry set (the fallback for a cell with no box) takes every dynamic light with no reach test, as retail\'s Render::minimize_envcell_lighting @ 0054c170 does: the viewer light and two bearers\' lights, no static light', () => {
      const so = a.serverObjects!;
      const { owners, hs, cam } = bearersFrame(2, true);
      try {
        expect(a.objectLightStats.dynamicLights).toBe(3);
        const { dyn, stat } = lightsOfSet(a.world!.cellMeshLightSet, cam);
        expect(stat.length).toBe(0);
        expect(dyn.length, 'viewer + both bearers').toBe(3);
        expect(dyn.some((p) => near(p, golden.viewer))).toBe(true);
        for (let k = 0; k < 2; k++) {
          const want = owners[k];
          expect(dyn.filter((p) => Math.hypot(p[0] - want[0], p[1] - want[1], p[2] - want[2]) < 2).length, `bearer ${k}`).toBe(1);
        }
      } finally { for (const h of hs) so.remove(h); }
    });

    it('under the 1999 light rule the dynamic list keeps the NEAREST max_dynamic_lights (7 at deg_mul 0, Render::insert_light @ 0054d1b0): the viewer light and the 6 nearest of 9 bearers created nearest-first', () => {
      const so = a.serverObjects!;
      const { owners, hs, cam } = bearersFrame(9, true, true);
      try {
        expect(a.objectLightStats.objectDynamic, 'all 9 offered').toBe(9);
        expect(a.objectLightStats.dynamicLights, 'kept').toBe(7);
        const { dyn } = lightsOfSet(a.world!.cellMeshLightSet, cam);
        expect(dyn.length).toBe(7);
        expect(dyn.some((p) => near(p, golden.viewer)), 'the viewer light is nearest the player').toBe(true);
        const ownerOf = (p: V3): number => { let best = 0, bd = Infinity; owners.forEach((o, i) => { const d = Math.hypot(p[0] - o[0], p[1] - o[1], p[2] - o[2]); if (d < bd) { bd = d; best = i; } }); return best; };
        const bearerLights = dyn.filter((p) => !near(p, golden.viewer));
        const kept = bearerLights.map(ownerOf).sort((x, y) => x - y);
        const byDist = owners.map((o, i) => ({ i, d: Math.hypot(o[0] - cam[0], o[1] - cam[1], o[2] - cam[2]) })).sort((x, y) => x.d - y.d).slice(0, 6).map((x) => x.i).sort((x, y) => x - y);
        expect(kept).toEqual(byDist);
      } finally { for (const h of hs) so.remove(h); }
    });

    it('the dynamic list keeps DYNAMIC_LIGHT_BUDGET lights (owner decision 2026-12-15): 9 bearers and the viewer light are all kept, and of 60 bearers the viewer light and the 47 nearest', () => {
      const so = a.serverObjects!;
      const nine = bearersFrame(9, true);
      try {
        expect(a.objectLightStats.dynamicLights, 'retail kept 7 of these 10').toBe(10);
      } finally { for (const h of nine.hs) so.remove(h); }
      const { owners, hs, cam } = bearersFrame(60, true);
      try {
        expect(a.objectLightStats.objectDynamic, 'all 60 offered').toBe(60);
        expect(a.objectLightStats.dynamicLights, 'kept').toBe(DYNAMIC_LIGHT_BUDGET);
        const { dyn } = lightsOfSet(a.world!.cellMeshLightSet, cam);
        expect(dyn.length, 'the shared set holds the first 8 of the list').toBe(8);
        expect(dyn.some((p) => near(p, golden.viewer)), 'the viewer light is nearest the player').toBe(true);
        void owners;
      } finally { for (const h of hs) so.remove(h); }
    });

    it('the dynamic list is ranked from the PLAYER (Render::insert_light @ 0054d1b0 uses player_pos), not the eye: with the camera 12 m behind and 9 bearers, the kept ones are the nearest the player', () => {
      const so = a.serverObjects!;
      const P: V3 = [golden.viewer.pos[0], golden.viewer.pos[1] - 2, golden.viewer.pos[2]];
      const eye: V3 = [P[0] - 12, P[1], P[2]];
      const spots: V3[] = [];
      for (let k = 0; k < 3; k++) spots.push([P[0] + 3 + k, P[1], P[2]]);   // player 3..5, eye 15..17
      for (let k = 0; k < 6; k++) spots.push([P[0] - 6 - k, P[1], P[2]]);   // player 6..11, eye 6..1
      const { owners, hs } = bearersAt(spots, eye, eye, true, true); // the 1999 rule: retail's cap of 7 (the ranking rule is the same under the budget)
      try {
        expect(a.objectLightStats.dynamicLights).toBe(7);
        const { dyn } = lightsOfSet(a.world!.cellMeshLightSet, eye);
        const ownerOf = (p: V3): number => { let best = 0, bd = Infinity; owners.forEach((o, i) => { const d = Math.hypot(p[0] - o[0], p[1] - o[1], p[2] - o[2]); if (d < bd) { bd = d; best = i; } }); return best; };
        const kept = dyn.filter((p) => !near(p, golden.viewer)).map(ownerOf).sort((x, y) => x - y);
        const byPlayer = owners.map((o, i) => ({ i, d: Math.hypot(o[0] - P[0], o[1] - P[1], o[2] - P[2]) })).sort((x, y) => x.d - y.d).slice(0, 6).map((x) => x.i).sort((x, y) => x - y);
        const byEye = owners.map((o, i) => ({ i, d: Math.hypot(o[0] - eye[0], o[1] - eye[1], o[2] - eye[2]) })).sort((x, y) => x.d - y.d).slice(0, 6).map((x) => x.i).sort((x, y) => x - y);
        expect(byPlayer).not.toEqual(byEye); // the scene discriminates
        expect(kept).toEqual(byPlayer);
      } finally { for (const h of hs) so.remove(h); }
    });

    it('outdoors the same creature is drawn by the mesh program with NO light set (retail: the landscape draw runs under useSunlightSet(1), the sun is the only light), whatever the pool holds', () => {
      const so = a.serverObjects!;
      const o = golden.objects[0];
      const pos: V3 = [o.pos[0] + 30, o.pos[1], o.pos[2] + 30];
      const h = so.create({ setupId: HUMAN, physicsState: 0 } as never);
      expect(so.setPose(h, entryOf(pos, 0), null, null, 0)).toBe(true); // no env cell: the 24 m grid
      a.setCellFrame(cellFrame(0, true, [], golden.cells)); // outdoors, the buildings' cells in the pool (the pool is not empty)
      a.setViewerLight(false, 0, 0, 0, 1, 1, 1, 2.25, 10);
      const cam: V3 = [pos[0] - 6, pos[1] + 1.5, pos[2] - 6];
      a.beginFrame(lookAtFrame(cam, [pos[0], pos[1] + 1, pos[2]]));
      expect(a.staticLights.count).toBeGreaterThan(0);
      const rows = { first: 0, count: 0 };
      a.world!.dyn!.rowsOf(h, rows);
      const pipeOf = new Map<number, number>();
      for (let i = 0; i < a.world!.opaqueCount; i++) pipeOf.set(a.world!.opaqueList[i * REC_INTS + REC_PART], a.world!.opaqueList[i * REC_INTS + REC_PIPELINE]);
      let drawn = 0;
      for (let k = 0; k < so.recOf(h)!.parts.length; k++) {
        const row = rows.first + k;
        if (!pipeOf.has(row)) continue;
        drawn++;
        expect(pipeOf.get(row), 'a landscape part never takes the cell program').not.toBe(PIPE_CELL);
        expect(pipeOf.get(row)).not.toBe(PIPE_CELL_CLIP);
        expect(a.parts!.tex.shadow[row * 16 + 13], 'no light set').toBe(-1);
      }
      expect(drawn).toBeGreaterThan(3);
      so.remove(h);
    });
  });
});
