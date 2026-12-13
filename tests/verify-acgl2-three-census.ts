/**
 * The three.js residue census (tools/lib/acgl2-three-census-lib.ts): the page task parses and is backtick-free, and the classification
 * (owner, A/B/C verdict) and the per-frame table behave as the report relies on. No browser.
 */
import { describe, expect, it } from 'vitest';
import { ARM_SPECS } from '../tools/lib/acgl2-ab-lib.ts';
import { censusTaskJs, expectZeroVerdict, ignoredArmFields, formatCensus, formatResidue, hookVerdict, isOverlayRow, navWaypointTaskJs, ownerOf, parseTeleloc, residueOf, sourceOf, summarizeCensus, verdictOf, type ArmEvidence, type CensusFrameResult, type CensusPass, type CensusRow, type HookSnap } from '../tools/lib/acgl2-three-census-lib.ts';

function row(p: Partial<CensusRow>): CensusRow {
  return {
    frame: 0, pass: 'main', type: 'Mesh', name: 'm', chain: ['m'], rootName: 'root', rootType: 'Group', guid: null, wcid: null, player: false, wielded: false,
    material: 'MeshBasicMaterial', materialName: '', program: 'basic', blending: 1, transparent: false, alphaTest: 0, depthWrite: true, layers: 1, cameraLayers: 1,
    renderOrder: 0, triangles: 10, calls: 1, rt: false, instances: 1, acgl2Drew: null, diag: null, batch: null, ...p,
  };
}

describe('census page task', () => {
  it('has no backtick (it sits in a template string) and is a well-formed expression', () => {
    const js = censusTaskJs(true, 'acgl2', 5, 2);
    expect(js.includes('`')).toBe(false);
    expect(() => new Function(`return ${js}`)).not.toThrow();
    expect(js).toContain('const on = true');
    expect(censusTaskJs(false, 'three', 1, 1)).toContain('const on = false');
  });
});

describe('owner and verdict', () => {
  it('a server object root acgl2 drew is a double draw (A); one it did not draw is not yet ported (B)', () => {
    const drew = row({ guid: 0x80001234, rootName: 'server_#_Gigas', acgl2Drew: true });
    const notDrew = row({ guid: 0x80001234, rootName: 'server_#_Gigas', acgl2Drew: false });
    expect(ownerOf(drew)).toBe('server-object');
    expect(verdictOf(drew)).toBe('A');
    expect(verdictOf(notDrew)).toBe('B');
  });
  it('a shadow-pass draw of a drawn root is not counted as a pixel double draw', () => {
    expect(verdictOf(row({ pass: 'shadow', guid: 1, rootName: 'server_#_x', acgl2Drew: true }))).toBe('B');
  });
  it('a batch draw is A only when it shows parts under roots acgl2 drew', () => {
    const b = (under: number) => row({ name: 'dw-objbatch', batch: { shown: 5, roots: 2, rootsDrawnByAcgl2: under > 0 ? 1 : 0, partsUnderDrawnRoots: under, sample: [] } });
    expect(ownerOf(b(0))).toBe('object-batch');
    expect(verdictOf(b(0))).toBe('B');
    expect(verdictOf(b(3))).toBe('A');
  });
  it('the player and wielded items are named, and a tagged overlay is intended three (C)', () => {
    expect(ownerOf(row({ guid: null, player: true }))).toBe('player');
    expect(ownerOf(row({ guid: 7, wielded: true, rootName: 'server_#_x' }))).toBe('wielded');
    const o = row({ chain: ['pin-label'], name: 'pin-label', rootName: 'pin-label' });
    expect(ownerOf(o)).toBe('ui-overlay');
    expect(verdictOf(o)).toBe('C');
  });
  it('the horizon ring, the post chain and the sky dome are named, and the post chain is intended three (C)', () => {
    expect(ownerOf(row({ chain: ['dw-horizon-sector'], name: 'dw-horizon-sector', rootName: 'dw-horizon-ring' }))).toBe('horizon-ring');
    const post = row({ pass: 'other:Mesh', material: 'ShaderMaterial', rootName: '', chain: ['<Mesh>'], name: '' });
    expect(ownerOf(post)).toBe('post-process');
    expect(verdictOf(post)).toBe('B');
    const dome = row({ pass: 'other:Scene', material: 'ShaderMaterial', rootName: '', chain: ['<Mesh>'], name: '' });
    expect(ownerOf(dome)).toBe('sky-dome');
    expect(verdictOf(dome)).toBe('B');
  });
  it('terrain, sky, water, particles and cells are told apart by their chain names', () => {
    expect(ownerOf(row({ chain: ['terrain_pool_3'], name: 'terrain_pool_3' }))).toBe('terrain');
    expect(ownerOf(row({ chain: ['skydome'], name: 'skydome', rootName: 'skydome' }))).toBe('sky');
    expect(ownerOf(row({ chain: ['water_plane'], name: 'water_plane', rootName: 'water_plane' }))).toBe('water');
    expect(ownerOf(row({ chain: ['particle_x'], name: 'particle_x', rootName: 'emitter_root' }))).toBe('particles');
    expect(ownerOf(row({ chain: ['envcell_#'], name: 'envcell_#', rootName: 'envcell_#' }))).toBe('cell');
    expect(ownerOf(row({ chain: ['zzz'], name: 'zzz', rootName: 'zzz' }))).toBe('other');
  });
});

describe('M6 residue: every non-overlay three render counts', () => {
  const overlays = ['quest-marker', 'pin-beam', 'pin-pool', 'pin-label', 'nav-beam', 'nav-ring', 'nav-label', 'patrol-markers', 'quest-marker-warmup'];
  it('each of the four overlays is exempt, found by its root node or its direct child of a non-object root', () => {
    for (const n of overlays) {
      expect(sourceOf(row({ name: n, chain: [n], rootName: n }))).toBe('overlay');
      expect(sourceOf(row({ name: n, chain: [n, 'grp'], rootName: 'grp' }))).toBe('overlay');
    }
  });
  it('the overlay names are anchored: a longer name is not exempt', () => {
    for (const n of ['pin-beamer', 'nav-ringed', 'quest-marker2', 'patrol-markers-x', 'xpin-label']) {
      expect(isOverlayRow({ guid: null, chain: [n], rootName: n })).toBe(false);
      expect(sourceOf(row({ name: n, chain: [n], rootName: n }))).not.toBe('overlay');
    }
  });
  it('an overlay name on a deeper descendant, or under a server-object root, is not exempt', () => {
    expect(isOverlayRow({ guid: null, chain: ['pin-label', 'mid', 'grp'], rootName: 'grp' })).toBe(false);
    expect(isOverlayRow({ guid: 0x80001234, chain: ['pin-label', 'server_#_Gigas'], rootName: 'server_#_Gigas' })).toBe(false);
    expect(isOverlayRow({ guid: 0x80001234, chain: ['a', 'pin-label', 'b', 'server_#_Gigas'], rootName: 'server_#_Gigas' })).toBe(false);
    expect(sourceOf(row({ guid: 0x80001234, name: 'pin-label', chain: ['pin-label', 'server_#_Gigas'], rootName: 'server_#_Gigas', acgl2Drew: true }))).toBe('main:server-object');
  });
  it('a loosely overlay-like name is NOT exempt (only the tagged overlays are)', () => {
    for (const n of ['nameplate_label', 'selection_ring', 'billboard_x', 'marker', 'hud']) {
      expect(sourceOf(row({ name: n, chain: [n], rootName: n }))).not.toBe('overlay');
    }
  });
  it('hook-time renders (shadow pass, a named offscreen scene) are residue with their own source', () => {
    expect(sourceOf(row({ pass: 'shadow', rt: true }))).toBe('shadow-pass');
    expect(sourceOf(row({ pass: 'other:dwWaMirror.carrier', rt: true }))).toBe('hook:dwWaMirror.carrier');
    expect(sourceOf(row({ pass: 'other:dwShadow.carrier', rt: true }))).toBe('hook:dwShadow.carrier');
  });
  it('post / composite quads and the sky pre-pass are residue, the main pass is by owner', () => {
    expect(sourceOf(row({ pass: 'other:Mesh', material: 'ShaderMaterial', rootName: '' }))).toBe('post-composite');
    expect(sourceOf(row({ pass: 'other:Scene', material: 'ShaderMaterial', rootName: '' }))).toBe('sky-prepass');
    expect(sourceOf(row({ pass: 'main', chain: ['terrain_a'], name: 'terrain_a' }))).toBe('main:terrain');
  });
  it('source labels are exact: other:Mesh and other:Scene only, a lookalike scene is a hook, a main pass into a target is hook:main-rt', () => {
    expect(sourceOf(row({ pass: 'other:MeshProbe', material: 'ShaderMaterial', rootName: '' }))).toBe('hook:MeshProbe');
    expect(sourceOf(row({ pass: 'other:Scene2', material: 'ShaderMaterial', rootName: '' }))).toBe('hook:Scene2');
    expect(ownerOf(row({ pass: 'other:MeshProbe' }))).not.toBe('post-process');
    expect(sourceOf(row({ pass: 'main', rt: true, chain: ['terrain_a'], name: 'terrain_a' }))).toBe('hook:main-rt');
    expect(sourceOf(row({ pass: 'main', rt: false, chain: ['terrain_a'], name: 'terrain_a' }))).toBe('main:terrain');
  });
  it('residueOf counts only non-overlay draws of the frame and breaks them down by source', () => {
    const rows = [
      row({ pass: 'shadow' }), row({ pass: 'shadow', triangles: 5 }),
      row({ pass: 'other:Mesh', material: 'ShaderMaterial', rootName: '' }),
      row({ pass: 'other:dwWaMirror.carrier' }),
      row({ name: 'nav-ring', chain: ['nav-ring'], rootName: 'nav-ring' }),
      row({ frame: 1, pass: 'shadow' }),
    ];
    const r = residueOf(rows, 0);
    expect(r.total).toBe(4);
    expect(r.overlay).toBe(1);
    expect(r.bySource).toEqual([
      { source: 'shadow-pass', draws: 2, triangles: 15 },
      { source: 'hook:dwWaMirror.carrier', draws: 1, triangles: 10 },
      { source: 'post-composite', draws: 1, triangles: 10 },
    ]);
    expect(formatResidue(r).split('\n')[0]).toBe('residue 4 draws (overlay exempt: 1)');
    expect(residueOf([row({ name: 'pin-beam', chain: ['pin-beam'], rootName: 'pin-beam' })], 0).total).toBe(0);
  });
  it('the page task records the draw count per render() itself and tags offscreen draws', () => {
    const js = censusTaskJs(true, 'acgl2', 1, 1);
    expect(js).toContain('rt: r.getRenderTarget() !== null');
    expect(js).toContain('calls: ent.draws');
  });
});

describe('summary', () => {
  it('folds rows of one frame by pass, owner, verdict, program and layer, largest triangles first, and ignores other frames', () => {
    const rows = [
      row({ chain: ['terrain_a'], name: 'terrain_a', triangles: 100 }),
      row({ chain: ['terrain_b'], name: 'terrain_b', triangles: 50 }),
      row({ chain: ['skydome'], name: 'skydome', rootName: 'skydome', triangles: 300, program: 'sky' }),
      row({ frame: 1, triangles: 999 }),
    ];
    const s = summarizeCensus(rows, 0);
    expect(s.map((l) => [l.owner, l.draws, l.triangles])).toEqual([['sky', 1, 300], ['terrain', 2, 150]]);
    expect(formatCensus(s).split('\n')).toHaveLength(2 + 2);
  });
});

// ---- the page task under a fake renderer ------------------------------------------------------------------------------------------

interface FakeObj { name: string; type: string; parent: FakeObj | null; children: FakeObj[]; userData: Record<string, unknown>; layers: { mask: number }; renderOrder: number; isScene: boolean }
const mk = (name: string, type = 'Mesh', parent: FakeObj | null = null, isScene = false): FakeObj => {
  const o: FakeObj = { name, type, parent, children: [], userData: {}, layers: { mask: 1 }, renderOrder: 0, isScene };
  if (parent) parent.children.push(o);
  return o;
};

/** A window with just what the page task touches: a game loop that renders the way a frame does (hook scenes into targets, a shadow draw inside the main render, a post quad, an overlay). */
function fakeFrame(opts: { advance?: number; hookRenders?: boolean; nested?: boolean; noGfxDebug?: boolean; noMesh?: boolean; probeDrawThrows?: boolean; threeOff?: boolean; knobStartsOff?: boolean; acgl2Draws?: number } = {}) {
  const material = { type: 'MeshBasicMaterial', name: '', blending: 1, transparent: false, alphaTest: 0, depthWrite: true };
  let target: object | null = null;
  const info = { render: { calls: 0, triangles: 0 }, programs: [] as unknown[] };
  class FakeScene {
    name = ''; type = 'Scene'; parent = null; children: FakeObj[] = []; userData = {}; layers = { mask: 1 }; renderOrder = 0; isScene = true;
    add(o: FakeObj): void { o.parent = this as unknown as FakeObj; this.children.push(o); }
  }
  const main = new FakeScene() as unknown as FakeObj;
  const terrain = mk('terrain_a', 'Mesh', main);
  const overlay = mk('pin-label', 'Mesh', main);
  const mainAny = main as unknown as { add(o: FakeObj): void };
  void mainAny;
  if (!opts.noMesh) Object.assign(terrain, { isMesh: true, geometry: {}, material, clone: () => Object.assign(mk('terrain_probe', 'Mesh'), { isMesh: true, geometry: {}, material }) }); // the instrument's self-test draw needs one plain world mesh
  const mirrorScene = mk('dwWaMirror.carrier', 'Scene', null, true); mk('mirror_mesh', 'Mesh', mirrorScene);
  const shadowScene = mk('dwShadow.carrier', 'Scene', null, true); mk('shadow_mesh', 'Mesh', shadowScene);
  const caster = mk('caster', 'Mesh');
  const captureScene = mk('', 'Scene', null, true); // the sky capture's six faces and the haze probe: empty scenes, so they add render() entries and no rows
  const quad = mk('', 'Mesh');
  const cam = { layers: { mask: 1 } };
  const gfx = { mirror: { renders: 0, reason: 'rendered' }, capture: { refreshes: 0, faces: 0 }, hazeRefreshes: 0 };
  // __ac.gfxDebug.info(): water.sky (reason, refreshes, faces), water.mirror (rendered, reason, calls), haze (probeRefreshes, colour)
  const gfxDebug = {
    info: () => ({
      water: { mirror: { rendered: gfx.mirror.renders > 0, reason: gfx.mirror.reason, calls: 4 }, sky: { reason: 'captured', refreshes: gfx.capture.refreshes, faces: gfx.capture.faces } },
      haze: { probeRefreshes: gfx.hazeRefreshes, colour: 'applied' },
    }),
  };
  const nowLog: number[] = [];
  const tsLog: Array<number | undefined> = [];
  let lastTs = 0;
  const renderer = {
    info, properties: { get: () => ({}) },
    getRenderTarget: () => target,
    renderBufferDirect(_c: unknown, scene: unknown, _g: unknown, _m: unknown, obj: unknown): void {
      if (opts.probeDrawThrows && (obj as FakeObj).name === 'terrain_probe') throw new Error('draw failed');
      info.render.calls++; info.render.triangles += 10; },
    render(this: { renderBufferDirect(...a: unknown[]): void }, scene: FakeObj, camera: unknown): void {
      if (scene === main) this.renderBufferDirect(camera, null, {}, material, caster, null); // three's shadow depth draw, inside the main render
      if (scene === main && opts.nested) renderer.render(quad, camera); // a render() call made inside the main render()
      const kids = scene.isScene ? scene.children : [scene];
      for (const o of kids) if (o.type !== 'Scene') this.renderBufferDirect(camera, scene, {}, material, o, null);
    },
  };
  const perf = { now: () => 5 };
  const win = {
    performance: perf,
    requestAnimationFrame: () => 0,
    acDebug: { setAcgl2: () => undefined },
    __ac: { skybox: { get cloudTime() { return lastTs / 1000; } }, sceneManager: { renderer, scene: main, camera: cam, render: () => undefined }, ...(opts.threeOff || opts.knobStartsOff ? { acgl2: { enabled: true, stats: { draws: opts.acgl2Draws ?? 7 }, knobs: { threeOff: opts.threeOff === true } } } : {}), ...(opts.noGfxDebug ? {} : { gfxDebug }) },
    __twin: {
      loop: (ts?: number) => {
        nowLog.push(perf.now()); tsLog.push(ts); lastTs = ts ?? 0;
        if (opts.threeOff || ((win as unknown as { __ac: { acgl2?: { knobs: { threeOff: boolean } } } }).__ac.acgl2?.knobs.threeOff === true)) return; // threeOff: three is never asked to render in the world frame
        target = {};
        if (opts.hookRenders !== false) { renderer.render(mirrorScene, cam); gfx.mirror.renders++; renderer.render(shadowScene, cam); gfx.capture.refreshes++; gfx.capture.faces += 6; gfx.hazeRefreshes++; for (let k = 0; k < 8; k++) renderer.render(captureScene, cam); } // 8 renders: the sky capture's faces, the haze probe, and acgl2's own sky pre-pass
        target = null;
        renderer.render(quad as FakeObj, cam);
        renderer.render(main, cam);
      },
    },
  };
  void terrain; void overlay;
  const run = (warm: number, frames: number, forceThreeOff = false): CensusFrameResult => {
    const js = censusTaskJs(true, 'acgl2', warm, frames, opts.advance ?? 0, forceThreeOff);
    const fakeMath = { imul: Math.imul, random: () => 0.5 };
    return new Function('window', 'Date', 'Math', `return ${js}`)(win, { now: () => 1000 }, fakeMath) as CensusFrameResult;
  };
  return { run, nowLog, tsLog, renderer, win };
}

describe('the page task under a fake renderer (hook-time, shadow, post, main and overlay draws all reach the rows)', () => {
  it('records the four pass tags, per-render() draw counts and rt from getRenderTarget', () => {
    const f = fakeFrame();
    const out = f.run(2, 2);
    expect(out.ok).toBe(true);
    const rows = out.rows ?? [];
    const f0 = rows.filter((r) => r.frame === 0);
    expect(f0.map((r) => [r.pass, r.rt]).sort()).toEqual([
      ['main', false], ['main', false], ['other:Mesh', false], ['other:dwShadow.carrier', true], ['other:dwWaMirror.carrier', true], ['shadow', false],
    ].sort());
    // the shadow draw is made inside the main render, whose target is the canvas
    const passes = (out.passes ?? []).filter((p) => p.frame === 0);
    const calls = Object.fromEntries(passes.map((p) => [p.scene, p.calls]));
    expect(calls).toEqual({ 'other:dwWaMirror.carrier': 1, 'other:dwShadow.carrier': 1, 'other:Scene': 0, 'other:Mesh': 1, main: 3 });
    expect((out.passes ?? []).reduce((a: number, p: CensusPass) => a + p.calls, 0)).toBe(rows.length);
  });
  it('attributes a nested render() draw to the innermost render only, so the pass entries still sum to the rows', () => {
    const out = fakeFrame({ nested: true }).run(1, 1);
    const calls: Record<string, number> = {};
    for (const p of (out.passes ?? []).filter((x) => x.frame === 0)) calls[p.scene] = (calls[p.scene] ?? 0) + p.calls;
    expect(calls).toEqual({ 'other:dwWaMirror.carrier': 1, 'other:dwShadow.carrier': 1, 'other:Scene': 0, 'other:Mesh': 2, main: 3 });
    expect((out.passes ?? []).reduce((a: number, p: CensusPass) => a + p.calls, 0)).toBe((out.rows ?? []).length);
  });
  it('the self-test draw is seen, and neither it nor a pass entry for it is left in the output', () => {
    const f = fakeFrame();
    const out = f.run(1, 1);
    expect(out.probeSeen).toBe(true);
    expect(out.probeInfo).toMatchObject({ mesh: 'terrain_a', error: null });
    expect((out.rows ?? []).filter((r) => r.frame === 0)).toHaveLength(6); // the six real draws of the frame, no probe row
    expect((out.passes ?? []).reduce((a: number, p: CensusPass) => a + p.calls, 0)).toBe((out.rows ?? []).length);
  });
  it('the self-test draw is NOT seen when the draw fails or no plain mesh exists (fail closed)', () => {
    expect(fakeFrame({ probeDrawThrows: true }).run(1, 1).probeInfo).toMatchObject({ mesh: 'terrain_a', error: 'draw failed' });
    expect(fakeFrame({ probeDrawThrows: true }).run(1, 1).probeSeen).toBe(false);
    expect(fakeFrame({ noMesh: true }).run(1, 1).probeSeen).toBe(false);
  });
  it('classifies those rows: every draw is residue except the one tagged overlay, with a per-source breakdown', () => {
    const out = fakeFrame().run(1, 2);
    const res = residueOf(out.rows ?? [], 0);
    expect(res.overlay).toBe(1);
    expect(Object.fromEntries(res.bySource.map((x) => [x.source, x.draws]))).toEqual({
      'hook:dwWaMirror.carrier': 1, 'hook:dwShadow.carrier': 1, 'post-composite': 1, 'shadow-pass': 1, 'main:terrain': 1,
    });
  });
  it('reads the hooks own report (__ac.gfxDebug.info()) before and after each measured frame', () => {
    const out = fakeFrame().run(2, 3);
    const h = out.hooks;
    expect(h?.before?.sky?.faces).toBe(12);
    expect(h?.frames.map((x) => x.snap?.sky?.faces)).toEqual([18, 24, 30]);
    expect(h?.frames.map((x) => x.snap?.haze?.probeRefreshes)).toEqual([3, 4, 5]);
    expect(h?.frames[2].snap?.mirror).toEqual({ rendered: true, reason: 'rendered', calls: 4 });
  });
  it('reports a null hook report when the handle is not on the page, and the verdict then only notes it', () => {
    const out = fakeFrame({ noGfxDebug: true }).run(1, 2);
    expect(out.hooks?.before).toBeNull();
    expect(out.hooks?.frames.map((x) => x.snap)).toEqual([null, null]);
    const v = hookVerdict({ passes: out.passes ?? [], hooks: out.hooks ?? null });
    expect(v.failures).toEqual([]);
    expect(v.notes.join('\n')).toContain('no hook report reachable');
  });
  it('the hook report agrees with the renders the census counted (no failure on a faithful frame)', () => {
    const out = fakeFrame().run(2, 3);
    expect(hookVerdict({ passes: out.passes ?? [], hooks: out.hooks ?? null }).failures).toEqual([]);
  });
  it('advance moves the clock on per frame, and 0 holds it still', () => {
    const still = fakeFrame({ advance: 0 }); still.run(1, 3);
    expect(new Set(still.nowLog).size).toBe(1);
    const moving = fakeFrame({ advance: 16 }); moving.run(1, 3);
    const d = moving.nowLog.slice(1).map((v, i) => v - moving.nowLog[i]);
    expect(d).toEqual([16, 16, 16]);
    // the game loop is handed the advancing timestamp (FrameClock keeps dt 0 for a timestamp of 0), equal to the clock the page reads
    expect(moving.tsLog).toEqual(moving.nowLog);
    expect(moving.tsLog.slice(1).map((v, i) => (v as number) - (moving.tsLog[i] as number))).toEqual([16, 16, 16]);
    expect(still.tsLog.every((v) => v === 0)).toBe(true);
  });
  it('records the skybox cloudTime after each measured frame: it rises with --advance and holds without', () => {
    const moving = fakeFrame({ advance: 1000 }), still = fakeFrame({ advance: 0 });
    const m = moving.run(1, 3).cloudTimes ?? [], st = still.run(1, 3).cloudTimes ?? [];
    expect(m).toHaveLength(3);
    expect(m[1]! - m[0]!).toBeCloseTo(1, 6);
    expect(m[2]! - m[1]!).toBeCloseTo(1, 6);
    expect(new Set(st).size).toBe(1);
  });
  it('restores the renderer and the clock it wrapped', () => {
    const f = fakeFrame();
    const rbd = f.renderer.renderBufferDirect, rn = f.renderer.render;
    f.run(1, 1);
    expect(f.renderer.renderBufferDirect).toBe(rbd);
    expect(f.renderer.render).toBe(rn);
    expect(f.win.performance.now()).toBe(5);
  });
});

// ---- the --expect-zero verdict (fail closed) ---------------------------------------------------------------------------------------

describe('expectZeroVerdict fails closed', () => {
  const mainPass = (frame: number): CensusPass => ({ frame, scene: 'main', calls: 1, triangles: 0 });
  const overlayRow = (frame: number) => row({ frame, name: 'nav-ring', chain: ['nav-ring'], rootName: 'nav-ring' });
  const clean = (over: Partial<ArmEvidence> = {}): ArmEvidence => ({ arm: 'acgl2', on: true, frames: 2, rows: [overlayRow(0), overlayRow(1)], passes: [mainPass(0), mainPass(1)], hooks: null, probeSeen: true, ...over });
  it('passes only a measured, fully sampled, overlay-only on-arm', () => {
    expect(expectZeroVerdict([clean()], 2).ok).toBe(true);
  });
  it('fails with no acgl2-on arm (the three arm alone proves nothing)', () => {
    const v = expectZeroVerdict([clean({ on: false, arm: 'three' })], 2);
    expect(v.ok).toBe(false);
    expect(v.failures.join('\n')).toContain('no acgl2-on arm');
    expect(expectZeroVerdict([], 2).ok).toBe(false);
  });
  it('the goal state passes: no rows at all, a main pass in every frame, and the self-test draw seen', () => {
    const v = expectZeroVerdict([clean({ rows: [] })], 2);
    expect(v.failures).toEqual([]);
    expect(v.ok).toBe(true);
  });
  it('fails when the instrument self-test draw was not seen, even with zero rows', () => {
    const v = expectZeroVerdict([clean({ rows: [], probeSeen: false })], 2);
    expect(v.ok).toBe(false);
    expect(v.failures.join('\n')).toContain('self-test draw was not seen');
    expect(expectZeroVerdict([clean({ probeSeen: undefined })], 2).ok).toBe(false);
  });
  it('fails on a frame count that is not --frames, and on zero frames', () => {
    expect(expectZeroVerdict([clean({ frames: 1 })], 2).failures.join('\n')).toContain('measured 1 frames, asked for 2');
    expect(expectZeroVerdict([clean({ frames: 0 })], 2).ok).toBe(false);
    expect(expectZeroVerdict([clean()], 0).ok).toBe(false);
  });
  it('fails when a measured frame has no main pass entry', () => {
    const v = expectZeroVerdict([clean({ passes: [mainPass(0)] })], 2);
    expect(v.ok).toBe(false);
    expect(v.failures.join('\n')).toContain('frame 1 has no main pass entry');
  });
  it('fails on any non-overlay draw and names its source', () => {
    const v = expectZeroVerdict([clean({ rows: [overlayRow(0), overlayRow(1), row({ frame: 1, pass: 'shadow' })] })], 2);
    expect(v.ok).toBe(false);
    expect(v.failures.join('\n')).toContain('shadow-pass: 1 draws');
  });
});

describe('expectZeroVerdict under knobs.threeOff: no main pass entry is the goal state', () => {
  const off = (over: Partial<ArmEvidence> = {}): ArmEvidence => ({ arm: 'acgl2', on: true, frames: 2, rows: [], passes: [], hooks: null, probeSeen: true, threeOff: true, acgl2Draws: [5, 5], ...over });
  it('PASSES with threeOff, zero rows, zero render() calls, the self-test seen and no main pass', () => {
    const v = expectZeroVerdict([off()], 2);
    expect(v.failures).toEqual([]);
    expect(v.ok).toBe(true);
  });
  it('FAILS the same input with threeOff off (hybrid mode still requires a main pass entry per frame)', () => {
    const v = expectZeroVerdict([off({ threeOff: false })], 2);
    expect(v.ok).toBe(false);
    expect(v.failures.join('\n')).toContain('frame 0 has no main pass entry');
    expect(expectZeroVerdict([off({ threeOff: undefined })], 2).ok).toBe(false);
  });
  it('FAILS with threeOff and one row, naming the source', () => {
    const v = expectZeroVerdict([off({ rows: [row({ pass: 'shadow' })] })], 2);
    expect(v.ok).toBe(false);
    expect(v.failures.join('\n')).toContain('three drew 1 draw(s): shadow-pass=1');
    // even a tagged overlay row: under threeOff acgl2 draws the overlays, three drawing one is a leak
    expect(expectZeroVerdict([off({ rows: [row({ name: 'nav-ring', chain: ['nav-ring'], rootName: 'nav-ring' })] })], 2).ok).toBe(false);
  });
  it('FAILS with threeOff and a three render() call, and without the self-test draw', () => {
    const r = expectZeroVerdict([off({ passes: [{ frame: 0, scene: 'main', calls: 0, triangles: 0 }] })], 2);
    expect(r.ok).toBe(false);
    expect(r.failures.join('\n')).toContain('three made 1 render() call(s)');
    expect(expectZeroVerdict([off({ probeSeen: false })], 2).ok).toBe(false);
    expect(expectZeroVerdict([off({ frames: 1 })], 2).ok).toBe(false);
  });
  it('FAILS a CLEAR frame: threeOff, zero rows, zero render() calls, the probe seen, but acgl2 drew nothing (draws [0,0])', () => {
    const v = expectZeroVerdict([off({ acgl2Draws: [0, 0] })], 2);
    expect(v.ok).toBe(false);
    expect(v.failures.join('\n')).toContain('threeOff is on but acgl2 drew nothing in frame 0');
    expect(v.failures.join('\n')).toContain('threeOff is on but acgl2 drew nothing in frame 1');
    expect(expectZeroVerdict([off({ acgl2Draws: [5, 0] })], 2).failures.join('\n')).toContain('acgl2 drew nothing in frame 1');
    expect(expectZeroVerdict([off({ acgl2Draws: [5, null] })], 2).ok).toBe(false);
  });
  it('FAILS threeOff when acgl2 reported draws for the wrong number of frames or none', () => {
    expect(expectZeroVerdict([off({ acgl2Draws: [5] })], 2).failures.join('\n')).toContain('reported draws for 1 of 2 frames');
    expect(expectZeroVerdict([off({ acgl2Draws: undefined })], 2).ok).toBe(false);
  });
  it('hybrid mode does not need acgl2 draws (the main pass rule stands)', () => {
    const hy: ArmEvidence = { arm: 'acgl2', on: true, frames: 2, rows: [], passes: [{ frame: 0, scene: 'main', calls: 0, triangles: 0 }, { frame: 1, scene: 'main', calls: 0, triangles: 0 }], hooks: null, probeSeen: true };
    expect(expectZeroVerdict([hy], 2).ok).toBe(true);
  });
  it('the page task reports knobs.threeOff, and under it records no rows and no passes with the probe seen', () => {
    const out = fakeFrame({ threeOff: true }).run(1, 2);
    expect(out.threeOff).toBe(true);
    expect(out.probeSeen).toBe(true);
    expect(out.acgl2Draws).toEqual([7, 7]);
    expect(out.rows).toEqual([]);
    expect(out.passes).toEqual([]);
    expect(fakeFrame().run(1, 1).threeOff).toBe(false);
    const v = expectZeroVerdict([{ arm: 'acgl2', on: true, frames: out.frames ?? 0, rows: out.rows ?? [], passes: out.passes ?? [], hooks: out.hooks ?? null, probeSeen: out.probeSeen, threeOff: out.threeOff, acgl2Draws: out.acgl2Draws }], 2);
    expect(v.failures).toEqual([]);
    // the same frames with acgl2's own draw count at 0 (a clear frame) must fail
    const clear = fakeFrame({ threeOff: true, acgl2Draws: 0 }).run(1, 2);
    expect(clear.acgl2Draws).toEqual([0, 0]);
    expect(expectZeroVerdict([{ arm: 'acgl2', on: true, frames: clear.frames ?? 0, rows: clear.rows ?? [], passes: clear.passes ?? [], hooks: clear.hooks ?? null, probeSeen: clear.probeSeen, threeOff: clear.threeOff, acgl2Draws: clear.acgl2Draws }], 2).ok).toBe(false);
  });
});

describe('the three-off arm applies its own knob and the gate refuses an arm whose knob is not on', () => {
  const evidenceOf = (out: CensusFrameResult, wantThreeOff: boolean): ArmEvidence => ({ arm: 'acgl2-threeoff', on: true, frames: out.frames ?? 0, rows: out.rows ?? [], passes: out.passes ?? [], hooks: out.hooks ?? null, probeSeen: out.probeSeen, threeOff: out.threeOff, acgl2Draws: out.acgl2Draws, wantThreeOff });
  it('forceThreeOff sets knobs.threeOff for the frames, reports it, and puts the page value back', () => {
    const f = fakeFrame({ knobStartsOff: true });
    const knobs = (f.win as unknown as { __ac: { acgl2: { knobs: { threeOff: boolean } } } }).__ac.acgl2.knobs;
    const out = f.run(1, 2, true);
    expect(out.threeOff).toBe(true);
    expect(out.rows).toEqual([]);
    expect(out.passes).toEqual([]);
    expect(knobs.threeOff).toBe(false); // restored
    expect(expectZeroVerdict([evidenceOf(out, true)], 2).failures).toEqual([]);
  });
  it('restores the page knob when T.loop throws on the first measured frame', () => {
    const f = fakeFrame({ knobStartsOff: true });
    const w = f.win as unknown as { __ac: { acgl2: { knobs: { threeOff: boolean } } }; __twin: { loop: (ts?: number) => void } };
    let calls = 0;
    const real = w.__twin.loop;
    w.__twin.loop = (ts?: number) => { calls++; if (calls > 1) throw new Error('boom'); real(ts); }; // call 1 is the warm frame, call 2 the first measured one
    expect(() => f.run(1, 2, true)).toThrow('boom');
    expect(calls).toBe(2);
    expect(w.__ac.acgl2.knobs.threeOff).toBe(false);
  });
  it('without forceThreeOff the same page reports the knob off, and a threeoff-named arm FAILS with "threeOff not on" instead of reading hybrid residue', () => {
    const out = fakeFrame({ knobStartsOff: true }).run(1, 2, false);
    expect(out.threeOff).toBe(false);
    const v = expectZeroVerdict([evidenceOf(out, true)], 2);
    expect(v.ok).toBe(false);
    expect(v.failures).toHaveLength(1);
    expect(v.failures[0]).toContain('threeOff not on');
    // an arm that does not ask for threeOff keeps the hybrid rules (page value off is fine there)
    expect(expectZeroVerdict([evidenceOf(out, false)], 2).failures.join('\n')).not.toContain('threeOff not on');
  });
  it('ignoredArmFields: plain on/off and threeoff arms are honoured; every other A/B knob is named', () => {
    const spec = (n: string): Record<string, unknown> => ARM_SPECS.find((a) => a.name === n) as unknown as Record<string, unknown>;
    for (const n of ['three', 'acgl2', 'acgl2-threeoff']) expect(ignoredArmFields(spec(n))).toEqual([]);
    expect(ignoredArmFields(spec('acgl2-threeoff-shadow'))).toEqual(['shadow']);
    expect(ignoredArmFields(spec('acgl2-legacy'))).toEqual(['legacy']);
    expect(ignoredArmFields(spec('sky'))).toEqual(expect.arrayContaining(['stopAfter', 'sky', 'skyLayers']));
    expect(ignoredArmFields(spec('acgl2-exec'))).toEqual(['exec']);
  });
});

describe('hookVerdict: a hook that reports a render the census did not count is a failure', () => {
  const snap = (over: Partial<HookSnap> = {}): HookSnap => ({ mirror: { rendered: false, reason: 'reused', calls: 0 }, sky: { reason: 'held', refreshes: 0, faces: 0 }, haze: { probeRefreshes: 0, colour: 'applied' }, ...over });
  const pass = (frame: number, scene: string): CensusPass => ({ frame, scene, calls: 1, triangles: 0 });
  it('fails a frame where the mirror reports rendered with no dwWaMirror.carrier render() entry', () => {
    const hooks = { before: snap(), frames: [{ frame: 0, snap: snap({ mirror: { rendered: true, reason: 'rendered', calls: 4 } }) }] };
    const v = hookVerdict({ passes: [pass(0, 'main')], hooks });
    expect(v.failures.join('\n')).toContain('the mirror reports it rendered');
    expect(hookVerdict({ passes: [pass(0, 'main'), pass(0, 'other:dwWaMirror.carrier')], hooks }).failures).toEqual([]);
  });
  it('checks each frame on its own: a carrier render in frame 0 does not cover frame 1', () => {
    const on = snap({ mirror: { rendered: true, reason: 'rendered', calls: 4 } });
    const hooks = { before: snap(), frames: [{ frame: 0, snap: on }, { frame: 1, snap: on }] };
    const v = hookVerdict({ passes: [pass(0, 'other:dwWaMirror.carrier')], hooks });
    expect(v.failures).toHaveLength(1);
    expect(v.failures[0]).toContain('frame 1');
  });
  it('fails a sky capture / haze probe that moved with fewer other render() calls than faces plus refreshes', () => {
    const hooks = { before: snap(), frames: [{ frame: 0, snap: snap({ sky: { reason: 'captured', refreshes: 1, faces: 6 }, haze: { probeRefreshes: 1, colour: 'applied' } }) }] };
    const few = hookVerdict({ passes: [pass(0, 'main'), pass(0, 'other:Mesh')], hooks });
    expect(few.failures.join('\n')).toContain('sky capture +6 faces and haze probe +1 refreshes');
    const enough = Array.from({ length: 8 }, () => pass(0, 'other:Scene')); // 7 hook renders plus acgl2's own sky pre-pass
    expect(hookVerdict({ passes: enough, hooks }).failures).toEqual([]);
  });
  it('acgl2s own sky pre-pass does not hide a missed hook render: one other:Scene entry and +1 refresh fails', () => {
    const hooks = { before: snap(), frames: [{ frame: 0, snap: snap({ sky: { reason: 'captured', refreshes: 1, faces: 1 } }) }] };
    expect(hookVerdict({ passes: [pass(0, 'main'), pass(0, 'other:Scene')], hooks }).failures.join('\n')).toContain('+1 faces');
    expect(hookVerdict({ passes: [pass(0, 'main'), pass(0, 'other:Scene'), pass(0, 'other:Scene')], hooks }).failures).toEqual([]);
  });
  it('passes when nothing moved, and notes (does not fail) when the handle is absent', () => {
    expect(hookVerdict({ passes: [], hooks: { before: snap(), frames: [{ frame: 0, snap: snap() }] } }).failures).toEqual([]);
    const v = hookVerdict({ passes: [], hooks: { before: null, frames: [{ frame: 0, snap: null }] } });
    expect(v.failures).toEqual([]);
    expect(v.notes.join('\n')).toContain('no hook report reachable');
    expect(hookVerdict({ passes: [], hooks: null }).failures).toEqual([]);
  });
  it('expectZeroVerdict carries a hook failure into the gate', () => {
    const hooks = { before: snap(), frames: [{ frame: 0, snap: snap({ mirror: { rendered: true, reason: 'rendered', calls: 4 } }) }] };
    const ev: ArmEvidence = { arm: 'acgl2', on: true, frames: 1, rows: [row({ name: 'nav-ring', chain: ['nav-ring'], rootName: 'nav-ring' })], passes: [{ frame: 0, scene: 'main', calls: 1, triangles: 0 }], hooks, probeSeen: true };
    const v = expectZeroVerdict([ev], 1);
    expect(v.ok).toBe(false);
    expect(v.failures.join('\n')).toContain('the mirror reports it rendered');
  });
});

describe('--nav-waypoint: under threeOff the waypoint must be showing AND acgl2 must have drawn markers', () => {
  type Win = { __ac: { acgl2: { debugInstance?: () => unknown }; sceneManager: { scene: { traverse?: (fn: (o: { name: string; visible: boolean }) => void) => void } } } };
  const frames = (nav: { nodes: string[]; hidden?: boolean; markers: { items: number; draws: number } | null }) => {
    const f = fakeFrame({ threeOff: true });
    const w = f.win as unknown as Win;
    w.__ac.acgl2.debugInstance = () => ({ markers: nav.markers ? { stats: nav.markers } : null });
    w.__ac.sceneManager.scene.traverse = (fn) => { for (const name of nav.nodes) fn({ name, visible: nav.hidden !== true }); fn({ name: 'terrain_a', visible: true }); };
    return f.run(1, 2);
  };
  const ev = (out: CensusFrameResult): ArmEvidence => ({ arm: 'acgl2-threeoff', on: true, frames: out.frames ?? 0, rows: out.rows ?? [], passes: out.passes ?? [], hooks: out.hooks ?? null, probeSeen: out.probeSeen, threeOff: out.threeOff, acgl2Draws: out.acgl2Draws, acgl2Markers: out.acgl2Markers, navNodes: out.navNodes });

  it('the page task records acgl2 marker stats and the visible nav nodes per frame (and only the nav names count)', () => {
    const out = frames({ nodes: ['nav-beam', 'nav-ring', 'nav-label', 'pin-beam'], markers: { items: 3, draws: 3 } });
    expect(out.navNodes).toEqual([3, 3]);
    expect(out.acgl2Markers).toEqual([{ items: 3, draws: 3 }, { items: 3, draws: 3 }]);
    expect(frames({ nodes: ['nav-beam'], hidden: true, markers: { items: 1, draws: 1 } }).navNodes).toEqual([0, 0]); // a hidden node is not showing
  });
  it('PASSES with the waypoint showing and acgl2 drawing markers; the same evidence without the option asks nothing about markers', () => {
    const out = frames({ nodes: ['nav-beam', 'nav-label'], markers: { items: 2, draws: 2 } });
    expect(expectZeroVerdict([ev(out)], 2, { expectNavWaypoint: true }).failures).toEqual([]);
    const none = frames({ nodes: [], markers: null });
    expect(expectZeroVerdict([ev(none)], 2).failures).toEqual([]);
  });
  it('FAILS (positive controls) when the waypoint is not showing, when acgl2 reports no marker stats, and when acgl2 queued or drew nothing', () => {
    const notShowing = expectZeroVerdict([ev(frames({ nodes: [], markers: { items: 2, draws: 2 } }))], 2, { expectNavWaypoint: true });
    expect(notShowing.failures.join('\n')).toContain('no nav-beam / nav-ring / nav-label node was visible in frame 0');
    const noStats = expectZeroVerdict([ev(frames({ nodes: ['nav-beam'], markers: null }))], 2, { expectNavWaypoint: true });
    expect(noStats.failures.join('\n')).toContain('acgl2 reported no marker stats in frame 1');
    const queuedNone = expectZeroVerdict([ev(frames({ nodes: ['nav-beam'], markers: { items: 0, draws: 0 } }))], 2, { expectNavWaypoint: true });
    expect(queuedNone.failures.join('\n')).toContain('queued 0 item(s) and made 0 draw(s) in frame 0');
    const queuedNotDrawn = expectZeroVerdict([ev(frames({ nodes: ['nav-beam'], markers: { items: 2, draws: 0 } }))], 2, { expectNavWaypoint: true });
    expect(queuedNotDrawn.ok).toBe(false);
  });
  it('the route task has no backtick, carries the cell and a player-pin indicator, and the teleloc parse reads the scenario line', () => {
    const js = navWaypointTaskJs(0xCE940030, 140, 188, 20);
    expect(js).not.toContain('`');
    expect(js).toContain('cell: ' + 0xCE940030);
    expect(js).toContain('indicator: 1');
    expect(parseTeleloc('@teleloc 0xCE940030 [132 180 20] 1 0 0 0')).toEqual({ cell: 0xCE940030, x: 132, y: 180, z: 20 });
    expect(parseTeleloc('@teleloc 0x01D90105 [-4.5 10 0.005] 1 0 0 0')?.x).toBe(-4.5);
    expect(parseTeleloc('@tele somewhere')).toBeNull();
  });
});
