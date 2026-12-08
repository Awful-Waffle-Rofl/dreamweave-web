/**
 * DreamWeave perf, Round 1 H (dreamweave/world/backdropClip.ts, scene/IndoorView.ts openingsFor / backdropScissor): the indoor frame's landscape backdrop
 * pass, clipped to the openings the viewer sees. What must hold:
 *  - a backdrop draw wholly outside every opening is hidden for the backdrop render only, and restored after it; a draw inside one, a draw the rule cannot
 *    bound (frustumCulled off, children), and the cell pass are untouched;
 *  - the openings are: the outside portals (and portals into cells the flood did not reach), see-through cell surfaces and untextured non-portal polygons
 *    (owner ruling 2026-12-07: no visible change), never a portal into a cell the flood looked through;
 *  - the dry twins tag exactly the set the live rule hides (the scissor's: the draws wholly outside the padded union rectangle) and change nothing else;
 *  - the scissored render clears the whole frame first, scissors only the backdrop render, and puts every state back;
 *  - no clipping at all without portal data or when the near plane leaves the eye's cell;
 *  - a hidden shadow caster stays on the shadow pass's list for that render, and is gone from it after.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  BACKDROP_CLIP_PAD, backdropScissor, boxNdcRect, FULL_VIEW, materialSeesThrough, mergeOpenings, PASS_OUTSIDE, renderIndoorView, seeThroughBoxes,
  type BackdropClipFrame, type CellPortalView, type ClipRect, type IndoorViewContext, type PortalGraph,
} from '../packages/renderer/src/scene/IndoorView.js';
import { BackdropClip, WOULD_CULL_KEY, cullableMesh, meshWorldSphere } from '../packages/renderer/src/dreamweave/world/backdropClip.js';
import { cullHiddenCasters, sunShadowsLive } from '../packages/renderer/src/dreamweave/gfx/shadows/live.js';
import { EnvCellRenderer, finishHoleBoxes, HOLE_BOX_CAP } from '../packages/renderer/src/world/EnvCellRenderer.js';
import { createStubRenderer, GL_COLOR_BUFFER_BIT } from './_harness/stubGl.js';

afterEach(() => { sunShadowsLive.on = false; cullHiddenCasters.length = 0; });

/** Camera at the origin looking down -z, 60 degrees vertical at 2:1. */
const cam = () => { const c = new THREE.PerspectiveCamera(60, 2, 0.1, 1000); c.updateMatrixWorld(); return c; };

/** A square portal 2 m wide in the plane z = `z` (three world), centre x, open to a viewer on the +z side. */
function squarePortal(other: number, z: number, x = 0): CellPortalView {
  const verts = [new THREE.Vector3(x - 1, -1, z), new THREE.Vector3(x + 1, -1, z), new THREE.Vector3(x + 1, 1, z), new THREE.Vector3(x - 1, 1, z)];
  return { other, plane: { nx: 0, ny: 1, nz: 0, d: -z }, requirePositive: true, verts };
}

const geo = new THREE.BoxGeometry(1, 1, 1);
function box(name: string, x: number, y: number, z: number, frustumCulled = true): THREE.Mesh {
  const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
  m.name = name; m.position.set(x, y, z); m.frustumCulled = frustumCulled;
  return m;
}

interface World {
  scene: THREE.Scene;
  cell: THREE.Group;
  backdrop: Record<string, THREE.Mesh>;
}

/** The viewer's cell group 0x101 (one meshed, frustum-culling-off plane) and the backdrop meshes: A ahead, B off to the right, C behind the eye, F above, E uncullable. */
function world(): World {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0.5, 0.6, 0.7);
  const cell = new THREE.Group();
  cell.name = 'envcell_00010101';
  cell.userData.envCellId = 0x00010101;
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial());
  floor.frustumCulled = false; floor.userData.cellGeometry = true;
  cell.add(floor);
  scene.add(cell);
  const backdrop: Record<string, THREE.Mesh> = {
    A: box('A', 0, 0, -10), B: box('B', 6, 0, -10), C: box('C', 0, 0, 10), F: box('F', 0, 12, -10), E: box('E', 6, 1, -10, false),
  };
  const D = box('D', 6, -1, -10);
  D.add(new THREE.Object3D());
  backdrop.D = D;
  for (const m of Object.values(backdrop)) scene.add(m);
  return { scene, cell, backdrop };
}

const baseGraph = (): Map<number, CellPortalView[]> => new Map([[0x101, [squarePortal(0xffff, -4)]]]);
function ctxOf(clip: BackdropClip, over: Partial<IndoorViewContext> = {}): IndoorViewContext {
  return {
    blockKey: 0x0001, cells: new Set([0x101]), playerCellId: 0x00010101, cellAt: () => 0x00010101,
    outsidePortals: [squarePortal(0xffff, -4).verts], viewerCell: 0x101, portalGraph: baseGraph() as PortalGraph, backdropClip: clip, ...over,
  };
}

interface Seen { visible: string[]; tagged: string[]; casters: string[]; scissor: boolean }
/** Runs one indoor frame and records, at the BACKDROP render (the first), which backdrop meshes were drawn / tagged, and the shadow pass's list. */
function frame(w: World, clip: BackdropClip, over: Partial<IndoorViewContext> = {}) {
  const { renderer, stub } = createStubRenderer(200, 100);
  const seen: Seen[] = [];
  const real = renderer.render.bind(renderer);
  const clearsAt: boolean[] = [];
  const realClear = renderer.clear.bind(renderer);
  renderer.clear = (...a: Parameters<typeof renderer.clear>) => { clearsAt.push(renderer.getScissorTest()); realClear(...a); };
  const boxes: number[][] = [];
  const realScissor = renderer.setScissor.bind(renderer);
  renderer.setScissor = ((...a: [number, number, number, number]) => { boxes.push(a); realScissor(...a); }) as typeof renderer.setScissor;
  renderer.render = (sc: THREE.Object3D, c: THREE.Camera) => {
    const names = Object.keys(w.backdrop);
    seen.push({
      visible: names.filter((n) => w.backdrop[n].visible), tagged: names.filter((n) => w.backdrop[n].userData[WOULD_CULL_KEY] === true),
      casters: (cullHiddenCasters as unknown as THREE.Mesh[]).map((m) => m.name), scissor: renderer.getScissorTest(),
    });
    real(sc, c);
  };
  renderIndoorView(renderer, w.scene, cam(), ctxOf(clip, over));
  return { seen, stub, renderer, clearsAt, boxes };
}

const sorted = (a: string[]) => [...a].sort();

describe('the draw cull (?backdropclip=)', () => {
  it('hides exactly the backdrop meshes wholly outside every opening, for the backdrop render only', () => {
    const w = world();
    const clip = new BackdropClip(); clip.clipDebug = true;
    const { seen, renderer } = frame(w, clip);
    // A is ahead, in the doorway's pyramid; B (off to the right), C (behind the eye) and F (above) are outside it; E is uncullable, D has a child.
    expect(sorted(seen[0].visible)).toEqual(['A', 'D', 'E']);
    expect(seen[1].visible, 'the cell pass draws no backdrop mesh').toEqual([]);
    // Restored: everything visible again, the lists empty, nothing tagged.
    expect(Object.values(w.backdrop).every((m) => m.visible)).toBe(true);
    expect(cullHiddenCasters).toHaveLength(0);
    expect(Object.values(w.backdrop).some((m) => WOULD_CULL_KEY in m.userData)).toBe(false);
    expect(renderer.getScissorTest()).toBe(false);
    expect(clip.stats).toMatchObject({ frames: 1, framesBounded: 1, openings: 1, culled: 3 });
    expect(clip.stats.unbounded).toBe(2);
  });

  it('off (the default) touches nothing, and the hook is not asked to begin', () => {
    const w = world();
    const clip = new BackdropClip();
    const { seen } = frame(w, clip);
    expect(sorted(seen[0].visible)).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    expect(clip.stats.frames).toBe(0);
  });

  it('the dry twin tags exactly what the live rule hides and hides nothing', () => {
    const live = new BackdropClip(); live.clipDebug = true;
    const l = frame(world(), live).seen[0];
    const dry = new BackdropClip(); dry.clipDebug = true; dry.clipDry = true;
    const w = world();
    const d = frame(w, dry).seen[0];
    expect(sorted(d.visible)).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    const hidden = ['A', 'B', 'C', 'D', 'E', 'F'].filter((n) => !l.visible.includes(n));
    expect(sorted(d.tagged)).toEqual(sorted(hidden));
    expect(hidden).toEqual(['B', 'C', 'F']);
    // The tags outlive the render (the sweep reads them while it replays the frame) and go at the next expire(), which main.ts calls once per frame.
    expect(sorted(['A', 'B', 'C', 'D', 'E', 'F'].filter((n) => w.backdrop[n].userData[WOULD_CULL_KEY] === true))).toEqual(['B', 'C', 'F']);
    dry.expire();
    expect(Object.values(w.backdrop).some((m) => WOULD_CULL_KEY in m.userData), 'expire() clears them').toBe(false);
  });

  it('a dry frame replaces the previous frame\'s tags (begin expires them), so a mesh that moved into an opening is no longer tagged', () => {
    const w = world();
    const clip = new BackdropClip(); clip.clipDebug = true; clip.clipDry = true;
    frame(w, clip);
    expect(w.backdrop.B.userData[WOULD_CULL_KEY]).toBe(true);
    w.backdrop.B.position.set(0, 0, -9);
    frame(w, clip);
    expect(WOULD_CULL_KEY in w.backdrop.B.userData, 'B now sits in the doorway').toBe(false);
    expect(w.backdrop.C.userData[WOULD_CULL_KEY]).toBe(true);
  });

  it('a see-through cell surface is an opening: what shows through it still draws (owner ruling: no visible change)', () => {
    const w = world();
    const fabric = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 0.1), new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.5 }));
    fabric.position.set(6, 0, -8); fabric.userData.cellGeometry = true; fabric.frustumCulled = false;
    w.cell.add(fabric);
    const clip = new BackdropClip(); clip.clipDebug = true;
    const { seen } = frame(w, clip);
    expect(sorted(seen[0].visible), 'B lies behind the fabric; C and F are still outside every opening').toEqual(['A', 'B', 'D', 'E']);
    expect(clip.stats.openings).toBe(2);
    // An opaque surface of the same size is no opening.
    const w2 = world();
    const wall = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 0.1), new THREE.MeshBasicMaterial());
    wall.position.set(6, 0, -8); wall.userData.cellGeometry = true; wall.frustumCulled = false;
    w2.cell.add(wall);
    const c2 = new BackdropClip(); c2.clipDebug = true;
    expect(sorted(frame(w2, c2).seen[0].visible)).toEqual(['A', 'D', 'E']);
  });

  it('an alpha-tested cell surface (opaque material, alphaTest > 0) is an opening too', () => {
    const w = world();
    const grate = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 0.1), new THREE.MeshBasicMaterial({ alphaTest: 0.5 }));
    grate.position.set(6, 0, -8); grate.userData.cellGeometry = true; grate.frustumCulled = false;
    w.cell.add(grate);
    const clip = new BackdropClip(); clip.clipDebug = true;
    expect(sorted(frame(w, clip).seen[0].visible)).toEqual(['A', 'B', 'D', 'E']);
  });

  it('a polygon the cell does not draw (an untextured, non-portal face: userData.holeBoxes) is an opening', () => {
    const w = world();
    w.cell.userData.holeBoxes = new Float32Array([5, -1, -9, 7, 1, -8]);
    const clip = new BackdropClip(); clip.clipDebug = true;
    expect(sorted(frame(w, clip).seen[0].visible)).toEqual(['A', 'B', 'D', 'E']);
  });

  it('a portal into a cell the flood looked through is not an opening; one into a cell it did not reach is', () => {
    // Portal 2 at x 2.5 leads to 0x102. B stays behind it (ndc x about 0.52).
    const graph = (): PortalGraph => new Map([[0x101, [squarePortal(0xffff, -4), squarePortal(0x102, -4, 2.5)]], [0x102, []]]);
    const w = world();
    const c102 = new THREE.Group(); c102.name = 'envcell_00010102'; c102.userData.envCellId = 0x00010102;
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial()); plane.frustumCulled = false; c102.add(plane);
    w.scene.add(c102);
    const clip = new BackdropClip(); clip.clipDebug = true;
    const flooded = frame(w, clip, { cells: new Set([0x101, 0x102]), portalGraph: graph() });
    expect(sorted(flooded.seen[0].visible), '0x102 draws there in the cell pass: B is behind opaque cell surfaces').toEqual(['A', 'D', 'E']);
    expect(clip.stats.openings).toBe(1);
    // The same portal into a cell outside the PVS (not in the graph): nothing draws there but the backdrop.
    const w2 = world();
    const clip2 = new BackdropClip(); clip2.clipDebug = true;
    const g2 = new Map([[0x101, [squarePortal(0xffff, -4), squarePortal(0x102, -4, 2.5)]]]) as PortalGraph;
    expect(sorted(frame(w2, clip2, { portalGraph: g2 }).seen[0].visible)).toEqual(['A', 'B', 'D', 'E']);
    expect(clip2.stats.openings).toBe(2);
  });

  it('a portal seen from its closed side is an opening even into a flooded cell (the flood did not look through it)', () => {
    const closed = squarePortal(0x102, -4, 2.5);
    closed.requirePositive = false; // the viewer is on the +y side of the plane: this portal needs the other side
    const w = world();
    const c102 = new THREE.Group(); c102.name = 'envcell_00010102'; c102.userData.envCellId = 0x00010102;
    w.scene.add(c102);
    const clip = new BackdropClip(); clip.clipDebug = true;
    const g = new Map([[0x101, [squarePortal(0xffff, -4), closed]], [0x102, []]]) as PortalGraph;
    // 0x102 is in `cells` only because the test says so; the flood does not reach it through a closed-side portal, so it is not in the cell pass.
    const { seen } = frame(w, clip, { cells: new Set([0x101, 0x102]), portalGraph: g });
    expect(sorted(seen[0].visible)).toEqual(['A', 'B', 'D', 'E']);
  });

  it('a portal seen from its closed side is an opening even when the flood reached that cell through another portal', () => {
    const closed = squarePortal(0x102, -4, 2.5);
    closed.requirePositive = false;
    const w = world();
    const c102 = new THREE.Group(); c102.name = 'envcell_00010102'; c102.userData.envCellId = 0x00010102;
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial()); plane.frustumCulled = false; c102.add(plane);
    w.scene.add(c102);
    const clip = new BackdropClip(); clip.clipDebug = true;
    const g = new Map([[0x101, [squarePortal(0xffff, -4), squarePortal(0x102, -4, -2.5), closed]], [0x102, []]]) as PortalGraph;
    const { seen } = frame(w, clip, { cells: new Set([0x101, 0x102]), portalGraph: g });
    // The flood reaches 0x102 through the open portal on the left only; B sits behind the closed one on the right, where nothing but the backdrop draws.
    expect(sorted(seen[0].visible)).toEqual(['A', 'B', 'D', 'E']);
    expect(clip.stats.openings).toBe(2);
  });

  it('release restores every hide itself (the indoor view\'s own restore is a second line)', () => {
    const w = world();
    const clip = new BackdropClip(); clip.clipDebug = true;
    const kids = w.scene.children;
    const f: BackdropClipFrame = { scene: w.scene, camera: cam(), kids, shown: kids.map(() => true), pass: kids.map((k) => (k === w.cell ? -1 : PASS_OUTSIDE)), openings: [{ x0: -0.1, y0: -0.1, x1: 0.1, y1: 0.1 }], union: { x0: -0.1, y0: -0.1, x1: 0.1, y1: 0.1 }, mode: { clip: 1, scissor: 0 } };
    w.scene.updateMatrixWorld();
    const run = clip.begin(f);
    expect(w.backdrop.B.visible).toBe(false);
    run.end();
    expect(w.backdrop.B.visible).toBe(true);
    expect(Object.values(w.backdrop).every((m) => m.visible)).toBe(true);
  });

  it('draws unclipped without portal data, and when the near plane leaves the eye\'s cell', () => {
    for (const over of [{ portalGraph: undefined }, { outsidePortals: undefined }, { cellAt: () => 0 }] as Partial<IndoorViewContext>[]) {
      const w = world();
      const clip = new BackdropClip(); clip.clipDebug = true;
      const { seen } = frame(w, clip, over);
      expect(sorted(seen[0].visible)).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
      expect(clip.stats.framesBounded).toBe(0);
    }
  });

  it('a hidden shadow caster is on the shadow pass\'s list for the backdrop render and off it after', () => {
    const w = world();
    w.backdrop.B.castShadow = true;
    sunShadowsLive.on = true;
    cullHiddenCasters.push(w.backdrop.A as never); // an entry another rule made earlier in the frame stays
    const clip = new BackdropClip(); clip.clipDebug = true;
    const { seen } = frame(w, clip);
    expect(seen[0].casters).toEqual(['A', 'B']);
    expect(cullHiddenCasters.map((m) => (m as unknown as THREE.Mesh).name)).toEqual(['A']);
    expect(clip.stats.castersListed).toBe(1);
  });

  it('the dry tag marks a caster the live rule would hand to the shadow pass', () => {
    const w = world();
    w.backdrop.B.castShadow = true; w.backdrop.C.castShadow = false;
    sunShadowsLive.on = true;
    const clip = new BackdropClip(); clip.clipDebug = true; clip.clipDry = true;
    const { renderer } = createStubRenderer(200, 100);
    const kept: boolean[] = [];
    const orig = renderer.render.bind(renderer);
    let first = true;
    renderer.render = (s: THREE.Object3D, c: THREE.Camera) => { if (first) { kept.push(w.backdrop.B.userData.dwWouldCullCasterKept === true, w.backdrop.C.userData.dwWouldCullCasterKept === true); first = false; } orig(s, c); };
    renderIndoorView(renderer, w.scene, cam(), ctxOf(clip));
    expect(kept).toEqual([true, false]);
    expect(w.backdrop.B.userData.dwWouldCullCasterKept, 'still there after the render, for the sweep').toBe(true);
    clip.expire();
    expect('dwWouldCullCasterKept' in w.backdrop.B.userData).toBe(false);
  });
});

describe('the scissor (?backdropscissor=)', () => {
  it('clears the whole frame first, scissors only the backdrop render to the openings\' union, and restores every state', () => {
    const w = world();
    const clip = new BackdropClip(); clip.scissorDebug = true;
    const { seen, stub, renderer, clearsAt, boxes } = frame(w, clip);
    expect(seen[0].scissor, 'the backdrop render is scissored').toBe(true);
    expect(seen[1].scissor, 'the cell pass is not').toBe(false);
    expect(boxes, 'the backdrop box, then the final restore of the full view').toHaveLength(2);
    expect(boxes[1]).toEqual([0, 0, 200, 100]);
    const [x, y, bw, bh] = boxes[0];
    // The doorway is about x +-0.2165, y +-0.433 in NDC on a 200 x 100 view, padded by 0.02 and a pixel.
    expect(bw).toBeLessThan(60);
    expect(bh).toBeLessThan(60);
    expect(x + bw / 2).toBeCloseTo(100, 0);
    expect(y + bh / 2).toBeCloseTo(50, 0);
    // The first colour clear is the whole-frame one (scissor test off at that moment); three's own per-render clear is off for the scissored render.
    const colour = stub.log.clears.findIndex((m) => (m & GL_COLOR_BUFFER_BIT) !== 0);
    expect(colour).toBe(0);
    expect(clearsAt[0], 'the whole-frame clear ran with the scissor test off').toBe(false);
    // Nothing leaks: the scissor test is off, autoClear and the background are back.
    expect(renderer.getScissorTest()).toBe(false);
    expect(renderer.autoClear).toBe(true);
    expect(w.scene.background).not.toBeNull();
    // The draw cull was not on: every backdrop mesh drew.
    expect(sorted(seen[0].visible)).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
  });

  it('a texture background (or a caller that clears the frame itself) renders the backdrop unscissored', () => {
    const w = world();
    w.scene.background = new THREE.Texture();
    const clip = new BackdropClip(); clip.scissorDebug = true;
    expect(frame(w, clip).seen[0].scissor).toBe(false);
  });

  it('the dry twin tags the draws wholly outside the padded union rectangle and scissors nothing', () => {
    const w = world();
    const clip = new BackdropClip(); clip.scissorDebug = true; clip.scissorDry = true;
    const { seen, boxes } = frame(w, clip);
    expect(boxes).toHaveLength(0);
    expect(seen[0].scissor).toBe(false);
    expect(sorted(seen[0].visible)).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    expect(sorted(seen[0].tagged)).toEqual(['B', 'C', 'F']);
  });

  it('backdropScissor bounds the rectangle grown by the pad and a pixel, and is null for the whole view', () => {
    const size = new THREE.Vector2(200, 100);
    const r: ClipRect = { x0: -0.2, y0: -0.4, x1: 0.2, y1: 0.4 };
    const px = backdropScissor(r, size)!;
    expect(px.x).toBe(Math.floor(((-0.2 - BACKDROP_CLIP_PAD + 1) / 2) * 200) - 1);
    expect(px.x + px.w).toBe(Math.ceil(((0.2 + BACKDROP_CLIP_PAD + 1) / 2) * 200) + 1);
    expect(px.y).toBe(Math.floor(((-0.4 - BACKDROP_CLIP_PAD + 1) / 2) * 100) - 1);
    expect(backdropScissor({ x0: -1, y0: -1, x1: 1, y1: 1 }, size)).toBeNull();
    expect(backdropScissor({ x0: 0.5, y0: 0.5, x1: 0.4, y1: 0.4 }, size)).toBeNull();
  });
});

describe('opening helpers', () => {
  it('materialSeesThrough: blending, alpha test, opacity below 1; not an opaque material', () => {
    expect(materialSeesThrough(new THREE.MeshBasicMaterial())).toBe(false);
    expect(materialSeesThrough(new THREE.MeshBasicMaterial({ transparent: true }))).toBe(true);
    expect(materialSeesThrough(new THREE.MeshBasicMaterial({ alphaTest: 0.4 }))).toBe(true);
    expect(materialSeesThrough(new THREE.MeshBasicMaterial({ opacity: 0.5 }))).toBe(true);
    expect(materialSeesThrough(undefined)).toBe(false);
  });

  it('seeThroughBoxes bounds each see-through material group of a cell mesh and nothing else', () => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 5, 5, 5, 6, 5, 5, 5, 6, 5]), 3));
    g.setIndex([0, 1, 2, 3, 4, 5]);
    g.addGroup(0, 3, 0); g.addGroup(3, 3, 1);
    const m = new THREE.Mesh(g, [new THREE.MeshBasicMaterial(), new THREE.MeshBasicMaterial({ transparent: true })]);
    expect(Array.from(seeThroughBoxes(m)!)).toEqual([5, 5, 5, 6, 6, 5]);
    expect(seeThroughBoxes(new THREE.Mesh(g, new THREE.MeshBasicMaterial()))).toBeNull();
  });

  it('boxNdcRect bounds a box the eye is beside (corners behind it) and answers false for one wholly off screen', () => {
    const c = cam();
    const vp = new THREE.Matrix4().multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse);
    const out: ClipRect = { x0: 0, y0: 0, x1: 0, y1: 0 };
    // A wall beside the eye, half of it behind: it reaches the left edge of the screen.
    expect(boxNdcRect([-3, -1, -20, -2.9, 1, 3], 0, new THREE.Matrix4(), vp, out)).toBe(true);
    expect(out.x0).toBe(-1);
    // In front, small: a tight rectangle inside the view.
    expect(boxNdcRect([-1, -1, -10.5, 1, 1, -9.5], 0, new THREE.Matrix4(), vp, out)).toBe(true);
    expect(out.x1 - out.x0).toBeLessThan(0.5);
    // Far to the side: off screen.
    expect(boxNdcRect([60, -1, -10.5, 62, 1, -9.5], 0, new THREE.Matrix4(), vp, out)).toBe(false);
    void FULL_VIEW;
  });

  it('mergeOpenings joins overlapping rectangles and collapses a crowd into one', () => {
    const r = (x0: number, x1: number): ClipRect => ({ x0, y0: 0, x1, y1: 1 });
    const a = [r(0, 1), r(0.5, 2), r(5, 6)];
    expect(mergeOpenings(a, 3)).toBe(2);
    expect(a.slice(0, 2).map((x) => [x.x0, x.x1]).sort()).toEqual([[0, 2], [5, 6]]);
    const crowd = Array.from({ length: 12 }, (_, i) => r(i * 3, i * 3 + 1));
    expect(mergeOpenings(crowd, 12)).toBe(1);
    expect([crowd[0].x0, crowd[0].x1]).toEqual([0, 34]);
  });

  it('cullableMesh refuses what it cannot bound', () => {
    expect(cullableMesh(box('x', 0, 0, 0))).toBe(true);
    expect(cullableMesh(box('x', 0, 0, 0, false))).toBe(false);
    const withKid = box('x', 0, 0, 0); withKid.add(new THREE.PointLight());
    expect(cullableMesh(withKid)).toBe(false);
    expect(cullableMesh(new THREE.Group())).toBe(false);
    const inst = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial(), 2);
    expect(cullableMesh(inst)).toBe(true);
    const out = new Float64Array(4);
    inst.setMatrixAt(0, new THREE.Matrix4().makeTranslation(0, 0, 0)); inst.setMatrixAt(1, new THREE.Matrix4().makeTranslation(10, 0, 0));
    inst.updateMatrixWorld();
    expect(meshWorldSphere(inst, out)).toBe(true);
    expect(out[3]).toBeGreaterThan(5);
  });

  it('finishHoleBoxes keeps up to the cap and merges the rest into the union box', () => {
    const boxes: number[] = [];
    for (let i = 0; i < HOLE_BOX_CAP; i++) boxes.push(i, 0, 0, i + 1, 1, 1);
    expect(finishHoleBoxes(boxes).length).toBe(HOLE_BOX_CAP * 6);
    boxes.push(100, -2, 0, 101, 3, 1);
    expect(Array.from(finishHoleBoxes(boxes))).toEqual([0, -2, 0, 101, 3, 1]);
  });
});

describe('the hole boxes EnvCellRenderer records', () => {
  const v = (x: number, y: number, z: number) => ({ origin: { x, y, z }, normal: { x: 0, y: 0, z: 1 }, uvs: [{ u: x, v: y }] });
  const cellStruct = () => ({
    vertexArray: { vertices: new Map([[0, v(0, 0, 0)], [1, v(4, 0, 0)], [2, v(4, 4, 0)], [3, v(0, 4, 0)], [4, v(0, 0, 3)], [5, v(4, 0, 3)], [6, v(4, 4, 3)]]) },
    polygons: new Map([
      [10, { stippling: 0, sidesType: 0, vertexIndices: [0, 1, 2, 3], posUVIndices: [0, 0, 0, 0], posSurface: 0 }],
      // a portal (id 11) and a filler face (id 12), both untextured (surface 1)
      [11, { stippling: 0, sidesType: 0, vertexIndices: [0, 1, 5, 4], posUVIndices: [0, 0, 0, 0], posSurface: 1 }],
      [12, { stippling: 0, sidesType: 0, vertexIndices: [1, 2, 6, 5], posUVIndices: [0, 0, 0, 0], posSurface: 1 }],
    ]),
  });
  const renderer = () => {
    const getMaterial = () => new THREE.MeshLambertMaterial();
    // surface type 0: untextured; the default (null) is textured
    const getSurface = (id: number) => (id === 0x08000002 ? { type: 0 } : null);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return new EnvCellRenderer({} as any, {} as any, { getMaterial, getSurface } as any);
  };
  const SURFACES = [0x08000001, 0x08000002];

  it('records the untextured polygons that are not portals, in cell-local three coordinates (AC x, z, y)', () => {
    const group = renderer().buildCellGeometry(cellStruct() as never, SURFACES, new Set([11]));
    expect(Array.from(group.userData.holeBoxes as Float32Array)).toEqual([4, 0, 0, 4, 3, 4]);
  });

  it('records nothing without the portal list (dungeon cells), and a cell with no filler face has none', () => {
    expect(renderer().buildCellGeometry(cellStruct() as never, SURFACES).userData.holeBoxes).toBeUndefined();
    expect(renderer().buildCellGeometry(cellStruct() as never, SURFACES, new Set([11, 12])).userData.holeBoxes).toBeUndefined();
  });
});

describe('the cull never hides what a sampled pixel inside an opening shows (randomised, against brute force)', () => {
  it('no point of a culled sphere projects inside any opening; some meshes are culled and some kept', () => {
    let seed = 12345;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };
    let culledTotal = 0, keptTotal = 0;
    for (let trial = 0; trial < 60; trial++) {
      const camera = new THREE.PerspectiveCamera(40 + rnd() * 50, 1 + rnd(), 0.1, 500);
      camera.position.set((rnd() - 0.5) * 20, (rnd() - 0.5) * 6, (rnd() - 0.5) * 20);
      camera.rotation.set((rnd() - 0.5) * 0.6, rnd() * Math.PI * 2, 0);
      camera.updateMatrixWorld();
      const vp = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      const openings: ClipRect[] = [];
      for (let k = 0; k < 1 + Math.floor(rnd() * 3); k++) { const x = rnd() * 2 - 1, y = rnd() * 2 - 1; openings.push({ x0: x - rnd() * 0.3, y0: y - rnd() * 0.3, x1: x + rnd() * 0.3, y1: y + rnd() * 0.3 }); }
      const scene = new THREE.Scene();
      const meshes: THREE.Mesh[] = [];
      for (let k = 0; k < 40; k++) {
        const r = 0.2 + rnd() * 2;
        const m = new THREE.Mesh(new THREE.SphereGeometry(r, 6, 4), new THREE.MeshBasicMaterial());
        m.position.set((rnd() - 0.5) * 80, (rnd() - 0.5) * 30, (rnd() - 0.5) * 80);
        scene.add(m); meshes.push(m);
      }
      scene.updateMatrixWorld();
      const clip = new BackdropClip(); clip.clipDebug = true; clip.clipDry = true;
      const kids = scene.children;
      const f: BackdropClipFrame = { scene, camera, kids, shown: kids.map(() => true), pass: kids.map(() => PASS_OUTSIDE), openings, union: { x0: -1, y0: -1, x1: 1, y1: 1 }, mode: { clip: 2, scissor: 0 } };
      const run = clip.begin(f);
      const culled = meshes.filter((m) => m.userData[WOULD_CULL_KEY] === true);
      run.end();
      culledTotal += culled.length; keptTotal += meshes.length - culled.length;
      const p = new THREE.Vector4();
      for (const m of culled) {
        const r = (m.geometry as THREE.SphereGeometry).parameters.radius;
        for (let s = 0; s < 150; s++) {
          let x: number, y: number, z: number;
          do { x = rnd() * 2 - 1; y = rnd() * 2 - 1; z = rnd() * 2 - 1; } while (x * x + y * y + z * z > 1);
          p.set(m.position.x + x * r, m.position.y + y * r, m.position.z + z * r, 1).applyMatrix4(vp);
          if (!(p.w > 0)) continue;
          const nx = p.x / p.w, ny = p.y / p.w;
          for (const o of openings) expect(nx >= o.x0 && nx <= o.x1 && ny >= o.y0 && ny <= o.y1, `culled sphere has a point at (${nx.toFixed(3)}, ${ny.toFixed(3)}) inside an opening`).toBe(false);
        }
      }
    }
    expect(culledTotal).toBeGreaterThan(200);
    expect(keptTotal).toBeGreaterThan(20);
  });
});

describe('live and dry agree on one scene (randomised, several disjoint openings)', () => {
  it('the meshes the live clip hides are exactly the ones the dry clip tags; the scissor-dry set is the union rectangle\'s own test (it can differ behind the eye)', () => {
    let seed = 777;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };
    let tagged = 0, kept = 0;
    for (let trial = 0; trial < 80; trial++) {
      const camera = new THREE.PerspectiveCamera(50 + rnd() * 30, 1.2 + rnd() * 0.8, 0.1, 500);
      camera.position.set((rnd() - 0.5) * 10, (rnd() - 0.5) * 3, (rnd() - 0.5) * 10);
      camera.rotation.set((rnd() - 0.5) * 0.4, rnd() * Math.PI * 2, 0);
      camera.updateMatrixWorld();
      const openings: ClipRect[] = [{ x0: -0.8, y0: -0.3, x1: -0.5, y1: 0.3 }, { x0: 0.4, y0: -0.2, x1: 0.8, y1: 0.4 }];
      const union: ClipRect = { x0: -0.8, y0: -0.3, x1: 0.8, y1: 0.4 };
      const scene = new THREE.Scene();
      const meshes: THREE.Mesh[] = [];
      for (let k = 0; k < 60; k++) {
        const m = new THREE.Mesh(new THREE.SphereGeometry(0.3 + rnd() * 1.5, 6, 4), new THREE.MeshBasicMaterial());
        m.position.set((rnd() - 0.5) * 80, (rnd() - 0.5) * 30, (rnd() - 0.5) * 80);
        scene.add(m); meshes.push(m);
      }
      scene.updateMatrixWorld();
      const kids = scene.children;
      const base = { scene, camera, kids, shown: kids.map(() => true), pass: kids.map(() => PASS_OUTSIDE), openings, union };
      const live = new BackdropClip(); const runL = live.begin({ ...base, mode: { clip: 1, scissor: 0 } });
      const hidden = meshes.filter((m) => !m.visible).map((m) => m.id); runL.end();
      const dry = new BackdropClip(); dry.begin({ ...base, mode: { clip: 2, scissor: 0 } });
      const tagClip = meshes.filter((m) => m.userData[WOULD_CULL_KEY] === true).map((m) => m.id); dry.expire();
      expect(hidden.sort()).toEqual(tagClip.sort());
      tagged += tagClip.length; kept += meshes.length - tagClip.length;
    }
    expect(tagged).toBeGreaterThan(300);
    expect(kept).toBeGreaterThan(30);
  });
});

describe('review round (#327): F2 to F5 and the spanning union', () => {
  const kidsOf = (w: World): BackdropClipFrame => {
    const kids = w.scene.children;
    return { scene: w.scene, camera: cam(), kids, shown: kids.map(() => true), pass: kids.map((k) => (k === w.cell ? -1 : PASS_OUTSIDE)), openings: [{ x0: -0.1, y0: -0.1, x1: 0.1, y1: 0.1 }], union: { x0: -0.1, y0: -0.1, x1: 0.1, y1: 0.1 }, mode: { clip: 1, scissor: 0 } };
  };

  it('F2: a throw inside begin() puts back the meshes it already hid, and the error still surfaces', () => {
    const w = world();
    // the LAST scene child is visited after B, C and F are hidden; its bound cannot be computed
    const bad = box('bad', 6, 0, -10);
    const g = new THREE.BoxGeometry(1, 1, 1);
    g.boundingSphere = null;
    g.computeBoundingSphere = () => { throw new Error('no bound'); };
    bad.geometry = g;
    w.scene.add(bad);
    w.scene.updateMatrixWorld();
    const clip = new BackdropClip();
    expect(() => clip.begin(kidsOf(w))).toThrow('no bound');
    expect(Object.values(w.backdrop).every((m) => m.visible), 'nothing stays hidden').toBe(true);
    expect(cullHiddenCasters).toHaveLength(0);
  });

  it('F2: reset() restores hides, drops this clip\'s tags and empties the shadow list', () => {
    const w = world();
    w.backdrop.B.castShadow = true;
    const clip = new BackdropClip();
    w.scene.updateMatrixWorld();
    clip.begin(kidsOf(w));
    expect(w.backdrop.B.visible).toBe(false);
    expect(cullHiddenCasters).toHaveLength(1);
    clip.reset();
    expect(w.backdrop.B.visible).toBe(true);
    expect(cullHiddenCasters).toHaveLength(0);
    const dry = new BackdropClip();
    const f = kidsOf(w); f.mode = { clip: 2, scissor: 0 };
    dry.begin(f);
    expect(w.backdrop.B.userData[WOULD_CULL_KEY]).toBe(true);
    dry.reset();
    expect(WOULD_CULL_KEY in w.backdrop.B.userData).toBe(false);
  });

  it('F3: begin() with no openings keeps everything, live and dry (an empty set must never read as "outside every opening")', () => {
    for (const clipMode of [1, 2] as const) {
      const w = world();
      w.scene.updateMatrixWorld();
      const clip = new BackdropClip();
      const f = kidsOf(w); f.openings = []; f.mode = { clip: clipMode, scissor: clipMode === 2 ? 2 : 0 };
      clip.begin(f).end();
      expect(Object.values(w.backdrop).every((m) => m.visible), `mode ${clipMode}: nothing hidden`).toBe(true);
      expect(Object.values(w.backdrop).some((m) => WOULD_CULL_KEY in m.userData), `mode ${clipMode}: nothing tagged`).toBe(false);
      expect(clip.stats.culled).toBe(0);
    }
  });

  it('F4: a portal into a flooded cell that has no drawn group is still an opening; without the viewer\'s own group the frame is not bounded', () => {
    const graph = (): PortalGraph => new Map([[0x101, [squarePortal(0xffff, -4), squarePortal(0x102, -4, 2.5)]], [0x102, []]]);
    // cell 0x102 is flooded (in `cells`, so the flood reaches it) but its mesh is not in the scene yet
    const w = world();
    const clip = new BackdropClip(); clip.clipDebug = true;
    const missing = frame(w, clip, { cells: new Set([0x101, 0x102]), portalGraph: graph() });
    expect(sorted(missing.seen[0].visible), 'B shows through the undrawn cell\'s doorway in the unclipped frame, so it must draw').toEqual(['A', 'B', 'D', 'E']);
    expect(clip.stats.openings).toBe(2);
    // the viewer's own group missing: nothing to reason from
    const w2 = world();
    w2.scene.remove(w2.cell);
    const clip2 = new BackdropClip(); clip2.clipDebug = true;
    expect(sorted(frame(w2, clip2).seen[0].visible)).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    expect(clip2.stats.framesBounded).toBe(0);
  });

  it('F5: a dry tag the doorway cull set is not deleted by this clip, one the clip created is', () => {
    const w = world();
    w.backdrop.B.userData[WOULD_CULL_KEY] = true; // the doorway cull's tag, set first
    w.backdrop.B.castShadow = true; w.backdrop.B.userData.dwWouldCullCasterKept = true;
    sunShadowsLive.on = true;
    w.scene.updateMatrixWorld();
    const clip = new BackdropClip();
    const f = kidsOf(w); f.mode = { clip: 2, scissor: 0 };
    clip.begin(f);
    expect(w.backdrop.C.userData[WOULD_CULL_KEY], 'the clip tagged C itself').toBe(true);
    clip.expire();
    expect(w.backdrop.B.userData[WOULD_CULL_KEY], 'the doorway cull\'s tag survives').toBe(true);
    expect(w.backdrop.B.userData.dwWouldCullCasterKept).toBe(true);
    expect(WOULD_CULL_KEY in w.backdrop.C.userData, 'its own tag is gone').toBe(false);
  });

  it('F7: two openings at the screen edges whose union spans the view still cull what lies between them', () => {
    const wide = (x0: number, x1: number): CellPortalView => { const p = squarePortal(0xffff, -4); p.verts = [new THREE.Vector3(x0, -3, -4), new THREE.Vector3(x1, -3, -4), new THREE.Vector3(x1, 3, -4), new THREE.Vector3(x0, 3, -4)]; return p; };
    const w = world();
    const clip = new BackdropClip(); clip.clipDebug = true;
    const g = new Map([[0x101, [wide(-6.5, -3.5), wide(3.5, 6.5)]]]) as PortalGraph;
    const { seen } = frame(w, clip, { portalGraph: g });
    expect(clip.stats.framesBounded, 'begin ran although the union spans the view').toBe(1);
    expect(seen[0].visible, 'A sits between the two openings').not.toContain('A');
  });

  it('F7: mergeOpenings turns a crowd far past the cap into one rectangle that covers every member', () => {
    const r: ClipRect[] = Array.from({ length: 40 }, (_, i) => ({ x0: -1 + i * 0.05, y0: -0.5, x1: -1 + i * 0.05 + 0.01, y1: 0.5 }));
    const copy = r.map((x) => ({ ...x }));
    expect(mergeOpenings(r, r.length)).toBe(1);
    for (const c of copy) expect(r[0].x0 <= c.x0 && r[0].x1 >= c.x1 && r[0].y0 <= c.y0 && r[0].y1 >= c.y1).toBe(true);
  });
});
