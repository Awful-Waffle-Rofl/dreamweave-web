/**
 * Shared inputs and digests for the @ac/world-geom cellGeometry golden test (tests/verify-world-geom-cellgeom.ts)
 * and its generator (tools/wg-cellgeom-golden-gen.ts).
 *
 * The pinned values in worldGeomCellGoldenValues.ts were produced by the generator running the ORIGINAL
 * `EnvCellRenderer.buildCellGeometry` (origin/main 1543ad2e, before the extraction). Two digests per case:
 *
 *  - `wrapper`: everything the three.js object carries: per mesh its renderOrder and userData, the position /
 *    normal / uv arrays, the index array, the geometry groups, and a fingerprint of each group's material (class, side,
 *    transparency, colours, render order, texture wrap and bytes, user data); plus `group.userData.holeBoxes`.
 *  - `pure`: the same information as the three-free build step hands it on, reconstructed from the old output
 *    through the SPY factory (see below): the vertex arrays, then the surface batches in creation order as
 *    (surfaceId, clampUV, bothFaces, indices), then the hole boxes.
 *
 * The spy factory wraps a material source and tags every material it hands out with the order of the call
 * (`userData.wgK`) while recording the (surfaceId, clampUV) arguments. The renderer clones that material per batch
 * and Material.copy carries userData across, so a group's material says which batch it was. Both paths (old
 * code at generation time, new code in the test) go through this same spy, so what is compared is the build, not the spy.
 */
import { createHash } from 'node:crypto';
import * as THREE from 'three';
import { CLIP_LIST_KEY } from '../../packages/renderer/src/models/RetailLighting.js';

/** A material source as EnvCellRenderer's MaterialFactory use needs it. */
export interface CellMaterialSource {
  getSurface(surfaceId: number): unknown;
  getMaterial(surfaceId: number, ...rest: unknown[]): THREE.Material;
}

export interface SpyCall { surfaceId: number; clampUV: boolean }
export interface CellSpy { factory: CellMaterialSource; calls: SpyCall[] }

/** Wrap `inner`: each getMaterial returns a tagged clone and is recorded (call order = batch creation order). */
export function spyFactory(inner: CellMaterialSource): CellSpy {
  const calls: SpyCall[] = [];
  const factory: CellMaterialSource = {
    getSurface: (id) => inner.getSurface(id),
    getMaterial: (surfaceId, ...rest) => {
      const m = inner.getMaterial(surfaceId, ...rest).clone();
      m.userData.wgK = calls.length;
      calls.push({ surfaceId, clampUV: rest[4] === true });
      return m;
    },
  };
  return { factory, calls };
}

/** SHA-256 (first 32 hex digits) over exact bytes and canonical text. */
class Hash {
  private h = createHash('sha256');
  text(s: string): this { this.h.update(s); this.h.update('\n'); return this; }
  num(ns: ArrayLike<number>): this {
    const f = new Float64Array(ns.length);
    for (let i = 0; i < ns.length; i++) f[i] = ns[i];
    this.h.update(Buffer.from(f.buffer)); this.h.update('\n');
    return this;
  }
  bytes(a: ArrayBufferView): this {
    this.h.update(`${a.constructor.name}:${a.byteLength}:`);
    this.h.update(new Uint8Array(a.buffer, a.byteOffset, a.byteLength)); this.h.update('\n');
    return this;
  }
  hex(): string { return this.h.digest('hex').slice(0, 32); }
}

function plain(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (typeof v === 'number') return Object.is(v, -0) ? '-0' : String(v);
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (ArrayBuffer.isView(v)) return `${v.constructor.name}#${new Hash().bytes(v).hex()}`;
  if (Array.isArray(v)) return `[${v.map(plain).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${k}:${plain(o[k])}`).join(',')}}`;
}

const textureHashes = new WeakMap<object, string>();
function textureFingerprint(t: THREE.Texture | null | undefined): string {
  if (!t) return 'none';
  let s = textureHashes.get(t);
  if (s === undefined) {
    const img = t.image as { width?: number; height?: number; data?: ArrayBufferView } | null;
    const h = new Hash().text(`${t.constructor.name}|${img?.width}x${img?.height}|${t.wrapS},${t.wrapT}|${t.magFilter},${t.minFilter}|${t.format},${t.type}|${t.flipY}`);
    if (img?.data) h.bytes(img.data);
    s = h.hex();
    textureHashes.set(t, s);
  }
  return s;
}

/** Everything about one material that three.js draws with, minus the spy tag. */
export function materialFingerprint(m: THREE.Material): string {
  const mm = m as THREE.MeshLambertMaterial;
  const ud: Record<string, unknown> = { ...m.userData };
  delete ud.wgK;
  return plain({
    cls: m.constructor.name, side: m.side, transparent: m.transparent, opacity: m.opacity, alphaTest: m.alphaTest,
    depthWrite: m.depthWrite, depthTest: m.depthTest, blending: m.blending, visible: m.visible,
    color: mm.color?.getHex(), emissive: mm.emissive?.getHex(), emissiveIntensity: mm.emissiveIntensity,
    map: textureFingerprint(mm.map), vertexColors: mm.vertexColors, fog: mm.fog, userData: ud,
  });
}

/** The `wrapper` digest of a built cell group. */
export function wrapperDigest(group: THREE.Group): string {
  const h = new Hash().text(`children:${group.children.length}`);
  for (const child of group.children) {
    const mesh = child as THREE.Mesh;
    const g = mesh.geometry;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    h.text(`mesh:${mesh.type}:${mesh.renderOrder}:${plain(mesh.userData)}:${plain(Array.from(mesh.position.toArray()))}`);
    for (const name of ['position', 'normal', 'uv']) {
      const a = g.getAttribute(name);
      h.text(`${name}:${a.itemSize}:${a.count}`).bytes(a.array);
    }
    h.text(`index:${g.index?.count}`).bytes(g.index!.array);
    h.text(`groups:${plain(g.groups)}`);
    for (const m of mats) h.text(`mat:${materialFingerprint(m)}`);
  }
  h.text(`holeBoxes:${plain(group.userData.holeBoxes)}`);
  return h.hex();
}

/** The three-free build result's shape, as far as this harness reads it (matches CellGeometryData in @ac/world-geom). */
export interface PureCellShape {
  positions: Float32Array; normals: Float32Array; uvs: Float32Array;
  batches: ReadonlyArray<{ surfaceId: number; clampUV: boolean; bothFaces: boolean; indices: ArrayLike<number> }>;
  holeBoxes: Float32Array | null;
}

function pureHash(p: PureCellShape): string {
  const h = new Hash().text(`batches:${p.batches.length}`);
  // A cell with no drawable batch never reaches three.js, so its vertex arrays are unobservable there: pin them only when a batch exists.
  if (p.batches.length > 0) h.bytes(p.positions).bytes(p.normals).bytes(p.uvs);
  for (const b of p.batches) h.text(`b:${b.surfaceId}:${b.clampUV}:${b.bothFaces}`).num(b.indices);
  h.text(`holeBoxes:${p.holeBoxes ? 'some' : 'none'}`);
  if (p.holeBoxes) h.bytes(p.holeBoxes);
  return h.hex();
}

/** `pure` digest of the three-free result itself. */
export function pureDigest(p: PureCellShape): string { return pureHash(p); }

/** The pure shape reconstructed from a built (old or new) three group and the spy that built it. */
export function pureFromGroup(group: THREE.Group, calls: readonly SpyCall[]): PureCellShape {
  const found: Array<{ k: number; indices: number[]; both: boolean }> = [];
  let first: THREE.BufferGeometry | null = null;
  for (const child of group.children) {
    const mesh = child as THREE.Mesh;
    const g = mesh.geometry;
    first ??= g;
    const mats = mesh.material as THREE.Material[];
    const idx = g.index!.array;
    for (const gr of g.groups) {
      const m = mats[gr.materialIndex!];
      found.push({ k: m.userData.wgK as number, indices: Array.from(idx.slice(gr.start, gr.start + gr.count)), both: m.side === THREE.DoubleSide });
    }
  }
  found.sort((a, b) => a.k - b.k);
  const arr = (n: string) => (first ? (first.getAttribute(n).array as Float32Array) : new Float32Array(0));
  return {
    positions: arr('position'), normals: arr('normal'), uvs: arr('uv'),
    batches: found.map((f) => ({ surfaceId: calls[f.k].surfaceId, clampUV: calls[f.k].clampUV, bothFaces: f.both, indices: f.indices })),
    holeBoxes: (group.userData.holeBoxes as Float32Array | undefined) ?? null,
  };
}

/** Both digests of a built group. */
export function digestsOf(group: THREE.Group, calls: readonly SpyCall[]): { wrapper: string; pure: string } {
  return { wrapper: wrapperDigest(group), pure: pureHash(pureFromGroup(group, calls)) };
}

/** Fold a list of digests into one (order matters). */
export function foldDigests(ds: readonly string[]): string {
  const h = new Hash();
  for (const d of ds) h.text(d);
  return h.hex();
}

// ---------------------------------------------------------------------------------------------------------------
// Synthetic cells (no dats): fixtures built by hand, run through the same old/new paths.
// ---------------------------------------------------------------------------------------------------------------

export interface CellCase {
  name: string;
  cellStruct: unknown;
  surfaces: number[];
  portalPolygonIds?: ReadonlySet<number>;
}

type Vtx = { origin: { x: number; y: number; z: number }; normal: { x: number; y: number; z: number }; uvs: Array<{ u: number; v: number }> };
const vtx = (x: number, y: number, z: number, uvs: Array<[number, number]> = [[x, y]], n: [number, number, number] = [0, 0, 1]): Vtx =>
  ({ origin: { x, y, z }, normal: { x: n[0], y: n[1], z: n[2] }, uvs: uvs.map(([u, v]) => ({ u, v })) });
const poly = (vertexIndices: number[], posSurface: number, o: { sidesType?: number; stippling?: number; posUVIndices?: number[] } = {}) =>
  ({ stippling: o.stippling ?? 0, sidesType: o.sidesType ?? 0, posSurface, negSurface: 0, vertexIndices, posUVIndices: o.posUVIndices ?? vertexIndices.map(() => 0), negUVIndices: [] as number[] });

/** Surface ids the synthetic source treats as untextured (type & 6 == 0). */
export const SYNTH_UNTEXTURED = new Set<number>([0x08000010, 0x08000011]);
/** Surface id the synthetic source marks as a clip-list batch (own render band). */
export const SYNTH_CLIP = 0x08000003;

export function syntheticCases(): CellCase[] {
  const out: CellCase[] = [];

  // 1. A box-ish cell: sides, clamp (stippling), a clip batch, multi-UV vertices, a missing vertex, high bits on a vertex index.
  {
    const vertices = new Map<number, Vtx>([
      [0, vtx(0, 0, 0)], [1, vtx(4, 0, 0)], [2, vtx(4, 4, 0)], [3, vtx(0, 4, 0)],
      [4, vtx(0, 0, 3, [[0, 0], [0.25, 0.75], [1.5, -2]], [0, 1, 0])], [5, vtx(4, 0, 3, [[1, 0], [0.5, 0.5]], [0, 1, 0])],
      [6, vtx(0, 4, 3, [], [1, 0, 0])], [7, vtx(4, 4, 3, [[1, 1]], [-1, 0, 0])],
      [9, vtx(2, 2, 3, [[0.5, 0.5], [0.1, 0.9]], [0, 0, -1])],
    ]);
    const polygons = new Map<number, ReturnType<typeof poly>>([
      [0, poly([0, 1, 2, 3], 0)],
      [1, poly([0, 1, 5, 4], 1, { sidesType: 1, posUVIndices: [0, 1, 1, 2] })],
      [2, poly([3, 2, 7, 6], 2)],
      [3, poly([0, 3, 6, 4], 0, { posUVIndices: [0, 0, 0, 1] })],
      [4, poly([4, 5, 7, 6], 3, { stippling: 1 })],
      [5, poly([0, 1], 0)],
      [6, poly([0x10001, 2, 7, 99, 6], 4, { sidesType: 1, stippling: 0x80, posUVIndices: [0, 0, 0, 0, 0, 0] })],
      [7, poly([4, 9, 5], 0, { sidesType: 2, stippling: 4, posUVIndices: [2, 1, 1] })],
      [8, poly([6, 7, 9], 5, { posUVIndices: [0, 7, 0] })],
    ]);
    out.push({ name: 'synth-box', cellStruct: { vertexArray: { vertices }, polygons }, surfaces: [0x08000001, 0x08000002, SYNTH_CLIP, 0x08000004, 0x08000001, 0x08000005] });
  }

  // 2. Hole boxes: untextured polygons, a portal among them, up to the cap and past it; the same struct with and without portal ids.
  {
    const vertices = new Map<number, Vtx>();
    const polygons = new Map<number, ReturnType<typeof poly>>();
    for (let i = 0; i < 24; i++) {
      const x = i * 3;
      vertices.set(i * 4, vtx(x, 0, 0)); vertices.set(i * 4 + 1, vtx(x + 2, 0, 0.5)); vertices.set(i * 4 + 2, vtx(x + 2, 1, 2 + i)); vertices.set(i * 4 + 3, vtx(x, 1.5, 2));
      polygons.set(100 + i, poly([i * 4, i * 4 + 1, i * 4 + 2, i * 4 + 3], i % 2 === 0 ? 0 : 1));
    }
    polygons.set(1, poly([0, 1, 2, 3], 2)); // a textured wall among the holes
    const surfaces = [0x08000010, 0x08000011, 0x08000002];
    const cellStruct = { vertexArray: { vertices }, polygons };
    out.push({ name: 'synth-holes-24-no-portal-ids', cellStruct, surfaces });
    out.push({ name: 'synth-holes-24-two-portals', cellStruct, surfaces, portalPolygonIds: new Set([100, 105]) });
    const few = new Map(Array.from(polygons).filter(([id]) => id === 1 || (id >= 100 && id < 110)));
    out.push({ name: 'synth-holes-10', cellStruct: { vertexArray: { vertices }, polygons: few }, surfaces, portalPolygonIds: new Set([103]) });
    const all = new Set(Array.from(polygons.keys()));
    out.push({ name: 'synth-holes-all-portals', cellStruct, surfaces, portalPolygonIds: all });
  }

  // 2b. Hole-box edge paths (addHoleBox): vertex ids above 0xFFFF (the `& 0xFFFF` mask), a polygon whose vertices are ALL missing (no box:
  // the min > max guard), one missing vertex among present ones (skipped, the box spans the rest), a 2-vertex untextured polygon (dropped
  // before addHoleBox: the `< 3` guard), and the same cell with one of them named a portal.
  {
    const vertices = new Map<number, Vtx>([
      [0, vtx(0, 0, 0)], [1, vtx(1, 0, 0.5)], [2, vtx(1, 1, 2)], [3, vtx(0, 1.5, 2)],
      [5, vtx(3, 3, 3)], [6, vtx(4, 3.5, 3.25)],
    ]);
    const polygons = new Map<number, ReturnType<typeof poly>>([
      [1, poly([0, 1, 2, 3], 1)], // a textured wall, so the cell has a mesh
      [10, poly([0x10000 | 0, 0x10000 | 1, 0x10000 | 2, 3], 0)],
      [11, poly([90, 91, 92], 0)],
      [12, poly([5, 6, 99], 0)],
      [13, poly([5, 6], 0)],
      [14, poly([0x20005, 0x30006, 0x40001], 0)],
    ]);
    const cellStruct = { vertexArray: { vertices }, polygons };
    const surfaces = [0x08000010, 0x08000002];
    out.push({ name: 'synth-holes-edge', cellStruct, surfaces, portalPolygonIds: new Set<number>() });
    out.push({ name: 'synth-holes-edge-portal-10', cellStruct, surfaces, portalPolygonIds: new Set([10]) });
  }

  // 3. Degenerate: nothing drawable (every polygon untextured or too short).
  {
    const vertices = new Map<number, Vtx>([[0, vtx(0, 0, 0)], [1, vtx(1, 0, 0)], [2, vtx(0, 1, 0)]]);
    out.push({
      name: 'synth-nothing-drawable',
      cellStruct: { vertexArray: { vertices }, polygons: new Map([[0, poly([0, 1, 2], 0)], [1, poly([0, 1], 1)]]) },
      surfaces: [0x08000010, 0x08000001], portalPolygonIds: new Set<number>(),
    });
    out.push({ name: 'synth-empty', cellStruct: { vertexArray: { vertices: new Map() }, polygons: new Map() }, surfaces: [] });
  }

  // 4. A surface index past the surface list (resolves to surface 0) and an unsorted vertex-key map.
  {
    const vertices = new Map<number, Vtx>([[7, vtx(1, 1, 1, [[0, 0], [1, 1]])], [2, vtx(0, 0, 0)], [5, vtx(2, 0, 0, [[3, 3]])], [3, vtx(0, 2, 0)]]);
    out.push({
      name: 'synth-surface-past-list',
      cellStruct: { vertexArray: { vertices }, polygons: new Map([[4, poly([2, 5, 7], 3, { posUVIndices: [0, 0, 1] })], [1, poly([2, 7, 3], 0, { sidesType: 1 })]]) },
      surfaces: [0x08000001],
    });
  }
  return out;
}

/** A synthetic source: untextured / clip surfaces are named above; every material is a plain Lambert coloured by its id. */
export function syntheticSource(): CellMaterialSource {
  const base = new Map<number, THREE.Material>();
  return {
    getSurface: (id) => (SYNTH_UNTEXTURED.has(id) ? { type: 0 } : id === 0 ? null : { type: 2 }),
    getMaterial: (id) => {
      let m = base.get(id);
      if (!m) {
        m = new THREE.MeshLambertMaterial({ color: id & 0xffffff });
        if (id === SYNTH_CLIP) m.userData[CLIP_LIST_KEY] = true;
        base.set(id, m);
      }
      return m;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Real cells (dats): a fixed set picked from a survey of every EnvCell in client_cell_1.dat.
// ---------------------------------------------------------------------------------------------------------------

/** Named real cells and why each is in the set (survey of all 734976 EnvCells; counts are polygons / double-sided / multi-UV vertices / portals). */
export const NAMED_CELLS: ReadonlyArray<{ id: number; why: string }> = [
  { id: 0xa9b40100, why: 'Holtburg building interior: 31 polys, 6 portals, static objects' },
  { id: 0xa9b40101, why: 'Holtburg: 29 polys, 21 multi-UV vertices' },
  { id: 0xa9b40102, why: 'Holtburg: small 8-poly room' },
  { id: 0xa9b40171, why: 'Holtburg: 57 polys, 47 multi-UV vertices, 3 portals' },
  { id: 0xa9b4017b, why: 'Holtburg: 36 polys, 56 multi-UV vertices' },
  { id: 288620856, why: 'dungeon cell: 154 polys, 8 portals, 86 stippled polys' },
  { id: 3960340752, why: 'dungeon cell: 16 double-sided polys, 20 portals' },
  { id: 3960340747, why: 'dungeon cell: 27 portals, 81 polys' },
  { id: 1095434499, why: 'dungeon cell: 20 portals, 90 stippled polys' },
  { id: 1051459855, why: 'dungeon cell: 72 multi-UV vertices, 82 polys' },
  { id: 4095213828, why: 'dungeon cell: 8 double-sided polys, 16 static objects' },
  { id: 10486176, why: 'dungeon cell: 6 double-sided polys, 11 portals' },
];

/** Every Holtburg (landblock 0xA9B4) EnvCell and every STRIDE-th EnvCell of the dat (id order) are folded into one digest each. */
export const SWEEP_STRIDE = 53;

export interface RealDbs {
  // Structural: DatDatabase, spelled out so this harness imports no dat parser at module load.
  portal: { getFileData(id: number): ArrayBuffer | null };
  cell: { getFileData(id: number): ArrayBuffer | null; listFileIds(typePrefix?: number): number[] };
}

/** EnvCell ids of a cell.dat (the interior range 0x0100..0xFFFD of every landblock), in id order. */
export function envCellIds(cell: RealDbs['cell']): number[] {
  return cell.listFileIds().filter((i) => (i & 0xffff) >= 0x100 && (i & 0xffff) < 0xfffe);
}

export function holtburgIds(ids: readonly number[]): number[] { return ids.filter((i) => i >>> 16 === 0xa9b4); }
export function sweepIds(ids: readonly number[]): number[] { return ids.filter((_, i) => i % SWEEP_STRIDE === 0); }

/** The inputs createCellMesh hands buildCellGeometry for a real cell, or null when its data is missing. */
export async function realCellCase(dbs: RealDbs, id: number, envCache: Map<number, unknown>): Promise<CellCase | null> {
  const { DatReader } = await import('../../packages/dat-parser/src/DatReader.js');
  const { EnvCell } = await import('../../packages/dat-parser/src/file-types/EnvCell.js');
  const { Environment } = await import('../../packages/dat-parser/src/file-types/Environment.js');
  const data = dbs.cell.getFileData(id);
  if (!data) return null;
  const ec = new EnvCell(new DatReader(data));
  let env = envCache.get(ec.environmentId) as InstanceType<typeof Environment> | undefined;
  if (!env) {
    const pd = dbs.portal.getFileData(ec.environmentId);
    if (!pd) return null;
    env = new Environment(new DatReader(pd));
    envCache.set(ec.environmentId, env);
  }
  const cs = env.cells.get(ec.cellStructure);
  if (!cs) return null;
  return { name: `0x${(id >>> 0).toString(16).padStart(8, '0')}`, cellStruct: cs, surfaces: ec.surfaces, portalPolygonIds: new Set(ec.cellPortals.map((p) => p.polygonId)) };
}
