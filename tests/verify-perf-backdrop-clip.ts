/**
 * DreamWeave perf, Round 1 H (dreamweave/world/backdropClip.ts, scene/IndoorView.ts openingsFor): the indoor frame's landscape backdrop
 * pass, clipped to the openings the viewer sees. What must hold:
 *  - a backdrop draw wholly outside every opening is hidden for the backdrop render only, and restored after it; a draw inside one, a draw the rule cannot
 *    bound (frustumCulled off, children), and the cell pass are untouched;
 *  - the openings are: the outside portals (and portals into cells the flood did not reach), see-through cell surfaces and untextured non-portal polygons
 *    (owner ruling 2026-12-07: no visible change), never a portal into a cell the flood looked through;
 *  - the dry twin tags exactly the set the live rule hides and changes nothing else;
 *  - no clipping at all without portal data or when the near plane leaves the eye's cell;
 *  - a hidden shadow caster stays on the shadow pass's list for that render, and is gone from it after.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  BACKDROP_CLIP_PAD, backdropTrace, boxNdcRect, cellPortalGraph, FULL_VIEW, materialSeesThrough, mergeOpenings, openingsFor, openingStats, PASS_OUTSIDE, renderIndoorView, seeThroughBoxes,
  type BackdropClipFrame, type CellPortalData, type CellPortalView, type ClipRect, type IndoorViewContext, type PortalGraph,
} from '../packages/renderer/src/scene/IndoorView.js';
import { BackdropClip, WOULD_CULL_KEY, backdropClipHook, cullableMesh, meshWorldSphere, modeIndex, startWorldFrame } from '../packages/renderer/src/dreamweave/world/backdropClip.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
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

interface Seen { visible: string[]; tagged: string[]; casters: string[] }
/** Runs one indoor frame and records, at the BACKDROP render (the first), which backdrop meshes were drawn / tagged, and the shadow pass's list. */
function frame(w: World, clip: BackdropClip, over: Partial<IndoorViewContext> = {}) {
  const { renderer, stub } = createStubRenderer(200, 100);
  const seen: Seen[] = [];
  const real = renderer.render.bind(renderer);
  renderer.render = (sc: THREE.Object3D, c: THREE.Camera) => {
    const names = Object.keys(w.backdrop);
    seen.push({
      visible: names.filter((n) => w.backdrop[n].visible), tagged: names.filter((n) => w.backdrop[n].userData[WOULD_CULL_KEY] === true),
      casters: (cullHiddenCasters as unknown as THREE.Mesh[]).map((m) => m.name),
    });
    real(sc, c);
  };
  renderIndoorView(renderer, w.scene, cam(), ctxOf(clip, over));
  return { seen, stub, renderer };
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
    const f: BackdropClipFrame = { scene: w.scene, camera: cam(), kids, shown: kids.map(() => true), pass: kids.map((k) => (k === w.cell ? -1 : PASS_OUTSIDE)), pvs: kids.map(() => false), openings: [{ x0: -0.1, y0: -0.1, x1: 0.1, y1: 0.1 }], mode: { clip: 1, skipEmpty: false, backPortals: false } };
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
      const f: BackdropClipFrame = { scene, camera, kids, shown: kids.map(() => true), pass: kids.map(() => PASS_OUTSIDE), pvs: kids.map(() => false), openings, mode: { clip: 2, skipEmpty: false, backPortals: false } };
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
  it('the meshes the live clip hides are exactly the ones the dry clip tags', () => {
    let seed = 777;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };
    let tagged = 0, kept = 0;
    for (let trial = 0; trial < 80; trial++) {
      const camera = new THREE.PerspectiveCamera(50 + rnd() * 30, 1.2 + rnd() * 0.8, 0.1, 500);
      camera.position.set((rnd() - 0.5) * 10, (rnd() - 0.5) * 3, (rnd() - 0.5) * 10);
      camera.rotation.set((rnd() - 0.5) * 0.4, rnd() * Math.PI * 2, 0);
      camera.updateMatrixWorld();
      const openings: ClipRect[] = [{ x0: -0.8, y0: -0.3, x1: -0.5, y1: 0.3 }, { x0: 0.4, y0: -0.2, x1: 0.8, y1: 0.4 }];
      const scene = new THREE.Scene();
      const meshes: THREE.Mesh[] = [];
      for (let k = 0; k < 60; k++) {
        const m = new THREE.Mesh(new THREE.SphereGeometry(0.3 + rnd() * 1.5, 6, 4), new THREE.MeshBasicMaterial());
        m.position.set((rnd() - 0.5) * 80, (rnd() - 0.5) * 30, (rnd() - 0.5) * 80);
        scene.add(m); meshes.push(m);
      }
      scene.updateMatrixWorld();
      const kids = scene.children;
      const base = { scene, camera, kids, shown: kids.map(() => true), pass: kids.map(() => PASS_OUTSIDE), pvs: kids.map(() => false), openings };
      const live = new BackdropClip(); const runL = live.begin({ ...base, mode: { clip: 1, skipEmpty: false, backPortals: false } });
      const hidden = meshes.filter((m) => !m.visible).map((m) => m.id); runL.end();
      const dry = new BackdropClip(); dry.begin({ ...base, mode: { clip: 2, skipEmpty: false, backPortals: false } });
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
    return { scene: w.scene, camera: cam(), kids, shown: kids.map(() => true), pass: kids.map((k) => (k === w.cell ? -1 : PASS_OUTSIDE)), pvs: kids.map(() => false), openings: [{ x0: -0.1, y0: -0.1, x1: 0.1, y1: 0.1 }], mode: { clip: 1, skipEmpty: false, backPortals: false } };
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
    const f = kidsOf(w); f.mode = { clip: 2, skipEmpty: false, backPortals: false };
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
      const f = kidsOf(w); f.openings = []; f.mode = { clip: clipMode, skipEmpty: false, backPortals: false };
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
    const f = kidsOf(w); f.mode = { clip: 2, skipEmpty: false, backPortals: false };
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

describe('the probe trace (acDebug.backdropClipTrace)', () => {
  afterEach(() => { backdropTrace.on = false; backdropTrace.frames.length = 0; backdropTrace.cur = null; });

  it('off (the default) records nothing', () => {
    const clip = new BackdropClip(); clip.clipDebug = true; clip.clipDry = true;
    frame(world(), clip);
    expect(backdropTrace.frames).toHaveLength(0);
  });

  it('on: records the openings, the flood, the portal decisions and, per tagged mesh, the half-space that rejected it', () => {
    backdropTrace.on = true;
    const graph = (): PortalGraph => new Map([[0x101, [squarePortal(0xffff, -4), squarePortal(0x102, -4, 2.5)]], [0x102, []]]);
    const w = world();
    const c102 = new THREE.Group(); c102.name = 'envcell_00010102'; c102.userData.envCellId = 0x00010102;
    c102.add(Object.assign(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial()), { frustumCulled: false }));
    w.scene.add(c102);
    const clip = new BackdropClip(); clip.clipDebug = true; clip.clipDry = true;
    frame(w, clip, { cells: new Set([0x101, 0x102]), portalGraph: graph() });
    expect(backdropTrace.frames).toHaveLength(1);
    const f = backdropTrace.frames[0];
    expect(f).toMatchObject({ bounded: true, viewerCell: 0x101 });
    expect(f.flooded.map((c) => c.cell).sort()).toEqual([0x101, 0x102]);
    expect(f.portals.map((p) => `${p.other.toString(16)}:${p.result}`).sort()).toEqual(['102:skipped-flooded', 'ffff:opening']);
    expect(f.openings).toHaveLength(1);
    expect(f.openings[0]).toMatchObject({ source: 'portal', cell: 0x101, other: 0xffff });
    expect(f.merged).toHaveLength(1);
    // The tagged set is what the dry rule tagged (B right of the opening, C behind the eye, F above it) and each names the half-space that rejected it.
    const byPath = new Map(f.tagged.map((t) => [t.path, t]));
    expect([...byPath.keys()].sort()).toEqual(['B', 'C', 'F']);
    expect(byPath.get('B')!.perOpening[0].sphere, 'B is past the right edge').toBe(1);
    expect(byPath.get('F')!.perOpening[0].sphere, 'F is above the top edge').toBe(3);
    expect(byPath.get('C')!.perOpening[0].sphere, 'C is behind the eye: some half-space rejects it').toBeGreaterThanOrEqual(0);
    expect(byPath.get('C')!.behind, 'all 8 corners of C are behind the eye').toBe(8);
    for (const t of f.tagged) expect(t.by).toBe('sphere');
  });
});

describe('PVS cells the flood did not reach are interior geometry, not landscape (pose 58, 2026-12-08)', () => {
  /**
   * The town-noon pose 58 leak: the viewer stands in 0xa9b40158, whose floor is two polygons that meet along a T-junction; 0xa9b4015b is a thin wall piece directly under that
   * seam. It is a cell of the viewer's PVS the flood does not reach, so it draws in the backdrop pass, far outside every opening, and one sample of it showed through the seam
   * in the final image (the sweep's oracle: tagged, visible, not a precision suspect). The rule: what the PVS lists but the flood did not reach, and what stands in it, is kept.
   */
  function pvsWorld() {
    const w = world();
    const group = (id: number, mesh: THREE.Mesh): THREE.Group => {
      const g = new THREE.Group(); g.name = `envcell_${id.toString(16).padStart(8, '0')}`; g.userData.envCellId = id;
      g.add(mesh); w.scene.add(g); return g;
    };
    w.backdrop.P = box('P', 6, 0, -10);          // a PVS cell (0x102) the flood does not reach, off to the side
    group(0x00010102, w.backdrop.P);
    w.backdrop.Q = box('Q', 6, 0.5, -10);        // another landblock's cell 0x102: not this building
    group(0x00020102, w.backdrop.Q);
    w.backdrop.R = box('R', 6, -0.5, -10);       // a cell of this landblock outside the PVS
    group(0x00010103, w.backdrop.R);
    const s = box('S', -6, 0, -10);              // a server object standing in the PVS cell
    s.userData.objCellId = 0x00010102; w.scene.add(s); w.backdrop.S = s;
    const t = box('T', -6, 0.5, -10);            // a server object standing in a cell outside the PVS
    t.userData.objCellId = 0x00010103; w.scene.add(t); w.backdrop.T = t;
    return w;
  }
  const ctxPvs = { cells: new Set([0x101, 0x102]) };

  it('live: the unreached PVS cell and the object in it draw; the same-looking draws that are not in the PVS are hidden', () => {
    const w = pvsWorld();
    const clip = new BackdropClip(); clip.clipDebug = true;
    const { seen } = frame(w, clip, ctxPvs);
    expect(sorted(seen[0].visible)).toEqual(['A', 'D', 'E', 'P', 'S']);
    expect(clip.stats.pvsKept, 'the PVS cell group and the server object').toBe(2);
    expect(Object.values(w.backdrop).every((m) => m.visible), 'restored after the render').toBe(true);
  });

  it('dry: tags exactly what the live rule hides, and not the PVS cell or the object in it', () => {
    const w = pvsWorld();
    const clip = new BackdropClip(); clip.clipDebug = true; clip.clipDry = true;
    const { seen } = frame(w, clip, ctxPvs);
    expect(sorted(seen[0].tagged)).toEqual(['B', 'C', 'F', 'Q', 'R', 'T']);
  });

  it('the flooded cell itself is still a cell-pass draw (not the backdrop), and a flooded neighbour is not "kept": it is drawn by its own pass', () => {
    const graph = (): PortalGraph => new Map([[0x101, [squarePortal(0xffff, -4), squarePortal(0x102, -4, 2.5)]], [0x102, []]]);
    const w = pvsWorld();
    const clip = new BackdropClip(); clip.clipDebug = true;
    frame(w, clip, { ...ctxPvs, portalGraph: graph() });
    expect(clip.stats.pvsKept, 'flooded 0x102 draws in the cell pass: nothing of it is left in the backdrop to keep').toBe(0);
  });

  describe('no per-frame allocation on the clip-on path (owner round 12-08)', () => {
    /** A hook that records the frame objects the pass hands it and a snapshot of each one's contents, and forwards to a real clip. */
    function spyHook(clip: BackdropClip) {
      const frames: BackdropClipFrame[] = [];
      const snaps: { openings: number; pvs: boolean[]; kids: number }[] = [];
      const hook = {
        mode: () => clip.mode(),
        begin: (f: BackdropClipFrame) => { frames.push(f); snaps.push({ openings: f.openings.length, pvs: Array.from(f.pvs as ArrayLike<boolean>), kids: f.kids.length }); return clip.begin(f); },
      };
      return { hook, frames, snaps };
    }
    const run = (w: World, hook: object, over: Partial<IndoorViewContext> = {}) => {
      const { renderer } = createStubRenderer(200, 100);
      renderIndoorView(renderer, w.scene, cam(), { ...ctxOf(new BackdropClip()), ...over, backdropClip: hook as IndoorViewContext['backdropClip'] });
    };

    it('the frame object handed to begin is ONE object across frames, carries each frame\'s own data, and holds no scene or camera after the call', () => {
      const w = pvsWorld();
      const clip = new BackdropClip(); clip.clipDebug = true;
      const { hook, frames, snaps } = spyHook(clip);
      run(w, hook, ctxPvs);
      w.scene.remove(w.backdrop.S);                                  // frame 2 has one kid fewer, so its data differs from frame 1's
      run(w, hook, ctxPvs);
      expect(frames.length).toBe(2);
      expect(frames[1]).toBe(frames[0]);
      expect(snaps[1].kids).toBe(snaps[0].kids - 1);
      expect(snaps[0].openings).toBeGreaterThan(0);
      expect(snaps[0].pvs.some(Boolean), 'the PVS flags are the frame\'s own').toBe(true);
      expect(frames[0].scene, 'the shared frame keeps no scene alive').toBeNull();
      expect(frames[0].camera).toBeNull();
      expect(frames[0].kids.length).toBe(0);
    });

    it('begin returns one shared handle: the same object every frame, for a bounded frame and for an empty-openings frame alike, and its end still restores', () => {
      const clip = new BackdropClip(); clip.clipDebug = true;
      const w = world();
      const mk = (openings: ClipRect[]): BackdropClipFrame => ({ scene: w.scene, camera: cam(), kids: w.scene.children, shown: w.scene.children.map(() => true), pass: w.scene.children.map((c) => (c === w.cell ? 0 : PASS_OUTSIDE)), pvs: w.scene.children.map(() => false), openings, mode: clip.mode() });
      w.scene.updateMatrixWorld();
      const a = clip.begin(mk([{ x0: -0.1, y0: -0.1, x1: 0.1, y1: 0.1 }]));
      expect(w.backdrop.B.visible, 'the bounded frame hid B').toBe(false);
      a.end();
      expect(w.backdrop.B.visible).toBe(true);
      const b = clip.begin(mk([{ x0: -0.1, y0: -0.1, x1: 0.1, y1: 0.1 }]));
      b.end();
      const c = clip.begin(mk([]));
      expect(b).toBe(a);
      expect(c).toBe(a);
    });

    it('indoorCellOf (a BSP search for an anchored kid) runs once per kid per frame with the clip on, as without it', () => {
      const w = world();
      let calls = 0;
      const anchored = box('anchored', 0, 0, -10);
      anchored.userData.indoorAnchor = (out: THREE.Vector3) => { calls++; return out.set(0, 0, -10); };
      w.scene.add(anchored);
      const clip = new BackdropClip(); clip.clipDebug = true;
      const over = { cellAt: () => 0x00010999 };
      run(w, clip, over);
      const withClip = calls;
      calls = 0;
      run(w, { mode: () => ({ clip: 0, skipEmpty: false, backPortals: false }), begin: () => ({ end: () => undefined }) }, over);
      expect(withClip).toBe(1);
      expect(calls).toBe(1);
    });
  });
});

describe('review round 2 (#327): F3 frame ordering and hook wiring, F4 no per-frame allocation when off', () => {
  it('F3: startWorldFrame runs the clip reset, then the indoor view refresh, then the doorway cull', () => {
    const calls: string[] = [];
    const clip = new BackdropClip();
    const real = clip.reset.bind(clip);
    clip.reset = () => { calls.push('reset'); real(); };
    startWorldFrame(clip, { updateIndoorView: () => calls.push('updateIndoorView'), doorwayCull: () => calls.push('doorwayCull') });
    expect(calls).toEqual(['reset', 'updateIndoorView', 'doorwayCull']);
  });

  it('F3: a mesh the clip tagged last frame and the doorway cull tags this frame keeps its tag: the reset deletes the clip\'s old key BEFORE the doorway cull writes the new one', () => {
    const w = world();
    const clip = new BackdropClip(); clip.clipDebug = true; clip.clipDry = true;
    w.scene.updateMatrixWorld();
    const kids = w.scene.children;
    const mk = (openings: ClipRect[]): BackdropClipFrame => ({ scene: w.scene, camera: cam(), kids, shown: kids.map(() => true), pass: kids.map((k) => (k === w.cell ? 0 : PASS_OUTSIDE)), pvs: kids.map(() => false), openings, mode: clip.mode() });
    // frame N: a small opening, so the dry clip tags B (outside it) and owns that key
    clip.begin(mk([{ x0: -0.1, y0: -0.1, x1: 0.1, y1: 0.1 }])).end();
    expect(w.backdrop.B.userData[WOULD_CULL_KEY]).toBe(true);
    // frame N+1: the whole view is an opening, so the clip tags nothing; the doorway cull tags B itself, in its own step of the frame
    startWorldFrame(clip, { updateIndoorView: () => undefined, doorwayCull: () => { w.backdrop.B.userData[WOULD_CULL_KEY] = true; } });
    clip.begin(mk([{ x0: -1, y0: -1, x1: 1, y1: 1 }])).end();
    expect(w.backdrop.B.userData[WOULD_CULL_KEY], 'the doorway cull\'s tag survives the clip\'s reset and begin').toBe(true);
  });

  it('F4: the indoor context carries the clip hook only in the DreamWeave edition', () => {
    const clip = new BackdropClip();
    try {
      setEdition({ edition: 'dreamweave', features: { automation: false } });
      expect(backdropClipHook(clip)).toBe(clip);
      setEdition({ edition: 'webac', features: { automation: true } });
      expect(backdropClipHook(clip)).toBeUndefined();
    } finally { resetEdition(); }
  });

  it('F4: mode() returns the same shared object per switch value and never allocates', () => {
    const clip = new BackdropClip();
    clip.clipDebug = null; clip.clipDry = false;
    const off = clip.mode();
    expect(off.clip).toBe(0);
    expect(clip.mode()).toBe(off);
    clip.clipDebug = true;
    const on = clip.mode();
    expect(on.clip).toBe(1);
    expect(clip.mode()).toBe(on);
    expect(on).not.toBe(off);
    clip.clipDry = true;
    const dry = clip.mode();
    expect(dry.clip).toBe(2);
    expect(clip.mode()).toBe(dry);
    expect(Object.isFrozen(off) && Object.isFrozen(on) && Object.isFrozen(dry), 'a shared object nobody can edit').toBe(true);
  });
});


// ---------------------------------------------------------------------------------------------------------------------------------------------------
// perf/indoor-backdrop-skip: the two refinements (`?backdropskipempty=`, `?backdropbackportals=`). Tent tent-a1a4, 2026-12-10: a bounded frame with no opening at all drew
// the whole landscape (881 draws against a 369-draw floor), and the doorway the flood came through was an opening again from the neighbour's side.

describe('the empty-backdrop skip (skipEmpty)', () => {
  /** `backdropVisible` sees an outside portal ahead, but the graph's own outside portal is behind the eye: it has no image, so the frame is bounded with no opening. */
  const emptyCtx = (): Partial<IndoorViewContext> => ({ portalGraph: new Map([[0x101, [squarePortal(0xffff, 4)]]]) as PortalGraph });

  it('on: a bounded frame with no opening hides every landscape mesh it can bound, for the backdrop render only; off: it draws them all, as before', () => {
    const on = new BackdropClip(); on.clipDebug = true; on.skipEmptyDebug = true;
    const w = world();
    const a = frame(w, on, emptyCtx());
    expect(sorted(a.seen[0].visible), 'D has a child and E is frustum-culling-off: the rule cannot bound them, so they stay').toEqual(['D', 'E']);
    expect(Object.values(w.backdrop).every((m) => m.visible), 'restored after the render').toBe(true);
    expect(on.stats).toMatchObject({ framesBounded: 1, openings: 0, framesEmpty: 1, culled: 4 });
    const off = new BackdropClip(); off.clipDebug = true; off.skipEmptyDebug = false;
    const b = frame(world(), off, emptyCtx());
    expect(sorted(b.seen[0].visible)).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    expect(off.stats.framesEmpty).toBe(0);
  });

  it('a frame WITH openings is unchanged by the switch, and an unbounded frame (no portal data) is never empty', () => {
    for (const se of [true, false]) {
      const clip = new BackdropClip(); clip.clipDebug = true; clip.skipEmptyDebug = se;
      expect(sorted(frame(world(), clip).seen[0].visible), `skipEmpty ${se}`).toEqual(['A', 'D', 'E']);
      expect(clip.stats.framesEmpty).toBe(0);
      const c2 = new BackdropClip(); c2.clipDebug = true; c2.skipEmptyDebug = se;
      expect(sorted(frame(world(), c2, { portalGraph: undefined }).seen[0].visible), `no portal data, skipEmpty ${se}`).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    }
  });

  it('the dry twin tags exactly what the live skip hides and hides nothing', () => {
    const live = new BackdropClip(); live.clipDebug = true; live.skipEmptyDebug = true;
    const l = frame(world(), live, emptyCtx()).seen[0];
    const dry = new BackdropClip(); dry.clipDebug = true; dry.clipDry = true; dry.skipEmptyDebug = true;
    const d = frame(world(), dry, emptyCtx()).seen[0];
    expect(sorted(d.visible), 'dry hides nothing').toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    expect(sorted(d.tagged)).toEqual(sorted(['A', 'B', 'C', 'D', 'E', 'F'].filter((n) => !l.visible.includes(n))));
  });

  it('a hidden shadow caster stays on the shadow pass\'s list for that render, and the PVS cells the flood did not reach stay drawn', () => {
    const w = world();
    w.backdrop.A.castShadow = true;
    sunShadowsLive.on = true;
    const clip = new BackdropClip(); clip.clipDebug = true; clip.skipEmptyDebug = true;
    const { seen } = frame(w, clip, emptyCtx());
    expect(seen[0].casters).toEqual(['A']);
    expect(cullHiddenCasters).toHaveLength(0);
  });

  it('the PVS cell the flood did not reach (and the object standing in it) is interior geometry: it stays', () => {
    const clip = new BackdropClip(); clip.clipDebug = true; clip.skipEmptyDebug = true;
    const w = world();
    const g = new THREE.Group(); g.name = 'envcell_00010102'; g.userData.envCellId = 0x00010102;
    const p = box('P', 6, 0, -10); g.add(p); w.scene.add(g); w.backdrop.P = p;
    const { seen } = frame(w, clip, { ...emptyCtx(), cells: new Set([0x101, 0x102]) });
    expect(sorted(seen[0].visible)).toEqual(['D', 'E', 'P']);
    expect(clip.stats.pvsKept).toBe(1);
  });
});

describe('back portals (backPortals)', () => {
  /**
   * The viewer's cell 0x101 has an outside portal ahead and a portal into 0x102 on the left (open), through which the flood reaches 0x102. 0x102's own portal back into 0x101 is the same
   * doorway: the viewer is on its closed side. Backdrop mesh L sits behind the doorway's screen rectangle.
   */
  function twinWorld(): { w: World; ctx: Partial<IndoorViewContext> } {
    const w = world();
    w.backdrop.L = box('L', -6, 0, -10); w.scene.add(w.backdrop.L);
    const c102 = new THREE.Group(); c102.name = 'envcell_00010102'; c102.userData.envCellId = 0x00010102;
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial()); plane.frustumCulled = false; c102.add(plane);
    w.scene.add(c102);
    const back = squarePortal(0x101, -4, -2.5);
    back.requirePositive = false; // the viewer is on the +z side of the plane: this portal needs the other side
    const graph = new Map([[0x101, [squarePortal(0xffff, -4), squarePortal(0x102, -4, -2.5)]], [0x102, [back]]]) as PortalGraph;
    return { w, ctx: { cells: new Set([0x101, 0x102]), portalGraph: graph } };
  }

  it('off: the neighbour\'s closed-side portal into the viewer\'s cell is an opening, so what lies behind the doorway draws; on: it is the doorway the flood came through, and it is not', () => {
    const off = twinWorld();
    const c0 = new BackdropClip(); c0.clipDebug = true; c0.backPortalsDebug = false;
    expect(sorted(frame(off.w, c0, off.ctx).seen[0].visible)).toEqual(['A', 'D', 'E', 'L']);
    expect(c0.stats.openings).toBe(2);
    const on = twinWorld();
    const before = openingStats.backPortalsSkipped;
    const c1 = new BackdropClip(); c1.clipDebug = true; c1.backPortalsDebug = true;
    expect(sorted(frame(on.w, c1, on.ctx).seen[0].visible)).toEqual(['A', 'D', 'E']);
    expect(c1.stats.openings).toBe(1);
    expect(openingStats.backPortalsSkipped - before).toBe(1);
  });

  it('a neighbour with no drawn group of its own keeps its back portal as an opening: what lies behind the doorway is not drawn there', () => {
    const t = twinWorld();
    t.w.scene.remove(t.w.scene.getObjectByName('envcell_00010102')!);
    const clip = new BackdropClip(); clip.clipDebug = true; clip.backPortalsDebug = true;
    const before = openingStats.backPortalsSkipped;
    expect(sorted(frame(t.w, clip, t.ctx).seen[0].visible)).toEqual(['A', 'D', 'E', 'L']);
    expect(openingStats.backPortalsSkipped - before).toBe(0);
  });

  it('the viewer\'s own closed-side portal stays an opening with the rule on (it looks out of the cell), and so does one whose twin is not open or not flooded', () => {
    const closed = squarePortal(0x102, -4, 2.5);
    closed.requirePositive = false;
    const w = world();
    const c102 = new THREE.Group(); c102.name = 'envcell_00010102'; c102.userData.envCellId = 0x00010102;
    const plane2 = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial()); plane2.frustumCulled = false; c102.add(plane2); // a drawn group, like twinWorld's
    w.scene.add(c102);
    const clip = new BackdropClip(); clip.clipDebug = true; clip.backPortalsDebug = true;
    // The flood reaches 0x102 through an open portal at x = -2.5, so 0x102 is flooded and drawn, and it holds the open twin of the viewer's closed-side portal (the same doorway seen from 0x102's side):
    // the closed-side portal is the only thing the rule could (wrongly) skip, and the viewer's own cell must never be skipped.
    const g = new Map([[0x101, [squarePortal(0xffff, -4), squarePortal(0x102, -4, -2.5), closed]], [0x102, [squarePortal(0x101, -4, 2.5)]]]) as PortalGraph;
    const skippedBefore = openingStats.backPortalsSkipped;
    expect(sorted(frame(w, clip, { cells: new Set([0x101, 0x102]), portalGraph: g }).seen[0].visible)).toEqual(['A', 'B', 'D', 'E']);
    expect(clip.stats.openings, 'the outside portal and the closed-side portal').toBe(2);
    expect(openingStats.backPortalsSkipped - skippedBefore).toBe(0);
    // A flooded neighbour's closed-side portal into another flooded cell that has NO open portal back into it: no twin, so it stays an opening (what lies behind it draws).
    const t = twinWorld();
    const c103 = new THREE.Group(); c103.name = 'envcell_00010103'; c103.userData.envCellId = 0x00010103;
    const plane3 = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial()); plane3.frustumCulled = false; c103.add(plane3);
    t.w.scene.add(c103);
    const toY = squarePortal(0x103, -4, -2.5);
    toY.requirePositive = false;
    const noTwin = new Map([
      [0x101, [squarePortal(0xffff, -4), squarePortal(0x102, -4, -2.5), squarePortal(0x103, -4, 2.5)]],
      [0x102, [toY]],
      [0x103, []],
    ]) as PortalGraph;
    const c2 = new BackdropClip(); c2.clipDebug = true; c2.backPortalsDebug = true;
    const seen = frame(t.w, c2, { cells: new Set([0x101, 0x102, 0x103]), portalGraph: noTwin }).seen[0].visible;
    expect(sorted(seen), 'L stays: the portal into 0x103 has no open twin; B is behind the open portal into 0x103, which draws there').toEqual(['A', 'D', 'E', 'L']);
  });
});

describe('back portals: which portal is the twin', () => {
  const group = (w: World, id: number): void => {
    const g = new THREE.Group(); g.name = `envcell_0001${id.toString(16).padStart(4, '0')}`; g.userData.envCellId = 0x00010000 | id;
    const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial()); m.frustumCulled = false; g.add(m);
    w.scene.add(g);
  };
  const closedInto = (other: number, z: number, x: number, otherPortalId?: number): CellPortalView => {
    const p = squarePortal(other, z, x);
    p.requirePositive = false; // the viewer is on the +z side of the plane: this portal needs the other side
    if (otherPortalId !== undefined) p.otherPortalId = otherPortalId;
    return p;
  };
  /** Runs one frame with the rule on; answers L's visibility, the opening count and how many back portals it dropped. */
  function run(cells: number[], graph: Map<number, CellPortalView[]>, noGroup: number[] = []): { l: boolean; openings: number; skipped: number } {
    const w = world();
    w.backdrop.L = box('L', -6, 0, -10); w.scene.add(w.backdrop.L);
    for (const c of cells) if (c !== 0x101 && !noGroup.includes(c)) group(w, c);
    const clip = new BackdropClip(); clip.clipDebug = true; clip.backPortalsDebug = true;
    const before = openingStats.backPortalsSkipped;
    const seen = frame(w, clip, { cells: new Set(cells), portalGraph: graph as PortalGraph }).seen[0].visible;
    return { l: seen.includes('L'), openings: clip.stats.openings, skipped: openingStats.backPortalsSkipped - before };
  }
  const out = (): CellPortalView => squarePortal(0xffff, -4);
  const toBack = (x = -2.5): CellPortalView => squarePortal(0x102, -4, x); // 0x101's open portal into 0x102 (the flood goes through it)

  it('the dat link names the twin: OtherPortalId pointing at the open portal into this cell drops the back portal', () => {
    const r = run([0x101, 0x102], new Map([[0x101, [out(), toBack()]], [0x102, [closedInto(0x101, -4, -2.5, 1)]]]));
    expect(r).toEqual({ l: false, openings: 1, skipped: 1 });
  });

  it('a link that points at a portal into another cell, or at nothing, is no twin: the back portal stays an opening', () => {
    for (const link of [0, 7]) {
      const r = run([0x101, 0x102], new Map([[0x101, [out(), toBack()]], [0x102, [closedInto(0x101, -4, -2.5, link)]]]));
      expect(r, `link ${link}`).toEqual({ l: true, openings: 2, skipped: 0 });
    }
  });

  it('with two portals between the pair, the LINKED one decides: a twin that is closed-side for the eye keeps the opening, though the other portal into the cell is open', () => {
    const graph = (link: number): Map<number, CellPortalView[]> => new Map([
      [0x101, [out(), toBack(), closedInto(0x102, -4, 2.5)]], // index 1 is open for the eye, index 2 is closed-side
      [0x102, [closedInto(0x101, -4, -2.5, link)]],
    ]);
    expect(run([0x101, 0x102], graph(1))).toMatchObject({ l: false, skipped: 1 });
    expect(run([0x101, 0x102], graph(2))).toMatchObject({ l: true, skipped: 0 });
  });

  it('without the link (a hand-built graph) the other cell needs an open portal INTO THIS cell: one into a third cell, or one that is closed-side, is no twin', () => {
    // 0x102's closed portal into 0x103 (the doorway where L sits); 0x103 is flooded through the viewer's open portal at x = 2.5.
    const graph = (back103: CellPortalView[]): Map<number, CellPortalView[]> => new Map([
      [0x101, [out(), toBack(), squarePortal(0x103, -4, 2.5)]],
      [0x102, [closedInto(0x103, -4, -2.5)]],
      [0x103, back103],
    ]);
    const cells = [0x101, 0x102, 0x103];
    expect(run(cells, graph([squarePortal(0x101, -4, 2.5)])), 'an open portal into a third cell').toMatchObject({ l: true, skipped: 0 });
    expect(run(cells, graph([closedInto(0x102, -4, -2.5)])), 'a portal into this cell that is closed-side for the eye').toMatchObject({ l: true, skipped: 0 });
    expect(run(cells, graph([squarePortal(0x102, -4, -2.5)])), 'an open portal into this cell: the twin').toMatchObject({ l: false, skipped: 1 });
  });

  it('both cells of the pair must have a drawn group: a flooded neighbour with none (or with no portal list at all) keeps the back portal an opening', () => {
    // 0x102's closed portal into 0x103, whose open portal back into 0x102 would be the twin; 0x103 is flooded through the viewer's open portal at x = 2.5.
    const graph = (): Map<number, CellPortalView[]> => new Map([
      [0x101, [out(), toBack(), squarePortal(0x103, -4, 2.5)]],
      [0x102, [closedInto(0x103, -4, -2.5)]],
      [0x103, [squarePortal(0x102, -4, -2.5)]],
    ]);
    const cells = [0x101, 0x102, 0x103];
    expect(run(cells, graph()), 'control: both drawn').toMatchObject({ l: false, skipped: 1 });
    expect(run(cells, graph(), [0x103]), '0x103 flooded but with no drawn group').toMatchObject({ l: true, skipped: 0 });
    const noList = graph(); noList.delete(0x103);
    expect(run(cells, noList), '0x103 has no portal list').toMatchObject({ l: true, skipped: 0 });
  });

  it('the neighbour must also be flooded: a drawn group of a cell the flood did not reach is no proof (openingsFor called with that state)', () => {
    const w = world();
    const g2 = new THREE.Group(); g2.userData.envCellId = 0x00010102;
    const g3 = new THREE.Group(); g3.userData.envCellId = 0x00010103;
    const kids = [w.cell, g2, g3];
    const graph = new Map([
      [0x101, [out(), toBack()]],
      [0x102, [closedInto(0x103, -4, -2.5)]], // the doorway the rule might drop
      [0x103, [squarePortal(0x102, -4, -2.5)]], // 0x103's open twin back into 0x102
    ]) as PortalGraph;
    const clip = new BackdropClip(); clip.clipDebug = true;
    const ctx = ctxOf(clip, { portalGraph: graph, cells: new Set([0x101, 0x102]), cellClip: new Map([[0x101, FULL_VIEW], [0x102, FULL_VIEW]]) });
    const openings: ClipRect[] = [];
    const before = openingStats.backPortalsSkipped;
    expect(openingsFor(ctx, cam(), kids, [0, 0, 0], openings, true)).toBe(true);
    expect(openings.length, 'the outside portal and 0x102\'s portal into the unflooded 0x103').toBe(2);
    expect(openingStats.backPortalsSkipped - before).toBe(0);
    // Control: with 0x103 flooded as well the same portal is the doorway the flood came through and drops.
    const flooded = ctxOf(clip, { portalGraph: graph, cells: new Set([0x101, 0x102, 0x103]), cellClip: new Map([[0x101, FULL_VIEW], [0x102, FULL_VIEW], [0x103, FULL_VIEW]]) });
    const open2: ClipRect[] = [];
    expect(openingsFor(flooded, cam(), kids, [0, 0, 0], open2, true)).toBe(true);
    expect(open2.length).toBe(1);
    expect(openingStats.backPortalsSkipped - before).toBe(1);
  });

  it('cellPortalGraph carries the dat\'s OtherPortalId onto each portal view (and leaves it undefined when the dat has none)', () => {
    const cell = (portals: { flags: number; polygonId: number; otherCellId: number; otherPortalId?: number }[]): CellPortalData => ({
      cellStruct: { vertexArray: { vertices: new Map([[0, { origin: { x: 0, y: 0, z: 0 } }], [1, { origin: { x: 1, y: 0, z: 0 } }], [2, { origin: { x: 0, y: 1, z: 0 } }]]) }, polygons: new Map([[0, { vertexIndices: [0, 1, 2] }]]) },
      position: { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, outsidePortalPolygonIds: [], cellPortals: portals,
    } as unknown as CellPortalData);
    const data: Record<number, CellPortalData> = {
      0x00010101: cell([{ flags: 0, polygonId: 0, otherCellId: 0x102, otherPortalId: 3 }]),
      0x00010102: cell([{ flags: 0, polygonId: 0, otherCellId: 0x101 }]),
    };
    const g = cellPortalGraph([0x00010101, 0x00010102], (id) => data[id] ?? null)!;
    expect(g.get(0x101)![0].otherPortalId).toBe(3);
    expect(g.get(0x102)![0].otherPortalId).toBeUndefined();
  });
});

describe('the switches and modes', () => {
  it('mode() carries the two refinements: one shared frozen object per (clip, skipEmpty, backPortals), and the off mode ignores them', () => {
    const clip = new BackdropClip();
    clip.clipDebug = false;
    const off = clip.mode();
    clip.skipEmptyDebug = true; clip.backPortalsDebug = true;
    expect(clip.mode()).toBe(off);
    expect(off).toEqual({ clip: 0, skipEmpty: false, backPortals: false });
    clip.clipDebug = true;
    const seen = new Set<unknown>();
    for (const se of [false, true]) for (const bp of [false, true]) for (const dry of [false, true]) {
      clip.skipEmptyDebug = se; clip.backPortalsDebug = bp; clip.clipDry = dry;
      const m = clip.mode();
      expect(m).toEqual({ clip: dry ? 2 : 1, skipEmpty: se, backPortals: bp });
      expect(clip.mode()).toBe(m);
      expect(Object.isFrozen(m)).toBe(true);
      seen.add(m);
    }
    expect(seen.size).toBe(8);
    expect(modeIndex(1, false, false)).toBe(1);
    expect(modeIndex(2, true, true)).toBe(8);
  });
});
