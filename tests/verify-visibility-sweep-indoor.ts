/**
 * The visibility sweep's indoor replay: a frame drawn by the client's own renderIndoorView (the landscape backdrop, a depth and stencil clear, then the viewer's cells
 * under their clip rectangles) is replayed pass by pass from snapshots, each pass judged against its own depth, the backdrop's draws also against what the cell
 * passes cover, and the pixel controls run over the whole frame. The frames here are drawn by the REAL renderIndoorView (packages/renderer/src/scene/IndoorView.ts)
 * on the depth-model rig (tests/_harness/depthModelGl.ts).
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { renderIndoorView, type IndoorViewContext } from '../packages/renderer/src/scene/IndoorView.ts';
import { createDepthModelRig, type DepthModelRig } from './_harness/depthModelGl.ts';
import type { SweepRound } from '../tools/lib/visibility-sweep-lib.ts';
import { REASON, REASON_SRC, SWEEP_PAGE_SRC, SUBSYSTEM_SRC, judgeCapture, judgeControls, judgePass, judgePixel, splitPasses, type SweepCapture } from '../tools/lib/visibility-sweep-lib.ts';

/** The rig's readback is a handful of pixels: any change counts (the production tolerance is 16 px at 10/255, tested apart). */
const TINY = { n: 0, d: 0 };
interface Api { capture(seq?: number): Promise<SweepCapture>; candidates(spec: unknown): { tested: number; found: Array<Record<string, number>>; errors: string[] }; dispose(): void; state: Record<string, unknown> }
type Install = (renderer: unknown, scene: unknown, next: () => Promise<void>, subsystemSrc: string, reasonSrc: string, options: unknown, deps: unknown) => Promise<Api>;
const compile = (src: string): Install => new Function(`return (${src})`)() as Install;
const mut = (src: string, from: string, to: string): string => {
  const n = src.split(from).length - 1;
  if (n !== 1) throw new Error(`mutation target must occur exactly once, found ${n}: ${from.slice(0, 60)}`);
  return src.replace(from, to);
};

const BLOCK = 0xa9b4;
const CELL1 = 0xa9b40101;
const CELL2 = 0xa9b40102;

/** The image the model drew, as bytes: one pixel per region, the colour winner folded into a byte (the three readback itself is not modelled). */
function fakeReadback(rig: DepthModelRig): void {
  const regions = ['c', 'tr', 'br', 'bl'];
  (rig.renderer as unknown as { readRenderTargetPixels: (...a: unknown[]) => void }).readRenderTargetPixels = (_rt: unknown, _x: unknown, _y: unknown, _w: unknown, _h: unknown, out: unknown) => {
    const o = out as Uint8Array;
    o.fill(0);
    regions.forEach((r, i) => { const n = rig.image.get(r) ?? ''; let h = 0; for (let k = 0; k < n.length; k++) h = (h * 31 + n.charCodeAt(k)) & 255; o[i * 4] = h; o[i * 4 + 1] = n.length; });
  };
}

interface Tent { rig: DepthModelRig; host: { drawWorld: () => void }; ctx: IndoorViewContext }
/** The owner's tent in miniature: outdoors, a tree in front of a wall of the tent (covered by it) and terrain seen through the doorway; indoors, the tent wall and a stool. */
function tent(opts: { second?: boolean; backdrop?: boolean; timer?: boolean; disjoint?: boolean; punch?: boolean } = {}): Tent {
  const rig = createDepthModelRig({ timer: opts.timer, disjoint: opts.disjoint });
  rig.mesh('terrainpool', { depth: 0.6, px: 'tr' }, 1);
  rig.mesh('server_tree', { depth: 0.3, px: 'c' }, 2);
  rig.mesh('server_near', { depth: 0.2, px: 'br' }, 3);
  rig.mesh('server_far', { depth: 0.7, px: 'br' }, 4);
  const wall = rig.mesh('envcell_a9b40101', { depth: 0.25, px: 'c' }, 5); wall.userData.envCellId = CELL1;
  // a punch-clipped cell material (PortalPunch.setCellStencilClip): drawn only where the stencil holds the punch bit, which the cell pass clears the whole frame to
  const clip = opts.punch ? new THREE.MeshBasicMaterial({ stencilWrite: true, stencilWriteMask: 0, stencilRef: 0x80, stencilFuncMask: 0x80, stencilFunc: THREE.EqualStencilFunc }) : undefined;
  const stool = rig.mesh('server_stool', { depth: 0.1, px: 'c' }, 6, clip); stool.userData.objCellId = CELL1;
  const cells = new Set([0x101]);
  const ctx: IndoorViewContext = { blockKey: BLOCK, cells, playerCellId: CELL1, cellAt: () => CELL1 };
  if (opts.second) {
    cells.add(0x102);
    const lamp = rig.mesh('server_lamp', { depth: 0.15, px: 'tr' }, 7); lamp.userData.objCellId = CELL2;
    lamp.scale.set(4, 4, 4);
    // cell 0x102 draws only inside the upper right quarter of the screen
    ctx.cellClip = new Map([[0x102, { x0: 0.5, y0: 0.5, x1: 1, y1: 1 }]]);
  }
  if (opts.backdrop === false) ctx.outsidePortals = [];
  const host = { drawWorld: () => renderIndoorView(rig.renderer as never, rig.scene, rig.camera, ctx) };
  return { rig, host, ctx };
}

async function setup(t: Tent, opts: Record<string, unknown> = {}, src = SWEEP_PAGE_SRC, deps: Record<string, unknown> = {}): Promise<Api> {
  const next = () => t.rig.frame(() => t.host.drawWorld());
  return compile(src)(t.rig.renderer, t.rig.scene, next, SUBSYSTEM_SRC, REASON_SRC, { shadowFrames: 2, pixel: false, tolN: 0, tolD: 0, ...opts }, { RenderTarget: THREE.WebGLRenderTarget, frameHost: t.host, indoorView: () => true, ...deps });
}

const seenIn = (cap: SweepCapture, pass: number): Map<string, number> => {
  const m = new Map<string, number>();
  for (const r of cap.rounds[pass].rows) m.set(cap.newObjects[r[0]].n, r[2]);
  return m;
};

describe('indoor replay: the passes of the client\'s own frame', () => {
  it('a frame with a backdrop is two passes (landscape, then the viewer\'s cells), each replayed with its own draws, its draw counts and no replay mismatch', async () => {
    const t = tent();
    const api = await setup(t);
    const cap = await api.capture();
    expect(cap.indoorFrame).toBe(true);
    expect(cap.rounds.map((r) => r.pass!.kind)).toEqual(['backdrop', 'cell']);
    expect(cap.rounds.map((r) => r.pass!.index)).toEqual([0, 1]);
    // what the GAME drew in each pass, controls excluded: 4 outdoor objects and the rig's own plain mesh, 2 indoor ones
    expect(cap.rounds.map((r) => r.pass!.draws)).toEqual([5, 2]);
    expect(cap.rounds.map((r) => r.fidelity.mismatch)).toEqual([0, 0]);
    expect(cap.rounds.map((r) => r.fidelity.real === r.fidelity.seq)).toEqual([true, true]);
    expect([...seenIn(cap, 0).keys()].sort()).toEqual(['server_far', 'server_near', 'server_tree', 'terrainpool', 'vis_plain']);
    expect([...seenIn(cap, 1).keys()].sort()).toEqual(['envcell_a9b40101', 'server_stool']);
    expect(judgeCapture(cap)).toEqual([]);
    expect(judgeControls(cap.rounds[0].controls)).toEqual([]);
    expect(cap.rounds[1].hasControls).toBe(true);
    expect(judgeControls(cap.rounds[1].controls)).toEqual([]);
    api.dispose();
  });
  it('the per-pass counts name the subsystems of the draws (draws and triangles by category)', async () => {
    const t = tent();
    const api = await setup(t);
    const cap = await api.capture();
    const bySub = (i: number) => Object.fromEntries(cap.rounds[i].pass!.bySub.map(([k, d, tr]) => [k, [d, tr]]));
    expect(bySub(0)).toEqual({ 'terrain-base': [1, 12], 'server-object': [3, 36], 'other:vis_plain': [1, 1] });
    expect(bySub(1)).toEqual({ 'env-cell': [1, 12], 'server-object': [1, 12] });
    expect(cap.rounds[0].pass!.tris).toBe(49);
    api.dispose();
  });
  it('no backdrop (no outside portal in view): the frame is one cell pass, replayed on its own', async () => {
    const t = tent({ backdrop: false });
    const api = await setup(t);
    const cap = await api.capture();
    expect(cap.rounds.map((r) => r.pass!.kind)).toEqual(['cell']);
    expect(cap.rounds[0].cover).toBe('n/a');
    expect(judgeCapture(cap)).toEqual([]);
    api.dispose();
  });
});

describe('would-cull tags reach the rows', () => {
  it('a plain tag sets the tagged bit (16) alone; a kept-caster tag sets tagged AND casterKept (48), never casterKept alone (F1)', async () => {
    const t = tent();
    const tree = t.rig.scene.getObjectByName('server_tree')!; tree.userData.dwWouldCull = true;
    const near = t.rig.scene.getObjectByName('server_near')!; near.userData.dwWouldCull = true; near.userData.dwWouldCullCasterKept = true;
    const api = await setup(t);
    const cap = await api.capture();
    const flagOf = (name: string): number => cap.rounds[0].rows.find((r) => cap.newObjects[r[0]].n === name)![3];
    expect(flagOf('server_tree') & 48, 'a plain tag').toBe(16);
    expect(flagOf('server_near') & 48, 'a kept-caster tag carries both bits').toBe(48);
    expect(flagOf('terrainpool') & 48, 'untagged').toBe(0);
    api.dispose();
  });
});

describe('indoor replay: what the viewer\'s cells cover', () => {
  it('a backdrop draw that is visible in its own pass but lies under the tent wall is waste (covered), and the doorway terrain is not', async () => {
    const t = tent();
    const api = await setup(t);
    const cap = await api.capture();
    const back = seenIn(cap, 0);
    expect(back.get('server_tree'), 'visible in the backdrop pass, covered by the wall in the final image').toBe(REASON.covered);
    expect(back.get('terrainpool'), 'the doorway: nothing of the cells is over it').toBe(REASON.visible);
    expect(back.get('server_far'), 'hidden by another outdoor object inside the backdrop pass').toBe(REASON.objects);
    expect(back.get('server_near')).toBe(REASON.visible);
    expect(cap.rounds[0].cover).toBe('ok');
    const cell = seenIn(cap, 1);
    expect(cell.get('server_stool')).toBe(REASON.visible);
    expect(cell.get('envcell_a9b40101'), 'the wall is behind the stool in the same pixels').toBe(REASON.objects);
    api.dispose();
  });
  it('MUTATION: without the cover stage the covered tree reads visible', async () => {
    const t = tent();
    const src = mut(SWEEP_PAGE_SRC, "      for (const c of cells) go(c, 'KC');\n", "");
    const api = await setup(t, {}, src);
    const cap = await api.capture();
    expect(seenIn(cap, 0).get('server_tree')).toBe(REASON.visible);
    api.dispose();
  });
  it('a cell held to a scissor rectangle covers only inside it: the lamp covers the terrain behind it, the pass carries no control meshes', async () => {
    const t = tent({ second: true });
    const api = await setup(t);
    const cap = await api.capture();
    expect(cap.rounds.map((r) => r.pass!.kind)).toEqual(['backdrop', 'cell', 'cell']);
    expect(cap.rounds[1].pass!.scissor).toBeNull();
    expect(cap.rounds[2].pass!.scissor).not.toBeNull();
    expect(cap.rounds[2].hasControls).toBe(false);
    expect(seenIn(cap, 2).get('server_lamp')).toBe(REASON.visible);
    expect(seenIn(cap, 0).get('terrainpool'), 'the lamp (scissored, upper right) is over the terrain').toBe(REASON.covered);
    expect(cap.rounds.map((r) => r.fidelity.mismatch)).toEqual([0, 0, 0]);
    expect(judgeCapture(cap)).toEqual([]);
    api.dispose();
  });
  it('MUTATION: a replay that ignores the pass scissor reads a clipped-out draw visible', async () => {
    const moved = (): Tent => {
      const t = tent({ second: true });
      // the lamp now lies in the lower right, outside the rectangle its cell is held to: the frame draws it nowhere
      (t.rig.scene.children.find((c) => c.name === 'server_lamp')!.userData.m as { px: string }).px = 'br';
      return t;
    };
    const good = await setup(moved());
    const capGood = await good.capture();
    expect(seenIn(capGood, 2).get('server_lamp'), 'scissored out in the frame').not.toBe(REASON.visible);
    good.dispose();
    const src = mut(mut(SWEEP_PAGE_SRC, "if (S.rt) { S.rt.scissorTest = !!sn.scissor;", "if (S.rt) { S.rt.scissorTest = false;"), "const scissored = !!(S.curPass && S.curPass.scissor);", "const scissored = false;");
    const bad = await setup(moved(), {}, src);
    const capBad = await bad.capture();
    expect(seenIn(capBad, 2).get('server_lamp'), 'mutant: the replay draws it').toBe(REASON.visible);
    bad.dispose();
  });
});

describe('indoor replay: the state each pass had', () => {
  it('the cell pass\'s stencil clear value (the punch bit) is in force in its replay: a punch-clipped draw is seen where the game drew it', async () => {
    const api = await setup(tent({ punch: true }));
    const cap = await api.capture();
    expect(seenIn(cap, 1).get('server_stool')).toBe(REASON.visible);
    expect(cap.rounds.map((r) => r.fidelity.mismatch)).toEqual([0, 0]);
    api.dispose();
  });
  it('MUTATION: a replay that leaves the stencil clear value at 0 loses the punch-clipped draw', async () => {
    const src = mut(SWEEP_PAGE_SRC, "    if (origSetClear) origSetClear.call(stencilBuf, sn.stencil);\n    S.curPass = sn;", "    S.curPass = sn;");
    const api = await setup(tent({ punch: true }), {}, src);
    const cap = await api.capture();
    expect(seenIn(cap, 1).get('server_stool')).not.toBe(REASON.visible);
    api.dispose();
  });
  it('MUTATION: a replay that leaves every child as the frame ended (not as the pass had them) does not line up with the game\'s draws', async () => {
    const src = mut(SWEEP_PAGE_SRC, "kids[i].visible = sn.vis[i] === 1; }", "}");
    const api = await setup(tent(), {}, src);
    const cap = await api.capture();
    expect(cap.rounds.some((r) => r.fidelity.mismatch > 0 || r.fidelity.real !== r.fidelity.seq)).toBe(true);
    expect(judgeCapture(cap).join(' ')).toContain('unjudged');
    api.dispose();
  });
});

describe('indoor replay: a draw hidden for the backdrop render only', () => {
  /** The backdrop clip (Round 1 H) hides a NESTED backdrop mesh before the backdrop render and restores it right after, so it is visible again by the time the replay runs. */
  async function hiddenNested(src = SWEEP_PAGE_SRC): Promise<{ cap: SweepCapture; api: Api }> {
    const t = tent();
    const far = t.rig.scene.children.find((c) => c.name === 'server_far')!;
    const group = new THREE.Group();
    group.name = 'landblock_group';
    t.rig.scene.add(group);
    group.add(far);
    let calls = 0;
    const draw = t.host.drawWorld;
    t.host.drawWorld = () => { calls = 0; draw(); };
    const api = await setup(t, {}, src);
    const live = t.rig.renderer.render.bind(t.rig.renderer);
    // installed AFTER the sweep's own wrapper, so it encloses it as the hook's hide encloses the game's render
    t.rig.renderer.render = ((sc: THREE.Object3D, cam: THREE.Camera) => {
      if (calls++ !== 0) { live(sc, cam); return; }
      far.visible = false;
      try { live(sc, cam); } finally { far.visible = true; }
    }) as typeof t.rig.renderer.render;
    return { cap: await api.capture(), api };
  }
  it('the replay hides it again: the backdrop pass lines up with the game\'s own draws and does not list it', async () => {
    const { cap, api } = await hiddenNested();
    expect(cap.rounds[0].pass!.kind).toBe('backdrop');
    expect([...seenIn(cap, 0).keys()].sort()).toEqual(['server_near', 'server_tree', 'terrainpool', 'vis_plain']);
    expect(cap.rounds[0].pass!.draws).toBe(4);
    expect(cap.rounds.map((r) => r.fidelity.mismatch)).toEqual([0, 0]);
    expect(judgeCapture(cap)).toEqual([]);
    api.dispose();
  });
  it('MUTATION: a snapshot of the top level only replays the restored draw, and the pass no longer lines up', async () => {
    const src = mut(SWEEP_PAGE_SRC, "    for (let i = 0; i < kids.length; i++) if (vis[i] === 1) walkHidden(kids[i]);\n", "");
    const { cap, api } = await hiddenNested(src);
    expect(judgeCapture(cap).join(' ')).toMatch(/replay draw count|unjudged|mismatch/);
    api.dispose();
  });
});

describe('indoor replay: unjudged passes are reported with their counts, not dropped and not fatal', () => {
  it('one broken pass is unjudged with the game\'s draw and triangle counts; the pose keeps its other pass; most of the frame unjudged fails the pose', async () => {
    const api = await setup(tent());
    const cap = await api.capture();
    api.dispose();
    expect(splitPasses(cap).unjudged).toEqual([]);
    const broken: SweepCapture = { ...cap, rounds: [cap.rounds[0], { ...cap.rounds[1], fidelity: { ...cap.rounds[1].fidelity, mismatch: 3 } }] };
    const sp = splitPasses(broken);
    expect(sp.judged.length).toBe(1);
    expect(sp.unjudged).toHaveLength(1);
    expect(sp.unjudged[0]).toMatchObject({ index: 1, kind: 'cell', draws: 2, tris: 24 });
    expect(sp.unjudged[0].reason).toContain('replay mismatch');
    expect(sp.passes.map((p) => p.judged)).toEqual([true, false]);
    expect(judgeCapture(broken), '2 of 7 draws unjudged: the pose stands').toEqual([]);
    const worse: SweepCapture = { ...broken, rounds: [{ ...cap.rounds[0], fidelity: { ...cap.rounds[0].fidelity, mismatch: 1 } }, broken.rounds[1]] };
    expect(judgeCapture(worse).join(' ')).toContain('unjudged passes');
  });
  it('a pass with a failing control, an unanswered query or a bad cover stage is unjudged; a scissored pass is not asked for controls', async () => {
    const api = await setup(tent({ second: true }));
    const cap = await api.capture();
    api.dispose();
    const r = cap.rounds;
    expect(judgePass(r[2])).toEqual([]);
    expect(judgePass({ ...r[1], controls: { ...r[1].controls, vc_control_pp_far: { n: 1, f: 1, c: 1 } } }).join(' ')).toContain('vc_control_pp_far');
    expect(judgePass({ ...r[2], controls: {} })).toEqual([]);
    expect(judgePass({ ...r[1], unresolved: 2 })).toEqual(['2 draws had no answer']);
    expect(judgePass({ ...r[0], cover: 'mismatch' })).toEqual(['the cover stage did not line up with the cell passes']);
  });
});

describe('indoor replay: the pixel controls run over the whole frame', () => {
  it('hiding the covered backdrop draws (the whole zero set) leaves the final image alone, and hiding a visible draw changes it', async () => {
    const t = tent();
    fakeReadback(t.rig);
    const api = await setup(t, { pixel: true });
    const cap = await api.capture();
    const px = cap.round.pixel!;
    expect(px.deterministic).toBe(0);
    expect(px.negative!.count, 'tree, far and the wall are the zeros').toBeGreaterThanOrEqual(2);
    expect(px.negative!.diff).toBe(0);
    expect(px.positive!.diff).toBeGreaterThan(0);
    expect(judgePixel(px, TINY)).toEqual([]);
    api.dispose();
  });
  it('POSITIVE CANDIDATES: when the largest visible mesh changes nothing, the next one is tried and every try is recorded', async () => {
    const t = tent();
    fakeReadback(t.rig);
    (t.rig.scene.children.find((c) => c.name === 'server_tree') as THREE.Mesh).scale.set(6, 6, 6);
    const src = mut(SWEEP_PAGE_SRC, "      for (const c of cells) go(c, 'KC');\n", "");
    const api = await setup(t, { pixel: true }, src);
    const px = (await api.capture()).round.pixel!;
    expect(px.positive!.tried![0].name).toBe('server_tree');
    expect(px.positive!.tried![0].diff).toBe(0);
    expect(px.positive!.tried!.length).toBeGreaterThan(1);
    expect(px.positive!.diff, 'a later candidate changed the image').toBeGreaterThan(0);
    api.dispose();
  });
  it('MUTATION: a covered draw wrongly read visible is caught by the positive control (the image does not change when it is hidden)', async () => {
    const t = tent();
    fakeReadback(t.rig);
    // the tree is the biggest visible draw in the mutant: hiding it changes nothing in the final image
    (t.rig.scene.children.find((c) => c.name === 'server_tree') as THREE.Mesh).scale.set(6, 6, 6);
    const src = mut(SWEEP_PAGE_SRC, "      for (const c of cells) go(c, 'KC');\n", "");
    // one try: the strict form of the control (the default tries a few candidates and is proven in the lib tests)
    const api = await setup(t, { pixel: true, posTries: 1 }, src);
    const px = (await api.capture()).round.pixel!;
    expect(px.positive!.name).toBe('server_tree');
    expect(px.positive!.diff).toBe(0);
    expect(judgePixel(px, TINY).join(' ')).toContain('changed 0 pixels');
    api.dispose();
  });
});

describe('indoor replay: GPU time per pass', () => {
  it('each pass and the frame carry the timer query\'s answer when the extension exists', async () => {
    const t = tent({ timer: true });
    const api = await setup(t);
    const cap = await api.capture();
    expect(cap.gpu.status).toBe('ok');
    expect(cap.rounds.map((r) => r.pass!.gpuMs)).toEqual([1.5, 1.5]);
    expect(cap.gpu.frameMs).toBe(3);
    expect(cap.gpu.medianMs).toBe(3);
    api.dispose();
  });
  it('without EXT_disjoint_timer_query_webgl2 it says unavailable, never zero', async () => {
    const t = tent();
    const api = await setup(t);
    const cap = await api.capture();
    expect(cap.gpu).toEqual({ status: 'unavailable', frameMs: null, medianMs: null, frames: 0 });
    expect(cap.rounds.map((r) => r.pass!.gpuMs)).toEqual([null, null]);
    api.dispose();
  });
  it('a disjoint GPU is reported as disjoint and its numbers are dropped', async () => {
    const t = tent({ timer: true, disjoint: true });
    const api = await setup(t);
    const cap = await api.capture();
    expect(cap.gpu.status).toBe('disjoint');
    expect(cap.gpu.frameMs).toBeNull();
    api.dispose();
  });
  it('MUTATION: ignoring the disjoint flag would report a number from a disjoint GPU', async () => {
    const t = tent({ timer: true, disjoint: true });
    const src = mut(SWEEP_PAGE_SRC, "      if (disjoint) { r.ms = -4; continue; }\n", "");
    const api = await setup(t, {}, src);
    const cap = await api.capture();
    expect(cap.gpu.status).toBe('ok');
    api.dispose();
  });
});

describe('indoor candidates: the env cells of the outdoor collision world', () => {
  /** An outdoor collision world with three env cells: a tent 10 m away (floor 55.7), a hall 30 m away whose centre is in a pillar (a point 1.5 m off is free), a cell 200 m away. */
  const world = () => {
    const cells = new Map<number, { cellBox: { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number } }>([
      [0xa1a40165, { cellBox: { minX: 8010, maxX: 8020, minY: 7990, maxY: 8000, minZ: 55.7, maxZ: 58 } }],
      [0xa1a40166, { cellBox: { minX: 8030, maxX: 8050, minY: 7990, maxY: 8010, minZ: 60, maxZ: 64 } }],
      [0xa1a40167, { cellBox: { minX: 8200, maxX: 8210, minY: 8000, maxY: 8010, minZ: 50, maxZ: 53 } }],
    ]);
    const asked: number[][] = [];
    const oc = {
      envCells: cells,
      getFloorHeight: (x: number, z: number, from: number) => {
        asked.push([x, z, from]);
        if (x >= 8030 && x <= 8050 && Math.abs(x - 8040) < 0.5 && Math.abs(z - 8000) < 0.5) return null; // the pillar at the hall's centre
        return from - 1.0;
      },
      findCellContaining: (_x: number, _z: number, _y: number, preferred: number) => preferred,
    };
    return { oc, asked };
  };
  const withWorld = async (oc: unknown, run: (api: Api) => void): Promise<void> => {
    const t = tent();
    const api = await setup(t);
    const g = globalThis as unknown as { window?: unknown };
    const prev = g.window;
    g.window = { __ac: { outdoorCollision: oc } };
    try { run(api); } finally { g.window = prev; api.dispose(); }
  };
  it('lists each env cell within the radius at its centre, standing on the floor, with the landblock-local position the @teleloc wants', async () => {
    const { oc } = world();
    await withWorld(oc, (api) => {
      const out = api.candidates({ kind: 'indoor', cx: 8000, cz: 8000, radius: 60 });
      expect(out.tested, 'the cell 200 m away is not tested').toBe(2);
      const tentC = out.found.find((c) => c.cell === 0xa1a40165)!;
      expect(tentC).toMatchObject({ x: 8015, z: 7995, y: 55.7, indoor: 1, road: 0, slope: 0 });
      expect(tentC.lx).toBeCloseTo(8015 - 0xa1 * 192, 6);
      expect(tentC.ly).toBeCloseTo(7995 - 0xa4 * 192, 6);
    });
  });
  it('a centre with no floor (a pillar) falls back to a point 1.5 m off; a cell with no standing point at all is dropped', async () => {
    const { oc } = world();
    await withWorld(oc, (api) => {
      const hall = api.candidates({ kind: 'indoor', cx: 8000, cz: 8000, radius: 60 }).found.find((c) => c.cell === 0xa1a40166)!;
      expect(hall).toMatchObject({ x: 8041.5, z: 8000, y: 60 });
    });
    const dead = { ...world().oc, getFloorHeight: () => null };
    await withWorld(dead, (api) => {
      const out = api.candidates({ kind: 'indoor', cx: 8000, cz: 8000, radius: 60 });
      expect(out.tested).toBe(2);
      expect(out.found).toEqual([]);
    });
  });
  it('a floor far from the cell\'s own vertices (another storey) is not a standing point, and a point the cell does not contain is skipped', async () => {
    const { oc } = world();
    const odd = { ...oc, getFloorHeight: () => 70, findCellContaining: () => 0 };
    await withWorld(odd, (api) => { expect(api.candidates({ kind: 'indoor', cx: 8000, cz: 8000, radius: 60 }).found).toEqual([]); });
    const other = { ...oc, findCellContaining: () => 0xa1a40999 };
    await withWorld(other, (api) => { expect(api.candidates({ kind: 'indoor', cx: 8000, cz: 8000, radius: 60 }).found).toEqual([]); });
  });
  it('a build with no envCells map answers nothing and says why', async () => {
    await withWorld({}, (api) => {
      const out = api.candidates({ kind: 'indoor', cx: 0, cz: 0, radius: 60 });
      expect(out.found).toEqual([]);
      expect(out.errors.join(' ')).toContain('no envCells');
    });
  });
});

describe('review follow-ups: ghost occluder, timer on a throwing render, unanswered cover query', () => {
  /** The reviewer's probe: the tent plus an invisible (colorWrite false) depth writer in the viewer's cell over the doorway terrain. */
  const ghostTent = (): Tent => {
    const t = tent();
    const ghost = t.rig.mesh('server_ghost', { depth: 0.05, px: 'tr' }, 8, new THREE.MeshBasicMaterial({ colorWrite: false }));
    ghost.userData.objCellId = CELL1;
    return t;
  };
  it('T1: a cell draw that writes no colour covers nothing: the doorway terrain behind it stays visible (and its own verdict is not "covered")', async () => {
    const api = await setup(ghostTent());
    const cap = await api.capture();
    const back = seenIn(cap, 0);
    expect(back.get('terrainpool'), 'seen through the invisible occluder in the game\'s frame').toBe(REASON.visible);
    expect(back.get('server_tree'), 'a real wall still covers').toBe(REASON.covered);
    expect(cap.rounds[0].cover).toBe('ok');
    api.dispose();
  });
  it('T1 MUTATION: without the colorWrite term the invisible occluder reads as cover (the probe\'s false "covered")', async () => {
    const src = mut(SWEEP_PAGE_SRC, " || m.colorWrite === false) return undefined;\n      runNear(", ") return undefined;\n      runNear(");
    const api = await setup(ghostTent(), {}, src);
    const cap = await api.capture();
    expect(seenIn(cap, 0).get('terrainpool')).toBe(REASON.covered);
    api.dispose();
  });
  it('T4: a render() that throws closes the TIME_ELAPSED query, so the next timed pass still gets its time', async () => {
    const t = tent({ timer: true });
    const api = await setup(t);
    const boom = t.rig.mesh('server_boom', { depth: 0.9, px: 'bl' }, 9);
    let armed = true;
    boom.onBeforeRender = () => { if (armed) throw new Error('game render failed'); };
    (api.state as { armed: boolean }).armed = true;
    expect(() => t.rig.renderer.render(t.rig.scene, t.rig.camera)).toThrow('game render failed');
    expect((api.state as { timerOpen: boolean }).timerOpen, 'the query was ended on the throw path').toBe(false);
    armed = false;
    (api.state as { armed: boolean }).armed = false;
    const cap = await api.capture();
    expect(cap.gpu.status).toBe('ok');
    api.dispose();
  });
  it('T4 MUTATION: without the catch the failed render leaves the query open', async () => {
    const t = tent({ timer: true });
    const src = mut(SWEEP_PAGE_SRC, "catch (re) { if (tq) timerEnd(tq, 'x' + S.mainRenders); throw re; }", "catch (re) { throw re; }");
    const api = await setup(t, {}, src);
    const boom = t.rig.mesh('server_boom', { depth: 0.9, px: 'bl' }, 9);
    boom.onBeforeRender = () => { throw new Error('game render failed'); };
    (api.state as { armed: boolean }).armed = true;
    expect(() => t.rig.renderer.render(t.rig.scene, t.rig.camera)).toThrow('game render failed');
    expect((api.state as { timerOpen: boolean }).timerOpen).toBe(true);
    api.dispose();
  });
  it('T5: a cover query that never got a query object (-3) is counted unresolved, not silently visible', async () => {
    const forced = mut(SWEEP_PAGE_SRC, "else if (!d.infra) queried(d, 'k', false, d.elig ? EQUAL : undefined, undefined, camera, scene, geometry, group);", "else if (!d.infra) d.k = -3;");
    const api = await setup(tent(), {}, forced);
    const cap = await api.capture();
    expect(cap.rounds[0].unresolved).toBeGreaterThan(0);
    expect(judgePass(cap.rounds[0]).join(' ')).toContain('had no answer');
    api.dispose();
    const old = mut(forced, "(d.f === 1 && (d.k === -1 || d.k === -3))", "(d.f === 1 && d.k === -1)");
    const api2 = await setup(tent(), {}, old);
    const cap2 = await api2.capture();
    expect(cap2.rounds[0].unresolved, 'MUTATION: the old test misses -3').toBe(0);
    api2.dispose();
  });
});
