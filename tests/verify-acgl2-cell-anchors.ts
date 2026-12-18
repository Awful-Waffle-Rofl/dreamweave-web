/**
 * C3-cl: an env cell builds no three mesh, material, light or furniture pool; what it keeps for three is the group of the script anchors of its statics
 * (EnvCellRenderer.createCellAnchors), at their exact DAT frames in the world frame, so the script player's emitters ride them (each is a record of StaticAnchorRecords, C13c).
 *
 *  - Stubbed: which stabs get an anchor (a Setup with a DefaultScript only), where it sits, what is tagged on it, the group's `cellId`, the null on a cell that
 *    does not load, and that `make` runs for each anchor made (and a null `make` makes none).
 *  - On the real dats (needs DAT files): the anchors of every cell of Holtburg's interiors (0xA9B4), the dungeon 0x5950 and 0x01F6 equal the world frames the OLD
 *    three build gave the same cells (tests/_harness/cellAnchorsGolden.json, captured from origin/acgl2 + #637 + #640 + #638 before this change: each tagged node's
 *    matrixWorld through the cell group), and every cell's group is the old group's anchor set, no more and no fewer. The golden cells hold NO animated stab (the golden records
 *    animatedSetups 0), so animated cell stabs are not covered here: a dat scan in the #647 review found 3689 of them (59 Setups, 147 landblocks, including 0x0007). acgl2 draws and loops them
 *    since C3-an (tests/verify-acgl2-cell-stab-anim.ts); a stab with both a script and an animation keeps its script anchor here.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { EnvCellRenderer } from '../packages/renderer/src/world/EnvCellRenderer.js';
import { StaticAnchorRecords } from '../packages/renderer/src/world/StaticAnchorRecords.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

type Quat = { w: number; x: number; y: number; z: number };
const ID_Q: Quat = { w: 1, x: 0, y: 0, z: 0 };

function rendererWith(opts: { cell: unknown | null; struct?: unknown | null; setups: Record<number, { defaultScript: number; defaultAnimation?: number; parts?: number[] } | null> }): EnvCellRenderer {
  const setupModelRenderer = {
    loadSetupModel: (id: number) => {
      const s = opts.setups[id];
      return s ? { parts: [], placementFrames: new Map(), defaultScale: [], parentIndex: [], defaultAnimation: 0, ...s } : null;
    },
  };
  const r = new EnvCellRenderer({} as never, {} as never, {} as never, setupModelRenderer as never);
  r.loadEnvCell = (() => opts.cell) as never;
  r.getCellStruct = (() => (opts.struct === undefined ? {} : opts.struct)) as never;
  return r;
}

const close = (got: number[], want: number[]): void => { expect(got).toHaveLength(want.length); got.forEach((v, i) => expect(v).toBeCloseTo(want[i], 9)); };

describe('EnvCellRenderer.createCellAnchors (stubbed cell)', () => {
  const CELL = 0x20300101;
  const S = Math.SQRT1_2;
  const stab = (id: number, x: number, y: number, z: number, o: Quat = ID_Q) => ({ id, frame: { origin: { x, y, z }, orientation: o } });

  it('files one world-frame anchor per scripted Setup stab at its exact DAT frame, tagged for the script driver', () => {
    const cell = { position: { origin: { x: 10, y: 20, z: 30 }, orientation: { w: S, x: 0, y: 0, z: S } }, staticObjects: [
      stab(0x020001eb, 3, 4, 5, { w: S, x: 0, y: 0, z: S }), // scripted, yawed 90 degrees
      stab(0x02000999, 1, 1, 1),                              // a Setup with no DefaultScript: no anchor
      stab(0x01000123, 2, 2, 2),                              // a bare GfxObj: no anchor
      stab(0x020001ec, -7.5, 0.25, 12),                       // scripted, unturned
    ] };
    const r = rendererWith({ cell, setups: { 0x020001eb: { defaultScript: 0x3300000b }, 0x02000999: { defaultScript: 0 }, 0x020001ec: { defaultScript: 0x33000010 } } });
    const records = new StaticAnchorRecords();
    const made: number[] = [];
    const g = r.createCellAnchors(CELL, (spec) => { made.push(spec.setupId); expect((spec.setup as unknown as { defaultScript: number }).defaultScript).toBeGreaterThan(0); return records.make(spec); })!;
    expect(g.cellId).toBe(CELL);
    expect(g.visible).toBe(true);
    expect(g.anchors).toHaveLength(2);
    expect(made).toEqual([0x020001eb, 0x020001ec]);
    const [a, b] = g.anchors;
    expect(a.group).toBe(g);
    // AC (x, y, z) -> three (x, z, y) plus the landblock offset (0x20 * 192, 0x30 * 192); AC quaternion -> (-x, -z, -y, w)
    expect(Array.from(a.rec.pos)).toEqual([0x20 * 192 + 3, 5, 0x30 * 192 + 4]);
    close(Array.from(a.rec.quat), [0, -S, 0, S]);
    expect(a.scriptId).toBe(0x3300000b);
    expect(a.setupId).toBe(0x020001eb);
    expect(Array.from(b.rec.pos)).toEqual([0x20 * 192 - 7.5, 12, 0x30 * 192 + 0.25]);
    close(Array.from(b.rec.quat), [0, 0, 0, 1]);
    expect(b.scriptId).toBe(0x33000010);
  });

  it('a stab whose Setup has BOTH a DefaultScript and a DefaultAnimation keeps its script anchor (C3-an: acgl2 draws the animated pose; the anchor is the emitters\' frame)', () => {
    const cell = { position: { origin: { x: 0, y: 0, z: 0 }, orientation: ID_Q }, staticObjects: [stab(0x020001eb, 3, 4, 5), stab(0x020001ec, 1, 1, 1)] };
    const r = rendererWith({ cell, setups: { 0x020001eb: { defaultScript: 0x3300000b, defaultAnimation: 0x03000123 }, 0x020001ec: { defaultScript: 0, defaultAnimation: 0x03000124 } } });
    const records = new StaticAnchorRecords();
    const g = r.createCellAnchors(CELL, (spec) => records.make(spec))!;
    expect(g.anchors).toHaveLength(1); // the scripted + animated stab; the animated-only one needs no anchor
    expect(g.anchors[0].setupId).toBe(0x020001eb);
    expect(g.anchors[0].scriptId).toBe(0x3300000b);
    expect(rendererWith({ cell, setups: { 0x020001eb: { defaultScript: 0x3300000b } } }).createCellAnchors(CELL, null)!.anchors).toHaveLength(0); // no anchor records: none made, the group still built
  });

  it('every anchor record carries its cell as `passCell` (what the world particle adopter hands acgl2 as the emitter\'s owner cell), and `emitterCell` stays 0 so the unreached-emitter judge never sees it', () => {
    const cell = { position: { origin: { x: 0, y: 0, z: 0 }, orientation: ID_Q }, staticObjects: [stab(0x020001eb, 3, 4, 5), stab(0x020001ed, 6, 7, 8)] };
    const r = rendererWith({ cell, setups: { 0x020001eb: { defaultScript: 0x3300000b }, 0x020001ed: { defaultScript: 0x3300000c } } });
    const records = new StaticAnchorRecords();
    const g = r.createCellAnchors(CELL, (spec) => records.make(spec))!;
    expect(g.anchors).toHaveLength(2);
    for (const a of g.anchors) { expect(a.rec.passCell).toBe(CELL >>> 0); expect(a.rec.emitterCell).toBe(0); }
  });

  it('a cell with no scripted stab gives an empty group (the cell still counts as built)', () => {
    const cell = { position: { origin: { x: 0, y: 0, z: 0 }, orientation: ID_Q }, staticObjects: [stab(0x01000123, 2, 2, 2)] };
    const g = rendererWith({ cell, setups: {} }).createCellAnchors(CELL, (spec) => new StaticAnchorRecords().make(spec))!;
    expect(g).not.toBeNull();
    expect(g.anchors).toHaveLength(0);
    expect(g.cellId).toBe(CELL);
  });

  it('returns null while the cell or its CellStruct does not load, so the caller asks again', () => {
    expect(rendererWith({ cell: null, setups: {} }).createCellAnchors(CELL, null)).toBeNull();
    const cell = { position: { origin: { x: 0, y: 0, z: 0 }, orientation: ID_Q }, staticObjects: [] };
    expect(rendererWith({ cell, struct: null, setups: {} }).createCellAnchors(CELL, null)).toBeNull();
  });
});

const GOLDEN = resolve(__dirname, '_harness/cellAnchorsGolden.json');
const hasDats = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell) && existsSync(GOLDEN);

describe.skipIf(!hasDats)('EnvCellRenderer.createCellAnchors - the old three build\'s script anchors, on the real dats (needs DAT files)', () => {
  const rows: string[] = [];
  let golden: { stabs: number; animatedSetups: number; anchors: string[] };

  beforeAll(async () => {
    golden = JSON.parse(readFileSync(GOLDEN, 'utf8'));
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const { LandblockInfo } = await import('../packages/dat-parser/src/file-types/LandblockInfo.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
    const mr = new ModelRenderer(portalDb, mf);
    const sr = new SetupModelRenderer(portalDb, mr);
    const ecr = new EnvCellRenderer(portalDb, cellDb, mf, sr, mr);
    const records = new StaticAnchorRecords();
    const r = (n: number) => Math.round(n * 1e4) / 1e4 + 0;
    for (const lb of [0xa9b40000, 0x59500000, 0x01f60000]) {
      const info = new LandblockInfo(new DatReader(cellDb.getFileData((lb | 0xfffe) >>> 0)!));
      for (let i = 0; i < info.numCells; i++) {
        const id = (lb | (0x100 + i)) >>> 0;
        if (!ecr.loadEnvCell(id)) continue;
        const g = ecr.createCellAnchors(id, (spec) => records.make(spec));
        if (!g) { rows.push(`${id.toString(16)} NOCELL`); continue; }
        for (const n of g.anchors) {
          const q = n.rec.quat, p = n.rec.pos;
          rows.push([id.toString(16), n.setupId.toString(16), n.scriptId.toString(16),
            r(p[0]), r(p[1]), r(p[2]), q[0], q[1], q[2], q[3]].join(' '));
        }
      }
    }
    const key = (row: string): string => row.split(' ').slice(0, 6).join(' ');
    rows.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  }, 300_000);

  it('the anchors of every cell equal the old build\'s tagged nodes, world frame to 1e-3, nothing more and nothing fewer', () => {
    expect(golden.anchors.length).toBeGreaterThan(50); // the golden is not empty (a real one holds hundreds)
    expect(rows).toHaveLength(golden.anchors.length);
    for (let i = 0; i < rows.length; i++) {
      const got = rows[i].split(' '), want = golden.anchors[i].split(' ');
      expect(got.slice(0, 3), `row ${i}`).toEqual(want.slice(0, 3)); // cell, setup, script
      for (let k = 3; k < 6; k++) expect(Math.abs(Number(got[k]) - Number(want[k])), `row ${i} pos ${k}`).toBeLessThan(1e-3);
      let dot = 0;
      for (let k = 6; k < 10; k++) dot += Number(got[k]) * Number(want[k]);
      expect(Math.abs(dot), `row ${i} quat (q and -q are one rotation)`).toBeGreaterThan(1 - 1e-4);
    }
  });
});
