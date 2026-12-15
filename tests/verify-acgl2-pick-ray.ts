/**
 * The mouse pick ray and the own-body line of sight, three-free (acgl2 cutover, picking unit).
 *
 * Before: main.ts aimed a `THREE.Raycaster` with `setFromCamera(ndc, sceneManager.camera)` (a three PerspectiveCamera fed from the camera record), and acgl2's find read only its origin,
 * direction and near / far. Now `aimPickCaster` unprojects the client point through the camera RECORD (`rayThroughNdcInto`, world-geom). Every expected value below is the OLD path's:
 * tests/_harness/pickRayGolden.ts (128 rays) and the LOS rows here were generated once at origin/acgl2-c1b-3f5 1ed8ce55 from the three Raycaster over the real SceneManager's three camera,
 * and compare EXACTLY (toBe on every component: same arithmetic, operation for operation).
 *
 * The consumer is pinned too: the ray `acgl2FindUnderRay` hands the object layer's `pick` is the aimed one, with the defaults near 0 and far Infinity.
 */
import { describe, it, expect } from 'vitest';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager.js';
import { acgl2FindUnderRay, aimPickCaster, aimPickCasterAlong, aimPickCasterAt, createPickCaster, type Acgl2PickFeed } from '../packages/renderer/src/dreamweave/acgl2/pick.js';
import { PICK_GOLDEN, type PickGoldenRow } from './_harness/pickRayGolden.js';

/** A SceneManager set up the way the golden row was: viewport, game fov, portal zoom, a haze far plane where the row has one, pose. */
function worldFor(r: PickGoldenRow): SceneManager {
  const sm = new SceneManager();
  sm.resize(r.w, r.h);
  sm.setGameFov(r.gameFov);
  sm.setViewDistanceRatio(r.ratio);
  if (r.far != null) { const rec = sm.cameraRecord; rec.setLens(rec.fovDeg, rec.aspect, rec.near, r.far); rec.update(); } // haze's far write: the record's setLens, then update
  sm.publishCameraPose(r.pos[0], r.pos[1], r.pos[2], { x: r.quat[0], y: r.quat[1], z: r.quat[2], w: r.quat[3] });
  return sm;
}

/** A point as numbers, with -0 read as 0: the golden is JSON, which cannot hold a negative zero. */
const triple = (p: { x: number; y: number; z: number }): number[] => [p.x + 0, p.y + 0, p.z + 0];

describe('aimPickCaster against the three Raycaster of the old path', () => {
  it('the golden covers every viewport, pose and corner it claims (the set is not silently shrunk)', () => {
    expect(PICK_GOLDEN.length).toBe(288);
    expect(new Set(PICK_GOLDEN.map((r) => `${r.w}x${r.h}/${r.gameFov}/${r.ratio}/${r.far ?? 'default'}`)).size).toBe(9);
    expect(new Set(PICK_GOLDEN.map((r) => r.pos.join(','))).size).toBe(4);
  });

  it('the golden holds ultrawide aspects (21:9 and 32:9) and non-default far planes (150, 800, 12000), not just 16:9 at the default far', () => {
    const aspects = new Set(PICK_GOLDEN.map((r) => (r.w / r.h).toFixed(2)));
    expect(aspects.has('2.39') && aspects.has('3.56')).toBe(true);
    expect([...new Set(PICK_GOLDEN.filter((r) => r.far != null).map((r) => r.far))].sort((a, b) => (a as number) - (b as number))).toEqual([150, 800, 12000]);
  });

  it('every client point: the ray origin and unit direction are the old Raycaster.setFromCamera ones, bit for bit', () => {
    const caster = createPickCaster();
    for (const [i, r] of PICK_GOLDEN.entries()) {
      const sm = worldFor(r);
      aimPickCaster(caster, sm.cameraRecord, r.client[0], r.client[1], r.rect);
      expect(triple(caster.ray.origin), `row ${i} origin`).toEqual(r.origin);
      expect(triple(caster.ray.direction), `row ${i} direction`).toEqual(r.direction);
      expect([caster.near, caster.far]).toEqual([0, Infinity]);
    }
  });

  it('the NDC the client point makes is the old arithmetic: the rect centre is the view axis, the corners are +-1 (y up)', () => {
    const caster = createPickCaster();
    // Row 0's centre click looks straight down the camera's -Z (the pose is level at the origin with no yaw).
    const r0 = PICK_GOLDEN[0];
    const sm = worldFor(r0);
    aimPickCaster(caster, sm.cameraRecord, r0.client[0], r0.client[1], r0.rect);
    expect(triple(caster.ray.direction)).toEqual([0, 0, -1]);
    for (const r of PICK_GOLDEN) expect(r.ndc.every((v) => Math.abs(v) <= 1)).toBe(true);
  });

  it('the ray follows a pose change and a rect move: aiming again rewrites the same caster (no stale ray)', () => {
    const caster = createPickCaster();
    const a = PICK_GOLDEN[1], b = PICK_GOLDEN[40];
    const sm = worldFor(a);
    aimPickCaster(caster, sm.cameraRecord, a.client[0], a.client[1], a.rect);
    expect(triple(caster.ray.direction)).toEqual(a.direction);
    const sm2 = worldFor(b);
    aimPickCaster(caster, sm2.cameraRecord, b.client[0], b.client[1], b.rect);
    expect(triple(caster.ray.origin)).toEqual(b.origin);
    expect(triple(caster.ray.direction)).toEqual(b.direction);
  });
});

describe('the object layer receives the aimed ray (acgl2FindUnderRay reads the caster aimPickCaster wrote)', () => {
  it('a gesture\'s order, aim then find: the feed\'s pick is asked with the golden origin, direction and the default range', () => {
    const r = PICK_GOLDEN[77];
    const sm = worldFor(r);
    const caster = createPickCaster();
    const seen: Array<{ o: number[]; d: number[]; near: number; far: number }> = [];
    const feed: Acgl2PickFeed = { attached: true, pick: (ray) => { seen.push({ o: triple(ray.origin), d: triple(ray.direction), near: ray.near, far: ray.far }); return null; } };
    aimPickCaster(caster, sm.cameraRecord, r.client[0], r.client[1], r.rect);
    expect(acgl2FindUnderRay(feed, { getAllObjects: () => new Map() }, caster, true)).toBeNull();
    expect(seen).toEqual([{ o: r.origin, d: r.direction, near: 0, far: Infinity }]);
  });
});

/** The own-body probe's line of sight: the old `new Raycaster(cam, chest.sub(cam).normalize())` and `cam.distanceTo(chest)`, generated at 1ed8ce55. */
const LOS_GOLDEN: Array<{ cam: number[]; chest: number[]; direction: number[]; toChest: number }> = [
  { cam: [1234.5, 80.25, -4321.75], chest: [1230.125, 78.5, -4318.5], direction: [-0.764308745760488, -0.3057234983041952, 0.5677722111363626], toChest: 5.724126570927655 },
  { cam: [0, 10, 0], chest: [0, 1, 3], direction: [0, -0.9486832980505138, 0.31622776601683794], toChest: 9.486832980505138 },
  { cam: [-250.125, 300.5, 98.75], chest: [-250, 94, 99], direction: [0.0006053263220034444, -0.9999990839496902, 0.0012106526440068888], toChest: 206.50018916456227 },
  { cam: [60.0625, 6.375, 61.5], chest: [63.7, 6, 58.9], direction: [0.8106981912509292, -0.08357713311865243, -0.5794681229559905], toChest: 4.486873215280328 },
  { cam: [17.3, 2.2, 5.1], chest: [17.3, 2.2, 5.1], direction: [0, 0, 0], toChest: 0 }
];

describe('aimPickCasterAt: the own-body probe\'s line of sight from the camera to the chest', () => {
  it('origin, unit direction and distance equal the old three Raycaster and distanceTo, bit for bit', () => {
    const caster = createPickCaster();
    for (const g of LOS_GOLDEN) {
      const d = aimPickCasterAt(caster, g.cam[0], g.cam[1], g.cam[2], g.chest[0], g.chest[1], g.chest[2]);
      expect(triple(caster.ray.origin)).toEqual(g.cam);
      // A coincident camera and chest (the last row) has no direction: three's normalize leaves the zero vector (length || 1), and so does this.
      expect(triple(caster.ray.direction)).toEqual(g.direction);
      expect(d).toBe(g.toChest);
    }
  });

  it('the held-item scan\'s axis-aligned rays are set as given', () => {
    const caster = createPickCaster();
    aimPickCasterAlong(caster, 1, 2, 3, -1, 0, 0);
    expect(triple(caster.ray.origin)).toEqual([1, 2, 3]);
    expect(triple(caster.ray.direction)).toEqual([-1, 0, 0]);
  });
});
