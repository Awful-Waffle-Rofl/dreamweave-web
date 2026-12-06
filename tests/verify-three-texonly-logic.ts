/**
 * The decision logic of the three-texonly patch (tools/lib/three-texonly-runtime.js), run on its own against fake materials, uniforms and a fake GL.
 * The runtime is evaluated the way it runs inside three.module.js (module scope with ShaderLib and UniformsLib in reach), so these tests call the real
 * functions the injected hooks call. What the patch does to a REAL WebGL2 context is checked by tools/three-texonly-equivalence.ts, because a fake
 * uniform cannot show that a GL state matches; what is checked here is every branch of the decision and of verify mode, one at a time.
 */
import { describe, expect, it } from 'vitest';
import { threeTexOnlyRuntime } from '../tools/lib/three-texonly.ts';
import { firstDifference, hashBytes, judge, rng, type CaseRun, type CaseStats } from '../tools/lib/three-texonly-equiv-cases.ts';
import { ALL_CASES, FUZZ_SEEDS } from '../tools/lib/three-texonly-equiv-cases.ts';
import { parseArgs, report, verdicts, type PageResult } from '../tools/three-texonly-equivalence.ts';
import { MUTATIONS } from '../tools/three-texonly-mutate.ts';

type Fn = (...a: never[]) => unknown;
const SAMPLER = 0x8b5e, FLOAT = 0x1406, VEC3 = 0x8b51, MAT3 = 0x8b5b;

const runtime = threeTexOnlyRuntime();
const names = [...runtime.matchAll(/^function (__to\w+)/gm)].map((m) => m[1]);

function load(warns: string[] = []): Record<string, Fn> {
  const lightFlagged = ['ambientLightColor', 'lightProbe', 'sunLights', 'sunLightShadows', 'directionalLights', 'directionalLightShadows', 'pointLights', 'pointLightShadows', 'spotLights', 'spotLightShadows', 'rectAreaLights', 'hemisphereLights'];
  const common = ['opacity', 'diffuse', 'emissive', 'map', 'mapTransform', 'alphaMap', 'alphaMapTransform', 'alphaTest', 'envMap', 'envMapIntensity', 'bumpMap', 'fogColor', 'fogNear', 'fogFar', 'fogDensity'];
  const lights = Object.fromEntries([...lightFlagged, 'directionalShadowMatrix', 'directionalShadowMap'].map((k) => [k, {}]));
  const ShaderLib = { lambert: { uniforms: { ...Object.fromEntries(common.map((k) => [k, {}])), ...lights } }, basic: { uniforms: Object.fromEntries(common.map((k) => [k, {}])) } };
  const f = new Function('ShaderLib', 'UniformsLib', 'console', `${runtime}\nreturn { ${names.join(', ')} };`);
  return f(ShaderLib, { lights }, { warn: (m: string) => warns.push(m) }) as Record<string, Fn>;
}
const call = (fn: Fn, ...a: unknown[]): unknown => (fn as unknown as (...x: unknown[]) => unknown)(...a);

// ---- fakes

interface FakeUniform { id: string; type: number; cache: number[]; size?: number; sets: unknown[]; setValue(gl: unknown, v: unknown, t: unknown): void }
function uniform(id: string, type: number, size?: number): FakeUniform {
  const u: FakeUniform = {
    id, type, cache: [], sets: [],
    setValue(this: FakeUniform, _gl, v) { this.sets.push(v); },
  };
  if (size !== undefined) u.size = size;
  return u;
}

const tex = (tag: string, el = [1, 0, 0, 0, 1, 0, 0, 0, 1]): { tag: string; isTexture: true; matrixAutoUpdate: boolean; matrix: { elements: number[] }; updated: number; updateMatrix(): void } =>
  ({ tag, isTexture: true, matrixAutoUpdate: true, matrix: { elements: el }, updated: 0, updateMatrix() { this.updated++; } });

let nextId = 1;
function material(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    isMeshLambertMaterial: true, id: nextId++, type: 'MeshLambertMaterial', name: '', opacity: 1, color: { r: 1, g: 0.5, b: 0.25 },
    emissive: { r: 0, g: 0, b: 0 }, emissiveIntensity: 1, alphaTest: 0, fog: true, map: tex('map'), alphaMap: null, ...over,
  };
}

/** The per-material state three keeps: the properties object, the uniform values, and the program's uniform list (sharing the list objects is what a shared program does). */
function rig(list: FakeUniform[], over: Record<string, unknown> = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mu: Record<string, { value: any; needsUpdate?: boolean }> = {
    opacity: { value: 1 }, diffuse: { value: null }, emissive: { value: null }, alphaTest: { value: 0 },
    map: { value: null }, mapTransform: { value: { copied: null as unknown, copy(m: unknown) { this.copied = m; } } },
    alphaMap: { value: null }, alphaMapTransform: { value: { copied: null as unknown, copy(m: unknown) { this.copied = m; } } },
  };
  for (const u of list) if (!(u.id in mu)) mu[u.id] = { value: 0 };
  const props = { list, receiveShadow: undefined as unknown };
  const pu = { calls: [] as unknown[][], setValue(_gl: unknown, name: string, v: unknown) { this.calls.push([name, v]); } };
  return { mu, props, pu, ...over };
}

const standardList = (): FakeUniform[] => [
  uniform('opacity', FLOAT), uniform('diffuse', VEC3), uniform('emissive', VEC3), uniform('map', SAMPLER), uniform('mapTransform', MAT3),
  uniform('ambientLightColor', VEC3, 1),
];

interface Drive {
  rt: Record<string, Fn>; st: Record<string, any>; renderer: Record<string, any>;
  /** One setProgram's worth of arguments with the defaults of a plain id-switch draw. */
  draw(m: Record<string, unknown>, r: ReturnType<typeof rig>, o?: Partial<{ fog: unknown; needsProgramChange: boolean; refreshProgram: boolean; refreshMaterial: boolean; refreshLights: boolean; probeGrids: number; clipping: boolean; object: unknown }>): boolean;
}
function drive(opts: { verify?: boolean; warns?: string[] } = {}): Drive {
  const rt = load(opts.warns);
  const renderer: Record<string, any> = { toneMappingExposure: 1 };
  const st = call(rt.__toInit, renderer) as Record<string, any>;
  renderer.textureOnlySwitch = true;
  if (opts.verify) renderer.textureOnlyVerify = true;
  const gl = {}, textures = {};
  return {
    rt, st, renderer,
    draw: (m, r, o = {}) => call(rt.__toTry, st, renderer, m, r.props, r.mu, r.pu, o.object ?? { receiveShadow: false }, gl, textures, o.fog ?? null,
      o.needsProgramChange ?? false, o.refreshProgram ?? false, o.refreshMaterial ?? true, o.refreshLights ?? false, o.probeGrids ?? 0, o.clipping ?? false,
      (p: { list: unknown }) => p.list) as boolean,
  };
}

// ---- the renderer's switches

describe('__toInit: the renderer switches', () => {
  it('textureOnlySwitch and textureOnlyVerify default to false, are plain booleans, and textureOnlyStats starts at zero', () => {
    const rt = load();
    const r: Record<string, any> = {};
    const st = call(rt.__toInit, r) as Record<string, any>;
    expect(r.textureOnlySwitch).toBe(false);
    expect(r.textureOnlyVerify).toBe(false);
    expect(st.on).toBe(false);
    expect(r.textureOnlyStats).toMatchObject({ skipped: 0, full: 0, eligibleVerified: 0, violations: 0, reasons: {} });
    r.textureOnlySwitch = 1;
    expect(r.textureOnlySwitch).toBe(true);
    r.textureOnlySwitch = 0;
    expect(r.textureOnlySwitch).toBe(false);
  });

  it('verify only takes effect with the switch on, and changing a switch drops the snapshot', () => {
    const rt = load();
    const r: Record<string, any> = {};
    const st = call(rt.__toInit, r) as Record<string, any>;
    r.textureOnlyVerify = true;
    expect(st.vp).toBe(false);
    r.textureOnlySwitch = true;
    expect(st.vp).toBe(true);
    st.valid = true;
    r.textureOnlySwitch = false;
    expect(st.valid).toBe(false);
    expect(st.vp).toBe(false);
    st.valid = true;
    r.textureOnlyVerify = false;
    expect(st.valid).toBe(false);
  });

  it('resetTextureOnlyStats zeroes the counters', () => {
    const d = drive();
    const l = standardList();
    d.draw(material(), rig(l));
    expect(d.renderer.textureOnlyStats.full).toBe(1);
    d.renderer.resetTextureOnlyStats();
    expect(d.renderer.textureOnlyStats).toMatchObject({ skipped: 0, full: 0, reasons: {} });
  });
});

// ---- flatten, classify, digest

describe('__toFlat', () => {
  const rt = load();
  const flat = (v: unknown): [number, number[]] => { const out: number[] = []; const n = call(rt.__toFlat, v, out, 0) as number; return [n, out]; };
  it('flattens numbers, booleans, colors, vectors, matrices and arrays of them in a stable order', () => {
    expect(flat(2.5)).toEqual([1, [2.5]]);
    expect(flat(true)).toEqual([1, [1]]);
    expect(flat({ isColor: true, r: 1, g: 2, b: 3 })).toEqual([3, [1, 2, 3]]);
    expect(flat({ x: 1, y: 2 })).toEqual([2, [1, 2]]);
    expect(flat({ x: 1, y: 2, z: 3, w: 4 })).toEqual([4, [1, 2, 3, 4]]);
    expect(flat({ elements: [1, 2, 3, 4] })).toEqual([4, [1, 2, 3, 4]]);
    expect(flat([{ x: 1, y: 2, z: 3 }, { x: 4, y: 5, z: 6 }])).toEqual([7, [2, 1, 2, 3, 4, 5, 6]]);
    expect(flat(new Float32Array([1, 2]))).toEqual([3, [2, 1, 2]]);
  });
  it('answers -1 for what it does not model: a texture, null, a string, an unknown object', () => {
    for (const v of [{ isTexture: true }, null, undefined, 'x', { foo: 1 }, [{ isTexture: true }]]) expect(flat(v)[0], JSON.stringify(v)).toBe(-1);
  });
});

describe('__toInfo: classifying a program\'s uniform list', () => {
  const info = (list: FakeUniform[], m = material()): Record<string, any> => call(load().__toInfo, list, m) as Record<string, any>;

  it('accepts the digested uniforms, the flagged light uniforms, the map and alphaMap samplers, and custom uniforms', () => {
    const l = [...standardList(), uniform('alphaMap', SAMPLER), uniform('uTint', FLOAT), uniform('directionalLights', VEC3, 2)];
    const i = info(l);
    expect(i.ok).toBe(true);
    expect(i.samplers.map((u: FakeUniform) => u.id)).toEqual(['map', 'alphaMap']);
    expect(i.customs).toEqual(['uTint']);
    expect(i.sig).toBe('opacity,diffuse,emissive,map,mapTransform,ambientLightColor,alphaMap,uTint,directionalLights,');
  });
  it('refuses a list with a three library sampler (envMap, a bump map: they come with uniforms nothing here models)', () => {
    for (const id of ['envMap', 'bumpMap']) expect(info([...standardList(), uniform(id, SAMPLER)]).ok, id).toBe(false);
  });
  it('accepts custom samplers (a detail map, a sampler2DShadow, a sampler array) and lists every sampler in list order for the replay', () => {
    const SHADOW = 0x8b62;
    const l = [uniform('acDetailMap', SAMPLER), ...standardList(), uniform('dwShMap0', SHADOW), uniform('alphaMap', SAMPLER), uniform('dwCloudNoise', SAMPLER), uniform('uArr', SAMPLER, 2)];
    const i = info(l);
    expect(i.ok).toBe(true);
    expect(i.samplers.map((u: FakeUniform) => u.id)).toEqual(['acDetailMap', 'map', 'dwShMap0', 'alphaMap', 'dwCloudNoise', 'uArr']);
    expect(i.customs).toEqual([]); // a custom sampler is replayed, never digested
  });
  // The shadow MAP samplers are not in a program's list at all (three sets them itself); what makes a shadow-receiving Lambert ineligible is the shadow
  // MATRIX uniforms, which are in UniformsLib.lights but not among the light uniforms three skips.
  it('refuses a list with a three uniform nothing models (a ShaderLib uniform that is not digested, a shadow matrix)', () => {
    for (const id of ['envMapIntensity', 'bumpMap', 'directionalShadowMatrix']) expect(info([...standardList(), uniform(id, FLOAT)]).ok, id).toBe(false);
  });
  it('refuses a custom struct uniform (it is not flattened), and accepts the struct light uniforms three skips', () => {
    const struct = (id: string): FakeUniform => ({ ...uniform(id, 0), seq: [] } as FakeUniform);
    expect(info([...standardList(), struct('uThing')]).ok).toBe(false);
    expect(info([...standardList(), struct('directionalLights')]).ok).toBe(true);
  });
  it('records which guarded slots are in the list (mapTransform, alphaMapTransform, fogColor)', () => {
    const rt = load();
    const i = call(rt.__toInfo, [...standardList(), uniform('alphaMapTransform', MAT3), uniform('fogColor', VEC3)], material()) as Record<string, boolean>;
    expect([i.hasMT, i.hasAMT, i.hasFog]).toEqual([true, true, true]);
    const j = call(rt.__toInfo, [uniform('opacity', FLOAT), uniform('diffuse', VEC3)], material()) as Record<string, boolean>;
    expect([j.hasMT, j.hasAMT, j.hasFog]).toEqual([false, false, false]);
  });
  it('is cached per list array, and a different list gets its own answer', () => {
    const rt = load();
    const a = standardList();
    expect(call(rt.__toInfo, a, material())).toBe(call(rt.__toInfo, a, material()));
    expect(call(rt.__toInfo, standardList(), material())).not.toBe(call(rt.__toInfo, a, material()));
  });
  it('a Basic material is judged against the basic uniform set', () => {
    expect(info(standardList(), material({ isMeshLambertMaterial: false, isMeshBasicMaterial: true })).ok).toBe(true);
  });
});

describe('__toDigest: every field the full refresh would upload moves the digest', () => {
  const rt = load();
  const list = [...standardList(), uniform('alphaMap', SAMPLER), uniform('uTint', FLOAT)];
  const digest = (m: Record<string, unknown>, mu: Record<string, unknown> = { uTint: { value: 1 } }, fog: unknown = null, exposure = 1): number[] | -1 => {
    const out: number[] = [];
    const n = call(rt.__toDigest, m, mu, call(rt.__toInfo, list, m), fog, exposure, out) as number;
    return n < 0 ? -1 : out.slice(0, n);
  };
  const base = digest(material({ id: 1 }));
  const differs = (over: Record<string, unknown>, mu?: Record<string, unknown>, fog?: unknown, exposure?: number): boolean => JSON.stringify(digest(material({ id: 2, ...over }), mu, fog, exposure)) !== JSON.stringify(base);

  it('the same fields give the same digest, whatever the material id or texture', () => {
    expect(JSON.stringify(digest(material({ id: 99, map: tex('other') })))).toBe(JSON.stringify(base));
  });
  it('colour, emissive (colour and intensity), opacity, alphaTest, exposure each move it', () => {
    expect(differs({ color: { r: 1, g: 0.5, b: 0.26 } })).toBe(true);
    expect(differs({ emissive: { r: 0.1, g: 0, b: 0 } })).toBe(true);
    expect(differs({ emissive: { r: 0.1, g: 0, b: 0 }, emissiveIntensity: 2 })).toBe(true);
    expect(differs({ opacity: 0.5 })).toBe(true);
    expect(differs({ alphaTest: 0.5 })).toBe(true);
    expect(differs({}, undefined, null, 1.5)).toBe(true);
  });
  it('emissive is compared as colour times intensity, the way refreshUniformsCommon uploads it', () => {
    const a = digest(material({ emissive: { r: 0.2, g: 0.2, b: 0.2 }, emissiveIntensity: 2 }));
    const b = digest(material({ emissive: { r: 0.4, g: 0.4, b: 0.4 }, emissiveIntensity: 1 }));
    expect(a).toEqual(b);
  });
  it('a map or alphaMap transform moves it, and the texture matrix is brought up to date first when it auto-updates', () => {
    const t = tex('a', [1, 0, 0.25, 0, 1, 0, 0, 0, 1]);
    expect(differs({ map: t })).toBe(true);
    expect(t.updated).toBe(1);
    const manual = tex('m', [1, 0, 0.25, 0, 1, 0, 0, 0, 1]); manual.matrixAutoUpdate = false;
    expect(differs({ map: manual })).toBe(true);
    expect(manual.updated).toBe(0);
    expect(differs({ alphaMap: tex('b', [2, 0, 0, 0, 1, 0, 0, 0, 1]) })).toBe(true);
    expect(differs({ alphaMap: tex('c') })).toBe(true); // having an alphaMap at all
  });
  it('fog counts only when the material takes fog and the scene has some, and its colour, near, far and density each move it', () => {
    const fog = (o: Record<string, unknown> = {}): Record<string, unknown> => ({ isFog: true, color: { r: 0.5, g: 0.5, b: 0.5 }, near: 2, far: 20, ...o });
    expect(differs({}, undefined, fog())).toBe(true);
    expect(differs({ fog: false }, undefined, fog())).toBe(false);
    const withFog = (m: Record<string, unknown>, f: unknown): string => JSON.stringify(digest(m, undefined, f));
    const m = material({ id: 5 });
    const ref = withFog(m, fog());
    expect(withFog(m, fog({ color: { r: 0.5, g: 0.5, b: 0.6 } }))).not.toBe(ref);
    expect(withFog(m, fog({ near: 3 }))).not.toBe(ref);
    expect(withFog(m, fog({ far: 30 }))).not.toBe(ref);
    expect(withFog(m, { isFogExp2: true, color: { r: 0.5, g: 0.5, b: 0.5 }, density: 0.1 })).not.toBe(ref);
  });
  it('a guarded uniform that is in the list while its guard is false refuses the digest (the program would upload the material\'s stale value)', () => {
    const l = [...standardList(), uniform('alphaMapTransform', MAT3), uniform('fogColor', VEC3)];
    const full = (m: Record<string, unknown>, fog: unknown): number[] | -1 => {
      const out: number[] = [];
      const n = call(rt.__toDigest, m, { uTint: { value: 1 } }, call(rt.__toInfo, l, m), fog, 1, out) as number;
      return n < 0 ? -1 : out.slice(0, n);
    };
    const fog = { isFog: true, color: { r: 0.5, g: 0.5, b: 0.5 }, near: 2, far: 20 };
    const ok = { alphaMap: tex('am') };
    expect(full(material(ok), fog)).not.toBe(-1);
    expect(full(material({ ...ok, map: null }), fog)).toBe(-1);
    expect(full(material({ alphaMap: null }), fog)).toBe(-1);
    expect(full(material({ ...ok, fog: false }), fog)).toBe(-1);
    expect(full(material(ok), null)).toBe(-1);
  });
  it('a custom uniform is compared by value, not identity, and one it cannot flatten (or that is marked needsUpdate false) refuses the digest', () => {
    expect(differs({}, { uTint: { value: 1 } })).toBe(false);
    expect(differs({}, { uTint: { value: 0.5 } })).toBe(true);
    expect(digest(material(), { uTint: { value: null } })).toBe(-1);
    expect(digest(material(), { uTint: { value: 1, needsUpdate: false } })).toBe(-1);
    expect(digest(material(), {})).toBe(-1);
  });
});

// ---- the decision

describe('__toTry: when the texture-only path is taken', () => {
  it('the first draw (no snapshot) is a full refresh; the next id switch on the same program with the same digest is texture-only', () => {
    const d = drive();
    const list = standardList();
    const A = material({ map: tex('A') }), B = material({ map: tex('B') });
    const ra = rig(list), rb = rig(list);
    expect(d.draw(A, ra)).toBe(false);
    expect(d.st.valid).toBe(true);
    expect(d.draw(B, rb)).toBe(true);
    expect(d.renderer.textureOnlyStats).toMatchObject({ skipped: 1, full: 1, reasons: { noSnapshot: 1 } });
  });

  it('what the texture-only path does: copies the map into the uniforms, syncs receiveShadow, uploads each sampler in list order, and touches nothing else', () => {
    const d = drive();
    const list = [uniform('opacity', FLOAT), uniform('map', SAMPLER), uniform('alphaMap', SAMPLER), uniform('mapTransform', MAT3), uniform('alphaMapTransform', MAT3), uniform('diffuse', VEC3)];
    const A = material({ map: tex('A'), alphaMap: tex('aA') }), B = material({ map: tex('B', [1, 0, 0, 0, 1, 0, 0, 0, 1]), alphaMap: tex('aB') });
    d.draw(A, rig(list));
    const rb = rig(list);
    const obj = { receiveShadow: true };
    expect(d.draw(B, rb, { object: obj })).toBe(true);
    expect(rb.mu.map.value).toBe(B.map);
    expect(rb.mu.alphaMap.value).toBe(B.alphaMap);
    expect(rb.mu.mapTransform.value.copied).toBe((B.map as { matrix: unknown }).matrix);
    expect(rb.mu.alphaMapTransform.value.copied).toBe((B.alphaMap as { matrix: unknown }).matrix);
    expect(rb.props.receiveShadow).toBe(true);
    expect(rb.pu.calls).toEqual([['receiveShadow', true]]);
    // The samplers were uploaded, in the list's order; every other uniform was not.
    expect(list.filter((u) => u.sets.length > 0).map((u) => u.id)).toEqual(['map', 'alphaMap']);
    expect(list.find((u) => u.id === 'map')!.sets).toEqual([B.map]);
  });

  it('the skip replays every sampler in the program\'s list order, custom ones included, each from the INCOMING material\'s own uniform value', () => {
    const d = drive();
    const log: string[] = [];
    const logged = (u: FakeUniform): FakeUniform => { const o = u.setValue.bind(u); u.setValue = (gl: unknown, v: unknown, t: unknown) => { log.push(u.id + '=' + (v as { tag?: string })?.tag); o(gl, v, t); }; return u; };
    const list = [logged(uniform('acDetailMap', SAMPLER)), uniform('opacity', FLOAT), uniform('diffuse', VEC3), uniform('emissive', VEC3), logged(uniform('map', SAMPLER)), uniform('mapTransform', MAT3),
      logged(uniform('dwShMap0', 0x8b62)), logged(uniform('alphaMap', SAMPLER)), uniform('alphaMapTransform', MAT3)];
    const shared = { value: tex('shared') };
    const mk = (n: string): ReturnType<typeof rig> => { const r = rig(list); r.mu.acDetailMap = { value: tex('detail-' + n) }; r.mu.dwShMap0 = shared; return r; };
    const A = material({ map: tex('A'), alphaMap: tex('aA') }), B = material({ map: tex('B'), alphaMap: tex('aB') });
    d.draw(A, mk('A'));
    log.length = 0;
    shared.value = tex('shared-2'); // changed between the draws (a frame hook does this): the replay binds what the uniform holds now
    expect(d.draw(B, mk('B'))).toBe(true);
    expect(log).toEqual(['acDetailMap=detail-B', 'map=B', 'dwShMap0=shared-2', 'alphaMap=aB']);
  });

  it('a custom sampler whose uniform says needsUpdate false is not replayed, like three\'s own upload', () => {
    const d = drive();
    const list = [...standardList(), uniform('acDetailMap', SAMPLER)];
    const mk = (nu?: boolean): ReturnType<typeof rig> => { const r = rig(list); r.mu.acDetailMap = { value: tex('d'), ...(nu === false ? { needsUpdate: false } : {}) }; return r; };
    d.draw(material(), mk());
    expect(d.draw(material(), mk(false))).toBe(true);
    expect(list.find((u) => u.id === 'acDetailMap')!.sets).toEqual([]);
    expect(d.draw(material(), mk())).toBe(true);
    expect(list.find((u) => u.id === 'acDetailMap')!.sets).toHaveLength(1);
  });

  it('a sampler whose uniform says needsUpdate false is not uploaded, like three\'s own upload', () => {
    const d = drive();
    const list = standardList();
    d.draw(material(), rig(list));
    const rb = rig(list);
    rb.mu.map.needsUpdate = false;
    expect(d.draw(material(), rb)).toBe(true);
    expect(list.find((u) => u.id === 'map')!.sets).toEqual([]);
  });

  const reasonOf = (d: Drive): string => Object.keys(d.renderer.textureOnlyStats.reasons).sort().join(',');

  const cases: Array<[string, Partial<Parameters<Drive['draw']>[2]>, string]> = [
    ['a program switch', { refreshProgram: true }, 'programOrCamera'],
    ['a camera change (refreshLights)', { refreshLights: true }, 'programOrCamera'],
    ['needsProgramChange', { needsProgramChange: true }, 'programChange'],
    ['a light-probe grid', { probeGrids: 1 }, 'probeGrid'],
    ['clipping', { clipping: true }, 'clipping'],
  ];
  for (const [what, over, reason] of cases) {
    it(`${what}: full refresh (reason ${reason}), and the snapshot is replaced by this draw's`, () => {
      const d = drive();
      const list = standardList();
      d.draw(material(), rig(list));
      expect(d.draw(material(), rig(list), over)).toBe(false);
      expect(d.renderer.textureOnlyStats.reasons[reason]).toBe(1);
      expect(d.renderer.textureOnlyStats.skipped).toBe(0);
      // clipping and probe grids leave no snapshot (the next draw cannot skip); the others leave this draw's.
      expect(d.st.valid).toBe(reason !== 'clipping' && reason !== 'probeGrid');
    });
  }

  it('a draw that does not refresh (same material as last time) does nothing and changes no counter', () => {
    const d = drive();
    const list = standardList();
    d.draw(material(), rig(list));
    const before = JSON.stringify(d.renderer.textureOnlyStats);
    expect(d.draw(material(), rig(list), { refreshMaterial: false })).toBe(false);
    expect(JSON.stringify(d.renderer.textureOnlyStats)).toBe(before);
  });

  it('a changed digest is a full refresh and becomes the new snapshot (the next material equal to it skips)', () => {
    const d = drive();
    const list = standardList();
    d.draw(material(), rig(list));
    expect(d.draw(material({ color: { r: 0, g: 0, b: 1 } }), rig(list))).toBe(false);
    expect(reasonOf(d)).toBe('digestChanged,noSnapshot');
    expect(d.draw(material({ color: { r: 0, g: 0, b: 1 } }), rig(list))).toBe(true);
  });

  it('a snapshot invalidated by a reset (valid = false, what the render-end hook does) makes the next draw full', () => {
    const d = drive();
    const list = standardList();
    d.draw(material(), rig(list));
    d.st.valid = false;
    expect(d.draw(material(), rig(list))).toBe(false);
    expect(d.renderer.textureOnlyStats.reasons.noSnapshot).toBe(2);
  });

  it('a different set of uploaded uniforms is a full refresh even when the digest matches', () => {
    const d = drive();
    d.draw(material(), rig(standardList()));
    expect(d.draw(material(), rig([...standardList(), uniform('uTint', FLOAT)]))).toBe(false);
    expect(d.renderer.textureOnlyStats.reasons.uniformSet).toBe(1);
  });

  it('a material the patch does not model (Phong, ShaderMaterial) is full and drops the snapshot', () => {
    const d = drive();
    const list = standardList();
    d.draw(material(), rig(list));
    expect(d.draw({ id: 77, type: 'MeshPhongMaterial', isMeshPhongMaterial: true, name: '' }, rig(list))).toBe(false);
    expect(d.st.valid).toBe(false);
    expect(d.renderer.textureOnlyStats.reasons.class).toBe(1);
    expect(d.draw(material(), rig(list))).toBe(false);
  });

  it('names what made a refresh ineligible: list:<kind>:<uniform> and class:<material type>, beside the plain reasons', () => {
    const d = drive();
    d.draw(material(), rig([...standardList(), uniform('directionalShadowMatrix', FLOAT)]));
    d.draw(material(), rig([...standardList(), uniform('envMap', SAMPLER)]));
    d.draw({ id: 70, type: 'MeshPhongMaterial', isMeshPhongMaterial: true, name: '' }, rig(standardList()));
    expect(d.renderer.textureOnlyStats.reasons).toMatchObject({ list: 2, 'list:lib:directionalShadowMatrix': 1, 'list:sampler:envMap': 1, class: 1, 'class:MeshPhongMaterial': 1 });
  });
  it('a list with a uniform nothing models is never skipped, and not even a snapshot is kept for it', () => {
    const d = drive();
    const list = [...standardList(), uniform('envMap', SAMPLER)];
    d.draw(material(), rig(list));
    expect(d.st.valid).toBe(false);
    expect(d.draw(material(), rig(list))).toBe(false);
    expect(d.renderer.textureOnlyStats.reasons.list).toBe(2);
  });

  it('exposure and fog changes between two draws force a full refresh', () => {
    const d = drive();
    const list = standardList();
    const fog = { isFog: true, color: { r: 1, g: 1, b: 1 }, near: 1, far: 9 };
    d.draw(material(), rig(list), { fog });
    d.renderer.toneMappingExposure = 2;
    expect(d.draw(material(), rig(list), { fog })).toBe(false);
    fog.near = 2;
    expect(d.draw(material(), rig(list), { fog })).toBe(false);
    expect(d.draw(material(), rig(list), { fog })).toBe(true);
  });
});

// ---- verify mode

describe('verify mode', () => {
  it('judges the draw eligible but runs three\'s full path (answers false), counting it', () => {
    const d = drive({ verify: true });
    const list = standardList();
    d.draw(material({ name: 'first' }), rig(list));
    expect(d.draw(material({ name: 'second' }), rig(list))).toBe(false);
    expect(d.renderer.textureOnlyStats).toMatchObject({ skipped: 0, eligibleVerified: 1 });
    expect(d.st.vNow).toBe(true);
    expect(d.st.vPrev).toBe('first');
  });

  /** A list whose uniforms are real enough for Pre and Post: singles keep a cache, arrays keep none. */
  const upload = (d: Drive, list: FakeUniform[], mu: Record<string, { value: unknown; needsUpdate?: boolean }>, m: Record<string, unknown>, mutate: () => void): void => {
    call(d.rt.__toPre, d.st, {}, list, mu, m);
    mutate();
    call(d.rt.__toPost, d.st, list);
  };

  it('a single uniform whose setter cache moved during an eligible draw is a violation, named with both materials', () => {
    const warns: string[] = [];
    const d = drive({ verify: true, warns });
    const list = [...standardList(), uniform('uTint', FLOAT)];
    list.find((u) => u.id === 'uTint')!.cache = [1];
    d.draw(material({ name: 'A' }), rig(list));
    const rb = rig(list);
    const B = material({ name: 'B' });
    d.draw(B, rb);
    upload(d, list, rb.mu, B, () => { list.find((u) => u.id === 'uTint')!.cache = [2]; });
    expect(d.renderer.textureOnlyStats.violations).toBe(1);
    expect(d.renderer.textureOnlyStats.log[0]).toEqual({ uniform: 'uTint', kind: 'setter cache miss', material: 'B', previous: 'A' });
    expect(warns[0]).toContain('uTint');
    expect(warns[0]).toContain('B');
    expect(d.st.vNow).toBe(false);
  });

  it('an unchanged cache is no violation; a sampler and a needsUpdate-false uniform are not checked', () => {
    const d = drive({ verify: true });
    const list = [...standardList(), uniform('lightish', FLOAT)];
    d.draw(material(), rig(list));
    const rb = rig(list);
    rb.mu.lightish = { value: 0, needsUpdate: false };
    const B = material();
    d.draw(B, rb);
    upload(d, list, rb.mu, B, () => { list.find((u) => u.id === 'lightish')!.cache = [9]; list.find((u) => u.id === 'map')!.cache = [3]; });
    expect(d.renderer.textureOnlyStats.violations).toBe(0);
  });

  it('an array uniform keeps no cache: a changed flattened value is a violation, an unchanged one is not, and the first sight only records', () => {
    const d = drive({ verify: true });
    const arr = uniform('uArr', VEC3, 2);
    const list = [...standardList(), arr];
    const ra = rig(list);
    const A = material({ name: 'A' });
    ra.mu.uArr = { value: [{ x: 1, y: 2, z: 3 }, { x: 4, y: 5, z: 6 }] };
    d.draw(A, ra);
    upload(d, list, ra.mu, A, () => undefined); // the full draw: not eligible, so only the shadow is recorded
    expect(d.renderer.textureOnlyStats.violations).toBe(0);
    const rb = rig(list);
    const B = material({ name: 'B' });
    rb.mu.uArr = { value: [{ x: 1, y: 2, z: 3 }, { x: 4, y: 5, z: 6 }] };
    d.draw(B, rb);
    upload(d, list, rb.mu, B, () => undefined);
    expect(d.renderer.textureOnlyStats.violations).toBe(0);
    const rc = rig(list);
    const C = material({ name: 'C' });
    rc.mu.uArr = { value: [{ x: 1, y: 2, z: 3 }, { x: 4, y: 5, z: 7 }] };
    d.draw(C, rc);
    // C's digest has no custom uniform for uArr (it is an array of unknown shape for the digest), so this draw is judged on the custom list; force the verify path:
    d.st.vNow = true; d.st.vMat = C; d.st.vPrev = 'B';
    upload(d, list, rc.mu, C, () => undefined);
    expect(d.renderer.textureOnlyStats.violations).toBe(1);
    expect(d.renderer.textureOnlyStats.log[0]).toMatchObject({ uniform: 'uArr', kind: 'array value changed', material: 'C', previous: 'B' });
  });

  it('Pre and Post ignore materials the patch does not model', () => {
    const d = drive({ verify: true });
    d.st.vNow = true;
    expect(() => call(d.rt.__toPre, d.st, {}, [], {}, { id: 1 })).not.toThrow();
    expect(d.st.vBefore.length).toBe(0);
  });

  it('the violation log is capped, the counter is not', () => {
    const d = drive({ verify: true });
    d.st.vMat = material(); d.st.vPrev = 'p';
    for (let i = 0; i < 250; i++) call(d.rt.__toViolation, d.st, 'u', 'k');
    expect(d.renderer.textureOnlyStats.violations).toBe(250);
    expect(d.renderer.textureOnlyStats.log.length).toBe(200);
  });
});

// ---- the harness's own pure parts

describe('the equivalence harness: pure parts', () => {
  const run = (over: Partial<CaseRun> = {}): CaseRun => ({
    draws: [{ program: 0, uniforms: { a: 1, b: [1, 2] }, textures: [[0, -1]], framebuffer: -1, viewport: [0, 0, 64, 64] }], pixels: ['aa'], lit: [100],
    stats: { skipped: 0, full: 1, eligibleVerified: 0, violations: 0, reasons: {}, log: [] }, error: null, ...over,
  });
  const stats = (o: Partial<CaseStats>): CaseStats => ({ skipped: 0, full: 0, eligibleVerified: 0, violations: 0, reasons: {}, log: [], ...o });

  it('rng is deterministic per seed and differs between seeds', () => {
    const a = rng(1), b = rng(1), c = rng(2);
    const xs = [a(), a(), a()], ys = [b(), b(), b()];
    expect(xs).toEqual(ys);
    expect(xs).not.toEqual([c(), c(), c()]);
    for (const x of xs) { expect(x).toBeGreaterThanOrEqual(0); expect(x).toBeLessThan(1); }
  });

  it('hashBytes differs for a one-byte change anywhere and is stable', () => {
    const a = new Uint8Array(64).fill(7);
    const h = hashBytes(a);
    expect(hashBytes(a)).toBe(h);
    for (const i of [0, 31, 63]) { const b = a.slice(); b[i] = 8; expect(hashBytes(b), `byte ${i}`).not.toBe(h); }
  });

  it('firstDifference names the first differing thing, and is empty for equal runs', () => {
    expect(firstDifference(run(), run())).toBe('');
    expect(firstDifference(run(), run({ draws: [] }))).toContain('draw count');
    const u = run(); u.draws[0] = { ...u.draws[0], uniforms: { a: 2, b: [1, 2] } };
    expect(firstDifference(run(), u)).toContain('uniform a');
    const t = run(); t.draws[0] = { ...t.draws[0], textures: [[1, -1]] };
    expect(firstDifference(run(), t)).toContain('texture bindings');
    const p = run(); p.draws[0] = { ...p.draws[0], program: 3 };
    expect(firstDifference(run(), p)).toContain('program');
    expect(firstDifference(run(), run({ pixels: ['bb'] }))).toContain('pixels');
    expect(firstDifference(run({ error: 'boom' }), run())).toContain('boom');
  });

  it('judge passes equal runs with the expected count, and fails a pixel difference, a wrong count, a violation, a flat image, and flag-off skips', () => {
    const def = { name: 'x', skipped: { exact: 2 } };
    const good = { off: run(), on: run({ stats: stats({ skipped: 2 }) }), verify: run({ stats: stats({ eligibleVerified: 2 }) }), pristine: run({ stats: null }) };
    expect(judge(def, good).problems).toEqual([]);
    expect(judge(def, { ...good, on: run({ pixels: ['zz'], stats: stats({ skipped: 2 }) }) }).problems.join()).toContain('on differs from off');
    expect(judge(def, { ...good, on: run({ stats: stats({ skipped: 1 }) }) }).problems.join()).toContain('expected exactly 2');
    expect(judge({ name: 'x', skipped: { min: 3 } }, good).problems.join()).toContain('at least 3');
    expect(judge(def, { ...good, on: run({ stats: stats({ skipped: 2, violations: 1 }) }) }).problems.join()).toContain('contract violations');
    expect(judge(def, { ...good, verify: run({ stats: stats({ eligibleVerified: 2, violations: 2, log: [{ uniform: 'diffuse' }] }) }) }).problems.join()).toContain('verify found 2');
    expect(judge(def, { ...good, verify: run({ stats: stats({ eligibleVerified: 1 }) }) }).problems.join()).toContain('verify judged 1');
    expect(judge(def, { ...good, verify: run({ stats: stats({ skipped: 1, eligibleVerified: 2 }) }) }).problems.join()).toContain('verify mode skipped');
    expect(judge(def, { ...good, off: run({ lit: [0, 1] }) }).problems.join()).toContain('flat colour');
    expect(judge(def, { ...good, off: run({ stats: stats({ skipped: 1 }) }) }).problems.join()).toContain('flag off');
    expect(() => judge(def, { on: run() })).toThrow(/baseline/);
  });

  it('the cases have unique names, every count is stated, and there are fuzz seeds', () => {
    const n = ALL_CASES.map((c) => c.name);
    expect(new Set(n).size).toBe(n.length);
    expect(n.filter((x) => x.startsWith('fuzz seed')).length).toBe(FUZZ_SEEDS);
    for (const c of ALL_CASES) expect(c.skipped.exact !== undefined || c.skipped.min !== undefined, c.name).toBe(true);
  });

  it('argument parsing', () => {
    expect(parseArgs([])).toMatchObject({ list: false, browser: 'auto', cases: null });
    expect(parseArgs(['--browser', 'windows', '--timeout-ms', '5000', '--cases', 'a,b'])).toMatchObject({ browser: 'windows', timeoutMs: 5000, cases: ['a', 'b'] });
    for (const bad of [['--browser', 'x'], ['--timeout-ms', '5'], ['--cases'], ['--nope']]) expect(parseArgs(bad), bad.join(' ')).toHaveProperty('error');
  });

  it('verdicts and report carry the result through, and a case the page did not return fails', () => {
    const one = ALL_CASES.find((c) => c.name === 'texture-only pairs (Basic)')!;
    const r: PageResult = { renderer: 'R', error: null, runs: { pristine: {}, off: {}, on: {}, verify: {} } as never };
    const vs = verdicts(r, [one.name]);
    expect(vs).toHaveLength(1);
    expect(vs[0].ok).toBe(false);
    expect(report(r, vs).join('\n')).toContain('no run for this case');
  });
});

describe('the mutation table', () => {
  it('names each mutation once, and gives a reason for every survivor', () => {
    const n = MUTATIONS.map((m) => m.name);
    expect(new Set(n).size).toBe(n.length);
    for (const m of MUTATIONS) if (m.expect === 'survives') expect(m.why, m.name).toBeTruthy();
  });
  it('every target text occurs exactly once in its file (the unmutated tree)', async () => {
    const { readFileSync } = await import('node:fs');
    const { join, dirname, resolve } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    for (const m of MUTATIONS) expect(readFileSync(join(root, m.file), 'utf8').split(m.from).length - 1, m.name).toBe(1);
  });
});
