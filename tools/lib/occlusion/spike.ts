/**
 * Occlusion spike: capture a frame of the Node census world, build the occluder meshes, punches and candidate boxes from it, and run the
 * conservative occlusion buffer (raster.ts) over it. See tools/probe-occlusion.ts for the report.
 *
 * Everything the buffer sees comes from the draws three.js actually issued in the world's main pass (renderBufferDirect), so the occluders have
 * the geometry, the instance matrices, the LOD level and the face culling the GPU drew, and the candidates are exactly the draws the census counts.
 */
import * as THREE from 'three';
import { SUBSYSTEM_SRC } from '../material-audit-lib.js';
import { materialWritesStencil, punchRole, type CensusMaterial } from '../visibility-census-lib.js';
import { boxOccluded, boxOccludedSliced, erasePunchMesh, mul4, rasterizeMesh, type CullMode, type OccluderMesh, type OcclusionBuffer } from './raster.js';
import type { ScenarioWorld } from './scenario-world.js';

export const subsystemOf = new Function(`return (${SUBSYSTEM_SRC})`)() as (o: unknown) => string;

export type DrawKind = 'mesh' | 'skinned' | 'instanced' | 'batched';

export interface FrameDraw {
  /** Order of issue within the main pass. */
  seq: number;
  object: THREE.Object3D;
  material: THREE.Material;
  geometry: THREE.BufferGeometry;
  groupStart: number;
  groupCount: number;
  sub: string;
  kind: DrawKind;
}

const kindOf = (o: THREE.Object3D): DrawKind => {
  const x = o as unknown as Record<string, unknown>;
  return x.isBatchedMesh ? 'batched' : x.isInstancedMesh ? 'instanced' : x.isSkinnedMesh ? 'skinned' : 'mesh';
};

/** Run one frame (w.step()) and return the main-pass draws in issue order. The main pass is the world scene drawn to the canvas or a drawing-buffer-sized target. */
export function captureMainPass(w: ScenarioWorld): FrameDraw[] {
  const r = w.world.renderer as unknown as Record<string, unknown> & THREE.WebGLRenderer;
  const scene = w.world.sceneManager.scene;
  const own = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect');
  const orig = r.renderBufferDirect;
  const out: FrameDraw[] = [];
  r.renderBufferDirect = function (this: unknown, camera: THREE.Camera, sc: THREE.Scene | null, geometry: THREE.BufferGeometry, material: THREE.Material, object: THREE.Object3D, group: { start: number; count: number } | null) {
    if (sc === scene) {
      const tgt = r.getRenderTarget();
      const full = !tgt || (tgt.width === r.domElement.width && tgt.height === r.domElement.height);
      if (full) out.push({ seq: out.length, object, material, geometry, groupStart: group ? group.start : -1, groupCount: group ? group.count : -1, sub: subsystemOf(object), kind: kindOf(object) });
    }
    return (orig as (...a: unknown[]) => unknown).apply(this, arguments as unknown as unknown[]);
  } as THREE.WebGLRenderer['renderBufferDirect'];
  try { w.step(); } finally { if (own) r.renderBufferDirect = orig; else delete (r as Record<string, unknown>).renderBufferDirect; }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Identity (the census record's own object key, computed by the same rules as CENSUS_CAPTURE_SRC)

const r1 = (v: number): number => Math.round(v * 10) / 10;
export function nameChain(o: THREE.Object3D): string[] {
  const out: string[] = [];
  for (let n: THREE.Object3D | null = o; n && out.length < 4; n = n.parent) if (n.name) out.push(String(n.name).slice(0, 80));
  return out;
}
export function cellOf(o: THREE.Object3D): [number, string] {
  for (let n: THREE.Object3D | null = o; n; n = n.parent) { const u = n.userData; if (u && u.envCellId !== undefined) return [(u.envCellId as number) >>> 0, 'e']; }
  for (let n: THREE.Object3D | null = o; n; n = n.parent) { const u = n.userData; if (u && u.objCellId !== undefined) return [(u.objCellId as number) >>> 0, 'o']; }
  return [0, ''];
}
export function drawPosOf(o: THREE.Object3D): [number, number, number] {
  const e = o.matrixWorld.elements;
  const g = (o as THREE.Mesh).geometry;
  const own: [number, number, number] = [r1(e[12]), r1(e[13]), r1(e[14])];
  if (!g) return own;
  if (!g.boundingSphere) g.computeBoundingSphere();
  const c = g.boundingSphere?.center;
  if (!c) return own;
  return [r1(e[0] * c.x + e[4] * c.y + e[8] * c.z + e[12]), r1(e[1] * c.x + e[5] * c.y + e[9] * c.z + e[13]), r1(e[2] * c.x + e[6] * c.y + e[10] * c.z + e[14])];
}
/** The key an object has in the census record (subsystem, name chain, cell, kind, position); the draw's group start is separate. */
export function objectKey(d: Pick<FrameDraw, 'object' | 'sub' | 'kind'>): string {
  const [c] = cellOf(d.object);
  return [d.sub, nameChain(d.object).join('<'), c, d.kind, drawPosOf(d.object).join(',')].join('|');
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Candidates

/** The census's own rule (visibility-census-lib isAddressable) plus the spike's two exclusions (skinned, stencil-writing material). */
export function isCandidate(d: FrameDraw): boolean {
  if (d.kind === 'batched' || d.sub === 'objbatch-proxy' || d.sub === 'terrain-base' || d.sub === 'terrain-overlay') return false;
  if (d.kind === 'instanced' && d.sub !== 'env-cell') return false;
  if (d.kind === 'skinned') return false;
  return !materialWritesStencil(censusMaterial(d.material));
}
export function censusMaterial(m: THREE.Material): CensusMaterial {
  return { stencilWrite: m.stencilWrite === true, stencilWriteMask: m.stencilWriteMask, stencilFunc: m.stencilFunc, stencilFail: m.stencilFail, stencilZFail: m.stencilZFail, stencilZPass: m.stencilZPass } as unknown as CensusMaterial;
}

export interface Candidate {
  draw: FrameDraw;
  key: string;
  /** Mesh-local bounds (union over instances for an InstancedMesh), so mvp = viewProj * matrixWorld. */
  min: Float64Array;
  max: Float64Array;
  matrixWorld: THREE.Matrix4;
}

const boxCache = new WeakMap<THREE.BufferGeometry, Map<string, Float64Array | null>>();

/** Bounds of the vertices a draw range references, in the geometry's local space; null when the range holds no vertex. */
function rangeBounds(g: THREE.BufferGeometry, start: number, count: number): Float64Array | null {
  const pos = g.getAttribute('position') as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
  if (!pos) return null;
  const idx = g.index;
  const total = idx ? idx.count : pos.count;
  const s = Math.max(0, start < 0 ? g.drawRange.start : start);
  const e = Math.min(total, (count < 0 ? g.drawRange.count : count) === Infinity ? total : s + (count < 0 ? g.drawRange.count : count));
  const k = `${s}:${e}`;
  let m = boxCache.get(g);
  if (!m) { m = new Map(); boxCache.set(g, m); }
  if (m.has(k)) return m.get(k)!;
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = s; i < e; i++) {
    const v = idx ? idx.getX(i) : i;
    const x = pos.getX(v), y = pos.getY(v), z = pos.getZ(v);
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
    if (z < z0) z0 = z; if (z > z1) z1 = z;
  }
  const res = x0 === Infinity ? null : Float64Array.from([x0, y0, z0, x1, y1, z1]);
  m.set(k, res);
  return res;
}

const tmpM = new THREE.Matrix4();
const tmpV = new THREE.Vector3();

/** Candidate boxes for every candidate draw. A mesh keeps its local bounds; an InstancedMesh gets the union of every instance's bounds in the mesh's space. */
export function buildCandidates(draws: readonly FrameDraw[]): Candidate[] {
  const out: Candidate[] = [];
  for (const d of draws) {
    if (!isCandidate(d)) continue;
    const b = rangeBounds(d.geometry, d.groupStart, d.groupCount);
    if (!b) continue;
    let min = b.slice(0, 3), max = b.slice(3, 6);
    if (d.kind === 'instanced') {
      const im = d.object as THREE.InstancedMesh;
      const u = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (let i = 0; i < im.count; i++) {
        im.getMatrixAt(i, tmpM);
        for (let c = 0; c < 8; c++) {
          tmpV.set(c & 1 ? max[0] : min[0], c & 2 ? max[1] : min[1], c & 4 ? max[2] : min[2]).applyMatrix4(tmpM);
          if (tmpV.x < u[0]) u[0] = tmpV.x; if (tmpV.x > u[3]) u[3] = tmpV.x;
          if (tmpV.y < u[1]) u[1] = tmpV.y; if (tmpV.y > u[4]) u[4] = tmpV.y;
          if (tmpV.z < u[2]) u[2] = tmpV.z; if (tmpV.z > u[5]) u[5] = tmpV.z;
        }
      }
      if (u[0] === Infinity) continue;
      min = Float64Array.from([u[0], u[1], u[2]]); max = Float64Array.from([u[3], u[4], u[5]]);
    }
    out.push({ draw: d, key: objectKey(d), min, max, matrixWorld: d.object.matrixWorld });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Occluders

export type OccluderRole = 'terrain' | 'shell' | 'door';

export interface OccluderSet {
  meshes: Array<OccluderMesh & { role: OccluderRole; seq: number }>;
  /** Triangles per role. */
  triangles: Record<OccluderRole, number>;
  /** Draws considered and why one was refused. */
  refused: Record<string, number>;
  /** Draw seqs of doors found (server objects whose root guid carries descriptor bit 0x1000) and of door draws refused. */
  doorGuids: string[];
}

/** Opaque, depth-writing and see-through-free: the only materials whose pixels reliably hide what is behind them. */
export function occluderMaterialProblem(m: THREE.Material): string | null {
  const x = m as THREE.Material & { map?: unknown; alphaMap?: unknown; opacity: number };
  if (m.transparent) return 'transparent';
  if (m.alphaTest > 0) return 'alphaTest (clip map)';
  if (m.userData && (m.userData as Record<string, unknown>).acTranslucentSurface) return 'translucent surface';
  if (m.depthWrite === false) return 'no depth write';
  if (m.depthTest === false) return 'no depth test';
  if (m.colorWrite === false) return 'no colour write';
  if (x.opacity < 1) return 'opacity < 1';
  if (x.alphaMap) return 'alphaMap';
  if (m.visible === false) return 'material hidden';
  if (m.stencilWrite === true) return 'stencil';
  return null;
}

function cullOf(m: THREE.Material, flip: boolean): CullMode {
  const side = m.side === THREE.DoubleSide ? 0 : m.side === THREE.BackSide ? 2 : 1;
  if (side === 0) return 0;
  return (flip ? (side === 1 ? 2 : 1) : side) as CullMode;
}

const instM = new THREE.Matrix4();
const tmpP = new THREE.Vector3();

/** Bake a draw's triangles into world space (one copy per instance). */
function bakeDraw(d: FrameDraw): { pos: Float32Array; idx: Uint32Array | null; cull: CullMode; instances: number } | null {
  const g = d.geometry;
  const posA = g.getAttribute('position') as THREE.BufferAttribute;
  if (!posA) return null;
  const total = g.index ? g.index.count : posA.count;
  const s = Math.max(0, d.groupStart < 0 ? g.drawRange.start : d.groupStart);
  const cnt = d.groupStart >= 0 ? d.groupCount : g.drawRange.count === Infinity ? total - s : g.drawRange.count;
  const e = Math.min(total, s + cnt);
  const n = Math.floor((e - s) / 3) * 3;
  if (n <= 0) return null;
  const inst = d.kind === 'instanced' ? (d.object as THREE.InstancedMesh) : null;
  const copies = inst ? inst.count : 1;
  if (copies <= 0) return null;
  // Compact the referenced vertices once.
  const remap = new Map<number, number>();
  const srcV: number[] = [];
  const localIdx = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const v = g.index ? g.index.getX(s + i) : s + i;
    let l = remap.get(v);
    if (l === undefined) { l = srcV.length; srcV.push(v); remap.set(v, l); }
    localIdx[i] = l;
  }
  const nv = srcV.length;
  const pos = new Float32Array(nv * copies * 3);
  const idx = new Uint32Array(n * copies);
  let flipCount = 0;
  for (let c = 0; c < copies; c++) {
    instM.copy(d.object.matrixWorld);
    if (inst) { const im = new THREE.Matrix4(); inst.getMatrixAt(c, im); instM.multiply(im); }
    if (instM.determinant() < 0) flipCount++;
    for (let v = 0; v < nv; v++) {
      tmpP.set(posA.getX(srcV[v]), posA.getY(srcV[v]), posA.getZ(srcV[v])).applyMatrix4(instM);
      const o = (c * nv + v) * 3;
      pos[o] = tmpP.x; pos[o + 1] = tmpP.y; pos[o + 2] = tmpP.z;
    }
    for (let i = 0; i < n; i++) idx[c * n + i] = localIdx[i] + c * nv;
  }
  // A mirrored instance flips its winding: three flips the front face too. A mixed set would need a split; the spike refuses it.
  if (flipCount !== 0 && flipCount !== copies) return null;
  return { pos, idx, cull: cullOf(d.material, flipCount === copies), instances: copies };
}

const DOOR_BIT = 0x1000;

/**
 * Terrain base draws, building-shell draws and door draws that pass occluderMaterialProblem, baked to world space. `doorGuids` are the hex guids of
 * server objects whose ObjectDescriptionFlags carry the Door bit (packages/shared/src/ace-enums.ts: Door = 0x00001000).
 */
export function buildOccluders(draws: readonly FrameDraw[], doorGuids: ReadonlySet<string>, scene?: THREE.Object3D): OccluderSet {
  const set: OccluderSet = { meshes: [], triangles: { terrain: 0, shell: 0, door: 0 }, refused: {}, doorGuids: [...doorGuids] };
  const refuse = (why: string): void => { set.refused[why] = (set.refused[why] ?? 0) + 1; };
  for (const d of draws) {
    let role: OccluderRole | null = null;
    if (d.sub === 'terrain-base') role = 'terrain';
    else if (d.sub === 'buildings') role = 'shell';
    else if (d.sub === 'server-object' && d.kind !== 'skinned' && d.kind !== 'batched') {
      for (let n: THREE.Object3D | null = d.object; n; n = n.parent) {
        const m = /^server_([0-9a-f]+)_/.exec(n.name || '');
        if (m) { if (doorGuids.has(m[1])) role = 'door'; break; }
      }
    }
    if (!role) continue;
    const problem = occluderMaterialProblem(d.material);
    if (problem) { refuse(`${role}: ${problem}`); continue; }
    const baked = bakeDraw(d);
    if (!baked) { refuse(`${role}: nothing to bake`); continue; }
    set.meshes.push({ tag: `${role}#${d.seq}`, pos: baked.pos, idx: baked.idx, cull: baked.cull, role, seq: d.seq });
    set.triangles[role] += baked.idx ? baked.idx.length / 3 : baked.pos.length / 9;
  }
  // Doors: the object batch (on in the DreamWeave edition) draws door parts through its BatchedMesh, so no door part reaches renderBufferDirect as its own
  // draw. The door's own part meshes are still in the scene graph at their current pose: take the ones visible up their whole parent chain. A batched door
  // enters the GPU order where the batch draws (the first objbatch-proxy draw).
  if (scene && doorGuids.size > 0) {
    const batchSeq = draws.find((d) => d.sub === 'objbatch-proxy')?.seq ?? Number.MAX_SAFE_INTEGER;
    const seen = new Set<THREE.Object3D>(draws.filter((d) => d.sub === 'server-object').map((d) => d.object));
    scene.traverse((root) => {
      const m = /^server_([0-9a-f]+)_/.exec(root.name || '');
      if (!m || !doorGuids.has(m[1])) return;
      root.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh || seen.has(mesh) || (mesh as unknown as { isSkinnedMesh?: boolean }).isSkinnedMesh) return;
        for (let p: THREE.Object3D | null = mesh; p; p = p.parent) if (p.visible === false) { refuse('door: not visible up its chain'); return; }
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        const groups = Array.isArray(mesh.material) ? mesh.geometry.groups : [null];
        mats.forEach((mat, gi) => {
          const g = groups[gi];
          const fd: FrameDraw = { seq: batchSeq, object: mesh, material: mat, geometry: mesh.geometry, groupStart: g ? g.start : -1, groupCount: g ? g.count : -1, sub: 'server-object', kind: 'mesh' };
          const problem = occluderMaterialProblem(mat);
          if (problem) { refuse(`door: ${problem}`); return; }
          const baked = bakeDraw(fd);
          if (!baked) { refuse('door: nothing to bake'); return; }
          set.meshes.push({ tag: `door#${m[1]}.${mesh.id}.${gi}`, pos: baked.pos, idx: baked.idx, cull: baked.cull, role: 'door', seq: batchSeq });
          set.triangles.door += baked.idx ? baked.idx.length / 3 : baked.pos.length / 9;
        });
      });
    });
  }
  return set;
}

export function doorGuidsFromFixture(objects: ReadonlyArray<Record<string, unknown>>): Set<string> {
  const s = new Set<string>();
  for (const o of objects) if (((o.objectDescFlags as number) & DOOR_BIT) !== 0) s.add((o.guid as number).toString(16));
  return s;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Punches

export interface PunchSet { meshes: OccluderMesh[]; triangles: number }

/** Every portal-punch triangle of the frame's erase draws: world-space vertices (the punch group sits at the origin). */
export function buildPunches(draws: readonly FrameDraw[]): PunchSet {
  const meshes: OccluderMesh[] = [];
  let tris = 0;
  for (const d of draws) {
    if (d.sub !== 'portal-punch') continue;
    if (punchRole(censusMaterial(d.material)) !== 'erase') continue;
    const posA = d.geometry.getAttribute('position') as THREE.BufferAttribute;
    const pos = new Float32Array(posA.count * 3);
    for (let i = 0; i < posA.count; i++) {
      tmpP.set(posA.getX(i), posA.getY(i), posA.getZ(i)).applyMatrix4(d.object.matrixWorld);
      pos[i * 3] = tmpP.x; pos[i * 3 + 1] = tmpP.y; pos[i * 3 + 2] = tmpP.z;
    }
    meshes.push({ tag: `punch#${d.seq}`, pos, idx: null, cull: 0 });
    tris += pos.length / 9;
  }
  return { meshes, triangles: tris };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// One frame of the buffer

/** projectionMatrix * matrixWorldInverse of the world camera, as three left them after the frame (column-major). */
export function viewProjOf(cam: THREE.Camera, out = new Float64Array(16)): Float64Array {
  return mul4(out, cam.projectionMatrix.elements, cam.matrixWorldInverse.elements);
}

/**
 * Build the buffer in the order the GPU draws what it holds: terrain, then every doorway punch erased (holes stay open), then shells and doors.
 * Returns the triangles submitted to the rasteriser.
 */
export function buildBuffer(buf: OcclusionBuffer, vp: ArrayLike<number>, occ: OccluderSet, punches: PunchSet): number {
  buf.clear();
  let n = 0;
  for (const m of occ.meshes) if (m.role === 'terrain') n += rasterizeMesh(buf, m, vp);
  for (const p of punches.meshes) erasePunchMesh(buf, p, vp);
  for (const m of occ.meshes) if (m.role !== 'terrain') n += rasterizeMesh(buf, m, vp);
  return n;
}

export interface BuildPhases { clearMs: number; terrainMs: number; punchMs: number; shellDoorMs: number }

/** buildBuffer with a clock around each phase (for the cost breakdown; the same work in the same order). */
export function buildBufferPhased(buf: OcclusionBuffer, vp: ArrayLike<number>, occ: OccluderSet, punches: PunchSet): BuildPhases {
  const now = (): number => Number(process.hrtime.bigint()) / 1e6;
  const t0 = now();
  buf.clear();
  const t1 = now();
  for (const m of occ.meshes) if (m.role === 'terrain') rasterizeMesh(buf, m, vp);
  const t2 = now();
  for (const p of punches.meshes) erasePunchMesh(buf, p, vp);
  const t3 = now();
  for (const m of occ.meshes) if (m.role !== 'terrain') rasterizeMesh(buf, m, vp);
  const t4 = now();
  return { clearMs: t1 - t0, terrainMs: t2 - t1, punchMs: t3 - t2, shellDoorMs: t4 - t3 };
}

const mvp = new Float64Array(16);

/** Test every candidate: out[i] = 1 when it would be culled. Returns how many. */
export function testCandidates(buf: OcclusionBuffer, vp: ArrayLike<number>, cands: readonly Candidate[], out: Uint8Array, slices = 1): number {
  let n = 0;
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i];
    mul4(mvp, vp, c.matrixWorld.elements);
    const hit = slices > 1 ? boxOccludedSliced(buf, mvp, c.min[0], c.min[1], c.min[2], c.max[0], c.max[1], c.max[2], slices) : boxOccluded(buf, mvp, c.min[0], c.min[1], c.min[2], c.max[0], c.max[1], c.max[2]);
    out[i] = hit ? 1 : 0;
    if (hit) n++;
  }
  return n;
}

/**
 * The same test replayed in the GPU's own draw order: occluders and punch erases are applied when their draw comes, and each candidate is tested
 * against what is in the buffer at ITS draw. This is the model of "zero samples at its place in the frame" the census measures, so a candidate it
 * culls must have had no sample (a candidate it culls and the census sampled is a model error, a false cull in the strict sense).
 */
export function testInDrawOrder(buf: OcclusionBuffer, vp: ArrayLike<number>, draws: readonly FrameDraw[], occ: OccluderSet, punches: PunchSet, cands: readonly Candidate[], slices = 1): Uint8Array {
  const out = new Uint8Array(cands.length);
  const occBySeq = new Map<number, OccluderMesh[]>();
  for (const m of occ.meshes) { const l = occBySeq.get(m.seq); if (l) l.push(m); else occBySeq.set(m.seq, [m]); }
  const punchBySeq = new Map<number, OccluderMesh>();
  for (const p of punches.meshes) punchBySeq.set(Number(p.tag.slice(6)), p);
  const candBySeq = new Map<number, number>();
  cands.forEach((c, i) => candBySeq.set(c.draw.seq, i));
  buf.clear();
  for (const d of draws) {
    const o = occBySeq.get(d.seq);
    if (o) for (const m of o) rasterizeMesh(buf, m, vp);
    const p = punchBySeq.get(d.seq);
    if (p) erasePunchMesh(buf, p, vp);
    const ci = candBySeq.get(d.seq);
    if (ci !== undefined) {
      const c = cands[ci];
      mul4(mvp, vp, c.matrixWorld.elements);
      out[ci] = (slices > 1 ? boxOccludedSliced(buf, mvp, c.min[0], c.min[1], c.min[2], c.max[0], c.max[1], c.max[2], slices) : boxOccluded(buf, mvp, c.min[0], c.min[1], c.min[2], c.max[0], c.max[1], c.max[2])) ? 1 : 0;
    }
  }
  return out;
}

/** Whether the camera draws through the world mirror (scene/WorldMirror.ts AC_MIRROR_X_KEY). */
export function cameraMirrored(cam: THREE.Camera): boolean { return cam.userData?.acMirrorX === true; }
