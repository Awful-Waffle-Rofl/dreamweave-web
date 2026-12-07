/**
 * tools/lib/three-counters.ts + three-counters-runtime.js: the build-time transform that injects counters into three.module.js (a measurement build
 * only, ACJS_THREE_COUNTERS=1) and the runtime it appends.
 *
 * The anchors are checked against the REAL installed three.module.js, and the anchor-failure cases use a fixture made of that file's own anchor lines
 * (verbatim, picked by the transform's EDITS), never hand-typed three source. The counters themselves are checked by rendering with a real
 * THREE.WebGLRenderer from the TRANSFORMED module on the stub context (tests/_harness/stubGl.ts), so three's own code decides what each hook sees.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';
import { resolveConfig } from 'vite';
import { createStubGl } from './_harness/stubGl.js';
import { loadRuntime } from './_harness/threeCountersRuntime.ts';
import {
  EDITS, THREE_COUNTERS_ENV, THREE_COUNTERS_MARK, THREE_MODULE_ID_RE, injectThreeCounters, threeCountersPlugin, threeCountersRuntime,
} from '../tools/lib/three-counters.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const THREE_DIR = join(ROOT, 'node_modules', 'three', 'build');
const THREE_MODULE = join(THREE_DIR, 'three.module.js');
const real = readFileSync(THREE_MODULE, 'utf8');
const runtime = threeCountersRuntime();
const nl = (s: string): number => s.split('\n').length - 1;

/** A module made of the real file's anchor lines only (each verbatim), in file order. */
function anchorFixture(): string {
  const lines = real.split('\n');
  const keep = lines.filter((l) => EDITS.some((e) => l.includes(e.anchor)));
  return keep.join('\n') + '\n';
}

describe('anchors against the installed three.module.js', () => {
  it('every edit finds its anchor the expected number of times', () => {
    for (const e of EDITS) {
      let n = 0;
      for (let i = real.indexOf(e.anchor); i >= 0; i = real.indexOf(e.anchor, i + 1)) n++;
      expect(n, e.name).toBe(e.count);
    }
  });

  it('the transformed module is valid ES module syntax and carries the runtime', () => {
    const out = injectThreeCounters(real);
    expect(out.startsWith(THREE_COUNTERS_MARK)).toBe(true);
    expect(() => transformSync(out, { loader: 'js', format: 'esm' })).not.toThrow();
    expect(out.endsWith(`${runtime}\n`)).toBe(true);
    for (const e of EDITS) expect(out, e.name).not.toBe(real);
  });

  it('keeps every line of three.module.js on its own line number (profile frames stay symbolicated)', () => {
    const out = injectThreeCounters(real);
    const body = out.slice(0, out.length - runtime.length - 2);
    expect(nl(body)).toBe(nl(real));
    const inLines = real.split('\n');
    const outLines = body.split('\n');
    let hooked = 0;
    outLines.forEach((l, i) => {
      if (!l.includes('__tc')) { expect(l, `line ${i + 1}`).toBe(i === 0 ? THREE_COUNTERS_MARK + inLines[0] : inLines[i]); return; }
      hooked++;
      expect(EDITS.some((e) => inLines[i].includes(e.anchor)), `line ${i + 1} carries a hook but its original has no anchor`).toBe(true);
    });
    expect(hooked).toBeGreaterThanOrEqual(EDITS.length);
  });

  it('is a pure function of its input (same text twice)', () => {
    expect(injectThreeCounters(real)).toBe(injectThreeCounters(real));
  });
});

describe('failing loudly', () => {
  const fixture = anchorFixture();

  it('the anchor-line fixture transforms', () => {
    expect(() => injectThreeCounters(fixture)).not.toThrow();
  });

  for (const e of EDITS) {
    it(`a missing anchor throws and names it: ${e.name}`, () => {
      const without = fixture.split('\n').filter((l) => !l.includes(e.anchor)).join('\n');
      expect(without).not.toBe(fixture);
      expect(() => injectThreeCounters(without)).toThrowError(new RegExp(`${e.name}: want ${e.count} occurrence\\(s\\), found 0`));
    });
    it(`an extra occurrence throws: ${e.name}`, () => {
      const dup = `${fixture}${e.anchor}\n`;
      expect(() => injectThreeCounters(dup)).toThrowError(new RegExp(`${e.name}: want ${e.count} occurrence\\(s\\), found ${e.count + 1}`));
    });
  }

  it('refuses a module that is already transformed', () => {
    expect(() => injectThreeCounters(injectThreeCounters(fixture))).toThrowError(/already transformed/);
  });

  it('reports every missing anchor at once, not just the first', () => {
    const none = 'export const x = 1;\n';
    let msg = '';
    try { injectThreeCounters(none); } catch (e) { msg = (e as Error).message; }
    for (const e of EDITS) expect(msg, e.name).toContain(`${e.name}: want`);
  });
});

describe('the plugin is a no-op without the env var', () => {
  it('is null unless ACJS_THREE_COUNTERS is exactly 1', () => {
    expect(threeCountersPlugin({})).toBeNull();
    expect(threeCountersPlugin({ [THREE_COUNTERS_ENV]: '' })).toBeNull();
    expect(threeCountersPlugin({ [THREE_COUNTERS_ENV]: '0' })).toBeNull();
    expect(threeCountersPlugin({ [THREE_COUNTERS_ENV]: 'true' })).toBeNull();
    expect(threeCountersPlugin({ [THREE_COUNTERS_ENV]: '1' })).not.toBeNull();
  });

  it('transforms only three.module.js (any path spelling, with a query), and only in a build', () => {
    const p = threeCountersPlugin({ [THREE_COUNTERS_ENV]: '1' })!;
    expect(p.apply).toBe('build');
    expect(p.enforce).toBe('pre');
    const t = p.transform as (code: string, id: string) => { code: string; map: null } | null;
    const ctx = {};
    const run = (id: string): { code: string; map: null } | null => t.call(ctx, injectableFixture(), id);
    expect(run('/x/node_modules/three/build/three.core.js')).toBeNull();
    expect(run('/x/node_modules/three/build/three.cjs')).toBeNull();
    expect(run('/x/src/three.module.js')).toBeNull();
    expect(run('/x/node_modules/three/build/three.module.js')!.code).toContain('__tcDraw');
    expect(run('C:\\x\\node_modules\\three\\build\\three.module.js')!.code).toContain('__tcDraw');
    expect(run('/x/node_modules/three/build/three.module.js?v=abc')!.code).toContain('__tcDraw');
    expect(THREE_MODULE_ID_RE.test('/x/node_modules/three/build/three.module.js.map')).toBe(false);
  });

  it('throws at buildEnd when three.module.js was never seen, and not when it was', () => {
    const never = threeCountersPlugin({ [THREE_COUNTERS_ENV]: '1' })!;
    expect(() => (never.buildEnd as () => void).call({})).toThrowError(/never transformed/);
    const seen = threeCountersPlugin({ [THREE_COUNTERS_ENV]: '1' })!;
    (seen.transform as (c: string, id: string) => unknown).call({}, injectableFixture(), '/x/node_modules/three/build/three.module.js');
    expect(() => (seen.buildEnd as () => void).call({})).not.toThrow();
  });

  it('vite.config.ts adds the plugin to a build only under the env var', async () => {
    const names = async (): Promise<string[]> => {
      const cfg = await resolveConfig({ configFile: join(ROOT, 'vite.config.ts'), logLevel: 'silent' }, 'build', 'production');
      return cfg.plugins.map((p) => p.name);
    };
    const was = process.env[THREE_COUNTERS_ENV];
    try {
      delete process.env[THREE_COUNTERS_ENV];
      expect(await names()).not.toContain('acjs-three-counters');
      process.env[THREE_COUNTERS_ENV] = '1';
      expect(await names()).toContain('acjs-three-counters');
    } finally {
      if (was === undefined) delete process.env[THREE_COUNTERS_ENV]; else process.env[THREE_COUNTERS_ENV] = was;
    }
  }, 60_000);
});

function injectableFixture(): string { return anchorFixture(); }

// ---- the runtime on its own

const mesh = (o: Record<string, unknown> = {}): never => ({ ...o }) as never;
const mat = (o: Record<string, unknown> = {}): never => ({ id: 1, transparent: false, ...o }) as never;

describe('the runtime ring', () => {
  it('publishes window.__threeCounters on the first render or draw, and closes a frame at each animation frame', () => {
    const f = loadRuntime();
    expect(f.g.__threeCounters).toBeUndefined();
    f.rt.__tcRender();
    const tc = f.g.__threeCounters as { schema: number; ringSize: number; frameNo: number; snapshot(n?: number): Array<{ renders: number; draws: number }> };
    expect(tc.schema).toBe(1);
    expect(tc.ringSize).toBe(120);
    f.rt.__tcDraw(mesh() as never, null as never, mesh(), mat());
    expect(tc.frameNo).toBe(0);
    f.tick();
    expect(tc.frameNo).toBe(1);
    expect(tc.snapshot()).toHaveLength(1);
    expect(tc.snapshot()[0]).toMatchObject({ renders: 1, draws: 1 });
  });

  it('keeps the last 120 closed frames, oldest first, across the wrap', () => {
    const f = loadRuntime();
    f.rt.__tcRender();
    const tc = f.g.__threeCounters as { frameNo: number; snapshot(n?: number): Array<{ draws: number }> };
    // Frame k (1-based) records k draws.
    // 300 frames: the ring wraps its write position more than once (a modulus other than the ring size shows only after the first full lap).
    for (let k = 1; k <= 300; k++) {
      for (let i = 0; i < k; i++) f.rt.__tcDraw(mesh() as never, null as never, mesh(), mat());
      f.tick();
    }
    expect(tc.frameNo).toBe(300);
    const all = tc.snapshot();
    expect(all).toHaveLength(120);
    expect(all.map((x) => x.draws)).toEqual(Array.from({ length: 120 }, (_, i) => 181 + i));
    expect(tc.snapshot(3).map((x) => x.draws)).toEqual([298, 299, 300]);
    expect(tc.snapshot(0)).toEqual([]);
    expect(tc.snapshot(500)).toHaveLength(120);
  });

  it('reset() empties the ring and the frame counter', () => {
    const f = loadRuntime();
    f.rt.__tcRender();
    f.tick(); f.tick();
    const tc = f.g.__threeCounters as { frameNo: number; snapshot(): unknown[]; reset(): void };
    expect(tc.frameNo).toBe(2);
    tc.reset();
    expect(tc.frameNo).toBe(0);
    expect(tc.snapshot()).toEqual([]);
  });

  it('stamps each frame with the milliseconds since the previous boundary and counts distinct materials', () => {
    const f = loadRuntime();
    f.rt.__tcRender();
    f.clock.t = 16.5;
    f.rt.__tcDraw(mesh() as never, null as never, mesh(), mat({ id: 7 }));
    f.rt.__tcDraw(mesh() as never, null as never, mesh(), mat({ id: 7 }));
    f.rt.__tcDraw(mesh() as never, null as never, mesh(), mat({ id: 9 }));
    f.tick();
    const fr = (f.g.__threeCounters as { snapshot(): Array<{ ms: number; materials: number; draws: number }> }).snapshot()[0];
    expect(fr.ms).toBe(16.5);
    expect(fr.draws).toBe(3);
    expect(fr.materials).toBe(2);
    // The next frame starts from an empty set: one new material is one, not three.
    f.rt.__tcRender();
    f.rt.__tcDraw(mesh() as never, null as never, mesh(), mat({ id: 11 }));
    f.tick();
    expect((f.g.__threeCounters as { snapshot(n: number): Array<{ materials: number }> }).snapshot(1)[0].materials).toBe(1);
  });

  it('classifies draws: scene null = shadow, a bound render target = target, otherwise main; and counts mesh kinds', () => {
    const f = loadRuntime();
    f.rt.__tcRender();
    const d = (scene: unknown, rt: unknown, o: Record<string, unknown>, m: Record<string, unknown> = {}): void => { f.rt.__tcDraw(scene as never, rt as never, mesh(o), mat(m)); };
    d(null, null, {});
    d({}, {}, {});
    d({}, null, {});
    d({}, null, { isBatchedMesh: true });
    d({}, null, { isInstancedMesh: true });
    d({}, null, { isSkinnedMesh: true });
    d({}, null, {}, { transparent: true });
    f.tick();
    expect((f.g.__threeCounters as { snapshot(): unknown[] }).snapshot()[0]).toMatchObject({
      draws: 7, drawsShadow: 1, drawsTarget: 1, drawsMain: 5, batched: 1, instanced: 1, skinned: 1, transparent: 1,
    });
  });
});

// ---- the counters on real three.js, through the transformed module

const FLOAT = 0x1406, VEC3 = 0x8b51, MAT3 = 0x8b5b, MAT4 = 0x8b5c;
/** The active uniforms the fake program reports: the per-object ones three sets by name, plus two material uniforms and the light ones. */
const UNIFORMS: Array<[string, number, number]> = [
  ['modelViewMatrix', MAT4, 1], ['projectionMatrix', MAT4, 1], ['viewMatrix', MAT4, 1], ['normalMatrix', MAT3, 1], ['modelMatrix', MAT4, 1],
  ['cameraPosition', VEC3, 1], ['opacity', FLOAT, 1], ['diffuse', VEC3, 1], ['ambientLightColor', VEC3, 1], ['lightProbe[0]', VEC3, 9],
];

/** The stub context with an active-uniform table (the stub itself reports none, which would leave three's upload path empty). */
function gl9(raw: WebGL2RenderingContext): WebGL2RenderingContext {
  return new Proxy(raw, {
    get(t, p) {
      if (p === 'getProgramParameter') return (prog: unknown, pname: number) => (pname === (t as unknown as Record<string, number>).ACTIVE_UNIFORMS ? UNIFORMS.length : t.getProgramParameter(prog as never, pname));
      if (p === 'getActiveUniform') return (_prog: unknown, i: number) => ({ name: UNIFORMS[i][0], type: UNIFORMS[i][1], size: UNIFORMS[i][2] });
      if (p === 'getUniformLocation') return (_prog: unknown, name: string) => ({ name });
      return (t as unknown as Record<string | symbol, unknown>)[p];
    },
  });
}

type Frame = Record<string, number> & { why: Record<string, number>; trig: Record<string, number>; refreshBy: Record<string, number>; psetBy: Record<string, number> };

describe('the counters on a real THREE.WebGLRenderer (transformed three.module.js, stub context)', () => {
  let dir = '';
  let T: typeof import('three');
  const queue: Array<() => void> = [];
  const hadRaf = Object.prototype.hasOwnProperty.call(globalThis, 'requestAnimationFrame');
  const prevRaf = (globalThis as Record<string, unknown>).requestAnimationFrame;

  beforeAll(async () => {
    (globalThis as Record<string, unknown>).requestAnimationFrame = (fn: () => void) => { queue.push(fn); return queue.length; };
    dir = mkdtempSync(join(tmpdir(), 'three-counters-test-'));
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
    copyFileSync(join(THREE_DIR, 'three.core.js'), join(dir, 'three.core.js'));
    writeFileSync(join(dir, 'three.module.js'), injectThreeCounters(real));
    T = (await import(/* @vite-ignore */ pathToFileURL(join(dir, 'three.module.js')).href)) as typeof import('three');
  }, 60_000);

  afterAll(() => {
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    if (hadRaf) (globalThis as Record<string, unknown>).requestAnimationFrame = prevRaf; else delete (globalThis as Record<string, unknown>).requestAnimationFrame;
    delete (globalThis as Record<string, unknown>).__threeCounters;
  });

  const close = (): void => { const f = queue.shift(); if (!f) throw new Error('no frame callback queued'); f(); };
  const counters = (): { snapshot(n?: number): Frame[]; frameNo: number } => (globalThis as unknown as { __threeCounters: { snapshot(n?: number): Frame[]; frameNo: number } }).__threeCounters;

  function rig(opts: { lit?: boolean } = {}): { renderer: import('three').WebGLRenderer; scene: import('three').Scene; camera: import('three').PerspectiveCamera; meshes: Record<string, import('three').Mesh> } {
    const stub = createStubGl(64, 64);
    const renderer = new T.WebGLRenderer({ canvas: stub.canvas, context: gl9(stub.gl), stencil: true });
    renderer.setSize(64, 64, false);
    const scene = new T.Scene();
    const camera = new T.PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.set(0, 0, 5);
    camera.updateMatrixWorld();
    const geo = new T.BufferGeometry();
    geo.setAttribute('position', new T.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    const shared = new T.MeshBasicMaterial({ color: 0xff0000 });
    const other = new T.MeshBasicMaterial({ color: 0x00ff00 });
    const glass = new T.MeshBasicMaterial({ color: 0x0000ff, transparent: true, side: T.DoubleSide });
    const meshes = {
      a: new T.Mesh(geo, shared), b: new T.Mesh(geo, shared), c: new T.Mesh(geo, other), glass: new T.Mesh(geo, glass),
    } as Record<string, import('three').Mesh>;
    for (const m of Object.values(meshes)) { m.frustumCulled = false; scene.add(m); }
    if (opts.lit) {
      scene.add(new T.AmbientLight(0xffffff, 1));
      const lambert = new T.Mesh(geo, new T.MeshLambertMaterial({ color: 0xffffff }));
      lambert.frustumCulled = false;
      scene.add(lambert);
      meshes.lambert = lambert;
    }
    return { renderer, scene, camera, meshes };
  }

  /** Render `warm` frames, close them, then render one more and answer that frame's record. */
  function steady(r: ReturnType<typeof rig>, warm = 2): Frame {
    for (let i = 0; i < warm; i++) { r.renderer.render(r.scene, r.camera); close(); }
    r.renderer.render(r.scene, r.camera);
    close();
    const snap = counters().snapshot(1);
    return snap[0];
  }

  it('counts draws, set-program calls and the two-pass transparent draw of a steady frame', () => {
    const f = steady(rig());
    expect(f.renders).toBe(1);
    // a, b, c, and the double-sided transparent mesh drawn twice (back then front).
    expect(f.draws).toBe(5);
    expect(f.drawsMain).toBe(5);
    expect(f.drawsShadow).toBe(0);
    expect(f.drawsTarget).toBe(0);
    expect(f.twoPass).toBe(1);
    expect(f.transparent).toBe(2);
    expect(f.setProgram).toBe(5);
    expect(f.materials).toBe(3);
  });

  it('attributes the needsProgramChange of the two-pass draws to material.version, and nothing else changes program', () => {
    const f = steady(rig());
    // renderObject sets side and needsUpdate = true before each of its two draws, so the version moves twice per frame.
    expect(f.needsProgramChange).toBe(2);
    expect(f.why).toEqual({ materialVersion: 2 });
    // Each of those goes through getProgram, and each finds its program already current.
    expect(f.getProgram).toBe(2);
    expect(f.getProgramAcquire).toBe(0);
  });

  it('counts the per-object uniform sets once per draw, by name', () => {
    const f = steady(rig());
    expect(f.psetBy.modelViewMatrix).toBe(f.draws);
    expect(f.psetBy.normalMatrix).toBe(f.draws);
    expect(f.psetBy.modelMatrix).toBe(f.draws);
    expect(f.psetObject).toBeGreaterThanOrEqual(3 * f.draws);
    expect(f.psetHit).toBe(f.psetObject + f.psetMaterial);
    expect(f.pset).toBeGreaterThanOrEqual(f.psetHit);
  });

  it('keeps the refresh flags consistent with each other and with the uploads', () => {
    const f = steady(rig());
    expect(f.refreshProgram).toBeGreaterThanOrEqual(1);
    expect(f.refreshMaterial).toBeGreaterThanOrEqual(f.refreshProgram);
    expect(f.trig.program).toBe(f.refreshProgram);
    expect(f.refreshBy.program + f.refreshBy.camera + f.refreshBy.materialId + f.refreshBy.probeGrid).toBe(f.refreshMaterial);
    expect(f.refreshMaterialOnly).toBe(f.refreshMaterial - f.refreshProgram);
    // One upload per refreshMaterial, over the two material uniforms of a MeshBasicMaterial (diffuse, opacity); none from a ShaderMaterial flag.
    expect(f.uploadCalls).toBe(f.refreshMaterial);
    expect(f.uploadCallsFlagged).toBe(0);
    expect(f.seq).toBe(2 * f.uploadCalls);
    expect(f.uploaded).toBe(f.seq);
    expect(f.uploadedLights).toBe(0);
  });

  it('counts the light uniforms a lit material uploads, and the mark calls that decide them', () => {
    const f = steady(rig({ lit: true }));
    expect(f.draws).toBe(6);
    expect(f.markTrue + f.markFalse).toBeGreaterThanOrEqual(1);
    // A lambert material is the only one whose uniforms hold the light entries; ambientLightColor and lightProbe are both in the fake program.
    expect(f.uploadedLights).toBe(2);
    // lightProbe[0] is a pure array (size 9), which three never caches; ambientLightColor is a single vec3.
    expect(f.uploadedArrays).toBe(1);
    expect(f.markTrue).toBe(1);
    expect(f.refreshLights).toBeGreaterThanOrEqual(1);
  });

  it('counts a draw made while a render target is bound as a target draw, not a main one', () => {
    const r = rig();
    const rt = new T.WebGLRenderTarget(16, 16);
    r.renderer.setRenderTarget(rt);
    r.renderer.render(r.scene, r.camera);
    r.renderer.setRenderTarget(null);
    close();
    const f = counters().snapshot(1)[0];
    expect(f.drawsTarget).toBe(5);
    expect(f.drawsMain).toBe(0);
  });

  it('counts the draws three\'s own shadow map makes as shadow draws', () => {
    const r = rig();
    r.renderer.shadowMap.enabled = true;
    const sun = new T.DirectionalLight(0xffffff, 1);
    sun.castShadow = true;
    sun.position.set(1, 2, 3);
    r.scene.add(sun, sun.target);
    r.meshes.a.castShadow = true;
    r.meshes.c.castShadow = true;
    r.renderer.render(r.scene, r.camera);
    close();
    const f = counters().snapshot(1)[0];
    expect(f.drawsShadow).toBe(2);
    expect(f.drawsMain).toBe(5);
    expect(f.draws).toBe(f.drawsShadow + f.drawsMain + f.drawsTarget);
  });

  it('does not change what three draws (the same scene on the untouched three.module.js makes the same GL draw count)', async () => {
    const orig = (await import('three')) as typeof import('three');
    const draws = (TT: typeof import('three')): number => {
      const stub = createStubGl(64, 64);
      const renderer = new TT.WebGLRenderer({ canvas: stub.canvas, context: gl9(stub.gl), stencil: true });
      const scene = new TT.Scene();
      const camera = new TT.PerspectiveCamera(60, 1, 0.1, 100);
      camera.position.set(0, 0, 5);
      camera.updateMatrixWorld();
      const geo = new TT.BufferGeometry();
      geo.setAttribute('position', new TT.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
      for (let i = 0; i < 4; i++) { const m = new TT.Mesh(geo, new TT.MeshBasicMaterial({ transparent: i === 3, side: i === 3 ? TT.DoubleSide : TT.FrontSide })); m.frustumCulled = false; scene.add(m); }
      renderer.render(scene, camera);
      stub.reset();
      renderer.render(scene, camera);
      return stub.log.draws;
    };
    expect(draws(T)).toBe(draws(orig));
    expect(draws(T)).toBe(5);
  });
});
