/**
 * Auto-play turn-on hitch, fix B: CollisionGrid.queryBox without the Set, the spread and the sort.
 *
 * queryBox was 21% of the Patrol replay's self time: a `new Set` of the unbounded entries, every entry of every touched grid
 * cell added to it, then `[...out].sort(seq)`, on every collision query. It now collects with a per-query stamp on the
 * entries and sorts only when the collected list is out of order. The answer must not change by one element or one
 * position, for any box, on any grid (it is the order the old Map scans visited the sources in, so the first hit a scan
 * returns is the same hit).
 *
 * `oldQueryBox` below is a verbatim copy of the function as it was at origin/main 26b33406 (the only edit: it takes the
 * grid's private fields as arguments). The tests compare the new queryBox / queryDisc with it over thousands of seeded boxes
 * on a synthetic grid built to be awkward (duplicates across cells, unbounded entries, tied and out-of-order seq, entries
 * moved and removed between queries, boxes on cell edges, inverted, empty and NaN boxes), and over the real collision grids
 * of the real 0x0280 dungeon (DATs needed: skipped without them), whose order is also pinned as a hash taken from the old code.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { CollisionGrid, COLLISION_GRID_SIZE, type GridEntry } from '../packages/renderer/src/world/CollisionGrid.ts';
import { mulberry32 } from '../tools/lib/perf-stats.ts';
import { dungeonNav, type DungeonNav } from './_harness/dungeonNav.ts';
import { DAT_PATHS } from './_harness/dat.ts';

interface E extends GridEntry { id: number }

// ---- the old implementation, verbatim ---------------------------------------------------------------------------------
const KEY_OFFSET = 32768;
function cellKey(ix: number, iz: number): number { return (ix + KEY_OFFSET) * 65536 + (iz + KEY_OFFSET); }
type Internals = { grid: Map<number, Set<E>>; unbounded: Set<E>; size: number };
function oldQueryBox(self: Internals, xMin: number, xMax: number, zMin: number, zMax: number): E[] {
  const out = new Set<E>(self.unbounded);
  const x0 = Math.floor(xMin / self.size);
  const x1 = Math.floor(xMax / self.size);
  const z0 = Math.floor(zMin / self.size);
  const z1 = Math.floor(zMax / self.size);
  for (let ix = x0; ix <= x1; ix++) {
    for (let iz = z0; iz <= z1; iz++) {
      const set = self.grid.get(cellKey(ix, iz));
      if (set) for (const e of set) out.add(e);
    }
  }
  return [...out].sort((a, b) => a.seq - b.seq);
}
const internals = (g: CollisionGrid<E>): Internals => g as unknown as Internals;
/** What oldQueryBox collects before it sorts (the Set's order), to know whether a query needed the sort. */
function collected(self: Internals, xMin: number, xMax: number, zMin: number, zMax: number): E[] {
  const out = new Set<E>(self.unbounded);
  for (let ix = Math.floor(xMin / self.size); ix <= Math.floor(xMax / self.size); ix++) {
    for (let iz = Math.floor(zMin / self.size); iz <= Math.floor(zMax / self.size); iz++) {
      const set = self.grid.get(cellKey(ix, iz));
      if (set) for (const e of set) out.add(e);
    }
  }
  return [...out];
}

/** The same elements in the same order (identity, not equality). */
function expectSame(got: E[], want: E[], what: string): void {
  if (got.length !== want.length || got.some((e, i) => e !== want[i])) {
    throw new Error(`${what}: got [${got.map((e) => `${e.id}/${e.seq}`).join(' ')}] want [${want.map((e) => `${e.id}/${e.seq}`).join(' ')}]`);
  }
}

const fnv = (arr: number[]): number => { let h = 2166136261; for (const v of arr) { h ^= v & 0xffffffff; h = Math.imul(h, 16777619) >>> 0; } return h >>> 0; };

// ---- a synthetic grid built to be awkward -----------------------------------------------------------------------------
function buildGrid(rnd: () => number, n: number): { g: CollisionGrid<E>; entries: E[] } {
  const g = new CollisionGrid<E>();
  const entries: E[] = [];
  // seq: shuffled, with ties, so the Set's insertion order and the seq order disagree
  const seqs = Array.from({ length: n }, (_, i) => Math.floor(i * 0.9));
  for (let i = seqs.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [seqs[i], seqs[j]] = [seqs[j], seqs[i]]; }
  for (let i = 0; i < n; i++) {
    const e: E = { id: i, seq: seqs[i], gridCells: [] };
    entries.push(e);
    const kind = rnd();
    const cx = -300 + rnd() * 900, cz = -300 + rnd() * 900;
    if (kind < 0.04) g.insert(e, NaN, NaN, NaN); // unbounded
    else if (kind < 0.06) g.insert(e, cx, cz, Infinity); // unbounded
    else if (kind < 0.07) g.insert(e, cx, cz, -1); // unbounded (negative radius)
    else if (kind < 0.12) g.insert(e, cx, cz, 100 + rnd() * 200); // spans dozens of cells
    else if (kind < 0.35) g.insert(e, cx, cz, 10 + rnd() * 30); // a few cells
    else if (kind < 0.40) g.insert(e, Math.round(cx / COLLISION_GRID_SIZE) * COLLISION_GRID_SIZE, Math.round(cz / COLLISION_GRID_SIZE) * COLLISION_GRID_SIZE, 0); // on a cell corner
    else g.insert(e, cx, cz, rnd() * 3);
  }
  return { g, entries };
}

function randomBox(rnd: () => number): [number, number, number, number] {
  const k = rnd();
  const x = -400 + rnd() * 1100, z = -400 + rnd() * 1100;
  if (k < 0.10) return [x, x, z, z]; // a point
  if (k < 0.20) { const c = Math.round(x / COLLISION_GRID_SIZE) * COLLISION_GRID_SIZE, d = Math.round(z / COLLISION_GRID_SIZE) * COLLISION_GRID_SIZE; return [c, c + COLLISION_GRID_SIZE, d, d + COLLISION_GRID_SIZE]; } // on cell edges
  if (k < 0.25) return [x + 50, x, z + 50, z]; // inverted: no cell loop runs
  if (k < 0.27) return [NaN, x, z, z + 5]; // NaN edge
  if (k < 0.45) { const w = rnd() * 4, h = rnd() * 4; return [x, x + w, z, z + h]; } // a body's footprint
  const w = rnd() * 150, h = rnd() * 150;
  return [x, x + w, z, z + h];
}

describe('CollisionGrid.queryBox: exactly the old answer, element for element', () => {
  it('matches the old implementation over 6000 seeded boxes on three awkward grids', () => {
    let nonEmpty = 0, multi = 0, tied = 0, outOfOrderInput = 0;
    for (const seed of [1, 2, 3]) {
      const rnd = mulberry32(seed);
      const { g } = buildGrid(rnd, 700);
      for (let i = 0; i < 2000; i++) {
        const [a, b, c, d] = randomBox(rnd);
        const want = oldQueryBox(internals(g), a, b, c, d);
        const got = g.queryBox(a, b, c, d);
        expectSame(got, want, `seed ${seed} box ${i} [${a},${b},${c},${d}]`);
        if (got.length) nonEmpty++;
        if (got.length > 20) multi++;
        if (got.some((e, k) => k && got[k - 1].seq === e.seq)) tied++;
        if (collected(internals(g), a, b, c, d).some((e, k, all) => k && all[k - 1].seq > e.seq)) outOfOrderInput++;
      }
    }
    // guards against a test that passes because its data is trivial
    expect(nonEmpty).toBeGreaterThan(4000);
    expect(multi).toBeGreaterThan(500);
    expect(tied).toBeGreaterThan(100);
    expect(outOfOrderInput).toBeGreaterThan(3000); // the sort path is the usual path on these grids
  });

  it('queryDisc is queryBox of the disc\'s box, and equals the old answer for it', () => {
    const rnd = mulberry32(11);
    const { g } = buildGrid(rnd, 500);
    for (let i = 0; i < 1500; i++) {
      const x = -400 + rnd() * 1100, z = -400 + rnd() * 1100, r = rnd() < 0.3 ? 0 : rnd() * 60;
      expectSame(g.queryDisc(x, z, r), oldQueryBox(internals(g), x - r, x + r, z - r, z + r), `disc ${i}`);
    }
  });

  it('stays equal while entries are moved, re-registered under the same seq and removed between queries', () => {
    const rnd = mulberry32(21);
    const { g, entries } = buildGrid(rnd, 400);
    for (let i = 0; i < 3000; i++) {
      const op = rnd();
      const e = entries[Math.floor(rnd() * entries.length)];
      if (op < 0.15) g.remove(e);
      else if (op < 0.35) g.insert(e, -300 + rnd() * 900, -300 + rnd() * 900, rnd() < 0.2 ? 80 : rnd() * 20); // moves it, keeping its seq
      else if (op < 0.38) g.insert(e, NaN, 0, 0);
      const [a, b, c, d] = randomBox(rnd);
      expectSame(g.queryBox(a, b, c, d), oldQueryBox(internals(g), a, b, c, d), `op ${i}`);
    }
  });

  it('returns each entry once however many cells it is filed under, and unbounded entries always', () => {
    const g = new CollisionGrid<E>();
    const big: E = { id: 1, seq: 4, gridCells: [] };
    const inf: E = { id: 2, seq: 9, gridCells: [] };
    const small: E = { id: 3, seq: 1, gridCells: [] };
    g.insert(big, 100, 100, 70); // about 36 cells
    g.insert(inf, NaN, NaN, NaN);
    g.insert(small, 100, 100, 0.5);
    expect(internals(g).grid.size).toBeGreaterThan(20);
    expect(g.queryBox(0, 200, 0, 200).map((e) => e.id)).toEqual([3, 1, 2]);
    expect(g.queryBox(1000, 1010, 1000, 1010).map((e) => e.id)).toEqual([2]);
    expect(g.queryBox(5, 4, 5, 4).map((e) => e.id)).toEqual([2]); // inverted: only the unbounded one
  });

  it('keeps the old order for tied seq: the unbounded entries first, then cell by cell, as the Set collected them', () => {
    const g = new CollisionGrid<E>();
    const a: E = { id: 1, seq: 5, gridCells: [] }, b: E = { id: 2, seq: 5, gridCells: [] }, u: E = { id: 3, seq: 5, gridCells: [] };
    g.insert(b, 30, 30, 1); // cell (1,1)
    g.insert(a, 5, 5, 1); // cell (0,0): visited first
    g.insert(u, NaN, NaN, NaN);
    expect(g.queryBox(0, 40, 0, 40).map((e) => e.id)).toEqual([3, 1, 2]);
    expect(oldQueryBox(internals(g), 0, 40, 0, 40).map((e) => e.id)).toEqual([3, 1, 2]);
  });

  it('sorts when the only disorder is two neighbours swapped, wherever in the list (one cell, seq 0..9)', () => {
    for (let pos = 0; pos < 9; pos++) {
      const g = new CollisionGrid<E>();
      const order = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
      [order[pos], order[pos + 1]] = [order[pos + 1], order[pos]];
      for (const q of order) g.insert({ id: 100 + q, seq: q, gridCells: [] }, 10, 10, 1); // filed in this order, all under cell (0,0)
      expect(g.queryBox(0, 20, 0, 20).map((e) => e.seq), `swap at ${pos}`).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    }
  });

  it('an entry somehow held both as unbounded and under a cell is still returned once, as the old Set returned it', () => {
    const g = new CollisionGrid<E>();
    const e: E = { id: 1, seq: 3, gridCells: [] };
    g.insert(e, 10, 10, 1);
    internals(g).unbounded.add(e); // not reachable through the API; the old Set coped with it, so the new one must
    expectSame(g.queryBox(0, 20, 0, 20), oldQueryBox(internals(g), 0, 20, 0, 20), 'dual membership');
    expect(g.queryBox(0, 20, 0, 20)).toHaveLength(1);
  });

  it('every call answers with its own new array: a caller may keep it, sort it or change it', () => {
    const rnd = mulberry32(5);
    const { g } = buildGrid(rnd, 300);
    const first = g.queryBox(0, 100, 0, 100);
    const frozen = [...first];
    const second = g.queryBox(0, 100, 0, 100);
    expect(second).not.toBe(first);
    expectSame(second, frozen, 'second call');
    first.reverse(); first.length = 0; // the caller's own array
    expectSame(g.queryBox(0, 100, 0, 100), frozen, 'after a caller changed the first answer');
    const empty1 = g.queryBox(1e6, 1e6 + 1, 1e6, 1e6 + 1), empty2 = g.queryBox(1e6, 1e6 + 1, 1e6, 1e6 + 1);
    expect(empty1).not.toBe(empty2);
  });

  it('an entry filed in two grids is found once by each (the stamp is per query, not per grid)', () => {
    const g1 = new CollisionGrid<E>(), g2 = new CollisionGrid<E>();
    const shared: E = { id: 1, seq: 1, gridCells: [] };
    const other: E = { id: 2, seq: 2, gridCells: [] };
    g1.insert(shared, 10, 10, 60);
    g2.insert(shared, 10, 10, 60);
    g2.insert(other, 10, 10, 60);
    for (let i = 0; i < 4; i++) {
      expect(g1.queryBox(-50, 70, -50, 70).map((e) => e.id)).toEqual([1]);
      expect(g2.queryBox(-50, 70, -50, 70).map((e) => e.id)).toEqual([1, 2]);
    }
  });
});

// ---- the real collision grids of the real 0x0280 dungeon ---------------------------------------------------------------
const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);

/** Golden: the FNV hash of every answer's seq list over the real grids' sampled boxes, from the OLD queryBox (origin/main 26b33406). */
const GOLDEN_REAL = { hash: 1104045742, queries: 4500, nonEmpty: 2551, grids: 3 };

describe.skipIf(!haveDat)('CollisionGrid.queryBox on the real 0x0280 dungeon\'s grids (DATs needed: skipped without them)', () => {
  let nav: DungeonNav;
  beforeAll(async () => {
    nav = await dungeonNav(((0x0280 << 16) | 0xffff) >>> 0, { statics: true, bodySpeed: 6 });
  }, 300_000);

  it('answers every sampled box like the old implementation, and like the pinned hash of the old code\'s answers', () => {
    const col = nav.col as unknown as Record<string, CollisionGrid<E>>;
    const names = ['cellGrid', 'envCellGrid', 'cylinderGrid', 'sphereGrid'];
    const seqs: number[] = [];
    let queries = 0, nonEmpty = 0, grids = 0;
    for (const name of names) {
      const g = col[name];
      const keys = [...internals(g).grid.keys()];
      if (!keys.length) continue;
      grids++;
      const ix = keys.map((k) => Math.floor(k / 65536) - KEY_OFFSET), iz = keys.map((k) => (k % 65536) - KEY_OFFSET);
      const x0 = Math.min(...ix) * COLLISION_GRID_SIZE - 30, x1 = (Math.max(...ix) + 1) * COLLISION_GRID_SIZE + 30;
      const z0 = Math.min(...iz) * COLLISION_GRID_SIZE - 30, z1 = (Math.max(...iz) + 1) * COLLISION_GRID_SIZE + 30;
      const rnd = mulberry32(0x0280 + names.indexOf(name));
      for (let i = 0; i < 1500; i++) {
        const x = x0 + rnd() * (x1 - x0), z = z0 + rnd() * (z1 - z0);
        const r = i % 3 === 0 ? 0.3 : i % 3 === 1 ? 3 : 25;
        const want = oldQueryBox(internals(g), x - r, x + r, z - r, z + r);
        const got = g.queryDisc(x, z, r);
        expectSame(got, want, `${name} #${i}`);
        queries++;
        if (got.length) nonEmpty++;
        seqs.push(got.length, ...got.map((e) => e.seq));
      }
    }
    if (process.env.WALKFIX_CAPTURE) console.info(`CAPTURE_REAL ${JSON.stringify({ hash: fnv(seqs), queries, nonEmpty, grids })}`);
    expect({ hash: fnv(seqs), queries, nonEmpty, grids }).toEqual(GOLDEN_REAL);
  }, 120_000);
});
