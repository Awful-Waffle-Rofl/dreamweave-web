/**
 * DreamWeave perf - the doorway-rectangle cull of clipped building-cell walls
 * (packages/renderer/src/dreamweave/world/doorwayRectCull.ts; design:
 * docs/superpowers/specs/2026-12-03-doorway-rect-cull-design.md).
 *
 * A wall held to the punched pixels (Equal stencil test on PORTAL_PUNCH_STENCIL_BIT) can only write a pixel some
 * visible punch marked, so a wall whose screen box misses every visible punch's rectangle (widened by a margin) is
 * hidden: zero pixels change. Synthetic cases pin each condition; the DAT case builds the census world at Holtburg
 * (classic, census heading 7) and software-rasterizes every visible punch's pixel centres, asserting that no
 * triangle of a culled wall covers one.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  DOORWAY_CULL_MARGIN_NDC, DOORWAY_FLOOD_OFF, DOORWAY_OCCLUSION_OFF, DOORWAY_PLANES_OFF, DoorwayRectCull, doorwayCullConditions, doorwayCullEnabled, markWallDrawn, runDoorwayRectCull, wallDrawnOnce, punchWorldTriangles, wallMeshClipped, writesStencil,
  type DoorwayCullBlock, type DoorwayCullConditions,
} from '../packages/renderer/src/dreamweave/world/doorwayRectCull.js';
import { portalPunchMarkMaterial, setCellStencilClip } from '../packages/renderer/src/world/PortalPunch.js';
import { furnitureClipped } from '../packages/renderer/src/dreamweave/world/furnitureClip.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createStubRenderer } from './_harness/stubGl.js';
import { threeOffGate } from '../packages/renderer/src/dreamweave/gfx/shadows/live.js';

/**
 * A frame's stencil history as GL receives it: every clear that touches the stencil (with its clear value) and every
 * draw that can change the stencil (test on, a nonzero write mask, an op other than KEEP), with the object drawn,
 * in order; plus every drawn object. Tracks the context's stencil state across frames (three skips unchanged calls).
 */
type StencilEvent = string;
interface StencilTrace { writes: StencilEvent[]; drawn: THREE.Object3D[]; wallWrites: number }
function stencilTracer(renderer: THREE.WebGLRenderer): (draw: () => void) => StencilTrace {
  const gl = renderer.getContext() as unknown as Record<string, unknown> & { [k: string]: (...a: number[]) => unknown };
  const KEEP = gl.KEEP as unknown as number, TEST = gl.STENCIL_TEST as unknown as number, SBIT = gl.STENCIL_BUFFER_BIT as unknown as number;
  const st = { test: false, mask: 0xff, ops: [KEEP, KEEP, KEEP], func: '', clear: 0 };
  let cur: StencilTrace = { writes: [], drawn: [], wallWrites: 0 };
  let obj: THREE.Object3D | null = null;
  const wrap = (name: string, after: (...a: number[]) => void) => {
    const orig = gl[name] as (...a: number[]) => unknown;
    (gl as Record<string, unknown>)[name] = (...a: number[]) => { after(...a); return orig(...a); };
  };
  wrap('enable', (c) => { if (c === TEST) st.test = true; });
  wrap('disable', (c) => { if (c === TEST) st.test = false; });
  wrap('stencilMask', (m) => { st.mask = m; });
  wrap('stencilOp', (f, zf, zp) => { st.ops = [f, zf, zp]; });
  wrap('stencilFunc', (f, r, m) => { st.func = `${f}/${r}/${m}`; });
  wrap('clearStencil', (v) => { st.clear = v; });
  wrap('clear', (bits) => { if (bits & SBIT) cur.writes.push(`clear ${st.clear & 0xff} mask ${st.mask & 0xff}`); });
  const drew = () => {
    if (obj) cur.drawn.push(obj);
    if (!st.test || (st.mask & 0xff) === 0 || st.ops.every((o) => o === KEEP)) return;
    cur.writes.push(`draw ${obj?.id} ${st.func} mask ${st.mask & 0xff} ops ${st.ops.join('/')}`);
    if (obj?.userData.cellGeometry) cur.wallWrites++;
  };
  for (const n of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) wrap(n, drew);
  const rbd = renderer.renderBufferDirect.bind(renderer);
  renderer.renderBufferDirect = (camera, scene, geometry, material, object, group) => { obj = object; rbd(camera, scene, geometry, material, object, group); obj = null; };
  return (draw) => { cur = { writes: [], drawn: [], wallWrites: 0 }; draw(); return cur; };
}

// Camera at the origin looking down -Z, 90 degree vertical fov, aspect 1: at depth d a point (x, y) is at NDC (x/d, y/d).
function cam(): THREE.PerspectiveCamera {
  const c = new THREE.PerspectiveCamera(90, 1, 0.1, 1000);
  c.updateMatrixWorld();
  return c;
}

/** A punch group as createPortalPunch builds it: a mark mesh over a quad (three coords). */
function punch(quad: [number, number, number][], visible = true): THREE.Group {
  const [a, b, c, d] = quad;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([...a, ...b, ...c, ...a, ...c, ...d], 3));
  const group = new THREE.Group();
  group.add(new THREE.Mesh(g, portalPunchMarkMaterial()));
  group.visible = visible;
  return group;
}
/** A square punch facing the camera at depth d spanning [x0,x1] x [y0,y1]. */
function facing(x0: number, x1: number, y0: number, y1: number, d: number, visible = true): THREE.Group {
  return punch([[x0, y0, -d], [x1, y0, -d], [x1, y1, -d], [x0, y1, -d]], visible);
}

/**
 * A cell group: one cellGeometry wall (a flat rectangle facing the camera at depth d) and a furniture mesh. An
 * unclipped cell is made the way the runtime makes one: clipped, then released (setCellStencilClip false keeps the
 * Equal func / ref / mask on the materials and only clears stencilWrite).
 */
function cell(x0: number, x1: number, y0: number, y1: number, d: number, clipped = true): { group: THREE.Group; wall: THREE.Mesh; furniture: THREE.Mesh } {
  const group = new THREE.Group();
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([x0, y0, -d, x1, y0, -d, x1, y1, -d, x0, y0, -d, x1, y1, -d, x0, y1, -d], 3));
  const wall = new THREE.Mesh(geo, [new THREE.MeshLambertMaterial()]);
  wall.userData.cellGeometry = true;
  const furniture = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), new THREE.MeshLambertMaterial());
  furniture.position.set(100, 0, -d);
  group.add(wall, furniture);
  group.updateMatrixWorld(true);
  setCellStencilClip(group, true);
  if (!clipped) setCellStencilClip(group, false);
  markWallDrawn(wall); // as after its first frame (the first-draw rule has its own test)
  return { group, wall, furniture };
}

/** Every wall mesh of every registered cell marked drawn, as after the first frames (fixtures that never rendered). */
function markRegistryDrawn(registry: ReadonlyMap<number, DoorwayCullBlock>): void {
  // Walls and furniture alike, as after their first frame (the first-draw rule has its own tests).
  for (const b of registry.values()) for (const c of b.meshes.values()) c.traverse((o) => { if ((o as THREE.Mesh).isMesh) markWallDrawn(o); });
}

function block(cells: THREE.Object3D[], punches: (THREE.Object3D | { visible: boolean } | null)[]): Map<number, DoorwayCullBlock> {
  const meshes = new Map<number, THREE.Object3D>();
  cells.forEach((c, i) => meshes.set(0x100 + i, c));
  return new Map([[0xa9b4, { meshes, gates: punches.map((p) => ({ punch: p })) }]]);
}

// The doorway: NDC [-0.1, 0.1] x [-0.2, 0.2] (a 2 x 4 m opening at 10 m).
const DOOR = () => facing(-1, 1, -2, 2, 10);

describe('doorway-rectangle wall cull: synthetic cases', () => {
  it('culls a clipped wall whose box misses the punch, keeps one that meets it; furniture is never touched', () => {
    const far = cell(5, 7, -1, 1, 10); // NDC x [0.5, 0.7]
    const near = cell(0.5, 3, -1, 1, 10); // NDC x [0.05, 0.3]: overlaps the door
    const cull = new DoorwayRectCull();
    cull.update(block([far.group, near.group], [DOOR()]), cam());
    expect(far.wall.visible).toBe(false);
    expect(near.wall.visible).toBe(true);
    expect(far.furniture.visible).toBe(true);
    expect(cull.stats).toMatchObject({ punches: 1, rects: 2, clippedMeshes: 2, culled: 1, keptOverlap: 1, keptBehind: 0 });
  });

  it('never culls an unclipped wall (no stencil clip on its materials)', () => {
    const c = cell(5, 7, -1, 1, 10, false);
    expect(wallMeshClipped(c.wall)).toBe(false);
    new DoorwayRectCull().update(block([c.group], [DOOR()]), cam());
    expect(c.wall.visible).toBe(true);
  });

  it('never culls a RELEASED wall: its materials keep the Equal func, ref and mask, but no stencil test runs', () => {
    const c = cell(5, 7, -1, 1, 10, false); // far outside the doorway: a clipped wall here is culled
    const m = (c.wall.material as THREE.Material[])[0];
    expect([m.stencilWrite, m.stencilFunc, m.stencilRef & 0x80, m.stencilFuncMask & 0x80]).toEqual([false, THREE.EqualStencilFunc, 0x80, 0x80]);
    expect(wallMeshClipped(c.wall)).toBe(false);
    const cull = new DoorwayRectCull();
    cull.update(block([c.group], [DOOR()]), cam());
    expect(c.wall.visible).toBe(true);
    expect(cull.stats.clippedMeshes).toBe(0);
    // Control: the same wall clipped again is culled.
    setCellStencilClip(c.group, true);
    cull.update(block([c.group], [DOOR()]), cam());
    expect(c.wall.visible).toBe(false);
  });

  it('never culls a wall three has not drawn yet; its first draw (any render, e.g. the warm upload) lets the cull hide it', () => {
    const c = cell(5, 7, -1, 1, 10);
    const geo = c.wall.geometry.clone();
    geo.addGroup(0, 6, 0); // a material array draws only through groups
    const fresh = new THREE.Mesh(geo, (c.wall.material as THREE.Material[]).map((m) => m.clone()));
    fresh.userData.cellGeometry = true;
    c.group.add(fresh);
    c.group.updateMatrixWorld(true);
    expect(wallMeshClipped(fresh)).toBe(true);
    const cull = new DoorwayRectCull();
    cull.update(block([c.group], [DOOR()]), cam());
    expect(fresh.visible).toBe(true);
    expect(c.wall.visible).toBe(false); // the drawn sibling is culled
    expect(cull.stats.keptFirstDraw).toBe(1);
    // A render that includes it (the warm's scissored upload draw, or the world frame) is its first draw.
    const { renderer } = createStubRenderer();
    const scene = new THREE.Scene();
    scene.add(fresh);
    renderer.render(scene, cam());
    expect(wallDrawnOnce(fresh)).toBe(true);
    c.group.add(fresh);
    c.group.updateMatrixWorld(true);
    cull.update(block([c.group], [DOOR()]), cam());
    expect(fresh.visible).toBe(false);
    expect(cull.stats.keptFirstDraw).toBe(0);
  });

  it('a wall with one material not clipped is kept', () => {
    const c = cell(5, 7, -1, 1, 10);
    (c.wall.material as THREE.Material[]).push(new THREE.MeshLambertMaterial());
    new DoorwayRectCull().update(block([c.group], [DOOR()]), cam());
    expect(c.wall.visible).toBe(true);
  });

  it('keeps a wall inside the margin of a punch rectangle (gap 0.01 NDC < margin), culls one past it', () => {
    expect(DOORWAY_CULL_MARGIN_NDC).toBeGreaterThan(0.01);
    const inMargin = cell(1.1, 3, -1, 1, 10); // NDC x0 0.11: 0.01 right of the door's 0.1
    const past = cell(1.5, 3, -1, 1, 10); // NDC x0 0.15: 0.05 right of it
    new DoorwayRectCull().update(block([inMargin.group, past.group], [DOOR()]), cam());
    expect(inMargin.wall.visible).toBe(true);
    expect(past.wall.visible).toBe(false);
  });

  it('keeps a wall whose box has a corner behind the camera', () => {
    const c = cell(5, 7, -1, 1, 10);
    const geo = c.wall.geometry;
    // Stretch the box to z = +1 (behind the eye): its projection is unbounded.
    const p = geo.getAttribute('position') as THREE.BufferAttribute;
    p.setZ(0, 1); p.needsUpdate = true; geo.boundingBox = null;
    const cull = new DoorwayRectCull();
    cull.update(block([c.group], [DOOR()]), cam());
    expect(c.wall.visible).toBe(true);
    expect(cull.stats.keptBehind).toBe(1);
  });

  it('keep reasons (step 0): each clipped wall the cull keeps is counted under exactly one reason, and the culled ones under none', () => {
    const far = cell(5, 7, -1, 1, 10); // culled
    const near = cell(0.5, 3, -1, 1, 10); // overlaps the door
    const behind = cell(5, 7, -1, 1, 10);
    const p = behind.wall.geometry.getAttribute('position') as THREE.BufferAttribute;
    p.setZ(0, 1); p.needsUpdate = true; behind.wall.geometry.boundingBox = null; // a corner behind the eye
    const fresh = cell(-7, -5, -1, 1, 10);
    const geo = fresh.wall.geometry.clone();
    geo.addGroup(0, 6, 0);
    const unseen = new THREE.Mesh(geo, (fresh.wall.material as THREE.Material[]).map((m) => m.clone()));
    unseen.userData.cellGeometry = true;
    fresh.group.add(unseen);
    fresh.group.updateMatrixWorld(true);
    fresh.group.remove(fresh.wall); // the drawn wall goes; only the never-drawn one stays in this cell
    const cull = new DoorwayRectCull();
    cull.update(block([far.group, near.group, behind.group, fresh.group], [DOOR()]), cam());
    expect(cull.keep.wall).toMatchObject({ unionOverlap: 1, behindEye: 1, firstDraw: 1, noBound: 0, floodFallback: 0, roomOverlap: 0 });
    expect(Object.values(cull.keep.wall).reduce((a, b) => a + b, 0) + cull.stats.culled).toBe(cull.stats.clippedMeshes);
    expect(cull.stats).toMatchObject({ culled: 1, keptOverlap: 1, keptBehind: 1, keptFirstDraw: 1 });
    // Furniture is never clipped in these fixtures, so it never reaches the keep table.
    expect(Object.values(cull.keep.furniture).concat(Object.values(cull.keep.part)).every((n) => n === 0)).toBe(true);
    // The counts are a copy; the next update starts them from zero.
    cull.keepReasonCounts().wall.unionOverlap = 99;
    expect(cull.keep.wall.unionOverlap).toBe(1);
    cull.update(block([far.group], [DOOR()]), cam());
    expect(Object.values(cull.keep.wall).every((n) => n === 0)).toBe(true);
  });

  it('keep reasons: the detail log lists each kept mesh once (kind, reason, name, cell key) while it is on, and is empty when it is off', () => {
    const near = cell(0.5, 3, -1, 1, 10);
    near.wall.name = 'near_wall';
    const reg = block([near.group], [DOOR()]);
    const cull = new DoorwayRectCull();
    cull.update(reg, cam());
    expect(cull.keepLog).toEqual([]);
    cull.keepLogOn = true;
    cull.update(reg, cam());
    expect(cull.keepLog).toEqual([{ kind: 'wall', reason: 'unionOverlap', name: 'near_wall', cell: 0xa9b4 * 65536 + 0x100 }]);
  });

  it('active tells a cull that kept nothing from a cull that is not running (acDebug.doorwayKeepReasons reports it)', () => {
    const far = cell(5, 7, -1, 1, 10);
    const reg = block([far.group], [DOOR()]);
    const cull = new DoorwayRectCull();
    expect(cull.active).toBe(false);
    cull.frame(true, reg, cam());
    expect(cull.active).toBe(true); // it ran, and kept no wall: every keep count is 0 and active is true
    expect(Object.values(cull.keep.wall).every((n) => n === 0)).toBe(true);
    cull.frame(false, reg, cam());
    expect(cull.active).toBe(false); // standing down: the same zeros mean "not running"
    cull.frame(true, reg, cam());
    expect(cull.active).toBe(true);
    cull.release();
    expect(cull.active).toBe(false);
    cull.frame(true, reg, cam());
    cull.frame(false, reg, cam());
    cull.frame(false, reg, cam()); // already down and nothing to release
    expect(cull.active).toBe(false);
    // An unreadable punch releases the frame, and a throwing registry is absorbed.
    cull.update(block([far.group], [DOOR(), { visible: true }]), cam());
    expect(cull.stats.unreadablePunch).toBe(true);
    expect(cull.active).toBe(false);
    cull.update(reg, cam());
    expect(cull.active).toBe(true);
    const bad = { gates: [], get meshes(): Map<number, THREE.Object3D> { throw new Error('broken block'); } };
    const orig = console.error;
    console.error = () => {};
    try { cull.safeFrame(true, new Map([...reg, [2, bad as unknown as DoorwayCullBlock]]), cam()); } finally { console.error = orig; }
    expect(cull.active).toBe(false);
  });

  it('a hidden punch (closed gate) adds no rectangle; a visible one of any gate (complete or not) does', () => {
    const c = cell(5, 7, -1, 1, 10);
    const over = facing(5, 7, -1, 1, 10, false); // covers the wall, but its gate is closed
    const cull = new DoorwayRectCull();
    cull.update(block([c.group], [DOOR(), over]), cam());
    expect(c.wall.visible).toBe(false);
    over.visible = true; // the shared bit: any visible punch's pixels count, whichever gate owns it
    cull.update(block([c.group], [DOOR(), over]), cam());
    expect(c.wall.visible).toBe(true);
  });

  it('keeps a wall on the line of a punch seen edge-on (a zero-area rectangle still counts)', () => {
    // A doorway in the plane x = 0, which holds the eye: it projects onto NDC x = 0.
    const edgeOn = punch([[0, -1, -9], [0, 1, -9], [0, 1, -11], [0, -1, -11]]);
    const c = cell(-0.5, 0.5, 0.3, 0.6, 10); // NDC x [-0.05, 0.05], y [0.03, 0.06]
    new DoorwayRectCull().update(block([c.group], [edgeOn]), cam());
    expect(c.wall.visible).toBe(true);
  });

  it('a visible punch whose geometry cannot be read culls nothing', () => {
    const c = cell(5, 7, -1, 1, 10);
    const cull = new DoorwayRectCull();
    cull.update(block([c.group], [DOOR(), { visible: true }]), cam());
    expect(c.wall.visible).toBe(true);
    expect(cull.stats.unreadablePunch).toBe(true);
  });

  it('disabling restores every hidden mesh; a re-decided mesh is restored; a mesh hidden by someone else stays hidden', () => {
    const a = cell(5, 7, -1, 1, 10);
    const b = cell(-7, -5, -1, 1, 10);
    const other = cell(5, 7, 2, 3, 10);
    other.wall.visible = false; // hidden by something else
    const reg = block([a.group, b.group, other.group], [DOOR()]);
    const cull = new DoorwayRectCull();
    cull.frame(true, reg, cam());
    expect([a.wall.visible, b.wall.visible]).toEqual([false, false]);
    expect(cull.hiddenCount).toBe(2);
    // A second doorway over b opens: b's box now meets a punch rectangle and b is restored in the same update.
    const reg2 = block([a.group, b.group, other.group], [DOOR(), facing(-7, -5, -1, 1, 10)]);
    cull.frame(true, reg2, cam());
    expect([a.wall.visible, b.wall.visible]).toEqual([false, true]);
    expect(cull.hiddenCount).toBe(1);
    cull.frame(false, reg, cam());
    expect([a.wall.visible, b.wall.visible, other.wall.visible]).toEqual([true, true, false]);
    expect(cull.hiddenCount).toBe(0);
  });

  it('a hidden cell group restores its walls (the cull only holds walls of drawn cells)', () => {
    const a = cell(5, 7, -1, 1, 10);
    const reg = block([a.group], [DOOR()]);
    const cull = new DoorwayRectCull();
    cull.update(reg, cam());
    expect(a.wall.visible).toBe(false);
    a.group.visible = false;
    cull.update(reg, cam());
    expect(a.wall.visible).toBe(true);
  });

  it('enabled only with the switch, the clip, the landscape and a stencil buffer, and never on an indoor-view frame', () => {
    const on: DoorwayCullConditions = { switchOn: true, clipEnabled: true, landscapeVisible: true, indoorView: false, stencil: true };
    expect(doorwayCullEnabled(on)).toBe(true);
    expect(doorwayCullEnabled({ ...on, switchOn: false })).toBe(false);
    expect(doorwayCullEnabled({ ...on, clipEnabled: false })).toBe(false);
    expect(doorwayCullEnabled({ ...on, landscapeVisible: false })).toBe(false);
    expect(doorwayCullEnabled({ ...on, indoorView: true })).toBe(false);
    expect(doorwayCullEnabled({ ...on, stencil: false })).toBe(false);
  });

  it('doorwayCullConditions: what main.ts reads becomes the conditions (both switches, indoor view, stencil from the renderer)', () => {
    const { renderer } = createStubRenderer();
    const base = { pageSwitch: true, debugOn: true, clipEnabled: true, landscapeVisible: true, indoorView: null, renderer };
    expect(doorwayCullConditions(base)).toEqual({ switchOn: true, clipEnabled: true, landscapeVisible: true, indoorView: false, stencil: true });
    expect(doorwayCullEnabled(doorwayCullConditions(base))).toBe(true);
    expect(doorwayCullEnabled(doorwayCullConditions({ ...base, pageSwitch: false }))).toBe(false);
    expect(doorwayCullEnabled(doorwayCullConditions({ ...base, debugOn: false }))).toBe(false);
    expect(doorwayCullEnabled(doorwayCullConditions({ ...base, clipEnabled: false }))).toBe(false);
    expect(doorwayCullEnabled(doorwayCullConditions({ ...base, landscapeVisible: false }))).toBe(false);
    expect(doorwayCullEnabled(doorwayCullConditions({ ...base, indoorView: { cells: [] } }))).toBe(false);
    expect(doorwayCullEnabled(doorwayCullConditions({ ...base, renderer: null }))).toBe(false);
  });

  it('runDoorwayRectCull (main.ts\'s whole call): raw state in, the guarded frame out', () => {
    const { renderer } = createStubRenderer();
    const far = cell(5, 7, -1, 1, 10);
    const reg = block([far.group], [DOOR()]);
    const cull = new DoorwayRectCull();
    const on = { pageSwitch: true, debugOn: true, clipEnabled: true, landscapeVisible: true, indoorView: null, renderer, cullCastersPage: true, cullCastersDebug: true, flood: DOORWAY_FLOOD_OFF, occlusion: DOORWAY_OCCLUSION_OFF, planes: DOORWAY_PLANES_OFF };
    runDoorwayRectCull(cull, on, reg, cam());
    expect(far.wall.visible).toBe(false);
    // Each input that turns the cull off releases it on the next frame.
    for (const off of [{ pageSwitch: false }, { debugOn: false }, { clipEnabled: false }, { landscapeVisible: false },
      { indoorView: { cells: [] } }, { renderer: null }]) {
      runDoorwayRectCull(cull, { ...on, ...off }, reg, cam());
      expect(far.wall.visible).toBe(true);
      runDoorwayRectCull(cull, on, reg, cam());
      expect(far.wall.visible).toBe(false);
    }
    // It is the guarded frame: a throwing block is absorbed and every wall shown.
    const bad = { gates: [], get meshes(): Map<number, THREE.Object3D> { throw new Error('broken block'); } };
    const orig = console.error;
    console.error = () => {};
    try {
      expect(() => runDoorwayRectCull(cull, on, new Map([...reg, [2, bad as unknown as DoorwayCullBlock]]), cam())).not.toThrow();
    } finally { console.error = orig; }
    expect(far.wall.visible).toBe(true);
  });

  it('safeFrame: a throwing registry leaves nothing hidden, does not escape, and logs once', () => {
    const far = cell(5, 7, -1, 1, 10);
    const reg = block([far.group], [DOOR()]);
    const cull = new DoorwayRectCull();
    cull.safeFrame(true, reg, cam());
    expect(far.wall.visible).toBe(false); // culled by a good frame
    // A block whose meshes getter throws, after a good block whose walls the failing update already hid: one hidden
    // before (far) and one hidden for the first time by the failing update (far2).
    const far2 = cell(-7, -5, -1, 1, 10);
    const bad = { gates: [], get meshes(): Map<number, THREE.Object3D> { throw new Error('broken block'); } };
    const broken = new Map<number, DoorwayCullBlock>([...block([far.group, far2.group], [DOOR()]), [0xa9b5, bad as unknown as DoorwayCullBlock]]);
    const errors: unknown[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => { errors.push(a); };
    try {
      expect(() => cull.safeFrame(true, broken, cam())).not.toThrow();
      expect(far.wall.visible).toBe(true);
      expect(far2.wall.visible).toBe(true);
      expect(cull.hiddenCount).toBe(0);
      cull.safeFrame(true, broken, cam());
      expect(far.wall.visible).toBe(true);
    } finally { console.error = orig; }
    expect(errors.length).toBe(1);
    // A good frame afterwards culls again.
    cull.safeFrame(true, reg, cam());
    expect(far.wall.visible).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// DAT case: the census world at Holtburg (tools/draw-census.ts's park spot), classic, census heading 7 of 12.

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const VIEW_W = 1568, VIEW_H = 775; // CENSUS_VIEWPORT
const PARK = { x: 32532, z: 34567 };

/** Clip-space vertices of a world triangle, cut at w >= 1e-5, as screen-pixel points (x right, y up). */
describe('doorway-rectangle wall cull: acgl2 threeOff (three draws no wall, so the first-draw rule must not hold the cull off)', () => {
  afterEach(() => { threeOffGate.active = null; });
  it('wallDrawnOnce answers true for a mesh three never drew while the gate is on, and the old answer (false until drawn) once it is off', () => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
    threeOffGate.active = () => true;
    expect(wallDrawnOnce(mesh)).toBe(true);
    threeOffGate.active = () => false;
    expect(wallDrawnOnce(mesh)).toBe(false); // the control: the rule itself is intact (this call hooks the mesh for its first draw)
    threeOffGate.active = null;
    expect(wallDrawnOnce(mesh)).toBe(false);
  });
});

describe('doorway-rectangle wall cull: the stencil every later draw tests is unchanged', () => {
  /** A frame: the punch, one wall inside the doorway, one wall outside it, and a terrain overlay testing NotEqual. */
  function frame(wallWritesStencil: boolean) {
    const { renderer } = createStubRenderer();
    const scene = new THREE.Scene();
    const door = DOOR();
    door.renderOrder = -5;
    const inside = cell(-0.5, 0.5, -1, 1, 12);
    const outside = cell(5, 6, -1, 1, 12);
    for (const w of [inside.wall, outside.wall]) w.geometry.addGroup(0, 6, 0); // a material array draws per group
    if (wallWritesStencil) {
      for (const m of outside.wall.material as THREE.Material[]) { m.stencilWriteMask = 0xff; m.stencilZPass = THREE.ReplaceStencilOp; }
    }
    const overlay = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.MeshLambertMaterial({ transparent: true, depthWrite: false }));
    overlay.position.set(0, 0, -30);
    Object.assign(overlay.material, { stencilWrite: true, stencilWriteMask: 0, stencilRef: 0x80, stencilFuncMask: 0x80, stencilFunc: THREE.NotEqualStencilFunc });
    scene.add(door, inside.group, outside.group, overlay);
    const camera = cam();
    const trace = stencilTracer(renderer);
    const cull = new DoorwayRectCull();
    const reg = block([inside.group, outside.group], [door]);
    const a = trace(() => renderer.render(scene, camera));
    markRegistryDrawn(reg);
    cull.update(reg, camera);
    const b = trace(() => renderer.render(scene, camera));
    return { a, b, cull, outside, inside, overlay };
  }

  it('setCellStencilClip walls write no stencil, the cull removes only their draws, and the stencil writes match draw for draw', () => {
    const { a, b, outside, inside, overlay } = frame(false);
    expect(outside.wall.visible).toBe(false); // culled in B
    expect(a.wallWrites + b.wallWrites).toBe(0);
    expect(b.writes).toEqual(a.writes);
    expect(a.writes.some((w) => w.startsWith('draw '))).toBe(true); // the punch mark pass is seen
    expect(a.drawn.filter((o) => o !== outside.wall)).toEqual(b.drawn);
    expect(b.drawn).toContain(inside.wall);
    expect(b.drawn).toContain(overlay);
  });

  it('keeps a clipped wall whose material can write stencil, so the writes still match', () => {
    const { a, b, outside, cull } = frame(true);
    expect(writesStencil((outside.wall.material as THREE.Material[])[0])).toBe(true);
    expect(wallMeshClipped(outside.wall)).toBe(false);
    expect(outside.wall.visible).toBe(true);
    expect(cull.stats.culled).toBe(0);
    expect(a.wallWrites).toBeGreaterThan(0);
    expect(b.writes).toEqual(a.writes);
  });

  it('writesStencil: write mask 0 or all-Keep ops cannot change the stencil', () => {
    const m = new THREE.MeshBasicMaterial();
    m.stencilWrite = true; m.stencilWriteMask = 0; m.stencilZPass = THREE.ReplaceStencilOp;
    expect(writesStencil(m)).toBe(false);
    m.stencilWriteMask = 0x80; m.stencilZPass = THREE.KeepStencilOp;
    expect(writesStencil(m)).toBe(false);
    m.stencilFail = THREE.IncrementStencilOp;
    expect(writesStencil(m)).toBe(true);
    m.stencilWrite = false;
    expect(writesStencil(m)).toBe(false);
  });
});

function screenPolygon(vp: THREE.Matrix4, a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): [number, number][] {
  const v = [a, b, c].map((p) => new THREE.Vector4(p.x, p.y, p.z, 1).applyMatrix4(vp));
  const out: THREE.Vector4[] = [];
  for (let i = 0; i < 3; i++) {
    const p = v[i], q = v[(i + 1) % 3];
    const dp = p.w - 1e-5, dq = q.w - 1e-5;
    if (dp >= 0) out.push(p);
    if ((dp >= 0) !== (dq >= 0)) out.push(p.clone().lerp(q, dp / (dp - dq)));
  }
  return out.map((p) => [((p.x / p.w) + 1) * 0.5 * VIEW_W, ((p.y / p.w) + 1) * 0.5 * VIEW_H]);
}

/** Visit every pixel whose centre lies in the convex polygon (edges inclusive); stop early when visit returns true. */
function rasterize(poly: [number, number][], visit: (px: number, py: number) => boolean): boolean {
  if (poly.length < 3) return false;
  let area = 0;
  for (let i = 0; i < poly.length; i++) { const [x0, y0] = poly[i]; const [x1, y1] = poly[(i + 1) % poly.length]; area += x0 * y1 - x1 * y0; }
  if (area === 0) return false;
  const s = Math.sign(area);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of poly) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const ix0 = Math.max(0, Math.floor(minX - 1)), ix1 = Math.min(VIEW_W - 1, Math.ceil(maxX + 1));
  const iy0 = Math.max(0, Math.floor(minY - 1)), iy1 = Math.min(VIEW_H - 1, Math.ceil(maxY + 1));
  for (let py = iy0; py <= iy1; py++) {
    for (let px = ix0; px <= ix1; px++) {
      const cx = px + 0.5, cy = py + 0.5;
      let inside = true;
      for (let i = 0; i < poly.length && inside; i++) {
        const [x0, y0] = poly[i]; const [x1, y1] = poly[(i + 1) % poly.length];
        if (s * ((x1 - x0) * (cy - y0) - (y1 - y0) * (cx - x0)) < 0) inside = false;
      }
      if (inside && visit(px, py)) return true;
    }
  }
  return false;
}

/** Whether any triangle of a wall mesh (or every instance of an InstancedMesh) covers a marked pixel centre. */
function wallCoversMarked(mesh: THREE.Mesh, vp: THREE.Matrix4, marked: Uint8Array): boolean {
  const inst = mesh as THREE.InstancedMesh;
  if (inst.isInstancedMesh) {
    const im = new THREE.Matrix4(), world = new THREE.Matrix4();
    for (let k = 0; k < inst.count; k++) {
      inst.getMatrixAt(k, im);
      world.multiplyMatrices(mesh.matrixWorld, im);
      if (meshCoversMarked(mesh, world, vp, marked)) return true;
    }
    return false;
  }
  return meshCoversMarked(mesh, mesh.matrixWorld, vp, marked);
}

function meshCoversMarked(mesh: THREE.Mesh, matrixWorld: THREE.Matrix4, vp: THREE.Matrix4, marked: Uint8Array): boolean {
  const pos = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
  const index = mesh.geometry.index;
  const n = index ? index.count : pos.count;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (let i = 0; i + 2 < n; i += 3) {
    const ia = index ? index.getX(i) : i, ib = index ? index.getX(i + 1) : i + 1, ic = index ? index.getX(i + 2) : i + 2;
    a.fromBufferAttribute(pos, ia).applyMatrix4(matrixWorld);
    b.fromBufferAttribute(pos, ib).applyMatrix4(matrixWorld);
    c.fromBufferAttribute(pos, ic).applyMatrix4(matrixWorld);
    if (rasterize(screenPolygon(vp, a, b, c), (px, py) => marked[py * VIEW_W + px] === 1)) return true;
  }
  return false;
}

describe.skipIf(!HAS_DATS)('doorway-rectangle wall cull: Holtburg, census heading 7 (DATs)', () => {
  let result: { culled: THREE.Mesh[]; keptClipped: THREE.Mesh[]; furnitureCulled: THREE.Mesh[]; furnitureKept: THREE.Mesh[]; vp: THREE.Matrix4; marked: Uint8Array; markedCount: number; punches: number;
    traceA: StencilTrace; traceB: StencilTrace };

  beforeAll(async () => {
    const { RegionDesc } = await import('../packages/dat-parser/src/file-types/RegionDesc.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const { TIER_ROWS } = await import('../packages/renderer/src/dreamweave/gfx/qualityTiers.js');
    const { tierConfigRows, headingYaw } = await import('../tools/lib/draw-census-lib.js');
    const { assembleCensusWorld } = await import('../tools/lib/draw-census/world.js');
    const { frameStep, placeCamera, streamSettled, terrainHeightAt } = await import('../tools/lib/draw-census/frame.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const regionDesc = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    const config = tierConfigRows(TIER_ROWS.classic as Record<string, unknown>);
    // Draw distance 3 (not the census's 8): the cells seen through doorways at the park are all within it, and it
    // keeps the worker under its heap cap.
    const world = assembleCensusWorld({ portalDb, cellDb, regionDesc }, {
      blockX: 0xa9, blockY: 0xb4, ldd: 3, degMul: 1, timeOfDay: 0.5, dayGroup: 0,
      degrade: { degradeDistance: config.degradeDistance, adaptiveDegradeBias: config.adaptiveDegradeBias, adaptiveDegrade: config.adaptiveDegrade },
      buildingDetailTextures: config.buildingDetailTextures,
    });
    streamSettled(world, PARK.x, PARK.z, 0);
    const feetY = terrainHeightAt(world, PARK.x, PARK.z);
    placeCamera(world, { kind: 'rig', x: PARK.x, z: PARK.z, yaw: headingYaw(7, 12) }, feetY);
    // The census frame step with ITS cull off; the cull under test runs on the state it leaves.
    frameStep(world, { playerX: PARK.x, playerZ: PARK.z, feetY, surfaceCellId: 0, objects: null, doorwayCull: false });
    const camera = world.sceneManager.camera;
    const registry = world.landblockObjects.surfaceCellRegistry;
    const cull = new DoorwayRectCull();
    markRegistryDrawn(registry);
    cull.update(registry, camera);

    camera.updateMatrixWorld();
    const vp = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    // Every pixel centre any visible punch triangle covers (no depth test: a superset of what the mark pass marks).
    const marked = new Uint8Array(VIEW_W * VIEW_H);
    let markedCount = 0, punches = 0;
    for (const blk of registry.values()) {
      for (const gate of blk.gates ?? []) {
        if (!gate.punch?.visible) continue;
        punches++;
        const tris = punchWorldTriangles(gate.punch)!;
        for (let t = 0; t < tris.length; t += 9) {
          const v = [0, 1, 2].map((k) => new THREE.Vector3(tris[t + k * 3], tris[t + k * 3 + 1], tris[t + k * 3 + 2]));
          rasterize(screenPolygon(vp, v[0], v[1], v[2]), (px, py) => {
            if (marked[py * VIEW_W + px] === 0) { marked[py * VIEW_W + px] = 1; markedCount++; }
            return false;
          });
        }
      }
    }
    const culled: THREE.Mesh[] = [], keptClipped: THREE.Mesh[] = [];
    const furnitureCulled: THREE.Mesh[] = [], furnitureKept: THREE.Mesh[] = [];
    for (const blk of registry.values()) {
      for (const group of blk.meshes.values()) {
        if (!group.visible) continue;
        group.traverse((o) => {
          const m = o as THREE.Mesh;
          if (!m.isMesh || m.userData.cellGeometry || !furnitureClipped(m)) return;
          if (cull.isCulled(m)) furnitureCulled.push(m);
          else if (m.visible) furnitureKept.push(m);
        });
        for (const child of group.children) {
          const m = child as THREE.Mesh;
          if (!m.isMesh || !m.userData.cellGeometry) continue;
          if (cull.isCulled(m)) culled.push(m);
          else if (m.visible && wallMeshClipped(m)) keptClipped.push(m);
        }
      }
    }
    // The frame's stencil history with the cull released (A) and applied (B), through three on the stub context.
    const trace = stencilTracer(world.sceneManager.renderer!);
    cull.release();
    const traceA = trace(() => world.sceneManager.render());
    markRegistryDrawn(registry);
    cull.update(registry, camera);
    const traceB = trace(() => world.sceneManager.render());
    cull.afterRender();
    result = { culled, keptClipped, furnitureCulled, furnitureKept, vp, marked, markedCount, punches, traceA, traceB };
  }, 240000);

  it('culls walls there, and no triangle of a culled wall covers a punched pixel centre', () => {
    const { culled, vp, marked, punches, markedCount } = result;
    expect(punches).toBeGreaterThan(0);
    expect(markedCount).toBeGreaterThan(0);
    expect(culled.length).toBeGreaterThan(20);
    const covering = culled.filter((m) => wallCoversMarked(m, vp, marked)).map((m) => m.parent?.name ?? '?');
    expect(covering).toEqual([]);
  });

  it('the stencil every later draw (the terrain overlays) tests is the same with the cull: no wall writes stencil, the writes match in order, and only culled walls\' draws are gone', () => {
    const { traceA, traceB, culled, furnitureCulled } = result;
    expect(traceA.wallWrites).toBe(0);
    expect(traceB.writes).toEqual(traceA.writes); // the furniture's per-draw clip writes no stencil either
    expect(traceA.writes.filter((w) => w.startsWith('clear ')).length).toBeGreaterThan(0); // the frame's stencil clear
    const gone = new Set<THREE.Object3D>([...culled, ...furnitureCulled]);
    expect(traceA.drawn.filter((o) => !gone.has(o))).toEqual(traceB.drawn);
    expect(traceA.drawn.length - traceB.drawn.length).toBeGreaterThan(20);
  });

  it('culls clipped furniture there, and no triangle of any instance of a culled furniture mesh covers a punched pixel centre', () => {
    const { furnitureCulled, furnitureKept, vp, marked } = result;
    expect(furnitureCulled.length).toBeGreaterThan(20);
    expect(furnitureCulled.filter((m) => wallCoversMarked(m, vp, marked)).map((m) => m.name)).toEqual([]);
    // Positive control: kept clipped furniture does reach punched pixels.
    expect(furnitureKept.some((m) => wallCoversMarked(m, vp, marked))).toBe(true);
  });

  it('positive control: some kept clipped wall does cover punched pixels (the rasterizer sees coverage)', () => {
    const { keptClipped, vp, marked } = result;
    expect(keptClipped.some((m) => wallCoversMarked(m, vp, marked))).toBe(true);
  });
});
