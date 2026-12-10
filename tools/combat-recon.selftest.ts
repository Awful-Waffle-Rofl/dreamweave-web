/**
 * Self-test for tools/combat-recon.ts.
 *  - every injected page script parses (they are template strings, invisible to tsc);
 *  - the draw census and the matrix census run on a fake page (plain-object renderer, gl, scene) and leave EVERY wrapper behind them removed, after a normal run and after one that fails mid-census
 *    (requestAnimationFrame throws): own property names of the renderer, sceneManager, framePhases, gl and shadowMap, and the identity of Object3D.prototype.updateMatrixWorld, are compared before and after;
 *  - the matrix census flags that it defeats HiddenSubtreeMatrixSkip and counts the visits under hidden roots;
 *  - judgeProbes refuses a fight with too few engaged creatures.
 * The fake is hand-built (not a real toolchain output), so it proves the wrapper bookkeeping only, never the numbers the censuses report.
 * Usage: npx tsx tools/combat-recon.selftest.ts   (exit 1 on a failed check)
 */
import { Script, createContext } from 'node:vm';
import { pageScripts, judgeProbes } from './combat-recon.ts';

setTimeout(() => { console.error('selftest watchdog: still running after 60 s'); process.exit(1); }, 60_000).unref();
let fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => { if (!ok) { fail++; console.error(`FAIL ${name} ${detail}`); } else console.log(`ok   ${name} ${detail}`); };

const scripts = pageScripts();
check('at least 5 page scripts', Object.keys(scripts).length >= 5, String(Object.keys(scripts).length));
for (const [name, src] of Object.entries(scripts)) {
  try { new Script(src, { filename: `page-${name}.js` }); check(`${name} parses`, true, `(${src.length} chars)`); }
  catch (e) { check(`${name} parses`, false, (e as Error).message); }
}

// ---- the fake page ----
class Obj3 {
  name = ''; type = 'Object3D'; visible = true; parent: Obj3 | null = null; children: Obj3[] = []; userData: Record<string, unknown> = {};
  matrixAutoUpdate = true; matrixWorldAutoUpdate = true; matrixWorldNeedsUpdate = false; matrixWorld = { elements: new Array<number>(16).fill(0) };
  isMesh = false;
  add(c: Obj3): this { c.parent = this; this.children.push(c); return this; }
  traverse(f: (o: Obj3) => void): void { f(this); for (const c of this.children) c.traverse(f); }
  updateMatrixWorld(force?: boolean): void { this.matrixWorld.elements[0] += 1; for (const c of this.children) c.updateMatrixWorld(force); }
}
class Scn extends Obj3 { type = 'Scene'; }

function mkPage(opts: { rafThrowsAt?: number } = {}) {
  const scene = new Scn(); scene.name = 'scene';
  const mkRoot = (name: string, visible: boolean, kids: number): Obj3 => { const r = new Obj3(); r.name = name; r.visible = visible; for (let i = 0; i < kids; i++) { const m = new Obj3(); m.name = `${name}-m${i}`; m.isMesh = true; r.add(m); } scene.add(r); return r; };
  const vis = mkRoot('vis', true, 2); mkRoot('hid', false, 5);
  const glFns: Record<string, (...a: unknown[]) => unknown> = {};
  for (const n of ['useProgram', 'bindTexture', 'drawElements', 'uniform1f', 'bufferData']) glFns[n] = () => undefined;
  const gl = { ...glFns };
  const shadowMap = { enabled: true, render(_l: unknown) { /* shadow pass */ } };
  class Rdr {
    shadowMap = shadowMap; properties = { get: () => ({ currentProgram: { id: 1, name: 'p' } }) };
    getContext() { return gl; } getRenderTarget() { return null; }
    renderBufferDirect(..._a: unknown[]) { gl.drawElements(); }
    render(sc: Obj3) { shadowMap.render([1]); sc.traverse((o) => { if (o.isMesh && o.visible && o.parent === vis) this.renderBufferDirect(null, sc, { index: { count: 3 }, attributes: { position: { count: 3 } }, drawRange: { count: Infinity } }, { blending: 1, transparent: false, alphaTest: 0, depthWrite: true, side: 0, name: 'm', type: 'T', opacity: 1 }, o, null); }); }
  }
  const renderer = new Rdr();
  const sm = { renderer, scene, render() { scene.updateMatrixWorld(); renderer.render(scene); } };
  const fp = { begin() { /* frame begin */ } };
  const win: Record<string, unknown> = { __ac: { sceneManager: sm, framePhases: fp }, crossOriginIsolated: false };
  const rafs: Array<() => void> = []; let rafCalls = 0; let clock = 0;
  const ctx = createContext({
    window: win, performance: { now: () => (clock += 0.1) },
    requestAnimationFrame: (f: () => void) => { rafCalls++; if (opts.rafThrowsAt !== undefined && rafCalls >= opts.rafThrowsAt) throw new Error('raf failure (test)'); rafs.push(f); return rafCalls; },
    Object, Math, Float64Array, WeakMap, Map, Number, Array, Error, Promise, String, JSON,
  });
  const snapshot = () => JSON.stringify({
    renderer: Object.getOwnPropertyNames(renderer).sort(), sm: Object.getOwnPropertyNames(sm).sort(), fp: Object.getOwnPropertyNames(fp).sort(),
    gl: Object.getOwnPropertyNames(gl).sort(), shadowMap: Object.getOwnPropertyNames(shadowMap).sort(), sceneOwn: Object.getOwnPropertyNames(scene).sort(),
  });
  const rendererFns = () => [renderer.render, renderer.renderBufferDirect, sm.render, fp.begin, shadowMap.render, gl.drawElements, Obj3.prototype.updateMatrixWorld];
  /** Run one page script (an async IIFE) to completion, pumping frames the way the page's rAF loop would: sm.render, framePhases.begin, then the queued rAF callbacks. */
  async function drive(src: string): Promise<{ value?: any; error?: string }> {
    let done = false; let value: any; let error: string | undefined;
    (new Script(src).runInContext(ctx) as Promise<unknown>).then((v) => { value = v; done = true; }, (e: Error) => { error = e.message; done = true; });
    for (let g = 0; g < 400 && !done; g++) {
      sm.render(); fp.begin();
      for (const f of rafs.splice(0)) f();
      await new Promise((r) => setImmediate(r));
    }
    if (!done) error = 'script never finished';
    return { value, error };
  }
  return { drive, snapshot, rendererFns };
}

async function restoreCase(label: string, which: 'draw' | 'matrix', rafThrowsAt?: number): Promise<any> {
  const p = mkPage({ rafThrowsAt });
  const before = p.snapshot(); const fnsBefore = p.rendererFns();
  const r = await p.drive(which === 'draw' ? scripts.draw : scripts.matrix);
  const same = p.rendererFns().every((f, i) => f === fnsBefore[i]);
  check(`${label}: own property names unchanged`, p.snapshot() === before, p.snapshot() === before ? '' : `before ${before} after ${p.snapshot()}`);
  check(`${label}: every method is the original function`, same);
  return r;
}

async function main(): Promise<void> {
  const d = await restoreCase('draw census, normal run', 'draw');
  check('draw census returned frames and no error', !d.error && Array.isArray(d.value?.frames) && d.value.frames.length >= 3, d.error ?? `frames ${d.value?.frames?.length}`);
  check('draw census saw the visible root\'s draws and not the hidden root\'s', d.value?.frames?.[0]?.draws?.length === 2, `draws ${d.value?.frames?.[0]?.draws?.length}`);
  const dx = await restoreCase('draw census, failing mid-census', 'draw', 4);
  check('draw census failure surfaces as an error', !!dx.error, dx.error ?? '');

  const m = await restoreCase('matrix census, normal run', 'matrix');
  check('matrix census returned walks and no error', !m.error && Array.isArray(m.value?.walks) && m.value.walks.length > 0, m.error ?? `walks ${m.value?.walks?.length}`);
  check('matrix census flags that it defeats HiddenSubtreeMatrixSkip', m.value?.skipDefeated === true && /HiddenSubtreeMatrixSkip/.test(String(m.value?.note)) && JSON.stringify(m.value?.hiddenRoots) === '[1]', JSON.stringify(m.value?.hiddenRoots));
  const sceneWalks = (m.value?.walks ?? []).filter((w: any) => w.scene && w.inRender === false);
  check('matrix census counts the visits under the hidden root (root + 5 meshes = 6 per scene walk)', sceneWalks.length > 0 && sceneWalks.every((w: any) => w.hiddenRootVisits === 6), JSON.stringify(sceneWalks.slice(0, 2).map((w: any) => [w.v, w.hiddenRootVisits])));
  const mx = await restoreCase('matrix census, failing mid-census', 'matrix', 4);
  check('matrix census failure surfaces as an error', !!mx.error, mx.error ?? '');

  const fight = [{ tag: 'start', engaged: 0, members: 100 }, { tag: 'after-base', engaged: 9, members: 100 }, { tag: 'end', engaged: 7, members: 100 }];
  check('judgeProbes: a fight passes (start is not judged)', judgeProbes(fight).ok === true);
  const noFight = judgeProbes([{ tag: 'start', engaged: 9 }, { tag: 'after-base', engaged: 9 }, { tag: 'end', engaged: 1, members: 100 }]);
  check('judgeProbes: one probe with too few engaged refuses and names it', !noFight.ok && noFight.reasons.length === 1 && /probe end/.test(noFight.reasons[0]), noFight.reasons.join('|'));
  check('judgeProbes: nothing after the start refuses', judgeProbes([{ tag: 'start', engaged: 9 }]).ok === false);
  process.exit(fail ? 1 : 0);
}
main().catch((e: unknown) => { console.error(String((e as Error).stack ?? e)); process.exit(1); });
