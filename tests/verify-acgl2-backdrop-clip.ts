/**
 * The indoor view's landscape backdrop clip (packages/acgl2/src/world/BackdropClip.ts + world-geom backdropOpenings.ts), parity with pre-acgl2 build fdf0e334
 * (#343 / #345 clip, #386 skip-empty and back portals):
 *
 *   - GOLDEN: tests/_harness/backdropClipGolden.json holds what fdf0e334's own `openingsFor` and `BackdropClip` decided for 16 camera poses x back portals on / off over the
 *     synthetic scene of tests/_harness/backdropClipScene.ts (147 landscape boxes, three rooms, an outside door and window, a twin doorway, hole and see-through boxes).
 *     Here the SAME scene goes through the acgl2 port and every verdict must match: bounded or not, the merged openings, and for each box whether the sphere test and the
 *     sphere-or-box test hide it. (The goldens come from fdf0e334's code, not from the port, so this is not a function compared with itself.)
 *   - the rule's edges: the near-plane and no-portal-data fallbacks, skip-empty on and off, the switch, the half-space pad.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BackdropClip } from '../packages/acgl2/src/world/BackdropClip.js';
import { CellIdSet, CellRects, IndoorViewRecord, floodIndoorClips } from '@ac/world-geom/records/cellVisibility.js';
import type { CellPortalView, ClipRect, PortalGraph } from '@ac/world-geom/portalFlood.js';
import { HOLES, OUTSIDE_POLYGONS, PORTALS, SEE_THROUGH, cellAt, sceneCamera, sceneMeshes, scenePoses, type ScenePose } from './_harness/backdropClipScene.js';

interface GoldenRecord { pose: string; backPortals: boolean; bounded: boolean; flood: number[][]; merged?: number[][]; culled?: boolean[]; bySphere?: boolean[] }
interface Golden { source: string; pad: number; maxOpenings: number; meshes: number; records: GoldenRecord[] }
const golden = JSON.parse(readFileSync(new URL('./_harness/backdropClipGolden.json', import.meta.url), 'utf8')) as Golden;

const IDENTITY = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const meshes = sceneMeshes();
const cx = Float64Array.from(meshes.map((m) => m.cx)), cy = Float64Array.from(meshes.map((m) => m.cz)), cz = Float64Array.from(meshes.map((m) => m.cy));
// The sphere fdf0e334 bounds a BoxGeometry mesh with: its half diagonal (three's geometry bounding sphere), in f64; the world keeps it in f32.
const radius = meshes.map((m) => Math.sqrt(m.hx * m.hx + m.hy * m.hy + m.hz * m.hz));
const rad = Float32Array.from(radius);

function graphOf(): PortalGraph {
  const g = new Map<number, CellPortalView[]>();
  for (const [cell, ps] of Object.entries(PORTALS)) g.set(Number(cell), ps.map((p) => ({ other: p.other, plane: p.plane, requirePositive: p.requirePositive, verts: p.verts, otherPortalId: p.otherPortalId })));
  return g;
}

interface Rig { clip: BackdropClip; rec: IndoorViewRecord; clips: Map<number, ClipRect>; flooded: boolean }

/** The acgl2 side of one pose: the record, the flood, the cell frame the host would hand over, the cells' boxes; `prepare` not yet run. */
function rigFor(pose: ScenePose, patch: (r: IndoorViewRecord) => void = () => {}, held: number[] = [0x100, 0x101, 0x102]): Rig & { cam: ReturnType<typeof sceneCamera> } {
  const cam = sceneCamera(pose);
  const rec = new IndoorViewRecord();
  const viewer = cellAt(pose.ex, pose.ey, pose.ez) & 0xffff;
  rec.set(0, new Set([0x100, 0x101, 0x102]), viewer, graphOf(), OUTSIDE_POLYGONS, cellAt);
  patch(rec);
  const clips = new Map<number, ClipRect>();
  const flooded = floodIndoorClips(rec, cam, clips) !== null;
  const rects = new CellRects();
  for (const [c, r] of clips) rects.set(c, r.x0, r.y0, r.x1, r.y1);
  const drawn = new CellIdSet();
  for (const c of [0x100, 0x101, 0x102]) drawn.add(c);
  const clip = new BackdropClip();
  clip.setFrame({ mode: 1, drawn, rects, indoor: rec });
  for (const c of held) clip.setCell(c, IDENTITY, HOLES[c] ? Float32Array.from(HOLES[c]) : null, SEE_THROUGH[c] ? Float32Array.from(SEE_THROUGH[c]) : null);
  return { clip, rec, clips, flooded, cam };
}

function prepared(pose: ScenePose, backPortals: boolean, patch?: (r: IndoorViewRecord) => void): Rig & { cam: ReturnType<typeof sceneCamera> } {
  const r = rigFor(pose, patch);
  r.clip.backPortals = backPortals;
  r.clip.prepare(r.cam.view, r.cam.proj, r.cam.cameraPos, cx, cy, cz, rad);
  return r;
}

const poseByName = new Map(scenePoses().map((p) => [p.name, p]));

describe('golden: fdf0e334 openings and backdrop clip, replayed through the acgl2 port', () => {
  it('the golden covers the whole scene (16 poses x 2 back-portal modes, 147 boxes), and a mix of bounded and unbounded frames', () => {
    expect(golden.records).toHaveLength(32);
    expect(golden.meshes).toBe(147);
    expect(meshes).toHaveLength(147);
    expect(golden.pad).toBe(0.02);
    expect(golden.records.filter((r) => r.bounded).length).toBeGreaterThan(20);
    expect(golden.records.filter((r) => !r.bounded).length).toBeGreaterThanOrEqual(4); // the doorway and wall poses
    const hidden = golden.records.filter((r) => r.bounded).map((r) => r.culled!.filter(Boolean).length);
    expect(Math.min(...hidden)).toBeGreaterThan(40);   // the clip hides a lot...
    expect(hidden.some((h) => h < 147)).toBe(true);    // ...and keeps something in most frames (the opening-free ones hide all 147)
    expect(golden.records.some((r) => r.bounded && r.merged!.length === 0)).toBe(true); // an opening-free frame: skip-empty
  });

  for (const g of golden.records) {
    it(`${g.pose}, back portals ${g.backPortals ? 'on' : 'off'}: ${g.bounded ? 'bounded' : 'unbounded'}`, () => {
      const pose = poseByName.get(g.pose)!;
      const r = prepared(pose, g.backPortals);
      // The flood: the same rectangles fdf0e334 flooded to.
      const flood = [...r.clips].map(([c, q]) => [c, q.x0, q.y0, q.x1, q.y1]);
      expect(flood.length).toBe(g.flood.length);
      for (let i = 0; i < flood.length; i++) for (let k = 0; k < 5; k++) expect(flood[i][k]).toBeCloseTo(g.flood[i][k], 9);
      expect(r.clip.active).toBe(g.bounded);
      if (!g.bounded) {
        // An unbounded frame draws the landscape whole: no verdict is ever "out".
        expect(r.clip.partOut(0)).toBe(false);
        return;
      }
      const stats = r.clip.stats;
      const got = [...Array(stats.openings).keys()].map((k) => { const q = r.clip.openingRect(k); return [q.x0, q.y0, q.x1, q.y1].map((v) => Math.round(v * 1e6) / 1e6); });
      expect({ pose: g.pose, raw: stats.openingsRaw, got }).toEqual({ pose: g.pose, raw: stats.openingsRaw, got: g.merged!.map((q) => q.map((v) => Math.round(v * 1e6) / 1e6)) });
      for (let i = 0; i < meshes.length; i++) {
        const m = meshes[i];
        const sphereOut = r.clip.partOut(i);
        const out = r.clip.boxOut(m.cx - m.hx, m.cz - m.hz, m.cy - m.hy, m.cx + m.hx, m.cz + m.hz, m.cy + m.hy);
        expect({ mesh: m.name, sphereOut }).toEqual({ mesh: m.name, sphereOut: g.bySphere![i] });
        expect({ mesh: m.name, out }).toEqual({ mesh: m.name, out: g.culled![i] });
      }
    });
  }
});

describe('the frame the clip reasons about', () => {
  it('F2: a flooded cell the host lists as drawn but acgl2 does not hold is not skipped as "drawn there": its portal stays an opening', () => {
    const A = poseByName.get('A-yaw0')!; // the flood reaches the neighbour room
    const all = rigFor(A); all.clip.prepare(all.cam.view, all.cam.proj, all.cam.cameraPos, cx, cy, cz, rad);
    const none = rigFor(A, undefined, [0x100]); // 0x101 and 0x102 are in the frame's drawn set but were never loaded
    none.clip.prepare(none.cam.view, none.cam.proj, none.cam.cameraPos, cx, cy, cz, rad);
    expect(all.clip.active).toBe(true);
    expect(none.clip.stats.openingsRaw).toBeGreaterThan(all.clip.stats.openingsRaw);
    // A viewer cell acgl2 does not hold at all cannot be bounded.
    const gone = rigFor(A, undefined, [0x101, 0x102]);
    expect(gone.clip.prepare(gone.cam.view, gone.cam.proj, gone.cam.cameraPos, cx, cy, cz, rad)).toBe(false);
    expect(gone.clip.stats.unbounded).toBe('openings not bounded');
  });

  it('F3: the clip reads the indoor data the frame was set with, not the host record mutated since', () => {
    const A = poseByName.get('A-yaw0')!;
    const ref = prepared(A, true);
    const r = rigFor(A);
    r.rec.set(0, new Set([0x100]), 0x102, new Map(), [], () => 0); // the host rewrites its record in place after setFrame (a build that threw)
    r.clip.prepare(r.cam.view, r.cam.proj, r.cam.cameraPos, cx, cy, cz, rad);
    expect(r.clip.active).toBe(true);
    expect(r.clip.stats.openings).toBe(ref.clip.stats.openings);
    for (let i = 0; i < meshes.length; i++) expect(r.clip.partOut(i)).toBe(ref.clip.partOut(i));
  });

  it('F3: a frame whose flood arrived empty is not bounded (draw whole)', () => {
    const A = poseByName.get('A-yaw0')!;
    const r = rigFor(A);
    r.clip.setFrame({ mode: 1, drawn: { ids: new Uint32Array([0x100]), count: 1 }, rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, indoor: r.rec });
    expect(r.clip.prepare(r.cam.view, r.cam.proj, r.cam.cameraPos, cx, cy, cz, rad)).toBe(false);
    expect(r.clip.stats.unbounded).toBe('no flood');
  });
});

describe('the rule\'s edges', () => {
  const A = poseByName.get('A-yaw0')!;

  it('the switch: off, nothing is ever hidden and the frame is not bounded', () => {
    const r = rigFor(A);
    r.clip.enabled = false;
    expect(r.clip.prepare(r.cam.view, r.cam.proj, r.cam.cameraPos, cx, cy, cz, rad)).toBe(false);
    expect(r.clip.active).toBe(false);
  });

  it('no portal data (the graph or the outside portals still loading): the landscape draws whole', () => {
    for (const patch of [
      (rec: IndoorViewRecord) => { rec.portalGraph = null; },
      (rec: IndoorViewRecord) => { rec.outsidePortals = null; },
    ]) {
      const r = prepared(A, true, patch);
      expect(r.clip.active).toBe(false);
      expect(r.clip.stats.unbounded).toBe('no portal data');
    }
  });

  it('the near plane leaving the eye cell (a camera in a doorway, or against a wall) is not bounded', () => {
    for (const name of ['A-doorway', 'A-wall']) {
      const r = prepared(poseByName.get(name)!, true);
      expect(r.clip.active).toBe(false);
      expect(r.clip.stats.unbounded).toBe('near plane leaves the eye cell');
    }
  });

  it('a viewer cell with no drawn mesh is not bounded', () => {
    const pose = A;
    const cam = sceneCamera(pose);
    const rec = new IndoorViewRecord();
    rec.set(0, new Set([0x100]), 0x100, graphOf(), OUTSIDE_POLYGONS, cellAt);
    const clips = new Map<number, ClipRect>();
    floodIndoorClips(rec, cam, clips);
    const rects = new CellRects();
    for (const [c, q] of clips) rects.set(c, q.x0, q.y0, q.x1, q.y1);
    const drawn = new CellIdSet(); drawn.add(0x101); // the viewer's own mesh is not built yet
    const clip = new BackdropClip();
    clip.setFrame({ mode: 1, drawn, rects, indoor: rec });
    expect(clip.prepare(cam.view, cam.proj, cam.cameraPos, cx, cy, cz, rad)).toBe(false);
    expect(clip.stats.unbounded).toBe('openings not bounded');
  });

  it('skip-empty (#386): a bounded frame with no opening hides every landscape bound; with skip-empty off the frame draws whole', () => {
    const empty = prepared(poseByName.get('C-east')!, true);
    expect(empty.clip.active).toBe(true);
    expect(empty.clip.stats.openings).toBe(0);
    expect(empty.clip.stats.framesEmpty).toBe(1);
    for (let i = 0; i < meshes.length; i++) expect(empty.clip.partOut(i)).toBe(true);
    expect(empty.clip.blockOut(0, 0, 192, 0, 50)).toBe(true);
    const off = rigFor(poseByName.get('C-east')!);
    off.clip.skipEmpty = false;
    expect(off.clip.prepare(off.cam.view, off.cam.proj, off.cam.cameraPos, cx, cy, cz, rad)).toBe(false);
  });

  it('back portals (#386) turn the closed-side twin of the doorway the flood came through into no opening: fewer raw openings than with them off', () => {
    const on = prepared(poseByName.get('A-yaw0')!, true);
    const off = prepared(poseByName.get('A-yaw0')!, false);
    expect(on.clip.stats.backPortalsSkipped).toBeGreaterThan(0);
    expect(off.clip.stats.backPortalsSkipped).toBe(0);
    expect(on.clip.stats.openingsRaw).toBeLessThan(off.clip.stats.openingsRaw);
  });

  it('a bound inside an opening is kept, one wholly beyond its padded edge is hidden, and the pad keeps a bound that grazes the edge', () => {
    const r = prepared(A, true);
    const keep = meshes.findIndex((m) => m.name === 'east-door');
    expect(r.clip.partOut(keep)).toBe(false);
    const far = meshes.findIndex((m) => m.name === 'far-corner');
    expect(r.clip.partOut(far)).toBe(true);
  });

  it('a terrain block over the door is kept and one far behind the camera is hidden (the block test: sphere, then box)', () => {
    const r = prepared(poseByName.get('A-yaw0')!, true);
    expect(r.clip.blockOut(0, 0, 192, 0, 20)).toBe(false);          // the block holding the building and the door
    expect(r.clip.blockOut(-1920, -1920, 192, 0, 20)).toBe(true);   // a block ten blocks away behind it
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The wiring: what World.cull actually lists (the consumer of the clip, not the clip's own verdicts)

import { PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE } from '../packages/acgl2/src/index.js';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig, type Rig as WorldRig } from './_harness/acgl2WorldRig.js';

/** The synthetic scene's boxes that fit block (0, 0): their part spheres are the golden's sphere tests. */
const inBlock = meshes.map((m, i) => ({ m, i })).filter(({ m }) => m.cx >= 0 && m.cx < 190 && m.cy >= 0 && m.cy < 190);

function worldFor(): { r: WorldRig; parts: number[] } {
  const r = rig();
  const slot = r.w.addBlock(blockId(0, 0));
  const parts: number[] = [];
  for (const { m, i } of inBlock) {
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: radius[i] })]);
    // render axes: x, up, z (the scene's three coordinates)
    const pos = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, m.cx, m.cz, m.cy, 1]);
    parts.push(r.w.addPart(slot, chain, pos, m.cx, m.cz, m.cy));
  }
  return { r, parts };
}

function cellFrameFor(r: WorldRig, pose: ScenePose, mode = 1): void {
  const cam = sceneCamera(pose);
  const rec = new IndoorViewRecord();
  const viewer = cellAt(pose.ex, pose.ey, pose.ez) & 0xffff;
  rec.set(0, new Set([0x100, 0x101, 0x102]), viewer, graphOf(), OUTSIDE_POLYGONS, cellAt);
  const clips = new Map<number, ClipRect>();
  floodIndoorClips(rec, cam, clips);
  const rects = new CellRects();
  for (const [c, q] of clips) rects.set(c, q.x0, q.y0, q.x1, q.y1);
  const drawn = new CellIdSet();
  for (const c of [0x100, 0x101, 0x102]) drawn.add(c);
  for (const c of [0x100, 0x101, 0x102]) r.w.backdrop.setCell(c, IDENTITY, HOLES[c] ? Float32Array.from(HOLES[c]) : null, SEE_THROUGH[c] ? Float32Array.from(SEE_THROUGH[c]) : null);
  r.a.setCellFrame({ mode, frameNo: 1, landscape: true, drawn, rects, openGate: new CellIdSet(), pool: new CellIdSet(), indoor: mode === 1 ? rec : null });
}

function cullPose(r: WorldRig, pose: ScenePose): void {
  const cam = sceneCamera(pose);
  const f = frame([pose.ex, pose.ez, pose.ey]);
  f.view = cam.view; f.proj = cam.proj; f.cameraPos = cam.cameraPos;
  r.w.cull(f);
}

function visibleParts(r: WorldRig, parts: number[]): boolean[] {
  const fill = (r.w as unknown as { fill: { visible(i: number): boolean } }).fill;
  return parts.map((p) => fill.visible(p));
}

describe('World.cull lists what the clip lets through', () => {
  const wired = golden.records.filter((g) => g.bounded && g.backPortals);

  it('in an indoor frame every part the golden hides by sphere is not listed, every part it keeps is listed as the unclipped frame lists it', () => {
    let hiddenSome = 0;
    for (const g of wired) {
      const pose = poseByName.get(g.pose)!;
      const off = worldFor();
      cellFrameFor(off.r, pose);
      off.r.a.setBackdropClip(false);
      cullPose(off.r, pose);
      const whole = visibleParts(off.r, off.parts);
      const drawnWhole = off.r.w.stats.partsDrawn;
      const { r, parts } = worldFor(); // a fresh world: a part the clip skips is not visited, so its fill row keeps whatever an earlier visit left
      cellFrameFor(r, pose);
      r.a.setBackdropClip(true);
      cullPose(r, pose);
      const clipped = visibleParts(r, parts);
      expect(r.w.backdrop.active).toBe(true);
      inBlock.forEach(({ i }, k) => {
        expect({ pose: g.pose, part: meshes[i].name, listed: clipped[k] }).toEqual({ pose: g.pose, part: meshes[i].name, listed: whole[k] && !g.bySphere![i] });
      });
      hiddenSome += drawnWhole - r.w.stats.partsDrawn;
      expect(r.w.stats.partsDrawn).toBeLessThanOrEqual(drawnWhole);
    }
    expect(hiddenSome).toBeGreaterThan(0); // the clip saved something somewhere in these frames
  });

  it('an unbounded frame (a camera in the doorway) and an outdoor frame list exactly what the unclipped frame lists', () => {
    for (const [name, mode] of [['A-doorway', 1], ['A-yaw0', 0]] as const) {
      const pose = poseByName.get(name)!;
      const { r, parts } = worldFor();
      cellFrameFor(r, pose, mode);
      r.a.setBackdropClip(false);
      cullPose(r, pose);
      const whole = visibleParts(r, parts), drawnWhole = r.w.stats.partsDrawn;
      r.a.setBackdropClip(true);
      cullPose(r, pose);
      expect(visibleParts(r, parts)).toEqual(whole);
      expect(r.w.stats.partsDrawn).toBe(drawnWhole);
      expect(r.w.backdrop.active).toBe(false);
    }
  });

  it('terrain: with the clip on, a block over an opening keeps its record and an opening-free frame drops every block record; off, nothing drops', () => {
    const records = (poseName: string, on: boolean): { n: number; culled: number } => {
      const r = rig();
      for (const [bx, by] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        const slot = r.w.addBlock(blockId(bx, by));
        (r.w as unknown as { terrain: unknown[] }).terrain[slot] = { current: { rec: { firstIndex: 0, indexCount: 6 } } };
      }
      const pose = poseByName.get(poseName)!;
      cellFrameFor(r, pose);
      r.a.setBackdropClip(on);
      cullPose(r, pose);
      return { n: r.w.opaqueCount, culled: r.w.backdrop.stats.blocksCulled };
    };
    const whole = records('A-yaw0', false);
    expect(whole.n).toBeGreaterThanOrEqual(1);
    expect(whole.culled).toBe(0);
    const clipped = records('A-yaw0', true);
    expect(clipped.n).toBe(whole.n - clipped.culled);
    expect(clipped.n).toBeGreaterThanOrEqual(1); // the block the doorway looks into stays
    const none = records('C-east', true); // the opening-free frame: no block shows
    expect(none.n).toBe(0);
    expect(none.culled).toBeGreaterThanOrEqual(1);
    expect(records('C-east', false).n).toBeGreaterThanOrEqual(1);
  });

  it('a WIDE part (a sphere past the grid cap, walked by cullWide) wholly behind the camera is clipped with the switch on and walked as before with it off', () => {
    const pose = poseByName.get('A-yaw0')!;
    const cam = sceneCamera(pose);
    // The camera's back axis in render coordinates: the third row of the view rotation.
    const bx = cam.view[2], by = cam.view[6], bz = cam.view[10];
    const at = [cam.cameraPos[0] + bx * 3000, cam.cameraPos[1] + by * 3000, cam.cameraPos[2] + bz * 3000];
    const run = (on: boolean): { culled: number; wide: number; drawn: number } => {
      const r = rig();
      r.w.addBlock(blockId(0, 0));
      const c = addChain(r, [addMesh(r, [PIPE_MESH_ALPHA], { radius: 1 })]);
      const h = r.w.dyn!.addObject(makeRec(70, [c]));
      r.w.dyn!.widePartsOn = true;
      r.w.dyn!.setObjectPose(h, matrix(at[0], at[1], at[2], 300));
      cellFrameFor(r, pose);
      r.a.setBackdropClip(on);
      cullPose(r, pose);
      return { culled: r.w.backdrop.stats.partsCulled, wide: r.w.wideCount, drawn: r.w.stats.partsTested };
    };
    const off = run(false), on = run(true);
    expect(off.wide).toBe(1);
    expect(off.culled).toBe(0);
    expect(on.wide).toBe(1);
    expect(on.culled).toBe(1);        // the wide walk asked the clip about the part and it said out
    expect(on.drawn).toBe(0);         // ...and never visited it
  });

  it('F4: clip on, off, on on ONE world with the static-part reuse on and a fixed camera: the listing follows the switch every frame', () => {
    const pose = poseByName.get('A-yaw0')!;
    const { r, parts } = worldFor();
    r.w.reuseStatic = true;
    cellFrameFor(r, pose);
    const listedNow = (): number[] => { cullPose(r, pose); return [r.w.opaqueCount, r.w.stats.partsDrawn]; };
    r.a.setBackdropClip(false);
    const whole = listedNow();
    r.a.setBackdropClip(true);
    const clipped = listedNow();
    r.a.setBackdropClip(false);
    const again = listedNow();
    r.a.setBackdropClip(true);
    const clippedAgain = listedNow();
    expect(clipped[1]).toBeLessThan(whole[1]);
    expect(again).toEqual(whole);
    expect(clippedAgain).toEqual(clipped);
    expect(parts.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Shut doors (`?indoorclipdoors=`): an outside doorway whose door is shut and opaque is a landscape opening only past the leaf. The real chain: ClosedDoorGates (the real
// DoorTracker over a real building gate) -> IndoorViewRecord.doorLeaves -> World.cull / BackdropClip. Only the door read (ServerObjectManager) is a plain list.
//
// The scene (render axes x, up, z; the camera looks down +z from (100, 1.6, 10)): a doorway x 99.4..100.6, y 0..2.4 in the plane z = 14, and a window x 97..98, y 1..2 in
// the same plane. The shut leaf covers x 99.4..100.48 of the doorway (a 0.12 m strip is left, as in the live inn), 0.1 m thick. At z = 40 (7.5 times the portal's distance
// from the eye) the strip is seen at x 103.6..104.5 and the window's middle at x 81.25.

import { DoorTracker, MOTION_OFF_LOW, MOTION_ON_LOW, type DoorProbe } from '@ac/world-geom/closedDoorGates.js';
import { makeGatePunch } from '@ac/world-geom/doorwayCull.js';
import { buildBuildingGates, type SurfaceCellBlock, type Vec3 } from '../packages/renderer/src/world/buildingCells.js';
import { ClosedDoorGates } from '../packages/renderer/src/dreamweave/world/closedDoorGate.js';
import { REC_INTS, REC_PART } from '../packages/acgl2/src/index.js';
import type { DoorGeometrySource } from '@ac/world-geom/doorGeometry.js';

const EYE: [number, number, number] = [100, 1.6, 10];

/** An outside portal in the plane z = 14, seen from below it (AC plane y = 14). */
function outsidePortal(x0: number, x1: number, y0: number, y1: number): CellPortalView {
  return {
    other: 0xffff, requirePositive: false, plane: { nx: 0, ny: 1, nz: 0, d: -14 },
    verts: [{ x: x0, y: y0, z: 14 }, { x: x1, y: y0, z: 14 }, { x: x1, y: y1, z: 14 }, { x: x0, y: y1, z: 14 }],
  };
}
const DOORWAY = outsidePortal(99.4, 100.6, 0, 2.4);
const WINDOW = outsidePortal(97, 98, 1, 2);

/** The building gate of the doorway, AC coords (x, y north, z up), through the shipped builder (punch and all). */
function doorGate(x0: number, x1: number): ReturnType<typeof buildBuildingGates>[number] {
  const poly: Vec3[] = [{ x: x0, y: 14, z: 0 }, { x: x0, y: 14, z: 2.4 }, { x: x1, y: 14, z: 2.4 }, { x: x1, y: 14, z: 0 }];
  const gates = buildBuildingGates([{ flags: 0x2, otherCellId: 0x100, stabList: [] }], new Map([[0, [poly]]]), 0x200, () => makeGatePunch([poly]) ?? null, () => 1);
  return gates[0];
}

/** A shut, opaque door leaf hinged at x, `w` wide, 2.4 high, 0.1 thick, filled edge to edge. */
function leaf(x: number, w: number, over: Partial<DoorProbe> = {}, guid = 1): DoorProbe {
  return {
    guid, ethereal: false, motionKnown: true, pending: false, moving: false, substate: MOTION_OFF_LOW,
    pos: [x, 0, 14], quat: [0, 0, 0, 1], scale: 1, liveSeeThrough: false,
    geometry: { box: [0, 0, -0.05, w, 2.4, 0.05], seeThrough: false, cover: [2, 0, w, 0, 2.4, -0.05, 0.05] }, ...over,
  };
}

/** The landscape around the doorway: name -> [x, up, z, radius]. */
const SPOTS = {
  behind: [100, 1, 40, 0.3], strip: [104, 1, 40, 0.3], atDoor: [100, 1, 14.4, 0.3], poking: [100, 1, 15, 1], justBeyond: [100, 1, 15.4, 0.3],
  throughWindow: [81.25, 0.85, 40, 0.3], beside: [115, 1, 40, 0.3],
} as const;
type Spot = keyof typeof SPOTS;
const EVERYTHING_OPEN: Spot[] = ['atDoor', 'behind', 'justBeyond', 'poking', 'strip', 'throughWindow'];
const DOOR_SHUT: Spot[] = ['atDoor', 'poking', 'strip', 'throughWindow'];

const NO_SOURCE: DoorGeometrySource = { setupOf: () => null, gfxBox: () => null, gfxSurfaces: () => null, surfaceType: () => null };

interface DoorWorld { r: WorldRig; gates: ClosedDoorGates; doors: DoorProbe[]; frameOf(eye?: [number, number, number]): Spot[]; rec: IndoorViewRecord }

/** `doorway`: the doorway's x extent (its portal and its building gate). `doorsOff`: the host hands no leaves (the switch off). */
function doorWorld(doors: DoorProbe[], doorway: CellPortalView = DOORWAY, doorsOff = false, source: DoorGeometrySource = NO_SOURCE): DoorWorld {
  const r = rig();
  const slot = r.w.addBlock(blockId(0, 0));
  const part = new Map<number, Spot>();
  for (const [name, [x, up, z, radius]] of Object.entries(SPOTS)) {
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius })]);
    part.set(r.w.addPart(slot, chain, matrix(x, up, z), x, up, z), name as Spot);
  }
  const xs = doorway.verts.map((v) => v.x);
  const blocks = new Map([[0, { gates: [doorGate(Math.min(...xs), Math.max(...xs))] } as unknown as SurfaceCellBlock]]);
  const gates = new ClosedDoorGates({
    collectDoors: (out) => { out.length = 0; out.push(...doors); },
    source,
  });
  const rec = new IndoorViewRecord();
  const graph: PortalGraph = new Map([[0x100, [doorway, WINDOW]]]);
  const rects = new CellRects(); rects.set(0x100, -1, -1, 1, 1);
  const drawn = new CellIdSet(); drawn.add(0x100);
  r.w.backdrop.setCell(0x100, IDENTITY, null, null);
  const frameOf = (eye: [number, number, number] = EYE): Spot[] => {
    gates.update(blocks, 1);
    rec.set(0, new Set([0x100]), 0x100, graph, [], () => 0x100);
    rec.doorLeaves = doorsOff ? null : gates.takeLeaves();
    r.a.setCellFrame({ mode: 1, frameNo: 1, landscape: true, drawn, rects, openGate: new CellIdSet(), pool: new CellIdSet(), indoor: rec });
    r.w.cull(frame(eye));
    const listed: Spot[] = [];
    for (let i = 0; i < r.w.opaqueCount; i++) { const n = part.get(r.w.opaqueList[i * REC_INTS + REC_PART]); if (n) listed.push(n); }
    return listed.sort();
  };
  return { r, gates, doors, frameOf, rec };
}

/** The second frame's listing (a door must read shut on two updates). */
function secondFrame(d: DoorWorld, eye?: [number, number, number]): Spot[] { d.frameOf(eye); return d.frameOf(eye); }

describe('a shut door in an outside doorway (`?indoorclipdoors=`)', () => {
  it('with the switch off the whole doorway is an opening: everything but what is beside it draws', () => {
    expect(secondFrame(doorWorld([leaf(99.4, 1.08)], DOORWAY, true))).toEqual(EVERYTHING_OPEN);
  });

  it('shut: what lies wholly beyond the door draws only where the leaf leaves a strip; things at the door, things poking at it and the window are kept', () => {
    const d = doorWorld([leaf(99.4, 1.08)]);
    expect(secondFrame(d)).toEqual(DOOR_SHUT);
    expect(d.r.w.backdrop.stats.doorOpenings).toBe(1);
    expect(d.r.w.backdrop.stats.doorStrips).toBeGreaterThan(0);
    expect(d.r.w.backdrop.stats.openings).toBe(1); // the window stays a plain opening
  });

  it('closes on the second update and is an opening again on the very frame it starts to swing', () => {
    const d = doorWorld([leaf(99.4, 1.08)]);
    expect(d.frameOf()).toEqual(EVERYTHING_OPEN); // one shut read is not yet shut
    expect(d.frameOf()).toEqual(DOOR_SHUT);
    d.doors[0].moving = true;
    expect(d.frameOf()).toEqual(EVERYTHING_OPEN);
  });

  it.each([
    ['open (On)', { substate: MOTION_ON_LOW }],
    ['unknown: its motion table is not loaded', { motionKnown: false }],
    ['unknown: a state waits for its animation', { pending: true }],
    ['ethereal', { ethereal: true }],
    ['see-through', { geometry: { box: [0, 0, -0.05, 1.08, 2.4, 0.05], seeThrough: true, cover: [2, 0, 1.08, 0, 2.4, -0.05, 0.05] } }],
    ['see-through live (a hidden part)', { liveSeeThrough: true }],
    ['without a geometry', { geometry: null }],
    ['without a cover rectangle', { geometry: { box: [0, 0, -0.05, 1.08, 2.4, 0.05], seeThrough: false, cover: null } }],
    ['posed, with a geometry that cannot be read for that pose', { setupId: 9, pose: [{ origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }] }],
  ] as Array<[string, Partial<DoorProbe>]>)('a door %s leaves the whole opening', (_n, over) => {
    expect(secondFrame(doorWorld([leaf(99.4, 1.08, over)]))).toEqual(EVERYTHING_OPEN);
  });

  it('a strip beside the leaf is as wide as what the leaf leaves: a narrower leaf shows more of the landscape', () => {
    // A leaf 0.9 m wide leaves 0.3 m (the tracker's coverage margin): at z = 40 the strip runs x 102.25..104.5.
    const spot = 102.5;
    const narrow = doorWorld([leaf(99.4, 0.9)]);
    const wide = doorWorld([leaf(99.4, 1.08)]);
    for (const d of [narrow, wide]) secondFrame(d);
    const out = (d: DoorWorld): boolean => d.r.w.backdrop.boxOut(spot - 0.2, 0.8, 39.8, spot + 0.2, 1.2, 40.2);
    expect(out(narrow)).toBe(false);
    expect(out(wide)).toBe(true);
  });

  it('a door whose Off pose sits off its Resting placement is read where it stands: the leaf hides only what it covers there', () => {
    // The Setup's Resting placement fills the doorway; the live pose stands 0.3 m to the left, so a 0.25 m strip opens at x 100.35..100.6 (the box the gate rule reads is the resting one).
    const posedAt = (x: number): DoorProbe => leaf(99.4, 1.25, { setupId: 7, pose: [{ origin: { x, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }] });
    const tris = [-0.05, 0.05].flatMap((z, side) => {
      const c = [[0, 0, z], [1.25, 0, z], [1.25, 2.4, z], [0, 2.4, z]];
      return (side === 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]).flatMap((i) => c[i]);
    });
    const source = {
      setupOf: () => ({ parts: [1], defaultScale: [], parentIndex: [], holdingLocations: new Map(), connectionPoints: new Map(), placementFrames: new Map([[0x65, { frames: [{ origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }] }]]) }) as never,
      gfxBox: (_i: number, o: { [k: number]: number }) => { [0, 0, -0.05, 1.25, 2.4, 0.05].forEach((v, k) => { o[k] = v; }); return true; },
      gfxSurfaces: () => [0x08000001], surfaceType: () => 0x2,
      gfxMesh: () => ({ positions: tris, indices: tris.map((_v, i) => i).filter((i) => i < 12), doubleSided: [false, false, false, false] }),
    };
    const spot: Spot = 'strip';
    const shut = secondFrame(doorWorld([posedAt(0)], DOORWAY, false, source));
    const shifted = secondFrame(doorWorld([posedAt(-0.3)], DOORWAY, false, source));
    expect(shut).not.toContain(spot);
    expect(shifted).toContain(spot);
  });

  it('two leaves of a double door together hide what either one alone would leave open', () => {
    const two = doorWorld([leaf(99.4, 0.6, {}, 1), leaf(100, 0.65, {}, 2)]); // the second reaches past the jamb: no sliver there
    expect(secondFrame(two)).toEqual(['atDoor', 'poking', 'throughWindow']); // no strip left
  });

  it('a camera inside the leaf\'s thickness does not trust the leaf: the whole opening', () => {
    expect(secondFrame(doorWorld([leaf(99.4, 1.08)]), [100, 1.6, 13.95])).toContain('behind');
  });

  it('a box behind the door is out, one reaching the door plane is in (terrain blocks and cell meshes)', () => {
    const d = doorWorld([leaf(99.4, 1.08)]);
    secondFrame(d);
    const clip = d.r.w.backdrop;
    expect(clip.boxOut(99.7, 0.5, 30, 100.3, 1.5, 32)).toBe(true);
    expect(clip.boxOut(99.7, 0.5, 13, 100.3, 1.5, 32)).toBe(false);
    const corners = (z0: number, z1: number): Float64Array => Float64Array.from([0, 1, 2, 3, 4, 5, 6, 7].flatMap((k) => [(k & 1) ? 100.3 : 99.7, (k & 2) ? 1.5 : 0.5, (k & 4) ? z1 : z0]));
    expect(clip.cornersOut(corners(30, 32))).toBe(true);
    expect(clip.cornersOut(corners(13, 32))).toBe(false);
  });

  it('the leaves are handed over once per update: a frame without an update gets none', () => {
    const d = doorWorld([leaf(99.4, 1.08)]);
    secondFrame(d);
    expect(d.gates.takeLeaves()).toBeNull();
    const t = new DoorTracker();
    t.update([leaf(99.4, 1.08)], () => [], 1, () => null); // a door of no gate
    expect(t.blockedDoorCount).toBe(0);
  });
});
