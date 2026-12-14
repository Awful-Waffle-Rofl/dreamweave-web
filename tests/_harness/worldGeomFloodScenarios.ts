/**
 * The scenarios behind the @ac/world-geom portal-flood goldens (tools/wg-flood-golden-gen.ts, tests/verify-world-geom-flood-*.ts).
 *
 * `runScenarios(impl, spec, blocks)` drives one implementation of the flood functions (the ORIGINAL renderer code when the
 * generator runs at the pre-carve commit; the carved world-geom code and the renderer wrappers in the tests) over fixed camera
 * poses on real cell data, and returns a plain record of strings and numbers. The generator writes that record as the expected
 * values; a test calls the same function on the new code and compares with `toEqual`, exactly, no tolerance.
 *
 * Everything an implementation does not influence is derived here from the RAW cell data (`rawBlock`), never from the
 * implementation under test, so a bug in the carved graph cannot move the poses together with the answers.
 *
 * Coordinates: poses are in AC world coordinates (x east, y north, z up); the camera is built at three (x, z, y).
 */
import { mat4 } from '@ac/world-geom/math/index.js';
import { cameraProjectionInto, cameraViewMatrixInto } from '@ac/world-geom/cameraMatrices.js';
import type { CellPortalData, CellPortalView, ClipRect } from '@ac/world-geom/portalFlood.js';
import type * as WorldGeomDoorway from '@ac/world-geom/doorwayFlood.js';
import { SYNTH_BLOCK, type FloodData } from './worldGeomFloodData.js';
import { Digest, canon } from './worldGeomFloodGolden.js';

type V3 = { x: number; y: number; z: number };

/** A camera pose in AC world coordinates. */
export interface PoseSpec {
  name: string;
  block: number;
  /** The viewer's cell (low 16 bits) for the indoor flood. */
  viewerCell: number;
  pos: [number, number, number];
  target: [number, number, number];
  fov: number;
  aspect: number;
  /** Through mirrorCameraX, as the game's camera is. */
  mirror: boolean;
  /** Camera roll in radians (the up vector tilted about the view axis); absent or 0 is the game's upright camera. A rolled camera makes every row of the view-projection matrix carry all four terms, which is what pins their summation order. */
  roll?: number;
}

export interface Pose {
  spec: PoseSpec;
  /** What the carved flood reads: the view-projection elements and the eye in AC coordinates. */
  view: { e: ArrayLike<number>; eye: V3 };
}

type V = [number, number, number];
/** Vector3.normalize (three: multiplyScalar(1 / (length || 1))). */
function norm(v: V): V { const k = 1 / (Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) || 1); return [v[0] * k, v[1] * k, v[2] * k]; }
const cross = (a: V, b: V): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
/** The rotation block of three's Matrix4.lookAt(eye, target, up), as the 16-element column-major matrix with the rest zero. */
function lookAtRotation(eye: V, target: V, up: V): Float64Array {
  let z: V = [eye[0] - target[0], eye[1] - target[1], eye[2] - target[2]];
  if (z[0] * z[0] + z[1] * z[1] + z[2] * z[2] === 0) z[2] = 1;
  z = norm(z);
  let x = cross(up, z);
  if (x[0] * x[0] + x[1] * x[1] + x[2] * x[2] === 0) {
    if (Math.abs(up[2]) === 1) z[0] += 0.0001; else z[2] += 0.0001;
    z = norm(z);
    x = cross(up, z);
  }
  x = norm(x);
  const y = cross(z, x);
  const te = new Float64Array(16);
  te[0] = x[0]; te[4] = y[0]; te[8] = z[0];
  te[1] = x[1]; te[5] = y[1]; te[9] = z[1];
  te[2] = x[2]; te[6] = y[2]; te[10] = z[2];
  return te;
}

/** Quaternion.setFromRotationMatrix (the three.js algorithm), over the rotation block of a column-major matrix. */
function quatFromRotation(te: ArrayLike<number>): [number, number, number, number] {
  const m11 = te[0], m12 = te[4], m13 = te[8], m21 = te[1], m22 = te[5], m23 = te[9], m31 = te[2], m32 = te[6], m33 = te[10];
  const trace = m11 + m22 + m33;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    return [(m32 - m23) * s, (m13 - m31) * s, (m21 - m12) * s, 0.25 / s];
  }
  if (m11 > m22 && m11 > m33) {
    const s = 2 * Math.sqrt(1 + m11 - m22 - m33);
    return [0.25 * s, (m12 + m21) / s, (m13 + m31) / s, (m32 - m23) / s];
  }
  if (m22 > m33) {
    const s = 2 * Math.sqrt(1 + m22 - m11 - m33);
    return [(m12 + m21) / s, 0.25 * s, (m23 + m32) / s, (m13 - m31) / s];
  }
  const s = 2 * Math.sqrt(1 + m33 - m11 - m22);
  return [(m13 + m31) / s, (m23 + m32) / s, 0.25 * s, (m21 - m12) / s];
}

/** The pose's camera as plain f64 matrices (render space is Y-up: AC (x, y, z) is (x, z, y)): perspective (near 0.1, far 1000, mirrored when asked) times the view. */
export function buildPose(spec: PoseSpec): Pose {
  const up: V = spec.roll ? [Math.sin(spec.roll), Math.cos(spec.roll), 0] : [0, 1, 0];
  const eye: V = [spec.pos[0], spec.pos[2], spec.pos[1]];
  const look = lookAtRotation(eye, [spec.target[0], spec.target[2], spec.target[1]], up);
  const q = quatFromRotation(look);
  const view = cameraViewMatrixInto(new Float64Array(16), { position: { x: eye[0], y: eye[1], z: eye[2] }, quaternion: { x: q[0], y: q[1], z: q[2], w: q[3] } });
  const proj = cameraProjectionInto(new Float64Array(16), spec.fov, spec.aspect, 0.1, 1000, spec.mirror);
  const viewProj = mat4.multiply(new Float64Array(16), proj, view);
  return { spec, view: { e: viewProj, eye: { x: spec.pos[0], y: spec.pos[1], z: spec.pos[2] } } };
}

type DoorwayMod = typeof WorldGeomDoorway;

/** One implementation of the flood functions, adapted to take a Pose. */
export interface FloodImpl {
  cellPortalGraph(ids: Iterable<number>, data: (id: number) => CellPortalData | null): Map<number, CellPortalView[]> | null;
  outsidePortalPolygons(ids: Iterable<number>, data: (id: number) => CellPortalData | null): readonly (readonly V3[])[] | null;
  portalClipRect(verts: readonly V3[], pose: Pose, parent: ClipRect, out: ClipRect): boolean;
  floodIndoorView(viewerCell: number, graph: ReadonlyMap<number, readonly CellPortalView[]>, pose: Pose, out: Map<number, ClipRect>): Map<number, ClipRect>;
  doorway: DoorwayMod;
}

// ---------------------------------------------------------------------------------------------------------------------
// Raw cell data (independent of the implementation under test).

function rotate(q: { w: number; x: number; y: number; z: number }, v: V3): V3 {
  const tx = 2 * (q.y * v.z - q.z * v.y), ty = 2 * (q.z * v.x - q.x * v.z), tz = 2 * (q.x * v.y - q.y * v.x);
  return { x: v.x + q.w * tx + q.y * tz - q.z * ty, y: v.y + q.w * ty + q.z * tx - q.x * tz, z: v.z + q.w * tz + q.x * ty - q.y * tx };
}

export interface RawPortal { other: number; flags: number; centroid: V3; normal: V3; verts: V3[] }
export interface RawCell { id: number; low: number; lo: V3; hi: V3; portals: RawPortal[] }

/** Every interior cell of the block in AC world coordinates: bounds and portals (centroid and Newell normal of each portal polygon). */
export function rawBlock(fd: FloodData): RawCell[] {
  const out: RawCell[] = [];
  for (const id of fd.ids) {
    const d = fd.data(id);
    if (!d) continue;
    const offX = ((id >>> 24) & 0xff) * 192, offY = ((id >>> 16) & 0xff) * 192;
    const place = (o: V3): V3 => { const r = rotate(d.position.orientation, o); return { x: offX + d.position.origin.x + r.x, y: offY + d.position.origin.y + r.y, z: d.position.origin.z + r.z }; };
    const lo = { x: Infinity, y: Infinity, z: Infinity }, hi = { x: -Infinity, y: -Infinity, z: -Infinity };
    for (const v of d.cellStruct.vertexArray.vertices.values()) {
      const p = place(v.origin);
      lo.x = Math.min(lo.x, p.x); lo.y = Math.min(lo.y, p.y); lo.z = Math.min(lo.z, p.z);
      hi.x = Math.max(hi.x, p.x); hi.y = Math.max(hi.y, p.y); hi.z = Math.max(hi.z, p.z);
    }
    const portals: RawPortal[] = [];
    for (const cp of d.cellPortals) {
      const poly = d.cellStruct.polygons.get(cp.polygonId);
      const verts: V3[] = [];
      for (const vi of poly?.vertexIndices ?? []) { const v = d.cellStruct.vertexArray.vertices.get(vi); if (v) verts.push(place(v.origin)); }
      let nx = 0, ny = 0, nz = 0, cx = 0, cy = 0, cz = 0;
      for (let i = 0; i < verts.length; i++) {
        const a = verts[i], b = verts[(i + 1) % verts.length];
        nx += (a.y - b.y) * (a.z + b.z); ny += (a.z - b.z) * (a.x + b.x); nz += (a.x - b.x) * (a.y + b.y);
        cx += a.x; cy += a.y; cz += a.z;
      }
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (verts.length < 3 || len < 1e-9) continue;
      portals.push({ other: (cp.flags & 4) !== 0 ? 0xffff : cp.otherCellId, flags: cp.flags, centroid: { x: cx / verts.length, y: cy / verts.length, z: cz / verts.length }, normal: { x: nx / len, y: ny / len, z: nz / len }, verts });
    }
    out.push({ id, low: id & 0xffff, lo, hi, portals });
  }
  return out;
}

/** The connected cell sets of the block (through cell portals, low ids), each ascending. */
export function components(raw: RawCell[]): number[][] {
  const by = new Map(raw.map((c) => [c.low, c]));
  const seen = new Set<number>();
  const out: number[][] = [];
  for (const c of raw) {
    if (seen.has(c.low)) continue;
    const comp: number[] = [];
    const st = [c.low];
    seen.add(c.low);
    while (st.length) {
      const x = st.pop()!;
      comp.push(x);
      for (const p of by.get(x)!.portals) if (p.other !== 0xffff && by.has(p.other) && !seen.has(p.other)) { seen.add(p.other); st.push(p.other); }
    }
    out.push(comp.sort((a, b) => a - b));
  }
  return out;
}

const centre = (c: RawCell, up: number): [number, number, number] => [(c.lo.x + c.hi.x) / 2, (c.lo.y + c.hi.y) / 2, c.lo.z + up];
const at = (p: V3, s: number, n: V3): [number, number, number] => [p.x + s * n.x, p.y + s * n.y, p.z + s * n.z];

// ---------------------------------------------------------------------------------------------------------------------
// The scenarios.

export interface BlockInput { block: number; fd: FloodData }

const FOV = 65, ASPECT = 16 / 9;
const PARENTS: ClipRect[] = [{ x0: -1, y0: -1, x1: 1, y1: 1 }, { x0: -0.3, y0: -0.45, x1: 0.35, y1: 0.6 }];
const RULE_VARIANTS = [
  { name: 'default', rules: {}, entryOnly: false },
  { name: 'noSideSeeds', rules: { sideCheckSeeds: false }, entryOnly: false },
  { name: 'noSideWalk', rules: { sideCheckWalk: false }, entryOnly: false },
  { name: 'noClip', rules: { clip: false }, entryOnly: false },
  { name: 'noNearGuard', rules: { nearGuard: false }, entryOnly: false },
  { name: 'noHalls', rules: { throughHalls: false }, entryOnly: false },
  { name: 'steps3', rules: { maxSteps: 3 }, entryOnly: false },
  { name: 'entryOnly', rules: {}, entryOnly: true },
] as const;
/** Sweep tilts (pitch, roll in radians): level and upright, looking up, and looking down with the camera rolled. */
const INSIDE_TILTS: [number, number][] = [[0, 0], [0.5, 0], [-0.4, 0.3]];
const SEED: ClipRect = { x0: -0.8, y0: -0.6, x1: 0.7, y1: 0.9 };

const rectText = (r: ClipRect): string => canon([r.x0, r.y0, r.x1, r.y1]);
const mapText = (m: ReadonlyMap<number, ClipRect>): string => [...m].map(([c, r]) => `${c.toString(16)}:${rectText(r)}`).join(' ');

/** The poses that stay as readable literals in the golden: chosen once by the generator from the raw data, then pinned as numbers. */
export function chooseHandPoses(blocks: BlockInput[]): PoseSpec[] {
  const holt = blocks.find((b) => b.block === 0xa9b4)!;
  const dun = blocks.find((b) => b.block === 0x5950)!;
  const raw = rawBlock(holt.fd);
  const by = new Map(raw.map((c) => [c.low, c]));
  const comps = components(raw).sort((a, b) => b.length - a.length || a[0] - b[0]);
  const out: PoseSpec[] = [];
  const mk = (name: string, block: number, viewerCell: number, pos: number[], target: number[], mirror = false, roll = 0): void => {
    out.push({ name, block, viewerCell, pos: pos as [number, number, number], target: target as [number, number, number], fov: FOV, aspect: ASPECT, mirror, ...(roll ? { roll } : {}) });
  };
  const compOf = (n: number): RawCell[] => comps[n].map((c) => by.get(c)!);
  const withOutside = (cs: RawCell[]): RawCell => cs.find((c) => c.portals.some((p) => p.other === 0xffff))!;
  const innerPortal = (c: RawCell): RawPortal | undefined => c.portals.find((p) => p.other !== 0xffff);

  // The biggest building (inn-like, 25 cells): from inside looking out, and deep inside looking at an inner portal.
  const big = compOf(0);
  const door = withOutside(big);
  const doorP = door.portals.find((p) => p.other === 0xffff)!;
  mk('big-inside-out', holt.block, door.low, centre(door, 1.6), [doorP.centroid.x, doorP.centroid.y, doorP.centroid.z]);
  const deep = big.find((c) => !c.portals.some((p) => p.other === 0xffff) && c.portals.filter((p) => p.other !== 0xffff).length >= 3) ?? big[1];
  const ip = innerPortal(deep)!;
  mk('big-deep', holt.block, deep.low, centre(deep, 1.6), [ip.centroid.x, ip.centroid.y, ip.centroid.z], false, -0.3);
  // The second building (17 cells): a camera OUTSIDE the doorway looking in (the trailing camera), then 5 cm out looking sideways (the portal mostly behind the eye).
  const house = compOf(1);
  const hdoor = withOutside(house);
  const hp = hdoor.portals.find((p) => p.other === 0xffff)!;
  const sideways: [number, number, number] = [hp.centroid.x - hp.normal.y * 8, hp.centroid.y + hp.normal.x * 8, hp.centroid.z];
  mk('house-door-in', holt.block, hdoor.low, at(hp.centroid, 5, hp.normal), [hp.centroid.x, hp.centroid.y, hp.centroid.z]);
  mk('house-door-sideways', holt.block, hdoor.low, at(hp.centroid, 0.05, hp.normal), sideways);
  // Standing in the plane of an inner portal (the in-plane branch), looking along it, and again looking through it.
  const hin = house.find((c) => innerPortal(c) !== undefined)!;
  const hip = innerPortal(hin)!;
  mk('house-in-plane', holt.block, hin.low, [hip.centroid.x, hip.centroid.y, hip.centroid.z], at(hip.centroid, 3, hip.normal), false, 0.25);
  // The mirrored game camera, from inside looking out (the third building).
  const third = compOf(2);
  const tdoor = withOutside(third);
  const tp = tdoor.portals.find((p) => p.other === 0xffff)!;
  mk('third-mirrored-out', holt.block, tdoor.low, centre(tdoor, 1.6), [tp.centroid.x, tp.centroid.y, tp.centroid.z], true);
  // The cellar block (0x13f.., under the street): from a cellar cell looking up the stair.
  const cc = by.get(0x147)!;
  const cp = innerPortal(cc)!;
  mk('cellar-stair', holt.block, cc.low, centre(cc, 1.6), [cp.centroid.x, cp.centroid.y, cp.centroid.z], false, 0.4);
  // The dungeon: a cell a third of the way through, one heading.
  const draw = rawBlock(dun.fd);
  const dc = draw[Math.floor(draw.length / 3)];
  const p0 = centre(dc, 1.5);
  mk('dungeon-third', dun.block, dc.low, p0, [p0[0] + 20, p0[1] + 3, p0[2] - 4], false, 0.2);
  // The synthetic chain (no dats): down the chain from its first room, mirrored from the third, from outside its first door, and standing in a door's plane.
  const syn = blocks.find((b) => b.block === SYNTH_BLOCK)!;
  const sraw = rawBlock(syn.fd);
  const sby = new Map(sraw.map((c) => [c.low, c]));
  const sc = (low: number): [number, number, number] => centre(sby.get(low)!, 1.5);
  mk('synth-chain', syn.block, 0x100, sc(0x100), sc(0x104));
  mk('synth-chain-mirrored', syn.block, 0x102, sc(0x102), [sc(0x105)[0], sc(0x105)[1] + 0.7, sc(0x105)[2] - 0.2], true);
  const sd = sby.get(0x100)!;
  const sdp = sd.portals.find((p) => p.other === 0xffff)!;
  // Chain B (rooms at the origin exactly, rotations of a few milliradians): down the chain, rolled.
  mk('synth-chain-exact', syn.block, 0x108, sc(0x108), sc(0x10c), false, 0.15);
  mk('synth-outside-in', syn.block, 0x100, at(sdp.centroid, 4, sdp.normal), [sdp.centroid.x, sdp.centroid.y, sdp.centroid.z]);
  const sip = sby.get(0x101)!.portals.find((p) => p.other !== 0xffff)!;
  mk('synth-in-plane', syn.block, 0x101, [sip.centroid.x, sip.centroid.y, sip.centroid.z], at(sip.centroid, 3, sip.normal), false, -0.3);
  return out;
}

export interface SpecInput { hand: PoseSpec[] }

/** Every result of one implementation, as strings and numbers. */
export function runScenarios(impl: FloodImpl, spec: SpecInput, blocks: BlockInput[]): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const ctx = new Map<number, { graph: Map<number, CellPortalView[]>; raw: RawCell[]; comps: number[][]; fd: FloodData }>();

  // The graphs and the outside polygons of each block, whole.
  const graphs: Record<string, unknown> = {};
  for (const { block, fd } of blocks) {
    const graph = impl.cellPortalGraph(fd.ids, fd.data);
    if (!graph) throw new Error(`no graph for ${block.toString(16)}`);
    const polys = impl.outsidePortalPolygons(fd.ids, fd.data);
    if (!polys) throw new Error(`no outside polygons for ${block.toString(16)}`);
    const raw = rawBlock(fd);
    ctx.set(block, { graph, raw, comps: components(raw), fd });
    let portals = 0, outside = 0, nverts = 0;
    for (const ps of graph.values()) for (const p of ps) { portals++; if (p.other === 0xffff) outside++; nverts += p.verts.length; }
    const first = [...graph.entries()].find(([, ps]) => ps.some((p) => p.verts.length > 0))!;
    graphs[block.toString(16)] = {
      cells: graph.size, portals, outside, verts: nverts,
      graphDigest: new Digest().add(graph).hex(),
      polysDigest: new Digest().add(polys).hex(), polys: polys.length,
      // One cell's portals in full, so a reviewer can read them.
      firstCell: first[0].toString(16), firstPortals: canon(first[1]),
    };
  }
  result.graphs = graphs;

  // Hand poses: every flood function over the block's whole graph.
  const hand: Record<string, unknown> = {};
  for (const ps of spec.hand) {
    const c = ctx.get(ps.block)!;
    const pose = buildPose(ps);
    const out = new Map<number, ClipRect>();
    const flood = impl.floodIndoorView(ps.viewerCell, c.graph, pose, out);
    const all = [...c.graph.entries()].flatMap(([cell, list]) => list.map((p) => ({ cell, p })));
    const clip = new Digest(), clipLit: string[] = [];
    const ndc = new Digest(), ndcLit: string[] = [];
    const sides = new Digest();
    const r: ClipRect = { x0: 0, y0: 0, x1: 0, y1: 0 };
    for (const { cell, p } of all) {
      for (const parent of PARENTS) {
        const ok = impl.portalClipRect(p.verts, pose, parent, r);
        const t = `${cell.toString(16)}>${p.other.toString(16)} ${ok ? rectText(r) : 'none'}`;
        clip.add(t);
        if (parent === PARENTS[0] && clipLit.length < 5 && ok) clipLit.push(t);
      }
      const nr: ClipRect = { x0: 0, y0: 0, x1: 0, y1: 0 };
      const nok = impl.doorway.polygonNdcRect(pose.view.e, p.verts, nr);
      const nt = `${cell.toString(16)}>${p.other.toString(16)} ${nok ? rectText(nr) : 'none'}`;
      ndc.add(nt);
      if (ndcLit.length < 5 && nok) ndcLit.push(nt);
      sides.add([impl.doorway.portalOpenFrom(p, pose.view.eye), impl.doorway.outsideFacesCamera(p, pose.view.eye)]);
    }
    // Every component with an outside portal as a gate, under each rule variant.
    const gates: Record<string, string> = {};
    for (const rv of RULE_VARIANTS) {
      const d = new Digest();
      for (const comp of c.comps) {
        if (!comp.some((x) => c.graph.get(x)!.some((p) => p.other === 0xffff))) continue;
        const walk = new Map<number, ClipRect>();
        const seeded = impl.doorway.floodGateCells(c.graph, new Set(comp), SEED, pose.view, walk, rv.rules, rv.entryOnly);
        d.add([comp[0], seeded, walk]);
      }
      gates[rv.name] = d.hex();
    }
    hand[ps.name] = {
      floodCells: [...flood.keys()].sort((a, b) => a - b).map((x) => x.toString(16)).join(','),
      flood: mapText(flood), clipDigest: clip.hex(), clipLit, ndcDigest: ndc.hex(), ndcLit, sidesDigest: sides.hex(), gates,
    };
  }
  result.hand = hand;

  // Sweep 1, inside: every cell (the dungeon: every 12th) at its centre, four headings x three tilts, flooded from that cell.
  const inside: Record<string, unknown> = {};
  for (const { block } of blocks) {
    const c = ctx.get(block)!;
    const d = new Digest();
    let runs = 0, reachedTotal = 0;
    const step = block === 0x5950 ? 12 : 1;
    for (let i = 0; i < c.raw.length; i += step) {
      const cell = c.raw[i];
      const p0 = centre(cell, 1.5);
      for (const yaw of [0, Math.PI / 2, Math.PI, 3 * Math.PI / 2]) for (const [pitch, roll] of INSIDE_TILTS) {
        const pose = buildPose({ name: 's', block, viewerCell: cell.low, pos: p0, target: [p0[0] + Math.cos(yaw) * 20, p0[1] + Math.sin(yaw) * 20, p0[2] + Math.tan(pitch) * 20], fov: FOV, aspect: ASPECT, mirror: yaw === Math.PI, roll });
        const out = impl.floodIndoorView(cell.low, c.graph, pose, new Map());
        d.add(mapText(out));
        runs++; reachedTotal += out.size;
      }
    }
    inside[block.toString(16)] = { runs, reachedTotal, digest: d.hex() };
  }
  result.insideSweep = inside;

  // Sweep 2, outside: from 0.3 / 3 / 12 m either side of every outside portal, looking at it, each component as a gate under every rule variant;
  // the same poses through portalClipRect over that portal, and through the DoorwayFlood class.
  const outside: Record<string, unknown> = {};
  for (const { block } of blocks) {
    const c = ctx.get(block)!;
    const outPortals = c.raw.flatMap((cell) => cell.portals.filter((p) => p.other === 0xffff).map((p) => ({ cell, p })));
    if (outPortals.length === 0) { outside[block.toString(16)] = { runs: 0 }; continue; }
    const gateDigest: Record<string, Digest> = Object.fromEntries(RULE_VARIANTS.map((rv) => [rv.name, new Digest()]));
    const clipD = new Digest();
    const dwD = new Digest();
    let runs = 0, seededTotal = 0;
    const by = new Map(c.raw.map((x) => [x.low, x]));
    const compOfCell = new Map<number, number[]>();
    for (const comp of c.comps) for (const x of comp) compOfCell.set(x, comp);
    const gateInputs = c.comps.filter((comp) => comp.some((x) => by.get(x)!.portals.some((p) => p.other === 0xffff))).map((comp) => ({ cells: comp, seed: { ...SEED } as ClipRect | null }));
    const dw = new impl.doorway.DoorwayFlood();
    const live = new Map([[block, true]]);
    const gatesArg = gateInputs.map((g) => ({ cells: g.cells }));
    for (const { cell, p } of outPortals) {
      for (const side of [1, -1]) for (const dist of [0.3, 3, 12]) for (const roll of [0, 0.3]) {
        const pos = at(p.centroid, side * dist, p.normal);
        const pose = buildPose({ name: 'o', block, viewerCell: cell.low, pos, target: [p.centroid.x, p.centroid.y + 0.4 * roll, p.centroid.z + 2 * roll], fov: FOV, aspect: ASPECT, mirror: false, roll });
        const comp = compOfCell.get(cell.low)!;
        for (const rv of RULE_VARIANTS) {
          const walk = new Map<number, ClipRect>();
          const seeded = impl.doorway.floodGateCells(c.graph, new Set(comp), SEED, pose.view, walk, rv.rules, rv.entryOnly);
          gateDigest[rv.name].add([cell.low, seeded, walk]);
          if (rv.name === 'default') seededTotal += seeded;
        }
        const gp = c.graph.get(cell.low)!.filter((q) => q.other === 0xffff);
        const r: ClipRect = { x0: 0, y0: 0, x1: 0, y1: 0 };
        for (const q of gp) for (const parent of PARENTS) { const ok = impl.portalClipRect(q.verts, pose, parent, r); clipD.add(ok ? rectText(r) : 'none'); }
        // The class: one frame, this pose, every gate with the seed.
        dw.beginFrame();
        const bg = dw.graphFor(block, gatesArg, 1, c.fd.data);
        const res = dw.run(block, gateInputs, bg, pose.view);
        dwD.add([res.rooms, res.gateRects, res.fallback, res.gates, res.fallbackGates, res.reached]);
        const into: ClipRect[] = [];
        for (const comp2 of gateInputs) for (const cl of comp2.cells.slice(0, 4)) for (const scope of [false, true, 'gate'] as const) {
          const l = impl.doorway.roomRectsFor(res, cl, scope, into);
          dwD.add(l === null ? 'null' : [...l]);
          if (l) dwD.add(l.map((u) => impl.doorway.rectMeetsAny(u, l, 0.05)));
        }
        dw.endFrame(live);
        runs++;
      }
    }
    const gatesOut: Record<string, string> = {};
    for (const rv of RULE_VARIANTS) gatesOut[rv.name] = gateDigest[rv.name].hex();
    outside[block.toString(16)] = { runs, seededTotal, gates: gatesOut, clipDigest: clipD.hex(), doorwayDigest: dwD.hex(), builds: dw.builds };
  }
  result.outsideSweep = outside;
  return result;
}
