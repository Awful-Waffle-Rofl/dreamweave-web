/**
 * acgl2 static light bake over REAL env cells (A2.3): per-vertex colours against the JS mirror of three.js's env-cell term
 * (`tests/_harness/acgl2CellBakeMirror.ts`) for cells of Holtburg (SeenOutside buildings, landblock 0xA9B4) and one dungeon cell (sealed, 0x86020115),
 * with the lights the dat itself places there: every `LightInfo` of every Setup that a cell of the landblock holds as a static object, taken in the same
 * way `EnvCellRenderer.attachDatLights` builds them (raw colour bytes / 255, `retailLightRange`, decay = -intensity), the nearest 40 to the cell as retail's pool.
 *
 * The cell geometry is `@ac/world-geom` buildCellGeometryData over the dat's Environment, so this pins the bake over the vertices and normals the renderer draws.
 * Needs the client dats (describe.skipIf); the dat-free twin that always runs in CI is tests/verify-acgl2-cell-bake.ts.
 */
import { describe, expect, it, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import { dataPath, openDat } from './_harness/dat.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { EnvCell, EnvCellFlags } from '../packages/dat-parser/src/file-types/EnvCell.js';
import { Environment } from '../packages/dat-parser/src/file-types/Environment.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { buildCellGeometryData } from '../packages/world-geom/src/cellGeometry.js';
import { SEALED_CELL_AMBIENT, StaticLightPool, bakeCellColors } from '../packages/acgl2/src/world/CellBake.js';
import { byteMatches, threeEnvcellTerm, toThreeLight, unpackRgb, type ThreeStaticLight, type V3 } from './_harness/acgl2CellBakeMirror.js';

const PORTAL = dataPath('dat/client_portal.dat');
const CELL = dataPath('dat/client_cell_1.dat');
const datPresent = existsSync(PORTAL) && existsSync(CELL);

/** Holtburg building cells with lights near them (a9b40101 and a9b40123 are SeenOutside), and the dungeon room 0x86020115 (sealed, three static lights in its own stabs). */
const HOLTBURG = [0xa9b40101, 0xa9b40123, 0xa9b4010c];
const DUNGEON = 0x86020115;
const POOL_CAP = 40;

/** Rotate `v` by the quaternion (w, x, y, z) with the textbook rotation matrix (not the bake's formula). */
function rotate(q: { w: number; x: number; y: number; z: number }, v: V3): V3 {
  const { w, x, y, z } = q;
  const n = Math.hypot(w, x, y, z) || 1;
  const a = w / n, b = x / n, c = y / n, d = z / n;
  return [
    (1 - 2 * (c * c + d * d)) * v[0] + 2 * (b * c - a * d) * v[1] + 2 * (b * d + a * c) * v[2],
    2 * (b * c + a * d) * v[0] + (1 - 2 * (b * b + d * d)) * v[1] + 2 * (c * d - a * b) * v[2],
    2 * (b * d - a * c) * v[0] + 2 * (c * d + a * b) * v[1] + (1 - 2 * (b * b + c * c)) * v[2],
  ];
}

interface Loaded {
  cellId: number;
  sealed: boolean;
  positions: Float32Array;
  normals: Float32Array;
  origin: V3;
  /** Render-axes quaternion x, y, z, w (the host's: (-x, -z, -y, w) of the dat's). */
  q: [number, number, number, number];
  /** The dat's own static lights near the cell, in f64 render-space world. */
  lights: Array<{ pos: V3; rgb: V3; intensity: number; falloff: number }>;
}

describe.skipIf(!datPresent)('acgl2 cell bake over real cells (needs DAT files)', () => {
  const cells = new Map<number, Loaded>();

  beforeAll(() => {
    const portal = openDat(PORTAL);
    const cell = openDat(CELL);
    const setups = new Map<number, SetupModel | null>();
    const setupOf = (id: number): SetupModel | null => {
      if (!setups.has(id)) { const d = portal.getFileData(id); setups.set(id, d ? new SetupModel(new DatReader(d)) : null); }
      return setups.get(id)!;
    };
    /** Every static light of the landblock's cells: render-space world position of `stab.origin + stab.orientation * light.offset`. */
    const landblockLights = (cellId: number): Loaded['lights'] => {
      const lb = (cellId >>> 16) & 0xffff;
      const lbx = (lb >>> 8) * 192, lby = (lb & 0xff) * 192;
      const out: Loaded['lights'] = [];
      for (let lo = 0x100; lo < 0x200; lo++) {
        const d = cell.getFileData(((lb << 16) | lo) >>> 0);
        if (!d) continue;
        for (const s of new EnvCell(new DatReader(d)).staticObjects) {
          if ((s.id >>> 24) !== 0x02) continue;
          const setup = setupOf(s.id);
          if (!setup) continue;
          for (const l of setup.lights.values()) {
            const o = l.viewerSpaceLocation.origin;
            const r = rotate(s.frame.orientation, [o.x, o.y, o.z]);
            const ac: V3 = [s.frame.origin.x + r[0], s.frame.origin.y + r[1], s.frame.origin.z + r[2]];
            out.push({
              pos: [ac[0] + lbx, ac[2], ac[1] + lby], // AC (x, y, z) -> render (x, z, y) plus the landblock origin
              rgb: [((l.color >> 16) & 0xff) / 255, ((l.color >> 8) & 0xff) / 255, (l.color & 0xff) / 255],
              intensity: l.intensity, falloff: l.falloff,
            });
          }
        }
      }
      return out;
    };
    for (const cellId of [...HOLTBURG, DUNGEON]) {
      const d = cell.getFileData(cellId)!;
      const ec = new EnvCell(new DatReader(d));
      const envData = portal.getFileData(ec.environmentId)!;
      const struct = new Environment(new DatReader(envData)).cells.get(ec.cellStructure)!;
      const geo = buildCellGeometryData(struct, ec.surfaces, () => true);
      const lb = (cellId >>> 16) & 0xffff;
      const p = ec.position;
      const origin: V3 = [p.origin.x + (lb >>> 8) * 192, p.origin.z, p.origin.y + (lb & 0xff) * 192];
      const o = p.orientation;
      const all = landblockLights(cellId).sort((a, b) => Math.hypot(a.pos[0] - origin[0], a.pos[1] - origin[1], a.pos[2] - origin[2])
        - Math.hypot(b.pos[0] - origin[0], b.pos[1] - origin[1], b.pos[2] - origin[2]));
      cells.set(cellId, {
        cellId, sealed: (ec.flags & EnvCellFlags.SeenOutside) === 0, positions: geo.positions, normals: geo.normals,
        origin, q: [-o.x, -o.z, -o.y, o.w], lights: all.slice(0, POOL_CAP),
      });
    }
  }, 120_000);

  it('the fixtures mean what they say: Holtburg cells are SeenOutside, the dungeon cell is sealed, each has lights and vertices', () => {
    for (const id of HOLTBURG) expect(cells.get(id)!.sealed, id.toString(16)).toBe(false);
    expect(cells.get(DUNGEON)!.sealed).toBe(true);
    for (const c of cells.values()) {
      expect(c.positions.length, c.cellId.toString(16)).toBeGreaterThan(30);
      expect(c.lights.length, c.cellId.toString(16)).toBeGreaterThan(0);
    }
  });

  for (const id of [...HOLTBURG, DUNGEON]) {
    for (const back of [false, true]) {
      it(`cell ${id.toString(16)} lit with ${back ? '-N' : 'N'}: every vertex matches the three.js env-cell term within one byte step, sealed ambient where the cell is sealed`, () => {
        const c = cells.get(id)!;
        const pool = new StaticLightPool();
        for (const l of c.lights) pool.add(l.pos[0], l.pos[1], l.pos[2], l.rgb[0], l.rgb[1], l.rgb[2], l.intensity, l.falloff);
        const ambient = c.sealed ? SEALED_CELL_AMBIENT : null;
        const out = bakeCellColors({ positions: c.positions, normals: c.normals, origin: c.origin, orientation: c.q }, pool, undefined, { ambient, negateNormals: back });
        const three: ThreeStaticLight[] = c.lights.map((l) => toThreeLight(l.pos, l.rgb, l.intensity, l.falloff));
        const qd = { w: c.q[3], x: c.q[0], y: c.q[1], z: c.q[2] };
        const vc = c.positions.length / 3;
        let lit = 0;
        for (let v = 0; v < vc; v++) {
          const lp = rotate(qd, [c.positions[v * 3], c.positions[v * 3 + 1], c.positions[v * 3 + 2]]);
          const p: V3 = [c.origin[0] + lp[0], c.origin[1] + lp[1], c.origin[2] + lp[2]];
          const n = rotate(qd, [c.normals[v * 3], c.normals[v * 3 + 1], c.normals[v * 3 + 2]]);
          const want = threeEnvcellTerm(three, p, n, c.sealed ? [0.2, 0.2, 0.2] : [0, 0, 0], back);
          const got = unpackRgb(out[v]);
          for (let k = 0; k < 3; k++) {
            expect(byteMatches(got[k], want[k]), `vertex ${v} channel ${k}: byte ${got[k]} vs ${want[k] * 255}`).toBe(true);
            if (got[k] > (c.sealed ? 51 : 0)) lit++;
          }
        }
        // the cell really is lit by its lights (a golden of all-zero would pass a broken bake)
        expect(lit, 'lit channels').toBeGreaterThan(10);
      });
    }
  }
});
