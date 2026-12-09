/**
 * tools/lib/object-census-report.ts: the grouping and printing of the object census, over hand-built census reads; and the renderer-side collector over real three.js
 * objects with a stub registry (which parts count as batched, refused, hidden, outside the frustum).
 */
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { buildReport, formatReport, groupByReason, groupBySetup, rootRows, totalsOf, type CensusRootRow, type ObjectCensus } from '../tools/lib/object-census-report';
import { collectObjectCensus, ownDraws } from '../packages/renderer/src/dreamweave/perf/objectCensus';
import type { ObjectBatchRegistry } from '../packages/renderer/src/dreamweave/perf/objectBatch/ObjectBatchRegistry';

const row = (guid: number, setupId: number, name: string, p: Partial<CensusRootRow> = {}): CensusRootRow => ({ guid, wcid: 7, name, setupId, meshes: 0, object: 0, clip: 0, plain: 0, unbatched: {}, ...p });
const sample = (roots: CensusRootRow[], p: Partial<ObjectCensus> = {}): ObjectCensus => ({ roots, totalRoots: roots.length, suppressedRoots: 0, hiddenRoots: 0, outsideFrustumRoots: 0, registry: { frame: 1, active: true }, ...p });

const A = row(0x50000001, 0x2000001, 'Wisp', { meshes: 10, object: 2, clip: 3, unbatched: { 'unshared-material': { meshes: 4, draws: 4 }, 'render-order': { meshes: 1, draws: 1 } } });
const B = row(0x50000002, 0x2000001, 'Wisp', { meshes: 10, clip: 10 });
const C = row(0x50000003, 0x2000002, 'Drudge', { meshes: 6, plain: 1, unbatched: { 'unshared-material': { meshes: 2, draws: 6 }, 'array-full': { meshes: 3, draws: 3 } } });

// The suppression flag lives behind a private symbol in offscreenObjects.ts: stand in for its reader with a set the test fills.
const suppressedRoots = vi.hoisted(() => new WeakSet<object>());
vi.mock('../packages/renderer/src/dreamweave/perf/offscreenObjects', () => ({ isOffscreenSuppressed: (o: object) => suppressedRoots.has(o) }));

describe('object census grouping', () => {
  const crowd = new Set([0x50000001, 0x50000003]);
  const rows = rootRows(sample([B, A, C]), crowd);

  it('marks crowd membership by guid and sorts roots by unbatched draws, ties by guid', () => {
    expect(rows.map((r) => [r.guid, r.crowd, r.unbatchedMeshes, r.unbatchedDraws])).toEqual([[0x50000003, true, 5, 9], [0x50000001, true, 5, 5], [0x50000002, false, 0, 0]]);
  });

  it('totals add every root, meshes split as batched plus unbatched', () => {
    const t = totalsOf(rows);
    expect(t).toMatchObject({ roots: 3, meshes: 26, object: 2, clip: 13, plain: 1, unbatchedMeshes: 10, unbatchedDraws: 14 });
    expect(t.object + t.clip + t.plain + t.unbatchedMeshes).toBe(t.meshes);
    expect(t.byReason['unshared-material']).toEqual({ meshes: 6, draws: 10 });
  });

  it('groups by setup (names merged, crowd count) sorted by unbatched draws', () => {
    const g = groupBySetup(rows);
    expect(g.map((x) => [x.setupId, x.roots, x.crowdRoots, x.unbatchedDraws])).toEqual([[0x2000002, 1, 1, 9], [0x2000001, 2, 1, 5]]);
    expect(g[1].names).toEqual(['Wisp']);
    expect(g[1].byReason).toEqual({ 'unshared-material': { meshes: 4, draws: 4 }, 'render-order': { meshes: 1, draws: 1 } });
  });

  it('groups by reason with distinct root and setup counts, sorted by draws', () => {
    expect(groupByReason(rows)).toEqual([
      { reason: 'unshared-material', meshes: 6, draws: 10, roots: 2, setups: 2 },
      { reason: 'array-full', meshes: 3, draws: 3, roots: 1, setups: 1 },
      { reason: 'render-order', meshes: 1, draws: 1, roots: 1, setups: 1 },
    ]);
  });

  it('builds a report over several frames (detail from the last, totals per frame) and prints it', () => {
    const rep = buildReport('scn', [{ gl: 900, sample: sample([A]) }, { gl: 910, sample: sample([A, B, C], { suppressedRoots: 4 }) }], crowd);
    expect(rep.frames.map((f) => [f.gl, f.totals.roots])).toEqual([[900, 1], [910, 3]]);
    expect(rep.totals.roots).toBe(3);
    expect(rep.crowdMembersKnown).toBe(2);
    const text = formatReport(rep).join('\n');
    expect(text).toContain('GL draws 910');
    expect(text).toContain('suppressed off-screen 4');
    expect(text).toContain('0x2000002');
    expect(text).toMatch(/unshared-material\s+6m\s+10d/);
    expect(() => buildReport('scn', [], crowd)).toThrow(/no frames/);
  });
});

describe('collectObjectCensus (renderer side)', () => {
  function camera(): THREE.PerspectiveCamera { const c = new THREE.PerspectiveCamera(60, 1, 0.1, 100); c.position.set(0, 0, 10); c.lookAt(0, 0, 0); c.updateMatrixWorld(true); return c; }
  const mesh = (x: number, mat: THREE.Material | THREE.Material[] = new THREE.MeshBasicMaterial()): THREE.Mesh => { const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat); m.position.set(x, 0, 0); m.updateMatrixWorld(true); return m; };
  const rootOf = (...kids: THREE.Object3D[]): THREE.Group => { const g = new THREE.Group(); for (const k of kids) g.add(k); g.updateMatrixWorld(true); return g; };
  const obj = (guid: number, m: THREE.Object3D | null) => ({ guid, weenieClassId: 9, name: `o${guid}`, setupId: 0x2000000 + guid, mesh: m });

  it('counts a batched part by class kind, a refused part by reason, and skips parts outside the frustum, hidden roots and particles', () => {
    const a = mesh(0), b = mesh(0.2), c = mesh(-0.2), far = mesh(500), p = mesh(0); p.name = 'particle_x';
    const reg = {
      stats: () => ({ frame: 5, active: true }),
      classKindOf: (m: THREE.Mesh) => (m === a ? 'clip' : m === c ? 'array' : null),
      isBatched: (m: THREE.Mesh) => m === a,
      reasonOf: (m: THREE.Mesh) => (m === b ? 'unshared-material' : null),
    } as unknown as ObjectBatchRegistry;
    const hidden = rootOf(mesh(0)); hidden.visible = false;
    const suppressed = rootOf(mesh(0)); suppressedRoots.add(suppressed);
    const onlyFar = rootOf(mesh(500));
    const c1 = collectObjectCensus([obj(1, rootOf(a, b, c, far, p)), obj(2, hidden), obj(3, suppressed), obj(4, onlyFar), obj(5, null)], reg, camera());
    expect(c1).toMatchObject({ totalRoots: 4, suppressedRoots: 1, hiddenRoots: 1, outsideFrustumRoots: 1, registry: { frame: 5, active: true } });
    expect(c1.roots).toHaveLength(1);
    // a: clip batched; b: refused; c: registered in a class that is off (class kind set, not batched); far and the particle do not count.
    expect(c1.roots[0]).toMatchObject({ guid: 1, wcid: 9, meshes: 3, object: 0, clip: 1, plain: 0 });
    expect(c1.roots[0].unbatched).toEqual({ 'unshared-material': { meshes: 1, draws: 1 }, 'class-off-or-suspended': { meshes: 1, draws: 1 } });
  });

  it('labels parts the registry has not classified, and every part when there is no registry; a material array costs one draw per group', () => {
    const reg = { stats: () => ({ frame: 1, active: false }), classKindOf: () => null, isBatched: () => false, reasonOf: () => null } as unknown as ObjectBatchRegistry;
    const multi = mesh(0, [new THREE.MeshBasicMaterial(), new THREE.MeshBasicMaterial()]);
    multi.geometry.clearGroups(); multi.geometry.addGroup(0, 6, 0); multi.geometry.addGroup(6, 6, 1); multi.geometry.addGroup(12, 6, 1);
    expect(ownDraws(multi)).toBe(3);
    const withReg = collectObjectCensus([obj(1, rootOf(mesh(0), multi))], reg, camera());
    expect(withReg.roots[0].unbatched).toEqual({ 'not-yet-classified': { meshes: 2, draws: 4 } });
    const noReg = collectObjectCensus([obj(1, rootOf(mesh(0)))], null, camera());
    expect(noReg.registry).toBeNull();
    expect(noReg.roots[0].unbatched).toEqual({ 'no-registry': { meshes: 1, draws: 1 } });
  });
});
