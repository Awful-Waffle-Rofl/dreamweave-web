/**
 * Per-part degrade of an ANIMATED creature, on the acgl2 path (C1b-3f-5, review of #688 F5).
 *
 * Server objects no longer have scene nodes, so `DegradeLod` (the node path) no longer measures a creature's part poses: the degrade level of each of its parts is picked by acgl2's
 * `World.cull`, from the part's posed sort centre, which `DynamicParts` composes from the object's entry and the part frames the animation wrote to the record. The retired golden
 * (`c1b3c-degrade-pose-golden.json`, digests of node trees) pinned the same behaviour for the nodes; this is its named successor on the path that draws.
 *
 * The expected levels are derived by hand from the shared rule (`selectDegradeLevel`: with degrade distance 0 and bias 0, level i is the first whose `ideal` exceeds the viewer
 * distance), not recomputed by the code under test: two levels, ideal 6 m and beyond; a viewer 5 m in front of the object's origin; a limb whose frame sweeps from 2 m behind the
 * origin to 3 m past it. The limb's distance is 5 + z, so it is level 0 below z = 1 and level 1 from z = 1 on, while the body (z = 0, 5 m) never leaves level 0 and the same limb
 * at rest (no frames written) never changes.
 */
import { describe, expect, it } from 'vitest';
import type { PoseFrame } from '../packages/acgl2/src/index.js';
import { PIPE_MESH_OPAQUE } from '../packages/acgl2/src/index.js';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig } from './_harness/acgl2WorldRig.ts';

const TARGET = { framebuffer: null, width: 640, height: 480 };
const OX = 60, OZ = 60;
const CAM: [number, number, number] = [OX, 0, OZ - 5];

function world(): { r: ReturnType<typeof rig>; h: number; rows: { first: number; count: number } } {
  const r = rig({ dynamicParts: 16 });
  r.w.addBlock(blockId(0, 0));
  const near = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.5 });
  const far = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.5 });
  const lod = (g: number, min: number, ideal: number, max: number): never => ({ gfxObjId: g, degradeMode: 1, minDist: min, idealDist: ideal, maxDist: max }) as never;
  const chain = addChain(r, [near, far], [lod(1, 0, 6, 6), lod(2, 6, 1e9, 1e9)]);
  const h = r.w.dyn!.addObject(makeRec(900, [chain, chain]));
  const rows = { first: 0, count: 0 };
  r.w.dyn!.rowsOf(h, rows);
  return { r, h, rows };
}

const ID = { x: 0, y: 0, z: 0, w: 1 };
const at = (z: number): PoseFrame => ({ origin: { x: 0, y: z, z: 0 }, orientation: ID }); // an AC frame's y is the world's z (acFrameMatrix)

/** Draw one frame at the fixed viewer with degrade distance 0 and return the level each part row was drawn at (-1: not drawn). */
function draw(w: ReturnType<typeof world>): number[] {
  const f = { ...frame(CAM), degradeDistance: 0 };
  w.r.a.beginFrame(f); w.r.a.drawOpaque(TARGET); w.r.a.drawAlpha(TARGET);
  const out: number[] = [];
  for (let k = 0; k < w.rows.count; k++) out.push(w.r.w.dyn!.drawnLevelAt(w.rows.first + k));
  return out;
}

describe('an animated creature\'s parts degrade by their POSED distance (acgl2: DynamicParts + World.cull)', () => {
  const SWEEP = Array.from({ length: 11 }, (_, k) => -2 + k * 0.5); // limb z, metres from the object's origin

  it('the limb (part 1) goes from level 0 to level 1 as its frame sweeps away from the viewer, the body (part 0, at the origin) stays level 0, each frame equals the shared rule', () => {
    const w = world();
    const limb: number[] = [], body: number[] = [];
    for (const z of SWEEP) {
      expect(w.r.w.dyn!.setObjectPose(w.h, matrix(OX, 0, OZ), [at(0), at(z)])).toBe(true);
      const lv = draw(w);
      body.push(lv[0]); limb.push(lv[1]);
      // each drawn level is the one pickLevel (selectDegradeLevel over the posed sort centre) gives for the viewer
      const od = 625;
      expect(lv[1], `limb z ${z}`).toBe(w.r.w.pickLevel(w.rows.first + 1, CAM[0], CAM[1], CAM[2], 0, od, 0));
    }
    expect(body).toEqual(SWEEP.map(() => 0));
    expect(limb).toEqual(SWEEP.map((z) => (5 + z >= 6 ? 1 : 0)));
    expect(new Set(limb).size).toBe(2);
  });

  it('control: the same limb at rest (no frames written) never changes level, so the sweep above is the pose and not the world', () => {
    const w = world();
    const limb = new Set<number>();
    for (let k = 0; k < SWEEP.length; k++) {
      expect(w.r.w.dyn!.setObjectPose(w.h, matrix(OX, 0, OZ))).toBe(true);
      limb.add(draw(w)[1]);
    }
    expect(limb.size).toBe(1);
  });
});
