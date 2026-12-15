/**
 * tools/lib/visibility-census-lib.ts and tools/visibility-census.ts: the in-page query capture, the aggregation and the CLI's arguments and exit codes.
 *
 * The capture is the very source string the game page gets, evaluated against a REAL THREE.WebGLRenderer on the recording stub context
 * (tests/_harness/stubGl.ts), so three itself decides the draw order, the passes and which meshes the frustum drops. The stub has no GPU, so its occlusion
 * queries are modelled by a rule on the drawn mesh's name (the only thing this file fakes): the queries' bracketing of each draw, their polling, the
 * pass classification, the controls and the cleanup are the shipped code. The real-GPU behaviour is checked by the live run (the controls in every census).
 *
 * The aggregation tests at the bottom run on a fixture cut from a real run's JSON (tests/fixtures/visibility-census-town-40fps.json).
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { createStubRenderer } from './_harness/stubGl.js';
import {
  CENSUS_CAPTURE_SRC, PASS_NOTES, SUBSYSTEM_SRC, analyzeCensus, cellHex, envCellRole, formatCensusSummary, isAddressable, isInteriorCell, rootInView, materialWritesStencil, parseServerName, punchRole, serverRootOf,
  type CensusDrawRow, type CensusMaterial, type CensusObject, type CensusRecord, type PassKind,
} from '../tools/lib/visibility-census-lib.ts';
import { EXIT_REFUSED, EXIT_UNTRUSTED, EXIT_USAGE, MAX_FRAMES, parseArgs, runCensus, visibilityCensusTask, type CensusDeps, type CensusOptions } from '../tools/visibility-census.ts';
import type { PerfScenario } from '../tools/lib/perf-scenario.ts';

type Capture = (renderer: unknown, scene: unknown, frames: number, next: () => Promise<void>, subsystemSrc: string, resolveMs: number) => Promise<CensusRecord>;
const capture = new Function(`return (${CENSUS_CAPTURE_SRC})`)() as Capture;

// ---------------------------------------------------------------------------------------------------------------------------------
// A fake query layer over the stub context

interface FakeQuery { draws0: number; result: number; polls: number }
interface QueryRig {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  /** Names (prefix match) of meshes whose draw "passes a sample". Everything else reports none. */
  sampled: { prefixes: string[] };
  /** Polls a query answers "not yet" before it is available (Infinity: never). */
  availableAfter: { polls: number };
  stats: { created: number; deleted: number; begun: number; ended: number; nestedBegins: number; liveBegun: number };
  /** One frame: render the world, and, when a hook is set, whatever else a frame does (a shadow draw, a render target). */
  frame: () => Promise<void>;
  extra: { fn: (() => void) | null };
  mesh: (name: string, x?: number) => THREE.Mesh;
}

/** The controls that must read samples on a healthy GPU (the other three, off-screen, depth-occluded and stencil-Never, read 0). */
/** Control meshes the capture adds: off-screen, full-screen, depth-pass, depth-occluder, depth-occluded, stencil-Never. */
const CONTROL_COUNT = 6;
const DEFAULT_SAMPLED_CONTROLS = ['vc_control_fullscreen', 'vc_control_depthpass', 'vc_control_depthoccluder'];

function makeRig(opts: { noQueries?: boolean; withPlainClasses?: boolean } = {}): QueryRig {
  const { renderer, stub } = createStubRenderer(64, 64);
  const sampled = { prefixes: ['vis_', ...DEFAULT_SAMPLED_CONTROLS] };
  const availableAfter = { polls: 1 };
  const stats = { created: 0, deleted: 0, begun: 0, ended: 0, nestedBegins: 0, liveBegun: 0 };
  let current = '';
  let open: FakeQuery | null = null;
  const fake = new Proxy(stub.gl as unknown as Record<string, unknown>, {
    get(target, prop) {
      if (opts.noQueries && (prop === 'createQuery' || prop === 'beginQuery')) return undefined;
      if (prop === 'createQuery') return () => { stats.created++; return { draws0: 0, result: 0, polls: 0 } as FakeQuery; };
      if (prop === 'deleteQuery') return () => { stats.deleted++; };
      if (prop === 'beginQuery') return (_t: number, q: FakeQuery) => { stats.begun++; if (open) stats.nestedBegins++; open = q; q.draws0 = stub.log.draws; q.polls = 0; };
      if (prop === 'endQuery') return () => {
        stats.ended++;
        const q = open; open = null;
        if (q) q.result = stub.log.draws > q.draws0 && sampled.prefixes.some((p) => current.startsWith(p)) ? 1 : 0;
      };
      if (prop === 'getQueryParameter') return (q: FakeQuery, pname: number) => {
        if (pname === (stub.gl as unknown as Record<string, number>).QUERY_RESULT_AVAILABLE) { q.polls++; return q.polls > availableAfter.polls; }
        return q.result;
      };
      const v = target[prop as string];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  (renderer as unknown as { getContext: () => unknown }).getContext = () => fake;
  // Which object the stub is drawing right now (the stub has no idea): the rule that decides a query's result reads it.
  const realRbd = renderer.renderBufferDirect;
  renderer.renderBufferDirect = function (this: THREE.WebGLRenderer, ...args: Parameters<typeof realRbd>) { current = (args[4] as THREE.Object3D).name; return realRbd.apply(this, args); } as typeof realRbd;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
  camera.position.set(0, 0, 5);
  camera.updateMatrixWorld();
  const extra = { fn: null as (() => void) | null };
  const rig: QueryRig = {
    renderer, scene, camera, sampled, availableAfter, stats, extra,
    mesh(name, x = 0) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
      m.name = name; m.position.set(x, 0, 0);
      scene.add(m);
      return m;
    },
    async frame() { renderer.render(scene, camera); extra.fn?.(); },
  };
  if (opts.withPlainClasses !== false) {
    // The control meshes are built from classes found in the scene: a plain Mesh, a plain BufferGeometry and a MeshBasicMaterial.
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0.1, 0, 0, 0, 0.1, 0], 3));
    const plain = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
    plain.name = 'vis_plain';
    scene.add(plain);
  }
  return rig;
}

const run = (rig: QueryRig, frames = 2, resolveMs = 500, next?: () => Promise<void>): Promise<CensusRecord> =>
  capture(rig.renderer, rig.scene, frames, next ?? (() => rig.frame()), SUBSYSTEM_SRC, resolveMs);

const nameOf = (rec: CensusRecord, row: CensusRecord['draws'][number]): string => rec.objects[row[0]].n;

describe('the capture: a query around every draw, drawn with its real material', () => {
  it('records a sampled and an unsampled draw, with each draw bracketed by its own query', async () => {
    const rig = makeRig();
    rig.mesh('vis_front'); rig.mesh('hid_behind', 0.5);
    const rec = await run(rig, 2);
    const rows = rec.draws.filter((d) => ['vis_front', 'hid_behind'].includes(nameOf(rec, d)));
    expect(rows.length).toBe(4); // two meshes, two frames
    for (const r of rows) {
      expect(r[6], `${nameOf(rec, r)} state`).toBe(nameOf(rec, r) === 'vis_front' ? 1 : 0);
      expect(r[7], 'three really submitted a draw call').toBe(1);
    }
    expect(rig.stats.nestedBegins).toBe(0);
    expect(rig.stats.begun).toBe(rig.stats.ended);
    expect(rec.resolve.unresolved).toBe(0);
    expect(rec.resolve.notQueried).toBe(0);
  });

  it('draws with the real material and changes nothing about what is drawn (controls aside)', async () => {
    const rig = makeRig();
    const a = rig.mesh('vis_a'); rig.mesh('vis_b', 1);
    const mat = a.material as THREE.MeshBasicMaterial;
    mat.stencilWrite = true; mat.stencilWriteMask = 0x80; mat.stencilZPass = THREE.ReplaceStencilOp; mat.colorWrite = false;
    // Baseline: the stub's draw-call count for plain frames.
    const calls: number[] = [];
    const orig = rig.renderer.renderBufferDirect;
    rig.renderer.renderBufferDirect = function (...args: Parameters<typeof orig>) { calls.push(1); return orig.apply(this, args); };
    await rig.frame();
    const perFrame = calls.length;
    calls.length = 0;
    const rec = await run(rig, 3);
    // 1 warm frame + 3 recorded, each drawing perFrame world meshes plus the controls.
    expect(calls.length).toBe(4 * (perFrame + CONTROL_COUNT));
    rig.renderer.renderBufferDirect = orig;
    const m = rec.materials.find((x) => x.stencilWriteMask === 0x80)!;
    expect(m).toBeDefined();
    expect(m.stencilZPass).toBe(THREE.ReplaceStencilOp);
    expect(m.colorWrite).toBe(false);
    expect(materialWritesStencil(m)).toBe(true);
  });

  it('classifies passes: the world scene to the canvas, shadow draws (scene null), a render target, another scene', async () => {
    const rig = makeRig();
    const caster = rig.mesh('vis_caster');
    const rt = new THREE.WebGLRenderTarget(16, 16);
    const other = new THREE.Scene();
    const otherMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()); otherMesh.name = 'vis_other';
    other.add(otherMesh);
    // three draws shadow casters from inside render() (WebGLShadowMap, scene null); a draw made from the caster's own onBeforeRender, which three
    // runs inside render() before the object's draw, is the same call shape.
    caster.onBeforeRender = () => {
      if (rig.renderer.getRenderTarget() === null) rig.renderer.renderBufferDirect(rig.camera, null as unknown as THREE.Scene, caster.geometry, caster.material as THREE.Material, caster, null as unknown as Parameters<THREE.WebGLRenderer["renderBufferDirect"]>[5]);
    };
    rig.extra.fn = () => {
      rig.renderer.setRenderTarget(rt); rig.renderer.render(rig.scene, rig.camera); rig.renderer.setRenderTarget(null);
      rig.renderer.render(other, rig.camera);
    };
    const rec = await run(rig, 2);
    const kinds = rec.passes.map((p) => p.kind);
    // The world render, once per frame (the caster draw made from inside it interleaves, so one render() can hold more than one pass record).
    expect(new Set(rec.passes.filter((p) => p.kind === 'main').map((p) => p.renderNo)).size).toBe(2);
    for (const k of ['main', 'shadow', 'rt', 'other'] as const) expect(kinds, k).toContain(k);
    expect(rec.passes.find((p) => p.kind === 'rt')!.w).toBe(16);
    const shadowDraws = rec.draws.filter((d) => rec.passes[d[3]].kind === 'shadow');
    expect(shadowDraws.length).toBe(2);
    expect(nameOf(rec, shadowDraws[0])).toBe('vis_caster');
  });

  it('the world drawn into a target the size of the drawing buffer (the gfx pipeline\'s scene target) is the main pass; a smaller target is rt', async () => {
    const rig = makeRig();
    rig.mesh('vis_front');
    const full = new THREE.WebGLRenderTarget(64, 64); // the stub canvas is 64x64
    const small = new THREE.WebGLRenderTarget(32, 16);
    rig.extra.fn = undefined as unknown as null;
    const rec = await run(rig, 2, 500, async () => {
      rig.renderer.setRenderTarget(full); rig.renderer.render(rig.scene, rig.camera);
      rig.renderer.setRenderTarget(small); rig.renderer.render(rig.scene, rig.camera);
      rig.renderer.setRenderTarget(null);
    });
    expect(rec.passes.filter((p) => p.kind === 'main').every((p) => p.w === 64 && p.h === 64)).toBe(true);
    expect(rec.passes.filter((p) => p.kind === 'main').length).toBe(2);
    expect(rec.passes.filter((p) => p.kind === 'rt').length).toBe(2);
    expect(analyzeCensus(rec).controls.ok).toBe(true);
  });

  it('puts the control meshes in the scene only while recording, and they are never the game\'s draws', async () => {
    const rig = makeRig();
    rig.mesh('vis_front');
    const before = rig.scene.children.length;
    let during = 0;
    const rec = await run(rig, 2, 500, async () => { during = Math.max(during, rig.scene.children.length); await rig.frame(); });
    expect(during).toBe(before + CONTROL_COUNT);
    expect(rig.scene.children.length).toBe(before);
    const analysis = analyzeCensus(rec);
    expect(analysis.controls.ok).toBe(true);
    expect(analysis.controls.offscreen.draws).toBe(2);
    expect(analysis.controls.fullscreen.draws).toBe(2);
    expect(analysis.rows.some((r) => r.subsystem === 'control')).toBe(false);
  });

  it('polls without blocking: a query that answers late still resolves, one that never answers is counted and the wait ends', async () => {
    const rig = makeRig();
    rig.mesh('vis_front');
    rig.availableAfter.polls = 5;
    const late = await run(rig, 2, 2000, async () => { await rig.frame(); });
    expect(late.resolve.unresolved).toBe(0);
    expect(late.draws.every((d) => d[6] === 0 || d[6] === 1)).toBe(true);

    const rig2 = makeRig();
    rig2.mesh('vis_front');
    rig2.availableAfter.polls = Infinity;
    const t0 = Date.now();
    const never = await run(rig2, 1, 60, async () => { await new Promise((r) => setTimeout(r, 5)); await rig2.frame(); });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(never.resolve.unresolved).toBeGreaterThan(0);
    expect(never.draws.every((d) => d[6] === -1)).toBe(true);
    expect(rig2.stats.deleted).toBe(rig2.stats.created); // the queries are released even when unanswered
    expect(analyzeCensus(never).unresolved).toBe(never.resolve.unresolved);
  });

  it('restores renderBufferDirect and render, removes the controls and frees the queries even when a frame throws', async () => {
    const rig = makeRig();
    rig.mesh('vis_front');
    const ownRbd = rig.renderer.renderBufferDirect;
    const hadOwnRender = Object.prototype.hasOwnProperty.call(rig.renderer, 'render');
    const ownRender = rig.renderer.render;
    const before = rig.scene.children.length;
    let n = 0;
    await expect(run(rig, 3, 500, async () => { if (++n === 3) throw new Error('NO_FRAME: boom'); await rig.frame(); })).rejects.toThrow(/NO_FRAME/);
    expect(rig.renderer.renderBufferDirect).toBe(ownRbd);
    expect(Object.prototype.hasOwnProperty.call(rig.renderer, 'render')).toBe(hadOwnRender);
    expect(rig.renderer.render).toBe(ownRender);
    expect(rig.scene.children.length).toBe(before);
  });

  it('refuses a context without WebGL2 queries and a scene it cannot build the controls from', async () => {
    const noQ = makeRig({ noQueries: true });
    noQ.mesh('vis_front');
    await expect(run(noQ)).rejects.toThrow(/NO_QUERIES/);
    const noClasses = makeRig({ withPlainClasses: false });
    // BoxGeometry is not a plain BufferGeometry, so the scene offers no class to build the control mesh from.
    noClasses.mesh('vis_front');
    await expect(run(noClasses)).rejects.toThrow(/NO_CONTROL_CLASSES/);
  });

  it('a failing control fails the census: a full-screen quad with no samples, an off-screen mesh with samples', async () => {
    const rigA = makeRig();
    rigA.mesh('vis_front');
    rigA.sampled.prefixes = ['vis_'];
    const a = analyzeCensus(await run(rigA, 2));
    expect(a.controls.ok).toBe(false);
    expect(a.controls.problems.join(' ')).toMatch(/full-screen control did not report samples/);

    const rigB = makeRig();
    rigB.mesh('vis_front');
    rigB.sampled.prefixes = ['vis_', 'vc_control'];
    const b = analyzeCensus(await run(rigB, 2));
    expect(b.controls.ok).toBe(false);
    expect(b.controls.problems.join(' ')).toMatch(/off-screen control did not report 0 samples/);
  });

  it('a draw three submitted no call for is counted apart from a zero-sample draw', async () => {
    const rig = makeRig();
    const empty = rig.mesh('vis_empty');
    empty.geometry.setDrawRange(0, 0);
    rig.mesh('vis_front', 0.5);
    const a = analyzeCensus(await run(rig, 2));
    const world = a.rows.find((r) => r.pass === 'main' && r.subsystem.startsWith('other'))!;
    expect(world.noDraw + world.sampled + world.zero).toBe(world.draws);
  });

  it('records the dry-run cull tag from the object or any ancestor, and a tagged draw with samples is a false cull', async () => {
    const rig = makeRig();
    const group = new THREE.Group(); group.name = 'server_80000001_Tavern Keeper'; group.userData.dwWouldCull = true;
    const inside = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()); inside.name = 'vis_tagged_part'; group.add(inside);
    const hidden = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()); hidden.name = 'hid_tagged_part'; hidden.position.x = 0.5; hidden.userData.dwWouldCull = true;
    rig.scene.add(group, hidden);
    rig.mesh('vis_untagged', -0.5);
    const rec = await run(rig, 2);
    const tagOf = (n: string): number[] => rec.draws.filter((d) => nameOf(rec, d) === n).map((d) => d[8] ?? 0);
    expect(tagOf('vis_tagged_part')).toEqual([1, 1]);
    expect(tagOf('hid_tagged_part')).toEqual([1, 1]);
    expect(tagOf('vis_untagged')).toEqual([0, 0]);
    const a = analyzeCensus(rec);
    expect(a.wouldCull.taggedDistinct).toBe(2);
    expect(a.wouldCull.taggedZeroAlways).toBe(1);
    expect(a.wouldCull.falseCulls).toBe(1);
    expect(a.wouldCull.falseCullsMain).toBe(1);
    expect(a.wouldCull.rows[0].path).toContain('vis_tagged_part');
    expect(a.wouldCull.rows[0].falseFrames).toBe(2);
    expect(formatCensusSummary(a).join('\n')).toMatch(/1 FALSE CULLS/);
  });

  /** A server object as the host holds it (C1b-3f-5: its ObjectRecord, no scene node), installed as the page's object manager for the length of `body`. */
  interface FakeRec { geometry: boolean; drawn: boolean; pos: Float64Array; partCount: number; partLive: Uint8Array; partHidden: Uint8Array }
  const record = (x: number, z: number, o: { drawn?: boolean; parts?: number; hidden?: number[] } = {}): FakeRec => {
    const n = o.parts ?? 1; const hidden = new Uint8Array(n); for (const h of o.hidden ?? []) hidden[h] = 1;
    return { geometry: true, drawn: o.drawn ?? true, pos: Float64Array.of(x, 0, z), partCount: n, partLive: new Uint8Array(n).fill(1), partHidden: hidden };
  };
  const withObjects = async <T>(objs: Array<{ guid: number; name: string; objCellId: number; record: FakeRec }>, body: () => Promise<T>, fed?: (r: FakeRec) => boolean): Promise<T> => {
    const g = globalThis as unknown as { window?: unknown };
    const before = g.window;
    g.window = { __ac: { serverObjectManager: { getAllObjects: () => new Map(objs.map((o) => [o.guid, o])) }, ...(fed ? { acgl2: { objectFeed: () => ({ drewRecord: fed }) } } : {}) } };
    try { return await body(); } finally { if (before === undefined) delete g.window; else g.window = before; }
  };

  it('server roots (the records, named as the scene roots were) carry the draw gate the game set when the world render begins, not the one left after it', async () => {
    const rig = makeRig();
    const r = record(0, 0);
    const obj = { guid: 0x80000007, name: 'Barkeeper', objCellId: 0xa9b40155, record: r };
    // The doorway cull closes a root's gate for the draw and puts it back afterwards: the snapshot after the frame would call it drawn.
    const rec = await withObjects([obj], () => run(rig, 2, 500, async () => { r.drawn = false; rig.renderer.render(rig.scene, rig.camera); r.drawn = true; }));
    const root = rec.serverRoots.find((x) => x.n === 'server_80000007_Barkeeper')!;
    expect(root.cv).toBe(false);
    expect(root.c).toBe(0xa9b40155);
    const a = analyzeCensus(rec);
    const row = a.servers.find((x) => x.root === 'server_80000007_Barkeeper')!;
    expect(row.state).toBe('not-submitted');
    expect(row.interior).toBe(true);
    expect(row.chainVisible).toBe(false);
  });

  it('server roots carry where their record falls in the camera view, and the report says why a root was not submitted', async () => {
    const rig = makeRig();
    const objs = [
      { guid: 0x80000001, name: 'InFront', objCellId: 0xa9b40155, record: record(0, 0) },
      { guid: 0x80000002, name: 'Behind', objCellId: 0xa9b40155, record: record(0, 20) }, // the camera sits at z=5 looking down -z
    ];
    const rec = await withObjects(objs, () => run(rig, 1));
    const front = rec.serverRoots.find((r) => r.n.endsWith('InFront'))!;
    const behind = rec.serverRoots.find((r) => r.n.endsWith('Behind'))!;
    expect(rootInView(front)).toBe(true);
    expect(Math.abs(front.clip![0])).toBeLessThan(0.1);
    expect(rootInView(behind)).toBe(false);
    expect(behind.clip![2]).toBeLessThan(0);
    const text = formatCensusSummary(analyzeCensus(rec)).join('\n');
    expect(text).toMatch(/Behind \| a9b40155 \| all 1 parts' bounding spheres outside the view frustum/);
    expect(text).toMatch(/InFront \| a9b40155 \| 1 of 1 parts visible and in the frustum but acgl2 did not draw it/);
  });

  it('a record acgl2\'s feed drew is reported as drawn by acgl2, not as "hidden by the game before the draw"; one the feed did not draw stays not-submitted', async () => {
    const rig = makeRig();
    const drawn = record(0, 0), notFed = record(0, 0), closed = record(0, 0, { drawn: false });
    const objs = [
      { guid: 0x80000001, name: 'FedByAcgl2', objCellId: 0xa9b40155, record: drawn },
      { guid: 0x80000002, name: 'NotFed', objCellId: 0xa9b40155, record: notFed },
      { guid: 0x80000003, name: 'GateShut', objCellId: 0xa9b40155, record: closed },
    ];
    const rec = await withObjects(objs, () => run(rig, 1), (r) => r === drawn);
    const a = analyzeCensus(rec);
    const st = (n: string) => a.servers.find((r) => r.name === n)!.state;
    expect(st('FedByAcgl2')).toBe('acgl2-drawn');
    expect(st('NotFed')).toBe('not-submitted');
    expect(st('GateShut')).toBe('not-submitted');
    const text = formatCensusSummary(a).join('\n');
    expect(text).toMatch(/1 drawn by acgl2/);
    expect(text).not.toMatch(/hidden by the game before the draw/);
    expect(text).not.toMatch(/FedByAcgl2 \|/); // a drawn object is not in the not-submitted table
    expect(text).toMatch(/NotFed \| a9b40155 \| .*acgl2 did not draw it/);
  });

  it('the not-submitted cause comes from the record: hidden parts, a root outside the frustum, a closed gate, parts drawable by acgl2; an object without parts is not a root', async () => {
    const rig = makeRig();
    const objs = [
      { guid: 0x80000001, name: 'HiddenParts', objCellId: 0xa9b40155, record: record(0, 0, { hidden: [0] }) },
      { guid: 0x80000002, name: 'FarSide', objCellId: 0xa9b40155, record: record(500, 0) },
      { guid: 0x80000003, name: 'Drawn', objCellId: 0xa9b40155, record: record(0, 0, { parts: 2 }) },
      { guid: 0x80000004, name: 'GateClosed', objCellId: 0xa9b40155, record: record(0, 0, { drawn: false }) },
      { guid: 0x80000005, name: 'Partless', objCellId: 0xa9b40155, record: { ...record(0, 0), geometry: false } },
    ];
    const rec = await withObjects(objs, () => run(rig, 1));
    const by = (n: string) => rec.serverRoots.find((r) => r.n.endsWith(n))!;
    expect(by('HiddenParts').parts).toEqual({ m: 1, vis: 0, fr: 1, ok: 0 });
    expect(by('FarSide').parts).toEqual({ m: 1, vis: 1, fr: 0, ok: 0 });
    expect(by('Drawn').parts).toEqual({ m: 2, vis: 2, fr: 2, ok: 2 });
    expect(by('GateClosed').v).toBe(false);
    expect(rec.serverRoots.some((r) => r.n.endsWith('Partless'))).toBe(false);
    const text = formatCensusSummary(analyzeCensus(rec)).join('\n');
    expect(text).toMatch(/HiddenParts \| a9b40155 \| all 1 parts hidden/);
    expect(text).toMatch(/FarSide \| a9b40155 \| all 1 parts' bounding spheres outside the view frustum/);
    expect(text).toMatch(/GateClosed \| a9b40155 \| hidden by the game/);
    expect(text).toMatch(/Drawn \| a9b40155 \| 2 of 2 parts visible and in the frustum but acgl2 did not draw it/);
  });

  it('a pass that runs on only some frames does not split a draw into two identities', async () => {
    const rig = makeRig();
    const caster = rig.mesh('vis_caster');
    caster.renderOrder = -1000; // drawn first, so the shadow draw it makes sits BEFORE every main draw (three runs the shadow map before the scene draws)
    let n = 0; // every other frame the world render also makes a shadow-pass draw (inside render(), as three's shadow map does)
    rig.extra.fn = () => { n++; };
    caster.onBeforeRender = () => { if (n % 2 === 1 && rig.renderer.getRenderTarget() === null) rig.renderer.renderBufferDirect(rig.camera, null as unknown as THREE.Scene, caster.geometry, caster.material as THREE.Material, caster, null as unknown as Parameters<THREE.WebGLRenderer["renderBufferDirect"]>[5]); };
    const rec = await run(rig, 4);
    const a = analyzeCensus(rec);
    expect(rec.passes.filter((p) => p.kind === 'shadow').length).toBe(2);
    // The world draws repeat every frame: one identity each, however many shadow passes some frames have.
    const main = a.rows.find((r) => r.pass === 'main' && r.subsystem.startsWith('other'))!;
    expect(main.distinct).toBe(main.draws / 4);
  });

  it('draws the page expression from the library source (what the page evaluates is what is tested)', () => {
    const js = visibilityCensusTask(3);
    expect(js).toContain('censusCapture');
    expect(js).toContain('NO_FRAME');
    expect(CENSUS_CAPTURE_SRC).not.toMatch(/`|\$\{/);
    expect(`${CENSUS_CAPTURE_SRC}${js}`).not.toMatch(new RegExp('[' + String.fromCharCode(0x2013, 0x2014) + ']'));
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Small pure helpers

describe('helpers: what the numbers are keyed on', () => {
  const obj = (p: string[], over: Partial<CensusObject> = {}): CensusObject => ({ n: '', p, c: 0, ck: '', k: 'mesh', i: 1, s: 0, pos: [0, 0, 0], ...over });
  it('interior cells are the 0x100 and up EnvCell indices, never the landblock info ids', () => {
    expect(isInteriorCell(0xa9b40105)).toBe(true);
    expect(isInteriorCell(0xa9b40001)).toBe(false);
    expect(isInteriorCell(0xa9b4ffff)).toBe(false);
    expect(isInteriorCell(0xa9b4fffe)).toBe(false);
    expect(isInteriorCell(0)).toBe(false);
    expect(cellHex(0xa9b40105)).toBe('a9b40105');
    expect(cellHex(0)).toBe('-');
  });
  it('addressable means hiding the object removes the draw; pooled, merged and batched draws are not', () => {
    const o = (k: string): CensusObject => obj([], { k });
    expect(isAddressable('env-cell', o('mesh'))).toBe(true);
    expect(isAddressable('env-cell', o('instanced'))).toBe(true); // a cell's own furniture InstancedMesh
    expect(isAddressable('server-object', o('mesh'))).toBe(true);
    expect(isAddressable('server-object', o('skinned'))).toBe(true);
    expect(isAddressable('statics', o('mesh'))).toBe(true); // a per-object static
    expect(isAddressable('statics', o('instanced'))).toBe(false); // SceneryInstancePool
    expect(isAddressable('scenery', o('instanced'))).toBe(false);
    expect(isAddressable('buildings', o('instanced'))).toBe(false);
    expect(isAddressable('terrain-overlay', o('mesh'))).toBe(false); // OverlayMergePool
    expect(isAddressable('terrain-base', o('mesh'))).toBe(false);
    expect(isAddressable('objbatch-proxy', o('batched'))).toBe(false);
    expect(isAddressable('server-object', o('batched'))).toBe(false);
  });
  it('env-cell roles, punch roles and server names', () => {
    expect(envCellRole(obj(['envcell_a9b40100']))).toBe('room');
    expect(envCellRole(obj(['envfurninst_01000a2f', 'envcell_a9b40100']))).toBe('furniture');
    const mark: CensusMaterial = { i: 0, type: 'MeshBasicMaterial', name: '', side: 2, transparent: false, alphaTest: 0, colorWrite: false, depthTest: true, depthWrite: false, stencilWrite: true, stencilWriteMask: 0x80, stencilFunc: 519, stencilFail: 7680, stencilZFail: 7680, stencilZPass: 7681 };
    const erase: CensusMaterial = { ...mark, depthWrite: true, stencilWriteMask: 0, stencilFunc: 514, stencilZPass: 7680 };
    expect(punchRole(mark)).toBe('mark');
    expect(punchRole(erase)).toBe('erase');
    expect(materialWritesStencil(mark)).toBe(true);
    expect(materialWritesStencil(erase)).toBe(false);
    expect(materialWritesStencil({ ...mark, stencilWrite: false })).toBe(false);
    expect(materialWritesStencil({ ...mark, stencilZPass: 7680 })).toBe(false);
    expect(materialWritesStencil({ ...mark, stencilZPass: 7680, stencilZFail: 7681 })).toBe(true);
    expect(parseServerName('server_80000005_Tavern Keeper')).toEqual({ guid: '80000005', name: 'Tavern Keeper' });
    expect(parseServerName('player_character')).toBeNull();
    expect(serverRootOf(obj(['part_0', 'server_80000005_Bob', 'x']))).toBe('server_80000005_Bob');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The CLI

const scenario = { name: 'town-40fps', pins: { degmul: 0, renderAdapt: 0 } } as unknown as PerfScenario;
const opts = (over: Partial<CensusOptions> = {}): CensusOptions => ({ scenario: 'town-40fps', frames: 2, outDir: '/nonexistent-out-dir-never-written', json: false, attended: true, params: [], label: null, ...over });

const deps = (rec: CensusRecord | Error, over: Partial<CensusDeps> = {}): CensusDeps & { logs: string[] } => {
  const logs: string[] = [];
  const base: CensusDeps = {
    openSession: async () => ({
      page: {
        evaluate: async (js: string) => {
          if (!js.includes('censusCapture')) return { gpu: 'Test GPU', canvas: { width: 8, height: 8 }, dpr: 1, pixelRatio: 1 };
          if (rec instanceof Error) throw rec;
          return rec;
        },
        waitForTimeout: async () => undefined,
      },
      close: async () => undefined,
    }),
    closeOwnPages: async () => undefined,
    loadScenario: (n) => { if (n !== 'town-40fps') throw new Error(`unknown scenario ${n}`); return scenario; },
    goto: async () => ({ arrived: true, report: { held: true, checks: [] } }) as unknown as Awaited<ReturnType<CensusDeps['goto']>>,
    runLive: (async (body: () => Promise<number>) => body()) as unknown as CensusDeps['runLive'],
    now: () => new Date('2026-12-06T12:00:00.000Z'),
    log: (s) => { logs.push(s); },
  };
  return Object.assign({ ...base, ...over }, { logs });
};

describe('visibility-census CLI: arguments, exit codes, the written file', () => {
  it('parses arguments and refuses nonsense', () => {
    expect(parseArgs(['--scenario', 'town-40fps']).frames).toBe(8);
    expect(parseArgs(['--scenario', 'x', '--frames', '5', '--param', 'objbatch=0', '--label', 'a.b', '--attended']).params).toEqual(['objbatch=0']);
    expect(() => parseArgs([])).toThrow(/--scenario/);
    expect(() => parseArgs(['--scenario', 'x', '--frames', '0'])).toThrow(/--frames/);
    expect(() => parseArgs(['--scenario', 'x', '--frames', String(MAX_FRAMES + 1)])).toThrow(/--frames/);
    expect(() => parseArgs(['--scenario', 'x', '--label', 'a b'])).toThrow(/--label/);
    expect(() => parseArgs(['--scenario', 'x', '--bogus'])).toThrow(/unknown flag/);
  });


  it('an unknown scenario is a usage error and nothing runs', async () => {
    const d = deps(new Error('unused'));
    const out = await runCensus(opts({ scenario: 'nope' }), d);
    expect(out.exitCode).toBe(EXIT_USAGE);
    expect(out.file).toBeNull();
  });

  it('page errors map to refusals, not crashes', async () => {
    for (const msg of ['NO_RENDERER: x', 'NO_QUERIES: x', 'NO_CONTROL_CLASSES: x', 'NO_FRAME: x', 'CAPTURE_FAILED: x']) {
      const out = await runCensus(opts(), deps(new Error(msg)));
      expect(out.exitCode, msg).toBe(EXIT_REFUSED);
      expect(out.file).toBeNull();
    }
    await expect(runCensus(opts(), deps(new Error('something else')))).rejects.toThrow(/something else/);
  });

  it('a failed control exits 4 and the file is still written', async () => {
    const rig = makeRig();
    rig.mesh('vis_front');
    rig.sampled.prefixes = ['vis_']; // the full-screen quad reports nothing
    const rec = await run(rig, 2);
    const { mkdtempSync, rmSync, readdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'vc-test-'));
    try {
      const out = await runCensus(opts({ outDir: dir }), deps(rec));
      expect(out.exitCode).toBe(EXIT_UNTRUSTED);
      expect(readdirSync(dir).length).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('a record with no main-pass draw is refused', async () => {
    const empty: CensusRecord = { frames: 1, passes: [], draws: [], subsystems: [], objects: [], materials: [], serverRoots: [], resolve: { ms: 0, unresolved: 0, notQueried: 0, limitMs: 5000 } };
    expect((await runCensus(opts(), deps(empty))).exitCode).toBe(EXIT_REFUSED);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Aggregation on a fixture cut from a real run

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'visibility-census-town-noon.json');

/**
 * Expected rows, recomputed from the fixture by an independent Python re-derivation (identity = pass slot, object, material, group, repeat; no code shared with
 * the library): `pass|subsystem` -> [draw rows over the 4 frames, with samples, zero-sample, no draw call, distinct draws, zero in every frame, zero in one frame only].
 */
const EXPECTED_ROWS: Record<string, [number, number, number, number, number, number, number]> = {
  'main|buildings': [220, 100, 120, 0, 55, 30, 0],
  'main|env-cell': [1012, 100, 912, 0, 253, 228, 0],
  'main|horizon': [76, 32, 44, 0, 19, 11, 0],
  'main|objbatch-proxy': [84, 68, 8, 8, 21, 2, 0],
  'main|other:Mesh': [4, 4, 0, 0, 1, 0, 0],
  'main|other:setup_02000493': [8, 0, 8, 0, 2, 2, 0],
  'main|other:setup_02000494': [8, 0, 8, 0, 2, 2, 0],
  'main|particles': [32, 8, 24, 0, 8, 6, 0],
  'main|player': [168, 80, 88, 0, 42, 22, 0],
  'main|portal-punch': [144, 48, 96, 0, 36, 24, 0],
  'main|scenery': [188, 20, 168, 0, 47, 42, 0],
  'main|server-object': [348, 206, 142, 0, 87, 35, 0],
  'main|sky': [24, 12, 12, 0, 6, 3, 0],
  'main|statics': [196, 100, 96, 0, 49, 24, 0],
  'main|terrain-base': [72, 48, 24, 0, 18, 6, 0],
  'main|terrain-overlay': [676, 224, 452, 0, 169, 113, 0],
  'other|other:Mesh': [72, 72, 0, 0, 18, 0, 0],
  'shadow|buildings': [75, 62, 13, 0, 75, 0, 13],
  'shadow|env-cell': [113, 98, 15, 0, 113, 0, 15],
  'shadow|player': [100, 96, 4, 0, 25, 1, 0],
  'shadow|scenery': [194, 23, 171, 0, 80, 38, 19],
  'shadow|server-object': [199, 148, 51, 0, 64, 12, 2],
  'shadow|statics': [51, 19, 32, 0, 27, 8, 0],
};

describe('aggregation on a real run (fixture: town-noon, frames 0-3 of an 8-frame live run)', () => {
  const rec = JSON.parse(readFileSync(FIXTURE, 'utf8')).record as CensusRecord;
  const clone = (): CensusRecord => JSON.parse(JSON.stringify(rec)) as CensusRecord;
  const row = (a: ReturnType<typeof analyzeCensus>, pass: string, sub: string) => a.rows.find((r) => r.pass === pass && r.subsystem === sub)!;

  it('every row matches the independent recount', () => {
    const a = analyzeCensus(rec);
    expect(a.rows.length).toBe(Object.keys(EXPECTED_ROWS).length);
    for (const [k, want] of Object.entries(EXPECTED_ROWS)) {
      const [pass, sub] = k.split('|');
      const r = row(a, pass, sub);
      expect(r, k).toBeDefined();
      expect([r.draws, r.sampled, r.zero, r.noDraw, r.distinct, r.zeroAlways, r.zeroSingleFrame], k).toEqual(want);
    }
  });

  it('the controls passed in every recorded frame and are in no table', () => {
    const a = analyzeCensus(rec);
    expect(a.controls.ok).toBe(true);
    expect(a.controls.framesWithAll).toBe(4);
    expect(a.controls.offscreen.sampled).toBe(0);
    expect(a.controls.fullscreen.zero).toBe(0);
    expect(a.rows.some((r) => r.subsystem === 'control')).toBe(false);
  });

  it('the row invariants hold: outcomes add up, the oracle set is inside the distinct set, addressable and pooled partition it', () => {
    const a = analyzeCensus(rec);
    for (const r of [...a.rows, ...Object.values(a.totals)]) {
      expect(r.sampled + r.zero + r.noDraw + r.unresolved + r.notQueried, `${r.pass} ${r.subsystem}`).toBe(r.draws);
      expect(r.zeroAlways + r.zeroSingleFrame).toBeLessThanOrEqual(r.distinct);
      expect(r.zeroAlwaysAddressable + r.zeroAlwaysPooled).toBe(r.zeroAlways);
      expect(r.addrZero + r.pooledZero).toBe(r.zero);
      expect(r.stencilZero).toBeLessThanOrEqual(r.zero);
    }
  });

  it('interiors: 253 distinct main-pass env-cell draws in 50 cells, 116 room and 137 furniture, 228 zero in every frame (all addressable)', () => {
    const a = analyzeCensus(rec);
    const env = row(a, 'main', 'env-cell');
    expect([env.distinct, env.zeroAlways, env.zeroAlwaysAddressable, env.zeroAlwaysPooled]).toEqual([253, 228, 228, 0]);
    expect(a.cells.length).toBe(50);
    expect(a.cells.reduce((s, c) => s + c.room, 0)).toBe(116);
    expect(a.cells.reduce((s, c) => s + c.furniture, 0)).toBe(137);
    expect(a.cells.reduce((s, c) => s + c.zeroAlwaysRoom, 0)).toBe(96);
    expect(a.cells.reduce((s, c) => s + c.zeroAlwaysFurniture, 0)).toBe(132);
    expect(a.viewerCell).toBe(0);
    expect(formatCensusSummary(a).join('\n')).toMatch(/253 distinct draws in 50 cells: 116 room geometry \(96 zero in every frame\), 137 furniture \(132 zero in every frame\)/);
  });

  it('addressable and pooled: scenery, statics, buildings, terrain and the object batch are pooled; env cells and server objects are addressable', () => {
    const a = analyzeCensus(rec);
    for (const sub of ['scenery', 'statics', 'buildings', 'terrain-overlay', 'terrain-base', 'objbatch-proxy']) expect(row(a, 'main', sub).zeroAlwaysAddressable, sub).toBe(0);
    for (const sub of ['env-cell', 'server-object', 'player', 'portal-punch']) expect(row(a, 'main', sub).zeroAlwaysPooled, sub).toBe(0);
    expect(row(a, 'main', 'scenery').zeroAlwaysPooled).toBe(42);
  });

  it('the doorway punch: 18 mark and 18 erase draws, 12 of each zero in every frame, and the zero mark draws are flagged stencil-writing', () => {
    const a = analyzeCensus(rec);
    expect(a.punch).toMatchObject({ distinct: 36, markDistinct: 18, eraseDistinct: 18, markZeroAlways: 12, eraseZeroAlways: 12 });
    expect(a.punch.zeroRows.filter((r) => r.role === 'mark').every((r) => r.stencilFlag)).toBe(true);
    expect(a.punch.zeroRows.filter((r) => r.role === 'erase').every((r) => !r.stencilFlag)).toBe(true);
    expect(row(a, 'main', 'portal-punch').stencilZero).toBe(48); // 12 zero mark draws in each of 4 frames
    expect(row(a, 'main', 'portal-punch').zeroAlwaysStencil).toBe(12);
    expect(a.punch.zeroRows.every((r) => r.pos[0] !== 0)).toBe(true); // placed by the geometry, not the group's origin
  });

  it('server objects: 49 roots, 19 in interior cells, 14 of those not submitted with every part hidden, 2 submitted with zero samples', () => {
    const a = analyzeCensus(rec);
    expect(a.servers.length).toBe(49);
    const inside = a.servers.filter((s) => s.interior);
    expect(inside.length).toBe(19);
    const ns = inside.filter((s) => s.state === 'not-submitted');
    expect(ns.length).toBe(14);
    expect(ns.every((s) => s.partInfo !== null && s.partInfo.m > 0 && s.partInfo.vis === 0)).toBe(true);
    expect(inside.filter((s) => s.state === 'zero').map((s) => s.name).sort()).toEqual(['Apprentice Alchemist', 'Chest']);
    expect(ns.map((s) => s.name)).toContain('Barkeeper Wilomine');
    expect(formatCensusSummary(a).join('\n')).toMatch(/Barkeeper Wilomine \| a9b40155 \| all 40 parts hidden/);
  });

  it('a far shadow cascade seen in one frame is counted apart, not in the oracle set', () => {
    const a = analyzeCensus(rec);
    const sh = row(a, 'shadow', 'env-cell');
    expect([sh.zeroAlways, sh.zeroSingleFrame]).toEqual([0, 15]);
    // With a single recorded frame there is nothing to compare, so a one-frame zero is the oracle.
    const one = clone();
    one.frames = 1;
    one.draws = one.draws.filter((d) => d[4] === 2);
    const b = analyzeCensus(one);
    expect(row(b, 'shadow', 'env-cell').zeroAlways).toBe(15);
    expect(row(b, 'shadow', 'env-cell').zeroSingleFrame).toBe(0);
  });

  it('mutation: one sample in one frame takes a draw out of the oracle set; an unanswered query does too', () => {
    const base = row(analyzeCensus(rec), 'main', 'env-cell').zeroAlways;
    const m1 = clone();
    const iEnv = m1.subsystems.indexOf('env-cell');
    const victim = m1.draws.find((d) => d[2] === iEnv && m1.passes[d[3]].kind === 'main' && d[6] === 0 && d[7] === 1 && d[4] === 3)!;
    victim[6] = 1;
    expect(row(analyzeCensus(m1), 'main', 'env-cell').zeroAlways).toBe(base - 1);
    const m2 = clone();
    const v2 = m2.draws.find((d) => d[2] === iEnv && m2.passes[d[3]].kind === 'main' && d[6] === 0 && d[7] === 1 && d[4] === 0)!;
    v2[6] = -1;
    const a2 = analyzeCensus(m2);
    expect(row(a2, 'main', 'env-cell').zeroAlways).toBe(base - 1);
    expect(row(a2, 'main', 'env-cell').unresolved).toBe(1);
  });

  it('mutation: a failed control is reported even when every table looks fine', () => {
    const m = clone();
    const full = m.draws.find((d) => m.objects[d[0]].n === 'vc_control_fullscreen' && m.passes[d[3]].kind === 'main')!;
    full[6] = 0;
    const a = analyzeCensus(m);
    expect(a.controls.ok).toBe(false);
    expect(a.controls.problems.join(' ')).toMatch(/full-screen control did not report samples in 1 of 4 draws/);
  });

  it('the dry-run tag: tagging a drawn envcell group with samples makes false culls, tagging only zero draws makes none', () => {
    const m = clone();
    // Tag the draws of two env-cell objects, one always zero and one with samples (all frames).
    const iEnv = m.subsystems.indexOf('env-cell');
    const rowsOf = (pred: (d: CensusRecord['draws'][number]) => boolean) => m.draws.filter((d) => d[2] === iEnv && m.passes[d[3]].kind === 'main' && pred(d));
    const sampledObjs = new Set(rowsOf((d) => d[6] === 1).map((d) => d[0]));
    const zeroOnly = rowsOf((d) => !sampledObjs.has(d[0]));
    expect(zeroOnly.length).toBeGreaterThan(0);
    for (const d of zeroOnly) d[8] = 1;
    const clean = analyzeCensus(m);
    expect(clean.wouldCull.taggedDistinct).toBeGreaterThan(0);
    expect(clean.wouldCull.falseCulls).toBe(0);
    expect(clean.wouldCull.taggedZeroAlways).toBe(clean.wouldCull.taggedDistinct);
    const sampledRows = rowsOf((d) => d[6] === 1);
    for (const d of sampledRows) d[8] = 1;
    const dirty = analyzeCensus(m);
    expect(dirty.wouldCull.falseCulls).toBeGreaterThan(0);
    expect(dirty.wouldCull.falseCullsMain).toBe(dirty.wouldCull.falseCulls);
    expect(dirty.wouldCull.rows.every((r) => r.falseFrames > 0)).toBe(true);
  });

  it('the summary prints every section', () => {
    const text = formatCensusSummary(analyzeCensus(rec)).join('\n');
    for (const h of ['### main pass', '### shadow pass', '### interiors', '### dry-run culls', '### doorway punch', '### server objects']) expect(text, h).toContain(h);
    expect(text).not.toMatch(new RegExp('[' + String.fromCharCode(0x2013, 0x2014) + ']'));
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Review fixes (#270 review F1-F7): the aggregation must never call a visible object removable.

/** A small synthetic record builder: the review's probes are two-row records, which a real run cannot be made to produce on demand. */
class Synth {
  readonly rec: CensusRecord;
  private readonly firstMain = new Set<number>();
  constructor(frames: number, withControls = true) {
    this.rec = {
      frames, passes: [], draws: [], subsystems: ['control', 'env-cell', 'objbatch-proxy', 'other'],
      objects: [], materials: [{ i: 0, type: 'MeshBasicMaterial', name: '', side: 0, transparent: false, alphaTest: 0, colorWrite: true, depthTest: true, depthWrite: true, stencilWrite: false, stencilWriteMask: 255, stencilFunc: 519, stencilFail: 7680, stencilZFail: 7680, stencilZPass: 7680 }],
      serverRoots: [], resolve: { ms: 1, unresolved: 0, notQueried: 0, limitMs: 5000 },
    };
    this.withControls = withControls;
    if (withControls) { this.off = this.obj('vc_control_offscreen', 0); this.full = this.obj('vc_control_fullscreen', 0); }
  }
  private readonly withControls: boolean;
  private off = -1;
  private full = -1;
  obj(n: string, sub: number, extra: Partial<CensusObject> = {}): number {
    this.rec.objects.push({ n, p: [n], c: 0, ck: '', k: 'mesh', i: 1, s: sub, pos: [0, 0, 0], ...extra });
    return this.rec.objects.length - 1;
  }
  /** A pass in a frame; the first main pass of a frame also carries the two plumbing controls, answering as a healthy GPU would. */
  pass(frame: number, kind: PassKind): number {
    this.rec.passes.push({ frame, pass: this.rec.passes.length, kind, renderNo: this.rec.passes.length, w: 64, h: 64 });
    const pi = this.rec.passes.length - 1;
    if (kind === 'main' && this.withControls && !this.firstMain.has(frame)) {
      this.firstMain.add(frame);
      this.draw(this.off, pi, frame, 0); this.draw(this.full, pi, frame, 1);
    }
    return pi;
  }
  draw(oi: number, pi: number, frame: number, state: number, issued = 1, group = -1, tag?: number): void {
    const row: CensusDrawRow = [oi, 0, this.rec.objects[oi].s, pi, frame, group, state, issued];
    if (tag !== undefined) row.push(tag);
    this.rec.draws.push(row);
  }
}
const ENV = 1;
/** runCensus writes its file: a throwaway directory per call. */
async function census(rec: CensusRecord, over: Partial<CensusOptions> = {}, d: CensusDeps = deps(rec)): Promise<number> {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'vc-test-'));
  try { return (await runCensus(opts({ outDir: dir, ...over }), d)).exitCode; } finally { rmSync(dir, { recursive: true, force: true }); }
}
const removalOf = (a: ReturnType<typeof analyzeCensus>, sub: string) => a.removal.rows.find((r) => r.subsystem === sub)!;

describe('review F1: a sample is never hidden by the draw-call counter', () => {
  it('a draw with samples but no counted call is sampled, not "no draw call"; the object is not removable; the tally and the exit say the counter lies', async () => {
    const s = new Synth(2);
    const o = s.obj('vis_prop', ENV);
    s.draw(o, s.pass(0, 'main'), 0, 0, 1);     // frame 0: no sample, a call
    s.draw(o, s.pass(1, 'main'), 1, 1, 0);     // frame 1: a SAMPLE, but the counter said no call (the reviewer's probe)
    const a = analyzeCensus(s.rec);
    const r = a.rows.find((x) => x.pass === 'main' && x.subsystem === 'env-cell')!;
    expect([r.sampled, r.zero, r.noDraw, r.sampledNoCall, r.zeroAlways]).toEqual([1, 1, 0, 1, 0]);
    expect(a.sampledNoCall).toBe(1);
    expect(a.removal.total.removable).toBe(0);
    expect(formatCensusSummary(a).join('\n')).toMatch(/SAMPLED WITH NO DRAW CALL: 1/);
    expect(await census(s.rec)).toBe(EXIT_UNTRUSTED);
    // Control: the same record with the counter honest is trusted and the draw is simply sampled in one frame.
    const s2 = new Synth(2);
    const o2 = s2.obj('vis_prop', ENV);
    s2.draw(o2, s2.pass(0, 'main'), 0, 0, 1); s2.draw(o2, s2.pass(1, 'main'), 1, 1, 1);
    expect(await census(s2.rec)).toBe(0);
  });
  it('a tagged draw with samples is a false cull whatever the call counter says', () => {
    const s = new Synth(2);
    const o = s.obj('vis_tagged', ENV);
    s.draw(o, s.pass(0, 'main'), 0, 1, 0, -1, 1); s.draw(o, s.pass(1, 'main'), 1, 1, 0, -1, 1);
    expect(analyzeCensus(s.rec).wouldCull.falseCulls).toBe(1);
  });
});

describe('review F2: the removal set is per object, across slots, sides, passes and mirror proxies', () => {
  it('A: the two sides of a two-pass DoubleSide draw are two slots; the object is removable only when both are zero', () => {
    const s = new Synth(2);
    const a = s.obj('glass', ENV), b = s.obj('wall', ENV);
    for (const f of [0, 1]) {
      const p = s.pass(f, 'main');
      s.draw(a, p, f, 0); s.draw(a, p, f, 1); // back faces zero, front faces sampled: same object, material and group, repeat #0 and #1
      s.draw(b, p, f, 0); s.draw(b, p, f, 0); // both sides zero
    }
    const an = analyzeCensus(s.rec);
    const row = an.rows.find((r) => r.pass === 'main' && r.subsystem === 'env-cell')!;
    expect(row.zeroAlways).toBe(3); // the per-slot count overcounts: glass back + wall x2
    expect(removalOf(an, 'env-cell')).toMatchObject({ objects: 2, removable: 1, blocked: 1 });
    expect(an.removal.objects.map((o) => o.path)).toEqual(['wall']);
  });
  it('B: the same object zero in one pass slot and sampled in another slot of one frame (the indoor-view group passes)', () => {
    const s = new Synth(2);
    const o = s.obj('prop', ENV);
    for (const f of [0, 1]) { s.draw(o, s.pass(f, 'main'), f, 0); s.draw(o, s.pass(f, 'main'), f, 1); }
    const an = analyzeCensus(s.rec);
    const row = an.rows.find((r) => r.pass === 'main' && r.subsystem === 'env-cell')!;
    expect([row.sampled, row.zero, row.distinct, row.zeroAlways]).toEqual([2, 2, 2, 1]); // the reviewer's probe: one "removable" slot for an object with samples
    expect(an.removal.total.removable).toBe(0);
    expect(removalOf(an, 'env-cell').blocked).toBe(1);
  });
  it('C: zero in the main pass says nothing about the shadow-map draw of the same object', () => {
    const mk = (shadowState: number, shadowFrames: number[]) => {
      const s = new Synth(2);
      const o = s.obj('prop', ENV);
      for (const f of [0, 1]) {
        s.draw(o, s.pass(f, 'main'), f, 0);
        if (shadowFrames.includes(f)) s.draw(o, s.pass(f, 'shadow'), f, shadowState);
      }
      return analyzeCensus(s.rec);
    };
    expect(mk(1, [0, 1]).removal.total.removable).toBe(0); // a visible shadow
    expect(mk(0, [0, 1]).removal.total.removable).toBe(1); // control: a zero shadow draw too
    expect(mk(0, [0]).removal.total.removable).toBe(0);    // a shadow draw seen in one frame is not enough
  });
  it('D: a mirror proxy that shares the source name blocks the source while it has samples', () => {
    const mk = (proxyState: number) => {
      const s = new Synth(2);
      const src = s.obj('bldinst_7', 2, { k: 'instanced', i: 40 });
      const proxy = s.obj('dwWaMirror.proxy:bldinst_7', 3, { k: 'instanced', i: 40 });
      const other = s.obj('bldinst_8', 2, { k: 'instanced', i: 3 });
      for (const f of [0, 1]) {
        const m = s.pass(f, 'main');
        s.draw(src, m, f, 0); s.draw(other, m, f, 0);
        s.draw(proxy, s.pass(f, 'other'), f, proxyState);
      }
      return analyzeCensus(s.rec);
    };
    const dirty = mk(1);
    expect(removalOf(dirty, 'objbatch-proxy')).toMatchObject({ objects: 2, removable: 1, blocked: 1 });
    expect(dirty.removal.blockedByMirror).toBe(1);
    expect(dirty.removal.objects.map((o) => o.path)).toEqual(['bldinst_8']);
    const clean = mk(0);
    expect(removalOf(clean, 'objbatch-proxy')).toMatchObject({ objects: 2, removable: 2, blocked: 0 });
    expect(clean.removal.blockedByMirror).toBe(0);
  });
  it('an unanswered draw, a one-frame zero and an object seen with samples all keep an object out; a draw that issued no call and never sampled does not', () => {
    const s = new Synth(2);
    const unresolved = s.obj('unresolved', ENV), once = s.obj('once', ENV), sampled = s.obj('sampled', ENV), plain = s.obj('plain', ENV), empty = s.obj('empty-plus-zero', ENV);
    const p0 = s.pass(0, 'main'), p1 = s.pass(1, 'main');
    s.draw(unresolved, p0, 0, 0); s.draw(unresolved, p1, 1, -1);
    s.draw(once, p0, 0, 0);
    s.draw(sampled, p0, 0, 0); s.draw(sampled, p1, 1, 1);
    s.draw(plain, p0, 0, 0); s.draw(plain, p1, 1, 0);
    s.draw(empty, p0, 0, 0); s.draw(empty, p1, 1, 0);
    s.draw(empty, s.pass(0, 'shadow'), 0, 0, 0); // a shadow draw three never issued
    const an = analyzeCensus(s.rec);
    expect(an.removal.objects.map((o) => o.path).sort()).toEqual(['empty-plus-zero', 'plain']);
  });
  it('the report names the removal set and says the per-slot columns are diagnostics', () => {
    const s = new Synth(2);
    const o = s.obj('wall', ENV, { p: ['envcell_01010100'] });
    for (const f of [0, 1]) s.draw(o, s.pass(f, 'main'), f, 0);
    const text = formatCensusSummary(analyzeCensus(s.rec)).join('\n');
    expect(text).toContain('### THE REMOVAL SET');
    expect(text).toMatch(/1 of 1 drawn objects/);
    expect(text).toMatch(/per-slot .* diagnostic/);
  });
  it('on the fixture the object-level set never exceeds the per-slot count of any subsystem', () => {
    const rec = JSON.parse(readFileSync(FIXTURE, 'utf8')).record as CensusRecord;
    const a = analyzeCensus(rec);
    expect(a.removal.total.removable).toBeGreaterThan(0);
    for (const r of a.removal.rows) expect(r.removable, r.subsystem).toBeLessThanOrEqual(r.slotZeroAlways);
    expect(a.removal.objects.length).toBe(a.removal.total.removable);
  });
});

describe('review F4: controls for the depth and stencil path', () => {
  it('the capture builds six controls: the occluder is nearer than the quad behind it, both tiny, last, double-sided in a single pass; the near-plane quad tests depth; the stencil one fails the stencil test', async () => {
    const rig = makeRig();
    rig.mesh('vis_front');
    const seen: Record<string, { z: number; depthTest: boolean; depthWrite: boolean; transparent: boolean; side: number; singlePass: boolean; renderOrder: number; xy: string; stencilFunc: number; stencilWrite: boolean; colorWrite: boolean }> = {};
    const rec = await run(rig, 2, 500, async () => {
      for (const c of rig.scene.children) {
        if (!c.name.startsWith('vc_control_') || seen[c.name]) continue;
        const m = (c as THREE.Mesh).material as THREE.MeshBasicMaterial;
        const shader = { vertexShader: '#include <project_vertex>' };
        (m.onBeforeCompile as (s: { vertexShader: string }) => void)(shader);
        const mm = /gl_Position = vec4\((.*), (-?[0-9.]+), 1\.0\);/.exec(shader.vertexShader)!;
        seen[c.name] = { z: Number(mm[2]), depthTest: m.depthTest, depthWrite: m.depthWrite, transparent: m.transparent, side: m.side, singlePass: m.forceSinglePass, renderOrder: c.renderOrder, xy: mm[1], stencilFunc: m.stencilFunc, stencilWrite: m.stencilWrite, colorWrite: m.colorWrite };
      }
      await rig.frame();
    });
    expect(Object.keys(seen).sort()).toEqual(['vc_control_depthoccluded', 'vc_control_depthoccluder', 'vc_control_depthpass', 'vc_control_fullscreen', 'vc_control_offscreen', 'vc_control_stencilfail']);
    expect(rec.controls?.slice().sort()).toEqual(Object.keys(seen).sort());
    const occluder = seen.vc_control_depthoccluder, occluded = seen.vc_control_depthoccluded, pass = seen.vc_control_depthpass;
    expect(occluder.z).toBeLessThan(occluded.z);           // the occluder is nearer
    expect(occluder.depthWrite).toBe(true);
    expect(occluded.depthTest && occluded.depthWrite === false).toBe(true);
    expect(occluder.xy).toBe(occluded.xy);                 // the same pixels
    expect(occluder.renderOrder).toBeLessThan(occluded.renderOrder);
    for (const c of [occluder, occluded]) { expect(c.transparent).toBe(true); expect(c.side).toBe(THREE.DoubleSide); expect(c.singlePass).toBe(true); expect(c.renderOrder).toBeGreaterThan(1e6); expect(c.colorWrite).toBe(false); }
    expect(pass.depthTest).toBe(true);
    expect(pass.depthWrite).toBe(false);
    expect(pass.z).toBeLessThan(-0.99);
    expect(seen.vc_control_stencilfail.stencilWrite).toBe(true);
    expect(seen.vc_control_stencilfail.stencilFunc).toBe(512); // NeverStencilFunc
    // Every control is drawn exactly once per frame (a transparent DoubleSide material would be drawn twice and read two different answers).
    for (const name of Object.keys(seen)) expect(rec.draws.filter((d) => rec.objects[d[0]].n === name && rec.passes[d[3]].kind === 'main').length, name).toBe(2);
    expect(analyzeCensus(rec).controls.ok).toBe(true);
  });
  it('a depth-tested draw that reads 0, an occluded draw that reads samples, or a stencil-Never draw that reads samples fails the census', async () => {
    const fail = async (prefixes: string[]) => {
      const rig = makeRig();
      rig.mesh('vis_front');
      rig.sampled.prefixes = prefixes;
      return analyzeCensus(await run(rig, 2));
    };
    const healthy = ['vis_', ...DEFAULT_SAMPLED_CONTROLS];
    expect((await fail(healthy)).controls.ok).toBe(true);
    const depthDead = await fail(healthy.filter((p) => p !== 'vc_control_depthpass'));
    expect(depthDead.controls.ok).toBe(false);
    expect(depthDead.controls.problems.join(' ')).toMatch(/depth-tested near-plane control did not report samples in 2 of 2 draws/);
    const occludedLeaks = await fail([...healthy, 'vc_control_depthoccluded']);
    expect(occludedLeaks.controls.ok).toBe(false);
    expect(occludedLeaks.controls.problems.join(' ')).toMatch(/depth-occluded control did not report 0 samples/);
    const stencilLeaks = await fail([...healthy, 'vc_control_stencilfail']);
    expect(stencilLeaks.controls.ok).toBe(false);
    expect(stencilLeaks.controls.problems.join(' ')).toMatch(/stencil-Never control did not report 0 samples/);
    const occluderDead = await fail(healthy.filter((p) => p !== 'vc_control_depthoccluder'));
    expect(occluderDead.controls.ok).toBe(false);
  });
  it('a legacy record with only the two plumbing controls still checks those two', () => {
    const rec = JSON.parse(readFileSync(FIXTURE, 'utf8')).record as CensusRecord;
    expect(rec.controls).toBeUndefined();
    expect(analyzeCensus(rec).controls.checks.map((c) => c.name)).toEqual(['vc_control_fullscreen', 'vc_control_offscreen']);
  });
});

describe('review F5: the capture leaves other tools\' wrappers alone and releases every query', () => {
  it('a wrapper installed over the capture\'s during the run survives, and the record says what was skipped', async () => {
    const rig = makeRig();
    rig.mesh('vis_front');
    const rbd = { fn: null as unknown };
    const render = { fn: null as unknown };
    let n = 0;
    await run(rig, 3, 500, async () => {
      if (++n === 2) {
        const prevRender = rig.renderer.render.bind(rig.renderer);
        render.fn = (...a: Parameters<typeof prevRender>) => prevRender(...a);
        rig.renderer.render = render.fn as typeof rig.renderer.render;
        const prevRbd = rig.renderer.renderBufferDirect;
        rbd.fn = function (this: unknown, ...a: Parameters<typeof prevRbd>) { return prevRbd.apply(rig.renderer, a); };
        rig.renderer.renderBufferDirect = rbd.fn as typeof prevRbd;
      }
      await rig.frame();
    }).then((rec) => { expect(rec.restoreSkipped?.sort()).toEqual(['render', 'renderBufferDirect']); });
    expect(rig.renderer.render).toBe(render.fn);
    expect(rig.renderer.renderBufferDirect).toBe(rbd.fn);
    // Control: with nothing wrapped over it the originals come back and nothing is reported.
    const rig2 = makeRig();
    rig2.mesh('vis_front');
    const own = rig2.renderer.renderBufferDirect;
    const rec2 = await run(rig2, 2);
    expect(rec2.restoreSkipped).toEqual([]);
    expect(rig2.renderer.renderBufferDirect).toBe(own);
  });
  it('a NO_FRAME rejection mid-record releases every query it made', async () => {
    const rig = makeRig();
    rig.mesh('vis_front');
    let n = 0;
    await expect(run(rig, 4, 500, async () => { if (++n === 3) throw new Error('NO_FRAME: boom'); await rig.frame(); })).rejects.toThrow(/NO_FRAME/);
    expect(rig.stats.created).toBeGreaterThan(0);
    expect(rig.stats.deleted).toBe(rig.stats.created);
  });
  it('the per-draw query bookkeeping is a Set, not a linear search', () => {
    expect(CENSUS_CAPTURE_SRC).not.toMatch(/allQ\.indexOf/);
    expect(CENSUS_CAPTURE_SRC).toMatch(/allQ = new Set\(\)/);
  });
});

describe('review F6: pass labels say what the code classifies', () => {
  it('names the real contents of each pass kind', () => {
    expect(PASS_NOTES.main).toMatch(/drawing buffer/);
    expect(PASS_NOTES.rt).toMatch(/smaller/);
    expect(PASS_NOTES.rt).not.toMatch(/mirror|probe/i);
    expect(PASS_NOTES.other).toMatch(/mirror/);
    expect(PASS_NOTES.other).toMatch(/haze/);
    expect(PASS_NOTES.other).not.toMatch(/drawn to the canvas/);
  });
});

describe('dry-run kept casters (doorway flood oracle): shadow-pass samples of a caster the real cull lists for the shadow pass are not false culls', () => {
  /** One tagged draw in a shadow pass and one in a main pass, both sampled, every frame. */
  const rig = (shadowTag: number, mainTag: number, mainState: number): Synth => {
    const s = new Synth(2);
    const o = s.obj('envfurninst_caster', ENV);
    for (const f of [0, 1]) {
      const m = s.pass(f, 'main'), sh = s.pass(f, 'shadow');
      s.draw(o, m, f, mainState, 1, -1, mainTag);
      s.draw(o, sh, f, 1, 1, -1, shadowTag);
    }
    return s;
  };

  it('the capture records 2 for a mesh with dwWouldCull and dwWouldCullCasterKept (on it or an ancestor), 1 with dwWouldCull alone', async () => {
    const r = makeRig();
    const both = r.mesh('vis_kept_caster'); both.userData.dwWouldCull = true; both.userData.dwWouldCullCasterKept = true;
    const group = new THREE.Group(); group.userData.dwWouldCull = true; group.userData.dwWouldCullCasterKept = true;
    const child = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()); child.name = 'vis_kept_child'; child.position.x = 0.4; group.add(child); r.scene.add(group);
    const plain = r.mesh('vis_plain_tag', -0.4); plain.userData.dwWouldCull = true;
    const keptOnly = r.mesh('vis_kept_only', -0.8); keptOnly.userData.dwWouldCullCasterKept = true; // a kept-caster mark with no dwWouldCull is no tag
    const rec = await run(r, 2);
    const tagOf = (n: string): number[] => rec.draws.filter((d) => nameOf(rec, d) === n).map((d) => d[8] ?? 0);
    expect(tagOf('vis_kept_caster')).toEqual([2, 2]);
    expect(tagOf('vis_kept_child')).toEqual([2, 2]);
    expect(tagOf('vis_plain_tag')).toEqual([1, 1]);
    expect(tagOf('vis_kept_only')).toEqual([0, 0]);
  });

  it('a kept caster sampled only in the shadow pass is not a false cull and is counted as expected; the summary says so', () => {
    const a = analyzeCensus(rig(2, 2, 0).rec);
    expect(a.wouldCull.falseCulls).toBe(0);
    expect(a.wouldCull.falseCullsMain).toBe(0);
    expect(a.wouldCull.casterKeptShadowSamples).toBe(1);
    expect(a.wouldCull.taggedDistinct).toBe(2); // the main and the shadow draw are two draws
    expect(formatCensusSummary(a).join('\n')).toMatch(/1 kept shadow casters had shadow-pass samples/);
  });

  it('a kept caster sampled in the MAIN pass is still a false cull', () => {
    const a = analyzeCensus(rig(2, 2, 1).rec);
    expect(a.wouldCull.falseCulls).toBe(1);
    expect(a.wouldCull.falseCullsMain).toBe(1);
  });

  it('a plain tag (1) sampled in the shadow pass is still a false cull: only kept casters are excused', () => {
    const a = analyzeCensus(rig(1, 1, 0).rec);
    expect(a.wouldCull.falseCulls).toBe(1);
    expect(a.wouldCull.casterKeptShadowSamples).toBe(0);
  });
});
