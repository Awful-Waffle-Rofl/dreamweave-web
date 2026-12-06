/**
 * tools/lib/three-texonly.ts + three-anchors.ts: the build-time patch of three.module.js (texture-only uniform refresh, behind renderer.textureOnlySwitch)
 * and the anchor engine it shares with the counters build. This file covers the TRANSFORM and its wiring (anchors against the installed three, drift,
 * composition with the counters, the Vite plugin, the dev pre-bundle); the patch's decision logic is in tests/verify-three-texonly-logic.ts and its
 * behaviour on a real WebGL2 context in tools/three-texonly-equivalence.ts.
 *
 * The anchors are checked against the REAL installed three.module.js, and the drift cases use a fixture made of that file's own anchor lines (verbatim),
 * never hand-typed three source.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild, transformSync } from 'esbuild';
import { createServer, resolveConfig } from 'vite';
import { EDITS as COUNTER_EDITS, THREE_COUNTERS_MARK, injectThreeCounters, threeCountersRuntime } from '../tools/lib/three-counters.ts';
import { THREE_MODULE_ID_RE, THREE_MODULE_PATH_RE, applyAnchoredEdits, occurrences } from '../tools/lib/three-anchors.ts';
import {
  EDITS, THREE_TEXONLY_MARK, injectThreeTexOnly, threeTexOnlyEsbuildPlugin, threeTexOnlyPlugin, threeTexOnlyRuntime, threeTexOnlyVersion,
} from '../tools/lib/three-texonly.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const real = readFileSync(join(ROOT, 'node_modules', 'three', 'build', 'three.module.js'), 'utf8');
const runtime = threeTexOnlyRuntime();
const nl = (s: string): number => s.split('\n').length - 1;
const UPLOAD = 'WebGLUniforms.upload( _gl, getUniformList( materialProperties ), m_uniforms, textures );';

/** A module made of the real file's anchor lines only (each verbatim), in file order. */
function anchorFixture(edits = EDITS): string {
  return real.split('\n').filter((l) => edits.some((e) => l.includes(e.anchor))).join('\n') + '\n';
}

describe('anchors against the installed three.module.js', () => {
  it('every edit finds its anchor the expected number of times', () => {
    for (const e of EDITS) expect(occurrences(real, e.anchor).length, e.name).toBe(e.count);
  });

  it('the transformed module is valid ES module syntax, starts with the mark and ends with the runtime', () => {
    const out = injectThreeTexOnly(real);
    expect(out.startsWith(THREE_TEXONLY_MARK)).toBe(true);
    expect(() => transformSync(out, { loader: 'js', format: 'esm' })).not.toThrow();
    expect(out.endsWith(`${runtime}\n`)).toBe(true);
    expect(out).not.toBe(real);
  });

  it('keeps every line of three.module.js on its own line number (profile frames stay symbolicated)', () => {
    const out = injectThreeTexOnly(real);
    const body = out.slice(0, out.length - runtime.length - 2);
    expect(nl(body)).toBe(nl(real));
    const inLines = real.split('\n');
    const outLines = body.split('\n');
    let hooked = 0;
    outLines.forEach((l, i) => {
      if (!l.includes('__to')) { expect(l, `line ${i + 1}`).toBe(i === 0 ? THREE_TEXONLY_MARK + inLines[0] : inLines[i]); return; }
      hooked++;
      expect(EDITS.some((e) => inLines[i].includes(e.anchor)), `line ${i + 1} carries a hook but its original has no anchor`).toBe(true);
      // The original text of the line survives inside the hooked one (a hook is added, three's own statement is never rewritten).
      expect(l, `line ${i + 1}`).toContain(inLines[i].trim().replace(/\s*\/\/.*$/, ''));
    });
    // state, three invalidations, the decision, and the first upload site's two verify hooks on one line.
    expect(hooked).toBe(1 + 3 + 1 + 1);
  });

  it('is a pure function of its input (same text twice)', () => {
    expect(injectThreeTexOnly(real)).toBe(injectThreeTexOnly(real));
  });

  it('the runtime defines every function the hooks call, and nothing three already has', () => {
    const called = new Set([...injectThreeTexOnly(real).matchAll(/\b(__to[A-Z]\w*)\(/g)].map((m) => m[1]));
    const defined = new Set([...runtime.matchAll(/^function (__to\w+)/gm)].map((m) => m[1]));
    for (const c of called) expect(defined.has(c), c).toBe(true);
    for (const d of defined) expect(real.includes(d), `three.module.js already uses ${d}`).toBe(false);
  });
});

describe('failing loudly', () => {
  const fixture = anchorFixture();

  it('the anchor-line fixture transforms', () => {
    expect(() => injectThreeTexOnly(fixture)).not.toThrow();
  });

  for (const e of EDITS) {
    it(`a missing anchor throws and names it: ${e.name}`, () => {
      const without = fixture.split('\n').filter((l) => !l.includes(e.anchor)).join('\n');
      expect(without).not.toBe(fixture);
      expect(() => injectThreeTexOnly(without)).toThrowError(new RegExp(`three-texonly: .*\\n(?:.*\\n)*\\s*${e.name}: want ${e.count} occurrence\\(s\\), found 0`));
    });
    it(`an extra occurrence throws: ${e.name}`, () => {
      expect(() => injectThreeTexOnly(`${fixture}${e.anchor}\n`)).toThrowError(new RegExp(`${e.name}: want ${e.count} occurrence\\(s\\), found ${e.count + 1}`));
    });
  }

  it('the drift message says where to fix it, and every missing anchor is reported at once', () => {
    let msg = '';
    try { injectThreeTexOnly('export const x = 1;\n'); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain('update EDITS in tools/lib/three-texonly.ts');
    for (const e of EDITS) expect(msg, e.name).toContain(`${e.name}: want`);
  });

  it('refuses a module that is already transformed', () => {
    expect(() => injectThreeTexOnly(injectThreeTexOnly(fixture))).toThrowError(/three-texonly: the module is already transformed/);
  });

  it('the shared engine refuses two anchors that overlap, in either tool', () => {
    const t = { tool: 't', editsFile: 'f', mark: '/*m*/' };
    const edits = [
      { name: 'a', anchor: 'abcd', count: 1, to: () => 'X' },
      { name: 'b', anchor: 'cdef', count: 1, to: () => 'Y' },
    ];
    expect(() => applyAnchoredEdits(t, 'abcdef', edits, '')).toThrowError(/two anchors overlap/);
  });

  it('three-counters still reports drift in its own words (the engine moved, the message did not)', () => {
    expect(() => injectThreeCounters('export const x = 1;\n')).toThrowError(/^three-counters: \d+ anchor\(s\) do not match this three build \(an upgrade moved them; update EDITS in tools\/lib\/three-counters.ts\):/);
    expect(() => injectThreeCounters(injectThreeCounters(anchorFixture(COUNTER_EDITS)))).toThrowError(/three-counters: the module is already transformed/);
  });
});

describe('composition with the counters build', () => {
  const both = injectThreeCounters(injectThreeTexOnly(real));

  it('injectThreeCounters(injectThreeTexOnly(src)) works: both marks, both runtimes, valid syntax', () => {
    expect(both.startsWith(THREE_COUNTERS_MARK + THREE_TEXONLY_MARK)).toBe(true);
    expect(both.endsWith(`${threeCountersRuntime()}\n`)).toBe(true);
    expect(both).toContain(`\n${runtime}\n`);
    expect(() => transformSync(both, { loader: 'js', format: 'esm' })).not.toThrow();
  });

  it('the counters still find every one of their anchors exactly as often as against the plain three (and are not fooled by this runtime)', () => {
    const plain = injectThreeTexOnly(real);
    for (const e of COUNTER_EDITS) {
      expect(occurrences(plain, e.anchor).length, `${e.name} in the texonly output`).toBe(e.count);
      expect(occurrences(real, e.anchor).length, `${e.name} in the real file`).toBe(e.count);
    }
    // The upload text the counters wrap occurs exactly twice: this transform keeps it verbatim and never repeats it.
    expect(occurrences(plain, UPLOAD).length).toBe(2);
  });

  it('is the same module whichever way the counters are removed again: the texonly hooks sit where they did', () => {
    const lines = both.split('\n').slice(0, nl(real) + 1);
    const hooked = lines.filter((l) => l.includes('__toTry(') || l.includes('__toInit(') || l.includes('__toPre('));
    expect(hooked.length).toBe(3);
    // The counters' own 'final' hook still sits right before three's `if ( refreshMaterial ) {`, after this patch's decision line.
    const iTry = lines.findIndex((l) => l.includes('__toTry('));
    const iFinal = lines.findIndex((l) => l.includes('__tcFinal('));
    expect(iFinal).toBeGreaterThan(iTry);
  });

  it('applied the other way round it throws naming the upload anchor (the counters own it; this transform must run first)', () => {
    expect(() => injectThreeTexOnly(injectThreeCounters(real))).toThrowError(/verify: want 2 occurrence\(s\), found 0/);
  });
});

describe('the Vite plugin', () => {
  it('is always present, runs before the counters, and only in a build', () => {
    const p = threeTexOnlyPlugin();
    expect(p.name).toBe('acjs-three-texonly');
    expect(p.apply).toBe('build');
    expect(p.enforce).toBe('pre');
  });

  it('transforms only three.module.js (any path spelling, with a query)', () => {
    const p = threeTexOnlyPlugin();
    const t = p.transform as (code: string, id: string) => { code: string; map: null } | null;
    const fx = anchorFixture();
    const run = (id: string): { code: string; map: null } | null => t.call({}, fx, id);
    expect(run('/x/node_modules/three/build/three.core.js')).toBeNull();
    expect(run('/x/node_modules/three/build/three.cjs')).toBeNull();
    expect(run('/x/src/three.module.js')).toBeNull();
    expect(run('/x/node_modules/three/build/three.module.js')!.code).toContain('__toInit');
    expect(run('C:\\x\\node_modules\\three\\build\\three.module.js')!.code).toContain('__toInit');
    expect(run('/x/node_modules/three/build/three.module.js?v=abc')!.code).toContain('__toInit');
    expect(THREE_MODULE_ID_RE.test('/x/node_modules/three/build/three.module.js.map')).toBe(false);
    expect(THREE_MODULE_PATH_RE.test('/x/node_modules/three/build/three.module.js')).toBe(true);
    expect(THREE_MODULE_PATH_RE.test('/x/node_modules/three/build/three.module.js?v=1')).toBe(false);
  });

  it('throws at buildEnd when three.module.js was never seen, and not when it was', () => {
    const never = threeTexOnlyPlugin();
    expect(() => (never.buildEnd as () => void).call({})).toThrowError(/never transformed/);
    const seen = threeTexOnlyPlugin();
    (seen.transform as (c: string, id: string) => unknown).call({}, anchorFixture(), '/x/node_modules/three/build/three.module.js');
    expect(() => (seen.buildEnd as () => void).call({})).not.toThrow();
  });

  it('vite.config.ts puts it in every build (counters flag on or off) ahead of the counters', async () => {
    const names = async (): Promise<string[]> => (await resolveConfig({ configFile: join(ROOT, 'vite.config.ts'), logLevel: 'silent' }, 'build', 'production')).plugins.map((p) => p.name);
    const was = process.env.ACJS_THREE_COUNTERS;
    try {
      delete process.env.ACJS_THREE_COUNTERS;
      expect(await names()).toContain('acjs-three-texonly');
      process.env.ACJS_THREE_COUNTERS = '1';
      const n = await names();
      expect(n).toContain('acjs-three-texonly');
      expect(n.indexOf('acjs-three-texonly')).toBeLessThan(n.indexOf('acjs-three-counters'));
    } finally {
      if (was === undefined) delete process.env.ACJS_THREE_COUNTERS; else process.env.ACJS_THREE_COUNTERS = was;
    }
  }, 60_000);
});

describe('the dev server pre-bundle', () => {
  const scratch: string[] = [];
  afterAll(() => { for (const d of scratch) if (existsSync(d)) rmSync(d, { recursive: true, force: true }); });

  it('the esbuild plugin transforms three.module.js on load, names the transform version, and ignores every other file', async () => {
    const p = threeTexOnlyEsbuildPlugin();
    expect(p.name).toBe(`acjs-three-texonly-${threeTexOnlyVersion()}`);
    expect(threeTexOnlyVersion()).toMatch(/^[0-9a-f]{12}$/);
    let seen: { filter: RegExp; cb: (a: { path: string }) => unknown } | null = null;
    p.setup({ onLoad: (o: { filter: RegExp }, cb: (a: { path: string }) => unknown) => { seen = { filter: o.filter, cb }; } } as never);
    expect(seen).not.toBeNull();
    const s = seen as unknown as { filter: RegExp; cb: (a: { path: string }) => { contents: string; loader: string } };
    const file = join(ROOT, 'node_modules', 'three', 'build', 'three.module.js');
    expect(s.filter.test(file)).toBe(true);
    expect(s.filter.test(file.replace('three.module.js', 'three.core.js'))).toBe(false);
    const out = s.cb({ path: file });
    expect(out.loader).toBe('js');
    expect(out.contents).toBe(injectThreeTexOnly(real));
  });

  it('the version moves with the edit list and with the runtime (it keys Vite\'s pre-bundle cache)', () => {
    const v0 = threeTexOnlyVersion();
    expect(v0).toBe(threeTexOnlyVersion());
    // A different runtime text must give a different digest: recompute it the way threeTexOnlyVersion does.
    const h = (rt: string): string => { const x = createHash('sha1'); x.update(rt); for (const e of EDITS) x.update(`${e.name}\0${e.anchor}\0${e.count}\0${e.to(0)}\0${e.to(1)}\0`); return x.digest('hex').slice(0, 12); };
    expect(h(runtime)).toBe(v0);
    expect(h(`${runtime}\n// changed`)).not.toBe(v0);
  });

  it('esbuild bundling `three` with the plugin (what the pre-bundle does) carries the patch', async () => {
    const dir = mkdtempSync(join(ROOT, '.scratch-texonly-bundle-'));
    scratch.push(dir);
    writeFileSync(join(dir, 'entry.js'), "import { WebGLRenderer } from 'three';\nglobalThis.__R = WebGLRenderer;\n");
    const r = await esbuild({ entryPoints: [join(dir, 'entry.js')], bundle: true, write: false, format: 'esm', logLevel: 'silent', plugins: [threeTexOnlyEsbuildPlugin()] });
    const text = r.outputFiles[0].text;
    expect(text).toContain('__toTry');
    expect(text).toContain('textureOnlySwitch');
  }, 120_000);

  it('Vite\'s own dependency optimizer applies it: the pre-bundled three in the dev cache carries the patch', async () => {
    const dir = mkdtempSync(join(ROOT, '.scratch-texonly-dev-'));
    scratch.push(dir);
    mkdirSync(join(dir, 'root'));
    writeFileSync(join(dir, 'root', 'index.html'), '<!doctype html><html><body><script type="module" src="/main.js"></script></body></html>\n');
    writeFileSync(join(dir, 'root', 'main.js'), "import * as T from 'three';\nwindow.T = T;\n");
    // The plugin list comes from the REAL vite.config.ts, so removing it there fails this test.
    const cfg = await resolveConfig({ configFile: join(ROOT, 'vite.config.ts'), logLevel: 'silent' }, 'serve', 'development');
    const server = await createServer({
      configFile: false, root: join(dir, 'root'), cacheDir: join(dir, 'cache'), logLevel: 'silent', server: { middlewareMode: true, ws: false, watch: null },
      optimizeDeps: { include: ['three'], noDiscovery: true, esbuildOptions: cfg.optimizeDeps.esbuildOptions },
    });
    try {
      await server.environments.client.depsOptimizer?.scanProcessing;
      await server.pluginContainer.buildStart({});
      // Wait for the first optimization run to finish.
      for (let i = 0; i < 600 && !existsSync(join(dir, 'cache', 'deps', '_metadata.json')); i++) await new Promise((r) => setTimeout(r, 100));
      const file = join(dir, 'cache', 'deps', 'three.js');
      expect(existsSync(file), 'the optimizer wrote deps/three.js').toBe(true);
      const text = readFileSync(file, 'utf8');
      expect(text).toContain('__toTry');
      expect(text).toContain('textureOnlySwitch');
    } finally {
      await server.close();
    }
  }, 180_000);
});
