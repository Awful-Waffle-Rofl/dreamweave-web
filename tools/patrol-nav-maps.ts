/**
 * Review tool, NO runtime change: draws what Patrol's nav generator produces TODAY on real landblocks, as one
 * self-contained HTML file (inline SVG, no external files).
 *
 *   npx tsx tools/patrol-nav-maps.ts [--dats ~/ace-dats] [--out <file.html>] [--only 01d8,ow] [--no-db]
 *
 * Dungeons: the real modules, not a reimplementation - `loadCellGraph` (agent/cellPath.ts) over the cell DAT, then
 * `dungeonTour` (dreamweave/autoplay/dungeonTour.ts) from where a player arrives (a portal destination in the ACE
 * world DB, read-only through the `mysql` CLI and ~/.my.cnf), with the world DB's static portals as the tour's avoid
 * points (the `portalSpots` input). The legs are `findRouteViaOutside(g, ..., { maxDrop: 0 })`, the call
 * main.ts hands AgentApi.walkTo's planner (`host.route`) when WalkOptions.noDrops is set (AgentApi.ts: `never` ->
 * maxDrop 0). The route is the DOOR CHAIN the planner gives; the body's collision-checked local walk between doors
 * is not simulated, so a drawn leg is the planner's intent, not a recorded walk.
 *
 * Outdoors: `patrolRing` / `PATROL_RADIUS_M` (dreamweave/autoplay/patrolRing.ts) on the landblock heightmap, with
 * the same TerrainCollision / WaterMap the client's physics uses to classify ring points.
 *
 * The HTML holds geometry read from the dats: it is a LOCAL review file, never committed or hosted (CLAUDE.md,
 * hard rules: no world data outside the two owner-approved sets).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.ts';
import { CellLandblock } from '../packages/dat-parser/src/file-types/CellLandblock.ts';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.ts';
import { LandblockInfo } from '../packages/dat-parser/src/file-types/LandblockInfo.ts';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.ts';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.ts';
import { placementFrameOf } from '../packages/renderer/src/models/SetupModelGroup.ts';
import { TerrainCollision } from '../packages/shared/src/physics/TerrainCollision.ts';
import { WaterMap, LandWaterType } from '../packages/shared/src/physics/WaterMap.ts';
import {
  cellStandPoint, findRoute, findRouteViaOutside, frameToParent, loadCellGraph,
  type CellDoor, type CellGraph, type FloorPoly, type RoutePoint, type Vec3,
} from '../packages/renderer/src/agent/cellPath.ts';
import { TOUR_MAX_POINTS, TOUR_PORTAL_CLEAR_M, TOUR_SPACING_M, TOUR_STOREY_DZ_M, dungeonTour } from '../packages/renderer/src/dreamweave/autoplay/dungeonTour.ts';
import { PATROL_RADIUS_M, RING_POINTS, RING_RADIUS_M, patrolRing } from '../packages/renderer/src/dreamweave/autoplay/patrolRing.ts';
import { mapCoordsText } from '../packages/renderer/src/agent/RoutineEngine.ts';
import { createHash } from 'node:crypto';

const arg = (n: string): string | undefined => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const HOME = process.env.HOME ?? '';
const DATS = resolve((arg('dats') ?? join(HOME, 'ace-dats')).replace(/^~/, HOME));
const OUT = resolve(arg('out') ?? join(HOME, 'repos/dw-patrol-nav-review/patrol-nav-maps.html'));
const ONLY = arg('only')?.split(',').map((s) => s.trim().toLowerCase());
const NO_DB = process.argv.includes('--no-db');
/** `--bare`: maps only, no legend or tables (for screenshots while tuning). */
const BARE = process.argv.includes('--bare');
/** `--ow a9b4:150,90` moves the overworld anchor (landblock hex : local x,y); `--ow-r` / `--ow-px` set the picture's half-size (m) and pixels per metre. */
const OW_ARG = arg('ow');
const OW_R = Number(arg('ow-r') ?? 85), OW_PX = Number(arg('ow-px') ?? 5);

// ------------------------------------------------------------------------------------------------ plan

/** The ten dungeons, each picked for one thing a player meets (why: shown on the page). Landblock hex = 0xXXYY. */
interface DungeonSpec { lb: number; why: string; arrival?: number }
const DUNGEONS: DungeonSpec[] = [
  { lb: 0x01d8, why: 'Small: a Drudge Nest, 20 floor cells. The early-level case.' },
  { lb: 0x01c7, why: 'Small and flat: one storey, no pits, 56 cells.' },
  { lb: 0x01e0, why: 'Atrium with ramps, floorless air cells and pits (the case cellPath.ts documents): 37 floor cells, 3 storeys.' },
  { lb: 0x01a7, why: 'Multi-storey by stairs and ramps: 49 distinct floor heights in 148 cells, two arrival portals.' },
  { lb: 0x00a8, why: 'Multi-storey and pit-heavy with dead-end branches: 41 storeys, 324 floor openings.' },
  { lb: 0x0280, why: 'Large and sprawling: 678 floor cells, 33 storeys; the 200-point cap is reached.' },
  { lb: 0x01c9, why: 'Portals inside: 39 static portal weenies in one dungeon (the 4 m portal clearance matters).' },
  { lb: 0x01d2, why: 'Arrival on an island: Mountain Keep, 549 floor cells but the arrival point cannot walk off without a drop.' },
  { lb: 0x00e5, why: 'Large and drop-gated: 1366 floor cells, most below the arrival level.' },
  { lb: 0x0023, why: 'Small multi-level lair with pits (Sezzherei\'s Lair): 21 floor cells, 20 floor openings.' },
];

interface Dest { cell: number; x: number; y: number; z: number; name: string }
interface PortalInst { cell: number; x: number; y: number; z: number }

function sql(q: string): string[][] {
  const out = execFileSync('mysql', ['ace_world', '-N', '-B', '-e', q], { encoding: 'utf8', maxBuffer: 1 << 28 });
  return out.trim() ? out.trim().split('\n').map((l) => l.split('\t')) : [];
}
function worldDb(lb: number): { dests: Dest[]; portals: PortalInst[]; ok: boolean } {
  if (NO_DB) return { dests: [], portals: [], ok: false };
  try {
    const lo = (lb << 16) >>> 0, hi = (lo | 0xffff) >>> 0;
    const dests = sql(`select p.obj_Cell_Id,p.origin_X,p.origin_Y,p.origin_Z,ifnull((select s.value from weenie_properties_string s where s.object_Id=p.object_Id and s.type=1),'') from weenie_properties_position p join weenie w on w.class_Id=p.object_Id where p.position_Type=2 and w.type=7 and p.obj_Cell_Id between ${lo} and ${hi} and (p.obj_Cell_Id & 65535)>=256 order by p.obj_Cell_Id`)
      .map((r) => ({ cell: Number(r[0]) >>> 0, x: Number(r[1]), y: Number(r[2]), z: Number(r[3]), name: r[4] }));
    const portals = sql(`select i.obj_Cell_Id,i.origin_X,i.origin_Y,i.origin_Z from landblock_instance i join weenie w on w.class_Id=i.weenie_Class_Id where w.type=7 and i.obj_Cell_Id between ${lo} and ${hi} and (i.obj_Cell_Id & 65535)>=256`)
      .map((r) => ({ cell: Number(r[0]) >>> 0, x: Number(r[1]), y: Number(r[2]), z: Number(r[3]) }));
    return { dests, portals, ok: true };
  } catch (e) { console.error('world DB unavailable:', String(e).split('\n')[0]); return { dests: [], portals: [], ok: false }; }
}

// ------------------------------------------------------------------------------------------------ small helpers

const hex = (n: number, w = 8): string => (n >>> 0).toString(16).padStart(w, '0');
const dist3 = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const f1 = (n: number): string => (Math.round(n * 10) / 10).toString();
const f0 = (n: number): string => Math.round(n).toString();
const pct = (a: number, b: number): string => (b > 0 ? `${(100 * a / b).toFixed(1)}%` : 'n/a');

function lerpColor(stops: string[], t: number): string {
  t = Math.max(0, Math.min(1, t));
  const k = t * (stops.length - 1), i = Math.min(stops.length - 2, Math.floor(k)), u = k - i;
  const c = (s: string): number[] => [1, 3, 5].map((j) => parseInt(s.slice(j, j + 2), 16));
  const a = c(stops[i]), b = c(stops[i + 1]);
  return '#' + a.map((v, j) => Math.round(v + (b[j] - v) * u).toString(16).padStart(2, '0')).join('');
}
/** Floor tint by height: deep = dark blue, high = pale. */
const FLOOR_RAMP = ['#6e8fc2', '#9db8dc', '#cddcef', '#f4f7fb'];
/** Leg colour by progress through the lap: plasma without its washed-out end. */
const LEG_RAMP = ['#0d0887', '#6a00a8', '#b12a90', '#e16462', '#fca636', '#f0e51a'];

// ------------------------------------------------------------------------------------------------ dungeon analysis

interface Leg { from: number; to: number; path: Array<{ x: number; y: number; z: number }>; len: number; straight: number; failed: boolean; viaOutside: boolean }
interface DungeonResult {
  spec: DungeonSpec; name: string; lb: number; g: CellGraph; start: Vec3; startCell: number; startNote: string; arrivals: Dest[];
  portals: Vec3[]; points: Vec3[]; pointCells: number[]; refused: string | null; reached: Set<number>; floorCells: number[];
  firstIdx: number; approach: Leg | null; legs: Leg[]; metrics: Record<string, string | number>; flags: string[];
  rewalkSegs: number; zmin: number; zmax: number;
}

/**
 * A horizontal opening with no climb: a `pit` when the cell above it has a floor (the hole is in that floor, a body in
 * that room can fall through it), a `sky` opening when the cell above is floorless air (the underside of a hole; no body
 * stands above it, so it is no way down for a walker).
 */
function openingKind(g: CellGraph, d: CellDoor): 'pit' | 'sky' {
  const upper = d.a === d.below ? d.b : d.a;
  return g.airCells?.has(upper) ? 'sky' : 'pit';
}

/** Polyline length in 3D. */
const pathLen = (p: Vec3[]): number => { let s = 0; for (let i = 1; i < p.length; i++) s += dist3(p[i - 1], p[i]); return s; };
const routeZ = (p: RoutePoint): number => p.feet ?? p.z;

function samplePath(path: Vec3[], step: number): Vec3[] {
  const out: Vec3[] = [];
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i], l = dist3(a, b), n = Math.max(1, Math.ceil(l / step));
    for (let k = 0; k < n; k++) out.push({ x: a.x + (b.x - a.x) * k / n, y: a.y + (b.y - a.y) * k / n, z: a.z + (b.z - a.z) * k / n });
  }
  if (path.length) out.push(path[path.length - 1]);
  return out;
}

/** A uniform grid over every floor polygon: "is there floor under (x, y) within dz of z". */
function floorIndex(g: CellGraph): (x: number, y: number, z: number, dz: number) => boolean {
  const B = 8, grid = new Map<string, FloorPoly[]>();
  for (const fl of g.floors?.values() ?? []) for (const f of fl) {
    const xs = f.pts.map((p) => p.x), ys = f.pts.map((p) => p.y);
    for (let gx = Math.floor(Math.min(...xs) / B); gx <= Math.floor(Math.max(...xs) / B); gx++) for (let gy = Math.floor(Math.min(...ys) / B); gy <= Math.floor(Math.max(...ys) / B); gy++) {
      const k = `${gx},${gy}`; (grid.get(k) ?? grid.set(k, []).get(k)!).push(f);
    }
  }
  const inside = (pts: Vec3[], x: number, y: number): boolean => {
    let c = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) if ((pts[i].y > y) !== (pts[j].y > y) && x < (pts[j].x - pts[i].x) * (y - pts[i].y) / (pts[j].y - pts[i].y) + pts[i].x) c = !c;
    return c;
  };
  return (x, y, z, dz) => {
    for (const f of grid.get(`${Math.floor(x / B)},${Math.floor(y / B)}`) ?? []) {
      if (f.n.z === 0 || !inside(f.pts, x, y)) continue;
      if (Math.abs((f.d - f.n.x * x - f.n.y * y) / f.n.z - z) <= dz) return true;
    }
    return false;
  };
}

function analyseDungeon(spec: DungeonSpec, cell: DatDatabase, portal: DatDatabase, lht: ArrayLike<number>): DungeonResult {
  const lb = (spec.lb << 16) >>> 0;
  const db = worldDb(spec.lb);
  const g = loadCellGraph(cell, portal, lb, { landHeightTable: lht });
  const arrivals = db.dests;
  const flags: string[] = [];
  let startNote: string, d: Dest | null = arrivals[spec.arrival ?? 0] ?? null;
  let startCell: number, start: Vec3;
  const first = [...g.floors!.keys()].sort((a, b) => a - b).find((c) => !g.airCells?.has(c))!;
  if (d) {
    startCell = d.cell; start = { x: d.x, y: d.y, z: d.z };
    startNote = `portal destination "${d.name}" (world DB weenie_properties_position type 2): cell 0x${hex(d.cell)} at (${f1(d.x)}, ${f1(d.y)}, ${f1(d.z)})` + (arrivals.length > 1 ? `; ${arrivals.length} arrival rows in this landblock, the ${(spec.arrival ?? 0) + 1}st drawn` : '');
  } else {
    startCell = first; start = cellStandPoint(g, first)!;
    startNote = `no portal destination found: the first floor cell 0x${hex(first)}`;
  }
  const portals: Vec3[] = db.portals.map((p) => ({ x: p.x, y: p.y, z: p.z }));
  const name = d?.name || `Landblock 0x${hex(spec.lb, 4)}`;
  const res = dungeonTour(g, startCell, start, portals);
  const reached = new Set<number>();
  findRoute(g, startCell, start, 0, start, [], { maxDrop: 0, bodyOnly: true, reached });
  reached.add(startCell);
  const floorCells = [...g.floors!.keys()].filter((c) => !g.airCells?.has(c));
  const refused = Array.isArray(res) ? null : res.refused;
  const points = Array.isArray(res) ? res : [];
  // The tour's points are cellStandPoint of a cell: find the cell of each by matching the (deterministic) stand point.
  const stand = new Map<number, Vec3>();
  for (const c of floorCells) { const p = cellStandPoint(g, c); if (p) stand.set(c, p); }
  const pointCells = points.map((p) => { for (const [c, s] of stand) if (dist3(p, s) < 1e-6) return c; return startCell; });
  // zrange
  let zmin = Infinity, zmax = -Infinity;
  for (const fl of g.floors!.values()) for (const f of fl) for (const p of f.pts) { zmin = Math.min(zmin, p.z); zmax = Math.max(zmax, p.z); }

  // The walk: nearest point first (RoutineEngine.nearestStart), then round the circle.
  let firstIdx = 0, approach: Leg | null = null;
  const legs: Leg[] = [];
  const makeLeg = (from: Vec3, fromCell: number, to: Vec3, toCell: number, fi: number, ti: number): Leg => {
    const r = findRouteViaOutside(g, fromCell, from, toCell, to, { maxDrop: 0 });
    const straight = dist3(from, to);
    if (!r) return { from: fi, to: ti, path: [from, to], len: straight, straight, failed: true, viaOutside: false };
    const path = [from, ...r.map((p) => ({ x: p.x, y: p.y, z: routeZ(p) }))];
    // The planner returns the goal itself last (AgentApi slices it off and walks to it): the leg ends at `to`.
    path[path.length - 1] = { ...to };
    return { from: fi, to: ti, path, len: pathLen(path), straight, failed: false, viaOutside: false };
  };
  if (points.length) {
    let bd = Infinity;
    points.forEach((p, i) => { const dd = dist3(p, start); if (dd < bd) { bd = dd; firstIdx = i; } });
    approach = makeLeg(start, startCell, points[firstIdx], pointCells[firstIdx], -1, firstIdx);
    for (let k = 0; k < points.length; k++) {
      const i = (firstIdx + k) % points.length, j = (i + 1) % points.length;
      legs.push(makeLeg(points[i], pointCells[i], points[j], pointCells[j], i, j));
    }
  }

  // ---- metrics
  const total = legs.reduce((s, l) => s + l.len, 0), straightSum = legs.reduce((s, l) => s + l.straight, 0);
  // Re-walk: samples every 0.5 m, bucketed 1 m x 1 m x 2.5 m storey; a sample in a bucket an earlier LEG touched is re-walked.
  const touched = new Map<string, number>();
  let rewalk = 0, all = 0;
  const STEP = 0.5;
  legs.forEach((l, li) => {
    const seen = new Set<string>();
    for (const s of samplePath(l.path, STEP)) {
      const k = `${Math.floor(s.x)},${Math.floor(s.y)},${Math.round(s.z / 2.5)}`;
      all += STEP;
      const o = touched.get(k);
      if (o !== undefined && o !== li) rewalk += STEP;
      if (!seen.has(k)) { seen.add(k); if (o === undefined) touched.set(k, li); }
    }
  });
  const onFloor = floorIndex(g);
  let off = 0;
  for (const l of legs) for (const s of samplePath(l.path, STEP)) if (!onFloor(s.x, s.y, s.z, 1.5)) off += STEP;
  let longest = legs[0];
  for (const l of legs) if (l.len > (longest?.len ?? 0)) longest = l;
  const worst = [...legs].filter((l) => !l.failed && l.straight > 3).sort((a, b) => b.len / b.straight - a.len / a.straight)[0];
  const failed = legs.filter((l) => l.failed).length;
  const anchors = points;
  const uncovered = [...reached].filter((c) => stand.has(c) && !anchors.some((p) => dist3(p, stand.get(c)!) <= TOUR_SPACING_M + 1e-6 && Math.abs(p.z - stand.get(c)!.z) <= TOUR_STOREY_DZ_M)).length;
  const inPortalClear = [...reached].filter((c) => stand.has(c) && portals.some((a) => dist3(a, stand.get(c)!) < TOUR_PORTAL_CLEAR_M)).length;
  const dropDoors = new Set<string>(), stairDoors = new Set<string>(), skyDoors = new Set<string>();
  for (const l of g.doors.values()) for (const dd of l) {
    if (dd.b === 0xffff || dd.below === undefined) continue;
    const k = dd.a < dd.b ? `${dd.a}:${dd.b}` : `${dd.b}:${dd.a}`;
    (dd.climb ? stairDoors : openingKind(g, dd) === 'sky' ? skyDoors : dropDoors).add(k);
  }
  const m: Record<string, string | number> = {
    'floor cells': floorCells.length,
    'cells reached (no-drop walk)': `${reached.size - [...reached].filter((c) => g.airCells?.has(c)).length} / ${floorCells.length} (${pct(reached.size, floorCells.length)})`,
    'tour points': refused ? `refused (${refused})` : `${points.length}${points.length >= TOUR_MAX_POINTS ? ` (CAP ${TOUR_MAX_POINTS} HIT)` : ''}`,
    'lap walk length (m)': refused ? 'n/a' : f0(total),
    'sum of straight legs (m)': refused ? 'n/a' : f0(straightSum),
    'walk / straight': refused ? 'n/a' : (total / straightSum).toFixed(2),
    're-walked corridor (m, %)': refused ? 'n/a' : `${f0(rewalk)} m, ${pct(rewalk, all)}`,
    'longest leg (m)': longest ? `${f0(longest.len)} (straight ${f0(longest.straight)}), point ${longest.from + 1} to ${longest.to + 1}` : 'n/a',
    'worst leg walk/straight': worst ? `${(worst.len / worst.straight).toFixed(1)}x (${f0(worst.len)} m for ${f0(worst.straight)} m), point ${worst.from + 1} to ${worst.to + 1}` : 'n/a',
    'legs findRoute failed on': refused ? 'n/a' : `${failed} of ${legs.length}`,
    'leg length with no floor within 1.5 m (m)': refused ? 'n/a' : f1(off),
    'approach leg, arrival to nearest point (m)': approach ? `${f0(approach.len)}${approach.failed ? ' (FAILED)' : ''}` : 'n/a',
    'reached cells > 8 m from every point': refused ? 'n/a' : `${uncovered} (portal clearance removes ${inPortalClear})`,
    'floor openings: stair-or-ramp / pit': `${stairDoors.size} / ${dropDoors.size} (plus ${skyDoors.size} open ceilings onto floorless air)`,
    'static portals in landblock': portals.length,
  };
  return { spec, name, lb, g, start, startCell, startNote, arrivals, portals, points, pointCells, refused, reached, floorCells, firstIdx, approach, legs, metrics: m, flags, rewalkSegs: rewalk, zmin, zmax };
}

// ------------------------------------------------------------------------------------------------ dungeon drawing

interface Frame2 { minx: number; maxy: number; S: number; W: number; H: number }
const X = (f: Frame2, x: number): number => (x - f.minx) * f.S;
const Y = (f: Frame2, y: number): number => (f.maxy - y) * f.S;

function renderDungeon(r: DungeonResult, idx: number): string {
  const { g } = r;
  // Frame from floor polygons and points.
  let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity;
  const polys: Array<{ cell: number; f: FloorPoly; z: number }> = [];
  const seenPoly = new Set<string>();
  for (const [c, fl] of g.floors!) for (const f of fl) {
    const key = f.pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)}`).join(';');
    if (seenPoly.has(key)) continue;
    seenPoly.add(key);
    const z = f.pts.reduce((s, p) => s + p.z, 0) / f.pts.length;
    polys.push({ cell: c, f, z });
    for (const p of f.pts) { minx = Math.min(minx, p.x); maxx = Math.max(maxx, p.x); miny = Math.min(miny, p.y); maxy = Math.max(maxy, p.y); }
  }
  for (const p of [...r.points, r.start]) { minx = Math.min(minx, p.x); maxx = Math.max(maxx, p.x); miny = Math.min(miny, p.y); maxy = Math.max(maxy, p.y); }
  const pad = 6;
  minx -= pad; maxx += pad; miny -= pad; maxy += pad;
  const ext = Math.max(maxx - minx, maxy - miny);
  const S = Math.min(14, 1800 / ext);
  const fr: Frame2 = { minx, maxy, S, W: (maxx - minx) * S, H: (maxy - miny) * S };
  const zr = Math.max(1e-6, r.zmax - r.zmin);
  const out: string[] = [];
  const mk = (s: string): void => { out.push(s); };

  // Floors: one path per (reached?, 1 m height bucket); polygons under 0.04 m^2 dropped.
  const area = (pts: Vec3[]): number => { let a = 0; for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; a += p.x * q.y - q.x * p.y; } return Math.abs(a) / 2; };
  const buckets = new Map<string, { d: string[]; z0: number; z1: number; reached: boolean; z: number }>();
  const floorsByCell = new Map<number, number>();
  for (const { cell, f, z } of polys.sort((a, b) => a.z - b.z)) {
    if (area(f.pts) < 0.04) continue;
    const reached = r.reached.has(cell) || !r.reached.size;
    const zb = Math.round(z);
    const k = `${reached ? 1 : 0}|${zb}`;
    let b = buckets.get(k);
    if (!b) buckets.set(k, b = { d: [], z0: Infinity, z1: -Infinity, reached, z: zb });
    b.d.push('M' + f.pts.map((p) => `${f1(X(fr, p.x))} ${f1(Y(fr, p.y))}`).join('L') + 'Z');
    for (const p of f.pts) { b.z0 = Math.min(b.z0, p.z); b.z1 = Math.max(b.z1, p.z); }
    floorsByCell.set(cell, (floorsByCell.get(cell) ?? 0) + 1);
  }
  const id = `m${idx}`;
  mk(`<svg id="${id}" class="map" viewBox="0 0 ${f0(fr.W)} ${f0(fr.H)}" width="${f0(fr.W)}" height="${f0(fr.H)}" xmlns="http://www.w3.org/2000/svg" font-family="system-ui,sans-serif">`);
  mk(`<defs><pattern id="${id}h" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="#d9d9d9"/><line x1="0" y1="0" x2="0" y2="6" stroke="#d6453d" stroke-width="2.2"/></pattern></defs>`);
  mk(`<rect width="100%" height="100%" fill="#fbfaf7"/>`);
  mk(`<g class="floors">`);
  const lows = [...buckets.values()].sort((a, b) => (a.reached === b.reached ? a.z - b.z : a.reached ? 1 : -1));
  for (const b of lows) {
    const fill = b.reached ? lerpColor(FLOOR_RAMP, (b.z - r.zmin) / zr) : `url(#${id}h)`;
    mk(`<path class="z" data-z0="${f1(b.z0)}" data-z1="${f1(b.z1)}" d="${b.d.join('')}" fill="${fill}" stroke="${b.reached ? '#33405a' : '#b04038'}" stroke-opacity="${b.reached ? 0.35 : 0.5}" stroke-width="0.4"/>`);
  }
  mk(`</g>`);

  // Doors / openings.
  const dseen = new Set<string>();
  mk(`<g class="doors">`);
  const mr = Math.max(2.6, Math.min(5, 1.1 * S));
  for (const list of g.doors.values()) for (const d of list) {
    const k = d.b === 0xffff ? `${d.a}:out:${d.at.x.toFixed(1)}` : (d.a < d.b ? `${d.a}:${d.b}` : `${d.b}:${d.a}`) + `:${d.at.z.toFixed(1)}`;
    if (dseen.has(k)) continue;
    dseen.add(k);
    const cx = X(fr, d.at.x), cy = Y(fr, d.at.y), z = d.bottom ?? d.at.z;
    if (d.b === 0xffff) { mk(`<rect class="z" data-z0="${f1(z)}" data-z1="${f1(z)}" x="${f1(cx - mr)}" y="${f1(cy - mr)}" width="${f1(2 * mr)}" height="${f1(2 * mr)}" fill="#2b7bd6" stroke="#fff" stroke-width="0.8"><title>outside doorway, cell 0x${hex(d.a)}</title></rect>`); continue; }
    if (d.below !== undefined) {
      if (d.climb) mk(`<path class="z" data-z0="${f1(d.at.z)}" data-z1="${f1(d.at.z)}" d="M${f1(cx)} ${f1(cy - mr)}L${f1(cx + mr)} ${f1(cy + mr * 0.8)}L${f1(cx - mr)} ${f1(cy + mr * 0.8)}Z" fill="#27a05a" stroke="#fff" stroke-width="0.7"><title>stair/ramp opening, z ${f1(d.at.z)}</title></path>`);
      else if (openingKind(g, d) === 'sky') mk(`<circle class="z" data-z0="${f1(d.at.z)}" data-z1="${f1(d.at.z)}" cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(mr * 0.55)}" fill="none" stroke="#6b7a90" stroke-width="1"><title>open ceiling onto floorless air, z ${f1(d.at.z)}</title></circle>`);
      else mk(`<path class="z" data-z0="${f1(d.at.z)}" data-z1="${f1(d.at.z)}" d="M${f1(cx - mr)} ${f1(cy - mr)}L${f1(cx + mr)} ${f1(cy + mr)}M${f1(cx + mr)} ${f1(cy - mr)}L${f1(cx - mr)} ${f1(cy + mr)}" stroke="#d6453d" stroke-width="1.6" fill="none"><title>pit/drop opening, z ${f1(d.at.z)}${d.landing != null ? ' falls to ' + f1(d.landing) : ''}</title></path>`);
    } else {
      const h = Math.hypot(d.normal.x, d.normal.y) || 1;
      const tx = -d.normal.y / h, ty = d.normal.x / h, half = Math.max(1.0, 0.9) * S;
      mk(`<line class="z" data-z0="${f1(z)}" data-z1="${f1(z)}" x1="${f1(cx - tx * half)}" y1="${f1(cy + ty * half)}" x2="${f1(cx + tx * half)}" y2="${f1(cy - ty * half)}" stroke="#1d1d1d" stroke-opacity="0.75" stroke-width="1.6"/>`);
    }
  }
  mk(`</g>`);

  // Portals + clearance.
  mk(`<g class="portals">`);
  for (const p of r.portals) {
    const cx = X(fr, p.x), cy = Y(fr, p.y);
    mk(`<circle class="z" data-z0="${f1(p.z)}" data-z1="${f1(p.z)}" cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(TOUR_PORTAL_CLEAR_M * S)}" fill="#9b4dca" fill-opacity="0.10" stroke="#9b4dca" stroke-width="0.7" stroke-dasharray="3 2"/>`);
    mk(`<path class="z" data-z0="${f1(p.z)}" data-z1="${f1(p.z)}" d="M${f1(cx)} ${f1(cy - mr * 1.3)}L${f1(cx + mr * 1.1)} ${f1(cy)}L${f1(cx)} ${f1(cy + mr * 1.3)}L${f1(cx - mr * 1.1)} ${f1(cy)}Z" fill="#9b4dca" stroke="#fff" stroke-width="0.8"><title>static portal, z ${f1(p.z)}</title></path>`);
  }
  mk(`</g>`);

  // Legs: white halo, then colour by progress through the lap.
  const lapLen = r.legs.reduce((s, l) => s + l.len, 0) || 1;
  mk(`<g class="legs">`);
  let acc = 0;
  const lw = Math.max(1.6, Math.min(4, 0.5 * S + 1));
  const drawLeg = (l: Leg, c0: number, c1: number | null, dash = false): void => {
    for (let i = 1; i < l.path.length; i++) {
      const a = l.path[i - 1], b = l.path[i];
      const t = c1 === null ? 0 : c0 + (c1 - c0) * ((i - 0.5) / (l.path.length - 1));
      const col = c1 === null ? '#444' : lerpColor(LEG_RAMP, t);
      const z0 = Math.min(a.z, b.z), z1 = Math.max(a.z, b.z);
      const xy = `x1="${f1(X(fr, a.x))}" y1="${f1(Y(fr, a.y))}" x2="${f1(X(fr, b.x))}" y2="${f1(Y(fr, b.y))}"`;
      out.push(`<line class="z halo" data-z0="${f1(z0)}" data-z1="${f1(z1)}" ${xy} stroke="#fff" stroke-opacity="0.85" stroke-width="${f1(lw + 2)}" stroke-linecap="round"/>`);
      out.push(`<line class="z" data-z0="${f1(z0)}" data-z1="${f1(z1)}" ${xy} stroke="${col}" stroke-opacity="0.92" stroke-width="${f1(lw)}" stroke-linecap="round"${dash ? ' stroke-dasharray="4 3"' : ''}${l.failed ? ' stroke-dasharray="2 4"' : ''}/>`);
    }
  };
  for (const l of r.legs) {
    const c0 = acc / lapLen; acc += l.len; const c1 = acc / lapLen;
    drawLeg(l, c0, c1);
  }
  if (r.approach) drawLeg(r.approach, 0, null, true);
  mk(`</g>`);

  // Straight line in visit order (thin).
  if (r.points.length > 1) {
    mk(`<g class="straight"><polyline class="z" data-z0="${f1(r.zmin)}" data-z1="${f1(r.zmax)}" fill="none" stroke="#111" stroke-opacity="0.6" stroke-width="0.7" points="${r.points.concat([r.points[0]]).map((p) => `${f1(X(fr, p.x))},${f1(Y(fr, p.y))}`).join(' ')}"/></g>`);
  }

  // Points.
  const pr = Math.max(3.6, Math.min(8, 1.3 * S + 2.2));
  mk(`<g class="points" font-size="${f1(pr * 1.15)}" text-anchor="middle">`);
  r.points.forEach((p, i) => {
    const cx = X(fr, p.x), cy = Y(fr, p.y), first = i === r.firstIdx;
    mk(`<g class="z" data-z0="${f1(p.z)}" data-z1="${f1(p.z)}"><circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(pr)}" fill="${first ? '#ffe45c' : '#fff'}" stroke="#111" stroke-width="${first ? 1.6 : 0.9}"/><text x="${f1(cx)}" y="${f1(cy + pr * 0.38)}" fill="#111">${i + 1}</text><title>point ${i + 1}: cell 0x${hex(r.pointCells[i])}, (${f1(p.x)}, ${f1(p.y)}, z ${f1(p.z)})</title></g>`);
  });
  mk(`</g>`);

  // Start.
  const sx = X(fr, r.start.x), sy = Y(fr, r.start.y), sr = pr * 1.7;
  const star = Array.from({ length: 10 }, (_, k) => { const a = -Math.PI / 2 + k * Math.PI / 5, rr = k % 2 ? sr * 0.45 : sr; return `${f1(sx + rr * Math.cos(a))},${f1(sy + rr * Math.sin(a))}`; }).join(' ');
  mk(`<polygon class="z" data-z0="${f1(r.start.z)}" data-z1="${f1(r.start.z)}" points="${star}" fill="#ff3b30" stroke="#fff" stroke-width="1.2"><title>arrival / start, cell 0x${hex(r.startCell)}</title></polygon>`);
  // Scale bar (50 m or 20 m).
  const bar = ext > 400 ? 100 : ext > 150 ? 50 : 20;
  mk(`<g transform="translate(14 ${f0(fr.H - 16)})"><line x1="0" y1="0" x2="${f1(bar * S)}" y2="0" stroke="#111" stroke-width="2"/><text x="0" y="-5" font-size="11" fill="#111">${bar} m</text></g>`);
  mk(`<g transform="translate(${f0(fr.W - 26)} 26)" font-size="12" fill="#111" text-anchor="middle"><path d="M0 -14L6 4L0 0L-6 4Z" fill="#111"/><text x="0" y="18">N</text></g>`);
  mk(`</svg>`);
  return out.join('\n');
}

function notesFor(r: DungeonResult): string[] {
  const n: string[] = [];
  const nonAir = r.floorCells.length;
  const reachedFloor = [...r.reached].filter((c) => !r.g.airCells?.has(c)).length;
  if (r.refused) { n.push(`<b>Patrol refuses here</b> (${r.refused}): only ${reachedFloor} of ${nonAir} floor cells are reachable from the arrival point without a drop, so the player gets the "tour too small" line and nothing starts.`); return n; }
  if (reachedFloor < 0.5 * nonAir) n.push(`<b>Only ${pct(reachedFloor, nonAir)} of the floor cells are in the tour</b> (${reachedFloor} of ${nonAir}): the rest sit below pits or are cut off by no-drop. The hatched red cells are never visited; a player standing at the arrival point is patrolling a fraction of the dungeon.`);
  if (r.points.length >= TOUR_MAX_POINTS) n.push(`<b>The ${TOUR_MAX_POINTS}-point cap is hit</b>: the depth-first order stops there, so ${[...r.reached].filter((c) => !r.g.airCells?.has(c)).length - r.points.length > 0 ? 'later cells in the order get no point at all' : 'part of the reached area gets no point'}. The tour is a lap of the first ~${f0(r.legs.reduce((s, l) => s + l.len, 0))} m of the depth-first order, not of the dungeon.`);
  const ok = r.legs.filter((l) => !l.failed && l.straight > 3);
  const long = ok.filter((l) => l.len / l.straight >= 3);
  if (long.length) {
    const w = [...long].sort((a, b) => b.len - a.len)[0];
    n.push(`<b>${long.length} of ${r.legs.length} legs walk 3x or more their straight distance</b>; the longest of them is point ${w.from + 1} to ${w.to + 1}: ${f0(w.len)} m of walking for ${f0(w.straight)} m apart${w.to === r.legs[r.legs.length - 1]?.to && w.from === r.legs[r.legs.length - 1]?.from ? ' (the lap-closing leg back to the start of the cycle)' : ''}. Consecutive depth-first points are not neighbours once the order backtracks out of a branch.`);
  }
  const rw = Number(String(r.metrics['re-walked corridor (m, %)']).split(', ')[1]?.replace('%', ''));
  if (rw >= 25) n.push(`<b>${rw}% of the lap re-walks corridor an earlier leg of the same lap already used</b>: the depth-first order visits a branch and comes back through the same door.`);
  const off = Number(r.metrics['leg length with no floor within 1.5 m (m)']);
  if (off >= 5) n.push(`<b>${off} m of leg has no walkable floor within 1.5 m of its height</b>: the door-to-door line cuts across something that is not floor (a corner of a non-convex room, a void, or a ramp the chord ignores). Walls are not in the graph, so this is a proxy.`);
  const failed = r.legs.filter((l) => l.failed).length;
  if (failed) n.push(`<b>${failed} legs found no route</b> (drawn as dotted straight lines): the engine would report a failed walk and move on to the next point.`);
  return n;
}

// ------------------------------------------------------------------------------------------------ overworld

const LB = 192;
/** The outdoor spot: where a player stands when Patrol is turned on (global metres, x east / y north). */
interface OverworldSpec { name: string; lbx: number; lby: number; lx: number; ly: number; why: string }
let OVERWORLD: OverworldSpec = {
  name: 'Open fields south of Holtburg', lbx: 0xa9, lby: 0xb3, lx: 100, ly: 60,
  why: 'Open grass on a gentle hillside about 130 m south of the Holtburg buildings (landblock 0xA9B3): the ground new characters hunt on.',
};
/** A second spot, the town edge, drawn as an extra to show what a flagged point looks like. */
const OVERWORLD_EDGE: OverworldSpec = {
  name: 'South edge of Holtburg town', lbx: 0xa9, lby: 0xb4, lx: 60, ly: 20,
  why: 'Same ring generator at the south edge of the town (landblock 0xA9B4), where houses stand inside the 28 m ring.',
};

if (OW_ARG) {
  const m = /^([0-9a-f]{4}):(-?[\d.]+),(-?[\d.]+)$/i.exec(OW_ARG)!;
  OVERWORLD = { ...OVERWORLD, lbx: parseInt(m[1].slice(0, 2), 16), lby: parseInt(m[1].slice(2), 16), lx: Number(m[2]), ly: Number(m[3]) };
}

function crc32(buf: Uint8Array): number {
  let c: number, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function png(rgba: Uint8Array, w: number, h: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1); }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/** Every polygon (3D, landblock frame) a model draws: GfxObj physics polygons, or a Setup's parts at its placement. */
function modelPolys(portalDb: DatDatabase, id: number, at: { origin: Vec3; orientation: { w: number; x: number; y: number; z: number } }): Vec3[][] {
  const out: Vec3[][] = [];
  const add = (gid: number, part: typeof at | null): void => {
    const data = portalDb.getFileData(gid);
    if (!data) return;
    let gfx: GfxObj;
    try { gfx = new GfxObj(new DatReader(data)); } catch { return; }
    const verts = gfx.vertexArray?.vertices;
    if (!verts) return;
    for (const poly of gfx.physicsPolygons.values()) {
      if (poly.vertexIndices.length < 3) continue;
      out.push(poly.vertexIndices.map((vi) => { const o = verts.get(vi)!.origin; return frameToParent(at as never, part ? frameToParent(part as never, o) : o); }));
    }
  };
  const kind = id >>> 24;
  if (kind === 0x01) add(id, null);
  else if (kind === 0x02) {
    const data = portalDb.getFileData(id);
    if (!data) return out;
    let setup: SetupModel;
    try { setup = new SetupModel(new DatReader(data)); } catch { return out; }
    const placement = placementFrameOf(setup);
    setup.parts.forEach((gid: number, i: number) => add(gid, (placement?.frames[i] ?? null) as never));
  }
  return out;
}

const FLOOR_Z = TerrainCollision.ACE_FLOOR_Z;
const BODY_R = 0.48;

interface Blocker { kind: 'building' | 'static'; poly: Vec3[]; zmin: number; zmax: number; walkable: boolean }
interface RingFlag { i: number; reasons: string[] }
interface OverworldResult {
  spec: OverworldSpec; anchor: { x: number; y: number }; ring: Array<{ x: number; y: number }>; png: string; frame: Frame2 & { x0: number; y0: number; x1: number; y1: number };
  blockers: Blocker[]; flags: RingFlag[]; metrics: Record<string, string | number>; chordStats: Array<{ steep: number; water: number; blocked: number; len: number }>;
  coordsText: string; terrain: TerrainCollision; notes: string[];
}

function analyseOverworld(spec: OverworldSpec, cellDb: DatDatabase, portalDb: DatDatabase, region: RegionDesc, withSurvey = true): OverworldResult {
  const lht = region.landDefs.landHeightTable as ArrayLike<number>;
  const terrain = new TerrainCollision(), water = new WaterMap();
  const terrainColors = region.terrainInfo.terrainTypes.map((t: { terrainColor: number }): [number, number, number] => { const c = t.terrainColor >>> 0; return [(c >>> 16) & 255, (c >>> 8) & 255, c & 255]; });
  const words = new Map<number, number[]>();
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
    const bx = spec.lbx + dx, by = spec.lby + dy;
    const d = cellDb.getFileData(((bx << 24) | (by << 16) | 0xffff) >>> 0);
    if (!d) continue;
    const lb = CellLandblock.read(new DatReader(d));
    terrain.setLandblock(bx, by, { heights: Array.from({ length: 81 }, (_, i) => lht[lb.heights[i]]), blockX: bx, blockY: by });
    words.set((bx << 8) | by, lb.terrain);
    const corners: number[] = [];
    for (let cx = 0; cx < 8; cx++) for (let cy = 0; cy < 8; cy++) {
      const w = (x: number, y: number): number => (lb.terrain[x * 9 + y] & 0x7f) >> 2;
      corners.push(w(cx, cy), w(cx + 1, cy), w(cx + 1, cy + 1), w(cx, cy + 1));
    }
    water.setLandblock(bx, by, corners);
  }
  const anchor = { x: spec.lbx * LB + spec.lx, y: spec.lby * LB + spec.ly };
  const ring = patrolRing(anchor);
  // Blockers: this and the 8 neighbouring landblocks' buildings and statics.
  const blockers: Blocker[] = [];
  let nStatics = 0, nBuildings = 0;
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
    const bx = spec.lbx + dx, by = spec.lby + dy;
    const d = cellDb.getFileData(((bx << 24) | (by << 16) | 0xfffe) >>> 0);
    if (!d) continue;
    let info: LandblockInfo;
    try { info = new LandblockInfo(new DatReader(d)); } catch { continue; }
    const off = { x: bx * LB, y: by * LB, z: 0 };
    const addAll = (id: number, frame: { origin: Vec3; orientation: { w: number; x: number; y: number; z: number } }, kind: Blocker['kind']): void => {
      for (const poly of modelPolys(portalDb, id, frame)) {
        const pts = poly.map((p) => ({ x: p.x + off.x, y: p.y + off.y, z: p.z }));
        let nx = 0, ny = 0, nz = 0;
        for (let j = 0; j < pts.length; j++) { const c = pts[j], n = pts[(j + 1) % pts.length]; nx += (c.y - n.y) * (c.z + n.z); ny += (c.z - n.z) * (c.x + n.x); nz += (c.x - n.x) * (c.y + n.y); }
        const l = Math.hypot(nx, ny, nz) || 1;
        blockers.push({ kind, poly: pts, zmin: Math.min(...pts.map((p) => p.z)), zmax: Math.max(...pts.map((p) => p.z)), walkable: Math.abs(nz / l) >= FLOOR_Z });
      }
    };
    for (const b of info.buildings) { nBuildings++; addAll(b.modelId, b.frame, 'building'); }
    for (const o of info.objects) { nStatics++; addAll(o.id, o.frame, 'static'); }
  }
  // Ground height of a blocker's vertices: z above the terrain under them.
  const ground = (x: number, y: number): number => terrain.getHeightAt(x, y) ?? 0;
  // Keep only what a standing body meets: a polygon whose lowest point is within 1.8 m of the ground and whose top is
  // > 0.5 m above it, that is not a walkable surface (a step, a ramp); and every building polygon (its footprint).
  const meets = (b: Blocker): boolean => {
    const cx = b.poly.reduce((s, p) => s + p.x, 0) / b.poly.length, cy = b.poly.reduce((s, p) => s + p.y, 0) / b.poly.length;
    const g = ground(cx, cy);
    if (b.kind === 'building') return b.zmax > g + 0.5;
    return !b.walkable && b.zmin < g + 1.8 && b.zmax > g + 0.5;
  };
  const kept = blockers.filter(meets);
  const inPoly = (pts: Vec3[], x: number, y: number): boolean => { let c = false; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) if ((pts[i].y > y) !== (pts[j].y > y) && x < (pts[j].x - pts[i].x) * (y - pts[i].y) / (pts[j].y - pts[i].y) + pts[i].x) c = !c; return c; };
  const segDist = (px: number, py: number, a: Vec3, b: Vec3): number => {
    const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / l2)) : 0;
    return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
  };
  const blockedAt = (x: number, y: number): 'building' | 'static' | null => {
    for (const b of kept) {
      let mnx = Infinity, mxx = -Infinity, mny = Infinity, mxy = -Infinity;
      for (const p of b.poly) { mnx = Math.min(mnx, p.x); mxx = Math.max(mxx, p.x); mny = Math.min(mny, p.y); mxy = Math.max(mxy, p.y); }
      if (x < mnx - BODY_R || x > mxx + BODY_R || y < mny - BODY_R || y > mxy + BODY_R) continue;
      if (inPoly(b.poly, x, y)) return b.kind;
      if (b.kind === 'static') for (let i = 0; i < b.poly.length; i++) if (segDist(x, y, b.poly[i], b.poly[(i + 1) % b.poly.length]) < BODY_R) return 'static';
    }
    return null;
  };
  const classify = (x: number, y: number): string[] => {
    const r: string[] = [];
    const n = terrain.getTriangleNormalAt(x, y);
    if (!n) r.push('off the loaded map');
    else if (n.y < FLOOR_Z) r.push(`too steep (${(Math.acos(n.y) * 180 / Math.PI).toFixed(0)} deg, limit ${(Math.acos(FLOOR_Z) * 180 / Math.PI).toFixed(0)})`);
    const wt = water.cellWaterTypeAt(x, y);
    if (wt === LandWaterType.EntirelyWater) r.push('water (fully flooded cell)');
    else if (wt === LandWaterType.PartiallyWater) r.push(`water edge (wading depth ${water.waterDepthAt(x, y).toFixed(2)} m)`);
    const b = blockedAt(x, y);
    if (b === 'building') r.push('inside a building footprint');
    else if (b === 'static') r.push('against a static object (within body radius)');
    return r;
  };
  const flags: RingFlag[] = ring.map((p, i) => ({ i, reasons: classify(p.x, p.y) })).filter((f) => f.reasons.length);
  // Survey: the same ring on a 12 m grid of walkable anchors across the 3x3 landblocks (40 m in from the loaded edge).
  const grid = { n: 0, withFlag: 0, flagged: [0, 0, 0, 0, 0, 0, 0, 0, 0], steep: 0, water: 0, blocked: 0, wet: 0 };
  if (withSurvey) for (let ax = (spec.lbx - 1) * LB + 40; ax <= (spec.lbx + 2) * LB - 40; ax += 12) for (let ay = (spec.lby - 1) * LB + 40; ay <= (spec.lby + 2) * LB - 40; ay += 12) {
    if (classify(ax, ay).length) continue; // the character stands somewhere walkable, dry and clear
    const fl2 = patrolRing({ x: ax, y: ay }).map((p) => classify(p.x, p.y));
    const bad = fl2.filter((r) => r.length);
    grid.n++; grid.flagged[bad.length]++; if (bad.length) grid.withFlag++;
    if (bad.some((r) => r.some((t) => t.startsWith('too steep')))) grid.steep++;
    if (bad.some((r) => r.some((t) => t.startsWith('water (fully')))) grid.water++;
    if (bad.some((r) => r.some((t) => t.startsWith('water edge')))) grid.wet++;
    if (bad.some((r) => r.some((t) => t.startsWith('inside') || t.startsWith('against')))) grid.blocked++;
  }
  // Chords: the straight line between consecutive ring points, sampled every 0.5 m.
  const chordStats: OverworldResult['chordStats'] = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length], len = Math.hypot(b.x - a.x, b.y - a.y), n = Math.ceil(len / 0.5);
    let steep = 0, wat = 0, blk = 0;
    for (let k = 0; k <= n; k++) {
      const x = a.x + (b.x - a.x) * k / n, y = a.y + (b.y - a.y) * k / n;
      const nn = terrain.getTriangleNormalAt(x, y);
      if (nn && nn.y < FLOOR_Z) steep += len / n;
      if (water.cellWaterTypeAt(x, y) === LandWaterType.EntirelyWater) wat += len / n;
      if (blockedAt(x, y)) blk += len / n;
    }
    chordStats.push({ steep, water: wat, blocked: blk, len });
  }
  // Raster: +-85 m around the anchor, 5 px/m.
  const R = OW_R, PXM = OW_PX, N = Math.round(2 * R * PXM);
  const x0 = anchor.x - R, y1 = anchor.y + R;
  const img = new Uint8Array(N * N * 4);
  const L = [-1, 1, Math.SQRT2], Ll = Math.hypot(...L);
  const innerR2 = PATROL_RADIUS_M * PATROL_RADIUS_M;
  const hgt = new Float32Array(N * N);
  let steepIn = 0, waterIn = 0, blockedIn = 0, inHold = 0;
  for (let py = 0; py < N; py++) for (let px = 0; px < N; px++) {
    const x = x0 + (px + 0.5) / PXM, y = y1 - (py + 0.5) / PXM;
    const n = terrain.getTriangleNormalAt(x, y);
    const o = (py * N + px) * 4;
    hgt[py * N + px] = terrain.getHeightAt(x, y) ?? 0;
    if (!n) { img[o] = 40; img[o + 1] = 40; img[o + 2] = 60; img[o + 3] = 255; continue; }
    // Terrain colour: bilinear over the cell's four corner types (AC blends the corner textures).
    const bx = Math.floor(x / LB), by = Math.floor(y / LB), w = words.get((bx << 8) | by);
    const gx = (x - bx * LB) / 24, gy = (y - by * LB) / 24, cx0 = Math.min(7, Math.floor(gx)), cy0 = Math.min(7, Math.floor(gy)), fx = gx - cx0, fy = gy - cy0;
    const at = (cx: number, cy: number): [number, number, number] => terrainColors[w ? ((w[cx * 9 + cy] & 0x7f) >> 2) : 0] ?? [120, 120, 120];
    const c00 = at(cx0, cy0), c10 = at(cx0 + 1, cy0), c01 = at(cx0, cy0 + 1), c11 = at(cx0 + 1, cy0 + 1);
    const mix = (k: number): number => (c00[k] * (1 - fx) + c10[k] * fx) * (1 - fy) + (c01[k] * (1 - fx) + c11[k] * fx) * fy;
    let r = mix(0), g = mix(1), b = mix(2);
    // desaturate toward luminance so overlays read
    const lum = 0.3 * r + 0.59 * g + 0.11 * b;
    r = r * 0.6 + lum * 0.4; g = g * 0.6 + lum * 0.4; b = b * 0.6 + lum * 0.4;
    const d = (n.x * L[0] + n.z * L[1] + n.y * L[2]) / Ll;
    const shade = Math.max(0.5, Math.min(1.3, 0.78 + (d - 0.707) * 1.9));
    r *= shade; g *= shade; b *= shade;
    const steep = n.y < FLOOR_Z;
    const wt = water.cellWaterTypeAt(x, y);
    if (wt === LandWaterType.EntirelyWater) { r = r * 0.35 + 40 * 0.65; g = g * 0.35 + 110 * 0.65; b = b * 0.35 + 190 * 0.65; }
    else if (wt === LandWaterType.PartiallyWater) { r = r * 0.6 + 70 * 0.4; g = g * 0.6 + 130 * 0.4; b = b * 0.6 + 190 * 0.4; }
    if (steep) { r = r * 0.55 + 210 * 0.45; g = g * 0.55 + 60 * 0.45; b = b * 0.55 + 50 * 0.45; }
    img[o] = Math.max(0, Math.min(255, r)); img[o + 1] = Math.max(0, Math.min(255, g)); img[o + 2] = Math.max(0, Math.min(255, b)); img[o + 3] = 255;
    if ((x - anchor.x) ** 2 + (y - anchor.y) ** 2 <= innerR2 && (px % 5 === 0) && (py % 5 === 0)) {
      inHold++; if (steep) steepIn++; if (wt === LandWaterType.EntirelyWater) waterIn++; if (blockedAt(x, y)) blockedIn++;
    }
  }
  // Contours every 2 m: a pixel whose 2 m band differs from its right or lower neighbour is darkened.
  for (let py = 0; py < N - 1; py++) for (let px = 0; px < N - 1; px++) {
    const b = Math.floor(hgt[py * N + px] / 2);
    if (b !== Math.floor(hgt[py * N + px + 1] / 2) || b !== Math.floor(hgt[(py + 1) * N + px] / 2)) { const o = (py * N + px) * 4; img[o] *= 0.72; img[o + 1] *= 0.72; img[o + 2] *= 0.72; }
  }
  const sum = (k: 'steep' | 'water' | 'blocked'): number => chordStats.reduce((s, c) => s + c[k], 0);
  const lenAll = chordStats.reduce((s, c) => s + c.len, 0);
  const ground0 = ground(anchor.x, anchor.y);
  const hs = ring.map((p) => ground(p.x, p.y));
  const metrics: Record<string, string | number> = {
    'anchor (global m)': `${f1(anchor.x)}, ${f1(anchor.y)} (landblock 0x${hex((spec.lbx << 8) | spec.lby, 4)} local ${spec.lx}, ${spec.ly}); ${mapCoordsText(anchor)}`,
    'ring': `${RING_POINTS} points on ${RING_RADIUS_M} m, first due north, clockwise; hold radius ${PATROL_RADIUS_M} m`,
    'ring points flagged': `${flags.length} of ${RING_POINTS}`,
    'ring terrain height range (m)': `${f1(Math.min(...hs, ground0))} to ${f1(Math.max(...hs, ground0))} (anchor ${f1(ground0)})`,
    'chord length (ring perimeter, m)': f0(lenAll),
    'chord m too steep / fully flooded / blocked': `${f1(sum('steep'))} / ${f1(sum('water'))} / ${f1(sum('blocked'))}`,
    'hold circle (40 m) area sampled 1 per 1 m^2': `${inHold} samples: ${pct(steepIn, inHold)} too steep, ${pct(waterIn, inHold)} fully flooded, ${pct(blockedIn, inHold)} blocked by a building/static`,
    'buildings / statics read in 3x3 landblocks': `${nBuildings} / ${nStatics}`,
    ...(withSurvey ? {
      'SURVEY: walkable anchors on a 12 m grid in the 3x3 landblocks': `${grid.n}; ${grid.withFlag} (${pct(grid.withFlag, grid.n)}) have at least one flagged ring point`,
      'SURVEY: flagged points per ring (0..8)': grid.flagged.join(' / '),
      'SURVEY: rings with a point too steep / in a fully flooded cell / at a water edge / blocked': `${grid.steep} / ${grid.water} / ${grid.wet} / ${grid.blocked}`,
    } : {}),
  };
  const frame = { minx: x0, maxy: y1, S: PXM, W: N, H: N, x0, y0: anchor.y - R, x1: anchor.x + R, y1 };
  return {
    spec, anchor, ring, png: 'data:image/png;base64,' + png(img, N, N).toString('base64'), frame, blockers: kept, flags, metrics, chordStats,
    coordsText: mapCoordsText(anchor), terrain, notes: [],
  };
}

function renderOverworld(o: OverworldResult, id: string): string {
  const f = o.frame as Frame2;
  const out: string[] = [];
  const mk = (s: string): void => { out.push(s); };
  const dpath = (polys: Vec3[][]): string => polys.map((p) => 'M' + p.map((q) => `${f1(X(f, q.x))} ${f1(Y(f, q.y))}`).join('L') + 'Z').join('');
  const inView = (p: Vec3[]): boolean => p.some((q) => q.x > o.frame.x0 - 5 && q.x < o.frame.x1 + 5 && q.y > o.frame.y0 - 5 && q.y < o.frame.y1 + 5);
  const bl = o.blockers.filter((b) => inView(b.poly));
  mk(`<svg id="${id}" class="map" viewBox="0 0 ${f0(f.W)} ${f0(f.H)}" width="${f0(f.W)}" height="${f0(f.H)}" xmlns="http://www.w3.org/2000/svg" font-family="system-ui,sans-serif">`);
  mk(`<image href="${o.png}" width="${f0(f.W)}" height="${f0(f.H)}" style="image-rendering:pixelated"/>`);
  mk(`<g opacity="0.55"><path d="${dpath(bl.filter((b) => b.kind === 'building').map((b) => b.poly))}" fill="#7a4a2a" stroke="#3a2210" stroke-width="0.6"/></g>`);
  mk(`<g opacity="0.8"><path d="${dpath(bl.filter((b) => b.kind === 'static').map((b) => b.poly))}" fill="#1f2d1f" stroke="#10200f" stroke-width="0.8"/></g>`);
  const ax = X(f, o.anchor.x), ay = Y(f, o.anchor.y);
  mk(`<circle cx="${f1(ax)}" cy="${f1(ay)}" r="${f1(PATROL_RADIUS_M * f.S)}" fill="#ffffff" fill-opacity="0.06" stroke="#fff" stroke-width="2.2" stroke-dasharray="10 6"/>`);
  mk(`<circle cx="${f1(ax)}" cy="${f1(ay)}" r="${f1(RING_RADIUS_M * f.S)}" fill="none" stroke="#fff" stroke-opacity="0.5" stroke-width="1" stroke-dasharray="2 4"/>`);
  const total = o.chordStats.length;
  o.ring.forEach((p, i) => {
    const q = o.ring[(i + 1) % total];
    const c0 = lerpColor(LEG_RAMP, i / total);
    mk(`<line x1="${f1(X(f, p.x))}" y1="${f1(Y(f, p.y))}" x2="${f1(X(f, q.x))}" y2="${f1(Y(f, q.y))}" stroke="#fff" stroke-opacity="0.9" stroke-width="7" stroke-linecap="round"/>`);
    mk(`<line x1="${f1(X(f, p.x))}" y1="${f1(Y(f, p.y))}" x2="${f1(X(f, q.x))}" y2="${f1(Y(f, q.y))}" stroke="${c0}" stroke-width="4" stroke-linecap="round"/>`);
  });
  o.ring.forEach((p, i) => {
    const flag = o.flags.find((x) => x.i === i);
    const cx = X(f, p.x), cy = Y(f, p.y);
    mk(`<g><circle cx="${f1(cx)}" cy="${f1(cy)}" r="12" fill="${flag ? '#ffd0cc' : '#fff'}" stroke="${flag ? '#d6180b' : '#111'}" stroke-width="${flag ? 3 : 1.5}"/><text x="${f1(cx)}" y="${f1(cy + 4.5)}" font-size="13" font-weight="700" text-anchor="middle" fill="#111">${i + 1}</text><title>ring point ${i + 1}: (${f1(p.x)}, ${f1(p.y)})${flag ? ' - ' + flag.reasons.join('; ') : ' - clear'}</title></g>`);
    if (flag) mk(`<path d="M${f1(cx - 9)} ${f1(cy - 9)}L${f1(cx + 9)} ${f1(cy + 9)}M${f1(cx + 9)} ${f1(cy - 9)}L${f1(cx - 9)} ${f1(cy + 9)}" stroke="#d6180b" stroke-width="2.4"/>`);
  });
  const sr = 15, star = Array.from({ length: 10 }, (_, k) => { const a = -Math.PI / 2 + k * Math.PI / 5, rr = k % 2 ? sr * 0.45 : sr; return `${f1(ax + rr * Math.cos(a))},${f1(ay + rr * Math.sin(a))}`; }).join(' ');
  mk(`<polygon points="${star}" fill="#ff3b30" stroke="#fff" stroke-width="1.5"><title>anchor</title></polygon>`);
  mk(`<g transform="translate(16 ${f0(f.H - 18)})"><line x1="0" y1="0" x2="${50 * f.S}" y2="0" stroke="#fff" stroke-width="4"/><line x1="0" y1="0" x2="${50 * f.S}" y2="0" stroke="#111" stroke-width="2"/><text x="0" y="-7" font-size="13" fill="#fff" stroke="#000" stroke-width="3" paint-order="stroke">50 m</text></g>`);
  mk(`<g transform="translate(${f0(f.W - 30)} 30)" font-size="14" fill="#fff" stroke="#000" stroke-width="3" paint-order="stroke" text-anchor="middle"><path d="M0 -16L7 5L0 0L-7 5Z" fill="#fff" stroke="#000" stroke-width="1.5"/><text x="0" y="22">N</text></g>`);
  mk(`</svg>`);
  return out.join('\n');
}

// ------------------------------------------------------------------------------------------------ survey of every dungeon arrival

interface SurveyRow { lb: number; name: string; floorCells: number; reached: number; pts: number | 'too-small' | 'incomplete'; points: number }
function survey(cellDb: DatDatabase, portalDb: DatDatabase, lht: ArrayLike<number>): SurveyRow[] {
  if (NO_DB) return [];
  const dests = sql(`select p.obj_Cell_Id,p.origin_X,p.origin_Y,p.origin_Z,ifnull((select s.value from weenie_properties_string s where s.object_Id=p.object_Id and s.type=1),'') from weenie_properties_position p join weenie w on w.class_Id=p.object_Id where p.position_Type=2 and w.type=7 and (p.obj_Cell_Id & 65535)>=256 order by p.obj_Cell_Id`)
    .map((r) => ({ cell: Number(r[0]) >>> 0, x: Number(r[1]), y: Number(r[2]), z: Number(r[3]), name: r[4] }));
  const portals = sql(`select i.obj_Cell_Id,i.origin_X,i.origin_Y,i.origin_Z from landblock_instance i join weenie w on w.class_Id=i.weenie_Class_Id where w.type=7 and (i.obj_Cell_Id & 65535)>=256`)
    .map((r) => ({ cell: Number(r[0]) >>> 0, x: Number(r[1]), y: Number(r[2]), z: Number(r[3]) }));
  const byLb = new Map<number, typeof dests>();
  for (const d of dests) { const lb = (d.cell & 0xffff0000) >>> 0; (byLb.get(lb) ?? byLb.set(lb, []).get(lb)!).push(d); }
  const rows: SurveyRow[] = [];
  for (const [lb, ds] of byLb) {
    let g: CellGraph;
    try { g = loadCellGraph(cellDb, portalDb, lb, { landHeightTable: lht }); } catch { continue; }
    if (!g.floors?.size) continue;
    const avoid = portals.filter((p) => (p.cell >>> 16) === (lb >>> 16)).map((p) => ({ x: p.x, y: p.y, z: p.z }));
    const floorCells = [...g.floors.keys()].filter((c) => !g.airCells?.has(c)).length;
    for (const d of ds) {
      const reached = new Set<number>();
      findRoute(g, d.cell, d, 0, d, [], { maxDrop: 0, bodyOnly: true, reached });
      reached.add(d.cell);
      const t = dungeonTour(g, d.cell, { x: d.x, y: d.y, z: d.z }, avoid);
      rows.push({ lb: lb >>> 16, name: d.name, floorCells, reached: [...reached].filter((c) => !g.airCells?.has(c)).length, pts: Array.isArray(t) ? t.length : t.refused, points: Array.isArray(t) ? t.length : 0 });
    }
  }
  return rows;
}

function surveyHtml(rows: SurveyRow[]): string {
  if (!rows.length) return '<p>(survey skipped: no world DB)</p>';
  const n = rows.length, lbs = new Set(rows.map((r) => r.lb)).size;
  const refused = rows.filter((r) => r.pts === 'too-small').length;
  const capped = rows.filter((r) => r.pts === TOUR_MAX_POINTS).length;
  const pts = rows.filter((r) => typeof r.pts === 'number').map((r) => r.pts as number).sort((a, b) => a - b);
  const q = (p: number): number => pts[Math.floor(p * (pts.length - 1))];
  const fr = rows.map((r) => r.reached / Math.max(1, r.floorCells));
  const bins: Array<[string, number, number]> = [['under 10%', 0, 0.1], ['10-25%', 0.1, 0.25], ['25-50%', 0.25, 0.5], ['50-75%', 0.5, 0.75], ['75-95%', 0.75, 0.95], ['95-100%', 0.95, 1.01]];
  const hist = bins.map(([l, a, b]) => `<tr><th>${l}</th><td>${fr.filter((v) => v >= a && v < b).length}</td><td>${pct(fr.filter((v) => v >= a && v < b).length, n)}</td></tr>`).join('');
  const small = rows.filter((r) => typeof r.pts === 'number' && r.pts <= 3).length;
  return `<table><tr><th>dungeon landblocks with a portal arrival (world DB)</th><td>${lbs}</td></tr><tr><th>arrival points (each one a possible start)</th><td>${n}</td></tr>
<tr><th>tour refused "too small" (under 2 points)</th><td>${refused} (${pct(refused, n)})</td></tr>
<tr><th>tour of only 2-3 points (not refused)</th><td>${small} (${pct(small, n)})</td></tr>
<tr><th>tour hits the ${TOUR_MAX_POINTS}-point cap</th><td>${capped} (${pct(capped, n)})</td></tr>
<tr><th>points per tour (non-refused): min / p25 / median / p75 / max</th><td>${q(0)} / ${q(0.25)} / ${q(0.5)} / ${q(0.75)} / ${q(1)}</td></tr></table>
<p>Share of the dungeon's floor cells the no-drop walk can reach from the arrival point:</p><table><tr><th>reached</th><th>arrival points</th><th>share</th></tr>${hist}</table>`;
}

// ------------------------------------------------------------------------------------------------ page

const CSS = `
body{font:14px/1.45 system-ui,sans-serif;margin:0 auto;max-width:1900px;padding:16px 24px;color:#1b1b1b;background:#fff}
h1{margin:.2em 0}h2{margin:1.6em 0 .2em;border-top:3px solid #333;padding-top:.5em}h2 small{font-weight:400;color:#666}
table{border-collapse:collapse;margin:.4em 0}th,td{border:1px solid #ccc;padding:2px 8px;text-align:left;font-size:13px}th{background:#f3f3f3;font-weight:600}
.why{margin:.2em 0;color:#333}.start{margin:.2em 0;color:#555;font-size:13px}.note{margin:.35em 0;padding:4px 8px;background:#fff4e0;border-left:4px solid #e08a00}
.wrap{border:1px solid #aaa;overflow:auto;max-height:92vh;background:#fbfaf7}.map{display:block;width:100%;height:auto}
.ctl{margin:.4em 0;font-size:13px}.ctl button{margin-right:4px}.ctl label{margin-left:12px}.ctl input[type=range]{vertical-align:middle;width:220px}
.legend span{display:inline-block;margin-right:16px}.sw{display:inline-block;width:14px;height:14px;vertical-align:middle;border:1px solid #333;margin-right:4px}
.ramp{display:inline-block;width:160px;height:12px;vertical-align:middle;border:1px solid #333}
pre{background:#f6f6f6;padding:8px;overflow:auto}
`;
const JS = `
function zoom(id,w){var s=document.getElementById(id);s.style.width=w;s.style.maxWidth='none'}
function zrange(id,lo,hi,out){var s=document.getElementById(id);var a=+lo,b=+hi;s.querySelectorAll('.z').forEach(function(e){var z0=+e.getAttribute('data-z0'),z1=+e.getAttribute('data-z1');e.style.display=(z1>=a-0.01&&z0<=b+0.01)?'':'none'});document.getElementById(out).textContent=a.toFixed(1)+' to '+b.toFixed(1)+' m'}
function tog(id,cls,on){document.getElementById(id).querySelectorAll('.'+cls).forEach(function(e){e.style.display=on?'':'none'})}
`;

function controls(id: string, zmin: number, zmax: number, layers: Array<[string, string]>): string {
  const lo = `${id}lo`, hi = `${id}hi`, out = `${id}zo`;
  const upd = `zrange('${id}',document.getElementById('${lo}').value,document.getElementById('${hi}').value,'${out}')`;
  const z = zmax - zmin > 1
    ? `<label>floor height <input id="${lo}" type="range" min="${f1(zmin)}" max="${f1(zmax)}" step="0.5" value="${f1(zmin)}" oninput="${upd}"> <input id="${hi}" type="range" min="${f1(zmin)}" max="${f1(zmax)}" step="0.5" value="${f1(zmax)}" oninput="${upd}"> <span id="${out}">${f1(zmin)} to ${f1(zmax)} m</span></label>` : '';
  return `<div class="ctl">zoom <button onclick="zoom('${id}','100%')">fit</button><button onclick="zoom('${id}','200%')">2x</button><button onclick="zoom('${id}','400%')">4x</button>
${layers.map(([cls, label]) => `<label><input type="checkbox" checked onchange="tog('${id}','${cls}',this.checked)"> ${label}</label>`).join('')}${z}</div>`;
}

async function main(): Promise<void> {
  const cellDb = new DatDatabase(new FileDatBytes(join(DATS, 'client_cell_1.dat')));
  const portalDb = new DatDatabase(new FileDatBytes(join(DATS, 'client_portal.dat')));
  const region = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
  const lht = region.landDefs.landHeightTable as ArrayLike<number>;
  const results: DungeonResult[] = [];
  for (const spec of DUNGEONS) {
    if (ONLY && !ONLY.includes(spec.lb.toString(16).padStart(4, '0'))) continue;
    const t0 = Date.now();
    const r = analyseDungeon(spec, cellDb, portalDb, lht);
    console.log(`0x${hex(spec.lb, 4)} ${r.name}: ${r.points.length} pts ${r.refused ?? ''} (${Date.now() - t0} ms)`);
    results.push(r);
  }
  const rows = ONLY ? [] : survey(cellDb, portalDb, lht);
  if (rows.length) console.log('survey rows', rows.length);
  let ow: OverworldResult | null = null, owEdge: OverworldResult | null = null;
  if (!ONLY || ONLY.includes('ow')) { ow = analyseOverworld(OVERWORLD, cellDb, portalDb, region); console.log('overworld flags', ow.flags.length); if (!OW_ARG) owEdge = analyseOverworld(OVERWORLD_EDGE, cellDb, portalDb, region, false); }

  const html: string[] = [];
  const rampCss = (st: string[]): string => `linear-gradient(90deg,${st.join(',')})`;
  html.push(`<h1>Patrol nav maps: what the generator draws today</h1>
<p>Review file, produced by <code>tools/patrol-nav-maps.ts</code> from the real <code>dungeonTour</code> / <code>patrolRing</code> modules and the cell DAT. No generation code was changed. Ten dungeons and one overworld spot. <b>Local file only: it holds geometry read from the dats, so it must not be committed or hosted.</b></p>
<h3>How to read the dungeon maps</h3>
<p class="legend"><span><i class="sw" style="background:${lerpColor(FLOOR_RAMP, 0.1)}"></i>floor, tinted by height (<i class="ramp" style="background:${rampCss(FLOOR_RAMP)}"></i> low to high within that map)</span>
<span><i class="sw" style="background:repeating-linear-gradient(45deg,#d9d9d9 0 3px,#d6453d 3px 5px)"></i>floor cell the tour never reaches</span>
<span><svg width="14" height="14"><polygon points="7,0 9,5 14,5 10,8 12,14 7,10 2,14 4,8 0,5 5,5" fill="#ff3b30"/></svg> arrival / start</span>
<span><i class="sw" style="background:#fff;border-radius:50%"></i>tour point, numbered in route order (yellow = the point the walk visits first: the nearest to the arrival)</span></p>
<p class="legend"><span>thin dark line: points joined straight, in route order, closing back to point 1</span>
<span>thick line: the planner's door chain for each leg (<code>findRouteViaOutside</code>, maxDrop 0), coloured by progress round one lap <i class="ramp" style="background:${rampCss(LEG_RAMP)}"></i> start to end; the dashed grey one is the approach from the arrival to the first point</span></p>
<p class="legend"><span>black bar: wall doorway</span><span><svg width="14" height="14"><polygon points="7,1 13,12 1,12" fill="#27a05a"/></svg> stair/ramp opening in a floor or ceiling</span><span><svg width="14" height="14"><path d="M2 2L12 12M12 2L2 12" stroke="#d6453d" stroke-width="2"/></svg> pit: a hole in a floor with floor around it (the no-drop walk never takes it)</span><span><svg width="14" height="14"><circle cx="7" cy="7" r="4" fill="none" stroke="#6b7a90"/></svg> open ceiling onto floorless air</span><span><i class="sw" style="background:#2b7bd6"></i>outside doorway</span><span><svg width="14" height="14"><polygon points="7,0 14,7 7,14 0,7" fill="#9b4dca"/></svg> static portal, dashed ring = the 4 m clearance where no point is placed</span></p>
<p>Lengths are 3D polyline metres. "Re-walked" samples each leg every 0.5 m into 1 m x 1 m x 2.5 m buckets and counts the samples that fall in a bucket an earlier leg of the same lap already used. "No floor within 1.5 m" counts leg samples with no walkable polygon under them within 1.5 m of the leg's height, a proxy for a door chain that cuts across a wall or a void (walls themselves are not in the cell graph). The leg is the planner's door chain; the body's collision-checked local walk between doors is not simulated.</p>
<p>Portals counted are the world DB's <i>static</i> portal instances (<code>landblock_instance</code> with a Portal weenie); portals a generator spawns are not known to this tool, and the real client's <code>portalSpots</code> reads whatever is in the world when Patrol starts.</p>
<h2>Survey: every dungeon arrival the world DB has</h2>${surveyHtml(rows)}`);
  results.forEach((r, i) => {
    const rows2 = Object.entries(r.metrics).map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(String(v))}</td></tr>`).join('');
    const layers: Array<[string, string]> = [['floors', 'floors'], ['doors', 'doors/openings'], ['portals', 'portals'], ['legs', 'walk legs'], ['straight', 'straight line'], ['points', 'points']];
    html.push(`<section><h2>${i + 1}. ${esc(r.name)} <small>landblock 0x${hex(r.spec.lb, 4)}</small></h2><p class="why">${esc(r.spec.why)}</p><p class="start">Start: ${esc(r.startNote)}</p><table>${rows2}</table>${notesFor(r).map((x) => `<p class="note">${x}</p>`).join('')}${controls(`m${i}`, r.zmin, r.zmax, layers)}<div class="wrap">${renderDungeon(r, i)}</div></section>`);
  });
  const owSection = (o: OverworldResult, title: string, id: string): string => {
    const rows2 = Object.entries(o.metrics).map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(String(v))}</td></tr>`).join('');
    const fl = o.flags.map((f) => `<tr><th>point ${f.i + 1}</th><td>${esc(f.reasons.join('; '))}</td></tr>`).join('') || '<tr><td colspan="2">no ring point flagged</td></tr>';
    const ch = o.chordStats.map((c, i) => `<tr><th>chord ${i + 1} to ${(i + 1) % o.chordStats.length + 1}</th><td>${f1(c.len)} m</td><td>${f1(c.steep)} m steep</td><td>${f1(c.water)} m flooded</td><td>${f1(c.blocked)} m blocked</td></tr>`).join('');
    return `<section><h2>${title}: ${esc(o.spec.name)} <small>${esc(o.coordsText)}</small></h2><p class="why">${esc(o.spec.why)}</p><table>${rows2}</table><table>${fl}</table><table>${ch}</table>${controls(id, 0, 0, [])}<div class="wrap">${renderOverworld(o, id)}</div></section>`;
  };
  if (ow) {
    html.push(`<section><h2>Overworld legend</h2><p class="legend"><span>background: terrain colours from the region table (blended between cell corners), lit from the north-west, contours every 2 m; <b>red tint = slope steeper than the walkable limit</b> (normal.z &lt; 0.664, ACE FloorZ); blue = water cells</span><span>brown = building footprint (projected polygons of the exterior model); dark = static object polygons that meet a standing body</span><span>white dashed = 40 m hold circle, dotted = 28 m ring; numbered discs = ring points in walk order (1 = due north, clockwise), line colour = progress round the ring (red X = flagged)</span></p>
<p class="note">Method: ring points and the straight chords between them (sampled each 0.5 m) are tested with <code>TerrainCollision.getTriangleNormalAt</code> (slope), <code>WaterMap.cellWaterTypeAt</code> (fully flooded cell; partial cells are reported as "water edge", wading depth 0.1 or 0.45 m), and the projected polygons of the nine landblocks' buildings and statics (point inside a building polygon, or within the 0.48 m body radius of a static's non-walkable polygon that meets the ground). <b>Not known to this tool:</b> procedurally generated scenery (trees, bushes: the client builds them from the region's scene tables), creatures, and the body's real collision-checked path, so a "clear" chord is not proof the walk succeeds. The engine skips a ring point whose walk fails (RoutineEngine.visitPoint advances on a failed walk).</p></section>`);
    html.push(owSection(ow, '11. Overworld', 'ow'));
    if (owEdge) html.push(owSection(owEdge, 'Extra', 'ow2'));
  }
  mkdirSync(dirname(OUT), { recursive: true });
  if (BARE) html.splice(0, 1);
  const doc = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Patrol nav maps</title><style>${CSS}</style><body>${html.join('\n')}<script>${JS}</script></body></html>`;
  writeFileSync(OUT, doc);
  console.log('wrote', OUT, `${(Buffer.byteLength(doc) / 1e6).toFixed(2)} MB`, createHash('sha256').update(doc).digest('hex').slice(0, 12));
}
main().catch((e) => { console.error(e); process.exit(1); });
