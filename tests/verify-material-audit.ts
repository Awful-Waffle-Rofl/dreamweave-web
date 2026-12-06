/**
 * tools/lib/material-audit-lib.ts and tools/material-audit.ts: the share key, the in-page capture, the refresh model and the probe's arguments,
 * exit codes and file.
 *
 * The share key and the capture are the very source strings the game page gets, evaluated against REAL three.js objects, and the capture runs
 * on a real THREE.WebGLRenderer over the recording stub context (tests/_harness/stubGl.ts), so three itself decides the draw order, the lists
 * and which meshes the frustum drops. The refresh model is checked against that real order: the model's prediction for a scene whose
 * duplicates were merged must equal what three actually draws for the merged scene.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { createStubRenderer } from './_harness/stubGl.js';
import {
  AUDIT_CAPTURE_SRC, SHARE_KEY_SRC, SUBSYSTEM_SRC, analyzeAudit, countRefreshes, formatAuditSummary, keyHash,
  type AuditRecord, type DrawRow,
} from '../tools/lib/material-audit-lib.ts';
import {
  DEFAULT_FRAMES, EXIT_REFUSED, EXIT_USAGE, MAX_FRAMES, materialAuditTask, parseArgs, runAudit, utcStamp, type AuditDeps, type AuditOptions,
} from '../tools/material-audit.ts';
import type { PerfScenario } from '../tools/lib/perf-scenario.ts';

type Keyer = { keyOf(m: THREE.Material): { strict: string; share: string; loose: string; state: string; program: string; cpk: string; textures: Array<{ slot: string; uuid: string; sourceId: string }>; uniformNames: string[] }; idOf(o: object): number };
const makeShareKeyer = new Function(`return (${SHARE_KEY_SRC})`)() as (props: unknown) => Keyer;
const subsystemOf = new Function(`return (${SUBSYSTEM_SRC})`)() as (o: THREE.Object3D) => string;

function dataTex(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array(16), 2, 2, THREE.RGBAFormat);
  t.needsUpdate = true;
  return t;
}
const lambert = (p: THREE.MeshLambertMaterialParameters = {}): THREE.MeshLambertMaterial => new THREE.MeshLambertMaterial(p);

describe('share key: what makes two materials the same, on real three.js materials', () => {
  const k = makeShareKeyer(null);
  const same = (a: THREE.Material, b: THREE.Material, mode: 'strict' | 'share' | 'loose' | 'state' = 'share'): boolean => k.keyOf(a)[mode] === k.keyOf(b)[mode];

  it('identity and bookkeeping do not matter: id, uuid, name, userData, version', () => {
    const a = lambert({ color: 0x808080 });
    const b = lambert({ color: 0x808080 });
    b.name = 'other'; b.userData.surface = 7; b.needsUpdate = true;
    expect((a as unknown as { id: number }).id).not.toBe((b as unknown as { id: number }).id);
    expect(same(a, b, 'strict')).toBe(true);
  });

  it('every state three reads is part of the key', () => {
    const base = (): THREE.MeshLambertMaterial => lambert({ color: 0x808080 });
    const variants: Array<[string, (m: THREE.MeshLambertMaterial) => void]> = [
      ['color', (m) => m.color.setHex(0x808081)], ['emissive', (m) => m.emissive.setScalar(0.25)], ['opacity', (m) => { m.opacity = 0.5; }],
      ['side', (m) => { m.side = THREE.DoubleSide; }], ['transparent', (m) => { m.transparent = true; }], ['blending', (m) => { m.blending = THREE.AdditiveBlending; }],
      ['depthWrite', (m) => { m.depthWrite = false; }], ['depthTest', (m) => { m.depthTest = false; }], ['alphaTest', (m) => { m.alphaTest = 0.5; }],
      ['polygonOffset', (m) => { m.polygonOffset = true; m.polygonOffsetFactor = -2; }], ['flatShading', (m) => { m.flatShading = true; }],
      ['fog', (m) => { m.fog = false; }], ['vertexColors', (m) => { m.vertexColors = true; }], ['defines', (m) => { m.defines = { FOO: '1' }; }],
      ['colorWrite', (m) => { m.colorWrite = false; }], ['forceSinglePass', (m) => { m.forceSinglePass = true; }],
    ];
    for (const [name, mutate] of variants) {
      const m = base();
      mutate(m);
      expect(same(base(), m), `${name} must change the key`).toBe(false);
    }
  });

  it('the program cache key and an own onBeforeCompile are part of the key', () => {
    const a = lambert(); const b = lambert();
    b.customProgramCacheKey = () => 'retail:object';
    expect(same(a, b)).toBe(false);
    const c = lambert(); const d = lambert();
    c.customProgramCacheKey = () => 'retail:object'; d.customProgramCacheKey = () => 'retail:object';
    // Two patched clones with distinct closures but the same program key and uniforms are the same material to three's program cache.
    c.onBeforeCompile = () => { /* patch A */ }; d.onBeforeCompile = () => { /* patch B */ };
    expect(same(c, d)).toBe(true);
    const e = lambert(); e.customProgramCacheKey = () => 'retail:object';
    expect(same(c, e)).toBe(false);
  });

  it('texture keys: strict sees Texture objects, share sees Sources plus sampler state, loose sees Sources only', () => {
    const base = dataTex();
    const clone = base.clone();
    expect(clone.uuid).not.toBe(base.uuid);
    expect(clone.source).toBe(base.source);
    const a = lambert({ map: base }); const b = lambert({ map: clone });
    expect(same(a, b, 'strict')).toBe(false);
    expect(same(a, b, 'share')).toBe(true);
    expect(same(a, b, 'loose')).toBe(true);
    // The same Source with another wrap mode is two samplers: share differs, loose does not.
    const wrapped = base.clone(); wrapped.wrapS = THREE.RepeatWrapping;
    const c = lambert({ map: wrapped });
    expect(same(a, c, 'share')).toBe(false);
    expect(same(a, c, 'loose')).toBe(true);
    // state ignores which texture is sampled, but not whether one is: a Source-less material is another state.
    expect(same(a, lambert({ map: dataTex() }), 'state')).toBe(true);
    expect(same(a, lambert(), 'state')).toBe(false);
    expect(same(a, lambert({ map: dataTex(), color: 0x123456 }), 'state')).toBe(false);
    // Another transform on the same Source is another look.
    const moved = base.clone(); moved.offset.set(0.5, 0);
    expect(same(a, lambert({ map: moved }), 'share')).toBe(false);
    // A different Source never matches, in any mode.
    const other = lambert({ map: dataTex() });
    expect(same(a, other, 'loose')).toBe(false);
    // alphaMap is a slot of its own: the same texture as map and as alphaMap is not the same material.
    expect(same(lambert({ map: base }), lambert({ alphaMap: base }), 'loose')).toBe(false);
    expect(same(lambert({ map: base }), lambert({ alphaMap: base }), 'state')).toBe(false);
  });

  it('the textures a material holds are listed once with their Source id', () => {
    const base = dataTex();
    const r = k.keyOf(lambert({ map: base, alphaMap: base.clone() }));
    expect(r.textures.map((t) => t.slot).sort()).toEqual(['alphaMap', 'map']);
    expect(new Set(r.textures.map((t) => t.sourceId)).size).toBe(1);
    expect(new Set(r.textures.map((t) => t.uuid)).size).toBe(2);
  });

  it('uniform values three holds are in the key, scene-wide light and fog uniforms are not', () => {
    const a = lambert(); const b = lambert();
    const uniforms = new Map<THREE.Material, Record<string, { value: unknown }>>();
    const mk = (m: THREE.Material, patch: number, ambient: number): void => {
      uniforms.set(m, { diffuse: { value: new THREE.Color(1, 1, 1) }, retailPatch: { value: new THREE.Vector4(patch, 0, 0, 1) }, ambientLightColor: { value: [ambient, ambient, ambient] }, fogDensity: { value: ambient }, directionalLights: { value: [{ direction: [ambient, 0, 0] }] } });
    };
    mk(a, 1, 0.1); mk(b, 1, 0.9);
    const props = { get: (m: THREE.Material) => ({ uniforms: uniforms.get(m), currentProgram: { cacheKey: 'prog-A' } }) };
    const kk = makeShareKeyer(props);
    expect(kk.keyOf(a).share).toBe(kk.keyOf(b).share);
    expect(kk.keyOf(a).program).toBe('prog-A');
    const c = lambert(); mk(c, 2, 0.1);
    expect(kk.keyOf(a).share).not.toBe(kk.keyOf(c).share);
    expect(kk.keyOf(a).uniformNames).toContain('retailPatch');
    expect(kk.keyOf(a).uniformNames).not.toContain('ambientLightColor');
  });

  it('a texture held by a uniform (a patch\'s array texture) counts as a texture, shared by Source', () => {
    const tex = dataTex();
    const a = lambert(); const b = lambert();
    const props = { get: (m: THREE.Material) => ({ uniforms: { acMapArray: { value: m === a ? tex : tex.clone() } } }) };
    const kk = makeShareKeyer(props);
    expect(kk.keyOf(a).strict).not.toBe(kk.keyOf(b).strict);
    expect(kk.keyOf(a).share).toBe(kk.keyOf(b).share);
  });

  it('ShaderMaterial uniforms are compared by value, not by object', () => {
    const mk = (v: number): THREE.ShaderMaterial => new THREE.ShaderMaterial({ uniforms: { u: { value: new THREE.Vector3(v, 0, 0) } }, vertexShader: 'void main(){}', fragmentShader: 'void main(){}' });
    const a = mk(1); const b = mk(1); const c = mk(2);
    const props = { get: (m: THREE.Material) => ({ uniforms: (m as THREE.ShaderMaterial).uniforms }) };
    const kk = makeShareKeyer(props);
    expect(kk.keyOf(a).share).toBe(kk.keyOf(b).share);
    expect(kk.keyOf(a).share).not.toBe(kk.keyOf(c).share);
    // The shader source is a material field: another program is another key.
    const d = mk(1); d.fragmentShader = 'void main(){ gl_FragColor = vec4(1.0); }';
    expect(kk.keyOf(a).share).not.toBe(kk.keyOf(d).share);
  });
});

describe('subsystem classification: the nearest recognisable name up the chain', () => {
  const chain = (names: string[]): THREE.Mesh => {
    const root = new THREE.Group();
    let parent: THREE.Object3D = root;
    for (const n of names) { const g = new THREE.Group(); g.name = n; parent.add(g); parent = g; }
    const mesh = new THREE.Mesh();
    parent.add(mesh);
    return mesh;
  };
  it('names the renderer gives its roots map to their subsystem', () => {
    const cases: Array<[string[], string]> = [
      [['server_1234_Drudge', 'setup_02000001', 'part_3'], 'server-object'], [['sceneryinst_01000abc'], 'scenery'], [['staticinst_01000abc'], 'statics'], [['bldginst_01000abc'], 'buildings'],
      [['terrainpool'], 'terrain-base'], [['blendmerge'], 'terrain-overlay'], [['roadmerge'], 'terrain-overlay'], [['envcell_a9b40105'], 'env-cell'], [['physcoll_a9b40105'], 'env-cell'],
      [['dw-horizon-sector'], 'horizon'], [['sky_objects', 'sky_obj_0_0x01'], 'sky'], [['particles_0000001'], 'particles'], [['player_Bob', 'player_character'], 'player'],
      [['dw_veil_sky'], 'sky'], [['portal_punch'], 'portal-punch'], [['ub-nametags'], 'nametags'],
    ];
    for (const [names, want] of cases) expect(subsystemOf(chain(names)), names.join('/')).toBe(want);
  });
  it('a BatchedMesh is the object batch whatever its parent, and an unnamed chain says what hangs under the scene', () => {
    const scene = new THREE.Scene();
    const holder = new THREE.Group(); holder.name = 'something';
    scene.add(holder);
    const m = new THREE.Mesh(); holder.add(m);
    expect(subsystemOf(m)).toBe('other:something');
    const bm = new THREE.BatchedMesh(4, 16, 16, new THREE.MeshBasicMaterial());
    holder.add(bm);
    expect(subsystemOf(bm)).toBe('objbatch-proxy');
  });
});

// ---- the capture on a real renderer

function box(): THREE.BoxGeometry { return new THREE.BoxGeometry(1, 1, 1); }

interface Rig {
  renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.PerspectiveCamera;
  frame(): Promise<void>;
}

function rig(build: (scene: THREE.Scene) => void, extraPass?: () => void): Rig {
  const { renderer } = createStubRenderer(128, 64);
  const scene = new THREE.Scene();
  build(scene);
  const camera = new THREE.PerspectiveCamera(60, 2, 0.1, 1000);
  camera.position.set(0, 0, 20);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  return { renderer, scene, camera, frame: async () => { renderer.render(scene, camera); extraPass?.(); } };
}

async function capture(r: Rig, frames = 2): Promise<AuditRecord> {
  const fn = new Function(`return (${AUDIT_CAPTURE_SRC})`)() as (...a: unknown[]) => Promise<AuditRecord>;
  return fn(r.renderer, r.scene, frames, () => r.frame(), SHARE_KEY_SRC, SUBSYSTEM_SRC);
}

/** Meshes in a row, material per mesh from `mats[i % mats.length]`, under named roots so subsystems differ. */
function row(scene: THREE.Scene, root: string, mats: THREE.Material[], n: number, x0: number, extra?: (m: THREE.Mesh, i: number) => void): void {
  const g = new THREE.Group(); g.name = root;
  scene.add(g);
  for (let i = 0; i < n; i++) {
    const m = new THREE.Mesh(box(), mats[i % mats.length]);
    m.position.set(x0 + (i % 6) * 1.5, Math.floor(i / 6) * 1.5 - 3, -i * 0.01);
    extra?.(m, i);
    g.add(m);
  }
}

describe('capture: the page code against a real renderer', () => {
  it('records one row per renderBufferDirect call, the lists, group and render orders, object kinds and passes, and restores the renderer', async () => {
    const opaque = lambert({ color: 0xff0000 });
    const glass = lambert({ color: 0x00ff00, transparent: true, side: THREE.DoubleSide });
    const r = rig((s) => {
      const g = new THREE.Group(); g.name = 'scenery_holder'; g.renderOrder = 7; s.add(g);
      const a = new THREE.Mesh(box(), opaque); a.renderOrder = 3; g.add(a);
      const b = new THREE.Mesh(box(), glass); b.position.x = 2; g.add(b);
      const inst = new THREE.InstancedMesh(box(), opaque, 4); inst.name = 'sceneryinst_01000001'; inst.position.y = 2; inst.frustumCulled = false; s.add(inst);
    });
    const before = Object.prototype.hasOwnProperty.call(r.renderer, 'renderBufferDirect');
    const orig = r.renderer.renderBufferDirect;
    const rec = await capture(r, 2);
    expect(Object.prototype.hasOwnProperty.call(r.renderer, 'renderBufferDirect')).toBe(before);
    expect(r.renderer.renderBufferDirect).toBe(orig);
    // Per frame: the opaque mesh (1), the instanced mesh (1), the double-sided transparent mesh (2: back faces then front).
    for (const f of [0, 1]) expect(rec.draws.filter((d) => d[6] === f)).toHaveLength(4);
    const f0 = rec.draws.filter((d) => d[6] === 0);
    const kinds = f0.map((d) => d[7]).sort();
    expect(kinds).toEqual([0, 0, 0, 2]);
    expect(f0.filter((d) => d[1] === 2)).toHaveLength(2);
    expect(f0.filter((d) => d[1] === 0).map((d) => d[2]).sort()).toEqual([0, 7]);
    expect(f0.find((d) => d[3] === 3)![2]).toBe(7);
    expect(rec.passes.filter((p) => p.frame === 0 && p.world)).toHaveLength(1);
    expect(rec.materials.map((m) => m.type)).toEqual(['MeshLambertMaterial', 'MeshLambertMaterial', 'MeshLambertMaterial'].slice(0, rec.materials.length));
    expect(rec.materials).toHaveLength(2);
  });

  it('a mesh outside the frustum is not recorded; a pass over another scene is recorded apart and left out of the tables', async () => {
    const other = new THREE.Scene();
    other.add(new THREE.Mesh(box(), new THREE.MeshBasicMaterial()));
    let r!: Rig;
    r = rig((s) => {
      row(s, 'sceneryinst_a', [lambert({ color: 0xff0000 })], 3, -2);
      const far = new THREE.Mesh(box(), lambert({ color: 0x0000ff })); far.position.set(5000, 0, 0); s.add(far);
    }, () => r.renderer.render(other, r.camera));
    const rec = await capture(r, 1);
    expect(rec.draws).toHaveLength(4);
    expect(rec.passes.map((p) => p.world)).toEqual([true, false]);
    const a = analyzeAudit(rec);
    expect(a.perFrame[0]).toMatchObject({ worldDraws: 3, otherDraws: 1, distinctMaterials: 1 });
  });

  it('end to end through the page task: the same source string, a fake window, one JSON-able record', async () => {
    const r = rig((s) => row(s, 'bldginst_x', [lambert({ color: 0xaaaaaa }), lambert({ color: 0xaaaaaa })], 6, -4));
    const raf = (cb: () => void): number => { void r.frame().then(cb); return 0; };
    const win = { __ac: { sceneManager: { renderer: r.renderer, scene: r.scene } } };
    const run = new Function('window', 'requestAnimationFrame', 'fetch', 'location', 'URL', `return ${materialAuditTask(2)}`) as (...a: unknown[]) => Promise<AuditRecord & { buildId: string }>;
    const rec = await run(win, raf, async () => ({ text: async () => 'dw-test-build\n' }), { href: 'http://x/y' }, URL);
    expect(rec.buildId).toBe('dw-test-build');
    expect(JSON.parse(JSON.stringify(rec))).toEqual(rec);
    const a = analyzeAudit(rec);
    expect(a.mean.worldDraws).toBe(6);
    expect(a.mean.distinctMaterials).toBe(2);
    expect(a.mean.distinct.share).toBe(1);
    expect(a.bySubsystem[0].subsystem).toBe('buildings');
  });

  it('a page with no renderer refuses with NO_RENDERER', async () => {
    const run = new Function('window', 'requestAnimationFrame', 'fetch', 'location', 'URL', `return ${materialAuditTask(1)}`) as (...a: unknown[]) => Promise<unknown>;
    await expect(run({}, () => 0, async () => ({}), { href: 'http://x/' }, URL)).rejects.toThrow('NO_RENDERER');
  });
});

describe('analysis: duplicates, collapse levels and the refresh model, checked against what three really draws', () => {
  /** Materials identical in every field but their Texture objects (clones of one Source), and one genuinely different material. */
  function world(share: boolean): (s: THREE.Scene) => void {
    return (s) => {
      const base = dataTex();
      const mk = (c: number, t: THREE.Texture): THREE.MeshLambertMaterial => lambert({ color: c, map: t });
      // Creation order sets material.id, and three sorts opaque draws by it: the different material is created BETWEEN the look-alikes,
      // so before sharing it sorts between them and sharing is only a saving if the list is re-sorted.
      const first = mk(0x909090, base);
      const diff = mk(0x112233, dataTex());
      const second = share ? first : mk(0x909090, base.clone());
      const third = share ? first : mk(0x909090, base.clone());
      const set = [first, second, third];
      const glass = lambert({ color: 0x909090, map: base, transparent: true });
      // Interleave the three look-alike materials and the different one across two roots, and add a transparent row.
      row(s, 'sceneryinst_a', [set[0], diff, set[1], set[2]], 12, -5);
      row(s, 'server_1_Drudge', [set[2], diff, set[0], set[1]], 9, -5, (m, i) => { m.position.z += 2; if (i % 4 === 1) m.renderOrder = 5; });
      row(s, 'terrainpool', [glass], 4, -5, (m) => { m.position.z -= 3; });
    };
  }

  it('counts the duplicate group, its subsystems and the three collapse levels', async () => {
    const rec = await capture(rig(world(false)), 2);
    const a = analyzeAudit(rec);
    const f = a.perFrame.find((x) => x.frame === a.reportFrame)!;
    expect(f.worldDraws).toBeGreaterThan(20);
    // 3 look-alike materials + diff + glass = 5 rendered; the look-alikes differ only by Texture object.
    expect(f.distinctMaterials).toBe(5);
    expect(f.distinct).toEqual({ strict: 5, share: 3, loose: 3, state: 3 });
    expect(a.collapse).toEqual({ strict: 0, share: 2, loose: 2, state: 2 });
    expect(a.duplicateGroups).toBe(1);
    const g = a.top[0];
    expect(g).toMatchObject({ materials: 3, type: 'MeshLambertMaterial', distinctByTextureObjectOnly: true });
    expect(Object.keys(g.subsystems).sort()).toEqual(['scenery', 'server-object']);
    // The record carries the share key whole and the other keys as hashes; equal materials still have equal hashes.
    expect(rec.materials.every((m) => /^[0-9a-z]+\.[0-9a-z]+$/.test(m.strict) && /^[0-9a-z]+\.[0-9a-z]+$/.test(m.state))).toBe(true);
    expect(g.keyHash).toBe(keyHash(rec.materials.find((m) => g.ids.includes(m.id))!.share));
    expect(a.textureSources).toHaveLength(1);
    expect(a.textureSources[0].textureObjects).toBe(3);
    expect(a.drawsInDuplicateGroups).toBe(g.draws);
  });

  it('the re-sort model reproduces three\'s real order for the real ids, in every frame', async () => {
    const a = analyzeAudit(await capture(rig(world(false)), 3));
    for (const f of a.perFrame) expect(f.refreshNowModel).toBe(f.refreshNow);
  });

  it('what the model predicts for sharing is what three draws once the materials ARE shared', async () => {
    const before = analyzeAudit(await capture(rig(world(false)), 2));
    const after = analyzeAudit(await capture(rig(world(true)), 2));
    const b = before.perFrame[before.perFrame.length - 1];
    const af = after.perFrame[after.perFrame.length - 1];
    expect(b.refreshNow).toBeGreaterThan(af.refreshNow);
    expect(b.refreshAfter.share).toBe(af.refreshNow);
    // Merging the Texture objects does not change the draws, only the material runs.
    expect(af.worldDraws).toBe(b.worldDraws);
    // The strict model (no merge) predicts no saving at all.
    expect(b.refreshAfter.strict).toBe(b.refreshNow);
    expect(formatAuditSummary(before).join('\n')).toMatch(/safe merge saves/);
  });

  it('models program switches: three sorts by material id, so two programs created alternately switch on every draw until sorted by program', async () => {
    const l1 = lambert({ color: 0x101010 }); const b1 = new THREE.MeshBasicMaterial({ color: 0x202020 });
    const l2 = lambert({ color: 0x303030 }); const b2 = new THREE.MeshBasicMaterial({ color: 0x404040 });
    const rec = await capture(rig((s) => row(s, 'staticinst_p', [l1, b1, l2, b2], 8, -4)), 1);
    const progs = rec.materials.map((m) => m.program);
    expect(progs.every((p) => p.length > 0)).toBe(true);
    expect(new Set(progs).size).toBe(2);
    const a = analyzeAudit(rec);
    expect(a.perFrame[0]).toMatchObject({ refreshNow: 4, programSwitchesNow: 4, programSwitchesSorted: 2 });
    expect(a.distinctPrograms).toBe(2);
    expect(formatAuditSummary(a).join('\n')).toMatch(/program switches\/frame.*now 4; opaque list sorted by program 2/);
  });

  it('names the code that makes a group\'s materials', async () => {
    const base = dataTex();
    const rec = await capture(rig((s) => row(s, 'envcell_a9b40100', [lambert({ map: base }), lambert({ map: base })], 4, -4)), 1);
    const g = analyzeAudit(rec).top[0];
    expect(g.creator).toMatch(/EnvCellRenderer\.ts:406/);
  });

  it('F1: equal keys are not enough, per-object copies are counted as owned and never as safely mergeable', async () => {
    const cell = [lambert({ color: 0x909090 }), lambert({ color: 0x909090 })];
    const owned = [lambert({ color: 0x909090, side: THREE.BackSide }), lambert({ color: 0x909090, side: THREE.BackSide })];
    const rec = await capture(rig((s) => { row(s, 'envcell_a9b40100', cell, 4, -4); row(s, 'server_1_Drudge', owned, 4, -4, (m) => { m.position.z += 3; }); }), 1);
    const a = analyzeAudit(rec);
    // Raw: 4 materials, 2 keys -> collapse 2. One pair is cacheable (safe), the other is a pair of per-object copies.
    expect(a.collapse.share).toBe(2);
    expect(a.collapseSplit).toEqual({ safe: 1, flagged: 0, owned: 1 });
    expect(a.perFrame[0].collapseSplit).toEqual({ safe: 1, flagged: 0, owned: 1 });
    expect(a.top.map((g) => ({ c: g.cacheable, o: g.owned, safe: g.safe })).sort((x, y) => x.o - y.o)).toEqual([{ c: 2, o: 0, safe: true }, { c: 0, o: 2, safe: false }]);
    expect(a.bySubsystem.find((r) => r.subsystem === 'server-object')!.owned).toBe(true);
    expect(a.bySubsystem.find((r) => r.subsystem === 'env-cell')!.owned).toBe(false);
    // Merging only the safe pair saves one refresh; merging the owned pair too would save a second one the model must not promise.
    const f = a.perFrame[0];
    expect(f.refreshNow - f.refreshAfterSafe).toBe(1);
    expect(f.refreshNow - f.refreshAfter.share).toBe(2);
    const text = formatAuditSummary(a).join('\n');
    expect(text).toMatch(/safely mergeable 1 \| cacheable but program or geometry inputs differ 0 \| owned by design .* 1/);
    expect(text).toMatch(/duplicate = equal at the snapshot/);
  });

  it('F1: a material with any draw in an owned subsystem is owned, even when it also draws as scenery', async () => {
    const shared = [lambert({ color: 0x909090 }), lambert({ color: 0x909090 })];
    const rec = await capture(rig((s) => { row(s, 'sceneryinst_a', shared, 4, -4); row(s, 'server_2_x', [shared[0]], 2, -4, (m) => { m.position.z += 3; }); }), 1);
    const a = analyzeAudit(rec);
    expect(a.collapseSplit).toEqual({ safe: 0, flagged: 0, owned: 1 });
  });

  it('F2: the state level is printed as a lower bound sharing cannot reach, and why', async () => {
    const base = dataTex();
    const rec = await capture(rig((s) => row(s, 'sceneryinst_a', [lambert({ map: base }), lambert({ map: dataTex() })], 4, -4)), 1);
    const a = analyzeAudit(rec);
    expect(a.mean.refreshAfter.state).toBeLessThan(a.mean.refreshAfter.share);
    const text = formatAuditSummary(a).join('\n');
    expect(text).toMatch(/LOWER BOUND .*sharing materials cannot reach it/);
    expect(text).toMatch(/binds textures inside the uniform refresh/);
    expect(text).toMatch(/split refresh\/bind path/);
    expect(text).not.toMatch(/if texture-only differences were free/);
  });

  it('F4: equal keys whose draws carry different geometry inputs are flagged, not safe', async () => {
    const mk = () => lambert({ color: 0x909090, vertexColors: true });
    const withColor = (itemSize: number): THREE.BufferGeometry => { const g = box(); g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(24 * itemSize).fill(1), itemSize)); return g; };
    const a1 = mk(); const a2 = mk();
    const rec = await capture(rig((s) => {
      const g = new THREE.Group(); g.name = 'envcell_a9b40100'; s.add(g);
      const m1 = new THREE.Mesh(withColor(4), a1); m1.position.x = -2; g.add(m1);
      const m2 = new THREE.Mesh(withColor(3), a2); m2.position.x = 2; g.add(m2);
    }), 1);
    expect(new Set(rec.geomSigs).size).toBe(2);
    const a = analyzeAudit(rec);
    expect(a.hasGeometrySignatures).toBe(true);
    expect(a.duplicateGroups).toBe(1);
    expect(a.top[0]).toMatchObject({ cacheable: 2, geometryDiffers: true, safe: false });
    // Vertex alphas change three's program, so the recorded programs differ too.
    expect(a.top[0].programsDiffer).toBe(true);
    expect(a.flaggedGroups).toHaveLength(1);
    expect(a.collapseSplit).toEqual({ safe: 0, flagged: 1, owned: 0 });
    expect(a.perFrame[0].refreshAfterSafe).toBe(a.perFrame[0].refreshNow);
    expect(formatAuditSummary(a).join('\n')).toMatch(/flagged groups: \w+ x2 programs geometry/);
  });

  it('F4: equal keys, equal geometry inputs and equal programs are safe; a recorded program difference alone flags the group', async () => {
    const rec = await capture(rig((s) => row(s, 'envcell_a9b40100', [lambert({ color: 0x909090 }), lambert({ color: 0x909090 })], 4, -4)), 1);
    const a = analyzeAudit(rec);
    expect(a.top[0]).toMatchObject({ safe: true, programsDiffer: false, geometryDiffers: false });
    const edited: AuditRecord = JSON.parse(JSON.stringify(rec));
    edited.materials[1].program = `${edited.materials[1].program}-other`;
    const b = analyzeAudit(edited);
    expect(b.top[0]).toMatchObject({ safe: false, programsDiffer: true, geometryDiffers: false });
  });

  it('F4: a record without geometry signatures still analyses, says so, and runs only the program check', async () => {
    const rec = await capture(rig((s) => row(s, 'envcell_a9b40100', [lambert({ color: 0x909090 }), lambert({ color: 0x909090 })], 4, -4)), 1);
    const old: AuditRecord = JSON.parse(JSON.stringify(rec));
    delete old.geomSigs;
    old.draws = old.draws.map((d) => d.slice(0, 8) as DrawRow);
    for (const m of old.materials) delete m.forceSinglePass;
    const a = analyzeAudit(old);
    expect(a.hasGeometrySignatures).toBe(false);
    expect(a.collapseSplit).toEqual({ safe: 1, flagged: 0, owned: 0 });
    expect(formatAuditSummary(a).join('\n')).toMatch(/no per-draw geometry signatures/);
  });

  it('F6: a two-pass transparent DoubleSide material costs a refresh on each of its rows; forceSinglePass makes it one', async () => {
    const two = lambert({ color: 0x909090, transparent: true, side: THREE.DoubleSide });
    const one = lambert({ color: 0x909090, transparent: true, side: THREE.DoubleSide, forceSinglePass: true });
    const a2 = analyzeAudit(await capture(rig((s) => row(s, 'particles_x', [two], 1, 0)), 1));
    expect(a2.perFrame[0]).toMatchObject({ worldDraws: 2, twoPassRows: 2, refreshNow: 2, refreshNowModel: 2 });
    expect(formatAuditSummary(a2).join('\n')).toMatch(/WARNING: 2 rows\/frame are two-pass transparent DoubleSide/);
    const a1 = analyzeAudit(await capture(rig((s) => row(s, 'particles_x', [one], 1, 0)), 1));
    expect(a1.perFrame[0]).toMatchObject({ worldDraws: 1, twoPassRows: 0, refreshNow: 1 });
    expect(formatAuditSummary(a1).join('\n')).not.toMatch(/WARNING/);
  });

  it('F7: each render() call is its own pass: two renders of one scene in a frame restart the material run', async () => {
    let r!: Rig;
    r = rig((s) => row(s, 'sceneryinst_a', [lambert({ color: 0x909090 })], 1, 0), () => r.renderer.render(r.scene, r.camera));
    const rec = await capture(r, 1);
    expect(rec.passes.filter((p) => p.world)).toHaveLength(2);
    const a = analyzeAudit(rec);
    expect(a.perFrame[0]).toMatchObject({ worldDraws: 2, refreshNow: 2 });
  });

  it('F3: a frame that never comes rejects after the in-page timeout and leaves both renderer methods as they were', async () => {
    const r = rig((s) => row(s, 'sceneryinst_a', [lambert({ color: 0x909090 })], 1, 0));
    const origDraw = r.renderer.renderBufferDirect; const origRender = r.renderer.render;
    const win = { __ac: { sceneManager: { renderer: r.renderer, scene: r.scene } } };
    // A hidden window: requestAnimationFrame never calls back after the warm frame.
    let n = 0;
    const raf = (cb: () => void): number => { if (n++ === 0) void r.frame().then(cb); return 0; };
    const run = new Function('window', 'requestAnimationFrame', 'fetch', 'location', 'URL', `return ${materialAuditTask(3, { frameTimeoutMs: 40 })}`) as (...a: unknown[]) => Promise<unknown>;
    const t0 = Date.now();
    await expect(run(win, raf, async () => ({ text: async () => 'x' }), { href: 'http://x/' }, URL)).rejects.toThrow(/NO_FRAME.*40 ms/);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.renderer.renderBufferDirect).toBe(origDraw);
    expect(r.renderer.render).toBe(origRender);
  });

  it('F3: a capture that fails on any path restores renderBufferDirect and render', async () => {
    const r = rig((s) => row(s, 'sceneryinst_a', [lambert({ color: 0x909090 })], 1, 0));
    const origDraw = r.renderer.renderBufferDirect; const origRender = r.renderer.render;
    const fn = new Function(`return (${AUDIT_CAPTURE_SRC})`)() as (...a: unknown[]) => Promise<AuditRecord>;
    await expect(fn(r.renderer, r.scene, 2, async () => { throw new Error('boom'); }, SHARE_KEY_SRC, SUBSYSTEM_SRC)).rejects.toThrow('boom');
    expect(r.renderer.renderBufferDirect).toBe(origDraw);
    expect(r.renderer.render).toBe(origRender);
  });

  it('F7: a throw in the recording bookkeeping never reaches the game draw; the capture then refuses with CAPTURE_FAILED and restores', async () => {
    const r = rig((s) => row(s, 'sceneryinst_a', [lambert({ color: 0x909090 })], 3, -2));
    let reached = 0;
    const real = r.renderer.renderBufferDirect;
    r.renderer.renderBufferDirect = function (this: unknown, ...a: Parameters<typeof real>) { reached++; return real.apply(this as never, a); } as typeof real;
    const spy = r.renderer.renderBufferDirect;
    const fn = new Function(`return (${AUDIT_CAPTURE_SRC})`)() as (...a: unknown[]) => Promise<AuditRecord>;
    const throwing = 'function () { throw new Error("subsystem exploded"); }';
    await expect(fn(r.renderer, r.scene, 2, () => r.frame(), SHARE_KEY_SRC, throwing)).rejects.toThrow(/CAPTURE_FAILED: subsystem exploded/);
    // Warm frame 3 draws + recording frame: the first draw's bookkeeping threw, recording stopped, and every draw still reached three.
    expect(reached).toBe(3 + 3 + 3);
    expect(r.renderer.renderBufferDirect).toBe(spy);
  });

  it('is robust to a frame with no world draw', () => {
    const rec: AuditRecord = { frames: 1, passes: [], draws: [], subsystems: [], materials: [], textures: {}, objects: {} };
    const a = analyzeAudit(rec);
    expect(a.perFrame).toEqual([]);
    expect(a.mean.worldDraws).toBe(0);
    expect(() => formatAuditSummary(a)).not.toThrow();
  });
});

describe('countRefreshes: the model on hand-checked sequences', () => {
  const D = (mat: number, list = 0, gO = 0, rO = 0, kind = 0): DrawRow => [mat, list, gO, rO, 0, 0, 0, kind];
  const byMat = (d: DrawRow): string => String(d[0]);
  it('without re-sorting a refresh is every change of identity, the first draw included', () => {
    expect(countRefreshes([D(1), D(1), D(2), D(1)], byMat, false)).toBe(3);
    expect(countRefreshes([], byMat, false)).toBe(0);
  });
  it('re-sorting an opaque list clusters equal identities inside one (groupOrder, renderOrder) block and never across blocks', () => {
    const seq = [D(1), D(2), D(1), D(2)];
    expect(countRefreshes(seq, byMat, true)).toBe(2);
    // Three render orders: the cluster cannot cross a block (1,2,1 stays three runs; clustering across blocks would give two).
    expect(countRefreshes([D(1, 0, 0, 0), D(2, 0, 0, 1), D(1, 0, 0, 2)], byMat, true)).toBe(3);
    // The same identity in two neighbouring blocks is one run: three does not refresh when material.id is unchanged.
    expect(countRefreshes([D(1, 0, 0, 0), D(1, 0, 0, 1)], byMat, true)).toBe(1);
    // Merged identities collapse the runs.
    expect(countRefreshes(seq, () => 'one', true)).toBe(1);
  });
  it('F5: identities sort by numeric material id, not by first appearance (the review counterexample)', () => {
    // Three's real order: block renderOrder 0 holds material 5; block renderOrder 1 holds 3 then 5 (sorted by id inside the block).
    const seq = [D(5, 0, 0, 0), D(3, 0, 0, 1), D(5, 0, 0, 1)];
    expect(countRefreshes(seq, byMat, false)).toBe(3);
    // The re-sort of those very ids must reproduce the same count: ranking by first appearance would put 5 before 3 and report 2.
    expect(countRefreshes(seq, byMat, true)).toBe(3);
  });
  it('F5: a merged class sorts by its lowest member id', () => {
    // Ids 2 and 9 merge into class A (order 2); id 4 is class B. Sorted: A(2), A(9), B(4) -> two runs, not three.
    const seq = [D(2), D(4), D(9)];
    const cls = (d: DrawRow): string => (d[0] === 4 ? 'B' : 'A');
    expect(countRefreshes(seq, cls, true, { orderOf: (d) => (d[0] === 4 ? 4 : 2) })).toBe(2);
  });
  it('F5: a BatchedMesh sorts as variant 0 (three knows only instanced and skinned): it does not group apart from plain meshes', () => {
    // Same id, kinds plain, batched, plain, batched. Variant 0 for both keeps the call order (4 program changes); a batched variant of 3 would group them (2).
    const seq = [D(1, 0, 0, 0, 0), D(1, 0, 0, 0, 3), D(1, 0, 0, 0, 0), D(1, 0, 0, 0, 3)];
    expect(countRefreshes(seq, byMat, true)).toBe(4);
  });
  it('transparent lists keep their z order: sharing only removes refreshes between neighbours', () => {
    const seq = [D(1, 2), D(2, 2), D(1, 2), D(2, 2)];
    expect(countRefreshes(seq, byMat, true)).toBe(4);
    expect(countRefreshes(seq, () => 'one', true)).toBe(1);
    expect(countRefreshes([D(1, 2), D(2, 2), D(3, 2)], (d) => (d[0] === 3 ? 'a' : 'a'), true)).toBe(1);
  });
  it('an object kind change under one identity is a program switch, so a refresh', () => {
    expect(countRefreshes([D(1, 0, 0, 0, 0), D(1, 0, 0, 0, 2)], byMat, true)).toBe(2);
  });
});

describe('material-audit probe: arguments, exit codes and file', () => {
  const opts = (dir: string): AuditOptions => ({ scenario: 'town-40fps', frames: 2, outDir: dir, json: false, attended: true, params: ['objbatch=0'], label: 'night-x' });

  it('parseArgs reads the flags, rejects the rest, and defaults to a few frames', () => {
    expect(parseArgs(['--scenario', 'town-40fps'])).toMatchObject({ scenario: 'town-40fps', frames: DEFAULT_FRAMES, params: [], label: null, attended: false, json: false });
    expect(parseArgs(['--scenario', 'a', '--frames', '5', '--param', 'objbatch=0', '--label', 'x.y', '--attended', '--json'])).toMatchObject({ frames: 5, params: ['objbatch=0'], label: 'x.y', attended: true, json: true });
    expect(() => parseArgs([])).toThrow(/--scenario/);
    expect(() => parseArgs(['--scenario', 'a', '--frames', '0'])).toThrow(/--frames/);
    expect(() => parseArgs(['--scenario', 'a', '--frames', String(MAX_FRAMES + 1)])).toThrow(/--frames/);
    expect(() => parseArgs(['--scenario', 'a', '--label', 'has space'])).toThrow(/--label/);
    expect(() => parseArgs(['--scenario', 'a', '--bogus', '1'])).toThrow(/unknown flag/);
  });

  it('utcStamp formats a UTC time without separators', () => {
    expect(utcStamp(new Date('2026-12-05T10:11:12.345Z'))).toBe('20261205T101112Z');
  });

  async function fixture(over: { goto?: AuditDeps['goto']; runLive?: AuditDeps['runLive']; task?: (js: string) => Promise<unknown>; loadScenario?: AuditDeps['loadScenario'] } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'material-audit-'));
    const r = rig(world());
    const raf = (cb: () => void): number => { void r.frame().then(cb); return 0; };
    const win = { __ac: { sceneManager: { renderer: r.renderer, scene: r.scene } } };
    const page = async (js: string): Promise<unknown> => {
      if (js.includes('UNMASKED')) return { gpu: 'ANGLE (fake hardware)', canvas: { width: 10, height: 10 }, dpr: 1, pixelRatio: 1 };
      if (over.task) return over.task(js);
      const run = new Function('window', 'requestAnimationFrame', 'fetch', 'location', 'URL', `return ${js}`) as (...a: unknown[]) => Promise<unknown>;
      return run(win, raf, async () => ({ text: async () => 'test-build' }), { href: 'http://x/y' }, URL);
    };
    const order: string[] = []; const logs: string[] = [];
    let lived = 0;
    const deps: AuditDeps = {
      openSession: async () => ({ page: { evaluate: page, waitForTimeout: async () => undefined }, close: async () => { order.push('close'); } }),
      closeOwnPages: async () => { order.push('closeOwnPages'); },
      loadScenario: over.loadScenario ?? ((name) => ({ name, pins: {} }) as unknown as PerfScenario),
      goto: over.goto ?? (async () => ({ arrived: true, report: { held: true, checks: [] } }) as never),
      runLive: over.runLive ?? (async (fn) => { lived++; return fn({} as never); }),
      now: () => new Date('2026-12-05T10:11:12.345Z'), log: (x) => { logs.push(x); },
    };
    return { dir, deps, order, logs, lived: () => lived };
  }
  function world(): (s: THREE.Scene) => void {
    return (s) => { const m = [lambert({ color: 0x909090 }), lambert({ color: 0x909090 })]; row(s, 'staticinst_x', m, 8, -4); };
  }

  it('success: exit 0, one JSON file with the analysis and the raw record, close before closeOwnPages', async () => {
    const f = await fixture();
    try {
      const out = await runAudit(opts(f.dir), f.deps);
      expect(out.exitCode).toBe(0);
      expect(readdirSync(f.dir)).toEqual(['material-audit-20261205T101112Z.json']);
      const file = JSON.parse(readFileSync(out.path!, 'utf8'));
      expect(file).toMatchObject({ schema: 1, kind: 'material-audit', scenario: 'town-40fps', params: ['objbatch=0'], label: 'night-x', frames: 2, buildId: 'test-build' });
      expect(file.analysis.mean.worldDraws).toBe(8);
      expect(file.analysis.mean.distinct.share).toBe(1);
      expect(file.record.draws.length).toBe(16);
      expect(file.notes.length).toBeGreaterThan(3);
      expect(Object.keys(file.subsystems)).toContain('terrain-base');
      expect(f.order).toEqual(['close', 'closeOwnPages']);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it('a page with no renderer exits 3 with no file and says how to fix it', async () => {
    const f = await fixture({ task: async () => { throw new Error('NO_RENDERER: window.__ac.sceneManager has no renderer'); } });
    try {
      const out = await runAudit(opts(f.dir), f.deps);
      expect(out).toEqual({ file: null, path: null, exitCode: EXIT_REFUSED });
      expect(f.logs.join('\n')).toMatch(/debug=1/);
      expect(readdirSync(f.dir)).toEqual([]);
      expect(f.order).toEqual(['close', 'closeOwnPages']);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it('a record in which no world draw was seen exits 3 with no file', async () => {
    const f = await fixture({ task: async () => ({ frames: 1, passes: [], draws: [], subsystems: [], materials: [], textures: {}, objects: {} }) });
    try {
      const out = await runAudit(opts(f.dir), f.deps);
      expect(out.exitCode).toBe(EXIT_REFUSED);
      expect(readdirSync(f.dir)).toEqual([]);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it('a teleport that never lands, and a pin that does not hold, exit 3 with no file and still clean up in order', async () => {
    for (const goto of [async () => ({ arrived: false, report: null }), async () => ({ arrived: true, report: { held: false, checks: [{ pin: 'x', want: 1, got: 2, ok: false }] } })] as unknown as AuditDeps['goto'][]) {
      const f = await fixture({ goto });
      try {
        const out = await runAudit(opts(f.dir), f.deps);
        expect(out.exitCode).toBe(EXIT_REFUSED);
        expect(out.file).toBeNull();
        expect(readdirSync(f.dir)).toEqual([]);
        expect(f.order).toEqual(['close', 'closeOwnPages']);
      } finally { rmSync(f.dir, { recursive: true, force: true }); }
    }
  });

  it('any other page failure rejects, writes no file, and still closes the session then the pages', async () => {
    const f = await fixture({ task: async () => { throw new Error('page gone'); } });
    try {
      await expect(runAudit(opts(f.dir), f.deps)).rejects.toThrow('page gone');
      expect(readdirSync(f.dir)).toEqual([]);
      expect(f.order).toEqual(['close', 'closeOwnPages']);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it('a preflight skip (10) or error (2) yields that code, no file, and never opens a session', async () => {
    for (const code of [10, 2]) {
      const f = await fixture({ runLive: async () => code });
      try {
        const out = await runAudit(opts(f.dir), f.deps);
        expect(out).toEqual({ file: null, path: null, exitCode: code });
        expect(f.order).toEqual([]);
        expect(existsSync(join(f.dir, 'material-audit-20261205T101112Z.json'))).toBe(false);
      } finally { rmSync(f.dir, { recursive: true, force: true }); }
    }
  });

  it('an unknown scenario exits 64 before the lock is taken', async () => {
    const f = await fixture({ loadScenario: () => { throw new Error('no such scenario'); } });
    try {
      const out = await runAudit(opts(f.dir), f.deps);
      expect(out.exitCode).toBe(EXIT_USAGE);
      expect(f.lived()).toBe(0);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });
});
