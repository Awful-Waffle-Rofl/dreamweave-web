/**
 * PERF candidate 3 (`?oneprog=`, dreamweave/perf/oneProgramMesh.ts): a server object's opaque double-sided
 * sub-meshes draw FrontSide, each triangle followed by a reversed copy on negated-normal vertices, so a part's
 * sub-meshes share one shader program (three compiles `side` into the program as DOUBLE_SIDED / FLIP_SIDED).
 *
 * Drives the shipped planner, ModelRenderer.createMesh, a real THREE.WebGLRenderer on the stub GL context
 * (three decides which program each material gets) and the real ServerObjectManager.buildMesh. No dat files.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { buildGfxObjGeometry, type GfxObjGeometry } from '../packages/renderer/src/models/GfxObjMesh.js';
import { attachReversed, buildReversedVertices, MAX_INDEXED_VERTICES, planOneProgram } from '../packages/renderer/src/dreamweave/perf/oneProgramMesh.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { applyRetailLighting } from '../packages/renderer/src/models/RetailLighting.js';
import { perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { overrideCacheKey } from '../packages/renderer/src/models/MaterialFactory.js';
import type { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { createStubRenderer } from './_harness/stubGl.js';

interface Poly { vertexIndices: number[]; posUVIndices: number[]; negUVIndices: number[]; posSurface: number; negSurface: number; sidesType: number; stippling: number }

const SURFACES = [0x08000001, 0x08000002, 0x08000003];

/** A GfxObj of four vertices (a unit quad's corners, normal +Z in AC axes) and the given triangles. */
function gfx(polys: Poly[]): GfxObj {
  const vertices = new Map<number, unknown>();
  [[0, 0], [1, 0], [0, 1], [1, 1]].forEach(([x, y], i) => vertices.set(i, {
    origin: { x, y, z: 0 }, normal: { x: 0, y: 0, z: 1 }, uvs: [{ u: 0.25 * i, v: 0.5 }],
  }));
  return {
    surfaces: SURFACES, vertexArray: { vertices }, polygons: polys, polygonMap: new Map(),
    physicsPolygons: new Map(), drawingBSP: null,
  } as unknown as GfxObj;
}

/** One triangle of `sides` (0 one-sided, 1 both faces) on surface index `s`, over vertices `v`. */
const tri = (s: number, sides: number, v: number[] = [0, 1, 2]): Poly => ({
  vertexIndices: v, posUVIndices: [0, 0, 0], negUVIndices: [], posSurface: s, negSurface: s, sidesType: sides, stippling: 1,
});

const allOpaque = (): boolean => true;
const plan = (polys: Poly[], opaque: (id: number) => boolean = allOpaque) => {
  const g = buildGfxObjGeometry(gfx(polys));
  return { g, plan: planOneProgram(g, SURFACES, opaque, buildReversedVertices(g), true) };
};
const cross = (p: Float32Array, a: number, b: number, c: number): number[] => {
  const u = [p[b * 3] - p[a * 3], p[b * 3 + 1] - p[a * 3 + 1], p[b * 3 + 2] - p[a * 3 + 2]];
  const w = [p[c * 3] - p[a * 3], p[c * 3 + 1] - p[a * 3 + 1], p[c * 3 + 2] - p[a * 3 + 2]];
  return [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
};

describe('the reversed copy of a double-sided triangle', () => {
  it('follows its triangle with reversed winding, negated normals and the same positions and UVs', () => {
    const { g, plan: p } = plan([tri(0, 1)]);
    expect(p).not.toBeNull();
    const sub = p!.subMeshes[0];
    expect(sub.indices.length).toBe(6);
    const [a, b, c, ra, rc, rb] = sub.indices;
    const v = p!.vertices;
    // the original keeps its indices into the base vertices
    expect([a, b, c]).toEqual([g.indices[0], g.indices[1], g.indices[2]]);
    // the copy sits on appended vertices: same position and UV as its original, normal negated
    for (const [o, r] of [[a, ra], [b, rb], [c, rc]]) {
      expect(r).toBeGreaterThanOrEqual(v.baseCount);
      expect([v.positions[r * 3], v.positions[r * 3 + 1], v.positions[r * 3 + 2]]).toEqual([g.positions[o * 3], g.positions[o * 3 + 1], g.positions[o * 3 + 2]]);
      expect([v.uvs[r * 2], v.uvs[r * 2 + 1]]).toEqual([g.uvs[o * 2], g.uvs[o * 2 + 1]]);
      for (let k = 0; k < 3; k++) expect(v.normals[r * 3 + k]).toBe(-g.normals[o * 3 + k]);
    }
    // reversed winding: the geometric normal of the copy opposes the original's
    const n0 = cross(v.positions, a, b, c), n1 = cross(v.positions, ra, rc, rb);
    // (ra, rc, rb) is the copy in draw order: its winding is the original's reversed
    expect(n0[0] * n1[0] + n0[1] * n1[1] + n0[2] * n1[2]).toBeLessThan(0);
    // and it is a front face from behind: (ra, rb, rc) would have matched the original
    expect(cross(v.positions, ra, rb, rc)).toEqual(n0);
    expect(sub.frontSide).toBe(true);
    expect(sub.reversed).toBe(true);
  });

  it('adds reversed vertices only for what a double-sided triangle uses', () => {
    const g = buildGfxObjGeometry(gfx([tri(0, 0, [0, 1, 2]), tri(1, 1, [1, 2, 3])]));
    const r = buildReversedVertices(g)!;
    expect(r.addedCount).toBe(3);
    expect(r.reversedOf[0]).toBe(-1);
  });

  it('leaves a GfxObj with no double-sided triangle, or none opaque, on the old sub-meshes', () => {
    expect(plan([tri(0, 0), tri(1, 0)]).plan).toBeNull();
    expect(plan([tri(0, 1)], () => false).plan).toBeNull();
  });

  it('converts only the opaque surfaces: a blended double-sided group stays DoubleSide', () => {
    const { plan: p } = plan([tri(0, 1), tri(1, 1)], (id) => id === SURFACES[0]);
    expect(p!.subMeshes.map((s) => [s.surfaceId, s.frontSide, s.converted])).toEqual([[SURFACES[0], true, true], [SURFACES[1], false, false]]);
    expect(p!.subMeshes[1].indices.length).toBe(3);
  });

  it('plans nothing unless every material of the build is fresh (no texture or palette override)', () => {
    const g = buildGfxObjGeometry(gfx([tri(0, 0), tri(0, 1, [0, 2, 3])]));
    expect(planOneProgram(g, SURFACES, allOpaque, buildReversedVertices(g), true)).not.toBeNull();
    expect(planOneProgram(g, SURFACES, allOpaque, buildReversedVertices(g), false)).toBeNull();
  });

  it('attachReversed keeps the reversed data on the geometry and leaves the base vertices as views of it (no second copy)', () => {
    const g = buildGfxObjGeometry(gfx([tri(0, 1)]));
    const before = Array.from(g.positions);
    const r = attachReversed(g)!;
    expect(g.reversed).toBe(r);
    expect(attachReversed(g)).toBe(r);
    expect(g.positions.buffer).toBe(r.positions.buffer);
    expect(Array.from(g.positions)).toEqual(before);
    expect(g.positions.length).toBe(before.length);
    expect(attachReversed(buildGfxObjGeometry(gfx([tri(0, 0)])))).toBeNull();
  });

  it('refuses a GfxObj that would pass a 16-bit index, and a SidesType 2 batch-ordered one', () => {
    const big = { positions: new Float32Array(MAX_INDEXED_VERTICES * 3), normals: new Float32Array(MAX_INDEXED_VERTICES * 3), uvs: new Float32Array(MAX_INDEXED_VERTICES * 2), indices: new Uint16Array([0, 1, 2]), surfaceIndices: [0], doubleSided: [true], clampUV: [false], batchOrdered: false } as GfxObjGeometry;
    expect(buildReversedVertices(big)).toBeNull();
    const ordered = { ...buildGfxObjGeometry(gfx([tri(0, 1)])), batchOrdered: true };
    expect(planOneProgram(ordered, SURFACES, allOpaque, buildReversedVertices(ordered), true)).toBeNull();
  });
});

describe('draw order inside one part', () => {
  /** The original triangle sequence a plan draws: indices of the base (non-reversed) triangles, in order. */
  const baseTris = (p: NonNullable<ReturnType<typeof plan>['plan']>): string[] => {
    const out: string[] = [];
    for (const s of p.subMeshes) {
      const step = s.converted ? 6 : 3;
      for (let i = 0; i < s.indices.length; i += step) out.push(s.indices.slice(i, i + 3).join(','));
    }
    return out;
  };

  it('keeps every converted sub-mesh where it was: one-sided s0, one-sided s1, double s0 do not merge', () => {
    // groups in first-appearance order: (s0 single), (s1 single), (s0 double)
    const { g, plan: p } = plan([tri(0, 0, [0, 1, 2]), tri(1, 0, [1, 2, 3]), tri(0, 1, [0, 2, 3])]);
    expect(p!.subMeshes.map((s) => [s.surfaceId, s.converted, s.split])).toEqual([
      [SURFACES[0], false, false], [SURFACES[1], false, false], [SURFACES[0], true, true],
    ]);
    // the legacy draw order is the group order; the plan's base triangles come in the same order
    expect(baseTris(p!)).toEqual([0, 1, 2].map((t) => Array.from(g.indices.slice(t * 3, t * 3 + 3)).join(',')));
  });

  it('merges a converted sub-mesh into the one just before it for the same surface, in the order drawn, on one plain material', () => {
    const { g, plan: p } = plan([tri(0, 0, [0, 1, 2]), tri(0, 1, [0, 2, 3])]);
    expect(p!.subMeshes.length).toBe(1);
    const s = p!.subMeshes[0];
    expect(s.split).toBe(false);
    expect(s.frontSide).toBe(true);
    expect(s.indices.length).toBe(3 + 6);
    expect(s.indices.slice(0, 3)).toEqual(Array.from(g.indices.slice(0, 3)));
    expect(s.indices.slice(3, 6)).toEqual(Array.from(g.indices.slice(3, 6)));
  });

  it('merges a one-sided group that follows a converted one of the same surface too', () => {
    const { plan: p } = plan([tri(0, 1, [0, 1, 2]), tri(0, 0, [0, 2, 3])]);
    expect(p!.subMeshes.length).toBe(1);
    expect(p!.subMeshes[0].indices.length).toBe(6 + 3);
  });

  it('interleaves each copy right after its triangle (a depth tie is won by the same triangle as before)', () => {
    const { g, plan: p } = plan([tri(0, 1, [0, 1, 2]), tri(0, 1, [0, 2, 3])]);
    const s = p!.subMeshes[0];
    expect(s.indices.slice(0, 3)).toEqual(Array.from(g.indices.slice(0, 3)));
    expect(s.indices.slice(6, 9)).toEqual(Array.from(g.indices.slice(3, 6)));
    for (const at of [3, 9]) for (const i of s.indices.slice(at, at + 3)) expect(i).toBeGreaterThanOrEqual(p!.vertices.baseCount);
  });
});

type Calls = Array<{ surfaceId: number; frontSide: boolean; clampUV: boolean; split: boolean }>;

/**
 * A ModelRenderer over synthetic GfxObjs, with MaterialFactory's material policy: a build with a texture or palette
 * override gets a FRESH material per call, any other build the shared cached one (keyed as the real factory keys it).
 * Each material is a real retail-lit Lambert whose side follows the request.
 */
function renderer(objs: Record<number, Poly[]>) {
  const calls: Calls = [];
  const cache = new Map<string, THREE.Material>();
  const make = (frontSide: boolean): THREE.Material => applyRetailLighting(new THREE.MeshLambertMaterial({ color: 0xffffff, side: frontSide ? THREE.FrontSide : THREE.DoubleSide }), 'object');
  const factory = {
    getSurface: () => ({ type: 0x2, translucency: 0, luminosity: 0 }),
    getMaterial: (surfaceId: number, _p: unknown, textureOverrides: unknown, paletteColors: unknown, frontSide = false, clampUV = false, split = false) => {
      calls.push({ surfaceId, frontSide, clampUV, split });
      if (textureOverrides || paletteColors) return make(frontSide);
      const key = `${surfaceId}:${frontSide ? 'f' : ''}${clampUV ? 'c' : ''}${split ? 'd' : ''}`;
      let m = cache.get(key);
      if (!m) { m = make(frontSide); cache.set(key, m); }
      return m;
    },
  };
  const model = new (class extends ModelRenderer {
    loadGfxObj(id: number): GfxObj { return gfx(objs[id]); }
  })({} as never, factory as never);
  return { model, calls };
}

const PALETTE = [0xff112233];
type M = THREE.Mesh<THREE.BufferGeometry, THREE.Material>;

/**
 * The base triangles (reversed copies left out) of one part in the order three draws them: its opaque sub-meshes
 * sorted by renderOrder, then material id (painterSortStable; every sub-mesh of a part shares one z, then the mesh id).
 */
function drawnBaseTriangles(group: THREE.Group, baseVertices = 4): string[] {
  const meshes = (group.children as M[]).map((m, i) => ({ m, i }));
  meshes.sort((a, b) => a.m.renderOrder - b.m.renderOrder || (a.m.material as unknown as { id: number }).id - (b.m.material as unknown as { id: number }).id || a.i - b.i);
  return meshes.flatMap(({ m }) => {
    const idx = Array.from(m.geometry.index!.array);
    const out: string[] = [];
    for (let i = 0; i < idx.length; i += 3) if (idx[i] < baseVertices && idx[i + 1] < baseVertices && idx[i + 2] < baseVertices) out.push(`${m.userData.surfaceId}:${idx.slice(i, i + 3).join(',')}`);
    return out;
  });
}

// opaque surfaces 0, 1 and 2, each one-sided and double-sided, alternating the way a body does
const BODY = [tri(0, 0, [0, 1, 2]), tri(1, 1, [1, 2, 3]), tri(2, 0, [0, 1, 3]), tri(1, 0, [0, 2, 3]), tri(0, 1, [0, 1, 3]), tri(2, 1, [0, 1, 2])];
/** Neighbours of one surface merge; an intervening group stops it. */
const MERGES = [tri(0, 0, [0, 1, 2]), tri(0, 1, [0, 2, 3]), tri(1, 0, [1, 2, 3]), tri(2, 1, [0, 1, 3]), tri(1, 1, [0, 1, 2])];
/** The cached-path reorder: one-sided s0, one-sided s1, double s0. */
const LAYERS = [tri(0, 0, [0, 1, 2]), tri(1, 0, [1, 2, 3]), tri(0, 1, [0, 2, 3])];

describe('ModelRenderer.createMesh', () => {
  it('without the switch builds the old structure: a DoubleSide sub-mesh per double-sided group, base vertex arrays', () => {
    const { model } = renderer({ 1: BODY });
    const group = model.createMesh(1, undefined, PALETTE)!;
    const sides = group.children.map((c) => (c as M).material.side);
    expect(sides.filter((s) => s === THREE.DoubleSide).length).toBeGreaterThan(0);
    const total = group.children.reduce((n, c) => n + ((c as THREE.Mesh).geometry.index!.count / 3), 0);
    expect(total).toBe(BODY.length);
    for (const c of group.children) expect((c as THREE.Mesh).geometry.getAttribute('position').count).toBe(4);
  });

  it('with the switch builds every opaque sub-mesh FrontSide, with the reversed copies', () => {
    const { model, calls } = renderer({ 1: BODY });
    const old = model.createMesh(1, undefined, PALETTE)!;
    calls.length = 0;
    const on = model.createMesh(1, undefined, PALETTE, false, true)!;
    const meshes = on.children as M[];
    expect(meshes.every((m) => m.material.side === THREE.FrontSide)).toBe(true);
    expect(calls.every((c) => c.frontSide)).toBe(true);
    expect(meshes.length).toBeLessThanOrEqual(old.children.length);
    const triangles = (g: THREE.Group): number => g.children.reduce((n, c) => n + (c as THREE.Mesh).geometry.index!.count / 3, 0);
    expect(triangles(on)).toBe(triangles(old) + BODY.filter((p) => p.sidesType === 1).length);
  });

  for (const [name, polys] of [['BODY', BODY], ['MERGES', MERGES], ['LAYERS', LAYERS]] as const) {
    it(`override path (fresh materials): ${name} draws its base triangles in the order the old sub-meshes did (three's opaque sort emulated)`, () => {
      const { model } = renderer({ 1: polys });
      const old = drawnBaseTriangles(model.createMesh(1, undefined, PALETTE)!);
      const on = drawnBaseTriangles(model.createMesh(1, undefined, PALETTE, false, true)!);
      expect(on).toEqual(old);
      expect(old.length).toBe(polys.length);
    });
  }

  it('cached path (no override), factory warmed in another order: the switch builds the old sub-meshes, so the order is the old one', () => {
    // warm both factories the same way: another object made the double-sided s0 material before the one-sided ones
    const warm = [tri(0, 1, [0, 1, 2]), tri(1, 0, [0, 1, 3])];
    const arm = (oneProgram: boolean) => {
      const { model } = renderer({ 1: LAYERS, 2: warm });
      model.createMesh(2, undefined, undefined, false, oneProgram);
      const g = model.createMesh(1, undefined, undefined, false, oneProgram)!;
      return { g, seq: drawnBaseTriangles(g) };
    };
    const off = arm(false), on = arm(true);
    expect(on.seq).toEqual(off.seq);
    expect(on.g.children.map((c) => (c as M).material.side)).toEqual(off.g.children.map((c) => (c as M).material.side));
    expect(on.g.children.some((c) => (c as THREE.Mesh).userData.oneProgramConverted)).toBe(false);
    // the warm-up really does draw the double-sided s0 triangle first in the old order (the order a cached-path conversion would break)
    expect(off.seq).toEqual([`${SURFACES[0]}:0,3,2`, `${SURFACES[1]}:1,3,2`, `${SURFACES[0]}:0,2,1`]);
  });

  it('with the switch but nothing double-sided and opaque, builds what the switch-off path builds', () => {
    const { model } = renderer({ 1: [tri(0, 0), tri(1, 0, [1, 2, 3])] });
    const a = model.createMesh(1, undefined, PALETTE)!, b = model.createMesh(1, undefined, PALETTE, false, true)!;
    expect(b.children.map((c) => (c as THREE.Mesh).geometry.index!.count)).toEqual(a.children.map((c) => (c as THREE.Mesh).geometry.index!.count));
  });

  it('a building pass never takes the one-program path', () => {
    const { model } = renderer({ 1: BODY });
    const g = model.createMesh(1, undefined, PALETTE, true, true)!;
    expect(g.children.some((c) => (c as M).material.side === THREE.DoubleSide)).toBe(true);
  });

  it('a GfxObj built twice keeps one reversed-array set, owned by its geometry', () => {
    const { model } = renderer({ 1: BODY });
    const a = model.createMesh(1, undefined, PALETTE, false, true)!, b = model.createMesh(1, undefined, PALETTE, false, true)!;
    const arr = (g: THREE.Group) => (g.children.find((c) => (c as THREE.Mesh).userData.oneProgramConverted) as M).geometry.getAttribute('position').array;
    expect(arr(a)).toBe(arr(b));
    expect(model.getGeometry(1)!.reversed).not.toBeNull();
  });
});

describe('programs: what three compiles for the part', () => {
  const draw = (group: THREE.Group): { programs: number; switches: number } => {
    const { renderer: r, stub } = createStubRenderer();
    const scene = new THREE.Scene();
    scene.add(new THREE.AmbientLight(0xffffff, 1));
    scene.add(group);
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.set(0.5, 0.5, 2);
    r.render(scene, camera);
    stub.reset();
    r.render(scene, camera);
    const programs = new Set<number>();
    for (const c of group.children) programs.add((r.properties.get((c as THREE.Mesh).material) as { currentProgram: { id: number } }).currentProgram.id);
    const out = { programs: programs.size, switches: stub.log.programSwitches };
    r.dispose();
    return out;
  };

  it('without the switch a part alternating one-sided and double-sided surfaces uses two programs and switches between them', () => {
    const { model } = renderer({ 1: BODY });
    const off = draw(model.createMesh(1, undefined, PALETTE)!);
    expect(off.programs).toBe(2);
    expect(off.switches).toBeGreaterThanOrEqual(2);
  });

  it('with the switch every sub-mesh of the part draws with one program and nothing switches inside the part', () => {
    const { model } = renderer({ 1: BODY });
    const on = draw(model.createMesh(1, undefined, PALETTE, false, true)!);
    expect(on.programs).toBe(1);
    expect(on.switches).toBeLessThanOrEqual(1);
  });
});

describe('the switch', () => {
  const inputs = { search: '', dreamWeave: true, urlOverrides: false, dreamWeaveDefault: true };
  it('is on in the DreamWeave edition, and ?oneprog=0 turns it off on every build; upstream stays off', () => {
    expect(perfSwitchOn('oneprog', inputs)).toBe(true);
    expect(perfSwitchOn('oneprog', { ...inputs, search: '?oneprog=0' })).toBe(false);
    expect(perfSwitchOn('oneprog', { ...inputs, dreamWeave: false })).toBe(false);
  });

  it('the override-material key tells a converted double-sided variant from the one-sided material of the same surface', () => {
    const a = overrideCacheKey(1, undefined, undefined, undefined, true, false);
    expect(overrideCacheKey(1, undefined, undefined, undefined, true, false, true)).not.toBe(a);
    expect(overrideCacheKey(1, undefined, undefined, undefined, true, false, false)).toBe(a);
  });
});

describe('ServerObjectManager hands the switch to the object build', () => {
  afterEach(() => { vi.resetModules(); delete (globalThis as { location?: unknown }).location; });

  async function buildArgs(search: string): Promise<unknown[]> {
    vi.resetModules();
    (globalThis as { location?: unknown }).location = { search };
    const { setEdition } = await import('../packages/renderer/src/dreamweave/edition.js');
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const { ServerObjectManager } = await import('../packages/renderer/src/world/ServerObjectManager.js');
    let args: unknown[] = [];
    const smr = { createSetupMeshWithOverrides: (...a: unknown[]) => { args = a; return new THREE.Group(); }, loadSetupModel: () => null };
    const som = new ServerObjectManager(smr as never, { loadPaletteColors: () => null } as never, { add: () => {}, remove: () => {} } as never);
    const data = {
      guid: 0x80007777, name: 'N', weenieClassId: 300, itemType: 0, position: null, setupId: 0x02000abc, motionTableId: 0, iconId: 1,
      physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
      containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0,
      uiEffects: 0, usable: 0, velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0, objScale: 1, translucency: 0, defaultScript: 0,
      defaultScriptIntensity: 1, iconOverlayId: 0, iconUnderlayId: 0,
    };
    som.createObject(data as never);
    return args;
  }

  it('passes oneProgram = true by default in DreamWeave and false with ?oneprog=0', async () => {
    expect((await buildArgs(''))[6]).toBe(true);
    expect((await buildArgs('?oneprog=0'))[6]).toBe(false);
  });
});
