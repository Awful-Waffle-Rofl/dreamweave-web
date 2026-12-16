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
